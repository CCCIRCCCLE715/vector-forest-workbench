#!/usr/bin/env python3
"""
向量森林 · Mac mini 国内外六平台（小红书 / 抖音 / B站 / X / TikTok / Instagram）真实低频防风控抓取与巡航执行器
专为挂载到 `vf_macmini_worker.py --scraper-cmd` 设计：

核心防风控、安全与合规机制：
1. 凭据零暴露：采用 Python `urllib.request` 直连（显式 bypass 本地代理或通过安全 HTTPS 请求），绝不将 API Key 拼入 `curl -H` 命令行进程参数，且严禁将 `https://` 正式域名回退重发到公网明文 `http://`；
2. 风控挂起前置熔断：任何平台若在本地状态文件已处于 `blocked` 状态，在人工验证恢复解锁前拒绝再次访问该平台（防止带病连撞风控），并直接报错提醒；
3. 整轮总额度与每平台共用收藏预算：
   - 打开任何平台/关键词前先检查整轮剩余 `remaining_run_quota = max_per_run - len(collected_by_id)`，为 0 立即停步，绝不多抓多点收藏；
   - X 多词搜索与首页刷流共用同一平台 `x_bookmark_budget`（整轮最多 4 次原站书签），绝不叠加成 16 次；
   - 支持 `minLikes=0`（不因 `or 500` 误回退），支持 `feedSteps` 3~60 步完整透传；
4. 运行中取消实时感知：每步进度回传检查任务是否已被工作台取消（`canceled`），一旦取消立即中止后续平台并安全关闭空间；
5. 统一部分成功 / 失败 / 被拦语义与数据保全：
   - 即使中途某平台被拦或报错，此前已采到的合法高赞条目仍先入库保全；
   - 即使入库接口异常，也绝不跳过风控状态与 `ops.reportJobRun` 独立告警上报（关联同一 `task_id` 与真实 `triggerSource`，不重复制造多条未处理报错）；
   - 任何单平台 `failed` / `blocked` / `nav_failed` 均返回非 0 退出码，确保队列任务状态与运行记录严格一致；
6. 空间只关一次并核验结果：记录实际打开过的空间并只关闭一次，校验 `closedSpace` 状态，绝不反向创建或接管用户空间。
"""

from __future__ import annotations

import argparse
import json
import os
import random
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

KB_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(KB_ROOT / "scripts"))
try:
    from kb_store import compute_permanent_fields  # type: ignore
    from merge_and_clean import canonical_key, is_own_video  # type: ignore
except Exception:
    def compute_permanent_fields(plat: str, cid: str, url: str, title: str, author: str) -> tuple[str, str, str]:
        pid = cid.split(":", 1)[1] if ":" in cid else cid
        return pid, "", url

    def canonical_key(url: str, fallback_plat: str = "") -> tuple[str, str]:
        return fallback_plat or "web", f"{fallback_plat or 'web'}:{abs(hash(url))}"

    def is_own_video(author: str, url: str) -> bool:
        a = (author or "").strip().lstrip("@").lower()
        return a in {"黄白", "黄白aigc", "huangbai", "huangbai_", "huangbaiaigc"}

from vf_overseas_collector import (  # noqa: E402
    build_x_weekly_queries,
    close_overseas_space,
    fetch_cover_as_data_url,
    resolve_overseas_ego_slot,
    run_overseas_ego,
    snapshot_slot_cookie_presence,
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
TOPIC_ASSISTANT_BACKEND = Path("/Users/huangbai/orca/projects/Home/topic-assistant-public/backend")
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


def post_workbench(base_url: str, api_key: str, action: str, payload: dict[str, Any], timeout_s: int = 30) -> dict[str, Any]:
    """使用内存直连 HTTP(S) 请求（ProxyHandler({}) 绕过本机 Clash 代理直连工作台，绝不在 ps 命令行参数暴露 API Key，且严禁将 HTTPS 降级回退到明文 HTTP）。"""
    if not base_url or not api_key:
        return {}
    endpoint = base_url.rstrip("/") + "/api/workbench"
    parsed = urllib.parse.urlparse(endpoint)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"不支持的工作台协议: {parsed.scheme}")

    body_bytes = json.dumps({"action": action, "input": payload}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=body_bytes,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "X-VF-Automation-Key": api_key,
            "User-Agent": "VF-MacMini-Scraper/1.1",
        },
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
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
        chk = subprocess.run(["pgrep", "-f", f"--ego-server-name={server_name}"], capture_output=True)
        if chk.returncode != 0 and BACKUP_EGO_SCRIPT.is_file():
            log(f"正在启动独立小号2 Ego Lite ({server_name})...")
            subprocess.run(["bash", str(BACKUP_EGO_SCRIPT)], check=False)
            time.sleep(4.0)
    else:
        chk = subprocess.run(["pgrep", "-ix", "ego lite"], capture_output=True)
        if chk.returncode != 0:
            log("正在启动默认槽 Ego Lite 实例...")
            subprocess.run(["open", "-a", "/Applications/Ego Lite.app"], capture_output=True, check=False)
            subprocess.run(["open", "-a", "/Applications/ego lite.app"], capture_output=True, check=False)
            time.sleep(4.0)
    return server_name


def load_xhs_slot_state() -> dict[str, Any]:
    if XHS_SLOT_STATE_FILE.is_file():
        try:
            return json.loads(XHS_SLOT_STATE_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"nextIndex": 0, "slots": {}}


def save_xhs_slot_state(state: dict[str, Any]) -> None:
    tmp = XHS_SLOT_STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(XHS_SLOT_STATE_FILE)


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
    st = load_platform_state()
    prev = st.get(platform) if isinstance(st.get(platform), dict) else {}
    merged = dict(info)
    # 连续 blocked 时保留首次 blockedAt，确保告警确认指纹稳定
    if merged.get("status") == "blocked" and prev.get("status") == "blocked" and prev.get("blockedAt"):
        merged["blockedAt"] = prev["blockedAt"]
    st[platform] = merged
    tmp = PLATFORM_STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(st, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(PLATFORM_STATE_FILE)
    return st


def resolve_douyin_ego_slot(fallback_slot: str = "default") -> str:
    override = os.environ.get("VF_DOUYIN_EGO_SLOT", "").strip()
    if override:
        return override
    for slot_name in ("default", "xhs-backup"):
        pres = snapshot_slot_cookie_presence(slot_name)
        if pres.get("douyin"):
            return slot_name
    return fallback_slot


EGO_SEARCH_JS_PATH = Path("/Users/huangbai/.gemini/skills/video-collect/scripts/egolite_keyword_search.py")


def _load_ego_step_js() -> str:
    sys.path.insert(0, str(EGO_SEARCH_JS_PATH.parent))
    import egolite_keyword_search as eks  # type: ignore

    return eks.EGO_STEP_JS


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


def close_ego_space(server_name: str) -> None:
    """安全关闭国内搜索任务空间（若空间不存在或属于用户，绝不反向创建或强占）。"""
    ego_bin = shutil.which("ego-browser") or str(Path.home() / ".local" / "bin" / "ego-browser")
    cmd = [ego_bin]
    if server_name:
        cmd.append(f"--ego-server-name={server_name}")
    cmd.append("nodejs")
    safe_finish_js = f"""
(async () => {{
  const name = {json.dumps(SPACE_NAME)};
  const existing = (await listTaskSpaces()).find(s => s.name === name);
  if (!existing || existing.ownership === "user") {{
    console.log("SAFE_CLOSED:skip");
    return;
  }}
  const task = await useTaskSpace(name);
  const res = await task.finish({{ keep: [] }});
  console.log("SAFE_CLOSED:" + Boolean(res?.closedSpace ?? true));
}})();
"""
    try:
        subprocess.run(cmd, input=safe_finish_js, capture_output=True, text=True, timeout=30)
    except Exception:
        pass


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
            "cover_url": d.get("cover_url") or d.get("thumbnail") or "",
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
    inline_overseas_cover = not bool(raw.get("_skip_cover_inline"))
    plat, cid = canonical_key(url, raw.get("platform") or "")
    title = (raw.get("title") or "").strip()
    author = (raw.get("author") or "").strip()
    if is_own_video(author, url):
        return None
    if plat == "xiaohongshu" and "/search_result/" in url:
        url = url.replace("/search_result/", "/explore/")
        url = re.sub(r"xsec_source=(&|$)", r"xsec_source=pc_search\1", url)
    post_id, app_deeplink, perm_search_url = compute_permanent_fields(plat, cid, url, title, author)
    now_iso = datetime.now(SH_TZ).isoformat()
    today = datetime.now(SH_TZ).strftime("%Y-%m-%d")

    raw_likes = raw.get("likes")
    likes_val = int(raw_likes) if isinstance(raw_likes, (int, float)) else None
    cover_val = (raw.get("cover_url") or "").strip()
    if inline_overseas_cover and plat in {"x", "tiktok", "instagram"} and cover_val.startswith(("http://", "https://")):
        data_cov = fetch_cover_as_data_url(cover_val, plat)
        if data_cov:
            cover_val = data_cov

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
        **({"bookmarked": True} if parse_strict_bool(raw.get("bookmarked"), False) else {}),
        **({"captureMode": raw.get("capture_mode")} if raw.get("capture_mode") else {}),
    }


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
    parser.add_argument("--feed-steps", type=int, default=0, help="覆盖海外单平台刷流条数（3~60）")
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
    trigger_source = "schedule" if (task.get("triggerSource") == "schedule" or task_id.startswith("sched-")) else "manual"

    platforms = args.platform or task.get("platforms") or ["xiaohongshu", "douyin", "bilibili"]
    keywords = args.keyword if args.keyword is not None else (task.get("keywords") if "keywords" in task else ["Seedance"])
    thresholds = task.get("thresholds") or {}
    min_likes_map = {
        "xiaohongshu": 1000,
        "douyin": 5000,
        "bilibili": 2000,
        "x": 500,
        "tiktok": 5000,
        "instagram": 2000,
        **(thresholds.get("minLikes") or {}),
    }
    days = max(1, min(365, int(thresholds.get("publishWindowDays") or 7)))
    max_per_kw = max(1, min(100, int(thresholds.get("maxItemsPerKeyword") or 10)))
    max_per_run = max(1, min(500, int(thresholds.get("maxItemsPerRun") or 50)))
    enforce_min = _sbool(thresholds.get("enforceMinLikes"), True)
    overseas_cfg = task.get("overseas") if isinstance(task.get("overseas"), dict) else {}
    # dry-run 时强制关闭原站收藏点击，防止测试误改真实账号收藏夹
    auto_bookmark = False if (args.no_bookmark or args.dry_run) else _sbool(overseas_cfg.get("autoBookmark"), True)
    raw_cfg_steps = overseas_cfg.get("feedStepsPerPlatform")
    feed_steps = args.feed_steps if args.feed_steps > 0 else max(3, min(60, int(raw_cfg_steps) if raw_cfg_steps is not None else 16))

    if args.keyword is not None:
        x_search_keywords: list[str] | None = args.keyword
    elif "xSearchKeywords" in overseas_cfg and isinstance(overseas_cfg.get("xSearchKeywords"), list):
        x_search_keywords = overseas_cfg["xSearchKeywords"]
    else:
        x_search_keywords = ["AI video", "Vibe Coding", "ComfyUI"]

    xhs_state = load_xhs_slot_state()
    plat_state_init = load_platform_state()
    open_domestic_spaces: set[str] = set()
    open_overseas_spaces: set[str] = set()

    collected_by_id: dict[str, dict[str, Any]] = {}
    platform_logs: list[dict[str, Any]] = []
    risk_errors: list[str] = []
    exec_errors: list[str] = []
    canceled_by_user = False

    overseas_set = {"x", "tiktok", "instagram"}
    domestic_count = sum(1 for p in platforms if p not in overseas_set)
    overseas_count = sum(1 for p in platforms if p in overseas_set)
    total_steps = max(1, domestic_count * max(1, len(keywords or [])) + overseas_count)
    step_done = 0

    def report_progress_and_check_cancel(progress_text: str, pct_val: int) -> bool:
        """上报进度并检查队列任务是否已被用户在工作台点取消。"""
        if args.dry_run or not base_url or not api_key or not task_id or task_id.startswith(("local-", "sched-")):
            return False
        try:
            resp = post_workbench(
                base_url,
                api_key,
                "ops.updateWorkerTask",
                {
                    "taskId": task_id,
                    "status": "running",
                    "progress": progress_text,
                    "progressPercent": pct_val,
                },
            )
            if resp.get("canceled") or (isinstance(resp.get("task"), dict) and resp["task"].get("status") == "canceled"):
                log(f"收到工作台取消信号 ({task_id})，立即中止后续操作并清理空间")
                return True
        except Exception:
            pass
        return False

    try:
        for p_idx, plat in enumerate(platforms):
            if canceled_by_user or len(collected_by_id) >= max_per_run:
                break

            # P0-1: 前置拦截锁——若该单账号平台上次已被标为 blocked，未人工验证解锁前拒绝继续访问原站
            if plat != "xiaohongshu":
                prev_p = plat_state_init.get(plat) if isinstance(plat_state_init.get(plat), dict) else {}
                if prev_p.get("status") == "blocked":
                    msg = f"[{plat}] 账号当前处于需验证挂起状态（{prev_p.get('reason') or '待人工验证恢复'}），已跳过访问保护账号"
                    risk_errors.append(msg)
                    platform_logs.append({"platform": plat, "keyword": "前置风控保护", "status": "blocked", "error": msg})
                    log("⚠️ " + msg)
                    continue

            if p_idx > 0 and step_done > 0:
                cool = random.uniform(30.0, 44.0)
                log(f"平台切换防风控冷却 {cool:.1f}s...")
                time.sleep(cool)

            raw_plat_min = min_likes_map.get(plat, 1000)
            plat_min = max(0, int(raw_plat_min if raw_plat_min is not None else 1000)) if enforce_min else 0

            # 海外三平台
            if plat in overseas_set:
                step_done += 1
                pct = min(90, 15 + int(75 * step_done / total_steps))
                ov_slot = resolve_overseas_ego_slot(plat, "default")
                if report_progress_and_check_cancel(
                    f"正在海外低频巡航 [{plat}]（槽位={ov_slot}, 最低赞={plat_min}, 自动收藏={'开' if auto_bookmark else '关'}）",
                    pct,
                ):
                    canceled_by_user = True
                    break

                ov_srv = ensure_egolite_slot_running(ov_slot)
                open_overseas_spaces.add(ov_srv)
                # P0-2: 每平台整轮共用最多 4 次新收藏配额
                plat_bookmark_remaining = 4 if auto_bookmark else 0

                def ingest_overseas_batch(items_raw: list[dict[str, Any]], kw_tag: str, quota_limit: int) -> int:
                    kept = 0
                    for raw_row in items_raw:
                        if len(collected_by_id) >= max_per_run or kept >= quota_limit:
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
                    x_queries = build_x_weekly_queries(x_search_keywords, plat_min, days)
                    x_blocked = False
                    x_failed = False

                    for q_idx, (kw_label, full_query) in enumerate(x_queries):
                        rem_run = max_per_run - len(collected_by_id)
                        if rem_run <= 0 or canceled_by_user:
                            break
                        if q_idx > 0:
                            q_cool = random.uniform(25.0, 38.0)
                            log(f"[x] 周高赞检索间隔冷却 {q_cool:.1f}s...")
                            time.sleep(q_cool)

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
                                    "scrollSteps": max(1, min(6, feed_steps // 3)),
                                    "autoBookmark": auto_bookmark and plat_bookmark_remaining > 0,
                                },
                            )
                        except Exception as exc:
                            err_msg = f"[x] 浏览器巡航调用异常: {str(exc)[:160]}"
                            exec_errors.append(err_msg)
                            platform_logs.append({"platform": "x", "keyword": f"周高赞:{kw_label}", "status": "failed", "error": err_msg})
                            log("❌ " + err_msg)
                            x_failed = True
                            break

                        plat_bookmark_remaining = max(0, plat_bookmark_remaining - int(x_res.get("bookmarkedCount") or 0))
                        # 先保全被拦前已采到的有效数据
                        kept_pre = ingest_overseas_batch(x_res.get("items") or [], f"周高赞:{kw_label}", call_max)

                        if x_res.get("nav_failed"):
                            err_msg = f"[x] {x_res.get('reason') or '导航失败'}"
                            exec_errors.append(err_msg)
                            platform_logs.append({"platform": "x", "keyword": f"周高赞:{kw_label}", "status": "failed", "found": int(x_res.get("scanned") or kept_pre), "kept": kept_pre, "error": err_msg})
                            x_failed = True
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
                            platform_logs.append({"platform": "x", "keyword": f"周高赞:{kw_label}", "status": "blocked", "found": int(x_res.get("scanned") or kept_pre), "kept": kept_pre, "error": msg})
                            log("⚠️ " + msg)
                            if close_overseas_space(ov_srv):
                                open_overseas_spaces.discard(ov_srv)
                            x_blocked = True
                            break

                        platform_logs.append({
                            "platform": "x",
                            "keyword": f"周高赞:{kw_label}",
                            "status": "ok",
                            "found": int(x_res.get("scanned") or kept_pre),
                            "kept": kept_pre,
                        })
                        log(f"✅ [x]「{kw_label}」扫描 {x_res.get('scanned', 0)} 条，达标收录 {kept_pre} 条（新增书签 {x_res.get('bookmarkedCount', 0)} 条）")

                    rem_for_feed = max_per_run - len(collected_by_id)
                    if not x_blocked and not x_failed and not canceled_by_user and rem_for_feed > 0:
                        if x_queries:
                            f_cool = random.uniform(20.0, 30.0)
                            log(f"[x] 切换 For You 刷流前冷却 {f_cool:.1f}s...")
                            time.sleep(f_cool)
                        call_max = min(max_per_kw, rem_for_feed)
                        try:
                            xf_res = run_overseas_ego(
                                ov_srv,
                                {
                                    "platform": "x",
                                    "mode": "feed",
                                    "minLikes": plat_min,
                                    "publishWindowDays": days,
                                    "maxItems": call_max,
                                    "bookmarkBudget": plat_bookmark_remaining,
                                    "scrollSteps": max(1, min(8, feed_steps // 2)),
                                    "autoBookmark": auto_bookmark and plat_bookmark_remaining > 0,
                                },
                            )
                            plat_bookmark_remaining = max(0, plat_bookmark_remaining - int(xf_res.get("bookmarkedCount") or 0))
                            kept_xf = ingest_overseas_batch(xf_res.get("items") or [], "刷流推荐", call_max)

                            if xf_res.get("nav_failed"):
                                err_msg = f"[x] 首页刷流导航失败: {xf_res.get('reason') or ''}"
                                exec_errors.append(err_msg)
                                platform_logs.append({"platform": "x", "keyword": "刷流推荐", "status": "failed", "found": int(xf_res.get("scanned") or kept_xf), "kept": kept_xf, "error": err_msg})
                                x_failed = True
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
                                platform_logs.append({"platform": "x", "keyword": "刷流推荐", "status": "blocked", "found": int(xf_res.get("scanned") or kept_xf), "kept": kept_xf, "error": msg})
                                if close_overseas_space(ov_srv):
                                    open_overseas_spaces.discard(ov_srv)
                                x_blocked = True
                            else:
                                platform_logs.append({
                                    "platform": "x",
                                    "keyword": "刷流推荐",
                                    "status": "ok",
                                    "found": int(xf_res.get("scanned") or kept_xf),
                                    "kept": kept_xf,
                                })
                                log(f"✅ [x] For You 刷流扫描 {xf_res.get('scanned', 0)} 条，达标收录 {kept_xf} 条")
                        except Exception as exc:
                            err_msg = f"[x] For You 刷流异常: {str(exc)[:160]}"
                            exec_errors.append(err_msg)
                            platform_logs.append({"platform": "x", "keyword": "刷流推荐", "status": "failed", "error": err_msg})
                            log("❌ " + err_msg)
                            x_failed = True

                    # 只有未报错、未被拦且确实扫描到了页面内容，才写回 status=ok（空页面不盲目洗白）
                    x_total_scanned = sum(int(r.get("found") or 0) for r in platform_logs if r.get("platform") == "x")
                    if not x_blocked and not x_failed and x_total_scanned > 0:
                        update_platform_state("x", {
                            "status": "ok",
                            "slot": ov_slot,
                            "checkedAt": datetime.now(SH_TZ).isoformat(),
                        })
                    continue

                # TikTok / Instagram 拟人慢速刷流
                rem_run = max_per_run - len(collected_by_id)
                if rem_run <= 0:
                    break
                call_max = min(max_per_kw, rem_run)
                feed_label = "ForYou刷流" if plat == "tiktok" else "Reels刷流"
                log(f"[{plat}:{ov_slot}] 开始 {feed_label}（最多刷 {feed_steps} 步，上限={call_max}，最低赞={plat_min}，自动收藏={auto_bookmark}）")
                try:
                    ov_res = run_overseas_ego(
                        ov_srv,
                        {
                            "platform": plat,
                            "feedSteps": feed_steps,
                            "minLikes": plat_min,
                            "maxItems": call_max,
                            "bookmarkBudget": plat_bookmark_remaining,
                            "autoBookmark": auto_bookmark and plat_bookmark_remaining > 0,
                        },
                    )
                except Exception as exc:
                    err_msg = f"[{plat}] 刷流浏览器调用异常: {str(exc)[:160]}"
                    exec_errors.append(err_msg)
                    platform_logs.append({"platform": plat, "keyword": feed_label, "status": "failed", "error": err_msg})
                    log("❌ " + err_msg)
                    continue

                kept_ov = ingest_overseas_batch(ov_res.get("items") or [], feed_label, call_max)

                if ov_res.get("nav_failed"):
                    err_msg = f"[{plat}] {ov_res.get('reason') or '页面导航失败'}"
                    exec_errors.append(err_msg)
                    platform_logs.append({"platform": plat, "keyword": feed_label, "status": "failed", "found": int(ov_res.get("scanned") or kept_ov), "kept": kept_ov, "error": err_msg})
                    log("❌ " + err_msg)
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
                    platform_logs.append({"platform": plat, "keyword": feed_label, "status": "blocked", "found": int(ov_res.get("scanned") or kept_ov), "kept": kept_ov, "error": msg})
                    log("⚠️ " + msg)
                    if close_overseas_space(ov_srv):
                        open_overseas_spaces.discard(ov_srv)
                    continue

                scanned_ov = int(ov_res.get("scanned") or kept_ov)
                if scanned_ov > 0:
                    update_platform_state(plat, {
                        "status": "ok",
                        "slot": ov_slot,
                        "checkedAt": datetime.now(SH_TZ).isoformat(),
                    })
                platform_logs.append({
                    "platform": plat,
                    "keyword": feed_label,
                    "status": "ok",
                    "found": scanned_ov,
                    "kept": kept_ov,
                })
                log(f"✅ [{plat}] {feed_label}扫描 {scanned_ov} 条，达标收录 {kept_ov} 条（新增收藏 {ov_res.get('bookmarkedCount', 0)} 条）")
                continue

            # 国内三平台按关键词搜索
            douyin_slot = resolve_douyin_ego_slot("default") if plat == "douyin" else "default"
            for k_idx, kw in enumerate(keywords or []):
                rem_run = max_per_run - len(collected_by_id)
                if rem_run <= 0 or canceled_by_user:
                    break
                if k_idx > 0:
                    cool = random.uniform(24.0, 38.0)
                    log(f"[{plat}] 关键词间隔冷却 {cool:.1f}s...")
                    time.sleep(cool)

                step_done += 1
                pct = min(90, 15 + int(75 * step_done / total_steps))
                if report_progress_and_check_cancel(f"正在低频检索 [{plat}] 关键词「{kw}」({step_done}/{total_steps})", pct):
                    canceled_by_user = True
                    break

                call_max = min(max_per_kw, rem_run)
                log(f"开始低频检索 [{plat}] 关键词「{kw}」(最低赞={plat_min}, 窗口={days}天, 上限={call_max})")
                if plat == "xiaohongshu":
                    slots_meta = xhs_state.setdefault("slots", {})
                    avail_slots = [
                        sl for sl in XHS_ACCOUNT_SLOTS if (slots_meta.get(sl) or {}).get("status") != "blocked"
                    ]
                    if not avail_slots:
                        msg = "[xiaohongshu] 2 个小红书小号均处于需验证/登录状态，已停止小红书抓取等待人工扫码恢复"
                        risk_errors.append(msg)
                        platform_logs.append({"platform": plat, "keyword": kw, "status": "blocked", "error": msg})
                        log("⚠️ " + msg)
                        break

                    ego_res = None
                    chosen_slot = ""
                    for _ in range(len(avail_slots)):
                        cur_avail = [
                            sl for sl in XHS_ACCOUNT_SLOTS if (slots_meta.get(sl) or {}).get("status") != "blocked"
                        ]
                        if not cur_avail:
                            break
                        idx_pick = int(xhs_state.get("nextIndex", 0)) % len(cur_avail)
                        chosen_slot = cur_avail[idx_pick]
                        xhs_state["nextIndex"] = int(xhs_state.get("nextIndex", 0)) + 1
                        save_xhs_slot_state(xhs_state)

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
                            prev_slot_info = slots_meta.get(chosen_slot) or {}
                            slots_meta[chosen_slot] = {
                                "status": "blocked",
                                "blockedAt": prev_slot_info.get("blockedAt") if prev_slot_info.get("status") == "blocked" and prev_slot_info.get("blockedAt") else datetime.now(SH_TZ).isoformat(),
                                "keyword": kw,
                            }
                            save_xhs_slot_state(xhs_state)
                            risk_errors.append(bmsg)
                            close_ego_space(srv_name)
                            open_domestic_spaces.discard(srv_name)
                            log("⚠️ " + bmsg)
                            still_ok = [
                                sl for sl in XHS_ACCOUNT_SLOTS if (slots_meta.get(sl) or {}).get("status") != "blocked"
                            ]
                            if still_ok:
                                sw_cool = random.uniform(18.0, 26.0)
                                log(f"检测到另一小红书小号 {still_ok} 可用，冷却 {sw_cool:.1f}s 后切换继续...")
                                time.sleep(sw_cool)
                                continue
                            break

                        slots_meta[chosen_slot] = {"status": "ok", "lastSuccessAt": datetime.now(SH_TZ).isoformat()}
                        save_xhs_slot_state(xhs_state)
                        ego_res = cand_res
                        break

                    if ego_res is None:
                        platform_logs.append({"platform": plat, "keyword": kw, "status": "blocked"})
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
                        platform_logs.append({"platform": plat, "keyword": kw, "status": "failed", "error": err_msg})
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
                        platform_logs.append({"platform": plat, "keyword": kw, "status": "blocked", "error": msg})
                        log("⚠️ " + msg)
                        close_ego_space(dy_srv)
                        open_domestic_spaces.discard(dy_srv)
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
                        platform_logs.append({"platform": plat, "keyword": kw, "status": "filter_failed", "error": msg})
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
                    platform_logs.append({"platform": plat, "keyword": kw, "status": "ok", "kept": kept_here})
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
                        platform_logs.append({"platform": plat, "keyword": kw, "status": "blocked", "error": msg})
                        log("⚠️ " + msg)
                        break
                    if bres["status"] != "ok":
                        err_b = bres.get("error", "B站采集失败")
                        exec_errors.append(f"[bilibili] {err_b}")
                        platform_logs.append({"platform": plat, "keyword": kw, "status": "failed", "error": err_b})
                        log(f"❌ [bilibili]「{kw}」失败: {err_b}")
                        continue
                    update_platform_state("bilibili", {"status": "ok", "slot": "default", "checkedAt": datetime.now(SH_TZ).isoformat()})
                    kept_here = 0
                    for raw in bres.get("items") or []:
                        norm = normalize_scraped_item(raw, kw)
                        if norm and norm["sourcePostId"] not in collected_by_id:
                            collected_by_id[norm["sourcePostId"]] = norm
                            kept_here += 1
                            if kept_here >= call_max or len(collected_by_id) >= max_per_run:
                                break
                    platform_logs.append({"platform": plat, "keyword": kw, "status": "ok", "kept": kept_here})
                    log(f"✅ [bilibili]「{kw}」达标收录 {kept_here} 条")
    finally:
        for srv in list(open_domestic_spaces):
            close_ego_space(srv)
        for ov_srv in list(open_overseas_spaces):
            try:
                close_overseas_space(ov_srv)
            except Exception:
                pass

    items_list = list(collected_by_id.values())
    RUNS_DIR.mkdir(parents=True, exist_ok=True)
    run_file = RUNS_DIR / f"{datetime.now(SH_TZ).strftime('%Y%m%d_%H%M%S')}_{task_id}.json"
    run_payload = {
        "taskId": task_id,
        "triggerSource": trigger_source,
        "canceled": canceled_by_user,
        "finishedAt": datetime.now(SH_TZ).isoformat(),
        "platforms": platforms,
        "keywords": keywords,
        "count": len(items_list),
        "riskErrors": risk_errors,
        "execErrors": exec_errors,
        "platformLogs": platform_logs,
        "items": items_list,
    }
    run_file.write_text(json.dumps(run_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    log(f"本轮抓取记录已落盘: {run_file} (共 {len(items_list)} 条)")

    if canceled_by_user:
        print(f"任务 {task_id} 已响应用户取消并安全关闭空间")
        return 0

    slots_meta_now = xhs_state.get("slots") or {}
    all_xhs_blocked = "xiaohongshu" in platforms and bool(XHS_ACCOUNT_SLOTS) and all(
        (slots_meta_now.get(sl) or {}).get("status") == "blocked" for sl in XHS_ACCOUNT_SLOTS
    )
    non_xhs_blocked = [e for e in risk_errors if not e.startswith("[xiaohongshu:")]
    fatal_risk = all_xhs_blocked or bool(non_xhs_blocked)
    has_exec_failure = bool(exec_errors)
    ingest_failed_err = ""

    # 1) 只要有已采到的合法高赞条目（或无错误的正常巡航记录），先执行入库保全数据，绝不因后续有平台被拦就丢弃前面已抓到的数据；且入库异常不阻断后续风控上报
    ingested_run_recorded = False
    if not args.dry_run and base_url and api_key and args.ingest_action and (items_list or (platform_logs and not fatal_risk and not has_exec_failure)):
        try:
            ing_res = post_workbench(
                base_url,
                api_key,
                args.ingest_action,
                {
                    "runId": task_id,
                    "taskId": task_id,
                    "triggerSource": trigger_source,
                    "platforms": platforms,
                    "items": items_list,
                    "platformLogs": platform_logs,
                    "xhsAccounts": slots_meta_now,
                    "source": "macmini_worker",
                },
            )
            ingested_run_recorded = True
            log(f"中台入库 ({args.ingest_action}) 响应: {json.dumps(ing_res, ensure_ascii=False)[:300]}")
        except Exception as exc:
            ingest_failed_err = f"中台入库接口 ({args.ingest_action}) 调用失败: {str(exc)[:180]}"
            log("❌ " + ingest_failed_err)

    # 2) 同步平台账号健康状态到工作台（带 currentTaskId + claimNext=False，绝不把正在收尾的当前队列任务误标为重启中断！）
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
                    "claimNext": False,
                },
            )
        except Exception:
            pass

    # 3) 若发生风控、执行失败或入库失败，且尚未由 importWeeklyHot 写入同一 runId 的运行记录，上报唯一一条关联同一 task_id + triggerSource 的运行记录
    if (fatal_risk or has_exec_failure or ingest_failed_err) and not ingested_run_recorded:
        if not args.dry_run and base_url and api_key:
            try:
                post_workbench(
                    base_url,
                    api_key,
                    "ops.reportJobRun",
                    {
                        "runId": task_id,
                        "triggerSource": trigger_source,
                        "platforms": platforms,
                        "status": "blocked" if fatal_risk else "failed",
                        "platformResults": [
                            {
                                "platform": r.get("platform"),
                                "keyword": r.get("keyword", ""),
                                "status": r.get("status", "ok"),
                                "found": r.get("found", r.get("kept", 0)),
                                "aboveThreshold": r.get("kept", 0),
                                **({"error": r["error"]} if r.get("error") else {}),
                            }
                            for r in platform_logs
                        ],
                        "error": "；".join(all_problems)[:280],
                    },
                )
            except Exception:
                pass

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
    summary = f"低频抓取与刷流完成（{','.join(platforms)}）：共收录达标高赞内容 {len(items_list)} 条（记录: {run_file.name}）{warn_suffix}"
    print(summary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
