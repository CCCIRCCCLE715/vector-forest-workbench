#!/usr/bin/env python3
"""
向量森林 · Mac mini 国内外六平台（小红书 / 抖音 / B站 / X / TikTok / Instagram）真实低频防风控抓取与巡航执行器
专为挂载到 `vf_macmini_worker.py --scraper-cmd` 设计：

核心防风控、安全与合规机制：
1. 凭据零暴露与强制加密传输：采用 Python `urllib.request` 内存直连（对非本机回环地址强制要求 `https://` 加密传输并支持私有 CA 证书校验，绝不在进程参数中暴露密钥，绝不回退明文 HTTP）；
2. 风控挂起与待核验前置熔断：任何平台若处于 `blocked` / `pending_verify` / `offline` 状态，在验证通过解锁前拒绝访问原站；
3. 整轮总额度与每平台共用收藏尝试预算：
   - 打开任何平台/关键词前先检查整轮剩余 `remaining_run_quota = max_per_run - len(collected_by_id)`，为 0 立即停步；
   - X 多词轮换搜索与首页刷流共用同一平台 `plat_bookmark_remaining`（按实际点击尝试 `bookmarkAttempts` 立即扣减，整轮最多 4 次）；
   - 完整保留 `alreadyBookmarked` / `newlyBookmarked` 区分；
4. 每批次即时取消响应与尝试号隔离：每次检索/刷流前后及入库前携带 `attemptId` 复查工作台取消信号，一旦取消立即丢弃未提交结果、关闭空间并退出，绝不写入新卡片或运行记录；
5. 统一部分成功 / 失败 / 被拦语义、按字节数自动分批入库与单次安全关空间：
   - 空间关闭按槽位去重且捕获一切关闭异常计入 `exec_errors`，绝不中断落盘与告警上报；
   - 入库数据按 UTF-8 序列化字节数（<=750KB/批）自动分批提交并累加统计，避免多张内嵌封面触发请求体超限。
"""

from __future__ import annotations

import argparse
import fcntl
import html
import ipaddress
import json
import os
import random
import re
import shutil
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

KB_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(KB_ROOT / "scripts"))
try:
    from kb_store import compute_permanent_fields  # type: ignore
    from merge_and_clean import canonical_key, is_own_video  # type: ignore
except Exception:
    import hashlib as _fb_hashlib

    def compute_permanent_fields(plat: str, cid: str, url: str, title: str, author: str) -> tuple[str, str, str]:
        pid = cid.split(":", 1)[1] if ":" in cid else cid
        deeplink = f"xhsdiscover://item/{pid}" if plat == "xiaohongshu" and re.fullmatch(r"[0-9a-f]{24}", pid, re.I) else ""
        return pid, deeplink, url

    def canonical_key(url: str, fallback_plat: str = "") -> tuple[str, str]:
        u = str(url or "").strip()
        parsed = urllib.parse.urlparse(u)
        host = (parsed.hostname or "").lower()
        path = (parsed.path or "").rstrip("/")
        plat = (fallback_plat or "").lower().strip()
        if "xiaohongshu.com" in host or "xhslink.com" in host or plat in ("xhs", "xiaohongshu"):
            m = re.search(r"/(?:explore|search_result|discovery/item)/([0-9a-fA-F]{16,32})", path)
            if m:
                return "xiaohongshu", f"xiaohongshu:{m.group(1).lower()}"
            plat = "xiaohongshu"
        elif "douyin.com" in host or "iesdouyin.com" in host or plat == "douyin":
            m = re.search(r"/(?:video|note|slides)/(\d+)", path) or re.search(r"modal_id=(\d+)", parsed.query or "")
            if m:
                return "douyin", f"douyin:{m.group(1)}"
            plat = "douyin"
        elif "bilibili.com" in host or "b23.tv" in host or plat == "bilibili":
            m = re.search(r"/video/(BV[0-9A-Za-z]+|av\d+)", path)
            if m:
                return "bilibili", f"bilibili:{m.group(1)}"
            plat = "bilibili"
        elif "instagram.com" in host or plat == "instagram":
            m = re.search(r"/(?:reel|reels|p|tv)/([A-Za-z0-9_-]+)", path)
            if m:
                return "instagram", f"instagram:{m.group(1)}"
            plat = "instagram"
        elif host.endswith("x.com") or host.endswith("twitter.com") or plat in ("x", "twitter"):
            m = re.search(r"/status/(\d+)", path)
            if m:
                return "x", f"x:{m.group(1)}"
            plat = "x"
        elif "tiktok.com" in host or plat == "tiktok":
            m = re.search(r"/video/(\d+)", path)
            if m:
                return "tiktok", f"tiktok:{m.group(1)}"
            plat = "tiktok"
        elif "youtube.com" in host or host == "youtu.be" or plat == "youtube":
            if host == "youtu.be":
                vid = path.lstrip("/").split("/")[0]
            elif path.startswith(("/shorts/", "/embed/", "/live/")):
                segs = [s for s in path.split("/") if s]
                vid = segs[1] if len(segs) >= 2 else ""
            else:
                vid = (urllib.parse.parse_qs(parsed.query or "").get("v") or [""])[0]
            if re.fullmatch(r"[A-Za-z0-9_-]{11}", vid):
                return "youtube", f"youtube:{vid}"
            plat = "youtube"
        elif "hellogithub.com" in host or plat == "hellogithub":
            m = re.search(r"/repository/([^/#?]+/[^/#?]+|[^/#?]+)", path)
            if m:
                slug = re.sub(r"\.git$", "", m.group(1).rstrip("/"), flags=re.I).rstrip("/").lower()
                return "hellogithub", f"hellogithub:{slug}"
            plat = "hellogithub"
        elif "github.com" in host or plat == "github":
            segs = [s for s in path.split("/") if s]
            if len(segs) >= 2 and segs[0].lower() not in {"trending", "topics", "search", "explore", "orgs", "settings", "login", "marketplace"}:
                repo_clean = re.sub(r"\.git$", "", segs[1].rstrip("/"), flags=re.I).rstrip("/")
                return "github", f"github:{segs[0].lower()}/{repo_clean.lower()}"
            plat = "github"
        plat = plat or "web"
        digest = _fb_hashlib.sha1(u.encode("utf-8")).hexdigest()[:16]
        return plat, f"{plat}:{digest}"

    def is_own_video(author: str, url: str) -> bool:
        a = (author or "").strip().lstrip("@").lower()
        return a in {"黄白", "黄白aigc", "huangbai", "huangbai_", "huangbaiaigc"}

try:
    from vf_topic_ai_analyzer import (  # type: ignore
        clean_title_noise as _clean_scraped_title_noise,
        curate_and_rank_items as curate_scraped_items_with_ai,
        enqueue_pending_cover_uploads,
        enrich_scraped_items_in_place as enrich_scraped_items_with_ai,
        flush_pending_cover_uploads,
        mark_pending_cover_uploads_confirmed,
        normalize_douyin_modal_url,
    )
except Exception:
    _FB_TITLE_NOISE_ONLY_RE = re.compile(
        r"^(?:查看翻译|See\s+translation|Translate\s+post|展开全文|展开|收起|…\s*更多|\.\.\.\s*more)$",
        re.IGNORECASE,
    )
    _FB_TITLE_NOISE_SUFFIX_RE = re.compile(
        r"(?:(?<=[^\u4e00-\u9fff])(?:查看翻译|展开全文)|(?<=[^A-Za-z])(?:See\s+translation|Translate\s+post)|…\s*更多|\.\.\.\s*more)\s*$",
        re.IGNORECASE,
    )

    def _clean_scraped_title_noise(raw_t: str) -> str:
        s = re.sub(r"[\u200b-\u200d\ufeff]", "", str(raw_t or ""))
        s = re.sub(r"\s+", " ", s).strip()
        for _ in range(6):
            if not s:
                break
            if _FB_TITLE_NOISE_ONLY_RE.fullmatch(s):
                return ""
            nxt = _FB_TITLE_NOISE_SUFFIX_RE.sub("", s).strip()
            if nxt == s:
                break
            s = nxt
        return s

    def normalize_douyin_modal_url(raw_u: str) -> str:
        return (raw_u or "").strip()

    def enqueue_pending_cover_uploads(entries: list[dict[str, Any]], error_reason: str = "") -> int:
        return 0

    def mark_pending_cover_uploads_confirmed(saved_ids=None, saved_post_ids=None) -> int:
        return 0

    def flush_pending_cover_uploads(base_url: str, workbench_api_key: str, **kwargs) -> dict[str, int]:
        return {"due": 0, "confirmed": 0, "remaining": 0}

    enrich_scraped_items_with_ai = None  # type: ignore
    curate_scraped_items_with_ai = None  # type: ignore

from vf_overseas_collector import (  # noqa: E402
    build_x_weekly_queries,
    close_overseas_space,
    fetch_cover_as_data_url,
    resolve_overseas_ego_slot,
    run_overseas_ego,
    snapshot_slot_cookie_presence,
)
from vf_public_channels_collector import (  # noqa: E402
    scrape_github_weekly_trending,
    scrape_hellogithub_relevant,
    scrape_youtube_channel_target,
    scrape_youtube_keyword,
)

SH_TZ = ZoneInfo("Asia/Shanghai")
BACKUP_EGO_SCRIPT = KB_ROOT / "scripts" / "open_backup_egolite.sh"
BACKUP_EGO_SERVER = os.environ.get("VF_EGO_SERVER_NAME", "xhs-backup")
XHS_ACCOUNT_SLOTS = [
    s.strip()
    for s in os.environ.get("VF_XHS_SERVER_SLOTS", "default,xhs-backup").split(",")
    if s.strip()
]
XHS_SLOT_STATE_FILE = Path.home() / ".vf-xhs-accounts-state.json"
PLATFORM_STATE_FILE = Path.home() / ".vf-platform-accounts-state.json"
SPACE_NAME = "vf-workbench-hot-search"
TOPIC_ASSISTANT_BACKEND = Path(
    os.environ.get("VF_TOPIC_ASSISTANT_BACKEND", "").strip()
    or str(Path.home() / "orca" / "projects" / "Home" / "topic-assistant-public" / "backend")
)
TOPIC_ASSISTANT_PYTHON = TOPIC_ASSISTANT_BACKEND / ".venv" / "bin" / "python"
RUNS_DIR = Path.home() / ".vf-scraper-runs"


def log(msg: str) -> None:
    now = datetime.now(SH_TZ).strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{now}] {msg}", file=sys.stderr, flush=True)


def parse_strict_bool(val: Any, default: bool = True) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return bool(val)
    if isinstance(val, str):
        s = val.strip().lower()
        if s in ("true", "1", "yes", "on"):
            return True
        if s in ("false", "0", "no", "off", ""):
            return False
    return default


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"安全策略拒绝携密钥请求跟随重定向 ({code})", headers, fp)


def _build_direct_opener(scheme: str) -> urllib.request.OpenerDirector:
    handlers: list[urllib.request.BaseHandler] = [urllib.request.ProxyHandler({}), _NoRedirectHandler()]
    if scheme == "https":
        ca_file = os.environ.get("VF_CA_CERT_FILE", "").strip()
        if ca_file and Path(ca_file).is_file():
            ctx = ssl.create_default_context(cafile=ca_file)
        else:
            ctx = ssl.create_default_context()
        handlers.append(urllib.request.HTTPSHandler(context=ctx))
    return urllib.request.build_opener(*handlers)


def post_workbench(base_url: str, api_key: str, action: str, payload: dict[str, Any], timeout_s: int = 30) -> dict[str, Any]:
    """使用内存直连 HTTPS 请求（对非本机回环地址强制要求 HTTPS，绝不在进程参数暴露 API Key，且严禁降级回退到明文 HTTP）。"""
    if not base_url or not api_key:
        return {}
    endpoint = base_url.rstrip("/") + "/api/workbench"
    parsed = urllib.parse.urlparse(endpoint)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"不支持的工作台协议: {parsed.scheme}")
    host_lower = (parsed.hostname or "").strip().lower()
    is_loopback = host_lower in ("127.0.0.1", "localhost", "::1")
    if parsed.scheme != "https" and not is_loopback:
        raise RuntimeError(f"安全策略拦截：非本机回环地址必须使用 HTTPS 加密传输 ({parsed.scheme}://{host_lower})")

    body_bytes = json.dumps({"action": action, "input": payload}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=body_bytes,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "X-VF-Automation-Key": api_key,
            "User-Agent": "VF-MacMini-Scraper/1.2",
        },
    )
    opener = _build_direct_opener(parsed.scheme)
    try:
        with opener.open(req, timeout=timeout_s) as resp:
            raw_body = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw_body) if raw_body.strip() else {}
    except urllib.error.HTTPError as err:
        err_body = ""
        try:
            err_body = err.read().decode("utf-8", errors="replace")[:240]
        except Exception:
            pass
        raise RuntimeError(f"HTTP {err.code}: {err_body}") from err


def ensure_egolite_slot_running(slot: str) -> str:
    server_name = "" if slot == "default" else slot
    if server_name == "xhs-backup":
        chk = subprocess.run(["/usr/bin/pgrep", "-f", "--", f"--ego-server-name={server_name}"], capture_output=True)
        if chk.returncode != 0 and BACKUP_EGO_SCRIPT.is_file():
            log(f"正在启动独立小号2 Ego Lite ({server_name})...")
            subprocess.run(["bash", str(BACKUP_EGO_SCRIPT)], check=False)
            time.sleep(4.0)
    else:
        chk = subprocess.run(["/usr/bin/pgrep", "-ix", "--", "ego lite"], capture_output=True)
        if chk.returncode != 0:
            log("正在启动默认槽 Ego Lite 实例...")
            subprocess.run(["open", "-a", "/Applications/Ego Lite.app"], capture_output=True, check=False)
            subprocess.run(["open", "-a", "/Applications/ego lite.app"], capture_output=True, check=False)
            time.sleep(4.0)
    return server_name


def _locked_update_json_file(target_path: Path, updater) -> dict[str, Any]:
    """与守护进程共用同一 .lock 独占文件锁与唯一临时文件原子替换（锁内重新读最新值，杜绝跨进程互相覆盖其他槽位状态 P1-15）。"""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    lock_file = target_path.with_suffix(target_path.suffix + ".lock")
    fd = os.open(str(lock_file), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        current: dict[str, Any] = {}
        if target_path.is_file():
            try:
                parsed = json.loads(target_path.read_text(encoding="utf-8"))
                if isinstance(parsed, dict):
                    current = parsed
            except Exception:
                current = {}
        updated = updater(current)
        if not isinstance(updated, dict):
            return current
        unique_tmp = target_path.parent / f".{target_path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            unique_tmp.write_text(json.dumps(updated, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(str(unique_tmp), str(target_path))
        finally:
            unique_tmp.unlink(missing_ok=True)
        return updated
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except Exception:
            pass
        os.close(fd)


def load_xhs_slot_state() -> dict[str, Any]:
    if XHS_SLOT_STATE_FILE.is_file():
        try:
            return json.loads(XHS_SLOT_STATE_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"nextIndex": 0, "slots": {}}


def claim_next_xhs_slot() -> tuple[str, dict[str, Any]]:
    """在文件锁内重新读取最新双小号状态并轮换选槽，绝不用进程启动时的旧快照覆盖守护进程刚写入的 pending_verify/blocked。"""
    picked = {"slot": ""}

    def _pick(cur: dict[str, Any]) -> dict[str, Any]:
        slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
        avail = [sl for sl in XHS_ACCOUNT_SLOTS if (slots.get(sl) or {}).get("status") not in ("blocked", "pending_verify")]
        if not avail:
            cur["slots"] = slots
            return cur
        idx = int(cur.get("nextIndex", 0)) % len(avail)
        picked["slot"] = avail[idx]
        cur["nextIndex"] = int(cur.get("nextIndex", 0)) + 1
        cur["slots"] = slots
        return cur

    latest = _locked_update_json_file(XHS_SLOT_STATE_FILE, _pick)
    return picked["slot"], latest


_SCRAPER_GENERIC_NON_NICK_RE = re.compile(
    r"^(?:登录|立即登录|未登录|扫码登录|请登录|个人主页|主页|首页|我的|我|消息|通知|设置|发布|创作中心|创作服务|"
    r"小红书|抖音|哔哩哔哩|B站|TikTok|Instagram|X|Twitter|"
    r"Log\s*in|Sign\s*in|Sign\s*up|Profile|Home|Explore|Settings|Notifications|Messages|More|Post)$",
    re.IGNORECASE,
)
_SCRAPER_DISALLOWED_NICK_RE = re.compile(
    r"<[a-z!/]|</[a-z]|https?://|data:image/|[\{\}\[\]]|"
    r"\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{3,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|"
    r"\b(?:cookie|set-cookie|authorization|bearer|basic|x-vf-automation-key|api[-_]?key|access[-_]?token|refresh[-_]?token|"
    r"csrf[-_]?token|web[-_]?session|sessionid(?:_ss)?|sid_tt|uid_tt|sessdata|bili_jct|auth_token|ct0|ds_user_id|"
    r"csrftoken|workbench_account|password|passwd|secret|token)\b\s*[:=]|"
    r"\[已过滤页面HTML\]|\[已脱敏凭据\]|\[已脱敏参数\]|\*\*\*REDACTED\*\*\*|\[REDACTED\]",
    re.IGNORECASE,
)
_SCRAPER_RECOVERY_FIELDS = (
    "autoRecovered",
    "recoveredAt",
    "recoveredFromBlockedAt",
    "recoveredKeyword",
    "recoveredReason",
    "verifiedAt",
)


def sanitize_account_nickname(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    collapsed = re.sub(r"[\r\n\t]+", " ", raw).strip()
    if not collapsed or len(collapsed) > 80 or "<" in collapsed or ">" in collapsed:
        return ""
    if _SCRAPER_DISALLOWED_NICK_RE.search(collapsed) or _SCRAPER_GENERIC_NON_NICK_RE.match(collapsed):
        return ""
    return collapsed[:48]


def _extract_plat_slot_nick_map(rec: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    if not isinstance(rec, dict):
        return out
    by_slot = rec.get("accountNamesBySlot")
    if isinstance(by_slot, dict):
        for sl_k, raw_v in by_slot.items():
            if sl_k not in ("default", "xhs-backup"):
                continue
            nick = sanitize_account_nickname(raw_v)
            if nick:
                out[sl_k] = nick
    direct_nick = sanitize_account_nickname(rec.get("accountName"))
    if direct_nick:
        explicit_sl = rec.get("accountNameSlot")
        rec_sl = rec.get("slot")
        if not explicit_sl or not rec_sl or explicit_sl == rec_sl:
            bound_sl = explicit_sl or rec_sl or "default"
            clean_bound = "xhs-backup" if bound_sl == "xhs-backup" else "default"
            if clean_bound not in out:
                out[clean_bound] = direct_nick
    return out


def update_single_xhs_slot_state(slot_key: str, slot_info: dict[str, Any]) -> dict[str, Any]:
    """在文件锁内仅更新指定单槽（如 xhs-backup），保留另一槽（如 default）的并发更新、本槽已清洗昵称与恢复元数据；新增 blocked 清理旧恢复字段，绝不把待核验槽覆盖回旧 ok (P1-15 / P2-1)。"""
    def _merge_slot(cur: dict[str, Any]) -> dict[str, Any]:
        slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
        prev = slots.get(slot_key) if isinstance(slots.get(slot_key), dict) else {}
        merged = dict(slot_info)
        if merged.get("status") == "blocked":
            for k in _SCRAPER_RECOVERY_FIELDS:
                merged.pop(k, None)
            if prev.get("status") in ("blocked", "pending_verify") and prev.get("blockedAt"):
                merged["blockedAt"] = prev["blockedAt"]
        elif merged.get("status") == "ok":
            if prev.get("status") == "pending_verify":
                return cur
            for k in _SCRAPER_RECOVERY_FIELDS:
                if k not in merged and k in prev:
                    merged[k] = prev[k]
        incoming_nick = sanitize_account_nickname(merged.get("accountName"))
        prev_nick = sanitize_account_nickname(prev.get("accountName"))
        eff_nick = incoming_nick or prev_nick
        if eff_nick:
            merged["accountName"] = eff_nick
        else:
            merged.pop("accountName", None)
        slots[slot_key] = merged
        cur["slots"] = slots
        return cur

    return _locked_update_json_file(XHS_SLOT_STATE_FILE, _merge_slot)


def load_platform_state() -> dict[str, Any]:
    if PLATFORM_STATE_FILE.is_file():
        try:
            raw = json.loads(PLATFORM_STATE_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return raw
        except Exception:
            pass
    return {}


def update_platform_state(platform: str, info: dict[str, Any]) -> dict[str, Any]:
    def _merge_plat(st: dict[str, Any]) -> dict[str, Any]:
        prev = st.get(platform) if isinstance(st.get(platform), dict) else {}
        merged = dict(info)
        if platform == "_meta":
            st[platform] = {**prev, **merged}
            return st
        if merged.get("status") == "blocked":
            for k in _SCRAPER_RECOVERY_FIELDS:
                merged.pop(k, None)
            if prev.get("status") in ("blocked", "pending_verify") and prev.get("blockedAt"):
                merged["blockedAt"] = prev["blockedAt"]
        elif merged.get("status") == "ok":
            if prev.get("status") == "pending_verify" and not merged.get("verifiedAt"):
                return st
            for k in _SCRAPER_RECOVERY_FIELDS:
                if k not in merged and k in prev:
                    merged[k] = prev[k]
        raw_slot = merged.get("slot") if "slot" in merged else (prev.get("slot") or "default")
        clean_slot = "xhs-backup" if raw_slot == "xhs-backup" else "default"
        merged["slot"] = clean_slot
        by_slot = _extract_plat_slot_nick_map(prev)
        if isinstance(merged.get("accountNamesBySlot"), dict):
            for sl_k, raw_v in merged["accountNamesBySlot"].items():
                if sl_k in ("default", "xhs-backup"):
                    c_nick = sanitize_account_nickname(raw_v)
                    if c_nick:
                        by_slot[sl_k] = c_nick
        incoming_nick = sanitize_account_nickname(merged.get("accountName"))
        incoming_nick_slot = merged.get("accountNameSlot") or clean_slot
        if incoming_nick and incoming_nick_slot == clean_slot:
            by_slot[clean_slot] = incoming_nick
        if by_slot:
            merged["accountNamesBySlot"] = by_slot
        else:
            merged.pop("accountNamesBySlot", None)
        active_nick = by_slot.get(clean_slot, "")
        if active_nick:
            merged["accountName"] = active_nick
            merged["accountNameSlot"] = clean_slot
        else:
            merged.pop("accountName", None)
            merged.pop("accountNameSlot", None)
        st[platform] = merged
        return st

    return _locked_update_json_file(PLATFORM_STATE_FILE, _merge_plat)


def resolve_douyin_ego_slot(fallback_slot: str = "default") -> str:
    override = os.environ.get("VF_DOUYIN_EGO_SLOT", "").strip()
    if override:
        return override
    for slot_name in ("default", "xhs-backup"):
        pres = snapshot_slot_cookie_presence(slot_name)
        if pres.get("douyin"):
            return slot_name
    return fallback_slot


def _resolve_ego_search_js_path() -> Path:
    env_override = os.environ.get("VF_EGO_SEARCH_JS_PATH", "").strip()
    candidates = [
        Path(env_override) if env_override else None,
        Path(__file__).resolve().parent / "egolite_keyword_search.py",
        KB_ROOT / "scripts" / "egolite_keyword_search.py",
        Path.home() / ".gemini" / "skills" / "video-collect" / "scripts" / "egolite_keyword_search.py",
        Path.home() / ".codex" / "skills" / "video-collect" / "scripts" / "egolite_keyword_search.py",
    ]
    for cand in candidates:
        if cand is not None and cand.is_file():
            return cand
    return Path(__file__).resolve().parent / "egolite_keyword_search.py"


EGO_SEARCH_JS_PATH = _resolve_ego_search_js_path()


def _enforce_structural_search_risk_guards(js_code: str) -> str:
    """结构化防复发保护：即使目标机器安装了旧版 egolite_keyword_search.py，也强制注入非搜索页跳转与扫码安全验证 0 重试拦截。"""
    if "!/\\/search_result/i.test(location.pathname" not in js_code:
        js_code = js_code.replace(
            '!!document.querySelector(".login-container, .captcha-container") ||',
            '!/\\/search_result/i.test(location.pathname || "") || /\\/website-login\\/captcha|\\/website-login\\/|\\/login/i.test(location.pathname || "") || /安全验证/.test(document.title || "") || !!document.querySelector(".login-container, .captcha-container, [class*=\'captcha\' i], iframe[src*=\'captcha\' i]") || /扫码验证身份|为保护账号安全/.test((document.body?.innerText || "").slice(0, 800)) ||',
        )
    if "!/\\/search\\//i.test(location.pathname" not in js_code:
        js_code = js_code.replace(
            '/验证码中间页/.test(document.title) ||',
            '!/\\/search\\//i.test(location.pathname || "") || /验证码|安全验证/.test(document.title || "") || !!document.querySelector("#captcha_container, .captcha_verify_container, [id*=\'captcha\' i], iframe[src*=\'captcha\' i], iframe[src*=\'verify\' i]") ||',
        )
    # 结构化补齐小红书与抖音搜索卡片封面提取（无需额外点开详情页，直接读取首屏卡片图片并排除底部作者小头像）
    if "return { title, author, published_label: timeText, likes_label: likeText, url: href };" in js_code:
        js_code = js_code.replace(
            "return { title, author, published_label: timeText, likes_label: likeText, url: href };",
            'const isAvatarImg = im => !im || !!im.closest(".author, .author-wrapper, .user-info, .footer") || /avatar|profile|icon|emoji/i.test(`${im.className || ""} ${im.alt || ""} ${im.src || ""}`) || ((im.width > 0 && im.width <= 64) || (im.height > 0 && im.height <= 64)); const coverImg = [sec.querySelector("a.cover img"), ...sec.querySelectorAll("img")].find(im => im && !isAvatarImg(im)); const rawCov = (coverImg?.currentSrc || coverImg?.src || coverImg?.dataset?.src || coverImg?.getAttribute("data-src") || coverImg?.getAttribute("src") || "").trim(); const cover_url = rawCov.startsWith("//") ? ("https:" + rawCov) : rawCov; return { title, author, published_label: timeText, likes_label: likeText, url: href, cover_url };',
        )
    if 'return { url: a.href.split("?")[0], title, author, likes_label, published_label };' in js_code:
        js_code = js_code.replace(
            'return { url: a.href.split("?")[0], title, author, likes_label, published_label };',
            'const cleanHref = a.href.split("?")[0]; const vid = (cleanHref.match(/\\/video\\/(\\d+)/)?.[1] || ""); const isDyAv = im => !im || !!im.closest("[class*=\'avatar\' i], [class*=\'author\' i], [class*=\'user-info\' i]") || /avatar|emoji|icon|profile|badge/i.test(`${im.className || ""} ${im.alt || ""} ${im.src || ""}`) || ((im.width > 0 && im.width <= 64) || (im.height > 0 && im.height <= 64)); let cover_url = ""; let cur = a; for (let d = 0; d < 4 && cur; d++, cur = cur.parentElement) { const lks = [...cur.querySelectorAll("a[href*=\'/video/\']")]; if (d > 0 && !lks.every(lk => (lk.href.match(/\\/video\\/(\\d+)/)?.[1] || "") === vid)) break; const im = [...cur.querySelectorAll("img")].find(x => !isDyAv(x)); const rawU = (im?.currentSrc || im?.src || im?.dataset?.src || im?.getAttribute("data-src") || im?.getAttribute("src") || "").trim(); if (rawU && !rawU.startsWith("data:image/svg")) { cover_url = rawU.startsWith("//") ? ("https:" + rawU) : rawU; break; } } return { url: cleanHref, title, author, likes_label, published_label, cover_url };',
        )
    return js_code


def _load_ego_step_js() -> str:
    target_path = _resolve_ego_search_js_path()
    search_dir = str(target_path.parent)
    if search_dir not in sys.path:
        sys.path.insert(0, search_dir)
    import egolite_keyword_search as eks  # type: ignore

    return _enforce_structural_search_risk_guards(eks.EGO_STEP_JS)


def run_ego_backup(server_name: str, cfg: dict[str, Any]) -> dict[str, Any]:
    js = _load_ego_step_js().replace("__CONFIG__", json.dumps(cfg, ensure_ascii=False))
    ego_bin = shutil.which("ego-browser") or str(Path.home() / ".local" / "bin" / "ego-browser")
    cmd = [ego_bin]
    if server_name:
        cmd.append(f"--ego-server-name={server_name}")
    cmd.append("nodejs")
    proc = subprocess.run(cmd, input=js, capture_output=True, text=True, encoding="utf-8", timeout=300)
    combined = (proc.stdout or "") + "\n" + (proc.stderr or "")
    for line in reversed(combined.splitlines()):
        line = line.strip()
        if line.startswith("EGORESULT:"):
            return json.loads(line[len("EGORESULT:") :])
    raise RuntimeError(f"未收到 ego-browser ({server_name}) 返回结果: {combined[-240:]}")


def close_ego_space(server_name: str) -> bool:
    """安全关闭国内搜索任务空间（若空间不存在记成功，属于用户拒绝强占，严格校验 closedSpace === true）。"""
    ego_bin = shutil.which("ego-browser") or str(Path.home() / ".local" / "bin" / "ego-browser")
    cmd = [ego_bin]
    if server_name:
        cmd.append(f"--ego-server-name={server_name}")
    cmd.append("nodejs")
    safe_finish_js = f"""
(async () => {{
  const name = {json.dumps(SPACE_NAME)};
  const existing = (await listTaskSpaces()).find(s => s.name === name);
  if (!existing) {{
    console.log("SAFE_CLOSED:true");
    return;
  }}
  if (existing.ownership === "user") {{
    console.log("SAFE_CLOSED:false");
    return;
  }}
  const task = await useTaskSpace(name);
  const res = await task.finish({{ keep: [] }});
  console.log("SAFE_CLOSED:" + Boolean(res && res.closedSpace === true));
}})();
"""
    proc = subprocess.run(cmd, input=safe_finish_js, capture_output=True, text=True, timeout=30)
    combined = (proc.stdout or "") + "\n" + (proc.stderr or "")
    for line in reversed(combined.splitlines()):
        if line.strip().startswith("SAFE_CLOSED:"):
            return line.strip().split(":", 1)[1].strip().lower() == "true"
    return False


def scrape_bilibili_keyword(keyword: str, min_likes: int, max_items: int, days: int) -> dict[str, Any]:
    if not TOPIC_ASSISTANT_PYTHON.is_file():
        return {"status": "failed", "error": f"未找到 B站采集虚拟环境: {TOPIC_ASSISTANT_PYTHON}", "items": []}

    inline = r"""
import asyncio, json, os, sys
from pathlib import Path
backend = Path(sys.argv[1])
kw = sys.argv[2]
min_likes = int(sys.argv[3])
max_items = int(sys.argv[4])
sys.path.insert(0, str(backend))
os.chdir(backend)
from config import settings
import scrapers.bilibili as bili_mod
bili_mod.BILIBILI_FILTER_DAYS = int(sys.argv[5])
settings.scrape_retry_attempts = 1
scraper = bili_mod.BilibiliScraper()
async def go():
    items = await scraper.search(kw, max_results=max(20, max_items))
    dbg = dict(scraper.last_search_debug or {})
    if dbg.get("login_required"):
        print("BILIRES:" + json.dumps({"blocked": True, "items": []}))
        return
    out = []
    for it in items:
        d = it.model_dump()
        lk = int(d.get("likes") or 0)
        if lk < min_likes:
            continue
        out.append({
            "platform": "bilibili",
            "url": d.get("url") or "",
            "title": d.get("title") or "",
            "author": d.get("author") or "",
            "description": d.get("description") or d.get("title") or "",
            "likes": lk,
            "comments": d.get("comments"),
            "views": d.get("views"),
            "published_at": str(d.get("publish_time") or "")[:10],
            "cover_url": d.get("cover_url") or d.get("thumbnail") or d.get("cover") or d.get("pic") or "",
            "keyword": kw,
        })
    print("BILIRES:" + json.dumps({"blocked": False, "items": out[:max_items]}, ensure_ascii=False))
asyncio.run(go())
"""
    proc = subprocess.run(
        [str(TOPIC_ASSISTANT_PYTHON), "-c", inline, str(TOPIC_ASSISTANT_BACKEND), keyword, str(min_likes), str(max_items), str(days)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    combined = (proc.stdout or "") + "\n" + (proc.stderr or "")
    for line in reversed(combined.splitlines()):
        if line.startswith("BILIRES:"):
            data = json.loads(line[len("BILIRES:") :])
            if data.get("blocked"):
                return {"status": "blocked", "error": "B站触发安全验证/登录拦截", "items": []}
            return {"status": "ok", "items": data.get("items") or []}
    return {"status": "failed", "error": f"B站采集执行异常: {combined[-220:].strip()}", "items": []}


def normalize_scraped_item(raw: dict[str, Any], keyword: str) -> dict[str, Any] | None:
    url = (raw.get("url") or "").strip()
    if not url:
        return None
    inline_cover = not bool(raw.get("_skip_cover_inline"))
    raw_plat_hint = str(raw.get("platform") or "").strip().lower()
    if ("xiaohongshu.com" in url.lower() or raw_plat_hint in ("xhs", "xiaohongshu")) and "/search_result/" in url:
        url = url.replace("/search_result/", "/explore/")
        url = re.sub(r"xsec_source=(&|$)", r"xsec_source=pc_search\1", url)
    url = normalize_douyin_modal_url(url)
    if raw.get("sourcePostId") and str(raw.get("sourcePostId")).startswith(("youtube:", "github:", "hellogithub:")):
        cid = str(raw["sourcePostId"]).strip()
        plat = cid.split(":", 1)[0]
    else:
        plat, cid = canonical_key(url, raw_plat_hint)
    title = _clean_scraped_title_noise((raw.get("title") or "").strip())
    author = (raw.get("author") or "").strip()
    if is_own_video(author, url):
        return None
    post_id, app_deeplink, perm_search_url = compute_permanent_fields(plat, cid, url, title, author)
    if raw.get("postId"):
        post_id = str(raw["postId"]).strip()
    if raw.get("permanent_search_url") or raw.get("permanentSearchUrl"):
        perm_search_url = str(raw.get("permanent_search_url") or raw.get("permanentSearchUrl")).strip()
    now_iso = datetime.now(SH_TZ).isoformat()
    today = datetime.now(SH_TZ).strftime("%Y-%m-%d")

    raw_likes = raw.get("likes")
    likes_val = int(raw_likes) if isinstance(raw_likes, (int, float)) else None
    cover_val = (
        raw.get("cover_url")
        or raw.get("cover")
        or raw.get("thumbnail")
        or raw.get("pic")
        or ""
    ).strip()
    if cover_val.startswith("//"):
        cover_val = "https:" + cover_val
    if cover_val and not cover_val.startswith(("http://", "https://", "data:image/")):
        cover_val = ""
    fallback_clip_cover = str(raw.get("cover_data_url") or "").strip()
    if not fallback_clip_cover.startswith("data:image/"):
        fallback_clip_cover = ""
    if inline_cover and cover_val.startswith(("http://", "https://")):
        data_cov = fetch_cover_as_data_url(cover_val, plat)
        if data_cov:
            cover_val = data_cov
        elif fallback_clip_cover:
            cover_val = fallback_clip_cover
    elif not cover_val and fallback_clip_cover:
        cover_val = fallback_clip_cover

    already_bm = parse_strict_bool(raw.get("already_bookmarked"), False) or parse_strict_bool(raw.get("alreadyBookmarked"), False)
    newly_bm = parse_strict_bool(raw.get("newly_bookmarked"), False) or parse_strict_bool(raw.get("newlyBookmarked"), False)
    any_bm = already_bm or newly_bm or parse_strict_bool(raw.get("bookmarked"), False)
    raw_dur = raw.get("duration")
    dur_sec = 0
    if isinstance(raw_dur, (int, float)) and raw_dur > 0:
        dur_sec = int(raw_dur)
    elif isinstance(raw_dur, str) and re.match(r"^\d{1,2}:\d{2}(?::\d{2})?$", raw_dur.strip()):
        d_parts = [int(x) for x in raw_dur.strip().split(":")]
        dur_sec = d_parts[0] * 3600 + d_parts[1] * 60 + d_parts[2] if len(d_parts) == 3 else d_parts[0] * 60 + d_parts[1]
    src_channel = str(raw.get("source_channel") or raw.get("sourceChannel") or "").strip()

    return {
        "sourcePostId": cid,
        "platform": plat,
        "postId": post_id,
        "url": url,
        "appDeeplink": app_deeplink,
        "permanentSearchUrl": perm_search_url,
        "title": title,
        "sourceAuthor": author,
        "author": author,
        "description": raw.get("description") or title,
        "likes": likes_val,
        "likesLabel": raw.get("likes_label") or (str(likes_val) if likes_val is not None else ""),
        "publishedAt": raw.get("published_at") or raw.get("published_label") or "",
        "thumbnail": cover_val,
        "keyword": keyword,
        "category": "参考",
        "collectedOn": today,
        "month": today[:7],
        "capturedAt": now_iso,
        **({"mediaType": str(raw["mediaType"])} if raw.get("mediaType") else {}),
        **({"sourceViews": int(raw["views"])} if isinstance(raw.get("views"), (int, float)) else {}),
        **({"sourceComments": int(raw["comments"])} if isinstance(raw.get("comments"), (int, float)) else {}),
        **({"duration": dur_sec} if dur_sec > 0 else {}),
        **({"typeTags": list(raw["type_tags"])} if isinstance(raw.get("type_tags"), list) and raw["type_tags"] else {}),
        **({"toolsMentioned": list(raw["tools_mentioned"])} if isinstance(raw.get("tools_mentioned"), list) and raw["tools_mentioned"] else {}),
        **({"hashtags": list(raw["hashtags"])} if isinstance(raw.get("hashtags"), list) and raw["hashtags"] else {}),
        **({"bookmarked": True} if any_bm else {}),
        **({"alreadyBookmarked": True} if already_bm else {}),
        **({"newlyBookmarked": True} if newly_bm else {}),
        **({"captureMode": raw.get("capture_mode")} if raw.get("capture_mode") else {}),
        **({"sourceChannel": src_channel} if src_channel else {}),
        **({"slot": raw.get("slot")} if raw.get("slot") else {}),
    }


def _is_safe_public_target_url(raw_url: str) -> tuple[bool, str]:
    try:
        parsed = urllib.parse.urlparse(raw_url.strip())
    except Exception:
        return False, "URL 解析失败"
    if parsed.scheme not in ("http", "https"):
        return False, "仅支持 http/https 协议"
    if parsed.username or parsed.password:
        return False, "不允许包含认证凭据的 URL"
    host = (parsed.hostname or "").strip().lower()
    if not host or host in ("localhost", "ip6-localhost") or host.endswith((".local", ".internal", ".localhost")):
        return False, "拒绝访问本地或内网主机名"
    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
    except Exception as exc:
        return False, f"域名解析失败: {str(exc)[:80]}"
    if not infos:
        return False, "域名无有效解析地址"
    for info in infos:
        ip_str = info[4][0]
        try:
            ip_obj = ipaddress.ip_address(ip_str)
            if (
                ip_obj.is_private
                or ip_obj.is_loopback
                or ip_obj.is_link_local
                or ip_obj.is_multicast
                or ip_obj.is_reserved
                or ip_obj.is_unspecified
            ):
                return False, f"安全策略拦截非公网目标地址 ({ip_str})"
        except ValueError:
            return False, "解析出非法 IP 格式"
    return True, ""


def _fetch_public_website_entries(target_url: str, max_items: int = 10) -> tuple[int, list[dict[str, Any]]]:
    safe_ok, reason = _is_safe_public_target_url(target_url)
    if not safe_ok:
        raise RuntimeError(reason)
    opener = urllib.request.build_opener(_NoRedirectHandler())
    req = urllib.request.Request(
        target_url,
        headers={
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml,application/rss+xml;q=0.9,*/*;q=0.8",
        },
    )
    current_url = target_url
    raw_bytes = b""
    content_type = ""
    fetched_ok = False
    for _ in range(3):
        try:
            with opener.open(req, timeout=20) as resp:
                content_type = (resp.headers.get("Content-Type") or "").lower()
                raw_bytes = resp.read(1_500_000)
                fetched_ok = True
                break
        except urllib.error.HTTPError as herr:
            if herr.code in (301, 302, 303, 307, 308):
                loc = herr.headers.get("Location") if herr.headers else ""
                if not loc:
                    raise
                next_url = urllib.parse.urljoin(current_url, loc)
                ok_next, r_next = _is_safe_public_target_url(next_url)
                if not ok_next:
                    raise RuntimeError(f"重定向目标被拦截: {r_next}")
                current_url = next_url
                req = urllib.request.Request(current_url, headers=req.headers)
                continue
            raise
    if not fetched_ok:
        raise RuntimeError("目标网址重定向次数过多（超过 3 次）")
    text = raw_bytes.decode("utf-8", errors="replace")
    base_parsed = urllib.parse.urlparse(current_url)
    base_host = (base_parsed.hostname or "").lower().replace("www.", "")
    entries: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    # 1) 优先尝试 RSS / Atom XML 解析
    if "<rss" in text[:1000].lower() or "<feed" in text[:1000].lower() or "xml" in content_type:
        try:
            root = ET.fromstring(text)
            for item_el in root.findall(".//item") + root.findall(".//{http://www.w3.org/2005/Atom}entry"):
                title_el = item_el.find("title")
                if title_el is None:
                    title_el = item_el.find("{http://www.w3.org/2005/Atom}title")
                link_el = item_el.find("link")
                if link_el is None:
                    link_el = item_el.find("{http://www.w3.org/2005/Atom}link")
                link_val = ""
                if link_el is not None:
                    link_val = (link_el.attrib.get("href") or link_el.text or "").strip()
                title_val = html.unescape((title_el.text if title_el is not None and title_el.text else "")).strip()
                if not link_val or not title_val:
                    continue
                full_u = urllib.parse.urljoin(current_url, link_val)
                ok_u, _ = _is_safe_public_target_url(full_u)
                if not ok_u or full_u in seen_urls:
                    continue
                seen_urls.add(full_u)
                entries.append({
                    "platform": "website",
                    "url": full_u,
                    "title": title_val[:220],
                    "author": base_host,
                    "capture_mode": "target_watch",
                })
                if len(entries) >= max_items:
                    break
            if entries:
                return len(entries), entries
        except Exception:
            pass

    # 2) HTML 页面提取有明确语义标题的文章/作品链接
    anchor_matches = re.findall(r'<a\b[^>]*href=["\']([^"\'#]+)["\'][^>]*>(.*?)</a>', text, flags=re.IGNORECASE | re.DOTALL)
    scanned = 0
    ignore_seg_re = re.compile(r"/(?:login|signin|signup|register|privacy|terms|about|contact|tag|tags|author|category|account|settings)(?:/|$|\?)", re.I)
    for href_raw, inner_html in anchor_matches:
        clean_title = re.sub(r"<[^>]+>", " ", inner_html)
        clean_title = " ".join(html.unescape(clean_title).split()).strip()
        if len(clean_title) < 10 or len(clean_title) > 260:
            continue
        full_u = urllib.parse.urljoin(current_url, html.unescape(href_raw.strip()))
        p_u = urllib.parse.urlparse(full_u)
        if p_u.scheme not in ("http", "https"):
            continue
        if full_u.rstrip("/") == current_url.rstrip("/") or ignore_seg_re.search(p_u.path or ""):
            continue
        if len([seg for seg in (p_u.path or "").split("/") if seg]) < 1 and not p_u.query:
            continue
        scanned += 1
        if full_u in seen_urls:
            continue
        ok_u, _ = _is_safe_public_target_url(full_u)
        if not ok_u:
            continue
        seen_urls.add(full_u)
        entries.append({
            "platform": "website",
            "url": full_u,
            "title": clean_title,
            "author": (p_u.hostname or base_host).replace("www.", ""),
            "capture_mode": "target_watch",
        })
        if len(entries) >= max_items:
            break

    # 若目标本身是一篇单页文章且未提取出子列表，收录该目标页本身标题
    if not entries:
        m_title = re.search(r"<title[^>]*>(.*?)</title>", text, flags=re.IGNORECASE | re.DOTALL)
        page_title = " ".join(html.unescape(re.sub(r"<[^>]+>", " ", m_title.group(1) if m_title else "")).split()).strip()
        if page_title:
            entries.append({
                "platform": "website",
                "url": current_url,
                "title": page_title[:220],
                "author": base_host,
                "capture_mode": "target_watch",
            })
            scanned = max(1, scanned)

    return scanned, entries


def main() -> int:
    def _sbool(val: Any, default: bool = True) -> bool:
        if val is None:
            return default
        if isinstance(val, bool):
            return val
        if isinstance(val, (int, float)):
            return bool(val)
        if isinstance(val, str):
            s = val.strip().lower()
            if s in ("true", "1", "yes", "on"):
                return True
            if s in ("false", "0", "no", "off", ""):
                return False
        return default

    parser = argparse.ArgumentParser(description="向量森林 Mac mini 国内外六平台真实低频抓取与刷流收藏执行器")
    parser.add_argument("--platform", action="append", help="覆盖平台 (xiaohongshu / douyin / bilibili / x / tiktok / instagram)")
    parser.add_argument("--keyword", action="append", help="覆盖抓取关键词")
    parser.add_argument("--feed-steps", type=int, default=0, help="覆盖海外单平台滚动步数（3~60）")
    parser.add_argument("--no-bookmark", action="store_true", help="仅浏览提取入库，不在原站点击收藏按钮")
    parser.add_argument("--ego-server-name", default=BACKUP_EGO_SERVER, help="独立小号 Ego Lite 服务名")
    parser.add_argument("--ingest-action", default=os.environ.get("VF_INGEST_ACTION", ""), help="中台入库 action 名（可选）")
    parser.add_argument("--dry-run", action="store_true", help="仅在本机执行校验，不向中台写库且自动禁用原站收藏点击")
    args = parser.parse_args()

    base_url = os.environ.get("VF_WORKBENCH_URL", "").strip()
    api_key = os.environ.get("VF_AUTOMATION_API_KEY", "").strip()
    task_raw = os.environ.get("VF_TASK_JSON", "").strip()
    task: dict[str, Any] = json.loads(task_raw) if task_raw else {}
    task_id = os.environ.get("VF_TASK_ID", "").strip() or str(task.get("id") or "").strip() or f"local-{int(time.time())}"
    attempt_id = str(os.environ.get("VF_TASK_ATTEMPT_ID", "") or task.get("attemptId") or "").strip()
    trigger_source = "schedule" if (task.get("triggerSource") == "schedule" or task_id.startswith("sched-")) else "manual"
    rule_id = str(task.get("ruleId") or "").strip()
    rule_name = str(task.get("ruleName") or "").strip()
    rule_mode = str(task.get("ruleMode") or "").strip()
    is_target_task = bool(rule_mode == "target" or task.get("kind") == "target_watch")
    task_targets = task.get("targets") if isinstance(task.get("targets"), list) else []
    rule_meta_payload = {
        **({"ruleId": rule_id} if rule_id else {}),
        **({"ruleName": rule_name} if rule_name else {}),
        **({"ruleMode": rule_mode} if rule_mode else {}),
    }

    if args.platform:
        raw_platforms = args.platform
    elif "platforms" in task and isinstance(task.get("platforms"), list):
        raw_platforms = task["platforms"]
    elif is_target_task:
        raw_platforms = []
    else:
        raw_platforms = ["xiaohongshu", "douyin", "bilibili"]
    platforms = list(dict.fromkeys(str(p).strip().lower() for p in raw_platforms if str(p).strip()))
    keywords = args.keyword if args.keyword is not None else (task.get("keywords") if "keywords" in task else ([] if is_target_task else ["Seedance"]))
    thresholds = task.get("thresholds") or {}
    min_likes_map = {
        "xiaohongshu": 2000,
        "douyin": 2000,
        "bilibili": 2000,
        "x": 500,
        "tiktok": 5000,
        "instagram": 2000,
        "youtube": 500,
        "github": 200,
        "hellogithub": 50,
        **(thresholds.get("minLikes") or {}),
    }
    days = max(1, min(365, int(thresholds.get("publishWindowDays") or 7)))
    max_per_kw = max(1, min(100, int(thresholds.get("maxItemsPerKeyword") or 10)))
    max_per_run = max(1, min(500, int(thresholds.get("maxItemsPerRun") or 50)))
    enforce_min = _sbool(thresholds.get("enforceMinLikes"), True)
    overseas_cfg = task.get("overseas") if isinstance(task.get("overseas"), dict) else {}
    ai_curation_cfg = task.get("aiCuration") if isinstance(task.get("aiCuration"), dict) else {}
    active_deals_for_ai = task.get("activeDeals") if isinstance(task.get("activeDeals"), list) else []
    ai_curation_enabled = _sbool(ai_curation_cfg.get("enabled"), bool(ai_curation_cfg))
    skip_feed_kw_filter = _sbool(ai_curation_cfg.get("skipFeedKeywordFilter"), True) if ai_curation_cfg else False
    auto_bookmark = False if (args.no_bookmark or args.dry_run) else _sbool(overseas_cfg.get("autoBookmark"), True)
    raw_cfg_steps = overseas_cfg.get("feedStepsPerPlatform")
    feed_steps = args.feed_steps if args.feed_steps > 0 else max(3, min(60, int(raw_cfg_steps) if raw_cfg_steps is not None else 25))
    feed_candidate_cap = max(max_per_kw, feed_steps) if ai_curation_enabled else max_per_kw
    is_yt_favorites_task = bool(rule_mode == "favorites" or task.get("kind") == "youtube_favorites")
    is_yt_feed_task = bool(rule_mode == "feed" or task.get("kind") == "overseas_feed")
    is_yt_ego_task = is_yt_favorites_task or is_yt_feed_task
    ov_feed_plat_count = sum(1 for p in platforms if p in {"x", "tiktok", "instagram"} or (p == "youtube" and is_yt_ego_task)) if rule_mode not in ("search", "target") else 0
    candidate_pool_cap = (
        min(500, max(max_per_run, feed_steps * max(1, ov_feed_plat_count)))
        if (ai_curation_enabled and ov_feed_plat_count > 0)
        else max_per_run
    )

    if args.keyword is not None:
        x_search_keywords: list[str] | None = args.keyword
    elif "xSearchKeywords" in overseas_cfg and isinstance(overseas_cfg.get("xSearchKeywords"), list):
        x_search_keywords = overseas_cfg["xSearchKeywords"]
    else:
        x_search_keywords = ["AI video", "Vibe Coding", "ComfyUI"]

    xhs_state = load_xhs_slot_state()
    open_domestic_spaces: set[str] = set()
    open_overseas_spaces: set[str] = set()

    collected_by_id: dict[str, dict[str, Any]] = {}
    platform_logs: list[dict[str, Any]] = []
    risk_errors: list[str] = []
    exec_errors: list[str] = []
    canceled_by_user = False
    graceful_stopped = False
    task_stopped = False
    stop_terminal_status = ""
    stop_reason = ""
    comm_aborted = False

    def _safe_close_domestic_once(srv: str) -> None:
        if srv not in open_domestic_spaces:
            return
        open_domestic_spaces.discard(srv)
        try:
            ok = bool(close_ego_space(srv))
        except Exception as exc:
            msg = f"[browser:{srv or 'default'}] 关闭国内任务空间异常: {str(exc)[:140]}"
            exec_errors.append(msg)
            log("❌ " + msg)
            return
        if not ok:
            msg = f"[browser:{srv or 'default'}] 关闭国内任务空间未确认完成"
            exec_errors.append(msg)
            log("❌ " + msg)

    def _safe_close_overseas_once(srv: str) -> None:
        if srv not in open_overseas_spaces:
            return
        open_overseas_spaces.discard(srv)
        try:
            ok = bool(close_overseas_space(srv))
        except Exception as exc:
            msg = f"[browser:{srv or 'default'}] 关闭海外巡航空间异常: {str(exc)[:140]}"
            exec_errors.append(msg)
            log("❌ " + msg)
            return
        if not ok:
            msg = f"[browser:{srv or 'default'}] 关闭海外巡航空间未确认完成"
            exec_errors.append(msg)
            log("❌ " + msg)

    overseas_set = {"x", "tiktok", "instagram"} | ({"youtube"} if is_yt_ego_task else set())
    public_cookie_free_set = (set() if is_yt_ego_task else {"youtube"}) | {"github", "hellogithub"}
    domestic_count = sum(1 for p in platforms if p not in overseas_set and p not in public_cookie_free_set)
    overseas_count = sum(1 for p in platforms if p in overseas_set)
    public_steps_count = (
        (max(1, len(keywords or x_search_keywords or ["AI"])) if ("youtube" in public_cookie_free_set and "youtube" in platforms) else 0)
        + (1 if "github" in platforms else 0)
        + (1 if "hellogithub" in platforms else 0)
    )
    total_steps = max(1, domestic_count * max(1, len(keywords or [])) + overseas_count + public_steps_count)
    step_done = 0

    def Boolean_status_terminated(st: str) -> bool:
        return st in ("canceled", "succeeded", "failed")

    def _record_graceful_stop(t_status: str = "", resp_obj: dict[str, Any] | None = None, err_msg: str = "") -> None:
        nonlocal canceled_by_user, graceful_stopped, task_stopped, stop_terminal_status, stop_reason
        graceful_stopped = True
        task_stopped = True
        r = resp_obj if isinstance(resp_obj, dict) else {}
        if t_status in ("succeeded", "failed"):
            canceled_by_user = False
            stop_terminal_status = t_status
            stop_reason = f"task_already_{t_status}"
        elif t_status == "canceled":
            canceled_by_user = True
            stop_terminal_status = "canceled"
            stop_reason = "user_canceled"
        elif t_status == "queued" or "待领单" in err_msg:
            canceled_by_user = False
            stop_terminal_status = "queued"
            stop_reason = "task_requeued"
        elif r.get("notFound") is True or "不存在" in err_msg or "HTTP 404" in err_msg:
            canceled_by_user = False
            stop_terminal_status = "not_found"
            stop_reason = "task_not_found"
        elif r.get("staleAttempt") is True:
            canceled_by_user = False
            stop_terminal_status = t_status or "superseded"
            stop_reason = "stale_attempt"
        elif r.get("canceled") is True or ("已取消" in err_msg or "已被取消" in err_msg):
            canceled_by_user = True
            stop_terminal_status = "canceled"
            stop_reason = "user_canceled"
        else:
            canceled_by_user = False
            stop_terminal_status = t_status or "terminated"
            stop_reason = "inactive_attempt"

    def report_progress_and_check_cancel(progress_text: str, pct_val: int) -> bool:
        """上报进度（携带 attemptId）并严格校验工作台回执：
        - 明确取消 / 已知终态 / 已被新尝试接替 / 404 不存在：按真实原因标记 graceful_stopped（仅明确取消时标记 canceled_by_user）并返回 True；
        - 通信超时、空 200、ok=false 或返回其他任务编号等异常回执：标记 comm_aborted、记入 exec_errors 并返回 True（使脚本非零退出，绝不误标成功）。
        """
        nonlocal comm_aborted, task_stopped
        if args.dry_run or not base_url or not api_key or not task_id or task_id.startswith(("local-", "sched-")):
            return False
        is_qtask = task_id.startswith("qtask-")
        payload = {
            "taskId": task_id,
            **({"attemptId": attempt_id} if attempt_id else {}),
            "status": "running",
            "progress": progress_text,
            "progressPercent": pct_val,
        }
        last_reason = ""
        for try_idx in range(2):
            try:
                resp = post_workbench(base_url, api_key, "ops.updateWorkerTask", payload)
                if not isinstance(resp, dict):
                    last_reason = "响应格式非对象"
                elif resp.get("ok") is False:
                    last_reason = f"工作台返回 ok=false ({resp.get('error') or '未知原因'})"
                    break
                else:
                    t_obj = resp.get("task")
                    t_id = str(t_obj.get("id") or "") if isinstance(t_obj, dict) else ""
                    t_status = str(t_obj.get("status") or "") if isinstance(t_obj, dict) else ""
                    t_att = str(t_obj.get("attemptId") or "") if isinstance(t_obj, dict) else ""
                    if is_qtask and isinstance(t_obj, dict) and t_id and t_id != task_id:
                        last_reason = f"回执任务编号不匹配 ({t_id} != {task_id})"
                        break
                    if (
                        resp.get("canceled") is True
                        or resp.get("staleAttempt") is True
                        or resp.get("notFound") is True
                        or resp.get("ignoredTerminalUpdate") is True
                        or (isinstance(t_obj, dict) and (not t_id or t_id == task_id) and Boolean_status_terminated(t_status))
                    ):
                        _record_graceful_stop(t_status=t_status, resp_obj=resp)
                        log(f"收到工作台终止信号 ({task_id}, status={stop_terminal_status}, reason={stop_reason})，立即中止后续操作并清理空间")
                        return True
                    if is_qtask:
                        if resp.get("ok") is not True:
                            last_reason = f"回执缺少明确 ok=true 布尔确认 ({resp.get('ok')!r})"
                            break
                        if not isinstance(t_obj, dict) or t_id != task_id or t_status != "running":
                            last_reason = "回执缺少有效活跃 task 确认字段"
                            break
                        if attempt_id and (not t_att or t_att != attempt_id):
                            last_reason = f"回执执行尝试编号不匹配 ({t_att or '空'} != {attempt_id})"
                            break
                        return False
                    if resp.get("ok") is not True and resp != {}:
                        last_reason = f"回执 ok 非布尔 true ({resp.get('ok')!r})"
                        break
                    return False
            except Exception as exc:
                err_s = str(exc)
                if any(tok in err_s for tok in ("HTTP 404", "HTTP 409", "TASK_ATTEMPT_INACTIVE", "找不到该队列任务", "已取消", "已结束")):
                    _record_graceful_stop(err_msg=err_s)
                    log(f"队列任务 {task_id} 已不存在或非活跃态 ({err_s[:100]})，立即停止访问")
                    return True
                last_reason = err_s[:140]
            if try_idx == 0:
                time.sleep(0.5)
        comm_aborted = True
        task_stopped = True
        msg = f"[comm] 无法向工作台确认队列任务 {task_id} 的活跃运行态（{last_reason or '通信失败'}），已安全停步防误操作"
        if msg not in exec_errors:
            exec_errors.append(msg)
        log("❌ " + msg)
        return True

    try:
        if is_target_task:
            total_tgts = max(1, len(task_targets))
            for t_idx, raw_tgt in enumerate(task_targets):
                if task_stopped or len(collected_by_id) >= max_per_run:
                    break
                if isinstance(raw_tgt, dict):
                    t_val = str(raw_tgt.get("value") or raw_tgt.get("url") or "").strip()
                    t_plat = str(raw_tgt.get("platform") or "website").strip().lower() or "website"
                    t_label = str(raw_tgt.get("label") or t_val).strip()[:48]
                else:
                    t_val = str(raw_tgt or "").strip()
                    t_plat = "website" if t_val.startswith(("http://", "https://")) else "x"
                    t_label = t_val[:48]
                if not t_val:
                    continue
                pct_tgt = min(90, 18 + int((t_idx / total_tgts) * 70))
                if report_progress_and_check_cancel(f"正在定点巡检 [{t_plat}]「{t_label}」({t_idx + 1}/{total_tgts})", pct_tgt):
                    task_stopped = True
                    break

                # 若是 X 博主账号/主页，复用已登录 Ego Lite 的 from:handle 精准高赞检索闭环
                x_handle = ""
                if t_plat == "x":
                    if t_val.startswith(("http://", "https://")):
                        try:
                            segs = [s for s in urllib.parse.urlparse(t_val).path.split("/") if s]
                            if segs and segs[0].lower() not in ("home", "explore", "search", "i", "intent", "hashtag"):
                                x_handle = segs[0].lstrip("@")
                        except Exception:
                            x_handle = ""
                    else:
                        x_handle = t_val.lstrip("@").split("/")[0].strip()

                if t_plat == "x" and x_handle:
                    cur_plat_state = load_platform_state()
                    p_info = cur_plat_state.get("x") if isinstance(cur_plat_state.get("x"), dict) else {}
                    if p_info.get("status") in ("blocked", "pending_verify", "offline"):
                        msg = f"[x] 账号当前处于风控待验证状态，已暂停定点巡检 @{x_handle}"
                        risk_errors.append(msg)
                        platform_logs.append({"platform": "x", "keyword": f"博主:@{x_handle}", "status": "blocked", "found": 0, "kept": 0, "error": msg})
                        continue
                    if args.dry_run:
                        platform_logs.append({"platform": "x", "keyword": f"博主:@{x_handle}", "status": "ok", "found": 0, "kept": 0})
                        continue
                    ov_slot = resolve_overseas_ego_slot("x", "default")
                    ck_snap = snapshot_slot_cookie_presence(ov_slot)
                    if not ck_snap.get("ok") or not ck_snap.get("x"):
                        reason_txt = "Cookies 读库繁忙" if not ck_snap.get("ok") else "未检测到 X 登录会话 Cookie"
                        msg = f"[x:{ov_slot}] {reason_txt}，已跳过 @{x_handle}"
                        exec_errors.append(msg)
                        platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": f"博主:@{x_handle}", "status": "failed", "found": 0, "kept": 0, "error": msg})
                        continue
                    ov_srv = ensure_egolite_slot_running(ov_slot)
                    open_overseas_spaces.add(ov_srv)
                    since_str = (datetime.now(SH_TZ) - timedelta(days=days)).strftime("%Y-%m-%d")
                    plat_min = int(min_likes_map.get("x", 0)) if enforce_min else 0
                    from_q = f"from:{x_handle}" + (f" min_faves:{plat_min}" if plat_min > 0 else "") + f" since:{since_str}"
                    call_max = min(max_per_kw, max_per_run - len(collected_by_id))
                    try:
                        x_res = run_overseas_ego(
                            ov_srv,
                            {
                                "platform": "x",
                                "mode": "search",
                                "keyword": f"@{x_handle}",
                                "query": from_q,
                                "minLikes": plat_min,
                                "publishWindowDays": days,
                                "maxItems": call_max,
                                "bookmarkBudget": 0,
                                "scrollSteps": max(1, min(8, round(feed_steps / 4))),
                                "autoBookmark": False,
                            },
                        )
                        if x_res.get("nav_failed"):
                            err_msg = f"[x] 博主 @{x_handle} 检索导航失败: {x_res.get('reason') or ''}"
                            exec_errors.append(err_msg)
                            platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": f"博主:@{x_handle}", "status": "failed", "found": 0, "kept": 0, "error": err_msg})
                        elif x_res.get("blocked"):
                            b_reason = x_res.get("reason") or "触发安全验证"
                            msg = f"[x] 定点检索 @{x_handle} 触发验证: {b_reason}"
                            update_platform_state("x", {"status": "blocked", "slot": ov_slot, "blockedAt": datetime.now(SH_TZ).isoformat(), "reason": b_reason})
                            risk_errors.append(msg)
                            _safe_close_overseas_once(ov_srv)
                            platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": f"博主:@{x_handle}", "status": "blocked", "found": int(x_res.get("scanned") or 0), "kept": 0, "error": msg})
                        else:
                            kept_t = 0
                            for raw_row in (x_res.get("items") or []):
                                if len(collected_by_id) >= max_per_run or kept_t >= call_max:
                                    break
                                norm = normalize_scraped_item({**raw_row, "capture_mode": "target_watch", "slot": ov_slot}, f"博主:@{x_handle}")
                                if norm and norm["sourcePostId"] not in collected_by_id:
                                    collected_by_id[norm["sourcePostId"]] = norm
                                    kept_t += 1
                            platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": f"博主:@{x_handle}", "status": "ok", "found": int(x_res.get("scanned") or kept_t), "kept": kept_t})
                    except Exception as exc:
                        err_msg = f"[x] 定点巡检 @{x_handle} 异常: {str(exc)[:160]}"
                        exec_errors.append(err_msg)
                        platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": f"博主:@{x_handle}", "status": "failed", "found": 0, "kept": 0, "error": err_msg})
                    continue

                if t_plat == "youtube":
                    if args.dry_run:
                        platform_logs.append({"platform": "youtube", "keyword": f"频道:{t_label}", "status": "ok", "found": 0, "kept": 0})
                        continue
                    plat_min = int(min_likes_map.get("youtube", 0)) if enforce_min else 0
                    call_max = min(max_per_kw, max_per_run - len(collected_by_id))
                    yt_res = scrape_youtube_channel_target(t_val, min_likes=plat_min, max_items=call_max, days=max(days, 14))
                    if yt_res.get("status") != "ok":
                        err_y = yt_res.get("error") or "YouTube 频道采集失败"
                        exec_errors.append(f"[youtube] {err_y}")
                        platform_logs.append({"platform": "youtube", "keyword": f"频道:{t_label}", "status": "failed", "found": 0, "kept": 0, "error": err_y})
                    else:
                        kept_y = 0
                        for raw_row in yt_res.get("items") or []:
                            if len(collected_by_id) >= max_per_run or kept_y >= call_max:
                                break
                            norm = normalize_scraped_item(
                                {**raw_row, "capture_mode": "target_watch", "source_channel": "youtube_target"},
                                raw_row.get("keyword") or f"频道:{t_label}",
                            )
                            if norm and norm["sourcePostId"] not in collected_by_id:
                                collected_by_id[norm["sourcePostId"]] = norm
                                kept_y += 1
                        platform_logs.append({"platform": "youtube", "keyword": f"频道:{t_label}", "status": "ok", "found": int(yt_res.get("scanned") or kept_y), "kept": kept_y})
                        log(f"✅ [youtube] 定点「{t_label}」扫描 {yt_res.get('scanned', 0)} 条，收录 {kept_y} 条")
                    continue

                if t_plat in ("xiaohongshu", "douyin", "bilibili", "tiktok", "instagram"):
                    err_msg = f"[{t_plat}] 定点追更当前支持 X 博主、YouTube 频道与公开网站/RSS，暂不支持 {t_plat} 主页免登录直抓"
                    exec_errors.append(err_msg)
                    platform_logs.append({"platform": t_plat, "keyword": f"定点:{t_label}", "status": "failed", "found": 0, "kept": 0, "error": err_msg})
                    continue

                # 网站或公开 RSS URL 定点抓取
                target_url = t_val if t_val.startswith(("http://", "https://")) else ""
                if not target_url:
                    err_msg = f"[{t_plat}] 目标「{t_label}」缺少完整的 https:// 主页或网页链接"
                    exec_errors.append(err_msg)
                    platform_logs.append({"platform": t_plat, "keyword": f"定点:{t_label}", "status": "failed", "found": 0, "kept": 0, "error": err_msg})
                    continue
                if args.dry_run:
                    ok_u, r_u = _is_safe_public_target_url(target_url)
                    if not ok_u:
                        exec_errors.append(f"[{t_plat}] {r_u}")
                        platform_logs.append({"platform": t_plat, "keyword": f"定点:{t_label}", "status": "failed", "found": 0, "kept": 0, "error": r_u})
                    else:
                        platform_logs.append({"platform": t_plat, "keyword": f"定点:{t_label}", "status": "ok", "found": 0, "kept": 0})
                    continue
                call_max = min(max_per_kw, max_per_run - len(collected_by_id))
                try:
                    scanned_cnt, web_entries = _fetch_public_website_entries(target_url, max_items=call_max)
                    kept_w = 0
                    for w_row in web_entries:
                        if len(collected_by_id) >= max_per_run or kept_w >= call_max:
                            break
                        norm = normalize_scraped_item({**w_row, "platform": t_plat}, f"定点:{t_label}")
                        if norm and norm["sourcePostId"] not in collected_by_id:
                            collected_by_id[norm["sourcePostId"]] = norm
                            kept_w += 1
                    platform_logs.append({
                        "platform": t_plat,
                        "keyword": f"定点:{t_label}",
                        "status": "ok",
                        "found": max(scanned_cnt, kept_w),
                        "kept": kept_w,
                    })
                    log(f"✅ [{t_plat}] 定点「{t_label}」扫描 {scanned_cnt} 条，收录 {kept_w} 条")
                except Exception as exc:
                    err_msg = f"[{t_plat}] 定点巡检「{t_label}」失败: {str(exc)[:160]}"
                    exec_errors.append(err_msg)
                    platform_logs.append({"platform": t_plat, "keyword": f"定点:{t_label}", "status": "failed", "found": 0, "kept": 0, "error": err_msg})

        for p_idx, plat in enumerate([] if is_target_task else platforms):
            if task_stopped or len(collected_by_id) >= candidate_pool_cap:
                break

            # P0-1 & P2-13: 每次读取实时最新平台状态——若处于 blocked / pending_verify / offline，验证通过前拒绝访问原站（免登录公开渠道除外）
            if plat != "xiaohongshu" and plat not in public_cookie_free_set:
                cur_plat_state = load_platform_state()
                prev_p = cur_plat_state.get(plat) if isinstance(cur_plat_state.get(plat), dict) else {}
                if prev_p.get("status") in ("blocked", "pending_verify", "offline"):
                    prev_p_slot = "xhs-backup" if prev_p.get("slot") == "xhs-backup" else "default"
                    msg = f"[{plat}] 账号当前处于需验证挂起状态（{prev_p.get('reason') or '待人工验证恢复'}），已跳过访问保护账号"
                    risk_errors.append(msg)
                    platform_logs.append({"platform": plat, "slot": prev_p_slot, "keyword": "前置风控保护", "status": "blocked", "error": msg})
                    log("⚠️ " + msg)
                    continue

            if p_idx > 0 and step_done > 0 and plat not in public_cookie_free_set:
                cool = random.uniform(30.0, 44.0)
                log(f"平台切换防风控冷却 {cool:.1f}s...")
                time.sleep(cool)

            default_min_for_plat = 500 if plat == "youtube" else (200 if plat == "github" else (50 if plat == "hellogithub" else 2000))
            raw_plat_min = min_likes_map.get(plat, default_min_for_plat)
            plat_min = max(0, int(raw_plat_min if raw_plat_min is not None else default_min_for_plat)) if enforce_min else 0

            # 免登录公开三渠道（YouTube / GitHub 周榜 / HelloGitHub 精选）
            if plat in public_cookie_free_set:
                if plat == "youtube":
                    yt_kws = [str(k).strip() for k in (keywords or []) if str(k).strip()]
                    if not yt_kws:
                        yt_kws = [str(k).strip() for k in (x_search_keywords or []) if str(k).strip()] or ["AI video tutorial", "Vibe Coding", "AI workflow"]
                    for y_idx, y_kw in enumerate(yt_kws[:6]):
                        rem_run = candidate_pool_cap - len(collected_by_id)
                        if rem_run <= 0 or task_stopped:
                            break
                        if y_idx > 0 and not args.dry_run:
                            time.sleep(1.2)
                        step_done += 1
                        pct = min(90, 15 + int(75 * step_done / total_steps))
                        if report_progress_and_check_cancel(f"正在免登录检索 [YouTube] 关键词「{y_kw}」({step_done}/{total_steps})", pct):
                            task_stopped = True
                            break
                        if args.dry_run:
                            platform_logs.append({"platform": "youtube", "keyword": y_kw, "status": "ok", "found": 0, "kept": 0})
                            continue
                        call_max = min(max_per_kw, rem_run)
                        yt_res = scrape_youtube_keyword(y_kw, min_likes=plat_min, max_items=call_max, days=days)
                        if yt_res.get("status") != "ok":
                            err_y = yt_res.get("error") or "YouTube 检索失败"
                            exec_errors.append(f"[youtube] {err_y}")
                            platform_logs.append({"platform": "youtube", "keyword": y_kw, "status": "failed", "found": 0, "kept": 0, "error": err_y})
                            log(f"❌ [youtube]「{y_kw}」失败: {err_y}")
                            continue
                        kept_y = 0
                        for raw_row in yt_res.get("items") or []:
                            norm = normalize_scraped_item(
                                {**raw_row, "capture_mode": raw_row.get("capture_mode") or "weekly_search", "source_channel": "youtube_search"},
                                y_kw,
                            )
                            if norm and norm["sourcePostId"] not in collected_by_id:
                                collected_by_id[norm["sourcePostId"]] = norm
                                kept_y += 1
                                if kept_y >= call_max or len(collected_by_id) >= candidate_pool_cap:
                                    break
                        platform_logs.append({
                            "platform": "youtube",
                            "keyword": y_kw,
                            "status": "ok",
                            "found": int(yt_res.get("scanned") or kept_y),
                            "kept": kept_y,
                        })
                        log(f"✅ [youtube]「{y_kw}」扫描 {yt_res.get('scanned', 0)} 条，达标收录 {kept_y} 条")
                elif plat == "github":
                    step_done += 1
                    pct = min(90, 15 + int(75 * step_done / total_steps))
                    if report_progress_and_check_cancel(f"正在读取 [GitHub 周榜] 本周星标飙升项目 (门槛 +{plat_min} 星)", pct):
                        task_stopped = True
                        break
                    if args.dry_run:
                        platform_logs.append({"platform": "github", "keyword": "GitHub每周星标榜", "status": "ok", "found": 0, "kept": 0})
                        continue
                    call_max = min(max(max_per_kw, 12), candidate_pool_cap - len(collected_by_id))
                    gh_res = scrape_github_weekly_trending(min_weekly_stars=plat_min, max_items=max(1, call_max), keywords=keywords or None)
                    if gh_res.get("status") != "ok":
                        err_g = gh_res.get("error") or "GitHub 周榜读取失败"
                        exec_errors.append(f"[github] {err_g}")
                        platform_logs.append({"platform": "github", "keyword": "GitHub每周星标榜", "status": "failed", "found": 0, "kept": 0, "error": err_g})
                        log(f"❌ [github] 周榜失败: {err_g}")
                        continue
                    kept_g = 0
                    for raw_row in gh_res.get("items") or []:
                        norm = normalize_scraped_item(raw_row, "GitHub每周星标榜")
                        if norm and norm["sourcePostId"] not in collected_by_id:
                            collected_by_id[norm["sourcePostId"]] = norm
                            kept_g += 1
                            if kept_g >= call_max or len(collected_by_id) >= candidate_pool_cap:
                                break
                    platform_logs.append({
                        "platform": "github",
                        "keyword": "GitHub每周星标榜",
                        "status": "ok",
                        "found": int(gh_res.get("scanned") or kept_g),
                        "kept": kept_g,
                    })
                    log(f"✅ [github] 周榜扫描 {gh_res.get('scanned', 0)} 个项目，相关达标收录 {kept_g} 个")
                elif plat == "hellogithub":
                    step_done += 1
                    pct = min(90, 15 + int(75 * step_done / total_steps))
                    if report_progress_and_check_cancel("正在筛选 [HelloGitHub] 与我们相关的精选开源项目", pct):
                        task_stopped = True
                        break
                    if args.dry_run:
                        platform_logs.append({"platform": "hellogithub", "keyword": "HelloGitHub相关精选", "status": "ok", "found": 0, "kept": 0})
                        continue
                    call_max = min(max(max_per_kw, 10), candidate_pool_cap - len(collected_by_id))
                    hg_res = scrape_hellogithub_relevant(min_stars=plat_min, max_items=max(1, call_max), keywords=keywords or None)
                    if hg_res.get("status") != "ok":
                        err_h = hg_res.get("error") or "HelloGitHub 读取失败"
                        exec_errors.append(f"[hellogithub] {err_h}")
                        platform_logs.append({"platform": "hellogithub", "keyword": "HelloGitHub相关精选", "status": "failed", "found": 0, "kept": 0, "error": err_h})
                        log(f"❌ [hellogithub] 失败: {err_h}")
                        continue
                    kept_h = 0
                    for raw_row in hg_res.get("items") or []:
                        norm = normalize_scraped_item(raw_row, "HelloGitHub相关精选")
                        if norm and norm["sourcePostId"] not in collected_by_id:
                            collected_by_id[norm["sourcePostId"]] = norm
                            kept_h += 1
                            if kept_h >= call_max or len(collected_by_id) >= candidate_pool_cap:
                                break
                    platform_logs.append({
                        "platform": "hellogithub",
                        "keyword": "HelloGitHub相关精选",
                        "status": "ok",
                        "found": int(hg_res.get("scanned") or kept_h),
                        "kept": kept_h,
                    })
                    log(f"✅ [hellogithub] 扫描 {hg_res.get('scanned', 0)} 个项目，相关精选收录 {kept_h} 个")
                continue

            # 海外三平台
            if plat in overseas_set:
                step_done += 1
                pct = min(90, 15 + int(75 * step_done / total_steps))
                ov_slot = resolve_overseas_ego_slot(plat, "default")
                if report_progress_and_check_cancel(
                    f"正在海外低频巡航 [{plat}]（槽位={ov_slot}, 最低赞={plat_min}, 自动收藏={'开' if auto_bookmark else '关'}）",
                    pct,
                ):
                    task_stopped = True
                    break

                ov_srv = ensure_egolite_slot_running(ov_slot)
                open_overseas_spaces.add(ov_srv)
                plat_bookmark_remaining = 4 if auto_bookmark else 0

                def ingest_overseas_batch(items_raw: list[dict[str, Any]], kw_tag: str, quota_limit: int) -> int:
                    kept = 0
                    for raw_row in items_raw:
                        if len(collected_by_id) >= candidate_pool_cap or kept >= quota_limit:
                            break
                        row_in = {**raw_row, "_skip_cover_inline": True} if args.dry_run and isinstance(raw_row, dict) else raw_row
                        norm = normalize_scraped_item(row_in, kw_tag)
                        if isinstance(norm, dict):
                            norm.pop("_skip_cover_inline", None)
                        if norm and norm["sourcePostId"] not in collected_by_id:
                            collected_by_id[norm["sourcePostId"]] = norm
                            kept += 1
                    return kept

                if plat == "x":
                    cur_plat_meta = load_platform_state()
                    meta_obj = cur_plat_meta.get("_meta") if isinstance(cur_plat_meta.get("_meta"), dict) else {}
                    x_rot_offset = int(meta_obj.get("xKwOffset", 0) or 0)
                    try:
                        x_queries = build_x_weekly_queries(x_search_keywords, plat_min, days, x_rot_offset)
                    except TypeError:
                        x_queries = build_x_weekly_queries(x_search_keywords, plat_min, days)
                    cleaned_x_kws = [k for k in (x_search_keywords or []) if str(k or "").strip()]

                    x_blocked = False
                    x_failed = False
                    x_valid_cards = 0
                    x_queries_executed = 0
                    allow_x_search = rule_mode not in ("feed", "target")
                    allow_x_feed = rule_mode not in ("search", "target")
                    if not allow_x_search:
                        x_queries = []

                    for q_idx, (kw_label, full_query) in enumerate(x_queries):
                        rem_run = max_per_run - len(collected_by_id)
                        if rem_run <= 0 or task_stopped:
                            break
                        if q_idx > 0:
                            if report_progress_and_check_cancel(f"准备检索 [x] 关键词「{kw_label}」({q_idx + 1}/{len(x_queries)})", pct):
                                task_stopped = True
                                break
                            q_cool = random.uniform(25.0, 38.0)
                            log(f"[x] 周高赞检索间隔冷却 {q_cool:.1f}s...")
                            time.sleep(q_cool)
                            if report_progress_and_check_cancel(f"正在检索 [x] 关键词「{kw_label}」", pct):
                                task_stopped = True
                                break

                        call_max = min(max_per_kw, rem_run)
                        log(f"[x:{ov_slot}] 原生周高赞检索「{full_query}」(上限={call_max}, 剩余书签额度={plat_bookmark_remaining})")
                        try:
                            x_res = run_overseas_ego(
                                ov_srv,
                                {
                                    "platform": "x",
                                    "mode": "search",
                                    "query": full_query,
                                    "minLikes": plat_min,
                                    "publishWindowDays": days,
                                    "maxItems": call_max,
                                    "bookmarkBudget": plat_bookmark_remaining,
                                    "scrollSteps": max(1, min(12, round(feed_steps / 4))),
                                    "autoBookmark": auto_bookmark and plat_bookmark_remaining > 0,
                                },
                            )
                        except Exception as exc:
                            err_msg = f"[x] 浏览器巡航调用异常: {str(exc)[:160]}"
                            exec_errors.append(err_msg)
                            platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": f"周高赞:{kw_label}", "status": "failed", "error": err_msg})
                            log("❌ " + err_msg)
                            x_failed = True
                            if report_progress_and_check_cancel("[x] 检索阶段已检查取消状态", pct):
                                task_stopped = True
                            break

                        x_queries_executed += 1
                        used_bm = max(int(x_res.get("bookmarkAttempts") or 0), int(x_res.get("bookmarkedCount") or 0))
                        plat_bookmark_remaining = max(0, plat_bookmark_remaining - used_bm)

                        # P0-6: 先独立落盘风控/导航报错并关闭空间，再检查取消（取消时绝不漏锁，且绝不把数据入库）
                        if x_res.get("nav_failed"):
                            err_msg = f"[x] {x_res.get('reason') or '导航失败'}"
                            exec_errors.append(err_msg)
                            platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": f"周高赞:{kw_label}", "status": "failed", "found": int(x_res.get("scanned") or 0), "kept": 0, "error": err_msg})
                            x_failed = True
                            if report_progress_and_check_cancel(f"已完成 [x] 检索「{kw_label}」", pct):
                                task_stopped = True
                            break

                        if x_res.get("blocked"):
                            b_reason = x_res.get("reason") or "触发登录或安全验证"
                            msg = f"[x] 周高赞检索「{kw_label}」时拦截: {b_reason}，已 0 重试立即停机"
                            update_platform_state("x", {
                                "status": "blocked",
                                "slot": ov_slot,
                                "blockedAt": datetime.now(SH_TZ).isoformat(),
                                "reason": b_reason,
                            })
                            risk_errors.append(msg)
                            _safe_close_overseas_once(ov_srv)
                            x_blocked = True
                            if report_progress_and_check_cancel(f"已完成 [x] 检索「{kw_label}」", pct):
                                task_stopped = True
                                platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": f"周高赞:{kw_label}", "status": "blocked", "found": int(x_res.get("scanned") or 0), "kept": 0, "error": msg})
                                break
                            kept_pre = ingest_overseas_batch(x_res.get("items") or [], f"周高赞:{kw_label}", call_max)
                            platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": f"周高赞:{kw_label}", "status": "blocked", "found": int(x_res.get("scanned") or kept_pre), "kept": kept_pre, "error": msg})
                            log("⚠️ " + msg)
                            break

                        if report_progress_and_check_cancel(f"已完成 [x] 检索「{kw_label}」", pct):
                            task_stopped = True
                            break

                        x_valid_cards += int(x_res["validCards"]) if "validCards" in x_res else len(x_res.get("items") or [])
                        kept_pre = ingest_overseas_batch(x_res.get("items") or [], f"周高赞:{kw_label}", call_max)
                        platform_logs.append({
                            "platform": "x",
                            "slot": ov_slot,
                            "keyword": f"周高赞:{kw_label}",
                            "status": "ok",
                            "found": int(x_res.get("scanned") or kept_pre),
                            "kept": kept_pre,
                        })
                        log(f"✅ [x]「{kw_label}」扫描 {x_res.get('scanned', 0)} 条，达标收录 {kept_pre} 条（新增书签 {x_res.get('bookmarkedCount', 0)} 条）")

                    if len(cleaned_x_kws) > 1 and x_queries_executed > 0 and not task_stopped and not comm_aborted:
                        update_platform_state("_meta", {"status": "meta", "xKwOffset": (x_rot_offset + x_queries_executed) % len(cleaned_x_kws)})

                    rem_for_feed = candidate_pool_cap - len(collected_by_id)
                    if allow_x_feed and not x_blocked and not x_failed and not task_stopped and rem_for_feed > 0:
                        if report_progress_and_check_cancel("准备执行 [x] For You 推荐流巡航", pct):
                            task_stopped = True
                            break
                        if x_queries:
                            f_cool = random.uniform(20.0, 30.0)
                            log(f"[x] 切换 For You 刷流前冷却 {f_cool:.1f}s...")
                            time.sleep(f_cool)
                            if report_progress_and_check_cancel("正在执行 [x] For You 推荐流巡航", pct):
                                task_stopped = True
                                break
                        call_max = min(feed_candidate_cap, rem_for_feed)
                        try:
                            xf_res = run_overseas_ego(
                                ov_srv,
                                {
                                    "platform": "x",
                                    "mode": "feed",
                                    "minLikes": plat_min,
                                    "publishWindowDays": days,
                                    "maxItems": call_max,
                                    "targetItems": feed_steps,
                                    "skipKeywordFilter": skip_feed_kw_filter,
                                    "bookmarkBudget": plat_bookmark_remaining,
                                    "scrollSteps": max(1, min(15, round(feed_steps / 3))),
                                    "autoBookmark": auto_bookmark and plat_bookmark_remaining > 0,
                                },
                            )
                            used_bm_f = max(int(xf_res.get("bookmarkAttempts") or 0), int(xf_res.get("bookmarkedCount") or 0))
                            plat_bookmark_remaining = max(0, plat_bookmark_remaining - used_bm_f)

                            if xf_res.get("nav_failed"):
                                err_msg = f"[x] 首页刷流导航失败: {xf_res.get('reason') or ''}"
                                exec_errors.append(err_msg)
                                platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": "刷流推荐", "status": "failed", "found": int(xf_res.get("scanned") or 0), "kept": 0, "error": err_msg})
                                x_failed = True
                                if report_progress_and_check_cancel("已完成 [x] For You 推荐流巡航", pct):
                                    task_stopped = True
                                    break
                            elif xf_res.get("blocked"):
                                b_reason = xf_res.get("reason") or "触发安全验证"
                                msg = f"[x] 首页刷流拦截: {b_reason}，已 0 重试停机"
                                update_platform_state("x", {
                                    "status": "blocked",
                                    "slot": ov_slot,
                                    "blockedAt": datetime.now(SH_TZ).isoformat(),
                                    "reason": b_reason,
                                })
                                risk_errors.append(msg)
                                _safe_close_overseas_once(ov_srv)
                                x_blocked = True
                                if report_progress_and_check_cancel("已完成 [x] For You 推荐流巡航", pct):
                                    task_stopped = True
                                    platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": "刷流推荐", "status": "blocked", "found": int(xf_res.get("scanned") or 0), "kept": 0, "error": msg})
                                    break
                                kept_xf = ingest_overseas_batch(xf_res.get("items") or [], "刷流推荐", call_max)
                                platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": "刷流推荐", "status": "blocked", "found": int(xf_res.get("scanned") or kept_xf), "kept": kept_xf, "error": msg})
                            else:
                                if report_progress_and_check_cancel("已完成 [x] For You 推荐流巡航", pct):
                                    task_stopped = True
                                    break
                                x_valid_cards += int(xf_res["validCards"]) if "validCards" in xf_res else len(xf_res.get("items") or [])
                                kept_xf = ingest_overseas_batch(xf_res.get("items") or [], "刷流推荐", call_max)
                                platform_logs.append({
                                    "platform": "x",
                                    "slot": ov_slot,
                                    "keyword": "刷流推荐",
                                    "status": "ok",
                                    "found": int(xf_res.get("scanned") or kept_xf),
                                    "kept": kept_xf,
                                })
                                log(f"✅ [x] For You 刷流扫描 {xf_res.get('scanned', 0)} 条，达标收录 {kept_xf} 条")
                        except Exception as exc:
                            err_msg = f"[x] For You 刷流异常: {str(exc)[:160]}"
                            exec_errors.append(err_msg)
                            platform_logs.append({"platform": "x", "slot": ov_slot, "keyword": "刷流推荐", "status": "failed", "error": err_msg})
                            log("❌ " + err_msg)
                            x_failed = True
                            if report_progress_and_check_cancel("[x] 推荐流异常后检查取消状态", pct):
                                task_stopped = True
                                break

                    if not task_stopped and not x_blocked and not x_failed and x_valid_cards > 0:
                        update_platform_state("x", {
                            "status": "ok",
                            "slot": ov_slot,
                            "checkedAt": datetime.now(SH_TZ).isoformat(),
                        })
                    continue

                # TikTok / Instagram / YouTube 已登录个性化刷流与点赞收藏同步
                rem_run = candidate_pool_cap - len(collected_by_id)
                if rem_run <= 0:
                    break
                if plat == "youtube" and is_yt_favorites_task:
                    call_max = min(max(feed_candidate_cap, 20), rem_run)
                else:
                    call_max = min(feed_candidate_cap, rem_run)
                yt_known_cache_file = Path(os.environ.get("VF_YOUTUBE_KNOWN_IDS_FILE", str(Path.home() / ".vf-youtube-known-ids.json")))
                yt_known_ids: list[str] = []
                if plat == "youtube":
                    seen_yt_known: set[str] = set()
                    raw_task_known = task.get("knownIds") if isinstance(task.get("knownIds"), list) else []
                    cached_local_known: list[str] = []
                    if yt_known_cache_file.is_file():
                        try:
                            parsed_k = json.loads(yt_known_cache_file.read_text(encoding="utf-8"))
                            if isinstance(parsed_k, list):
                                cached_local_known = [str(x) for x in parsed_k]
                        except Exception:
                            cached_local_known = []
                    in_run_known = [
                        cid.split(":", 1)[1]
                        for cid in collected_by_id.keys()
                        if isinstance(cid, str) and cid.startswith("youtube:")
                    ]
                    for raw_kid in [*raw_task_known, *cached_local_known, *in_run_known]:
                        clean_kid = str(raw_kid or "").strip().removeprefix("youtube:")
                        if re.match(r"^[A-Za-z0-9_-]{11}$", clean_kid) and clean_kid not in seen_yt_known:
                            seen_yt_known.add(clean_kid)
                            yt_known_ids.append(clean_kid)
                    yt_ego_mode = "favorites" if is_yt_favorites_task else "feed"
                    feed_label = "YouTube点赞收藏" if is_yt_favorites_task else "YouTube首页刷流"
                    if args.dry_run and os.environ.get("VF_DRY_RUN_ALLOW_YOUTUBE_EGO") != "1":
                        platform_logs.append({"platform": "youtube", "slot": ov_slot, "keyword": feed_label, "status": "ok", "found": 0, "kept": 0})
                        continue
                else:
                    yt_ego_mode = "feed"
                    feed_label = "ForYou刷流" if plat == "tiktok" else "Reels刷流"
                skip_yt_fav_theme = _sbool(overseas_cfg.get("skipThemeFilter"), False)
                log(f"[{plat}:{ov_slot}] 开始 {feed_label}（目标 {feed_steps} 条，候选上限={call_max}，最低赞={plat_min}，已知历史={len(yt_known_ids)}，去死板词={skip_yt_fav_theme if (plat == 'youtube' and yt_ego_mode == 'favorites') else skip_feed_kw_filter}，自动收藏={auto_bookmark and yt_ego_mode == 'feed'}）")
                try:
                    ov_res = run_overseas_ego(
                        ov_srv,
                        {
                            "platform": plat,
                            **({"mode": yt_ego_mode, "knownIds": yt_known_ids} if plat == "youtube" else {}),
                            "feedSteps": feed_steps,
                            "targetItems": feed_steps,
                            "publishWindowDays": days,
                            "skipKeywordFilter": skip_yt_fav_theme if (plat == "youtube" and yt_ego_mode == "favorites") else skip_feed_kw_filter,
                            "skipThemeFilter": skip_yt_fav_theme,
                            "minLikes": plat_min,
                            "maxItems": call_max,
                            "bookmarkBudget": 0 if (plat == "youtube" and yt_ego_mode == "favorites") else plat_bookmark_remaining,
                            "autoBookmark": auto_bookmark and plat_bookmark_remaining > 0 and not (plat == "youtube" and yt_ego_mode == "favorites"),
                        },
                    )
                except Exception as exc:
                    err_msg = f"[{plat}] 刷流浏览器调用异常: {str(exc)[:160]}"
                    exec_errors.append(err_msg)
                    platform_logs.append({"platform": plat, "slot": ov_slot, "keyword": feed_label, "status": "failed", "error": err_msg})
                    log("❌ " + err_msg)
                    if report_progress_and_check_cancel(f"[{plat}] 异常后检查取消状态", pct):
                        task_stopped = True
                        break
                    continue

                if ov_res.get("nav_failed"):
                    err_msg = f"[{plat}] {ov_res.get('reason') or '页面导航失败'}"
                    exec_errors.append(err_msg)
                    platform_logs.append({"platform": plat, "slot": ov_slot, "keyword": feed_label, "status": "failed", "found": int(ov_res.get("scanned") or 0), "kept": 0, "error": err_msg})
                    log("❌ " + err_msg)
                    if report_progress_and_check_cancel(f"已完成 [{plat}] {feed_label}", pct):
                        task_stopped = True
                        break
                    continue

                if ov_res.get("blocked"):
                    b_reason = ov_res.get("reason") or "检测到登录墙或安全验证"
                    msg = f"[{plat}] {feed_label}时拦截: {b_reason}，已 0 重试立即停机保护账号"
                    update_platform_state(plat, {
                        "status": "blocked",
                        "slot": ov_slot,
                        "blockedAt": datetime.now(SH_TZ).isoformat(),
                        "reason": b_reason,
                    })
                    risk_errors.append(msg)
                    _safe_close_overseas_once(ov_srv)
                    log("⚠️ " + msg)
                    if report_progress_and_check_cancel(f"已完成 [{plat}] {feed_label}", pct):
                        task_stopped = True
                        platform_logs.append({"platform": plat, "slot": ov_slot, "keyword": feed_label, "status": "blocked", "found": int(ov_res.get("scanned") or 0), "kept": 0, "error": msg})
                        break
                    kept_ov = ingest_overseas_batch(ov_res.get("items") or [], feed_label, call_max)
                    platform_logs.append({"platform": plat, "slot": ov_slot, "keyword": feed_label, "status": "blocked", "found": int(ov_res.get("scanned") or kept_ov), "kept": kept_ov, "error": msg})
                    continue

                if report_progress_and_check_cancel(f"已完成 [{plat}] {feed_label}", pct):
                    task_stopped = True
                    break

                kept_ov = ingest_overseas_batch(ov_res.get("items") or [], feed_label, call_max)
                if plat == "youtube":
                    merged_yt_ids = list(dict.fromkeys([
                        *yt_known_ids,
                        *[
                            cid.split(":", 1)[1]
                            for cid in collected_by_id.keys()
                            if isinstance(cid, str) and cid.startswith("youtube:")
                        ],
                    ]))[-500:]
                    if merged_yt_ids and not args.dry_run:
                        try:
                            yt_known_cache_file.write_text(json.dumps(merged_yt_ids, ensure_ascii=False), encoding="utf-8")
                        except Exception:
                            pass
                valid_ov = int(ov_res["validCards"]) if "validCards" in ov_res else len(ov_res.get("items") or [])

                scanned_ov = int(ov_res.get("scanned") or kept_ov)
                if valid_ov > 0:
                    update_platform_state(plat, {
                        "status": "ok",
                        "slot": ov_slot,
                        "checkedAt": datetime.now(SH_TZ).isoformat(),
                    })
                platform_logs.append({
                    "platform": plat,
                    "slot": ov_slot,
                    "keyword": feed_label,
                    "status": "ok",
                    "found": scanned_ov,
                    "kept": kept_ov,
                })
                log(f"✅ [{plat}] {feed_label}扫描 {scanned_ov} 条，有效卡片 {valid_ov} 张，达标收录 {kept_ov} 条（新增收藏 {ov_res.get('bookmarkedCount', 0)} 条）")
                continue

            # 国内三平台按关键词搜索
            douyin_slot = resolve_douyin_ego_slot("default") if plat == "douyin" else "default"
            for k_idx, kw in enumerate(keywords or []):
                rem_run = max_per_run - len(collected_by_id)
                if rem_run <= 0 or task_stopped:
                    break
                if k_idx > 0:
                    cool = random.uniform(24.0, 38.0)
                    log(f"[{plat}] 关键词间隔冷却 {cool:.1f}s...")
                    time.sleep(cool)

                step_done += 1
                pct = min(90, 15 + int(75 * step_done / total_steps))
                if report_progress_and_check_cancel(f"正在低频检索 [{plat}] 关键词「{kw}」({step_done}/{total_steps})", pct):
                    task_stopped = True
                    break

                call_max = min(max_per_kw, rem_run)
                log(f"开始低频检索 [{plat}] 关键词「{kw}」(最低赞={plat_min}, 窗口={days}天, 上限={call_max})")
                if plat == "xiaohongshu":
                    xhs_state = load_xhs_slot_state()
                    slots_meta = xhs_state.setdefault("slots", {})
                    avail_slots = [
                        sl for sl in XHS_ACCOUNT_SLOTS if (slots_meta.get(sl) or {}).get("status") not in ("blocked", "pending_verify")
                    ]
                    if not avail_slots:
                        msg = "[xiaohongshu] 2 个小红书小号均处于需验证/待核验状态，已停止小红书抓取等待人工扫码恢复"
                        risk_errors.append(msg)
                        for b_sl in XHS_ACCOUNT_SLOTS:
                            clean_bsl = "xhs-backup" if b_sl == "xhs-backup" else "default"
                            platform_logs.append({
                                "platform": plat,
                                "slot": clean_bsl,
                                "keyword": kw,
                                "status": "blocked",
                                "error": f"[xiaohongshu:{clean_bsl}] 处于需验证/待核验状态，已停止抓取等待扫码恢复",
                            })
                        log("⚠️ " + msg)
                        break

                    ego_res = None
                    chosen_slot = ""
                    blocked_slots_this_kw: list[tuple[str, str]] = []
                    for _ in range(len(avail_slots)):
                        chosen_slot, xhs_state = claim_next_xhs_slot()
                        slots_meta = xhs_state.setdefault("slots", {})
                        if not chosen_slot:
                            break

                        srv_name = ensure_egolite_slot_running(chosen_slot)
                        open_domestic_spaces.add(srv_name)
                        log(f"[xiaohongshu] 使用小号槽位 [{chosen_slot}] 检索「{kw}」")
                        try:
                            cand_res = run_ego_backup(
                                srv_name,
                                {"spaceName": SPACE_NAME, "platform": plat, "keyword": kw},
                            )
                        except Exception as exc:
                            err_msg = f"[xiaohongshu:{chosen_slot}] 浏览器调用异常: {str(exc)[:150]}"
                            exec_errors.append(err_msg)
                            platform_logs.append({"platform": plat, "slot": chosen_slot, "keyword": kw, "status": "failed", "error": err_msg})
                            log(err_msg)
                            continue

                        if cand_res.get("blocked"):
                            bmsg = f"[xiaohongshu:{chosen_slot}] 触发登录或安全验证，已0重试挂起该小号并关闭其任务空间"
                            xhs_state = update_single_xhs_slot_state(chosen_slot, {
                                "status": "blocked",
                                "blockedAt": datetime.now(SH_TZ).isoformat(),
                                "keyword": kw,
                            })
                            slots_meta = xhs_state.setdefault("slots", {})
                            risk_errors.append(bmsg)
                            blocked_slots_this_kw.append((chosen_slot, bmsg))
                            if not any(
                                r.get("platform") == plat
                                and r.get("slot") == chosen_slot
                                and r.get("keyword") == kw
                                and r.get("status") == "blocked"
                                for r in platform_logs
                            ):
                                platform_logs.append({
                                    "platform": plat,
                                    "slot": chosen_slot,
                                    "keyword": kw,
                                    "status": "blocked",
                                    "error": bmsg,
                                })
                            _safe_close_domestic_once(srv_name)
                            log("⚠️ " + bmsg)
                            if report_progress_and_check_cancel(f"已完成 [xiaohongshu:{chosen_slot}] 检索「{kw}」", pct):
                                task_stopped = True
                                break
                            still_ok = [
                                sl for sl in XHS_ACCOUNT_SLOTS if (slots_meta.get(sl) or {}).get("status") not in ("blocked", "pending_verify")
                            ]
                            if still_ok:
                                sw_cool = random.uniform(18.0, 26.0)
                                log(f"检测到另一小红书小号 {still_ok} 可用，冷却 {sw_cool:.1f}s 后切换继续...")
                                time.sleep(sw_cool)
                                continue
                            break

                        if report_progress_and_check_cancel(f"已完成 [xiaohongshu:{chosen_slot}] 检索「{kw}」", pct):
                            task_stopped = True
                            break

                        if not cand_res.get("filter_failed"):
                            xhs_state = update_single_xhs_slot_state(chosen_slot, {
                                "status": "ok",
                                "lastSuccessAt": datetime.now(SH_TZ).isoformat(),
                            })
                            slots_meta = xhs_state.setdefault("slots", {})
                        ego_res = cand_res
                        break

                    if task_stopped:
                        break
                    if ego_res is None:
                        if blocked_slots_this_kw:
                            for b_sl, b_err in blocked_slots_this_kw:
                                if not any(
                                    r.get("platform") == plat
                                    and r.get("slot") == b_sl
                                    and r.get("keyword") == kw
                                    and r.get("status") == "blocked"
                                    for r in platform_logs
                                ):
                                    platform_logs.append({
                                        "platform": plat,
                                        "slot": b_sl,
                                        "keyword": kw,
                                        "status": "blocked",
                                        "error": b_err,
                                    })
                        elif not any(r.get("platform") == plat and r.get("keyword") == kw for r in platform_logs):
                            fb_sl = chosen_slot if chosen_slot in ("default", "xhs-backup") else "default"
                            platform_logs.append({"platform": plat, "slot": fb_sl, "keyword": kw, "status": "blocked"})
                        break

                    if ego_res.get("filter_failed"):
                        msg = f"[{plat}:{chosen_slot}]「{kw}」筛选条件核验未通过: {ego_res.get('reason', '')}"
                        exec_errors.append(msg)
                        platform_logs.append({"platform": plat, "slot": chosen_slot, "keyword": kw, "status": "filter_failed", "error": msg})
                        log(msg)
                        continue

                    kept_here = 0
                    for raw in ego_res.get("items") or []:
                        if int(raw.get("likes") or 0) < plat_min:
                            continue
                        norm = normalize_scraped_item({**raw, "platform": plat}, kw)
                        if norm and norm["sourcePostId"] not in collected_by_id:
                            collected_by_id[norm["sourcePostId"]] = norm
                            kept_here += 1
                            if kept_here >= call_max or len(collected_by_id) >= max_per_run:
                                break
                    platform_logs.append({"platform": plat, "slot": chosen_slot, "keyword": kw, "status": "ok", "kept": kept_here})
                    log(f"✅ [{plat}:{chosen_slot}]「{kw}」达标收录 {kept_here} 条")

                elif plat == "douyin":
                    dy_srv = ensure_egolite_slot_running(douyin_slot)
                    open_domestic_spaces.add(dy_srv)
                    log(f"[douyin] 使用已登录槽位 [{douyin_slot}] 检索「{kw}」")
                    try:
                        ego_res = run_ego_backup(
                            dy_srv,
                            {"spaceName": SPACE_NAME, "platform": plat, "keyword": kw},
                        )
                    except Exception as exc:
                        err_msg = f"[{plat}] 小号浏览器调用异常: {str(exc)[:160]}"
                        exec_errors.append(err_msg)
                        platform_logs.append({"platform": plat, "slot": douyin_slot, "keyword": kw, "status": "failed", "error": err_msg})
                        log(err_msg)
                        break

                    if ego_res.get("blocked"):
                        msg = f"[{plat}] 搜索「{kw}」时检测到登录墙或安全验证码，已 0 重试立即停机保护小号"
                        update_platform_state("douyin", {
                            "status": "blocked",
                            "slot": douyin_slot,
                            "blockedAt": datetime.now(SH_TZ).isoformat(),
                            "reason": f"搜索「{kw}」触发验证",
                        })
                        risk_errors.append(msg)
                        platform_logs.append({"platform": plat, "slot": douyin_slot, "keyword": kw, "status": "blocked", "error": msg})
                        log("⚠️ " + msg)
                        _safe_close_domestic_once(dy_srv)
                        if report_progress_and_check_cancel(f"已完成 [douyin] 检索「{kw}」", pct):
                            task_stopped = True
                        break

                    if report_progress_and_check_cancel(f"已完成 [douyin] 检索「{kw}」", pct):
                        task_stopped = True
                        break

                    if ego_res.get("items"):
                        update_platform_state("douyin", {
                            "status": "ok",
                            "slot": douyin_slot,
                            "checkedAt": datetime.now(SH_TZ).isoformat(),
                        })

                    if ego_res.get("filter_failed"):
                        msg = f"[{plat}]「{kw}」筛选条件核验未通过: {ego_res.get('reason', '')}"
                        exec_errors.append(msg)
                        platform_logs.append({"platform": plat, "slot": douyin_slot, "keyword": kw, "status": "filter_failed", "error": msg})
                        log(msg)
                        continue

                    kept_here = 0
                    for raw in ego_res.get("items") or []:
                        if int(raw.get("likes") or 0) < plat_min:
                            continue
                        norm = normalize_scraped_item({**raw, "platform": plat}, kw)
                        if norm and norm["sourcePostId"] not in collected_by_id:
                            collected_by_id[norm["sourcePostId"]] = norm
                            kept_here += 1
                            if kept_here >= call_max or len(collected_by_id) >= max_per_run:
                                break
                    platform_logs.append({"platform": plat, "slot": douyin_slot, "keyword": kw, "status": "ok", "kept": kept_here})
                    log(f"✅ [{plat}]「{kw}」达标收录 {kept_here} 条")

                elif plat == "bilibili":
                    bres = scrape_bilibili_keyword(kw, min_likes=plat_min, max_items=call_max, days=days)
                    if bres["status"] == "blocked":
                        msg = f"[bilibili] 搜索「{kw}」触发验证拦截，立即停止该平台"
                        update_platform_state("bilibili", {
                            "status": "blocked",
                            "slot": "default",
                            "blockedAt": datetime.now(SH_TZ).isoformat(),
                            "reason": f"搜索「{kw}」触发验证",
                        })
                        risk_errors.append(msg)
                        platform_logs.append({"platform": plat, "slot": "default", "keyword": kw, "status": "blocked", "error": msg})
                        log("⚠️ " + msg)
                        if report_progress_and_check_cancel(f"已完成 [bilibili] 检索「{kw}」", pct):
                            task_stopped = True
                        break
                    if report_progress_and_check_cancel(f"已完成 [bilibili] 检索「{kw}」", pct):
                        task_stopped = True
                        break
                    if bres["status"] != "ok":
                        err_b = bres.get("error", "B站采集失败")
                        exec_errors.append(f"[bilibili] {err_b}")
                        platform_logs.append({"platform": plat, "slot": "default", "keyword": kw, "status": "failed", "error": err_b})
                        log(f"❌ [bilibili]「{kw}」失败: {err_b}")
                        continue
                    if bres.get("items"):
                        update_platform_state("bilibili", {"status": "ok", "slot": "default", "checkedAt": datetime.now(SH_TZ).isoformat()})
                    kept_here = 0
                    for raw in bres.get("items") or []:
                        norm = normalize_scraped_item(raw, kw)
                        if norm and norm["sourcePostId"] not in collected_by_id:
                            collected_by_id[norm["sourcePostId"]] = norm
                            kept_here += 1
                            if kept_here >= call_max or len(collected_by_id) >= max_per_run:
                                break
                    platform_logs.append({"platform": plat, "slot": "default", "keyword": kw, "status": "ok", "kept": kept_here})
                    log(f"✅ [bilibili]「{kw}」达标收录 {kept_here} 条")
    finally:
        for srv in list(open_domestic_spaces):
            _safe_close_domestic_once(srv)
        for ov_srv in list(open_overseas_spaces):
            _safe_close_overseas_once(ov_srv)

    raw_collected_count = len(collected_by_id)
    if not task_stopped and not comm_aborted and report_progress_and_check_cancel("准备提交本轮入库数据", 94):
        collected_by_id.clear()
    if graceful_stopped or canceled_by_user or task_stopped:
        collected_by_id.clear()
    if comm_aborted:
        canceled_by_user = False
        graceful_stopped = False
        collected_by_id.clear()

    items_list = [] if (graceful_stopped or canceled_by_user or comm_aborted) else list(collected_by_id.values())
    filtered_out_items: list[dict[str, Any]] = []
    _ai_enrich_fn = globals().get("enrich_scraped_items_with_ai")
    _ai_curate_fn = globals().get("curate_scraped_items_with_ai")
    if (
        items_list
        and not args.dry_run
        and callable(_ai_enrich_fn)
        and os.environ.get("VF_DISABLE_SCRAPER_AI") != "1"
    ):
        def _ai_cancel_probe(idx: int, total_cnt: int) -> bool:
            nonlocal task_stopped
            if graceful_stopped or canceled_by_user or comm_aborted or task_stopped:
                return True
            if idx > 0 and report_progress_and_check_cancel(f"正在 AI 看片打分与选品筛选 ({idx + 1}/{total_cnt})", min(93, 90 + int(3 * idx / max(1, total_cnt)))):
                task_stopped = True
                return True
            return False

        try:
            _ai_enrich_fn(
                items_list,
                log_fn=log,
                cancel_check_fn=_ai_cancel_probe,
                curation_config=ai_curation_cfg if ai_curation_cfg else None,
                active_deals=active_deals_for_ai if active_deals_for_ai else None,
            )
        except TypeError:
            try:
                _ai_enrich_fn(items_list, log_fn=log, cancel_check_fn=_ai_cancel_probe)
            except Exception as ai_exc:
                log(f"⚠️ 入库前 AI 看片分析跳过异常: {str(ai_exc)[:140]}")
        except Exception as ai_exc:
            log(f"⚠️ 入库前 AI 看片分析跳过异常: {str(ai_exc)[:140]}")
        if graceful_stopped or canceled_by_user or comm_aborted or task_stopped:
            collected_by_id.clear()
            items_list = []
        elif ai_curation_enabled and callable(_ai_curate_fn) and items_list:
            try:
                effective_cur_cfg = {**ai_curation_cfg, "maxTotalItems": max_per_run}
                items_list, filtered_out_items = _ai_curate_fn(items_list, curation_config=effective_cur_cfg, log_fn=log)
            except Exception as cur_exc:
                log(f"⚠️ AI 精筛排序跳过异常（保留全部候选）: {str(cur_exc)[:140]}")
    if len(items_list) > max_per_run:
        items_list = items_list[:max_per_run]
    has_exec_failure = bool(exec_errors)
    effective_platform_logs = list(platform_logs)
    if has_exec_failure and not any(r.get("status") not in ("ok", None) for r in effective_platform_logs):
        fallback_plat = platforms[-1] if platforms else ("website" if is_target_task else "instagram")
        effective_platform_logs.append({
            "platform": fallback_plat,
            "keyword": "浏览器空间收尾校验",
            "status": "failed",
            "error": "；".join(exec_errors)[:220],
        })

    RUNS_DIR.mkdir(parents=True, exist_ok=True)
    run_file = RUNS_DIR / f"{datetime.now(SH_TZ).strftime('%Y%m%d_%H%M%S')}_{task_id}.json"
    acknowledged_items: list[dict[str, Any]] = []
    confirmed_added_items: list[dict[str, Any]] = []
    added_items_exact = True
    total_ingested_duplicates = 0
    total_ingested_skipped = 0

    def _persist_local_run_file(ingested_cnt: int = 0) -> None:
        stopped_or_aborted = graceful_stopped or canceled_by_user or comm_aborted
        effective_items = confirmed_added_items if stopped_or_aborted else items_list
        safe_ingested = max(0, int(ingested_cnt or 0))
        run_payload = {
            "taskId": task_id,
            "attemptId": attempt_id,
            "triggerSource": trigger_source,
            "canceled": canceled_by_user,
            "stopped": graceful_stopped,
            "terminalStatus": stop_terminal_status,
            "stopReason": stop_reason,
            "finishedAt": datetime.now(SH_TZ).isoformat(),
            "platforms": platforms,
            "keywords": keywords,
            "collectedCount": raw_collected_count,
            "filteredOutCount": len(filtered_out_items),
            "acknowledgedCount": len(acknowledged_items),
            "ingestedCount": safe_ingested,
            "duplicateCount": total_ingested_duplicates,
            "skippedCount": total_ingested_skipped,
            "count": safe_ingested if stopped_or_aborted else len(items_list),
            "addedItemsExact": added_items_exact,
            "riskErrors": risk_errors,
            "execErrors": exec_errors,
            "platformLogs": effective_platform_logs,
            "acknowledgedItems": acknowledged_items,
            "addedItems": confirmed_added_items,
            "items": effective_items,
        }
        run_file.write_text(json.dumps(run_payload, ensure_ascii=False, indent=2), encoding="utf-8")

    _persist_local_run_file(0)
    log(f"本轮抓取记录已落盘: {run_file} (采集 {raw_collected_count} 条，待入库 {len(items_list)} 条)")

    slots_meta_now = xhs_state.get("slots") or {}
    all_xhs_blocked = "xiaohongshu" in platforms and bool(XHS_ACCOUNT_SLOTS) and all(
        (slots_meta_now.get(sl) or {}).get("status") in ("blocked", "pending_verify") for sl in XHS_ACCOUNT_SLOTS
    )
    non_xhs_blocked = [e for e in risk_errors if not e.startswith("[xiaohongshu:")]
    fatal_risk = all_xhs_blocked or bool(non_xhs_blocked)
    ingest_failed_err = ""

    def _emit_canceled_exit() -> int:
        cancel_problems = [*risk_errors, *exec_errors]
        if cancel_problems:
            if not args.dry_run and base_url and api_key:
                try:
                    plat_st = load_platform_state()
                    post_workbench(
                        base_url,
                        api_key,
                        "ops.workerHeartbeat",
                        {
                            "workerId": "macmini",
                            "workerName": os.environ.get("VF_WORKER_NAME", "Mac mini 抓取机"),
                            "state": "error",
                            "alert": "；".join(cancel_problems)[:280],
                            "lastError": "；".join(cancel_problems)[:280],
                            "xhsAccounts": slots_meta_now,
                            **({"douyinAccount": plat_st["douyin"]} if "douyin" in plat_st else {}),
                            **({"bilibiliAccount": plat_st["bilibili"]} if "bilibili" in plat_st else {}),
                            **({"xAccount": plat_st["x"]} if "x" in plat_st else {}),
                            **({"tiktokAccount": plat_st["tiktok"]} if "tiktok" in plat_st else {}),
                            **({"instagramAccount": plat_st["instagram"]} if "instagram" in plat_st else {}),
                            **({"youtubeAccount": plat_st["youtube"]} if "youtube" in plat_st else {}),
                            "claimNext": False,
                        },
                    )
                except Exception:
                    pass
                try:
                    post_workbench(
                        base_url,
                        api_key,
                        "ops.reportJobRun",
                        {
                            "runId": f"risk-{task_id}",
                            "triggerSource": trigger_source,
                            "platforms": platforms,
                            "status": "blocked" if fatal_risk else "failed",
                            "platformResults": [
                                {
                                    "platform": r.get("platform"),
                                    **({"slot": r["slot"]} if r.get("slot") else {}),
                                    "keyword": r.get("keyword", ""),
                                    "status": r.get("status", "failed"),
                                    "found": r.get("found", 0),
                                    "aboveThreshold": 0,
                                    **({"error": r["error"]} if r.get("error") else {}),
                                }
                                for r in effective_platform_logs
                            ],
                            "error": f"任务取消期间伴随风控或收尾异常：{'；'.join(cancel_problems)[:240]}",
                        },
                    )
                    log("VF_RUN_REPORTED:1")
                except Exception:
                    pass
            print("；".join(cancel_problems), file=sys.stderr)
            if fatal_risk:
                return 42
            if has_exec_failure:
                return 1
        if canceled_by_user:
            print(f"任务 {task_id} 已响应用户取消并安全关闭空间")
        elif stop_reason == "stale_attempt":
            print(f"任务 {task_id} 已被新执行尝试接替，已停止旧执行并安全关闭空间")
        elif stop_reason == "task_not_found":
            print(f"任务 {task_id} 在工作台已不存在，已停止后续操作并安全关闭空间")
        elif stop_reason == "task_requeued":
            print(f"任务 {task_id} 已切入排队状态 ({stop_terminal_status or 'queued'})，已停止当前执行并安全关闭空间")
        else:
            print(f"任务 {task_id} 已处于终态 ({stop_terminal_status or 'terminated'})，已停止后续操作并安全关闭空间")
        return 0

    # P0-6 & P1-8: 若用户取消或任务已入终态时同时发生了风控拦截或空间关闭失败，禁止任何内容入库，但必须独立同步账号锁定状态与收尾告警，绝不静默返回 0
    if graceful_stopped or canceled_by_user:
        return _emit_canceled_exit()

    # 1) 按 UTF-8 序列化字节数（<=750KB/批）分批入库保全数据，多张内嵌封面不触发请求体超限
    ingested_run_recorded = False
    if not args.dry_run and base_url and api_key and args.ingest_action and (items_list or (effective_platform_logs and not fatal_risk and not has_exec_failure)):
        max_batch_bytes = 750_000
        batches: list[list[dict[str, Any]]] = []
        if items_list:
            cur_batch: list[dict[str, Any]] = []
            cur_bytes = 0
            for it in items_list:
                it_bytes = len(json.dumps(it, ensure_ascii=False).encode("utf-8"))
                if cur_batch and (cur_bytes + it_bytes > max_batch_bytes):
                    batches.append(cur_batch)
                    cur_batch = [it]
                    cur_bytes = it_bytes
                else:
                    cur_batch.append(it)
                    cur_bytes += it_bytes
            if cur_batch:
                batches.append(cur_batch)
        else:
            batches = [[]]

        def _is_nonneg_int(val: Any) -> bool:
            return isinstance(val, int) and not isinstance(val, bool) and val >= 0

        def _batch_item_matches_returned_key(item_obj: Any, ret_key: str) -> bool:
            if not isinstance(item_obj, dict) or not ret_key:
                return False
            cand_fields = [
                str(item_obj.get("sourcePostId") or "").strip(),
                str(item_obj.get("postId") or item_obj.get("post_id") or "").strip(),
                str(item_obj.get("url") or "").strip(),
            ]
            if ret_key in cand_fields:
                return True
            key_tail = ret_key.split(":", 1)[-1].strip()
            if key_tail and any(f and (f == key_tail or key_tail in f) for f in cand_fields):
                return True
            return False

        def _validate_batch_ingest_response(res_obj: Any, expected_batch: list[dict[str, Any]]) -> tuple[bool, str]:
            if not isinstance(res_obj, dict):
                return False, "响应非对象"
            if res_obj.get("ok") is not True:
                return False, f"ok 非 true ({res_obj.get('ok')!r})"
            if str(res_obj.get("runId") or "") != task_id:
                return False, f"runId 不匹配 ({res_obj.get('runId')!r} != {task_id!r})"
            raw_dup_flag = res_obj.get("duplicateBatch", False)
            if not isinstance(raw_dup_flag, bool):
                return False, f"duplicateBatch 类型非法 ({raw_dup_flag!r})"
            if not (_is_nonneg_int(res_obj.get("added")) and _is_nonneg_int(res_obj.get("duplicates")) and _is_nonneg_int(res_obj.get("skipped"))):
                return False, "计数缺失或非整数"
            c_add = int(res_obj["added"])
            c_dup = int(res_obj["duplicates"])
            c_skp = int(res_obj["skipped"])
            n_batch = len(expected_batch)
            if raw_dup_flag:
                if c_add != 0 or c_dup != 0 or c_skp != 0:
                    return False, f"重复批携带非零增量 ({c_add}/{c_dup}/{c_skp})"
            else:
                if c_add + c_dup + c_skp != n_batch:
                    return False, f"计数合计 ({c_add}+{c_dup}+{c_skp}) 与提交批量 ({n_batch}) 不一致"
            has_idx = "addedIndices" in res_obj
            has_keys = "addedKeys" in res_obj
            if has_idx:
                idx_list = res_obj.get("addedIndices")
                if not isinstance(idx_list, list) or len(idx_list) != c_add:
                    return False, "addedIndices 数量与 added 不一致"
                if any(not _is_nonneg_int(ix) or ix >= n_batch for ix in idx_list):
                    return False, "addedIndices 存在越界或非法下标"
                if len(set(idx_list)) != len(idx_list):
                    return False, "addedIndices 存在重复下标"
            if has_keys:
                key_list = res_obj.get("addedKeys")
                if not isinstance(key_list, list) or len(key_list) != c_add:
                    return False, "addedKeys 数量与 added 不一致"
                if any(not isinstance(kv, str) or not kv.strip() for kv in key_list):
                    return False, "addedKeys 含空键"
                if len(set(key_list)) != len(key_list):
                    return False, "addedKeys 存在重复键"
            if has_idx and has_keys:
                for ix, kv in zip(res_obj["addedIndices"], res_obj["addedKeys"]):
                    if not _batch_item_matches_returned_key(expected_batch[ix], kv):
                        return False, f"addedIndices[{ix}] 与 addedKeys ({kv}) 不对应"
            return True, ""

        batch_prefix = attempt_id or task_id
        total_ingested_added = 0
        active_batch_idx = 0
        newly_queued_cover_count = 0
        try:
            for b_idx, batch_items in enumerate(batches):
                active_batch_idx = b_idx
                ing_res = post_workbench(
                    base_url,
                    api_key,
                    args.ingest_action,
                    {
                        "runId": task_id,
                        "taskId": task_id,
                        **({"attemptId": attempt_id} if attempt_id else {}),
                        **rule_meta_payload,
                        "batchId": f"{batch_prefix}:b{b_idx}",
                        **({"accumulateBatch": True} if b_idx > 0 else {}),
                        "triggerSource": trigger_source,
                        "platforms": platforms,
                        "items": batch_items,
                        "includeAddedKeys": True,
                        "includeCoverReceipts": True,
                        "platformLogs": effective_platform_logs if b_idx == 0 else [],
                        "xhsAccounts": slots_meta_now,
                        "source": "macmini_worker",
                    },
                )
                valid_ing_res, invalid_reason = _validate_batch_ingest_response(ing_res, batch_items)
                if not valid_ing_res:
                    raise RuntimeError(
                        f"入库回执校验未通过 (batch={b_idx}, {invalid_reason}): {json.dumps(ing_res, ensure_ascii=False)[:140]}"
                    )
                is_dup_batch = ing_res.get("duplicateBatch") is True
                b_added = int(ing_res["added"])
                b_dups = int(ing_res["duplicates"])
                b_skips = int(ing_res["skipped"])
                total_ingested_added += b_added
                total_ingested_duplicates += b_dups
                total_ingested_skipped += b_skips
                if not is_dup_batch:
                    acknowledged_items.extend(batch_items)
                batch_added_rows: list[dict[str, Any]] = []
                if "addedIndices" in ing_res:
                    for raw_idx in ing_res["addedIndices"]:
                        confirmed_added_items.append(batch_items[raw_idx])
                        batch_added_rows.append(batch_items[raw_idx])
                elif "addedKeys" in ing_res:
                    key_set = {str(k) for k in ing_res["addedKeys"] if k}
                    matched_batch = [
                        bit for bit in batch_items
                        if any(_batch_item_matches_returned_key(bit, kv) for kv in key_set)
                    ]
                    if len(matched_batch) == b_added:
                        confirmed_added_items.extend(matched_batch)
                        batch_added_rows.extend(matched_batch)
                    else:
                        added_items_exact = False
                elif b_added == 0:
                    pass
                elif b_added == len(batch_items):
                    confirmed_added_items.extend(batch_items)
                    batch_added_rows.extend(batch_items)
                else:
                    added_items_exact = False

                if not is_dup_batch and any(k in ing_res for k in ("savedCoverIds", "savedCoverPostIds", "failedCoverIds", "failedCoverPostIds")):
                    saved_cov_ids = {str(x) for x in (ing_res.get("savedCoverIds") or []) if x}
                    saved_cov_posts = {str(x) for x in (ing_res.get("savedCoverPostIds") or []) if x}
                    failed_cov_posts = {str(x) for x in (ing_res.get("failedCoverPostIds") or []) if x}
                    mark_pending_cover_uploads_confirmed(saved_cov_ids, saved_cov_posts)
                    added_post_keys = {str(r.get("sourcePostId") or "") for r in batch_added_rows if r.get("sourcePostId")}
                    unconfirmed_cov_rows = []
                    for bit in batch_items:
                        cov_s = str(bit.get("thumbnail") or bit.get("cover") or "")
                        if not cov_s.startswith("data:image/"):
                            continue
                        bpid = str(bit.get("sourcePostId") or "")
                        if bpid and bpid in saved_cov_posts:
                            continue
                        if (bpid and bpid in failed_cov_posts) or (bpid and bpid in added_post_keys):
                            unconfirmed_cov_rows.append(bit)
                    if unconfirmed_cov_rows:
                        newly_queued_cover_count += enqueue_pending_cover_uploads(
                            unconfirmed_cov_rows,
                            error_reason=f"importWeeklyHot cover receipt unconfirmed (run={task_id}, batch={b_idx})",
                        )
                log(f"中台入库 ({args.ingest_action} 批次 {b_idx + 1}/{len(batches)}) 响应: {json.dumps(ing_res, ensure_ascii=False)[:240]}")
            ingested_run_recorded = True
            _persist_local_run_file(total_ingested_added)
            if newly_queued_cover_count > 0:
                time.sleep(1.2)
                flush_pending_cover_uploads(base_url, api_key, max_batches=2, ignore_backoff=True, log_fn=log)
        except Exception as exc:
            err_s = str(exc)
            is_inactive_reject = "BATCH_CONTENT_CONFLICT" not in err_s and (
                "TASK_ATTEMPT_INACTIVE" in err_s
                or "已被取消" in err_s
                or "非活跃执行尝试" in err_s
                or ("HTTP 409" in err_s and any(tok in err_s for tok in ("已拦截", "已取消", "已结束", "非活跃", "不存在", "待领单", "尝试")))
            )
            if is_inactive_reject:
                _record_graceful_stop(err_msg=err_s)
                _persist_local_run_file(total_ingested_added)
                log(f"入库中途任务已终止或切入新尝试 ({err_s[:160]})，已保留终止前已确认新增 {total_ingested_added} 条并停止上传剩余批次")
                return _emit_canceled_exit()
            if "BATCH_CONTENT_CONFLICT" not in err_s and "HTTP 400" not in err_s and "HTTP 401" not in err_s and "HTTP 403" not in err_s:
                uncommitted_covs = [
                    bit
                    for rem_b in batches[active_batch_idx:]
                    for bit in rem_b
                    if isinstance(bit, dict) and str(bit.get("thumbnail") or bit.get("cover") or "").startswith("data:image/")
                ]
                if uncommitted_covs:
                    q_cnt = enqueue_pending_cover_uploads(uncommitted_covs, error_reason=f"importWeeklyHot error: {err_s[:140]}")
                    if q_cnt > 0:
                        log(f"⚠️ 入库网络/服务异常，已将 {q_cnt} 张已抓到的封面写入本地持续重传队列")
            _persist_local_run_file(total_ingested_added)
            ingest_failed_err = f"中台入库接口 ({args.ingest_action}) 调用失败: {err_s[:180]}"
            log("❌ " + ingest_failed_err)

    # 2) 同步平台账号健康状态到工作台（带 currentTaskId + claimNext=False）
    all_problems = [*risk_errors, *exec_errors, *([ingest_failed_err] if ingest_failed_err else [])]
    if not args.dry_run and base_url and api_key:
        try:
            plat_st = load_platform_state()
            post_workbench(
                base_url,
                api_key,
                "ops.workerHeartbeat",
                {
                    "workerId": "macmini",
                    "workerName": os.environ.get("VF_WORKER_NAME", "Mac mini 抓取机"),
                    "state": "error" if (fatal_risk or has_exec_failure or bool(ingest_failed_err)) else "busy",
                    "currentTaskId": task_id if not task_id.startswith("local-") else "",
                    "alert": "；".join(all_problems)[:280] if (fatal_risk or has_exec_failure or ingest_failed_err) else "",
                    "lastError": "；".join(all_problems)[:280] if all_problems else "",
                    "xhsAccounts": slots_meta_now,
                    **({"douyinAccount": plat_st["douyin"]} if "douyin" in plat_st else {}),
                    **({"bilibiliAccount": plat_st["bilibili"]} if "bilibili" in plat_st else {}),
                    **({"xAccount": plat_st["x"]} if "x" in plat_st else {}),
                    **({"tiktokAccount": plat_st["tiktok"]} if "tiktok" in plat_st else {}),
                    **({"instagramAccount": plat_st["instagram"]} if "instagram" in plat_st else {}),
                    **({"youtubeAccount": plat_st["youtube"]} if "youtube" in plat_st else {}),
                    "claimNext": False,
                },
            )
        except Exception:
            pass

    # 3) 若发生风控、执行失败或入库失败，且尚未写入同一 runId 的运行记录（或入库中途失败），补报关联同一 task_id 的运行记录
    run_reported = ingested_run_recorded and not ingest_failed_err
    if (fatal_risk or has_exec_failure or ingest_failed_err) and not run_reported:
        if not args.dry_run and base_url and api_key:
            try:
                post_workbench(
                    base_url,
                    api_key,
                    "ops.reportJobRun",
                    {
                        "runId": task_id,
                        **({"attemptId": attempt_id} if attempt_id else {}),
                        **rule_meta_payload,
                        "triggerSource": trigger_source,
                        "platforms": platforms,
                        "status": "blocked" if fatal_risk else "failed",
                        "platformResults": [
                            {
                                "platform": r.get("platform"),
                                **({"slot": r["slot"]} if r.get("slot") else {}),
                                "keyword": r.get("keyword", ""),
                                "status": r.get("status", "ok"),
                                "found": r.get("found", r.get("kept", 0)),
                                "aboveThreshold": r.get("kept", 0),
                                **({"error": r["error"]} if r.get("error") else {}),
                            }
                            for r in effective_platform_logs
                        ],
                        "error": "；".join(all_problems)[:280],
                    },
                )
                run_reported = True
            except Exception:
                pass

    if run_reported:
        log("VF_RUN_REPORTED:1")

    if ingest_failed_err:
        print("；".join(all_problems), file=sys.stderr)
        return 3
    if fatal_risk:
        print("；".join(all_problems), file=sys.stderr)
        return 42
    if has_exec_failure:
        print("；".join(all_problems), file=sys.stderr)
        return 1

    warn_suffix = f"（提醒：{ '；'.join(risk_errors) }）" if risk_errors else ""
    plat_summary_label = ",".join(platforms) if platforms else ("定点目标" if is_target_task else "无平台")
    summary = f"低频抓取与刷流完成（{plat_summary_label}）：共收录达标高赞内容 {len(items_list)} 条（记录: {run_file.name}）{warn_suffix}"
    print(summary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
