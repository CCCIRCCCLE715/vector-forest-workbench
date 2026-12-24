#!/usr/bin/env python3
"""
向量森林 · Mac mini 低频心跳、远程控制与串行任务队列守护脚本
- 默认每 1 小时（带 ±10 分钟随机浮动）向中台发送一次心跳并同步最新抓取规则；
- 休眠期间通过轻量长轮询秒级响应远程打开窗口、内存级隔空扫码截图、扫码核验、空闲浏览器释压及手动入队唤醒；
- 严格单机串行执行队列任务，并通过跨进程文件锁保证抓取、人工扫码与浏览器内存释压严格互斥。
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import random
import re
import shlex
import shutil
import signal
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections import OrderedDict
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

SH_TZ = ZoneInfo("Asia/Shanghai")
C_LOCALE_ENV = {**os.environ, "LC_ALL": "C", "LANG": "C"}
NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

PLATFORM_LOGIN_URLS = {
    "xiaohongshu": "https://www.xiaohongshu.com/explore",
    "douyin": "https://www.douyin.com/",
    "bilibili": "https://www.bilibili.com/",
    "x": "https://x.com/home",
    "tiktok": "https://www.tiktok.com/",
    "instagram": "https://www.instagram.com/",
}

PLATFORM_EXPECTED_HOSTS = {
    "xiaohongshu": ("xiaohongshu.com",),
    "douyin": ("douyin.com",),
    "bilibili": ("bilibili.com",),
    "x": ("x.com", "twitter.com"),
    "tiktok": ("tiktok.com",),
    "instagram": ("instagram.com",),
}

MAX_QR_DATA_URL_CHARS = 740_000
SOFT_QR_DATA_URL_CHARS = 660_000

_SENSITIVE_LOG_RE = re.compile(
    r"(?i)((?:set-cookie|cookie|authorization|x-vf-automation-key|api[-_]?key|access[-_]?token|"
    r"refresh[-_]?token|xsec[-_]?token|web[-_]?session|sessionid(?:_ss)?|sid_tt|uid_tt|sessdata|"
    r"bili_jct|auth_token|ct0|ds_user_id|csrftoken|password|secret|token|qrImageDataUrl)"
    r"[\"'']?\s*[:=]\s*)(?:\"[^\"]*\"|'[^']*'|[^\s,;&\"')}\]]+)"
)


def sanitize_log_text(raw: object, limit: int = 260) -> str:
    text = str(raw or "")
    text = re.sub(r"data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+", "[已省略图像数据]", text)
    text = re.sub(r"(?i)\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*", "[已脱敏凭据]", text)
    text = _SENSITIVE_LOG_RE.sub(r"\1[已脱敏凭据]", text)
    text = re.sub(r"\b[A-Za-z0-9_-]{42,}\b", "[已脱敏凭据]", text)
    return " ".join(text.split())[:limit]


def log(msg: str) -> None:
    now = datetime.now(SH_TZ).strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{now}] {sanitize_log_text(msg, 420)}", flush=True)


def cleanup_stale_qr_temp_files() -> None:
    """启动时清理历史遗留的超时二维码临时目录/文件，防止异常崩溃残留。"""
    tmp_root = Path(tempfile.gettempdir())
    cutoff = time.time() - 300
    for pattern in ("vf_qr_*", "vf-qr-tmp-*"):
        for item in tmp_root.glob(pattern):
            try:
                if item.stat().st_mtime < cutoff:
                    if item.is_dir():
                        shutil.rmtree(item, ignore_errors=True)
                    else:
                        item.unlink(missing_ok=True)
            except Exception:
                pass


@contextlib.contextmanager
def browser_operation_lock(blocking: bool = True):
    """跨进程浏览器互斥锁：保护抓取任务与浏览器释压不会并发冲突。"""
    lock_path = Path(os.environ.get("VF_BROWSER_LOCK_FILE", str(Path.home() / ".vf-macmini-browser.lock")))
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    acquired = False
    try:
        flags = fcntl.LOCK_EX if blocking else (fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(fd, flags)
        acquired = True
        yield True
    except BlockingIOError:
        yield False
    finally:
        if acquired:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except Exception:
                pass
        os.close(fd)


def _locked_update_json_file(target_path: Path, updater) -> None:
    """带独占文件锁与唯一临时文件原子替换的 JSON 状态更新，防止与抓取子进程并发写互相覆盖。"""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    lock_file = target_path.with_suffix(target_path.suffix + ".lock")
    fd = os.open(str(lock_file), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        current: dict = {}
        if target_path.is_file():
            try:
                parsed = json.loads(target_path.read_text(encoding="utf-8"))
                if isinstance(parsed, dict):
                    current = parsed
            except Exception:
                current = {}
        updated = updater(current)
        if not isinstance(updated, dict):
            return
        unique_tmp = target_path.parent / f".{target_path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            unique_tmp.write_text(json.dumps(updated, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(str(unique_tmp), str(target_path))
        finally:
            unique_tmp.unlink(missing_ok=True)
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except Exception:
            pass
        os.close(fd)


def load_xhs_accounts_slots() -> dict:
    slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))
    if not slot_file.is_file():
        return {}
    try:
        raw = json.loads(slot_file.read_text(encoding="utf-8"))
        slots = raw.get("slots") if isinstance(raw, dict) else {}
        return slots if isinstance(slots, dict) else {}
    except Exception:
        return {}


def load_platform_accounts_state() -> dict:
    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))
    if not p_file.is_file():
        return {}
    try:
        raw = json.loads(p_file.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except Exception:
        return {}


def mark_local_pending_account_verify(platform: str, slot: str) -> None:
    """后台点击『已恢复』后先标记为 pending_verify（继续禁止领单与定时抓取），待实时核验通过后再真正解锁。"""
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))

        def _mark_xhs(cur: dict) -> dict:
            slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
            prev = slots.get(clean_slot) if isinstance(slots.get(clean_slot), dict) else {}
            slots[clean_slot] = {
                **prev,
                "status": "pending_verify",
            }
            cur["slots"] = slots
            return cur

        _locked_update_json_file(slot_file, _mark_xhs)
        return

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))

    def _mark_plat(cur: dict) -> dict:
        prev = cur.get(platform) if isinstance(cur.get(platform), dict) else {}
        cur[platform] = {
            **prev,
            "status": "pending_verify",
            "slot": clean_slot,
        }
        return cur

    _locked_update_json_file(p_file, _mark_plat)


def restore_local_blocked_account_state(platform: str, slot: str, reason: str = "") -> None:
    """当恢复核验未通过时，将本地状态立即还原为 blocked（保留原 blockedAt 指纹并记录 verifyFailedAt 以通知服务端恢复红灯）。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))

        def _restore_xhs(cur: dict) -> dict:
            slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
            prev = slots.get(clean_slot) if isinstance(slots.get(clean_slot), dict) else {}
            slots[clean_slot] = {
                **prev,
                "status": "blocked",
                "blockedAt": prev.get("blockedAt") or now_iso,
                "verifyFailedAt": now_iso,
            }
            cur["slots"] = slots
            return cur

        _locked_update_json_file(slot_file, _restore_xhs)
        return

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))

    def _restore_plat(cur: dict) -> dict:
        prev = cur.get(platform) if isinstance(cur.get(platform), dict) else {}
        cur[platform] = {
            **prev,
            "status": "blocked",
            "slot": clean_slot,
            "blockedAt": prev.get("blockedAt") or now_iso,
            "verifyFailedAt": now_iso,
            **({"reason": reason[:100]} if reason else {}),
        }
        return cur

    _locked_update_json_file(p_file, _restore_plat)


def clear_local_blocked_account_state(platform: str, slot: str) -> None:
    """当扫码核验确认目标槽浏览器会话已恢复在线时，加锁原子更新对应单槽状态，不覆盖其他槽并发记录。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))

        def _update_xhs(cur: dict) -> dict:
            slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
            slots[clean_slot] = {"status": "ok", "lastSuccessAt": now_iso, "verifiedAt": now_iso}
            cur["slots"] = slots
            return cur

        _locked_update_json_file(slot_file, _update_xhs)
        return

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))

    def _update_plat(cur: dict) -> dict:
        cur[platform] = {"status": "ok", "slot": clean_slot, "checkedAt": now_iso, "verifiedAt": now_iso}
        return cur

    _locked_update_json_file(p_file, _update_plat)


def _host_matches_domain(host_key: str, domain: str) -> bool:
    h = (host_key or "").strip().lower().lstrip(".")
    d = domain.strip().lower().lstrip(".")
    return h == d or h.endswith("." + d)


def _evaluate_cookie_names_by_host(rows: list[tuple[str, str, int]], now_chrome: int) -> dict[str, bool]:
    res = {
        "douyin": False,
        "xiaohongshu": False,
        "bilibili": False,
        "x": False,
        "tiktok": False,
        "instagram": False,
    }
    active = [(h or "", n or "") for h, n, exp in rows if not exp or exp > now_chrome]
    dy_names = {n for h, n in active if _host_matches_domain(h, "douyin.com")}
    xhs_names = {n for h, n in active if _host_matches_domain(h, "xiaohongshu.com")}
    bili_names = {n for h, n in active if _host_matches_domain(h, "bilibili.com")}
    x_names = {n for h, n in active if _host_matches_domain(h, "x.com") or _host_matches_domain(h, "twitter.com")}
    tt_names = {n for h, n in active if _host_matches_domain(h, "tiktok.com")}
    ig_names = {n for h, n in active if _host_matches_domain(h, "instagram.com")}
    if dy_names & {"sessionid", "sessionid_ss", "sid_tt", "uid_tt"}:
        res["douyin"] = True
    if "web_session" in xhs_names:
        res["xiaohongshu"] = True
    if bili_names & {"SESSDATA", "DedeUserID"}:
        res["bilibili"] = True
    if "auth_token" in x_names and "ct0" in x_names:
        res["x"] = True
    if tt_names & {"sessionid", "sessionid_ss", "sid_tt"}:
        res["tiktok"] = True
    if "sessionid" in ig_names and ("ds_user_id" in ig_names or "csrftoken" in ig_names):
        res["instagram"] = True
    return res


def _query_cookie_db_rows(db_path: Path) -> tuple[bool, list[tuple[str, str, int]]]:
    sql = (
        "SELECT host_key, name, expires_utc FROM cookies "
        "WHERE host_key LIKE '%douyin.com' OR host_key LIKE '%xiaohongshu.com' "
        "OR host_key LIKE '%bilibili.com' OR host_key LIKE '%x.com' OR host_key LIKE '%twitter.com' "
        "OR host_key LIKE '%tiktok.com' OR host_key LIKE '%instagram.com'"
    )
    # 始终将 Cookies 与 -wal/-shm 一起复制到私有临时目录做一致性快照读取，避免 immutable=1 脏读或并发锁冲突
    tmp_dir = Path(tempfile.mkdtemp(prefix="vf-ck-ro-"))
    try:
        tmp_db = tmp_dir / "Cookies"
        shutil.copy2(db_path, tmp_db)
        for suffix in ("-wal", "-shm"):
            side = Path(str(db_path) + suffix)
            if side.is_file():
                shutil.copy2(side, Path(str(tmp_db) + suffix))
        con = sqlite3.connect(str(tmp_db), timeout=1.5)
        try:
            return True, con.execute(sql).fetchall()
        finally:
            con.close()
    except Exception:
        return False, []
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _check_slot_cookie_presence(slot: str) -> dict[str, bool]:
    """只读检查目标槽位 Ego Lite 本地 Cookies（同时兼容 'ego lite' 与 'Ego Lite' 目录大小写）是否存在未过期会话名。"""
    merged = {
        "has_dir": False,
        "read_ok": False,
        "douyin": False,
        "xiaohongshu": False,
        "bilibili": False,
        "x": False,
        "tiktok": False,
        "instagram": False,
    }
    citro_base = Path.home() / "Library" / "Application Support" / "Citro Labs"
    folder_names = ["ego-lite-backup"] if slot == "xhs-backup" else ["ego lite", "Ego Lite"]
    app_dirs = [citro_base / name for name in folder_names if (citro_base / name).is_dir()]
    if not app_dirs:
        return merged
    merged["has_dir"] = True
    now_chrome = int((time.time() + 11644473600) * 1_000_000)
    db_paths: list[Path] = []
    for app_dir in app_dirs:
        db_paths.extend(sorted(app_dir.glob("*/Cookies")))
        db_paths.extend(sorted(app_dir.glob("*/Network/Cookies")))
        if (app_dir / "Cookies").is_file():
            db_paths.append(app_dir / "Cookies")
        if (app_dir / "Network" / "Cookies").is_file():
            db_paths.append(app_dir / "Network" / "Cookies")
    for db_path in db_paths:
        ok_read, rows = _query_cookie_db_rows(db_path)
        if ok_read:
            merged["read_ok"] = True
        if not rows:
            continue
        found = _evaluate_cookie_names_by_host(rows, now_chrome)
        for k, val in found.items():
            if val:
                merged[k] = True
    return merged


def probe_all_accounts_health() -> dict:
    """汇总国内外六平台（小红书双小号、抖音、B站、X、TikTok、Instagram）实时在线状态随心跳上报。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    default_presence = _check_slot_cookie_presence("default")
    backup_presence = _check_slot_cookie_presence("xhs-backup")
    has_ego_dir = bool(default_presence.get("has_dir") or backup_presence.get("has_dir"))
    any_read_ok = bool(default_presence.get("read_ok") or backup_presence.get("read_ok"))

    saved_xhs = load_xhs_accounts_slots()
    xhs_out: dict = {}
    for slot, pres in [("default", default_presence), ("xhs-backup", backup_presence)]:
        prev = saved_xhs.get(slot) if isinstance(saved_xhs.get(slot), dict) else {}
        if prev.get("status") == "blocked":
            xhs_out[slot] = prev
        elif prev.get("status") == "pending_verify":
            xhs_out[slot] = {"status": "idle", "pendingVerification": True}
        elif pres.get("xiaohongshu"):
            xhs_out[slot] = {
                "status": "ok",
                "lastSuccessAt": prev.get("lastSuccessAt") or now_iso,
            }
        elif pres.get("read_ok"):
            prev_blocked_at = (
                prev.get("blockedAt")
                if prev.get("status") == "blocked" and prev.get("blockedAt")
                else now_iso
            )
            xhs_out[slot] = {
                "status": "blocked",
                "blockedAt": prev_blocked_at,
                "keyword": "未检测到登录态",
            }
        elif has_ego_dir:
            xhs_out[slot] = {"status": "idle"}

    plat_state = load_platform_accounts_state()

    def _eval_single(plat_key: str, label: str) -> dict:
        prev = plat_state.get(plat_key) if isinstance(plat_state.get(plat_key), dict) else {}
        preferred_slot = prev.get("slot") if prev.get("slot") in ("default", "xhs-backup") else "default"
        if prev.get("status") == "blocked":
            return prev
        if prev.get("status") == "pending_verify":
            return {"status": "idle", "slot": preferred_slot, "pendingVerification": True}
        # 优先按该平台绑定的槽位判断，避免默认槽掉线却被备用槽残留 cookie 掩盖
        if preferred_slot == "xhs-backup":
            if backup_presence.get(plat_key):
                return {"status": "ok", "slot": "xhs-backup", "checkedAt": now_iso}
            if default_presence.get(plat_key):
                return {"status": "ok", "slot": "default", "checkedAt": now_iso}
        else:
            if default_presence.get(plat_key):
                return {"status": "ok", "slot": "default", "checkedAt": now_iso}
            if backup_presence.get(plat_key):
                return {"status": "ok", "slot": "xhs-backup", "checkedAt": now_iso}
        if any_read_ok:
            prev_blocked_at = (
                prev.get("blockedAt")
                if prev.get("status") in ("offline", "blocked") and prev.get("blockedAt")
                else (prev.get("checkedAt") if prev.get("status") in ("offline", "blocked") and prev.get("checkedAt") else now_iso)
            )
            return {
                "status": "offline",
                "slot": preferred_slot,
                "blockedAt": prev_blocked_at,
                "checkedAt": now_iso,
                "reason": f"未检测到有效 {label} 登录态",
            }
        return {}

    douyin_account = _eval_single("douyin", "抖音")
    x_account = _eval_single("x", "X")
    tiktok_account = _eval_single("tiktok", "TikTok")
    instagram_account = _eval_single("instagram", "Instagram")

    bili_prev = plat_state.get("bilibili") if isinstance(plat_state.get("bilibili"), dict) else {}
    if bili_prev.get("status") == "blocked":
        bilibili_account = bili_prev
    elif bili_prev.get("status") == "pending_verify":
        bilibili_account = {"status": "idle", "slot": bili_prev.get("slot") or "default", "pendingVerification": True}
    elif default_presence.get("bilibili"):
        bilibili_account = {"status": "ok", "slot": "default", "checkedAt": now_iso}
    elif backup_presence.get("bilibili"):
        bilibili_account = {"status": "ok", "slot": "xhs-backup", "checkedAt": now_iso}
    else:
        bilibili_account = {}

    out: dict = {"xhsAccounts": xhs_out}
    if douyin_account:
        out["douyinAccount"] = douyin_account
    if bilibili_account:
        out["bilibiliAccount"] = bilibili_account
    if x_account:
        out["xAccount"] = x_account
    if tiktok_account:
        out["tiktokAccount"] = tiktok_account
    if instagram_account:
        out["instagramAccount"] = instagram_account
    return out


def _probe_nas_disk_with_timeout(timeout_s: float = 2.5) -> dict:
    """在带硬超时的独立子进程中探测外接素材盘挂载与剩余容量，防止 SMB/USB 假死拖住主循环。"""
    candidates = [
        os.environ.get("VF_NAS_MOUNT_PATH", "/Volumes/SANDISK ELE"),
        "/Volumes/SANDISK_ELE",
    ]
    probe_code = (
        "import json, os, shutil, sys\n"
        "cands = list(json.loads(sys.argv[1]))\n"
        "try:\n"
        "    for entry in sorted(os.listdir('/Volumes')):\n"
        "        if 'sandisk' in entry.lower():\n"
        "            full = os.path.join('/Volumes', entry)\n"
        "            if full not in cands:\n"
        "                cands.append(full)\n"
        "except Exception:\n"
        "    pass\n"
        "out = {'nasMounted': False, 'nasStatus': 'unmounted', 'nasName': 'SANDISK ELE', 'nasFreeGb': None, 'nasTotalGb': None}\n"
        "for raw in cands:\n"
        "    if os.path.exists(raw) and (os.path.ismount(raw) or os.path.isdir(os.path.join(raw, '黄白存储'))):\n"
        "        out['nasName'] = os.path.basename(raw) or 'SANDISK ELE'\n"
        "        try:\n"
        "            du = shutil.disk_usage(raw)\n"
        "            out['nasMounted'] = True\n"
        "            out['nasTotalGb'] = round(du.total / (1024 ** 3), 1)\n"
        "            out['nasFreeGb'] = round(du.free / (1024 ** 3), 1)\n"
        "            out['nasStatus'] = 'mounted'\n"
        "        except Exception:\n"
        "            out['nasMounted'] = False\n"
        "            out['nasStatus'] = 'timeout'\n"
        "        break\n"
        "print(json.dumps(out))\n"
    )
    try:
        proc = subprocess.run(
            [sys.executable, "-c", probe_code, json.dumps(candidates)],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=timeout_s,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            parsed = json.loads(proc.stdout.strip().splitlines()[-1])
            if isinstance(parsed, dict):
                return parsed
    except subprocess.TimeoutExpired:
        return {
            "nasMounted": False,
            "nasStatus": "timeout",
            "nasName": "SANDISK ELE",
            "nasFreeGb": None,
            "nasTotalGb": None,
        }
    except Exception:
        pass
    return {
        "nasMounted": False,
        "nasStatus": "unmounted",
        "nasName": "SANDISK ELE",
        "nasFreeGb": None,
        "nasTotalGb": None,
    }


def collect_system_metrics() -> dict:
    """使用固定 C 语言环境与独立超时子进程采集 CPU/负载/内存/本机磁盘/外接 NAS 盘与 Ego Lite 进程占用。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    cores = os.cpu_count() or 1
    la1: float | None = None
    la5: float | None = None
    la15: float | None = None
    try:
        raw_la1, raw_la5, raw_la15 = os.getloadavg()
        la1, la5, la15 = round(raw_la1, 2), round(raw_la5, 2), round(raw_la15, 2)
    except Exception:
        pass

    # CPU 实时总占用（固定 C locale 防止逗号小数点解析异常，失败时返回 None 而非用负载均值冒充）
    cpu_pct: float | None = None
    try:
        ps_cpu = subprocess.run(
            ["/bin/ps", "-A", "-o", "%cpu="],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=3,
        )
        if ps_cpu.returncode == 0 and ps_cpu.stdout.strip():
            vals = [float(x) for x in ps_cpu.stdout.split() if x.strip()]
            if vals:
                cpu_pct = round(min(100.0, max(0.0, sum(vals) / max(1, cores))), 1)
    except Exception:
        cpu_pct = None

    # 物理总内存与已用内存（严格校验退出码与关键页字段，缺字段返回 None 而非 0%）
    mem_total_gb: float | None = None
    mem_used_gb: float | None = None
    mem_pct: float | None = None
    try:
        sys_mem = subprocess.run(
            ["/usr/sbin/sysctl", "-n", "hw.memsize"],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=2,
        )
        vm_proc = subprocess.run(
            ["/usr/bin/vm_stat"],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=2,
        )
        if sys_mem.returncode == 0 and vm_proc.returncode == 0:
            total_bytes = int(sys_mem.stdout.strip())
            if total_bytes > 0:
                mem_total_gb = round(total_bytes / (1024 ** 3), 2)
                vm_out = vm_proc.stdout
                ps_match = re.search(r"page size of (\d+) bytes", vm_out)
                page_size = int(ps_match.group(1)) if ps_match else 0
                pages: dict[str, int] = {}
                for line in vm_out.splitlines():
                    if ":" not in line:
                        continue
                    k, v = line.split(":", 1)
                    num_str = v.strip().rstrip(".")
                    if num_str.isdigit():
                        pages[k.strip()] = int(num_str)
                if page_size > 0 and ("Pages active" in pages or "Pages wired down" in pages):
                    used_pages = (
                        pages.get("Pages active", 0)
                        + pages.get("Pages wired down", 0)
                        + pages.get("Pages occupied by compressor", 0)
                    )
                    used_bytes = min(total_bytes, max(0, used_pages * page_size))
                    mem_used_gb = round(used_bytes / (1024 ** 3), 2)
                    mem_pct = round((used_bytes / total_bytes) * 100.0, 1)
    except Exception:
        pass

    # 本机磁盘空间
    disk_free_gb: float | None = None
    disk_total_gb: float | None = None
    disk_used_pct: float | None = None
    try:
        du = shutil.disk_usage("/")
        if du.total > 0:
            disk_total_gb = round(du.total / (1024 ** 3), 1)
            disk_free_gb = round(min(du.total, max(0, du.free)) / (1024 ** 3), 1)
            disk_used_pct = round(((du.total - min(du.total, max(0, du.free))) / du.total) * 100.0, 1)
    except Exception:
        pass

    nas_info = _probe_nas_disk_with_timeout(2.5)

    # 系统开机连续运行时长
    uptime_seconds: int | None = None
    try:
        bt = subprocess.run(
            ["/usr/sbin/sysctl", "-n", "kern.boottime"],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=2,
        )
        if bt.returncode == 0:
            m_sec = re.search(r"sec\s*=\s*(\d+)", bt.stdout)
            if m_sec:
                uptime_seconds = max(0, int(time.time()) - int(m_sec.group(1)))
    except Exception:
        pass

    # Ego Lite 浏览器进程数与 RSS 内存汇总（失败返回 None 而非伪造 0）
    ego_proc_count: int | None = None
    ego_mem_mb: int | None = None
    try:
        ps_ego = subprocess.run(
            ["/bin/ps", "-axo", "rss=,comm="],
            capture_output=True,
            text=True,
            env=C_LOCALE_ENV,
            timeout=3,
        )
        if ps_ego.returncode == 0:
            proc_cnt = 0
            rss_kb_sum = 0
            for raw_line in ps_ego.stdout.splitlines():
                parts = raw_line.strip().split(None, 1)
                if len(parts) != 2 or not parts[0].isdigit():
                    continue
                comm_lower = parts[1].lower()
                if "ego lite" in comm_lower or "ego-browser" in comm_lower:
                    proc_cnt += 1
                    rss_kb_sum += int(parts[0])
            ego_proc_count = proc_cnt
            ego_mem_mb = int(round(rss_kb_sum / 1024.0))
    except Exception:
        pass

    return {
        "cpuPercent": cpu_pct,
        "loadAvg1m": la1,
        "loadAvg5m": la5,
        "loadAvg15m": la15,
        "cpuCores": cores,
        "memUsedGb": mem_used_gb,
        "memTotalGb": mem_total_gb,
        "memPercent": mem_pct,
        "diskFreeGb": disk_free_gb,
        "diskTotalGb": disk_total_gb,
        "diskUsedPercent": disk_used_pct,
        **nas_info,
        "uptimeSeconds": uptime_seconds,
        "egoProcessCount": ego_proc_count,
        "egoMemMb": ego_mem_mb,
        "collectedAt": now_iso,
    }


def safe_collect_metrics_and_health() -> dict:
    payload: dict = {}
    try:
        payload["systemMetrics"] = collect_system_metrics()
    except Exception as exc:
        log(f"负载采样异常（已跳过）: {exc}")
    try:
        payload.update(probe_all_accounts_health())
    except Exception as exc:
        log(f"账号状态探测异常（已跳过）: {exc}")
    return payload


def load_state(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp"
    try:
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(str(tmp), str(path))
    finally:
        tmp.unlink(missing_ok=True)


def _build_worker_opener(scheme: str) -> urllib.request.OpenerDirector:
    handlers: list[urllib.request.BaseHandler] = [urllib.request.ProxyHandler({})]
    if scheme == "https":
        ca_file = os.environ.get("VF_CA_CERT_FILE", "").strip()
        if ca_file and Path(ca_file).is_file():
            ctx = ssl.create_default_context(cafile=ca_file)
        else:
            ctx = ssl.create_default_context()
        handlers.append(urllib.request.HTTPSHandler(context=ctx))
    return urllib.request.build_opener(*handlers)


def _http_post_json(endpoint: str, api_key: str, body_bytes: bytes, timeout_s: int = 25) -> tuple[int, str]:
    parsed = urllib.parse.urlparse(endpoint)
    if parsed.scheme not in ("http", "https"):
        raise RuntimeError(f"不支持的工作台协议: {parsed.scheme}")
    host_lower = (parsed.hostname or "").strip().lower()
    is_loopback = host_lower in ("127.0.0.1", "localhost", "::1")
    if parsed.scheme != "https" and not is_loopback:
        raise RuntimeError(f"安全策略拦截：非本机回环地址必须使用 HTTPS 加密传输 ({parsed.scheme}://{host_lower})")

    req = urllib.request.Request(
        endpoint,
        data=body_bytes,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "X-VF-Automation-Key": api_key,
            "User-Agent": "VF-MacMini-Worker/1.2",
        },
    )
    opener = _build_worker_opener(parsed.scheme)
    try:
        with opener.open(req, timeout=timeout_s) as resp:
            status = getattr(resp, "status", 200) or 200
            text = resp.read().decode("utf-8", errors="replace")
            return int(status), text
    except urllib.error.HTTPError as http_err:
        err_body = ""
        try:
            err_body = http_err.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        return int(http_err.code), err_body


def post_workbench(base_url: str, api_key: str, action: str, payload: dict, timeout_s: int = 25) -> dict:
    """进程内直连请求（不经过系统代理，不在子进程命令行暴露 API Key，严禁将 HTTPS 正式域名自动降级回退到明文 HTTP）。"""
    endpoint = base_url.rstrip("/") + "/api/workbench"
    body_bytes = json.dumps({"action": action, "input": payload}, ensure_ascii=False).encode("utf-8")

    try:
        status_code, raw_body = _http_post_json(endpoint, api_key, body_bytes, timeout_s=timeout_s)
    except Exception as primary_err:
        raise RuntimeError(f"连接工作台失败 ({action}): {sanitize_log_text(primary_err, 180)}") from None

    if status_code >= 400:
        safe_excerpt = sanitize_log_text(raw_body, 180)
        raise RuntimeError(f"HTTP {status_code}: {safe_excerpt}")
    return json.loads(raw_body) if raw_body.strip() else {}


def resolve_ego_browser_bin() -> str:
    found = shutil.which("ego-browser")
    if found:
        return found
    for cand in [Path.home() / ".local" / "bin" / "ego-browser", Path("/usr/local/bin/ego-browser")]:
        if cand.is_file():
            return str(cand)
    return "ego-browser"


def _prepare_ego_slot_cmd(clean_slot: str) -> list[str]:
    ego_bin = resolve_ego_browser_bin()
    if clean_slot == "xhs-backup":
        backup_launcher = Path("/Users/huangbai/orca/projects/Home/topic-reference-kb/scripts/open_backup_egolite.sh")
        if backup_launcher.is_file():
            proc = subprocess.run(["/bin/bash", str(backup_launcher)], capture_output=True, text=True, timeout=15)
            if proc.returncode != 0:
                raise RuntimeError(f"备用槽浏览器启动脚本失败 (exit {proc.returncode})")
        return [ego_bin, "--ego-server-name=xhs-backup", "nodejs"]
    subprocess.run(["/usr/bin/open", "-a", "Ego Lite"], capture_output=True, timeout=10)
    return [ego_bin, "nodejs"]


def _extract_marker_json(stdout: str, prefix: str) -> dict:
    for line in reversed((stdout or "").splitlines()):
        if line.startswith(prefix):
            raw = line[len(prefix):].strip()
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
    raise RuntimeError("浏览器脚本未返回有效执行回执")


def _resolve_platform_login_url(platform: str, clean_slot: str) -> str:
    url = PLATFORM_LOGIN_URLS[platform]
    if platform == "xiaohongshu":
        slot_state = load_xhs_accounts_slots().get(clean_slot)
        if isinstance(slot_state, dict) and slot_state.get("status") in ("blocked", "pending_verify"):
            return "https://www.xiaohongshu.com/search_result?keyword=AI&type=51"
    return url


def open_platform_on_macmini(platform: str, slot: str) -> str:
    """使用本地固定白名单网址在对应隔离槽位打开目标平台并校验落地站点，绝不覆盖用户自开标签页。"""
    if platform not in PLATFORM_LOGIN_URLS:
        raise RuntimeError(f"不支持的目标平台: {platform}")
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    url = _resolve_platform_login_url(platform, clean_slot)
    expected_hosts = PLATFORM_EXPECTED_HOSTS.get(platform, ())
    cmd = _prepare_ego_slot_cmd(clean_slot)
    space_name = f"vf-login-{platform}-{clean_slot}"

    js_script = f"""
const NAME = {json.dumps(space_name)};
const URL_TARGET = {json.dumps(url)};
const spaces = await listTaskSpaces();
const entry = spaces.find((s) => s.name === NAME);
const task = !entry
  ? await createTaskSpace(NAME)
  : entry.ownership === "user"
    ? await claimTaskSpace(NAME)
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(NAME)
      : await useTaskSpace(NAME);
const tabs = await task.tabs();
const ownedTab = tabs.find((t) => t.label && t.openedBy !== "unknown");
const page = ownedTab ? task.page(ownedTab.label) : (tabs.length === 0 ? task.page("p1") : await task.newPage());
const keepLabel = page.label || (ownedTab && ownedTab.label) || "p1";
await page.goto(URL_TARGET);
const finalUrl = await page.url();
await task.finish({{ keep: [keepLabel] }});
console.log("VF_OPEN_RESULT:" + JSON.stringify({{ label: keepLabel, finalUrl }}));
"""
    proc = subprocess.run(cmd, input=js_script, capture_output=True, text=True, encoding="utf-8", timeout=45)
    if proc.returncode != 0:
        err_tail = ((proc.stderr or proc.stdout or "").strip().splitlines()[-1:] or [f"exit {proc.returncode}"])[0]
        raise RuntimeError(f"拉起浏览器失败：{sanitize_log_text(err_tail, 160)}")

    receipt = _extract_marker_json(proc.stdout, "VF_OPEN_RESULT:")
    final_url = str(receipt.get("finalUrl") or "")
    if expected_hosts and not any(h in final_url for h in expected_hosts):
        raise RuntimeError(f"浏览器落地网址校验异常：{sanitize_log_text(final_url, 100)}")

    slot_label = "备用槽 (xhs-backup)" if clean_slot == "xhs-backup" else "默认槽 (default)"
    return f"已在 Mac mini 拉起 {slot_label} 并打开 {platform} 页面，可直接扫码或确认登录态"


def capture_platform_login_qr(platform: str, slot: str) -> dict:
    """全程纯内存 CDP 截图（0 临时文件落盘），自动识别已登录/登录按钮/二维码区域，并在超限时自动二次降质压缩。"""
    if platform not in PLATFORM_LOGIN_URLS:
        raise RuntimeError(f"不支持的目标平台: {platform}")
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    url = _resolve_platform_login_url(platform, clean_slot)
    expected_hosts = PLATFORM_EXPECTED_HOSTS.get(platform, ())
    cmd = _prepare_ego_slot_cmd(clean_slot)
    space_name = f"vf-login-{platform}-{clean_slot}"

    js_script = f"""
const NAME = {json.dumps(space_name)};
const PLAT = {json.dumps(platform)};
const URL_TARGET = {json.dumps(url)};
const SOFT_LIMIT = {SOFT_QR_DATA_URL_CHARS};

const spaces = await listTaskSpaces();
const entry = spaces.find((s) => s.name === NAME);
const task = !entry
  ? await createTaskSpace(NAME)
  : entry.ownership === "user"
    ? await claimTaskSpace(NAME)
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(NAME)
      : await useTaskSpace(NAME);
const tabs = await task.tabs();
const ownedTab = tabs.find((t) => t.label && t.openedBy !== "unknown");
const page = ownedTab ? task.page(ownedTab.label) : (tabs.length === 0 ? task.page("p1") : await task.newPage());
const keepLabel = page.label || (ownedTab && ownedTab.label) || "p1";

await page.goto(URL_TARGET);
await new Promise((r) => setTimeout(r, 1200));
const finalUrl = await page.url();

const gateCheck = await page.evaluate(() => {{
  const bodyHead = ((document.body && document.body.innerText) || "").slice(0, 900);
  const onGate =
    /\\/website-login\\/captcha|\\/website-login\\/|\\/login/i.test(location.pathname || "") ||
    /安全验证/.test(document.title || "") ||
    !!document.querySelector(".login-container, .captcha-container") ||
    /扫码验证身份|为保护账号安全|请完成安全验证|访问过于频繁|登录后查看/i.test(bodyHead);
  return {{ onGate }};
}});

// 1. 通过 CDP 直接检查浏览器实时内存 Cookie 是否已经处于登录态（若当前落在安全验证/扫码验证页，严禁仅凭旧 Cookie 误判已恢复）
const ckRes = await page.cdp("Network.getCookies");
const nowSec = Date.now() / 1000;
const activeCookies = (ckRes && Array.isArray(ckRes.cookies) ? ckRes.cookies : [])
  .filter((c) => !c.expires || c.expires <= 0 || c.expires > nowSec);
const hostMatches = (rawDom, target) => {{
  const clean = String(rawDom || "").trim().toLowerCase().replace(/^\\.+/, "");
  return clean === target || clean.endsWith("." + target);
}};
const namesFor = (domainSub) => new Set(activeCookies.filter((c) => hostMatches(c.domain, domainSub)).map((c) => c.name));
let cookieLoggedIn = false;
if (PLAT === "xiaohongshu") cookieLoggedIn = namesFor("xiaohongshu.com").has("web_session");
else if (PLAT === "douyin") {{
  const s = namesFor("douyin.com");
  cookieLoggedIn = s.has("sessionid") || s.has("sessionid_ss") || s.has("sid_tt") || s.has("uid_tt");
}} else if (PLAT === "bilibili") {{
  const s = namesFor("bilibili.com");
  cookieLoggedIn = s.has("SESSDATA") || s.has("DedeUserID");
}} else if (PLAT === "x") {{
  const s = new Set([...namesFor("x.com"), ...namesFor("twitter.com")]);
  cookieLoggedIn = s.has("auth_token") && s.has("ct0");
}} else if (PLAT === "tiktok") {{
  const s = namesFor("tiktok.com");
  cookieLoggedIn = s.has("sessionid") || s.has("sessionid_ss") || s.has("sid_tt");
}} else if (PLAT === "instagram") {{
  const s = namesFor("instagram.com");
  cookieLoggedIn = s.has("sessionid") && (s.has("ds_user_id") || s.has("csrftoken"));
}}

if (cookieLoggedIn && !(gateCheck && gateCheck.onGate)) {{
  await task.finish({{ keep: [] }});
  console.log("VF_QR_RESULT:" + JSON.stringify({{ finalUrl, alreadyLoggedIn: true }}));
}} else {{
  // 2. 若页面未自动弹出登录框，尝试点击常见顶部「登录」入口并等待二维码或登录弹窗渲染
  await page.evaluate(() => {{
    const triggers = [...document.querySelectorAll("button, a, div[role='button'], span")];
    const loginBtn = triggers.find((el) => {{
      const t = (el.textContent || "").trim();
      const r = el.getBoundingClientRect();
      return r.width > 20 && r.height > 16 && /^(登录|立即登录|扫码登录|Log in|Sign in)$/i.test(t);
    }});
    if (loginBtn) loginBtn.click();
  }});
  await new Promise((r) => setTimeout(r, 1800));

  // 3. 检测登录弹窗或二维码元素区域（若有明确弹窗则优先裁剪包含二维码的居中区域，减少无关页面内容和体积）
  const probe = await page.evaluate(() => {{
    const bodyText = (document.body && document.body.innerText) || "";
    const hasCaptcha = /安全验证|滑块|拖动|验证码|Verify you are human|captcha/i.test(bodyText);
    const candidates = [
      ...document.querySelectorAll(
        "[class*='qrcode' i], [class*='qr-code' i], [id*='qrcode' i], [class*='login-modal' i], [class*='login-container' i], [role='dialog'] canvas, [role='dialog'] img, canvas"
      ),
    ];
    let bestRect = null;
    for (const el of candidates) {{
      const r = el.getBoundingClientRect();
      if (r.width >= 90 && r.height >= 90 && r.width <= 860 && r.height <= 860 && r.bottom > 0 && r.right > 0) {{
        bestRect = {{ x: r.left, y: r.top, width: r.width, height: r.height }};
        break;
      }}
    }}
    return {{
      hasQrCandidate: Boolean(bestRect),
      hasCaptcha,
      rect: bestRect,
      vw: window.innerWidth || 1280,
      vh: window.innerHeight || 800,
    }};
  }});

  let clip = undefined;
  if (probe && probe.rect) {{
    const pad = 140;
    const x = Math.max(0, Math.floor(probe.rect.x - pad));
    const y = Math.max(0, Math.floor(probe.rect.y - pad));
    const w = Math.min(probe.vw - x, Math.ceil(probe.rect.width + pad * 2));
    const h = Math.min(probe.vh - y, Math.ceil(probe.rect.height + pad * 2));
    if (w >= 180 && h >= 180) {{
      clip = {{ x, y, width: w, height: h, scale: 1 }};
    }}
  }}

  let shot = await page.cdp("Page.captureScreenshot", {{
    format: "jpeg",
    quality: 68,
    ...(clip ? {{ clip }} : {{}}),
  }});
  let b64 = (shot && shot.data) || "";
  if (b64.length > SOFT_LIMIT) {{
    shot = await page.cdp("Page.captureScreenshot", {{
      format: "jpeg",
      quality: 40,
      ...(clip ? {{ clip }} : {{}}),
    }});
    b64 = (shot && shot.data) || "";
  }}
  await task.finish({{ keep: [keepLabel] }});
  console.log("VF_QR_RESULT:" + JSON.stringify({{
    finalUrl,
    alreadyLoggedIn: false,
    hasQrCandidate: Boolean(probe && probe.hasQrCandidate),
    hasCaptcha: Boolean(probe && probe.hasCaptcha),
    dataUrl: b64 ? ("data:image/jpeg;base64," + b64) : "",
  }}));
}}
"""
    proc = subprocess.run(cmd, input=js_script, capture_output=True, text=True, encoding="utf-8", timeout=50)
    if proc.returncode != 0:
        err_tail = ((proc.stderr or proc.stdout or "").strip().splitlines()[-1:] or [f"exit {proc.returncode}"])[0]
        raise RuntimeError(f"截取登录页失败：{sanitize_log_text(err_tail, 160)}")

    receipt = _extract_marker_json(proc.stdout, "VF_QR_RESULT:")
    final_url = str(receipt.get("finalUrl") or "")
    if expected_hosts and not any(h in final_url for h in expected_hosts):
        raise RuntimeError(f"登录页网址异常：{sanitize_log_text(final_url, 100)}")

    slot_label = "备用槽 (xhs-backup)" if clean_slot == "xhs-backup" else "默认槽 (default)"
    if receipt.get("alreadyLoggedIn") is True:
        clear_local_blocked_account_state(platform, clean_slot)
        return {
            "alreadyLoggedIn": True,
            "summary": f"检测到 {slot_label} {platform} 当前已处于有效登录状态，已自动解除告警并关闭临时标签页",
            "qrImageDataUrl": "",
        }

    data_url = str(receipt.get("dataUrl") or "")
    if not data_url:
        raise RuntimeError("浏览器未能生成有效的截图数据")
    if len(data_url) > MAX_QR_DATA_URL_CHARS:
        raise RuntimeError(f"截图压缩后仍超过安全传输上限 ({len(data_url) // 1024} KB)")

    hint = "（检测到人机验证提示，若无法直接扫码请点「在 Mac mini 打开登录」人工滑块）" if receipt.get("hasCaptcha") else (
        "" if receipt.get("hasQrCandidate") else "（当前为页面登录入口画面，如未直接出现二维码可切换至 Mac mini 窗口点开扫码）"
    )
    return {
        "alreadyLoggedIn": False,
        "summary": f"已纯内存截取 {slot_label} {platform} 实时登录画面{hint}",
        "qrImageDataUrl": data_url,
    }


def close_platform_login_tab(platform: str, slot: str) -> str:
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    space_name = f"vf-login-{platform}-{clean_slot}"
    ego_bin = resolve_ego_browser_bin()
    cmd = [ego_bin, "--ego-server-name=xhs-backup", "nodejs"] if clean_slot == "xhs-backup" else [ego_bin, "nodejs"]
    close_js = f"""
const NAME = {json.dumps(space_name)};
const entry = (await listTaskSpaces()).find((s) => s.name === NAME);
if (!entry) {{
  console.log("VF_CLOSE_RESULT:" + JSON.stringify({{ closed: true, existed: false }}));
}} else {{
  const task = entry.ownership === "user"
    ? await claimTaskSpace(NAME)
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(NAME)
      : await useTaskSpace(NAME);
  await task.finish({{ keep: [] }});
  console.log("VF_CLOSE_RESULT:" + JSON.stringify({{ closed: true, existed: true }}));
}}
"""
    try:
        proc = subprocess.run(cmd, input=close_js, capture_output=True, text=True, timeout=20)
        if proc.returncode == 0:
            _extract_marker_json(proc.stdout, "VF_CLOSE_RESULT:")
            return f"已清理 {platform}（{clean_slot}）临时扫码标签页"
    except Exception:
        pass
    return f"尝试关闭 {platform}（{clean_slot}）临时扫码页时浏览器未运行或已关闭"


def verify_platform_login(platform: str, slot: str) -> tuple[str, bool]:
    """严格核验目标槽位（不混用其他槽位与历史缓存）：同时检查实时浏览器 CDP Cookies 与目标隔离目录 SQLite WAL。"""
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    citro_base = Path.home() / "Library" / "Application Support" / "Citro Labs"
    target_dir = citro_base / ("ego-lite-backup" if clean_slot == "xhs-backup" else "ego lite")
    space_name = f"vf-login-{platform}-{clean_slot}"

    cdp_verified = False
    cdp_on_gate = False
    closed_temp_tab = False
    ego_bin = resolve_ego_browser_bin()
    cmd = [ego_bin, "--ego-server-name=xhs-backup", "nodejs"] if clean_slot == "xhs-backup" else [ego_bin, "nodejs"]
    verify_js = f"""
const NAME = {json.dumps(space_name)};
const PLAT = {json.dumps(platform)};
const entry = (await listTaskSpaces()).find((s) => s.name === NAME);
if (!entry) {{
  console.log("VF_VERIFY_RESULT:" + JSON.stringify({{ spaceFound: false, cookieOk: false }}));
}} else {{
  const task = entry.ownership === "user"
    ? await claimTaskSpace(NAME)
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(NAME)
      : await useTaskSpace(NAME);
  const tabs = await task.tabs();
  const ownedTab = tabs.find((t) => t.label && t.openedBy !== "unknown");
  if (!ownedTab) {{
    await task.finish({{ keep: [] }});
    console.log("VF_VERIFY_RESULT:" + JSON.stringify({{ spaceFound: true, cookieOk: false }}));
  }} else {{
    const page = task.page(ownedTab.label);
    const pageGate = await page.evaluate(() => {{
      const bodyHead = ((document.body && document.body.innerText) || "").slice(0, 900);
      return (
        /\\/website-login\\/captcha|\\/website-login\\/|\\/login/i.test(location.pathname || "") ||
        /安全验证/.test(document.title || "") ||
        !!document.querySelector(".login-container, .captcha-container") ||
        /扫码验证身份|为保护账号安全|请完成安全验证|访问过于频繁|登录后查看/i.test(bodyHead)
      );
    }}).catch(() => false);
    const ckRes = await page.cdp("Network.getCookies");
    const nowSec = Date.now() / 1000;
    const activeCookies = (ckRes && Array.isArray(ckRes.cookies) ? ckRes.cookies : [])
      .filter((c) => !c.expires || c.expires <= 0 || c.expires > nowSec);
    const hostMatches = (rawDom, target) => {{
      const clean = String(rawDom || "").trim().toLowerCase().replace(/^\\.+/, "");
      return clean === target || clean.endsWith("." + target);
    }};
    const namesFor = (domainSub) => new Set(activeCookies.filter((c) => hostMatches(c.domain, domainSub)).map((c) => c.name));
    let cookieOk = false;
    if (!pageGate) {{
      if (PLAT === "xiaohongshu") cookieOk = namesFor("xiaohongshu.com").has("web_session");
      else if (PLAT === "douyin") {{
        const s = namesFor("douyin.com");
        cookieOk = s.has("sessionid") || s.has("sessionid_ss") || s.has("sid_tt") || s.has("uid_tt");
      }} else if (PLAT === "bilibili") {{
        const s = namesFor("bilibili.com");
        cookieOk = s.has("SESSDATA") || s.has("DedeUserID");
      }} else if (PLAT === "x") {{
        const s = new Set([...namesFor("x.com"), ...namesFor("twitter.com")]);
        cookieOk = s.has("auth_token") && s.has("ct0");
      }} else if (PLAT === "tiktok") {{
        const s = namesFor("tiktok.com");
        cookieOk = s.has("sessionid") || s.has("sessionid_ss") || s.has("sid_tt");
      }} else if (PLAT === "instagram") {{
        const s = namesFor("instagram.com");
        cookieOk = s.has("sessionid") && (s.has("ds_user_id") || s.has("csrftoken"));
      }}
    }}
    if (cookieOk) {{
      await task.finish({{ keep: [] }});
    }} else {{
      await task.finish({{ keep: [ownedTab.label] }});
    }}
    console.log("VF_VERIFY_RESULT:" + JSON.stringify({{ spaceFound: true, cookieOk, onGate: Boolean(pageGate), closedTab: cookieOk }}));
  }}
}}
"""
    try:
        proc = subprocess.run(cmd, input=verify_js, capture_output=True, text=True, timeout=20)
        if proc.returncode == 0:
            v_res = _extract_marker_json(proc.stdout, "VF_VERIFY_RESULT:")
            cdp_verified = bool(v_res.get("cookieOk"))
            cdp_on_gate = bool(v_res.get("onGate"))
            closed_temp_tab = bool(v_res.get("closedTab"))
    except Exception:
        pass

    if cdp_on_gate:
        return f"当前 {platform}（{clean_slot}）页面仍处于扫码或安全验证状态，请先在手机端完成验证确认后再点击核验", False

    sqlite_verified = _check_slot_cookie_presence(clean_slot).get(platform, False)
    if not cdp_verified and not sqlite_verified:
        time.sleep(1.0)
        sqlite_verified = _check_slot_cookie_presence(clean_slot).get(platform, False)

    if cdp_verified or sqlite_verified:
        clear_local_blocked_account_state(platform, clean_slot)
        if not closed_temp_tab:
            close_platform_login_tab(platform, clean_slot)
        return f"扫码核验通过：{platform}（{clean_slot}）目标槽位有效登录会话已确认，临时扫码页已清理", True

    return f"暂未检测到 {platform}（{clean_slot}）有效登录会话，请确认手机端已点确认登录，或点刷新二维码重试", False


def _inspect_slot_active_user_work(clean_slot: str) -> tuple[bool, int]:
    """检查目标槽位是否有人工正在操作或未结束的扫码空间；同时顺手清理已结束无保留页的僵尸空间。"""
    ego_bin = resolve_ego_browser_bin()
    cmd = [ego_bin, "--ego-server-name=xhs-backup", "nodejs"] if clean_slot == "xhs-backup" else [ego_bin, "nodejs"]
    inspect_js = """
const spaces = await listTaskSpaces();
let hasActiveOrUserPages = false;
let loginSpaces = 0;
for (const sp of spaces) {
  if (String(sp.name || "").startsWith("vf-login-")) {
    loginSpaces++;
    hasActiveOrUserPages = true;
  } else if (sp.ownership === "user" || sp.ownership === "agentDelegatedToUser" || sp.state === "ready" || sp.state === "user_control") {
    hasActiveOrUserPages = true;
  }
}
console.log("VF_INSPECT_SPACES:" + JSON.stringify({ total: spaces.length, hasActiveOrUserPages, loginSpaces }));
"""
    try:
        proc = subprocess.run(cmd, input=inspect_js, capture_output=True, text=True, timeout=8)
        if proc.returncode == 0:
            info = _extract_marker_json(proc.stdout, "VF_INSPECT_SPACES:")
            return bool(info.get("hasActiveOrUserPages")), int(info.get("loginSpaces") or 0)
    except Exception:
        pass
    return False, 0


def recycle_idle_browsers() -> str:
    """带跨进程互斥锁与人工/扫码窗口保护的温和浏览器释压，如实报告释放前后进程数与内存变化。"""
    with browser_operation_lock(blocking=False) as locked:
        if not locked:
            raise RuntimeError("检测到当前有抓取或浏览器任务正在运行，已安全跳过释放内存")

        before = collect_system_metrics()
        before_procs = int(before.get("egoProcessCount") or 0)
        before_mb = int(before.get("egoMemMb") or 0)
        if before_procs == 0:
            return "当前没有驻留的 Ego Lite 浏览器进程，内存已处于干净状态"

        for sl in ("default", "xhs-backup"):
            has_user_work, login_cnt = _inspect_slot_active_user_work(sl)
            if has_user_work or login_cnt > 0:
                raise RuntimeError(f"检测到 {sl} 槽位存在正在扫码或人工使用的标签页，已保护跳过关闭浏览器")

        try:
            subprocess.run(
                ["/usr/bin/osascript", "-e", 'tell application "Ego Lite" to quit'],
                capture_output=True,
                timeout=6,
            )
        except Exception:
            pass

        time.sleep(1.5)

        # 仅针对 Ego Lite 主应用进程发送温和 SIGTERM（绝不误杀无关程序，绝不使用 SIGKILL 或手删配置锁）
        try:
            ps_out = subprocess.run(
                ["/bin/ps", "-axo", "pid=,comm="],
                capture_output=True,
                text=True,
                env=C_LOCALE_ENV,
                timeout=3,
            ).stdout
            for raw_line in ps_out.splitlines():
                parts = raw_line.strip().split(None, 1)
                if len(parts) != 2 or not parts[0].isdigit():
                    continue
                comm = parts[1].strip()
                if comm.endswith("/Ego Lite") or comm == "Ego Lite":
                    try:
                        os.kill(int(parts[0]), signal.SIGTERM)
                    except Exception:
                        pass
        except Exception:
            pass

        time.sleep(1.8)
        after = collect_system_metrics()
        after_procs = int(after.get("egoProcessCount") or 0)
        after_mb = int(after.get("egoMemMb") or 0)
        freed_mb = max(0, before_mb - after_mb)

        if after_procs > 0:
            return (
                f"已发送温和退出请求：浏览器进程由 {before_procs} 个降至 {after_procs} 个，"
                f"释放约 {freed_mb} MB 内存（剩余进程可能仍在保存状态或由桌面保持）"
            )
        return f"已温和退出全部空闲 Ego Lite 进程（释放约 {freed_mb} MB 内存，各槽位登录态完整保留）"


_EXECUTED_CMD_CACHE: OrderedDict[str, dict] = OrderedDict()
MAX_EXECUTED_CMD_CACHE = 96


def _report_command_with_retry(base_url: str, api_key: str, report_payload: dict) -> None:
    last_err: Exception | None = None
    for attempt in range(2):
        try:
            post_workbench(base_url, api_key, "ops.reportWorkerCommand", report_payload)
            return
        except Exception as exc:
            last_err = exc
            if attempt == 0:
                time.sleep(1.2)
    if last_err:
        log(f"回执上报重试仍失败 ({report_payload.get('commandId')}): {last_err}")


def handle_control_command(base_url: str, api_key: str, host: str, cmd_obj: dict) -> None:
    cmd_id = str(cmd_obj.get("id") or "").strip()
    if not cmd_id:
        return
    # 幂等去重：防止网络断线重投导致同一条指令（特别是释放浏览器内存）重复执行
    if cmd_id in _EXECUTED_CMD_CACHE:
        log(f"检测到重投指令 {cmd_id}，直接重发缓存回执（跳过重复执行）")
        _report_command_with_retry(base_url, api_key, _EXECUTED_CMD_CACHE[cmd_id])
        return

    cmd_type = str(cmd_obj.get("command") or "").strip()
    platform = str(cmd_obj.get("platform") or "").strip()
    slot = str(cmd_obj.get("slot") or "default").strip()
    log(f"收到工作台远程控制指令 {cmd_id}: {cmd_type} | platform={platform} | slot={slot}")

    report_payload: dict
    try:
        qr_data_url = ""
        extra_fields: dict = {}
        if cmd_type == "open_platform":
            summary = open_platform_on_macmini(platform, slot)
        elif cmd_type == "capture_login_qr":
            qr_res = capture_platform_login_qr(platform, slot)
            summary = qr_res["summary"]
            qr_data_url = qr_res.get("qrImageDataUrl") or ""
            if qr_res.get("alreadyLoggedIn"):
                extra_fields["alreadyLoggedIn"] = True
        elif cmd_type == "verify_login":
            summary, verified_ok = verify_platform_login(platform, slot)
            extra_fields["verified"] = verified_ok
        elif cmd_type == "close_login_tab":
            summary = close_platform_login_tab(platform, slot)
        elif cmd_type == "recycle_browsers":
            summary = recycle_idle_browsers()
        elif cmd_type == "refresh_metrics":
            summary = "已实时采集 Mac mini 机器负载与六平台登录状态"
        else:
            summary = f"已忽略未知指令 {cmd_type}"

        report_payload = {
            "commandId": cmd_id,
            "status": "succeeded",
            "host": host,
            "resultSummary": sanitize_log_text(summary, 220),
            **extra_fields,
            **safe_collect_metrics_and_health(),
        }
        if qr_data_url:
            report_payload["qrImageDataUrl"] = qr_data_url
        log(f"远程指令 {cmd_id} 执行完成: {summary}")
    except Exception as exc:
        safe_err = sanitize_log_text(exc, 200)
        log(f"远程指令 {cmd_id} 执行失败: {safe_err}")
        report_payload = {
            "commandId": cmd_id,
            "status": "failed",
            "host": host,
            "error": safe_err,
            **({"verified": False} if cmd_type == "verify_login" else {}),
            **safe_collect_metrics_and_health(),
        }

    _EXECUTED_CMD_CACHE[cmd_id] = report_payload
    while len(_EXECUTED_CMD_CACHE) > MAX_EXECUTED_CMD_CACHE:
        _EXECUTED_CMD_CACHE.popitem(last=False)

    _report_command_with_retry(base_url, api_key, report_payload)


_PROCESSED_RESET_KEYS: OrderedDict[str, bool] = OrderedDict()
MAX_PROCESSED_RESET_KEYS = 96


def process_account_resets(base_url: str, api_key: str, host: str, resets: list) -> None:
    if not isinstance(resets, list) or not resets:
        return
    handled_any = False
    for item in resets:
        if not isinstance(item, dict):
            continue
        plat = str(item.get("platform") or "").strip()
        sl = str(item.get("slot") or "default").strip()
        req_at = str(item.get("requestedAt") or "").strip()
        if not plat:
            continue
        dedup_key = f"{plat}:{sl}:{req_at}" if req_at else ""
        if dedup_key and dedup_key in _PROCESSED_RESET_KEYS:
            continue
        mark_local_pending_account_verify(plat, sl)
        msg, ok_verified = verify_platform_login(plat, sl)
        if not ok_verified:
            restore_local_blocked_account_state(plat, sl, msg)
        if dedup_key:
            _PROCESSED_RESET_KEYS[dedup_key] = True
            while len(_PROCESSED_RESET_KEYS) > MAX_PROCESSED_RESET_KEYS:
                _PROCESSED_RESET_KEYS.popitem(last=False)
        handled_any = True
        log(f"响应后台状态重置核验 ({plat}:{sl}) -> verified={ok_verified} | {msg}")
    if not handled_any:
        return
    try:
        post_workbench(base_url, api_key, "ops.workerHeartbeat", {
            "workerId": "macmini",
            "host": host,
            "state": "idle",
            **safe_collect_metrics_and_health(),
            "claimNext": False,
        })
    except Exception as exc:
        log(f"状态重置核验后同步心跳失败: {exc}")


def sleep_with_command_polling(base_url: str, api_key: str, host: str, total_sleep_sec: int) -> bool:
    """
    在低频心跳休眠期间，通过轻量长轮询秒级响应远程控制指令与新入队抓取任务信号。
    返回值：若检测到后台有新入队待领抓取任务需立即提前触发心跳领单，返回 True；正常到点返回 False。
    """
    deadline = time.monotonic() + max(5, total_sleep_sec)
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        wait_ms = int(min(20.0, max(1.0, remaining)) * 1000)
        try:
            resp = post_workbench(
                base_url,
                api_key,
                "ops.pollWorkerCommands",
                {"workerId": "macmini", "waitMs": wait_ms},
                timeout_s=max(10, int(wait_ms / 1000) + 10),
            )
            resets = resp.get("accountResets") if isinstance(resp, dict) else []
            if isinstance(resets, list) and resets:
                process_account_resets(base_url, api_key, host, resets)
            commands = resp.get("commands") if isinstance(resp, dict) else []
            if isinstance(commands, list) and commands:
                for cmd_obj in commands:
                    if isinstance(cmd_obj, dict) and cmd_obj.get("id"):
                        handle_control_command(base_url, api_key, host, cmd_obj)
                    if time.monotonic() >= deadline:
                        return False
            if isinstance(resp, dict) and resp.get("hasQueuedTask"):
                log("收到工作台新入队任务唤醒信号，立即提前执行心跳领单")
                return True
        except Exception as exc:
            err_str = str(exc)
            if "HTTP 404" in err_str or "找不到该操作" in err_str:
                time.sleep(min(30.0, max(1.0, deadline - time.monotonic())))
            else:
                time.sleep(min(15.0, max(1.0, deadline - time.monotonic())))


def slot_jitter_seconds(slot_key: str, jitter_minutes: int) -> int:
    if jitter_minutes <= 0:
        return 0
    max_sec = jitter_minutes * 60
    digest = hashlib.sha256(slot_key.encode("utf-8")).hexdigest()
    ratio = int(digest[:8], 16) / 0xFFFFFFFF
    return int(round((ratio * 2.0 - 1.0) * max_sec))


def compute_next_scheduled_run(config: dict, now_dt: datetime, last_slot_key: str = "") -> tuple[datetime | None, str]:
    if not config or not config.get("enabled", True):
        return None, ""

    freq = config.get("frequency") or "weekly"
    run_time = config.get("runTime") or "09:00"
    try:
        hh, mm = [int(x) for x in run_time.split(":")[:2]]
    except Exception:
        hh, mm = 9, 0

    jitter_min = int(config.get("scheduleJitterMinutes") or 0)
    weekdays = set(int(d) for d in (config.get("weekdays") or [3]) if 1 <= int(d) <= 7) or {3}

    # 从前 1 天开始检查，兼容午夜附近负向浮动跨日场景，放宽逾期补跑窗口至 90 分钟
    for day_offset in range(-1, 16):
        day = (now_dt + timedelta(days=day_offset)).date()
        iso_weekday = day.isoweekday()

        if freq in ("weekly", "twice_weekly") and iso_weekday not in weekdays:
            continue
        if freq == "every_3_days" and (day.toordinal() % 3 != 0):
            continue

        slot_key = f"{freq}:{day.isoformat()}:{hh:02d}:{mm:02d}"
        if slot_key == last_slot_key:
            continue

        base_dt = datetime(day.year, day.month, day.day, hh, mm, 0, tzinfo=SH_TZ)
        scheduled_dt = base_dt + timedelta(seconds=slot_jitter_seconds(slot_key, jitter_min))

        if scheduled_dt >= now_dt - timedelta(minutes=90):
            return scheduled_dt, slot_key

    return None, ""


def compute_heartbeat_delay_seconds(config: dict) -> int:
    interval_min = max(5, min(360, int((config or {}).get("heartbeatIntervalMinutes") or 60)))
    jitter_min = max(0, min(interval_min // 2, int((config or {}).get("heartbeatJitterMinutes") if config and "heartbeatJitterMinutes" in config else 10)))
    low = max(60, (interval_min - jitter_min) * 60)
    high = max(low, (interval_min + jitter_min) * 60)
    return random.randint(low, high)


def is_platform_locally_blocked(platform: str, xhs_slots: dict, plat_state: dict, server_worker: dict | None = None) -> bool:
    if platform == "xiaohongshu":
        s1 = (xhs_slots.get("default") or {}).get("status") if isinstance(xhs_slots.get("default"), dict) else ""
        s2 = (xhs_slots.get("xhs-backup") or {}).get("status") if isinstance(xhs_slots.get("xhs-backup"), dict) else ""
        if s1 in ("blocked", "pending_verify") and s2 in ("blocked", "pending_verify"):
            return True
        if isinstance(server_worker, dict):
            srv_xhs = server_worker.get("xhsAccounts")
            if isinstance(srv_xhs, dict):
                if srv_xhs.get("level") == "error":
                    return True
                srv_slots = srv_xhs.get("slots")
                if isinstance(srv_slots, list) and srv_slots and all(
                    isinstance(ent, dict) and (ent.get("status") == "blocked" or ent.get("pendingVerification"))
                    for ent in srv_slots
                ):
                    return True
        return False
    info = plat_state.get(platform) if isinstance(plat_state.get(platform), dict) else {}
    if info.get("status") in ("blocked", "pending_verify", "offline"):
        return True
    if isinstance(server_worker, dict):
        srv_acc = server_worker.get(f"{platform}Account")
        if isinstance(srv_acc, dict):
            if srv_acc.get("level") == "error" or srv_acc.get("status") in ("blocked", "offline", "error") or srv_acc.get("pendingVerification"):
                return True
    return False


def execute_claimed_task(base_url: str, api_key: str, task: dict, scraper_cmd: str) -> dict | None:
    task_id = task.get("id", "")
    attempt_id = str(task.get("attemptId") or "").strip()
    attempt_payload = {"attemptId": attempt_id} if attempt_id else {}
    title = task.get("title", "抓取任务")
    platforms = task.get("platforms") or []
    keywords = task.get("keywords") or []
    log(f"开始串行执行队列任务 {task_id} (attempt={attempt_id or '1'}): {title} | 平台={platforms} | 关键词数={len(keywords)}")

    start_res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
        "taskId": task_id,
        **attempt_payload,
        "status": "running",
        "progress": f"已启动任务：{', '.join(platforms)}（共 {len(keywords)} 个关键词）",
        "progressPercent": 15,
    })
    if start_res.get("canceled") or start_res.get("staleAttempt") or (isinstance(start_res.get("task"), dict) and start_res["task"].get("status") != "running"):
        log(f"队列任务 {task_id} 在启动前已被工作台取消或接替，跳过执行")
        return start_res.get("nextTask")

    if not scraper_cmd:
        time.sleep(1.0)
        res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
            "taskId": task_id,
            **attempt_payload,
            "status": "succeeded",
            "progress": "节点队列链路校验完成（当前为待机校验模式，未挂载浏览器抓取命令）",
            "resultSummary": "节点接单与回传正常（待挂载实际抓取脚本命令）",
            "progressPercent": 100,
            "claimNext": True,
        })
        log(f"队列任务 {task_id} 联调回执完成")
        return res.get("nextTask")

    env = os.environ.copy()
    env["VF_WORKBENCH_URL"] = base_url
    env["VF_AUTOMATION_API_KEY"] = api_key
    env["VF_TASK_ID"] = task_id
    env["VF_TASK_ATTEMPT_ID"] = attempt_id
    env["VF_TASK_JSON"] = json.dumps(task, ensure_ascii=False)

    with browser_operation_lock(blocking=True):
        try:
            proc = subprocess.run(
                shlex.split(scraper_cmd),
                env=env,
                capture_output=True,
                text=True,
                timeout=7200,
            )
            if proc.returncode == 0:
                summary_line = (proc.stdout or "").strip().splitlines()[-1:] or ["抓取脚本执行完毕"]
                safe_summary = sanitize_log_text(summary_line[0], 200)
                res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
                    "taskId": task_id,
                    **attempt_payload,
                    "linkedRunId": task_id,
                    "status": "succeeded",
                    "resultSummary": safe_summary,
                    "progressPercent": 100,
                    **safe_collect_metrics_and_health(),
                    "claimNext": True,
                })
                if res.get("canceled") or res.get("staleAttempt") or res.get("ignoredTerminalUpdate"):
                    log(f"队列任务 {task_id} 已由用户取消或接替，保留终态")
                    try:
                        fresh_hb = post_workbench(base_url, api_key, "ops.workerHeartbeat", {
                            "workerId": "macmini",
                            "state": "idle",
                            **safe_collect_metrics_and_health(),
                            "claimNext": True,
                        })
                        return fresh_hb.get("claimedTask")
                    except Exception:
                        return None
                log(f"队列任务 {task_id} 执行成功: {safe_summary}")
                return res.get("nextTask")

            err_tail = ((proc.stderr or proc.stdout or "").strip().splitlines()[-1:] or [f"退出码 {proc.returncode}"])[0]
            safe_err = sanitize_log_text(err_tail, 220)
            res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
                "taskId": task_id,
                **attempt_payload,
                "linkedRunId": task_id,
                "status": "failed",
                "error": f"抓取脚本异常退出：{safe_err}",
                **safe_collect_metrics_and_health(),
                "claimNext": True,
            })
            log(f"队列任务 {task_id} 执行失败: {safe_err}")
            if res.get("ignoredTerminalUpdate"):
                try:
                    fresh_hb = post_workbench(base_url, api_key, "ops.workerHeartbeat", {
                        "workerId": "macmini",
                        "state": "idle",
                        **safe_collect_metrics_and_health(),
                        "claimNext": True,
                    })
                    return fresh_hb.get("claimedTask")
                except Exception:
                    return None
            return res.get("nextTask")
        except Exception as exc:
            safe_exc = sanitize_log_text(exc, 220)
            res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
                "taskId": task_id,
                **attempt_payload,
                "linkedRunId": task_id,
                "status": "failed",
                "error": f"守护进程调用异常：{safe_exc}",
                **safe_collect_metrics_and_health(),
                "claimNext": True,
            })
            log(f"队列任务 {task_id} 异常: {safe_exc}")
            return res.get("nextTask")


def run_scheduled_scrape_job(
    base_url: str,
    api_key: str,
    host: str,
    slot_key: str,
    cached_config: dict,
    scraper_cmd: str,
    server_worker: dict | None = None,
) -> bool:
    """执行到点的浮动定时抓取任务，返回是否成功（同时参考本机与服务端拦截状态前置熔断跳过，未上报记录时关联同一 run_id 补报）。"""
    run_id = f"sched-{int(time.time())}"
    if not scraper_cmd:
        log(f"定时点 {slot_key} 已触发（当前未配置 --scraper-cmd，跳过实际执行）")
        return True

    latest_srv_worker = server_worker
    try:
        probe_resp = post_workbench(base_url, api_key, "ops.workerHeartbeat", {
            "workerId": "macmini",
            "host": host,
            "state": "idle",
            "claimNext": False,
        })
        if isinstance(probe_resp, dict) and isinstance(probe_resp.get("worker"), dict):
            latest_srv_worker = probe_resp["worker"]
    except Exception as exc:
        if latest_srv_worker is None:
            log(f"⚠️ 定时抓取 ({slot_key}) 预检连接工作台失败（{sanitize_log_text(exc, 120)}），状态不确定，已安全跳过本轮执行")
            return False

    cfg_platforms = cached_config.get("platforms") or []
    xhs_slots_now = load_xhs_accounts_slots()
    plat_state_now = load_platform_accounts_state()
    runnable_platforms = [
        p for p in cfg_platforms if not is_platform_locally_blocked(p, xhs_slots_now, plat_state_now, latest_srv_worker)
    ]
    blocked_platforms = [
        p for p in cfg_platforms if is_platform_locally_blocked(p, xhs_slots_now, plat_state_now, latest_srv_worker)
    ]
    if cfg_platforms and not runnable_platforms:
        hold_msg = f"定时抓取 ({slot_key}) 已暂停保护：目标平台 ({', '.join(blocked_platforms)}) 当前处于风控需验证状态"
        log("⚠️ " + hold_msg)
        try:
            post_workbench(base_url, api_key, "ops.reportJobRun", {
                "runId": run_id,
                "triggerSource": "schedule",
                "platforms": cfg_platforms,
                "status": "blocked",
                "error": hold_msg,
            })
        except Exception:
            pass
        return False

    synthetic_task = {
        "id": run_id,
        "kind": "weekly_hot",
        "triggerSource": "schedule",
        "title": f"定时高赞抓取 ({slot_key})",
        "platforms": runnable_platforms,
        "keywords": cached_config.get("keywords") or [],
        "thresholds": cached_config.get("thresholds") or {},
        "overseas": cached_config.get("overseas") or {},
    }
    try:
        post_workbench(base_url, api_key, "ops.workerHeartbeat", {
            "workerId": "macmini",
            "host": host,
            "state": "busy",
            "currentTaskId": run_id,
            "progress": f"正在执行定时高赞抓取 ({slot_key})",
            "claimNext": False,
        })
    except Exception:
        pass

    with browser_operation_lock(blocking=True):
        try:
            env = os.environ.copy()
            env["VF_WORKBENCH_URL"] = base_url
            env["VF_AUTOMATION_API_KEY"] = api_key
            env["VF_TASK_ID"] = run_id
            env["VF_TASK_JSON"] = json.dumps(synthetic_task, ensure_ascii=False)
            proc = subprocess.run(shlex.split(scraper_cmd), env=env, capture_output=True, text=True, timeout=7200)
            if proc.returncode == 0:
                log(f"定时抓取任务 ({slot_key}) 执行成功")
                return True
            combined_out = (proc.stdout or "") + "\n" + (proc.stderr or "")
            already_reported = "VF_RUN_REPORTED:1" in combined_out
            err_tail = ((proc.stderr or proc.stdout or "").strip().splitlines()[-1:] or [f"退出码 {proc.returncode}"])[0]
            safe_err = sanitize_log_text(err_tail, 220)
            log(f"定时抓取脚本返回非零 ({proc.returncode}): {safe_err}")
            if not already_reported:
                try:
                    post_workbench(base_url, api_key, "ops.reportJobRun", {
                        "runId": run_id,
                        "triggerSource": "schedule",
                        "platforms": runnable_platforms,
                        "status": "blocked" if proc.returncode == 42 else "failed",
                        "error": f"定时高赞抓取异常退出：{safe_err}",
                    })
                except Exception:
                    pass
            return False
        except Exception as exc:
            safe_exc = sanitize_log_text(exc, 220)
            log(f"定时抓取脚本异常: {safe_exc}")
            try:
                post_workbench(base_url, api_key, "ops.reportJobRun", {
                    "runId": run_id,
                    "triggerSource": "schedule",
                    "platforms": runnable_platforms,
                    "status": "failed",
                    "error": f"定时抓取守护异常：{safe_exc}",
                })
            except Exception:
                pass
            return False


def main() -> int:
    parser = argparse.ArgumentParser(description="向量森林 Mac mini 1小时浮动心跳与远控队列守护进程")
    parser.add_argument("--url", default=os.environ.get("VF_WORKBENCH_URL", "http://192.168.10.169:4173"), help="工作台地址")
    parser.add_argument("--api-key", default=os.environ.get("VF_AUTOMATION_API_KEY", ""), help="VF_AUTOMATION_API_KEY")
    parser.add_argument("--worker-name", default=os.environ.get("VF_WORKER_NAME", "Mac mini 抓取机"), help="前台展示节点名称")
    parser.add_argument("--scraper-cmd", default=os.environ.get("VF_SCRAPER_CMD", ""), help="实际抓取脚本命令（可选）")
    parser.add_argument("--state-file", default=os.environ.get("VF_WORKER_STATE_FILE", str(Path.home() / ".vf-macmini-worker.json")))
    parser.add_argument("--once", action="store_true", help="仅发送一次心跳并处理当前可领任务后退出")
    args = parser.parse_args()

    if not args.api_key:
        print("错误：请通过 --api-key 或环境变量 VF_AUTOMATION_API_KEY 提供密钥", file=sys.stderr)
        return 2

    cleanup_stale_qr_temp_files()
    host = socket.gethostname()
    state_path = Path(args.state_file)
    state = load_state(state_path)
    cached_config = state.get("config") or {}

    while True:
        now_dt = datetime.now(SH_TZ)
        next_sched_dt, slot_key = compute_next_scheduled_run(cached_config, now_dt, state.get("lastExecutedSlot", ""))
        planned_hb_delay = compute_heartbeat_delay_seconds(cached_config)
        actual_sleep_sec = planned_hb_delay
        if next_sched_dt:
            sec_to_sched = (next_sched_dt - now_dt).total_seconds()
            if sec_to_sched > 0:
                actual_sleep_sec = max(15, min(planned_hb_delay, int(sec_to_sched) + 2))

        reported_sleep_sec = actual_sleep_sec
        reported_sched_iso = next_sched_dt.isoformat() if next_sched_dt else ""
        latest_server_worker: dict | None = None

        try:
            hb_resp = post_workbench(args.url, args.api_key, "ops.workerHeartbeat", {
                "workerId": "macmini",
                "workerName": args.worker_name,
                "host": host,
                "state": "idle",
                "nextHeartbeatInSeconds": actual_sleep_sec,
                "nextScheduledRunAt": reported_sched_iso,
                **safe_collect_metrics_and_health(),
                "claimNext": True,
            })
            if isinstance(hb_resp.get("worker"), dict):
                latest_server_worker = hb_resp["worker"]
            new_cfg = hb_resp.get("config")
            if isinstance(new_cfg, dict):
                cached_config = new_cfg
                state["config"] = cached_config
                save_state(state_path, state)
                now_cfg_dt = datetime.now(SH_TZ)
                next_sched_dt, slot_key = compute_next_scheduled_run(cached_config, now_cfg_dt, state.get("lastExecutedSlot", ""))
                actual_sleep_sec = planned_hb_delay
                if next_sched_dt:
                    sec_to_sched = (next_sched_dt - now_cfg_dt).total_seconds()
                    if sec_to_sched > 0:
                        actual_sleep_sec = max(15, min(planned_hb_delay, int(sec_to_sched) + 2))

            sched_str = next_sched_dt.strftime("%Y-%m-%d %H:%M") if next_sched_dt else "已暂停"
            log(f"心跳上报成功 | 下次唤醒约 {round(actual_sleep_sec / 60, 1)} 分钟后 | 下次定时抓取: {sched_str}")

            hb_resets = hb_resp.get("accountResets") if isinstance(hb_resp, dict) else []
            if isinstance(hb_resets, list) and hb_resets:
                process_account_resets(args.url, args.api_key, host, hb_resets)

            task = hb_resp.get("claimedTask")
            while task:
                task = execute_claimed_task(args.url, args.api_key, task, args.scraper_cmd)

        except Exception as exc:
            log(f"心跳请求失败（稍后重试）: {exc}")

        if args.once:
            return 0

        now_after = datetime.now(SH_TZ)
        if next_sched_dt and slot_key and state.get("lastExecutedSlot") != slot_key:
            sec_until_sched = (next_sched_dt - now_after).total_seconds()
            if sec_until_sched <= 0:
                log(f"到达浮动定时抓取时间点 ({slot_key})，自动触发定时任务")
                state["lastExecutedSlot"] = slot_key
                save_state(state_path, state)
                run_scheduled_scrape_job(
                    args.url,
                    args.api_key,
                    host,
                    slot_key,
                    cached_config,
                    args.scraper_cmd,
                    server_worker=latest_server_worker,
                )
                continue
            actual_sleep_sec = max(15, min(planned_hb_delay, int(sec_until_sched) + 2))

        final_sleep_sec = max(15, actual_sleep_sec)
        final_sched_iso = next_sched_dt.isoformat() if next_sched_dt else ""
        if abs(final_sleep_sec - reported_sleep_sec) > 20 or final_sched_iso != reported_sched_iso:
            try:
                post_workbench(args.url, args.api_key, "ops.workerHeartbeat", {
                    "workerId": "macmini",
                    "workerName": args.worker_name,
                    "host": host,
                    "state": "idle",
                    "nextHeartbeatInSeconds": final_sleep_sec,
                    "nextScheduledRunAt": final_sched_iso,
                    "claimNext": False,
                })
            except Exception:
                pass

        sleep_with_command_polling(args.url, args.api_key, host, final_sleep_sec)


if __name__ == "__main__":
    raise SystemExit(main())
