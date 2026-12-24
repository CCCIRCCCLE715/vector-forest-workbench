#!/usr/bin/env python3
"""
向量森林 · Mac mini 低频心跳与串行任务队列守护脚本
- 默认每 1 小时（带 ±10 分钟随机浮动）向中台发送一次心跳并同步最新抓取规则；
- 定时抓取时间在基准时间前后按 scheduleJitterMinutes（默认 ±30 分钟）随机偏移，防整点机械特征；
- 严格单机串行执行队列任务，跑完当前单后自动检查是否有下一单，全部清空后再休眠。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import shlex
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

SH_TZ = ZoneInfo("Asia/Shanghai")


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


def post_workbench(base_url: str, api_key: str, action: str, payload: dict) -> dict:
    endpoint = base_url.rstrip("/") + "/api/workbench"
    body_str = json.dumps({"action": action, "input": payload}, ensure_ascii=False)
    proc = _run_curl_post(endpoint, api_key, body_str, timeout_s=25)
    # 火山引擎大陆机房 443 端口未备案域名 SNI 重置时，自动回退直连同机正式端口 118.196.95.140:4173
    if proc.returncode != 0 and "work.huangbai.online" in endpoint:
        proc = _run_curl_post("http://118.196.95.140:4173/api/workbench", api_key, body_str, timeout_s=25)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or f"curl exit {proc.returncode}").strip())
    out = proc.stdout or ""
    raw_body, _, code_part = out.rpartition("\n__HTTP_STATUS__:")
    status_code = int(code_part.strip()) if code_part.strip().isdigit() else 0
    if status_code >= 400:
        raise RuntimeError(f"HTTP {status_code}: {raw_body[:240]}")
    return json.loads(raw_body) if raw_body.strip() else {}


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

        time.sleep(max(15, sleep_sec))


if __name__ == "__main__":
    raise SystemExit(main())
