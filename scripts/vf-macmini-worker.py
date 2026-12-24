#!/usr/bin/env python3
"""
向量森林 · Mac mini 低频心跳与串行任务队列守护脚本
- 默认每 1 小时（带 ±10 分钟随机浮动）向中台发送一次心跳并同步最新抓取规则；
- 定时抓取时间在基准时间前后按 scheduleJitterMinutes（默认 ±30 分钟）随机偏移，防整点机械特征；
- 严格单机串行执行队列任务，跑完当前单后自动检查是否有下一单，全部清空后再休眠。
"""

from __future__ import annotations

import argparse
import base64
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
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

SH_TZ = ZoneInfo("Asia/Shanghai")

PLATFORM_LOGIN_URLS = {
    "xiaohongshu": "https://www.xiaohongshu.com/explore",
    "douyin": "https://www.douyin.com/",
    "bilibili": "https://www.bilibili.com/",
    "x": "https://x.com/home",
    "tiktok": "https://www.tiktok.com/",
    "instagram": "https://www.instagram.com/",
}


def log(msg: str) -> None:
    now = datetime.now(SH_TZ).strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{now}] {msg}", flush=True)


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


def clear_local_blocked_account_state(platform: str, slot: str) -> None:
    """当扫码核验确认浏览器 Cookie 已恢复在线时，同步清除本地挂起状态文件里的 blocked 标记。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    if platform == "xiaohongshu":
        slot_file = Path(os.environ.get("VF_XHS_SLOT_STATE_FILE", str(Path.home() / ".vf-xhs-accounts-state.json")))
        if slot_file.is_file():
            try:
                raw = json.loads(slot_file.read_text(encoding="utf-8"))
                if isinstance(raw, dict) and isinstance(raw.get("slots"), dict):
                    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
                    raw["slots"][clean_slot] = {"status": "ok", "lastSuccessAt": now_iso}
                    slot_file.write_text(json.dumps(raw, ensure_ascii=False, indent=2), encoding="utf-8")
            except Exception:
                pass
        return

    p_file = Path(os.environ.get("VF_PLATFORM_STATE_FILE", str(Path.home() / ".vf-platform-accounts-state.json")))
    if p_file.is_file():
        try:
            raw = json.loads(p_file.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and platform in raw:
                raw[platform] = {"status": "ok", "slot": slot or "default", "checkedAt": now_iso}
                p_file.write_text(json.dumps(raw, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass


def _check_chromium_cookie_presence(app_dir: Path) -> dict[str, bool]:
    """只读检查 Ego Lite 本地 Cookies 元数据表是否存在未过期登录会话名（不读取任何 cookie 值，不触发网络请求）。"""
    res = {
        "douyin": False,
        "xiaohongshu": False,
        "bilibili": False,
        "x": False,
        "tiktok": False,
        "instagram": False,
    }
    if not app_dir.is_dir():
        return res
    now_chrome = int((time.time() + 11644473600) * 1_000_000)
    for db_path in sorted(app_dir.glob("*/Cookies")):
        try:
            con = sqlite3.connect(f"file:{db_path}?mode=ro&immutable=1", uri=True, timeout=1.5)
            rows = con.execute(
                "SELECT host_key, name, expires_utc FROM cookies "
                "WHERE host_key LIKE '%douyin.com' OR host_key LIKE '%xiaohongshu.com' "
                "OR host_key LIKE '%bilibili.com' OR host_key LIKE '%x.com' "
                "OR host_key LIKE '%tiktok.com' OR host_key LIKE '%instagram.com'"
            ).fetchall()
            con.close()
        except Exception:
            continue
        active = [(h or "", n or "") for h, n, exp in rows if not exp or exp > now_chrome]
        dy_names = {n for h, n in active if "douyin.com" in h}
        xhs_names = {n for h, n in active if "xiaohongshu.com" in h}
        bili_names = {n for h, n in active if "bilibili.com" in h}
        x_names = {n for h, n in active if h == "x.com" or h.endswith(".x.com")}
        tt_names = {n for h, n in active if "tiktok.com" in h}
        ig_names = {n for h, n in active if "instagram.com" in h}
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


def probe_all_accounts_health() -> dict:
    """汇总国内外六平台（小红书双小号、抖音、B站、X、TikTok、Instagram）实时在线状态随心跳上报。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    citro_base = Path.home() / "Library" / "Application Support" / "Citro Labs"
    default_presence = _check_chromium_cookie_presence(citro_base / "ego lite")
    backup_presence = _check_chromium_cookie_presence(citro_base / "ego-lite-backup")
    has_ego_dir = (citro_base / "ego lite").is_dir() or (citro_base / "ego-lite-backup").is_dir()

    saved_xhs = load_xhs_accounts_slots()
    xhs_out: dict = {}
    for slot, pres in [("default", default_presence), ("xhs-backup", backup_presence)]:
        prev = saved_xhs.get(slot) if isinstance(saved_xhs.get(slot), dict) else {}
        if prev.get("status") == "blocked":
            xhs_out[slot] = prev
        elif pres.get("xiaohongshu"):
            xhs_out[slot] = {
                "status": "ok",
                "lastSuccessAt": prev.get("lastSuccessAt") or now_iso,
            }
        elif prev:
            xhs_out[slot] = prev

    plat_state = load_platform_accounts_state()

    def _eval_single(plat_key: str, label: str) -> dict:
        prev = plat_state.get(plat_key) if isinstance(plat_state.get(plat_key), dict) else {}
        if prev.get("status") == "blocked":
            return prev
        if default_presence.get(plat_key):
            return {"status": "ok", "slot": "default", "checkedAt": now_iso}
        if backup_presence.get(plat_key):
            return {"status": "ok", "slot": "xhs-backup", "checkedAt": now_iso}
        if has_ego_dir:
            return {"status": "offline", "slot": "default", "checkedAt": now_iso, "reason": f"未检测到有效 {label} 登录态"}
        return {}

    douyin_account = _eval_single("douyin", "抖音")
    x_account = _eval_single("x", "X")
    tiktok_account = _eval_single("tiktok", "TikTok")
    instagram_account = _eval_single("instagram", "Instagram")

    bili_py = Path("/Users/huangbai/orca/projects/Home/topic-assistant-public/backend/.venv/bin/python")
    bili_prev = plat_state.get("bilibili") if isinstance(plat_state.get("bilibili"), dict) else {}
    if bili_prev.get("status") == "blocked":
        bilibili_account = bili_prev
    elif default_presence.get("bilibili") or backup_presence.get("bilibili") or bili_py.is_file():
        bilibili_account = {"status": "ok", "checkedAt": now_iso}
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


def collect_system_metrics() -> dict:
    """使用 Python 标准库与 macOS 原生命令采集 CPU/负载/内存/本机磁盘/外接 NAS 盘与 Ego Lite 进程占用。"""
    now_iso = datetime.now(SH_TZ).isoformat()
    cores = os.cpu_count() or 1
    try:
        la1, la5, la15 = os.getloadavg()
    except Exception:
        la1, la5, la15 = 0.0, 0.0, 0.0

    # CPU 实时总占用（按核心数折算到 0..100%）
    cpu_pct: float | None = None
    try:
        ps_cpu = subprocess.run(
            ["/bin/ps", "-A", "-o", "%cpu="],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if ps_cpu.returncode == 0:
            total_core_pct = sum(float(x) for x in ps_cpu.stdout.split() if x.strip())
            cpu_pct = round(min(100.0, max(0.0, total_core_pct / max(1, cores))), 1)
    except Exception:
        cpu_pct = round(min(100.0, max(0.0, (la1 / max(1, cores)) * 100.0)), 1)

    # 物理总内存与已用内存（macOS vm_stat）
    mem_total_gb: float | None = None
    mem_used_gb: float | None = None
    mem_pct: float | None = None
    try:
        sys_mem = subprocess.run(
            ["/usr/sbin/sysctl", "-n", "hw.memsize"],
            capture_output=True,
            text=True,
            timeout=2,
        )
        total_bytes = int(sys_mem.stdout.strip())
        mem_total_gb = round(total_bytes / (1024 ** 3), 2)

        vm_out = subprocess.run(["/usr/bin/vm_stat"], capture_output=True, text=True, timeout=2).stdout
        ps_match = re.search(r"page size of (\d+) bytes", vm_out)
        page_size = int(ps_match.group(1)) if ps_match else 16384
        pages: dict[str, int] = {}
        for line in vm_out.splitlines():
            if ":" not in line:
                continue
            k, v = line.split(":", 1)
            num_str = v.strip().rstrip(".")
            if num_str.isdigit():
                pages[k.strip()] = int(num_str)
        used_pages = (
            pages.get("Pages active", 0)
            + pages.get("Pages wired down", 0)
            + pages.get("Pages occupied by compressor", 0)
        )
        used_bytes = min(total_bytes, used_pages * page_size)
        mem_used_gb = round(used_bytes / (1024 ** 3), 2)
        mem_pct = round((used_bytes / total_bytes) * 100.0, 1) if total_bytes > 0 else None
    except Exception:
        pass

    # 本机磁盘空间
    disk_free_gb: float | None = None
    disk_total_gb: float | None = None
    disk_used_pct: float | None = None
    try:
        du = shutil.disk_usage("/")
        disk_total_gb = round(du.total / (1024 ** 3), 1)
        disk_free_gb = round(du.free / (1024 ** 3), 1)
        disk_used_pct = round(((du.total - du.free) / du.total) * 100.0, 1) if du.total > 0 else None
    except Exception:
        pass

    # 外接 NAS 素材盘（SANDISK ELE）挂载检测
    nas_candidates = [
        Path(os.environ.get("VF_NAS_MOUNT_PATH", "/Volumes/SANDISK ELE")),
        Path("/Volumes/SANDISK_ELE"),
    ]
    nas_mounted = False
    nas_free_gb: float | None = None
    nas_total_gb: float | None = None
    nas_name = "SANDISK ELE"
    for cand in nas_candidates:
        try:
            if cand.exists() and os.path.ismount(cand):
                nas_mounted = True
                nas_name = cand.name
                ndu = shutil.disk_usage(cand)
                nas_total_gb = round(ndu.total / (1024 ** 3), 1)
                nas_free_gb = round(ndu.free / (1024 ** 3), 1)
                break
        except Exception:
            continue

    # 系统开机连续运行时长
    uptime_seconds: int | None = None
    try:
        bt = subprocess.run(
            ["/usr/sbin/sysctl", "-n", "kern.boottime"],
            capture_output=True,
            text=True,
            timeout=2,
        ).stdout
        m_sec = re.search(r"sec\s*=\s*(\d+)", bt)
        if m_sec:
            uptime_seconds = max(0, int(time.time()) - int(m_sec.group(1)))
    except Exception:
        pass

    # Ego Lite 浏览器进程数与 RSS 内存汇总
    ego_proc_count = 0
    ego_mem_mb = 0
    try:
        ps_ego = subprocess.run(
            ["/bin/ps", "-axo", "rss=,comm="],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if ps_ego.returncode == 0:
            rss_kb_sum = 0
            for raw_line in ps_ego.stdout.splitlines():
                parts = raw_line.strip().split(None, 1)
                if len(parts) != 2 or not parts[0].isdigit():
                    continue
                comm_lower = parts[1].lower()
                if "ego lite" in comm_lower or "ego-browser" in comm_lower:
                    ego_proc_count += 1
                    rss_kb_sum += int(parts[0])
            ego_mem_mb = int(round(rss_kb_sum / 1024.0))
    except Exception:
        pass

    return {
        "cpuPercent": cpu_pct,
        "loadAvg1m": round(la1, 2),
        "loadAvg5m": round(la5, 2),
        "loadAvg15m": round(la15, 2),
        "cpuCores": cores,
        "memUsedGb": mem_used_gb,
        "memTotalGb": mem_total_gb,
        "memPercent": mem_pct,
        "diskFreeGb": disk_free_gb,
        "diskTotalGb": disk_total_gb,
        "diskUsedPercent": disk_used_pct,
        "nasMounted": nas_mounted,
        "nasName": nas_name,
        "nasFreeGb": nas_free_gb,
        "nasTotalGb": nas_total_gb,
        "uptimeSeconds": uptime_seconds,
        "egoProcessCount": ego_proc_count,
        "egoMemMb": ego_mem_mb,
        "collectedAt": now_iso,
    }


def load_state(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def _run_curl_post(endpoint: str, api_key: str, body_str: str, timeout_s: int = 25) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            "/usr/bin/curl",
            "--noproxy",
            "*",
            "-sS",
            "--max-time",
            str(timeout_s),
            "-w",
            "\n__HTTP_STATUS__:%{http_code}",
            "-X",
            "POST",
            endpoint,
            "-H",
            "Content-Type: application/json; charset=utf-8",
            "-H",
            f"X-VF-Automation-Key: {api_key}",
            "-H",
            "User-Agent: VF-MacMini-Worker/1.0",
            "--data-binary",
            "@-",
        ],
        input=body_str,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=timeout_s + 5,
    )


def post_workbench(base_url: str, api_key: str, action: str, payload: dict, timeout_s: int = 25) -> dict:
    endpoint = base_url.rstrip("/") + "/api/workbench"
    body_str = json.dumps({"action": action, "input": payload}, ensure_ascii=False)
    proc = _run_curl_post(endpoint, api_key, body_str, timeout_s=timeout_s)
    # 火山引擎大陆机房 443 端口未备案域名 SNI 重置时，自动回退直连同机正式端口 118.196.95.140:4173
    if proc.returncode != 0 and "work.huangbai.online" in endpoint:
        proc = _run_curl_post("http://118.196.95.140:4173/api/workbench", api_key, body_str, timeout_s=timeout_s)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or f"curl exit {proc.returncode}").strip())
    out = proc.stdout or ""
    raw_body, _, code_part = out.rpartition("\n__HTTP_STATUS__:")
    status_code = int(code_part.strip()) if code_part.strip().isdigit() else 0
    if status_code >= 400:
        raise RuntimeError(f"HTTP {status_code}: {raw_body[:240]}")
    return json.loads(raw_body) if raw_body.strip() else {}


def resolve_ego_browser_bin() -> str:
    found = shutil.which("ego-browser")
    if found:
        return found
    for cand in [Path.home() / ".local" / "bin" / "ego-browser", Path("/usr/local/bin/ego-browser")]:
        if cand.is_file():
            return str(cand)
    return "ego-browser"


def open_platform_on_macmini(platform: str, slot: str, target_url: str) -> str:
    """在 Mac mini 对应隔离 Ego Lite 槽位（default / xhs-backup）打开目标平台页面并保留标签页供人工查看/扫码登录。"""
    url = target_url or PLATFORM_LOGIN_URLS.get(platform, "https://www.xiaohongshu.com/explore")
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    ego_bin = resolve_ego_browser_bin()

    if clean_slot == "xhs-backup":
        backup_launcher = Path("/Users/huangbai/orca/projects/Home/topic-reference-kb/scripts/open_backup_egolite.sh")
        if backup_launcher.is_file():
            subprocess.run(["/bin/bash", str(backup_launcher)], capture_output=True, timeout=15)
        cmd = [ego_bin, "--ego-server-name=xhs-backup", "nodejs"]
    else:
        subprocess.run(["/usr/bin/open", "-a", "Ego Lite"], capture_output=True, timeout=10)
        cmd = [ego_bin, "nodejs"]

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
const firstLabel = (tabs.find((t) => t.label) || {{}}).label || "p1";
const page = task.page(firstLabel);
await page.goto(URL_TARGET);
await task.finish({{ keep: [firstLabel] }});
console.log("OPENED_OK:" + firstLabel);
"""
    proc = subprocess.run(
        cmd,
        input=js_script,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=45,
    )
    if proc.returncode != 0:
        err_msg = (proc.stderr or proc.stdout or f"ego-browser exit {proc.returncode}").strip().splitlines()[-1]
        raise RuntimeError(err_msg[:180])

    slot_label = "备用槽 (xhs-backup)" if clean_slot == "xhs-backup" else "默认槽 (default)"
    return f"已在 Mac mini 拉起 {slot_label} 并打开 {platform} 页面，可直接扫码或确认登录态"


def _ego_slot_cmd(clean_slot: str) -> list[str]:
    ego_bin = resolve_ego_browser_bin()
    if clean_slot == "xhs-backup":
        backup_launcher = Path("/Users/huangbai/orca/projects/Home/topic-reference-kb/scripts/open_backup_egolite.sh")
        if backup_launcher.is_file():
            subprocess.run(["/bin/bash", str(backup_launcher)], capture_output=True, timeout=15)
        return [ego_bin, "--ego-server-name=xhs-backup", "nodejs"]
    subprocess.run(["/usr/bin/open", "-a", "Ego Lite"], capture_output=True, timeout=10)
    return [ego_bin, "nodejs"]


def capture_platform_login_qr(platform: str, slot: str, target_url: str) -> tuple[str, str]:
    """在对应隔离槽位打开登录页并截取当前画面（JPEG 压缩后转内存 DataURL，本机临时截图立即 unlink 销毁不落盘）。"""
    url = target_url or PLATFORM_LOGIN_URLS.get(platform, "https://www.xiaohongshu.com/explore")
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    cmd = _ego_slot_cmd(clean_slot)
    space_name = f"vf-login-{platform}-{clean_slot}"

    fd_png, tmp_png_str = tempfile.mkstemp(prefix="vf_qr_", suffix=".png")
    os.close(fd_png)
    fd_jpg, tmp_jpg_str = tempfile.mkstemp(prefix="vf_qr_", suffix=".jpg")
    os.close(fd_jpg)
    tmp_png = Path(tmp_png_str)
    tmp_jpg = Path(tmp_jpg_str)

    try:
        js_script = f"""
const NAME = {json.dumps(space_name)};
const URL_TARGET = {json.dumps(url)};
const SHOT_PATH = {json.dumps(str(tmp_png))};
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
const firstLabel = (tabs.find((t) => t.label) || {{}}).label || "p1";
const page = task.page(firstLabel);
await page.goto(URL_TARGET);
await new Promise((r) => setTimeout(r, 1800));
await page.screenshot({{ path: SHOT_PATH }});
await task.finish({{ keep: [firstLabel] }});
console.log("QR_CAPTURED:" + firstLabel);
"""
        proc = subprocess.run(
            cmd,
            input=js_script,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=50,
        )
        if proc.returncode != 0 or not tmp_png.is_file() or tmp_png.stat().st_size == 0:
            err_msg = (proc.stderr or proc.stdout or f"ego-browser exit {proc.returncode}").strip().splitlines()[-1:]
            raise RuntimeError((err_msg[0] if err_msg else "截图失败")[:180])

        mime = "image/png"
        chosen_file = tmp_png
        sips_proc = subprocess.run(
            ["/usr/bin/sips", "-Z", "1040", "-s", "format", "jpeg", "-s", "formatOptions", "72", str(tmp_png), "--out", str(tmp_jpg)],
            capture_output=True,
            timeout=10,
        )
        if sips_proc.returncode == 0 and tmp_jpg.is_file() and tmp_jpg.stat().st_size > 0:
            mime = "image/jpeg"
            chosen_file = tmp_jpg

        encoded = base64.b64encode(chosen_file.read_bytes()).decode("ascii")
        data_url = f"data:{mime};base64,{encoded}"
        slot_label = "备用槽 (xhs-backup)" if clean_slot == "xhs-backup" else "默认槽 (default)"
        return f"已截取 {slot_label} {platform} 实时画面（本机临时文件已销毁，工作台内存保留 3 分钟）", data_url
    finally:
        tmp_png.unlink(missing_ok=True)
        tmp_jpg.unlink(missing_ok=True)


def verify_platform_login(platform: str, slot: str) -> str:
    """扫码完成后实时复检对应隔离目录的登录 Cookie；若已登录成功，自动清除 blocked 标记并关闭临时扫码标签页。"""
    clean_slot = "xhs-backup" if slot == "xhs-backup" else "default"
    citro_base = Path.home() / "Library" / "Application Support" / "Citro Labs"
    target_dir = citro_base / ("ego-lite-backup" if clean_slot == "xhs-backup" else "ego lite")

    # 先让浏览器轻触同步一次会话并视结果关闭临时扫码空间
    space_name = f"vf-login-{platform}-{clean_slot}"
    pres = _check_chromium_cookie_presence(target_dir)
    if not pres.get(platform):
        # 再给 Chromium 1 秒落盘 Cookie 后复查一次
        time.sleep(1.2)
        pres = _check_chromium_cookie_presence(target_dir)

    if pres.get(platform):
        clear_local_blocked_account_state(platform, clean_slot)
        try:
            ego_bin = resolve_ego_browser_bin()
            cmd = [ego_bin, "--ego-server-name=xhs-backup", "nodejs"] if clean_slot == "xhs-backup" else [ego_bin, "nodejs"]
            close_js = f"""
const NAME = {json.dumps(space_name)};
const entry = (await listTaskSpaces()).find((s) => s.name === NAME);
if (entry) {{
  const task = entry.ownership === "user"
    ? await claimTaskSpace(NAME)
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(NAME)
      : await useTaskSpace(NAME);
  await task.finish({{ keep: [] }});
}}
"""
            subprocess.run(cmd, input=close_js, capture_output=True, text=True, timeout=20)
        except Exception:
            pass
        return f"扫码核验通过：{platform}（{clean_slot}）登录态已恢复正常，并已自动关闭临时扫码标签页"

    return f"暂未检测到 {platform}（{clean_slot}）有效登录会话，请确认手机端已点确认登录，或点刷新二维码重试"


def recycle_idle_browsers() -> str:
    """温和退出空闲 Ego Lite 浏览器进程以释放驻留内存（绝不清理任何 Profile / Cookie 目录）。"""
    before = collect_system_metrics()
    before_procs = int(before.get("egoProcessCount") or 0)
    before_mb = int(before.get("egoMemMb") or 0)
    if before_procs == 0:
        return "当前没有驻留的 Ego Lite 浏览器进程，内存已处于干净状态"

    # 1. 优先通过 macOS AppleEvents 请求优雅退出，确保 SQLite Cookies 正常刷盘关闭
    try:
        subprocess.run(
            ["/usr/bin/osascript", "-e", 'tell application "Ego Lite" to quit'],
            capture_output=True,
            timeout=6,
        )
    except Exception:
        pass

    time.sleep(1.5)

    # 2. 若仍有残留主进程（例如多实例 --user-data-dir 备用槽），仅对 Ego Lite 主程序发温和 SIGTERM（绝不用 SIGKILL）
    try:
        ps_out = subprocess.run(["/bin/ps", "-axo", "pid=,comm="], capture_output=True, text=True, timeout=3).stdout
        for raw_line in ps_out.splitlines():
            parts = raw_line.strip().split(None, 1)
            if len(parts) != 2 or not parts[0].isdigit():
                continue
            comm = parts[1]
            if comm.endswith("Ego Lite") or "Ego Lite.app/Contents/MacOS/Ego Lite" in comm:
                try:
                    os.kill(int(parts[0]), signal.SIGTERM)
                except Exception:
                    pass
    except Exception:
        pass

    time.sleep(1.5)
    after = collect_system_metrics()
    after_mb = int(after.get("egoMemMb") or 0)
    freed_mb = max(0, before_mb - after_mb)
    return f"已温和关闭空闲 Ego Lite 浏览器（释放约 {freed_mb} MB 内存，各账号登录态完整保留）"


def handle_control_command(base_url: str, api_key: str, host: str, cmd_obj: dict) -> None:
    cmd_id = cmd_obj.get("id", "")
    cmd_type = cmd_obj.get("command", "")
    platform = cmd_obj.get("platform", "")
    slot = cmd_obj.get("slot", "default")
    target_url = cmd_obj.get("targetUrl", "")
    log(f"收到工作台远程控制指令 {cmd_id}: {cmd_type} | platform={platform} | slot={slot}")

    try:
        qr_data_url = ""
        if cmd_type == "open_platform":
            summary = open_platform_on_macmini(platform, slot, target_url)
        elif cmd_type == "capture_login_qr":
            summary, qr_data_url = capture_platform_login_qr(platform, slot, target_url)
        elif cmd_type == "verify_login":
            summary = verify_platform_login(platform, slot)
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
            "resultSummary": summary,
            "systemMetrics": collect_system_metrics(),
            **probe_all_accounts_health(),
        }
        if qr_data_url:
            report_payload["qrImageDataUrl"] = qr_data_url

        post_workbench(base_url, api_key, "ops.reportWorkerCommand", report_payload)
        log(f"远程指令 {cmd_id} 执行完成: {summary}")
    except Exception as exc:
        log(f"远程指令 {cmd_id} 执行失败: {exc}")
        try:
            post_workbench(base_url, api_key, "ops.reportWorkerCommand", {
                "commandId": cmd_id,
                "status": "failed",
                "host": host,
                "error": str(exc)[:200],
                "systemMetrics": collect_system_metrics(),
                **probe_all_accounts_health(),
            })
        except Exception:
            pass


def sleep_with_command_polling(base_url: str, api_key: str, host: str, total_sleep_sec: int) -> None:
    """在 1 小时低频心跳休眠期间，通过轻量长轮询（每次 20s）秒级响应前台的一键打开窗口与刷新负载指令。"""
    deadline = time.monotonic() + max(5, total_sleep_sec)
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        wait_ms = int(min(20.0, max(1.0, remaining)) * 1000)
        try:
            resp = post_workbench(
                base_url,
                api_key,
                "ops.pollWorkerCommands",
                {"workerId": "macmini", "waitMs": wait_ms},
                timeout_s=max(10, int(wait_ms / 1000) + 10),
            )
            commands = resp.get("commands") if isinstance(resp, dict) else []
            if isinstance(commands, list) and commands:
                for cmd_obj in commands:
                    if isinstance(cmd_obj, dict) and cmd_obj.get("id"):
                        handle_control_command(base_url, api_key, host, cmd_obj)
        except Exception as exc:
            # 网络抖动或远端暂未升级该接口时退回安静本地 sleep，不刷屏、不中断守护循环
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
    ratio = int(digest[:8], 16) / 0xFFFFFFFF  # 0.0 ~ 1.0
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

    for day_offset in range(0, 16):
        day = (now_dt + timedelta(days=day_offset)).date()
        iso_weekday = day.isoweekday()  # 1=Mon .. 7=Sun

        if freq in ("weekly", "twice_weekly") and iso_weekday not in weekdays:
            continue
        if freq == "every_3_days" and (day.toordinal() % 3 != 0):
            continue

        slot_key = f"{freq}:{day.isoformat()}:{hh:02d}:{mm:02d}"
        if slot_key == last_slot_key:
            continue

        base_dt = datetime(day.year, day.month, day.day, hh, mm, 0, tzinfo=SH_TZ)
        scheduled_dt = base_dt + timedelta(seconds=slot_jitter_seconds(slot_key, jitter_min))

        # 若今天这个浮动时间点还没过（或刚过不到 20 分钟且尚未执行），即可作为下一次触发点
        if scheduled_dt >= now_dt - timedelta(minutes=20):
            return scheduled_dt, slot_key

    return None, ""


def compute_heartbeat_delay_seconds(config: dict) -> int:
    interval_min = max(5, min(360, int((config or {}).get("heartbeatIntervalMinutes") or 60)))
    jitter_min = max(0, min(interval_min // 2, int((config or {}).get("heartbeatJitterMinutes") if config and "heartbeatJitterMinutes" in config else 10)))
    low = max(60, (interval_min - jitter_min) * 60)
    high = max(low, (interval_min + jitter_min) * 60)
    return random.randint(low, high)


def execute_claimed_task(base_url: str, api_key: str, task: dict, scraper_cmd: str) -> dict | None:
    task_id = task.get("id", "")
    title = task.get("title", "抓取任务")
    platforms = task.get("platforms") or []
    keywords = task.get("keywords") or []
    log(f"开始串行执行队列任务 {task_id}: {title} | 平台={platforms} | 关键词={keywords}")

    post_workbench(base_url, api_key, "ops.updateWorkerTask", {
        "taskId": task_id,
        "status": "running",
        "progress": f"已启动任务：{', '.join(platforms)}（共 {len(keywords)} 个关键词）",
        "progressPercent": 15,
    })

    if not scraper_cmd:
        # 未绑定具体抓取命令时：仅做连通性联调回执，不伪造入库数据
        time.sleep(1.0)
        res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
            "taskId": task_id,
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
    env["VF_TASK_JSON"] = json.dumps(task, ensure_ascii=False)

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
            res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
                "taskId": task_id,
                "status": "succeeded",
                "resultSummary": summary_line[0][:200],
                "progressPercent": 100,
                "systemMetrics": collect_system_metrics(),
                **probe_all_accounts_health(),
                "claimNext": True,
            })
            log(f"队列任务 {task_id} 执行成功: {summary_line[0][:120]}")
            return res.get("nextTask")

        err_tail = ((proc.stderr or proc.stdout or "").strip().splitlines()[-1:] or [f"退出码 {proc.returncode}"])[0]
        res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
            "taskId": task_id,
            "status": "failed",
            "error": f"抓取脚本异常退出：{err_tail[:220]}",
            "systemMetrics": collect_system_metrics(),
            **probe_all_accounts_health(),
            "claimNext": True,
        })
        log(f"队列任务 {task_id} 执行失败: {err_tail[:160]}")
        return res.get("nextTask")
    except Exception as exc:
        res = post_workbench(base_url, api_key, "ops.updateWorkerTask", {
            "taskId": task_id,
            "status": "failed",
            "error": f"守护进程调用异常：{str(exc)[:220]}",
            "claimNext": True,
        })
        log(f"队列任务 {task_id} 异常: {exc}")
        return res.get("nextTask")


def main() -> int:
    parser = argparse.ArgumentParser(description="向量森林 Mac mini 1小时浮动心跳与队列守护进程")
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

    host = socket.gethostname()
    state_path = Path(args.state_file)
    state = load_state(state_path)
    cached_config = state.get("config") or {}

    while True:
        now_dt = datetime.now(SH_TZ)
        next_sched_dt, slot_key = compute_next_scheduled_run(cached_config, now_dt, state.get("lastExecutedSlot", ""))
        hb_delay = compute_heartbeat_delay_seconds(cached_config)

        try:
            hb_resp = post_workbench(args.url, args.api_key, "ops.workerHeartbeat", {
                "workerId": "macmini",
                "workerName": args.worker_name,
                "host": host,
                "state": "idle",
                "nextHeartbeatInSeconds": hb_delay,
                "nextScheduledRunAt": next_sched_dt.isoformat() if next_sched_dt else "",
                "systemMetrics": collect_system_metrics(),
                **probe_all_accounts_health(),
                "claimNext": True,
            })
            cached_config = hb_resp.get("config") or cached_config
            state["config"] = cached_config
            next_sched_dt, slot_key = compute_next_scheduled_run(cached_config, datetime.now(SH_TZ), state.get("lastExecutedSlot", ""))
            hb_delay = compute_heartbeat_delay_seconds(cached_config)
            save_state(state_path, state)

            sched_str = next_sched_dt.strftime("%Y-%m-%d %H:%M") if next_sched_dt else "已暂停"
            log(f"心跳上报成功 | 下次心跳约 {round(hb_delay / 60, 1)} 分钟后 | 下次定时抓取: {sched_str}")

            task = hb_resp.get("claimedTask")
            while task:
                task = execute_claimed_task(args.url, args.api_key, task, args.scraper_cmd)

        except urllib.error.HTTPError as err:
            log(f"心跳请求 HTTP {err.code}: {err.reason}")
        except Exception as exc:
            log(f"心跳请求失败（稍后按浮动周期重试）: {exc}")

        if args.once:
            return 0

        # 计算休眠时长：取「1小时浮动心跳间隔」与「距离下次定时抓取触发点」的较小值
        now_after = datetime.now(SH_TZ)
        sleep_sec = hb_delay
        if next_sched_dt:
            sec_until_sched = (next_sched_dt - now_after).total_seconds()
            if sec_until_sched <= 0 and slot_key and state.get("lastExecutedSlot") != slot_key:
                log(f"到达浮动定时抓取时间点 ({slot_key})，自动触发定时任务")
                state["lastExecutedSlot"] = slot_key
                save_state(state_path, state)
                if args.scraper_cmd:
                    synthetic_task = {
                        "id": f"sched-{int(time.time())}",
                        "kind": "weekly_hot",
                        "triggerSource": "schedule",
                        "title": f"定时高赞抓取 ({slot_key})",
                        "platforms": cached_config.get("platforms") or [],
                        "keywords": cached_config.get("keywords") or [],
                        "thresholds": cached_config.get("thresholds") or {},
                        "overseas": cached_config.get("overseas") or {},
                    }
                    try:
                        env = os.environ.copy()
                        env["VF_WORKBENCH_URL"] = args.url
                        env["VF_AUTOMATION_API_KEY"] = args.api_key
                        env["VF_TASK_JSON"] = json.dumps(synthetic_task, ensure_ascii=False)
                        subprocess.run(shlex.split(args.scraper_cmd), env=env, timeout=7200)
                    except Exception as exc:
                        log(f"定时抓取脚本异常: {exc}")
                continue
            elif sec_until_sched > 0:
                sleep_sec = min(hb_delay, int(sec_until_sched) + 2)

        sleep_with_command_polling(args.url, args.api_key, host, max(15, sleep_sec))


if __name__ == "__main__":
    raise SystemExit(main())
