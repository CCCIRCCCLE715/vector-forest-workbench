#!/usr/bin/env python3
"""
向量森林 · Mac mini 海外三平台（X / TikTok / Instagram）低频巡航、周高赞检索与精准锁卡收藏模块

核心安全与防风控机制：
1. 严格导航与全阶段风控复检：
   - 任何 `page.goto` 失败立即报 `nav_failed` 终止，绝不吞异常读旧页面；
   - 在提取前、点击前、点击后、滚动前与函数退出前均复检全页与弹窗（`[role="dialog"]`、登录墙、滑块、Arkose/Turnstile 挑战），哪怕底下有推文/视频也立即 0 重试熔断停机。
2. 整轮平台共用收藏尝试配额 + 实时作品唯一 ID 同卡锁定 + 点击后状态复核：
   - 收藏上限按实际点击尝试（`bookmarkAttempts`）立即扣减额度，防止按钮回执延迟导致单批超额点击；
   - X 仅提取每张推文卡片的首个主推文状态链接，排除引用帖内层链接干扰，且严格核验有效时间戳与窗口期；
   - TikTok 与 Instagram 每次点击前后均实时重算当前卡片作品 ID（不依赖可能被虚拟列表节点复用的自定义 DOM 属性，也不跨卡片借用全局操作栏），点击后复核目标作品变为已收藏态才记 `newly_bookmarked=True`（严格区分 `already_bookmarked` 与 `newly_bookmarked`）。
3. 封面本机即时缓存（转小体积 Base64 DataURL 随分批入库落盘）：
   - 利用 Mac mini 本机代理在采集完后将海外 CDN 时效封面下载压缩为 <=140KB 的 JPEG DataURL，解决大陆服务器无海外代理及 CDN 签名过期导致的封面 403 问题。
4. 安全收尾防误接管用户空间：
   - `finish` 仅关闭本脚本创建的 `agent` 任务空间并严格要求 `closedSpace === true` 回执，不存在时绝不反向创建，且绝不调用 `claimTaskSpace` 接管用户空间。
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

SH_TZ = ZoneInfo("Asia/Shanghai")
OVERSEAS_SPACE_NAME = "vf-overseas-feed-cruise"

CITRO_APP_DIRS = [
    ("default", "ego lite"),
    ("default", "Ego Lite"),
    ("xhs-backup", "ego-lite-backup"),
]


def _host_matches_domain(host_key: str, domain: str) -> bool:
    h = (host_key or "").strip().lower().lstrip(".")
    d = domain.strip().lower().lstrip(".")
    return h == d or h.endswith("." + d)


_OV_COOKIE_BACKUP_GUARD = threading.Lock()
_OV_COOKIE_BACKUP_INFLIGHT: dict[str, object] = {}


def _read_cookie_db_online_backup(db_path: Path, max_wait_s: float = 1.2) -> tuple[bool, list[tuple[str, str, int]]]:
    """P1-15：原子占用令牌（登记即视为占用，消除登记与 Thread.start 之间的并发窗口）+ 短 busy_timeout + 进度回调截止检查。"""
    if not db_path.is_file():
        return False, []
    resolved_key = str(db_path.resolve())
    flight_token = object()
    with _OV_COOKIE_BACKUP_GUARD:
        if resolved_key in _OV_COOKIE_BACKUP_INFLIGHT:
            return False, []
        _OV_COOKIE_BACKUP_INFLIGHT[resolved_key] = flight_token

    effective_wait = max(0.15, float(max_wait_s))
    busy_ms = max(40, min(250, int(effective_wait * 400)))
    deadline_mono = time.monotonic() + effective_wait
    cancel_evt = threading.Event()
    box: dict[str, Any] = {"ok": False, "rows": [], "src_con": None}

    def _worker() -> None:
        src_con = None
        mem_con = None
        try:
            uri = f"file:{urllib.parse.quote(resolved_key)}?mode=ro"
            src_con = sqlite3.connect(uri, uri=True, timeout=busy_ms / 1000.0, check_same_thread=False)
            box["src_con"] = src_con
            src_con.execute(f"PRAGMA busy_timeout = {busy_ms}")
            mem_con = sqlite3.connect(":memory:")

            def _on_progress(_st: int, _rem: int, _tot: int) -> None:
                if cancel_evt.is_set() or time.monotonic() >= deadline_mono:
                    raise RuntimeError("ov_cookie_backup_deadline_exceeded")

            src_con.backup(mem_con, pages=64, progress=_on_progress, sleep=0.005)
            if cancel_evt.is_set() or time.monotonic() >= deadline_mono:
                return
            box["rows"] = mem_con.execute("SELECT host_key, name, expires_utc FROM cookies").fetchall()
            box["ok"] = True
        except Exception:
            box["ok"] = False
            box["rows"] = []
        finally:
            if mem_con is not None:
                try:
                    mem_con.close()
                except Exception:
                    pass
            if src_con is not None:
                try:
                    src_con.close()
                except Exception:
                    pass
            with _OV_COOKIE_BACKUP_GUARD:
                if _OV_COOKIE_BACKUP_INFLIGHT.get(resolved_key) is flight_token:
                    _OV_COOKIE_BACKUP_INFLIGHT.pop(resolved_key, None)

    th = threading.Thread(target=_worker, name=f"vf-ov-ck-backup-{os.path.basename(resolved_key)}", daemon=True)
    try:
        th.start()
    except Exception:
        with _OV_COOKIE_BACKUP_GUARD:
            if _OV_COOKIE_BACKUP_INFLIGHT.get(resolved_key) is flight_token:
                _OV_COOKIE_BACKUP_INFLIGHT.pop(resolved_key, None)
        return False, []
    th.join(timeout=effective_wait)
    if th.is_alive():
        cancel_evt.set()
        live_con = box.get("src_con")
        if live_con is not None:
            try:
                live_con.interrupt()
            except Exception:
                pass
        th.join(timeout=0.35)
        return False, []
    return bool(box["ok"]), list(box["rows"])


def snapshot_slot_cookie_presence(slot: str) -> dict[str, Any]:
    """通过带可终止时限的 SQLite 在线备份 API 做一致性只读快照（无逐文件复制回退），并做精确域名后缀匹配。"""
    res = {
        "ok": False,
        "douyin": False,
        "xiaohongshu": False,
        "bilibili": False,
        "x": False,
        "tiktok": False,
        "instagram": False,
        "youtube": False,
    }
    citro_base = Path.home() / "Library" / "Application Support" / "Citro Labs"
    cand_dirs = [
        citro_base / folder
        for s_name, folder in CITRO_APP_DIRS
        if s_name == slot and (citro_base / folder).is_dir()
    ]
    if not cand_dirs:
        return res

    now_chrome = int((time.time() + 11644473600) * 1_000_000)
    db_files: list[Path] = []
    for app_dir in cand_dirs:
        db_files.extend(sorted(app_dir.glob("*/Cookies")))
        db_files.extend(sorted(app_dir.glob("*/Network/Cookies")))
        if (app_dir / "Cookies").is_file():
            db_files.append(app_dir / "Cookies")
        if (app_dir / "Network" / "Cookies").is_file():
            db_files.append(app_dir / "Network" / "Cookies")

    for db_path in db_files:
        read_succeeded, rows = _read_cookie_db_online_backup(db_path)
        if not read_succeeded:
            continue
        res["ok"] = True

        active = [(h or "", n or "") for h, n, exp in rows if not exp or exp > now_chrome]
        dy_names = {n for h, n in active if _host_matches_domain(h, "douyin.com")}
        xhs_names = {n for h, n in active if _host_matches_domain(h, "xiaohongshu.com")}
        bili_names = {n for h, n in active if _host_matches_domain(h, "bilibili.com")}
        x_names = {n for h, n in active if _host_matches_domain(h, "x.com") or _host_matches_domain(h, "twitter.com")}
        tt_names = {n for h, n in active if _host_matches_domain(h, "tiktok.com")}
        ig_names = {n for h, n in active if _host_matches_domain(h, "instagram.com")}
        yt_names = {n for h, n in active if _host_matches_domain(h, "youtube.com")}

        if dy_names & {"sessionid", "sessionid_ss", "sid_tt", "uid_tt"}:
            res["douyin"] = True
        if "web_session" in xhs_names:
            res["xiaohongshu"] = True
        if bili_names & {"SESSDATA", "DedeUserID"}:
            res["bilibili"] = True
        if {"auth_token", "ct0"} <= x_names:
            res["x"] = True
        if tt_names & {"sessionid", "sessionid_ss", "sid_tt"}:
            res["tiktok"] = True
        if "sessionid" in ig_names and ("ds_user_id" in ig_names or "csrftoken" in ig_names):
            res["instagram"] = True
        if (
            ({"SAPISID", "SID"} <= yt_names)
            or ({"__Secure-3PAPISID", "__Secure-3PSID"} <= yt_names)
            or ({"__Secure-1PAPISID", "__Secure-1PSID"} <= yt_names)
        ):
            res["youtube"] = True
    return res


def resolve_overseas_ego_slot(platform: str, fallback_slot: str = "default") -> str:
    """与心跳探针采用完全一致的域名与会话名规则选择已登录槽位。"""
    env_key = f"VF_{platform.upper()}_EGO_SLOT"
    override = os.environ.get(env_key, "").strip()
    if override:
        return override
    for slot_name in ("default", "xhs-backup"):
        pres = snapshot_slot_cookie_presence(slot_name)
        if pres.get(platform):
            return slot_name
    return fallback_slot


def fetch_cover_as_data_url(cover_url: str, platform: str) -> str:
    """在 Mac mini 本机拉取国内外六平台封面并转为 <=140KB 的紧凑 JPEG DataURL，供服务端永久持久化。"""
    u = (cover_url or "").strip()
    if u.startswith("//"):
        u = "https:" + u
    if u.startswith("data:image/"):
        return u if len(u) <= 220_000 else ""
    if not u.startswith(("http://", "https://")):
        return ""
    if u.startswith("http://") and any(d in u for d in ("hdslb.com", "xhscdn.com", "douyinpic.com", "byteimg.com")):
        u = "https://" + u[len("http://") :]
    plat = (platform or "").strip().lower()
    referer_map = {
        "x": "https://x.com/",
        "tiktok": "https://www.tiktok.com/",
        "instagram": "https://www.instagram.com/",
        "bilibili": "https://www.bilibili.com/",
        "xiaohongshu": "https://www.xiaohongshu.com/",
        "douyin": "https://www.douyin.com/",
        "youtube": "https://www.youtube.com/",
    }
    headers = {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Referer": referer_map.get(plat, "https://x.com/"),
    }
    proxy_url = os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY") or "http://127.0.0.1:7890"
    prefer_proxy = plat in {"x", "tiktok", "instagram", "youtube"} or any(
        d in u.lower() for d in ("twimg.com", "cdninstagram.com", "fbcdn.net", "tiktokcdn", "ytimg.com")
    )
    openers: list[urllib.request.OpenerDirector] = []
    if prefer_proxy and proxy_url:
        openers.append(urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url})))
        openers.append(urllib.request.build_opener(urllib.request.ProxyHandler({})))
    else:
        openers.append(urllib.request.build_opener(urllib.request.ProxyHandler({})))
        if proxy_url:
            openers.append(urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url})))

    raw = b""
    for idx, opener in enumerate(openers):
        try:
            req = urllib.request.Request(u, headers=headers)
            with opener.open(req, timeout=10 if idx == 0 else 8) as resp:
                cand = resp.read(3 * 1024 * 1024)
            if len(cand) >= 512:
                raw = cand
                break
        except Exception:
            continue
    if len(raw) < 512:
        return ""

    with tempfile.TemporaryDirectory(prefix="vf_cov_") as td:
        src_p = Path(td) / "in.img"
        out_p = Path(td) / "out.jpg"
        src_p.write_bytes(raw)
        if Path("/usr/bin/sips").is_file():
            for max_dim, qual in ((480, 62), (400, 52), (320, 44), (260, 38)):
                try:
                    if out_p.exists():
                        out_p.unlink()
                    proc = subprocess.run(
                        ["/usr/bin/sips", "-Z", str(max_dim), "-s", "format", "jpeg", "-s", "formatOptions", str(qual), str(src_p), "--out", str(out_p)],
                        capture_output=True,
                        timeout=8,
                    )
                    if proc.returncode == 0 and out_p.is_file() and 320 <= out_p.stat().st_size <= 140_000:
                        b64 = base64.b64encode(out_p.read_bytes()).decode("ascii")
                        return f"data:image/jpeg;base64,{b64}"
                except Exception:
                    continue
        ffmpeg_bin = next(
            (p for p in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg", shutil.which("ffmpeg") or "") if p and Path(p).is_file()),
            "",
        )
        if ffmpeg_bin:
            for max_dim, qv in ((480, "5"), (360, "8"), (280, "11")):
                try:
                    if out_p.exists():
                        out_p.unlink()
                    proc = subprocess.run(
                        [
                            ffmpeg_bin,
                            "-y",
                            "-v",
                            "error",
                            "-i",
                            str(src_p),
                            "-vf",
                            f"scale='min({max_dim},iw)':'min({max_dim},ih)':force_original_aspect_ratio=decrease",
                            "-frames:v",
                            "1",
                            "-q:v",
                            qv,
                            str(out_p),
                        ],
                        capture_output=True,
                        timeout=10,
                    )
                    if proc.returncode == 0 and out_p.is_file() and 320 <= out_p.stat().st_size <= 140_000:
                        b64 = base64.b64encode(out_p.read_bytes()).decode("ascii")
                        return f"data:image/jpeg;base64,{b64}"
                except Exception:
                    continue
    if raw[:3] == b"\xff\xd8\xff" and len(raw) <= 140_000:
        return "data:image/jpeg;base64," + base64.b64encode(raw).decode("ascii")
    return ""


OVERSEAS_EGO_JS = r"""
(async () => {
const cfg = __CONFIG__;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => Math.floor(a + Math.random() * (b - a + 1));

function parseMetricCount(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).replace(/,/g, "").trim();
  if (!s) return null;
  if (!/^[\d.]+\s*[KkMmWw万亿]?$/.test(s)) return null;
  const m = s.match(/^([\d.]+)\s*([KkMmWw万亿])?$/);
  if (!m) return null;
  let val = parseFloat(m[1]);
  if (!Number.isFinite(val)) return null;
  const u = (m[2] || "").toLowerCase();
  if (u === "k") val *= 1000;
  else if (u === "m") val *= 1000000;
  else if (u === "w" || u === "万") val *= 10000;
  else if (u === "亿") val *= 100000000;
  return Math.round(val);
}

const OWN_OVERSEAS_HANDLES = new Set([
  "huangbai_",
  "huangbai",
  "huangbaiaigc",
  "黄白",
  "黄白aigc",
  "设计师黄白",
  "黄白ai",
]);

function isOwnHandle(handle) {
  const clean = String(handle || "").trim().replace(/^@+/, "").toLowerCase();
  return Boolean(clean && OWN_OVERSEAS_HANDLES.has(clean));
}

const TOPIC_SIGNAL_RE = /(?:^|[^a-z])(ai|aigc|llm|gpt|claude|gemini|openai|anthropic|cursor|codex|vibe\s*coding|coding|midjourney|comfyui|flux|sora|runway|kling|seedance|veo|pika|luma|hailuo|minimax|deepseek|qwen|agent|workflow|prompt|vfx|3d|blender|houdini|unreal|after\s*effects|shader|webgl|three\.?js|motion|animation|design|ui|ux|figma|film|cinematic|editing|camera)(?:$|[^a-z])|人工智能|大模型|智能体|提示词|工作流|分镜|特效|动画|剪辑|独立开发|编程/i;

function hasTopicSignal(text) {
  return TOPIC_SIGNAL_RE.test(String(text || ""));
}

const UI_NOISE_ONLY_RE = /^(?:查看翻译|See\s+translation|Translate\s+post|展开全文|展开|收起|…\s*更多|\.\.\.\s*more)$/iu;
const UI_NOISE_SUFFIX_RE = /(?:(?<=[^\p{Script=Han}])(?:查看翻译|展开全文)|(?<=[^A-Za-z])(?:See\s+translation|Translate\s+post)|…\s*更多|\.\.\.\s*more)\s*$/iu;

function cleanCaptionNoise(raw) {
  let s = String(raw || "").replace(/[\u200b-\u200d\ufeff]/g, "").trim();
  for (let i = 0; i < 6 && s; i++) {
    if (UI_NOISE_ONLY_RE.test(s)) return "";
    const next = s.replace(UI_NOISE_SUFFIX_RE, "").trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

async function captureClipCover(pageObj, rect) {
  if (!rect || !pageObj || typeof pageObj.cdp !== "function") return "";
  const rawX = Number(rect.x);
  const rawY = Number(rect.y);
  const rawW = Number(rect.width);
  const rawH = Number(rect.height);
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY) || !Number.isFinite(rawW) || !Number.isFinite(rawH)) return "";
  const x = Math.max(0, Math.round(rawX));
  const y = Math.max(0, Math.round(rawY));
  const w = Math.round(rawW);
  const h = Math.round(rawH);
  if (w < 72 || h < 72 || w > 10000 || h > 10000) return "";
  const scale = Math.min(1, 420 / Math.max(w, h));
  if (!Number.isFinite(scale) || scale <= 0) return "";
  try {
    const shot = await pageObj.cdp("Page.captureScreenshot", {
      format: "jpeg",
      quality: 65,
      clip: { x, y, width: w, height: h, scale },
    });
    if (shot && typeof shot.data === "string" && shot.data.length > 400 && shot.data.length <= 190000) {
      return "data:image/jpeg;base64," + shot.data;
    }
  } catch {}
  return "";
}

const spaces = await listTaskSpaces();
const existing = spaces.find(s => s.name === cfg.spaceName);

if (cfg.action === "finish") {
  if (!existing) {
    console.log("EGORESULT:" + JSON.stringify({ finished: true, existed: false, closedSpace: true }));
    return;
  }
  if (existing.ownership === "user") {
    console.log("EGORESULT:" + JSON.stringify({ finished: false, existed: true, closedSpace: false, reason: "refused_to_claim_user_space" }));
    return;
  }
  const task = await useTaskSpace(cfg.spaceName);
  const finRes = await task.finish({ keep: [] });
  const closedOk = Boolean(finRes && finRes.closedSpace === true);
  console.log("EGORESULT:" + JSON.stringify({ finished: closedOk, existed: true, closedSpace: closedOk }));
  return;
}

if (existing && existing.ownership === "user") {
  console.log("EGORESULT:" + JSON.stringify({
    nav_failed: true,
    reason: `同名任务空间 ${cfg.spaceName} 属于用户打开页面，拒绝自动接管`,
    items: [],
  }));
  return;
}

const task = !existing ? await createTaskSpace(cfg.spaceName) : await useTaskSpace(cfg.spaceName);
const minLikes = cfg.minLikes !== undefined && cfg.minLikes !== null ? Math.max(0, Number(cfg.minLikes)) : 500;
const maxKeep = Math.max(0, Number(cfg.maxItems ?? 8));
const maxBookmarks = cfg.autoBookmark
  ? Math.max(0, Math.min(Number(cfg.bookmarkBudget ?? 4), maxKeep))
  : 0;
const publishWindowDays = Math.max(1, Math.min(365, Number(cfg.publishWindowDays) || 7));

if (maxKeep <= 0) {
  console.log("EGORESULT:" + JSON.stringify({
    blocked: false,
    scanned: 0,
    validCards: 0,
    bookmarkAttempts: 0,
    bookmarkedCount: 0,
    items: [],
  }));
  return;
}

if (cfg.platform === "x") {
  const page = task.page("p1");
  const targetUrl = cfg.mode === "search"
    ? `https://x.com/search?q=${encodeURIComponent(cfg.query)}&src=typed_query&f=top`
    : "https://x.com/home";

  try {
    await page.goto(targetUrl, { timeout: 30000 });
  } catch (err) {
    console.log("EGORESULT:" + JSON.stringify({
      nav_failed: true,
      reason: `X 页面导航失败: ${String(err && err.message || err).slice(0, 140)}`,
      items: [],
    }));
    return;
  }
  await sleep(rand(5200, 7600));

  const checkXRisk = () => page.evaluate(expectedMode => {
    const href = String(location.href || "");
    if (href && !/^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\//i.test(href) && !href.includes("offline.invalid")) {
      return { blocked: true, reason: "X 页面未停留在预期域名: " + href.slice(0, 80) };
    }
    if (/\/i\/flow\/login|\/login|\/account\/access|\/i\/challenges/i.test(href)) {
      return { blocked: true, reason: "X 跳转到登录或账号验证页" };
    }
    if (expectedMode === "search" && href && !href.includes("offline.invalid") && !/\/search\b|\/hashtag\//i.test(href)) {
      return { blocked: true, reason: "X 搜索页被重定向至非预期页面: " + href.slice(0, 80) };
    }
    const dialogs = [...document.querySelectorAll('[role="dialog"], [data-testid="sheetDialog"], #arkoseFrame, iframe[src*="arkose"], iframe[src*="challenge"]')];
    for (const d of dialogs) {
      const dt = (d.innerText || d.getAttribute("aria-label") || "").slice(0, 600);
      if (/verify you are human|arkose|authenticate your account|suspicious activity|confirm your identity|log in to x|sign in to x|安全验证|解锁你的账号|登录 x/i.test(dt) || d.tagName === "IFRAME") {
        return { blocked: true, reason: "X 弹出验证或登录遮罩层" };
      }
    }
    const bodyText = (document.body?.innerText || "").slice(0, 1600);
    if (/arkose|verify you are human|authenticate your account|suspicious activity|解锁你的账号/i.test(bodyText)) {
      return { blocked: true, reason: "X 页面出现安全验证挑战" };
    }
    const loginInputs = document.querySelector('input[autocomplete="username"], input[name="text"][autocomplete="username"], a[href="/login"][data-testid="loginButton"]');
    if (loginInputs) {
      return { blocked: true, reason: "X 登录态失效或出现登录墙" };
    }
    return { blocked: false };
  }, cfg.mode || "feed");

  const initialRisk = await checkXRisk();
  if (initialRisk.blocked) {
    console.log("EGORESULT:" + JSON.stringify({ blocked: true, reason: initialRisk.reason, items: [] }));
    return;
  }

  const isFeedMode = cfg.mode !== "search";
  const skipKeywordFilter = isFeedMode && Boolean(cfg.skipKeywordFilter);
  const rawTargetItems = Number(cfg.targetItems ?? cfg.feedItems ?? 0);
  const targetItems = isFeedMode && Number.isFinite(rawTargetItems) && rawTargetItems > 0
    ? Math.max(1, Math.min(120, Math.floor(rawTargetItems)))
    : 0;
  const maxScrolls = targetItems > 0
    ? Math.max(12, Math.min(80, targetItems * 2))
    : Math.max(1, Math.min(15, Number(cfg.scrollSteps) || 4));
  let bookmarkAttempts = 0;
  let bookmarkedCount = 0;
  let validCards = 0;
  const seenIds = new Set();
  const collected = [];
  let scannedCount = 0;
  let dryScrollStreak = 0;
  const cutoffMs = Date.now() - publishWindowDays * 86400 * 1000;

  for (let step = 0; step < maxScrolls; step++) {
    const prevScannedCount = scannedCount;
    const stepRisk = await checkXRisk();
    if (stepRisk.blocked) {
      console.log("EGORESULT:" + JSON.stringify({
        blocked: true,
        reason: stepRisk.reason,
        scanned: scannedCount,
        validCards,
        bookmarkAttempts,
        bookmarkedCount,
        items: collected,
      }));
      return;
    }

    const batch = await page.evaluate(() => {
      const parseNum = raw => {
        const s = String(raw || "").replace(/,/g, "").trim();
        const m = s.match(/^([\d.]+)\s*([KkMmWw万])?$/);
        if (!m) return null;
        let v = parseFloat(m[1]);
        if (!Number.isFinite(v)) return null;
        const u = (m[2] || "").toLowerCase();
        if (u === "k") v *= 1000;
        else if (u === "m") v *= 1000000;
        else if (u === "w" || u === "万") v *= 10000;
        return Math.round(v);
      };

      const getPrimaryTweetMatch = art => {
        const firstLink = [...art.querySelectorAll('a[href*="/status/"]')].find(a =>
          /^\/[\w]+\/status\/\d+$/.test((a.getAttribute("href") || "").split("?")[0])
        );
        if (!firstLink) return null;
        const cleanHref = (firstLink.getAttribute("href") || "").split("?")[0];
        return cleanHref.match(/^\/([\w]+)\/status\/(\d+)$/);
      };

      const out = [];
      const arts = [...document.querySelectorAll('article[data-testid="tweet"]')];
      for (const art of arts) {
        const m = getPrimaryTweetMatch(art);
        if (!m) continue;
        const handle = m[1];
        const statusId = m[2];

        const textEl = art.querySelector('[data-testid="tweetText"]');
        const text = (textEl?.innerText || "").trim();
        const timeEl = art.querySelector("time");
        const dt = timeEl?.getAttribute("datetime") || "";
        const likeBtn = art.querySelector('[data-testid="like"], [data-testid="unlike"]');
        const likeAria = likeBtn?.getAttribute("aria-label") || "";
        let likes = null;
        const ariaMatch = likeAria.match(/([\d,.]+\s*[KkMmWw万]?)\s*(?:Likes?|喜欢|赞)/i);
        if (ariaMatch) likes = parseNum(ariaMatch[1]);
        if (likes === null && likeBtn) likes = parseNum(likeBtn.innerText || "");

        const bmBtn = art.querySelector('[data-testid="bookmark"], [data-testid="removeBookmark"]');
        const bmTestId = bmBtn?.getAttribute("data-testid") || "";
        const bmPressed = bmBtn ? bmBtn.getAttribute("aria-pressed") : null;
        const alreadyBookmarked = bmTestId === "removeBookmark" && bmPressed !== "false";
        const canBookmark = bmTestId === "bookmark" && (bmPressed === null || bmPressed === "false");
        const poster =
          art.querySelector("video")?.getAttribute("poster") ||
          [...art.querySelectorAll('img[src*="twimg.com/media"], img[src*="twimg.com/ext_tw_video_thumb"]')].map(i => i.src || i.getAttribute("src"))[0] ||
          "";
        const hasMedia = Boolean(
          art.querySelector('video, [data-testid="videoPlayer"], [data-testid="tweetPhoto"], img[src*="twimg.com/media"], img[src*="ext_tw_video_thumb"]')
        );

        const mediaNode =
          art.querySelector("video") ||
          art.querySelector('img[src*="twimg.com/media"], img[src*="twimg.com/ext_tw_video_thumb"]');
        const mr = mediaNode && mediaNode.getBoundingClientRect ? mediaNode.getBoundingClientRect() : null;
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 900;
        const mediaRect = mr ? {
          x: Math.max(0, mr.left),
          y: Math.max(0, mr.top),
          width: Math.max(0, Math.min(vw, mr.right) - Math.max(0, mr.left)),
          height: Math.max(0, Math.min(vh, mr.bottom) - Math.max(0, mr.top)),
        } : null;

        out.push({
          statusId,
          handle,
          url: `https://x.com/${handle}/status/${statusId}`,
          text,
          datetime: dt,
          likes,
          hasMedia,
          poster,
          mediaRect,
          canBookmark,
          alreadyBookmarked,
        });
      }
      return out;
    });

    for (const row of batch) {
      if (seenIds.has(row.statusId)) continue;
      if (targetItems > 0 && scannedCount >= targetItems) break;
      seenIds.add(row.statusId);
      scannedCount++;
      validCards++;
      if (isOwnHandle(row.handle)) continue;
      if (row.likes === null || row.likes < minLikes) continue;

      const dtMs = row.datetime ? Date.parse(row.datetime) : NaN;
      if (!Number.isFinite(dtMs) || dtMs < cutoffMs) continue;

      const signalMatched = hasTopicSignal(row.text);
      if (!skipKeywordFilter && !signalMatched) continue;
      if (cfg.requireMedia !== false && !row.hasMedia && !row.poster) continue;

      let alreadyBm = Boolean(row.alreadyBookmarked);
      let newlyBm = false;

      if (cfg.autoBookmark && signalMatched && !alreadyBm && row.canBookmark && bookmarkAttempts < maxBookmarks) {
        await sleep(rand(1400, 2600));
        const preClickRisk = await checkXRisk();
        if (preClickRisk.blocked) {
          console.log("EGORESULT:" + JSON.stringify({
            blocked: true,
            reason: preClickRisk.reason,
            scanned: scannedCount,
            validCards,
            bookmarkAttempts,
            bookmarkedCount,
            items: collected,
          }));
          return;
        }

        const clicked = await page.evaluate(sid => {
          const getPrimarySid = art => {
            const firstLink = [...art.querySelectorAll('a[href*="/status/"]')].find(a =>
              /^\/[\w]+\/status\/\d+$/.test((a.getAttribute("href") || "").split("?")[0])
            );
            if (!firstLink) return "";
            const m = (firstLink.getAttribute("href") || "").split("?")[0].match(/^\/[\w]+\/status\/(\d+)$/);
            return m ? m[1] : "";
          };
          const arts = [...document.querySelectorAll('article[data-testid="tweet"]')];
          const target = arts.find(a => getPrimarySid(a) === sid);
          if (!target) return { ok: false, reason: "card_gone" };
          const btn = target.querySelector('[data-testid="bookmark"], [data-testid="removeBookmark"]');
          if (!btn) return { ok: false, reason: "no_btn" };
          const tid = btn.getAttribute("data-testid") || "";
          const pressed = btn.getAttribute("aria-pressed");
          if (tid === "removeBookmark" && pressed !== "false") return { ok: true, already: true };
          if (tid !== "bookmark" || (pressed !== null && pressed !== "false")) {
            return { ok: false, reason: "conflicting_or_unknown_state" };
          }
          btn.click();
          return { ok: true, clicked: true };
        }, row.statusId);

        if (clicked?.already) {
          alreadyBm = true;
        } else if (clicked?.clicked) {
          bookmarkAttempts++;
          await sleep(rand(900, 1800));
          const postClickRisk = await checkXRisk();
          if (postClickRisk.blocked) {
            console.log("EGORESULT:" + JSON.stringify({
              blocked: true,
              reason: postClickRisk.reason,
              scanned: scannedCount,
              validCards,
              bookmarkAttempts,
              bookmarkedCount,
              items: collected,
            }));
            return;
          }
          const verified = await page.evaluate(sid => {
            const getPrimarySid = art => {
              const firstLink = [...art.querySelectorAll('a[href*="/status/"]')].find(a =>
                /^\/[\w]+\/status\/\d+$/.test((a.getAttribute("href") || "").split("?")[0])
              );
              if (!firstLink) return "";
              const m = (firstLink.getAttribute("href") || "").split("?")[0].match(/^\/[\w]+\/status\/(\d+)$/);
              return m ? m[1] : "";
            };
            const arts = [...document.querySelectorAll('article[data-testid="tweet"]')];
            const target = arts.find(a => getPrimarySid(a) === sid);
            const btn = target?.querySelector('[data-testid="removeBookmark"], [data-testid="bookmark"]');
            return Boolean(btn && btn.getAttribute("data-testid") === "removeBookmark" && btn.getAttribute("aria-pressed") !== "false");
          }, row.statusId);
          if (verified) {
            newlyBm = true;
            bookmarkedCount++;
          }
          await sleep(rand(700, 1400));
        }
      }

      const cleanText = cleanCaptionNoise(row.text || "");
      const firstLine = cleanCaptionNoise(cleanText.split(/\n+/)[0]).slice(0, 120) || `@${row.handle} 的高赞动态`;
      const clipCover = await captureClipCover(page, row.mediaRect);
      collected.push({
        platform: "x",
        post_id: row.statusId,
        url: row.url,
        title: firstLine,
        author: row.handle,
        description: cleanText || firstLine,
        likes: row.likes,
        published_at: row.datetime ? row.datetime.slice(0, 10) : "",
        cover_url: row.poster || "",
        ...(clipCover ? { cover_data_url: clipCover } : {}),
        bookmarked: Boolean(alreadyBm || newlyBm),
        already_bookmarked: alreadyBm,
        newly_bookmarked: newlyBm,
        capture_mode: cfg.mode === "search" ? "weekly_search" : "feed_scroll",
      });
      if (collected.length >= maxKeep) break;
    }

    if (collected.length >= maxKeep) break;
    if (targetItems > 0 && scannedCount >= targetItems) break;
    if (scannedCount === prevScannedCount) {
      dryScrollStreak++;
      if (targetItems > 0 && dryScrollStreak >= 4) break;
    } else {
      dryScrollStreak = 0;
    }
    if (step + 1 < maxScrolls) {
      const preScrollRisk = await checkXRisk();
      if (preScrollRisk.blocked) {
        console.log("EGORESULT:" + JSON.stringify({
          blocked: true,
          reason: preScrollRisk.reason,
          scanned: scannedCount,
          validCards,
          bookmarkAttempts,
          bookmarkedCount,
          items: collected,
        }));
        return;
      }
      await page.evaluate(dy => window.scrollBy({ top: dy, behavior: "smooth" }), rand(780, 1250));
      await sleep(rand(3800, 6500));
    }
  }

  const exitRisk = await checkXRisk();
  if (exitRisk.blocked) {
    console.log("EGORESULT:" + JSON.stringify({
      blocked: true,
      reason: exitRisk.reason,
      scanned: scannedCount,
      validCards,
      bookmarkAttempts,
      bookmarkedCount,
      items: collected,
    }));
    return;
  }

  console.log("EGORESULT:" + JSON.stringify({
    blocked: false,
    scanned: scannedCount,
    validCards,
    bookmarkAttempts,
    bookmarkedCount,
    items: collected,
  }));
} else if (cfg.platform === "tiktok") {
  const page = task.page("p1");
  try {
    await page.goto("https://www.tiktok.com/foryou", { timeout: 30000 });
  } catch (err) {
    console.log("EGORESULT:" + JSON.stringify({
      nav_failed: true,
      reason: `TikTok 页面导航失败: ${String(err && err.message || err).slice(0, 140)}`,
      items: [],
    }));
    return;
  }
  await sleep(rand(5800, 8200));

  const checkTtRisk = () => page.evaluate(() => {
    const href = String(location.href || "");
    if (href && !/^https?:\/\/(?:www\.|m\.)?tiktok\.com\//i.test(href) && !href.includes("offline.invalid")) {
      return { blocked: true, reason: "TikTok 未停留在预期域名: " + href.slice(0, 80) };
    }
    if (/\/login/i.test(href)) {
      return { blocked: true, reason: "TikTok 跳转至登录页" };
    }
    const body = (document.body?.innerText || "").slice(0, 1600);
    const hasCaptcha = Boolean(
      document.querySelector('#captcha-verify-image, .captcha_verify_container, [id*="captcha"], .secsdk-captcha-wrapper, [role="dialog"] [id*="captcha"]')
    ) || /verify to continue|drag the slider|select 2 objects|fit the puzzle|安全验证|拖动滑块/i.test(body);
    if (hasCaptcha) return { blocked: true, reason: "TikTok 触发滑块/图形安全验证" };
    const loginModal = Boolean(document.querySelector('[data-e2e="login-modal"], #loginContainer, [role="dialog"] input[type="password"]'));
    if (loginModal) return { blocked: true, reason: "TikTok 弹出登录拦截窗" };
    return { blocked: false };
  });

  const initialRisk = await checkTtRisk();
  if (initialRisk.blocked) {
    console.log("EGORESULT:" + JSON.stringify({ blocked: true, reason: initialRisk.reason, items: [] }));
    return;
  }

  const skipKeywordFilter = Boolean(cfg.skipKeywordFilter);
  const rawTargetItems = Number(cfg.targetItems ?? cfg.feedItems ?? cfg.feedSteps ?? 0);
  const targetItems = Math.max(1, Math.min(60, Number.isFinite(rawTargetItems) && rawTargetItems > 0 ? Math.floor(rawTargetItems) : 12));
  const maxAttempts = Math.min(120, Math.max(targetItems * 2, targetItems + 10));
  let bookmarkAttempts = 0;
  let bookmarkedCount = 0;
  let validCards = 0;
  let staleStreak = 0;
  const seenIds = new Set();
  const collected = [];

  for (let i = 0; i < maxAttempts; i++) {
    const prevSeenSize = seenIds.size;
    const risk = await checkTtRisk();
    if (risk.blocked) {
      console.log("EGORESULT:" + JSON.stringify({
        blocked: true,
        reason: risk.reason,
        scanned: seenIds.size,
        validCards,
        bookmarkAttempts,
        bookmarkedCount,
        items: collected,
      }));
      return;
    }

    const cur = await page.evaluate(() => {
      const extractCardVideoInfo = c => {
        if (!c) return { id: "", conflict: false };
        const linkIds = new Set();
        for (const a of c.querySelectorAll('a[href*="/video/"]')) {
          const m = (a.getAttribute("href") || "").match(/\/video\/(\d{16,22})/);
          if (m) linkIds.add(m[1]);
        }
        const playerIds = new Set();
        for (const el of c.querySelectorAll("[id]")) {
          const rawId = String(el.id || "");
          const m = rawId.match(/^(?:xgwrapper|player|tiktok-web-player|video)[-_].*?(\d{16,22})$/i);
          if (m) playerIds.add(m[1]);
        }
        if (linkIds.size > 1 || playerIds.size > 1) return { id: "", conflict: true };
        const linkId = [...linkIds][0] || "";
        const playerId = [...playerIds][0] || "";
        if (linkId && playerId && linkId !== playerId) return { id: "", conflict: true };
        return { id: linkId || playerId || "", conflict: false };
      };

      const containers = [...document.querySelectorAll('[data-e2e="recommend-list-item-container"]')];
      const vh = window.innerHeight || 900;
      let best = null, bestDist = 1e9;
      for (const c of containers) {
        const r = c.getBoundingClientRect();
        const height = r.height || 400;
        const center = r.top + height / 2;
        const d = Math.abs(center - vh / 2);
        if (height > 120 && d < bestDist) {
          bestDist = d;
          best = c;
        }
      }

      const bestInfo = extractCardVideoInfo(best);
      if (bestInfo.conflict) return { videoId: "" };
      let videoId = bestInfo.id;
      if (!videoId && containers.length === 0) {
        const m = String(location.href || "").match(/\/video\/(\d{16,22})/);
        if (m) videoId = m[1];
      }

      const globalHost = document.querySelector('[data-e2e="anchoring-chrome-host"]');
      const globalOwner = globalHost ? globalHost.closest('[data-e2e="recommend-list-item-container"]') : null;
      const globalInfo = extractCardVideoInfo(globalHost);
      const canUseGlobal = Boolean(
        globalHost &&
        !globalInfo.conflict &&
        ((best && globalOwner === best) || (!globalOwner && Boolean(videoId) && globalInfo.id === videoId))
      );
      const bestHasOwnFields = Boolean(
        best && (best.querySelector('[data-e2e="video-desc"]') || best.querySelector('[data-e2e="like-count"]') || best.querySelector('a[href^="/@"]'))
      );
      const fieldRoot = bestHasOwnFields ? best : (canUseGlobal ? globalHost : best);

      if (!best && !fieldRoot) return { videoId: "" };

      const poster = best
        ? (best.querySelector("video")?.getAttribute("poster") || best.querySelector("img")?.getAttribute("src") || "")
        : "";

      const authorHref = fieldRoot?.querySelector('[data-e2e="cinema-creator-identity"] a[href^="/@"], a[href^="/@"]')?.getAttribute("href") || "";
      const handle = authorHref.replace(/^\/@/, "").split(/[/?#]/)[0];
      const desc = (fieldRoot?.querySelector('[data-e2e="video-desc"]')?.innerText || "").trim();
      const likeRaw = (fieldRoot?.querySelector('[data-e2e="like-count"]')?.innerText || "").trim();

      const favIcon = fieldRoot?.querySelector('[data-e2e="favorite-icon"]');
      const favBtn = favIcon?.closest("button") || null;
      const ariaPressed = favBtn ? favBtn.getAttribute("aria-pressed") : null;
      const alreadyFav = ariaPressed === "true";

      const mediaEl = best ? (best.querySelector("video") || best.querySelector("img")) : null;
      const mr = mediaEl && mediaEl.getBoundingClientRect ? mediaEl.getBoundingClientRect() : null;
      const vw = window.innerWidth || 1280;
      const mediaRect = mr ? {
        x: Math.max(0, mr.left),
        y: Math.max(0, mr.top),
        width: Math.max(0, Math.min(vw, mr.right) - Math.max(0, mr.left)),
        height: Math.max(0, Math.min(vh, mr.bottom) - Math.max(0, mr.top)),
      } : null;

      return {
        videoId,
        handle,
        desc,
        likeRaw,
        poster,
        mediaRect,
        canSafelyClickFav: Boolean(favBtn && ariaPressed === "false"),
        alreadyFav,
      };
    });

    if (cur.videoId && !seenIds.has(cur.videoId)) {
      seenIds.add(cur.videoId);
      validCards++;
      if (!isOwnHandle(cur.handle)) {
        const likes = parseMetricCount(cur.likeRaw);
        const likesPass = likes !== null && likes >= minLikes;
        const signalMatched = hasTopicSignal(cur.desc);

        if (likesPass && (skipKeywordFilter || signalMatched)) {
          let alreadyBm = Boolean(cur.alreadyFav);
          let newlyBm = false;

          if (cfg.autoBookmark && signalMatched && !alreadyBm && cur.canSafelyClickFav && bookmarkAttempts < maxBookmarks) {
            await sleep(rand(1500, 2700));
            const preClickRisk = await checkTtRisk();
            if (preClickRisk.blocked) {
              console.log("EGORESULT:" + JSON.stringify({
                blocked: true,
                reason: preClickRisk.reason,
                scanned: seenIds.size,
                validCards,
                bookmarkAttempts,
                bookmarkedCount,
                items: collected,
              }));
              return;
            }

            const clickRes = await page.evaluate(expectedVid => {
              const extractCardVideoInfo = c => {
                if (!c) return { id: "", conflict: false };
                const linkIds = new Set();
                for (const a of c.querySelectorAll('a[href*="/video/"]')) {
                  const m = (a.getAttribute("href") || "").match(/\/video\/(\d{16,22})/);
                  if (m) linkIds.add(m[1]);
                }
                const playerIds = new Set();
                for (const el of c.querySelectorAll("[id]")) {
                  const rawId = String(el.id || "");
                  const m = rawId.match(/^(?:xgwrapper|player|tiktok-web-player|video)[-_].*?(\d{16,22})$/i);
                  if (m) playerIds.add(m[1]);
                }
                if (linkIds.size > 1 || playerIds.size > 1) return { id: "", conflict: true };
                const linkId = [...linkIds][0] || "";
                const playerId = [...playerIds][0] || "";
                if (linkId && playerId && linkId !== playerId) return { id: "", conflict: true };
                return { id: linkId || playerId || "", conflict: false };
              };
              const containers = [...document.querySelectorAll('[data-e2e="recommend-list-item-container"]')];
              const vh = window.innerHeight || 900;
              let best = null, bestDist = 1e9;
              for (const c of containers) {
                const r = c.getBoundingClientRect();
                const h = r.height || 400;
                const d = Math.abs((r.top + h / 2) - vh / 2);
                if (h > 120 && d < bestDist) { bestDist = d; best = c; }
              }
              const bestInfo = extractCardVideoInfo(best);
              if (bestInfo.conflict) return { ok: false, reason: "id_conflict" };
              let currentVid = bestInfo.id;
              if (!currentVid && containers.length === 0) {
                const m = String(location.href || "").match(/\/video\/(\d{16,22})/);
                if (m) currentVid = m[1];
              }
              if (currentVid !== expectedVid) return { ok: false, reason: "card_drifted" };

              const globalHost = document.querySelector('[data-e2e="anchoring-chrome-host"]');
              const globalOwner = globalHost ? globalHost.closest('[data-e2e="recommend-list-item-container"]') : null;
              const globalInfo = extractCardVideoInfo(globalHost);
              const canUseGlobal = Boolean(
                globalHost &&
                !globalInfo.conflict &&
                ((best && globalOwner === best) || (!globalOwner && Boolean(expectedVid) && globalInfo.id === expectedVid))
              );
              const fieldRoot = (best && best.querySelector('[data-e2e="favorite-icon"]'))
                ? best
                : (canUseGlobal ? globalHost : best);
              const favIcon = fieldRoot?.querySelector('[data-e2e="favorite-icon"]');
              const btn = favIcon?.closest("button");
              if (!btn) return { ok: false, reason: "no_button" };
              const pressed = btn.getAttribute("aria-pressed");
              if (pressed === "true") return { ok: true, already: true };
              if (pressed !== "false") return { ok: false, reason: "ambiguous_pressed_state" };
              btn.click();
              return { ok: true, clicked: true };
            }, cur.videoId);

            if (clickRes?.already) {
              alreadyBm = true;
            } else if (clickRes?.clicked) {
              bookmarkAttempts++;
              await sleep(rand(900, 1700));
              const postClickRisk = await checkTtRisk();
              if (postClickRisk.blocked) {
                console.log("EGORESULT:" + JSON.stringify({
                  blocked: true,
                  reason: postClickRisk.reason,
                  scanned: seenIds.size,
                  validCards,
                  bookmarkAttempts,
                  bookmarkedCount,
                  items: collected,
                }));
                return;
              }
              const verified = await page.evaluate(expectedVid => {
                const extractCardVideoInfo = c => {
                  if (!c) return { id: "", conflict: false };
                  const linkIds = new Set();
                  for (const a of c.querySelectorAll('a[href*="/video/"]')) {
                    const m = (a.getAttribute("href") || "").match(/\/video\/(\d{16,22})/);
                    if (m) linkIds.add(m[1]);
                  }
                  const playerIds = new Set();
                  for (const el of c.querySelectorAll("[id]")) {
                    const rawId = String(el.id || "");
                    const m = rawId.match(/^(?:xgwrapper|player|tiktok-web-player|video)[-_].*?(\d{16,22})$/i);
                    if (m) playerIds.add(m[1]);
                  }
                  if (linkIds.size > 1 || playerIds.size > 1) return { id: "", conflict: true };
                  const linkId = [...linkIds][0] || "";
                  const playerId = [...playerIds][0] || "";
                  if (linkId && playerId && linkId !== playerId) return { id: "", conflict: true };
                  return { id: linkId || playerId || "", conflict: false };
                };
                const containers = [...document.querySelectorAll('[data-e2e="recommend-list-item-container"]')];
                const targetCard = containers.find(c => {
                  const info = extractCardVideoInfo(c);
                  return !info.conflict && info.id === expectedVid;
                }) || null;
                if (!targetCard && containers.length > 0) return false;
                const globalHost = document.querySelector('[data-e2e="anchoring-chrome-host"]');
                const globalOwner = globalHost ? globalHost.closest('[data-e2e="recommend-list-item-container"]') : null;
                const globalInfo = extractCardVideoInfo(globalHost);
                const canUseGlobal = Boolean(
                  globalHost &&
                  !globalInfo.conflict &&
                  ((targetCard && globalOwner === targetCard) || (!globalOwner && Boolean(expectedVid) && globalInfo.id === expectedVid))
                );
                const fieldRoot = (targetCard && targetCard.querySelector('[data-e2e="favorite-icon"]'))
                  ? targetCard
                  : (canUseGlobal ? globalHost : targetCard);
                const btn = fieldRoot?.querySelector('[data-e2e="favorite-icon"]')?.closest("button");
                return btn?.getAttribute("aria-pressed") === "true";
              }, cur.videoId);
              if (verified) {
                newlyBm = true;
                bookmarkedCount++;
              }
              await sleep(rand(700, 1400));
            }
          }

          const url = cur.handle
            ? `https://www.tiktok.com/@${cur.handle}/video/${cur.videoId}`
            : `https://www.tiktok.com/video/${cur.videoId}`;
          const cleanDesc = cleanCaptionNoise(cur.desc || "");
          const title = cleanCaptionNoise(cleanDesc.split(/\n+/)[0]).slice(0, 120) || `TikTok @${cur.handle || "creator"} 高赞视频`;
          const clipCover = await captureClipCover(page, cur.mediaRect);
          collected.push({
            platform: "tiktok",
            post_id: cur.videoId,
            url,
            title,
            author: cur.handle || "",
            description: cleanDesc || title,
            likes,
            likes_label: likes !== null ? cur.likeRaw : "",
            published_at: "",
            cover_url: cur.poster || "",
            ...(clipCover ? { cover_data_url: clipCover } : {}),
            bookmarked: Boolean(alreadyBm || newlyBm),
            already_bookmarked: alreadyBm,
            newly_bookmarked: newlyBm,
            capture_mode: "feed_scroll",
          });
          if (collected.length >= maxKeep) break;
        }
      }
    }

    if (collected.length >= maxKeep || seenIds.size >= targetItems) break;
    if (seenIds.size === prevSeenSize) {
      staleStreak++;
      if (staleStreak >= 4) break;
    } else {
      staleStreak = 0;
    }
    if (i + 1 < maxAttempts) {
      await sleep(rand(4500, 8800));
      const preScrollRisk = await checkTtRisk();
      if (preScrollRisk.blocked) {
        console.log("EGORESULT:" + JSON.stringify({
          blocked: true,
          reason: preScrollRisk.reason,
          scanned: seenIds.size,
          validCards,
          bookmarkAttempts,
          bookmarkedCount,
          items: collected,
        }));
        return;
      }
      const moved = await page.evaluate(() => {
        const nextBtn = document.querySelector('[data-e2e="feed-navigation-next"]');
        if (nextBtn && !nextBtn.disabled) {
          nextBtn.click();
          return true;
        }
        return false;
      });
      if (!moved) {
        await page.keyboard.press("ArrowDown");
      }
      await sleep(rand(1800, 3000));
    }
  }

  const exitRisk = await checkTtRisk();
  if (exitRisk.blocked) {
    console.log("EGORESULT:" + JSON.stringify({
      blocked: true,
      reason: exitRisk.reason,
      scanned: seenIds.size,
      validCards,
      bookmarkAttempts,
      bookmarkedCount,
      items: collected,
    }));
    return;
  }

  console.log("EGORESULT:" + JSON.stringify({
    blocked: false,
    scanned: seenIds.size,
    validCards,
    bookmarkAttempts,
    bookmarkedCount,
    items: collected,
  }));
} else if (cfg.platform === "instagram") {
  const page = task.page("p1");
  try {
    await page.goto("https://www.instagram.com/reels/", { timeout: 30000 });
  } catch (err) {
    console.log("EGORESULT:" + JSON.stringify({
      nav_failed: true,
      reason: `Instagram 页面导航失败: ${String(err && err.message || err).slice(0, 140)}`,
      items: [],
    }));
    return;
  }
  await sleep(rand(6200, 8800));

  const checkIgRisk = () => page.evaluate(() => {
    const href = String(location.href || "");
    if (href && !/^https?:\/\/(?:www\.|m\.)?instagram\.com\//i.test(href) && !href.includes("offline.invalid")) {
      return { blocked: true, reason: "Instagram 未停留在预期域名: " + href.slice(0, 80) };
    }
    const body = (document.body?.innerText || "").slice(0, 1600);
    if (/\/accounts\/login|\/challenge\/|\/suspended/i.test(href)) {
      return { blocked: true, reason: "Instagram 跳转至登录或安全验证页" };
    }
    if (!!document.querySelector('input[name="username"]') && /log in|登录/i.test(body)) {
      return { blocked: true, reason: "Instagram 登录会话失效" };
    }
    const dialogText = [...document.querySelectorAll('[role="dialog"]')].map(d => d.innerText || "").join(" ").slice(0, 800);
    if (/confirm it's you|enter the code|help us confirm|suspicious|log in to instagram|检测到异常活动|登录 instagram/i.test(body + " " + dialogText)) {
      return { blocked: true, reason: "Instagram 触发风控身份核验或登录弹窗" };
    }
    return { blocked: false };
  });

  const initialRisk = await checkIgRisk();
  if (initialRisk.blocked) {
    console.log("EGORESULT:" + JSON.stringify({ blocked: true, reason: initialRisk.reason, items: [] }));
    return;
  }

  const skipKeywordFilter = Boolean(cfg.skipKeywordFilter);
  const rawTargetItems = Number(cfg.targetItems ?? cfg.feedItems ?? cfg.feedSteps ?? 0);
  const targetItems = Math.max(1, Math.min(60, Number.isFinite(rawTargetItems) && rawTargetItems > 0 ? Math.floor(rawTargetItems) : 12));
  const maxAttempts = Math.min(120, Math.max(targetItems * 2, targetItems + 10));
  let bookmarkAttempts = 0;
  let bookmarkedCount = 0;
  let validCards = 0;
  let staleStreak = 0;
  const seenCodes = new Set();
  const collected = [];

  for (let i = 0; i < maxAttempts; i++) {
    const prevSeenSize = seenCodes.size;
    const risk = await checkIgRisk();
    if (risk.blocked) {
      console.log("EGORESULT:" + JSON.stringify({
        blocked: true,
        reason: risk.reason,
        scanned: seenCodes.size,
        validCards,
        bookmarkAttempts,
        bookmarkedCount,
        items: collected,
      }));
      return;
    }

    const cur = await page.evaluate(() => {
      const isSaveSvg = s => /^(收藏|已收藏|Save|Remove)$/i.test(s.getAttribute("aria-label") || "");
      const isLikeSvg = s => /^(赞|取消赞|Like|Unlike)$/i.test(s.getAttribute("aria-label") || "");
      const isPostLinkEl = el =>
        Boolean(el && el.tagName === "A" && /\/(?:reels?|p)\/[\w-]{5,24}/.test(el.getAttribute("href") || ""));
      const isAvatarOrIconImg = img => {
        if (!img || img.tagName !== "IMG") return false;
        const attrW = Number(img.getAttribute("width") || 0);
        const attrH = Number(img.getAttribute("height") || 0);
        if ((attrW > 0 && attrW <= 80) || (attrH > 0 && attrH <= 80)) return true;
        const r = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
        if (r && ((r.width > 0 && r.width <= 80) || (r.height > 0 && r.height <= 80))) return true;
        const hint = `${img.getAttribute("alt") || ""} ${img.getAttribute("class") || ""} ${img.getAttribute("src") || ""}`;
        if (/(?:^|[^a-z])(avatar|profile[_-]?pic|user[_-]?pic|icon)(?:$|[^a-z])|头像/i.test(hint)) return true;
        return false;
      };
      const isPrimaryMediaNode = m => Boolean(m && (m.tagName === "VIDEO" || (m.tagName === "IMG" && !isAvatarOrIconImg(m))));
      const getPrimaryMedia = root => {
        if (!root) return [];
        const list = [...(root.querySelectorAll ? root.querySelectorAll("video, img") : [])].filter(isPrimaryMediaNode);
        if (isPrimaryMediaNode(root) && !list.includes(root)) list.unshift(root);
        return list;
      };
      const queryPostLinks = root => {
        if (!root) return [];
        const list = [...(root.querySelectorAll ? root.querySelectorAll('a[href*="/reel/"], a[href*="/reels/"], a[href*="/p/"]') : [])].filter(isPostLinkEl);
        if (isPostLinkEl(root) && !list.includes(root)) list.unshift(root);
        return list;
      };
      const queryLikeSvgs = root => {
        if (!root) return [];
        const list = [...(root.querySelectorAll ? root.querySelectorAll("svg[aria-label]") : [])].filter(isLikeSvg);
        if (root.tagName?.toUpperCase() === "SVG" && isLikeSvg(root) && !list.includes(root)) list.unshift(root);
        return list;
      };
      const isInside = (ancestor, node) => {
        let p = node;
        while (p) {
          if (p === ancestor) return true;
          p = p.parentElement;
        }
        return false;
      };
      const childBranchOf = (ancestor, node) => {
        let p = node;
        while (p && p.parentElement && p.parentElement !== ancestor) {
          p = p.parentElement;
        }
        return (p && p.parentElement === ancestor) ? p : null;
      };
      const isPendingMarkerNode = el => {
        if (!el || !el.getAttribute) return false;
        if (el.getAttribute("aria-busy") === "true") return true;
        const sig = `${el.getAttribute("id") || ""} ${el.getAttribute("class") || ""}`;
        return /(?:^|[^a-z])(video|player|loading|placeholder)(?:$|[^a-z0-9])|video[-_]|player[-_]/i.test(sig);
      };
      const hasPendingMediaPlaceholder = root => {
        if (!root || getPrimaryMedia(root).length > 0) return false;
        const nodes = [root, ...(root.querySelectorAll ? root.querySelectorAll("[id], [class], [aria-busy]") : [])];
        return nodes.some(isPendingMarkerNode);
      };
      const findControlId = saveEl => {
        let p = saveEl;
        while (p && p !== document.body && p !== document.documentElement) {
          const ac = p.getAttribute && p.getAttribute("aria-controls");
          if (ac && ac.trim()) return ac.trim().split(/\s+/)[0];
          p = p.parentElement;
        }
        return "";
      };
      const hasMultiPostsInside = (el, saveEl) => {
        if (!el) return true;
        if ([...el.querySelectorAll("svg[aria-label]")].filter(isSaveSvg).length > 1) return true;
        if (getPrimaryMedia(el).length > 1) return true;
        if (queryLikeSvgs(el).length > 1) return true;
        const innerArticles = [...el.querySelectorAll("article")];
        if (innerArticles.length > 1) return true;
        if (saveEl && innerArticles.some(art => !isInside(art, saveEl))) return true;
        if (!el.closest("article") && [...el.querySelectorAll("section")].filter(c => getPrimaryMedia(c).length > 0 && !c.querySelector("section")).length > 1) return true;
        return false;
      };
      const resolveBoundedCard = saveEl => {
        if (!saveEl) return null;
        const ctrlId = findControlId(saveEl);
        let ctrlTarget = null;
        if (ctrlId) {
          ctrlTarget = [...document.querySelectorAll("[id]")].find(e => (e.id || e.getAttribute("id")) === ctrlId) || null;
          if (!ctrlTarget) return null;
          if (getPrimaryMedia(ctrlTarget).length !== 1) return null;
        }
        let curEl = saveEl.parentElement;
        let bestCard = null;
        let bestMediaCount = 0;
        for (let k = 0; k < 10 && curEl && curEl !== document.body && curEl !== document.documentElement; k++) {
          if (hasMultiPostsInside(curEl, saveEl)) break;
          if (ctrlTarget && !isInside(curEl, ctrlTarget)) {
            if (curEl.tagName === "ARTICLE") return null;
            curEl = curEl.parentElement;
            continue;
          }
          const primaryMedia = getPrimaryMedia(curEl);
          const mediaCount = primaryMedia.length;
          if (bestCard && mediaCount > bestMediaCount) break;
          if (mediaCount > 0) {
            const saveBranch = childBranchOf(curEl, saveEl) || saveEl;
            const mediaEl = primaryMedia[0];
            const mediaBranch = mediaEl === curEl ? curEl : childBranchOf(curEl, mediaEl);
            if (ctrlTarget) {
              const ctrlBranch = ctrlTarget === curEl ? curEl : childBranchOf(curEl, ctrlTarget);
              if (mediaBranch !== ctrlBranch) break;
            }
            const explicitlyLinkedToMediaBranch = Boolean(ctrlTarget && mediaBranch && isInside(mediaBranch, ctrlTarget));
            if (mediaBranch && saveBranch && mediaBranch !== saveBranch) {
              if (hasPendingMediaPlaceholder(saveBranch)) break;
              if (!explicitlyLinkedToMediaBranch && mediaBranch.tagName !== "VIDEO" && mediaBranch.tagName !== "IMG") {
                if (queryPostLinks(mediaBranch).length > 0 || queryLikeSvgs(mediaBranch).length > 0) break;
              }
            }
            const allLinks = queryPostLinks(curEl);
            const hasForeignBranchLink = allLinks.some(lnk => {
              const lb = childBranchOf(curEl, lnk);
              if (!lb || lb === mediaBranch || lb === saveBranch) return false;
              return lnk.parentElement !== curEl || getPrimaryMedia(lnk).length > 0 || hasPendingMediaPlaceholder(lnk);
            });
            if (hasForeignBranchLink) break;
            const hasForeignPendingBranch = [...curEl.querySelectorAll("[id], [class], [aria-busy]")].some(nd => {
              if (!isPendingMarkerNode(nd)) return false;
              const nb = childBranchOf(curEl, nd);
              return Boolean(nb && nb !== mediaBranch && nb !== saveBranch && getPrimaryMedia(nb).length === 0);
            });
            if (hasForeignPendingBranch) break;
            const hasForeignAvatarCard = [...curEl.querySelectorAll("img")].some(img => {
              if (!isAvatarOrIconImg(img)) return false;
              const ab = childBranchOf(curEl, img);
              if (!ab || ab === mediaBranch || ab === saveBranch || img.parentElement === curEl) return false;
              return queryPostLinks(ab).length > 0 || queryLikeSvgs(ab).length > 0;
            });
            if (hasForeignAvatarCard) break;

            bestCard = curEl;
            bestMediaCount = mediaCount;
            const hasOwnPostLink = allLinks.length > 0;
            if (hasOwnPostLink || curEl.tagName === "ARTICLE") {
              break;
            }
            if (!curEl.closest("article") && (curEl.tagName === "SECTION" || (curEl.innerText || "").length > 25)) {
              break;
            }
          } else {
            if (hasPendingMediaPlaceholder(curEl) || curEl.tagName === "ARTICLE") {
              break;
            }
          }
          curEl = curEl.parentElement;
        }
        return bestCard;
      };

      const urlMatch = String(location.href || "").match(/\/reels?\/([\w-]{5,24})/);
      const urlCode = urlMatch ? urlMatch[1] : "";
      const vh = window.innerHeight || 900;
      const saveSvgs = [...document.querySelectorAll("svg[aria-label]")].filter(isSaveSvg);
      let bestSave = null, bestDist = 1e9;
      for (const s of saveSvgs) {
        const r = s.getBoundingClientRect();
        const h = r.height || 24;
        const w = r.width || 24;
        const d = Math.abs((r.top + h / 2) - vh / 2);
        if (w > 0 && d < bestDist) {
          bestDist = d;
          bestSave = s;
        }
      }
      const card = resolveBoundedCard(bestSave);
      const cardPrimaryMedia = card ? getPrimaryMedia(card) : [];
      if (!bestSave || !card || cardPrimaryMedia.length === 0) {
        return { code: "", noCard: true };
      }

      let cardCode = "";
      const cardCodes = new Set();
      for (const a of queryPostLinks(card)) {
        const m = (a.getAttribute("href") || "").match(/\/(?:reels?|p)\/([\w-]{5,24})/);
        if (m) cardCodes.add(m[1]);
      }
      if (cardCodes.size > 1) return { code: "", misaligned: true };
      cardCode = [...cardCodes][0] || "";
      if (cardCode && urlCode && cardCode !== urlCode) {
        return { code: "", misaligned: true };
      }
      // 多作品/多媒体页面（含相邻占位图+视频分块或独立操作栏）严禁使用全页 URL 短码兜底
      const allArticles = [...document.querySelectorAll("article")];
      const docPrimaryMedia = getPrimaryMedia(document);
      const anyOutsidePending = [...document.querySelectorAll("[id], [class], [aria-busy]")].some(
        nd => !isInside(card, nd) && isPendingMarkerNode(nd)
      );
      const isTrueSinglePostPage =
        !findControlId(bestSave) &&
        !anyOutsidePending &&
        queryPostLinks(document).length === 0 &&
        cardPrimaryMedia.length === 1 &&
        docPrimaryMedia.length === 1 &&
        saveSvgs.length === 1 &&
        document.querySelectorAll("video").length <= 1 &&
        queryLikeSvgs(document).length <= 1 &&
        (allArticles.length === 1
          ? (isInside(allArticles[0], bestSave) && !hasMultiPostsInside(allArticles[0], bestSave))
          : allArticles.length === 0);
      const code = cardCode || (isTrueSinglePostPage ? urlCode : "");
      if (!code) return { code: "", noCard: true };

      const saveAria = bestSave.getAttribute("aria-label") || "";
      const alreadySaved = /^(已收藏|Remove)$/i.test(saveAria);
      const canSafelySave = Boolean(cardCode) && /^(收藏|Save)$/i.test(saveAria);

      const likeSvg = [...card.querySelectorAll("svg[aria-label]")].find(s =>
        /^(赞|取消赞|Like|Unlike)$/i.test(s.getAttribute("aria-label") || "")
      );
      let likeRaw = "";
      let probe = likeSvg?.parentElement;
      for (let k = 0; k < 3 && probe; k++) {
        const hasCommentInside = [...(probe.querySelectorAll("svg[aria-label]") || [])].some(s =>
          /^(评论|Comment)$/i.test(s.getAttribute("aria-label") || "")
        );
        if (hasCommentInside) break;
        const t = (probe.innerText || "").trim();
        if (/hidden|隐藏/i.test(t)) {
          likeRaw = "";
          break;
        }
        if (t && /^[\d,.]+\s*[KkMmWw万亿]?$/.test(t)) {
          likeRaw = t;
          break;
        }
        probe = probe.parentElement;
      }

      const lines = (card.innerText || "")
        .split(/\n+/)
        .map(s => s.trim())
        .filter(Boolean);
      const followIdx = lines.findIndex(l => /^(关注|已关注|Follow|Following)$/i.test(l));
      const author = followIdx > 0 ? lines[followIdx - 1].replace(/^@/, "") : (lines[0] || "").replace(/^@/, "");
      const captionLines = lines.filter(l =>
        l !== author &&
        !/^(关注|已关注|Follow|Following|AI 内容|赞助|Sponsored|原声|Original audio|Likes? hidden)$/i.test(l) &&
        !/^[\d,.]+\s*[KkMmWw万亿]?$/.test(l)
      );
      const caption = captionLines.join(" ").slice(0, 400);
      const poster =
        card.querySelector("video")?.getAttribute("poster") ||
        [...(card.querySelectorAll("img") || [])].find(img => !isAvatarOrIconImg(img) && (img.width || 200) > 120)?.getAttribute("src") ||
        "";
      const primaryEl = cardPrimaryMedia[0] || null;
      const mr = primaryEl && primaryEl.getBoundingClientRect ? primaryEl.getBoundingClientRect() : null;
      const vw = window.innerWidth || 1280;
      const mediaRect = mr ? {
        x: Math.max(0, mr.left),
        y: Math.max(0, mr.top),
        width: Math.max(0, Math.min(vw, mr.right) - Math.max(0, mr.left)),
        height: Math.max(0, Math.min(vh, mr.bottom) - Math.max(0, mr.top)),
      } : null;

      return { code, author, caption, likeRaw, poster, mediaRect, alreadySaved, canSafelySave };
    });

    if (cur.code && !seenCodes.has(cur.code)) {
      seenCodes.add(cur.code);
      validCards++;
      if (!isOwnHandle(cur.author)) {
        const likes = parseMetricCount(cur.likeRaw);
        const likesPass = likes !== null && likes >= minLikes;
        const signalMatched = hasTopicSignal(cur.caption);

        if (likesPass && (skipKeywordFilter || signalMatched)) {
          let alreadyBm = Boolean(cur.alreadySaved);
          let newlyBm = false;

          if (cfg.autoBookmark && signalMatched && !alreadyBm && cur.canSafelySave && bookmarkAttempts < maxBookmarks) {
            await sleep(rand(1500, 2800));
            const preClickRisk = await checkIgRisk();
            if (preClickRisk.blocked) {
              console.log("EGORESULT:" + JSON.stringify({
                blocked: true,
                reason: preClickRisk.reason,
                scanned: seenCodes.size,
                validCards,
                bookmarkAttempts,
                bookmarkedCount,
                items: collected,
              }));
              return;
            }

            const clickRes = await page.evaluate(expectedCode => {
              const isSaveSvg = s => /^(收藏|已收藏|Save|Remove)$/i.test(s.getAttribute("aria-label") || "");
              const isLikeSvg = s => /^(赞|取消赞|Like|Unlike)$/i.test(s.getAttribute("aria-label") || "");
              const isPostLinkEl = el =>
                Boolean(el && el.tagName === "A" && /\/(?:reels?|p)\/[\w-]{5,24}/.test(el.getAttribute("href") || ""));
              const isAvatarOrIconImg = img => {
                if (!img || img.tagName !== "IMG") return false;
                const attrW = Number(img.getAttribute("width") || 0);
                const attrH = Number(img.getAttribute("height") || 0);
                if ((attrW > 0 && attrW <= 80) || (attrH > 0 && attrH <= 80)) return true;
                const r = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
                if (r && ((r.width > 0 && r.width <= 80) || (r.height > 0 && r.height <= 80))) return true;
                const hint = `${img.getAttribute("alt") || ""} ${img.getAttribute("class") || ""} ${img.getAttribute("src") || ""}`;
                if (/(?:^|[^a-z])(avatar|profile[_-]?pic|user[_-]?pic|icon)(?:$|[^a-z])|头像/i.test(hint)) return true;
                return false;
              };
              const isPrimaryMediaNode = m => Boolean(m && (m.tagName === "VIDEO" || (m.tagName === "IMG" && !isAvatarOrIconImg(m))));
              const getPrimaryMedia = root => {
                if (!root) return [];
                const list = [...(root.querySelectorAll ? root.querySelectorAll("video, img") : [])].filter(isPrimaryMediaNode);
                if (isPrimaryMediaNode(root) && !list.includes(root)) list.unshift(root);
                return list;
              };
              const queryPostLinks = root => {
                if (!root) return [];
                const list = [...(root.querySelectorAll ? root.querySelectorAll('a[href*="/reel/"], a[href*="/reels/"], a[href*="/p/"]') : [])].filter(isPostLinkEl);
                if (isPostLinkEl(root) && !list.includes(root)) list.unshift(root);
                return list;
              };
              const queryLikeSvgs = root => {
                if (!root) return [];
                const list = [...(root.querySelectorAll ? root.querySelectorAll("svg[aria-label]") : [])].filter(isLikeSvg);
                if (root.tagName?.toUpperCase() === "SVG" && isLikeSvg(root) && !list.includes(root)) list.unshift(root);
                return list;
              };
              const isInside = (ancestor, node) => {
                let p = node;
                while (p) {
                  if (p === ancestor) return true;
                  p = p.parentElement;
                }
                return false;
              };
              const childBranchOf = (ancestor, node) => {
                let p = node;
                while (p && p.parentElement && p.parentElement !== ancestor) {
                  p = p.parentElement;
                }
                return (p && p.parentElement === ancestor) ? p : null;
              };
              const isPendingMarkerNode = el => {
                if (!el || !el.getAttribute) return false;
                if (el.getAttribute("aria-busy") === "true") return true;
                const sig = `${el.getAttribute("id") || ""} ${el.getAttribute("class") || ""}`;
                return /(?:^|[^a-z])(video|player|loading|placeholder)(?:$|[^a-z0-9])|video[-_]|player[-_]/i.test(sig);
              };
              const hasPendingMediaPlaceholder = root => {
                if (!root || getPrimaryMedia(root).length > 0) return false;
                const nodes = [root, ...(root.querySelectorAll ? root.querySelectorAll("[id], [class], [aria-busy]") : [])];
                return nodes.some(isPendingMarkerNode);
              };
              const findControlId = saveEl => {
                let p = saveEl;
                while (p && p !== document.body && p !== document.documentElement) {
                  const ac = p.getAttribute && p.getAttribute("aria-controls");
                  if (ac && ac.trim()) return ac.trim().split(/\s+/)[0];
                  p = p.parentElement;
                }
                return "";
              };
              const hasMultiPostsInside = (el, saveEl) => {
                if (!el) return true;
                if ([...el.querySelectorAll("svg[aria-label]")].filter(isSaveSvg).length > 1) return true;
                if (getPrimaryMedia(el).length > 1) return true;
                if (queryLikeSvgs(el).length > 1) return true;
                const innerArticles = [...el.querySelectorAll("article")];
                if (innerArticles.length > 1) return true;
                if (saveEl && innerArticles.some(art => !isInside(art, saveEl))) return true;
                if (!el.closest("article") && [...el.querySelectorAll("section")].filter(c => getPrimaryMedia(c).length > 0 && !c.querySelector("section")).length > 1) return true;
                return false;
              };
              const resolveBoundedCard = saveEl => {
                if (!saveEl) return null;
                const ctrlId = findControlId(saveEl);
                let ctrlTarget = null;
                if (ctrlId) {
                  ctrlTarget = [...document.querySelectorAll("[id]")].find(e => (e.id || e.getAttribute("id")) === ctrlId) || null;
                  if (!ctrlTarget) return null;
                  if (getPrimaryMedia(ctrlTarget).length !== 1) return null;
                }
                let curEl = saveEl.parentElement;
                let bestCard = null;
                let bestMediaCount = 0;
                for (let k = 0; k < 10 && curEl && curEl !== document.body && curEl !== document.documentElement; k++) {
                  if (hasMultiPostsInside(curEl, saveEl)) break;
                  if (ctrlTarget && !isInside(curEl, ctrlTarget)) {
                    if (curEl.tagName === "ARTICLE") return null;
                    curEl = curEl.parentElement;
                    continue;
                  }
                  const primaryMedia = getPrimaryMedia(curEl);
                  const mediaCount = primaryMedia.length;
                  if (bestCard && mediaCount > bestMediaCount) break;
                  if (mediaCount > 0) {
                    const saveBranch = childBranchOf(curEl, saveEl) || saveEl;
                    const mediaEl = primaryMedia[0];
                    const mediaBranch = mediaEl === curEl ? curEl : childBranchOf(curEl, mediaEl);
                    if (ctrlTarget) {
                      const ctrlBranch = ctrlTarget === curEl ? curEl : childBranchOf(curEl, ctrlTarget);
                      if (mediaBranch !== ctrlBranch) break;
                    }
                    const explicitlyLinkedToMediaBranch = Boolean(ctrlTarget && mediaBranch && isInside(mediaBranch, ctrlTarget));
                    if (mediaBranch && saveBranch && mediaBranch !== saveBranch) {
                      if (hasPendingMediaPlaceholder(saveBranch)) break;
                      if (!explicitlyLinkedToMediaBranch && mediaBranch.tagName !== "VIDEO" && mediaBranch.tagName !== "IMG") {
                        if (queryPostLinks(mediaBranch).length > 0 || queryLikeSvgs(mediaBranch).length > 0) break;
                      }
                    }
                    const allLinks = queryPostLinks(curEl);
                    const hasForeignBranchLink = allLinks.some(lnk => {
                      const lb = childBranchOf(curEl, lnk);
                      if (!lb || lb === mediaBranch || lb === saveBranch) return false;
                      return lnk.parentElement !== curEl || getPrimaryMedia(lnk).length > 0 || hasPendingMediaPlaceholder(lnk);
                    });
                    if (hasForeignBranchLink) break;
                    const hasForeignPendingBranch = [...curEl.querySelectorAll("[id], [class], [aria-busy]")].some(nd => {
                      if (!isPendingMarkerNode(nd)) return false;
                      const nb = childBranchOf(curEl, nd);
                      return Boolean(nb && nb !== mediaBranch && nb !== saveBranch && getPrimaryMedia(nb).length === 0);
                    });
                    if (hasForeignPendingBranch) break;
                    const hasForeignAvatarCard = [...curEl.querySelectorAll("img")].some(img => {
                      if (!isAvatarOrIconImg(img)) return false;
                      const ab = childBranchOf(curEl, img);
                      if (!ab || ab === mediaBranch || ab === saveBranch || img.parentElement === curEl) return false;
                      return queryPostLinks(ab).length > 0 || queryLikeSvgs(ab).length > 0;
                    });
                    if (hasForeignAvatarCard) break;

                    bestCard = curEl;
                    bestMediaCount = mediaCount;
                    const hasOwnPostLink = allLinks.length > 0;
                    if (hasOwnPostLink || curEl.tagName === "ARTICLE") {
                      break;
                    }
                    if (!curEl.closest("article") && (curEl.tagName === "SECTION" || (curEl.innerText || "").length > 25)) {
                      break;
                    }
                  } else {
                    if (hasPendingMediaPlaceholder(curEl) || curEl.tagName === "ARTICLE") {
                      break;
                    }
                  }
                  curEl = curEl.parentElement;
                }
                return bestCard;
              };
              const urlM = String(location.href || "").match(/\/reels?\/([\w-]{5,24})/);
              const urlCode = urlM ? urlM[1] : "";
              if (urlCode && urlCode !== expectedCode) return { ok: false, reason: "url_drifted" };

              const vh = window.innerHeight || 900;
              const saveSvgs = [...document.querySelectorAll("svg[aria-label]")].filter(isSaveSvg);
              let bestSave = null, bestDist = 1e9;
              for (const s of saveSvgs) {
                const r = s.getBoundingClientRect();
                const h = r.height || 24;
                const w = r.width || 24;
                const d = Math.abs((r.top + h / 2) - vh / 2);
                if (w > 0 && d < bestDist) { bestDist = d; bestSave = s; }
              }
              const card = resolveBoundedCard(bestSave);
              if (!bestSave || !card || getPrimaryMedia(card).length === 0) return { ok: false, reason: "card_missing" };

              const cardCodes = new Set();
              for (const a of queryPostLinks(card)) {
                const m = (a.getAttribute("href") || "").match(/\/(?:reels?|p)\/([\w-]{5,24})/);
                if (m) cardCodes.add(m[1]);
              }
              if (cardCodes.size !== 1) return { ok: false, reason: "code_unverified" };
              const cardCode = [...cardCodes][0];
              if (cardCode !== expectedCode) return { ok: false, reason: "card_recycled" };

              const aria = bestSave.getAttribute("aria-label") || "";
              if (/^(已收藏|Remove)$/i.test(aria)) return { ok: true, already: true };
              if (!/^(收藏|Save)$/i.test(aria)) return { ok: false, reason: "ambiguous_aria" };
              const btn = bestSave.closest('div[role="button"], button') || bestSave.parentElement;
              if (!btn) return { ok: false, reason: "no_btn" };
              btn.click();
              return { ok: true, clicked: true };
            }, cur.code);

            if (clickRes?.already) {
              alreadyBm = true;
            } else if (clickRes?.clicked) {
              bookmarkAttempts++;
              await sleep(rand(900, 1700));
              const postClickRisk = await checkIgRisk();
              if (postClickRisk.blocked) {
                console.log("EGORESULT:" + JSON.stringify({
                  blocked: true,
                  reason: postClickRisk.reason,
                  scanned: seenCodes.size,
                  validCards,
                  bookmarkAttempts,
                  bookmarkedCount,
                  items: collected,
                }));
                return;
              }
              const verified = await page.evaluate(expectedCode => {
                const isSaveSvg = s => /^(收藏|已收藏|Save|Remove)$/i.test(s.getAttribute("aria-label") || "");
                const isLikeSvg = s => /^(赞|取消赞|Like|Unlike)$/i.test(s.getAttribute("aria-label") || "");
                const isPostLinkEl = el =>
                  Boolean(el && el.tagName === "A" && /\/(?:reels?|p)\/[\w-]{5,24}/.test(el.getAttribute("href") || ""));
                const isAvatarOrIconImg = img => {
                  if (!img || img.tagName !== "IMG") return false;
                  const attrW = Number(img.getAttribute("width") || 0);
                  const attrH = Number(img.getAttribute("height") || 0);
                  if ((attrW > 0 && attrW <= 80) || (attrH > 0 && attrH <= 80)) return true;
                  const r = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
                  if (r && ((r.width > 0 && r.width <= 80) || (r.height > 0 && r.height <= 80))) return true;
                  const hint = `${img.getAttribute("alt") || ""} ${img.getAttribute("class") || ""} ${img.getAttribute("src") || ""}`;
                  if (/(?:^|[^a-z])(avatar|profile[_-]?pic|user[_-]?pic|icon)(?:$|[^a-z])|头像/i.test(hint)) return true;
                  return false;
                };
                const isPrimaryMediaNode = m => Boolean(m && (m.tagName === "VIDEO" || (m.tagName === "IMG" && !isAvatarOrIconImg(m))));
                const getPrimaryMedia = root => {
                  if (!root) return [];
                  const list = [...(root.querySelectorAll ? root.querySelectorAll("video, img") : [])].filter(isPrimaryMediaNode);
                  if (isPrimaryMediaNode(root) && !list.includes(root)) list.unshift(root);
                  return list;
                };
                const queryPostLinks = root => {
                  if (!root) return [];
                  const list = [...(root.querySelectorAll ? root.querySelectorAll('a[href*="/reel/"], a[href*="/reels/"], a[href*="/p/"]') : [])].filter(isPostLinkEl);
                  if (isPostLinkEl(root) && !list.includes(root)) list.unshift(root);
                  return list;
                };
                const queryLikeSvgs = root => {
                  if (!root) return [];
                  const list = [...(root.querySelectorAll ? root.querySelectorAll("svg[aria-label]") : [])].filter(isLikeSvg);
                  if (root.tagName?.toUpperCase() === "SVG" && isLikeSvg(root) && !list.includes(root)) list.unshift(root);
                  return list;
                };
                const isInside = (ancestor, node) => {
                  let p = node;
                  while (p) {
                    if (p === ancestor) return true;
                    p = p.parentElement;
                  }
                  return false;
                };
                const childBranchOf = (ancestor, node) => {
                  let p = node;
                  while (p && p.parentElement && p.parentElement !== ancestor) {
                    p = p.parentElement;
                  }
                  return (p && p.parentElement === ancestor) ? p : null;
                };
                const isPendingMarkerNode = el => {
                  if (!el || !el.getAttribute) return false;
                  if (el.getAttribute("aria-busy") === "true") return true;
                  const sig = `${el.getAttribute("id") || ""} ${el.getAttribute("class") || ""}`;
                  return /(?:^|[^a-z])(video|player|loading|placeholder)(?:$|[^a-z0-9])|video[-_]|player[-_]/i.test(sig);
                };
                const hasPendingMediaPlaceholder = root => {
                  if (!root || getPrimaryMedia(root).length > 0) return false;
                  const nodes = [root, ...(root.querySelectorAll ? root.querySelectorAll("[id], [class], [aria-busy]") : [])];
                  return nodes.some(isPendingMarkerNode);
                };
                const findControlId = saveEl => {
                  let p = saveEl;
                  while (p && p !== document.body && p !== document.documentElement) {
                    const ac = p.getAttribute && p.getAttribute("aria-controls");
                    if (ac && ac.trim()) return ac.trim().split(/\s+/)[0];
                    p = p.parentElement;
                  }
                  return "";
                };
                const hasMultiPostsInside = (el, saveEl) => {
                  if (!el) return true;
                  if ([...el.querySelectorAll("svg[aria-label]")].filter(isSaveSvg).length > 1) return true;
                  if (getPrimaryMedia(el).length > 1) return true;
                  if (queryLikeSvgs(el).length > 1) return true;
                  const innerArticles = [...el.querySelectorAll("article")];
                  if (innerArticles.length > 1) return true;
                  if (saveEl && innerArticles.some(art => !isInside(art, saveEl))) return true;
                  if (!el.closest("article") && [...el.querySelectorAll("section")].filter(c => getPrimaryMedia(c).length > 0 && !c.querySelector("section")).length > 1) return true;
                  return false;
                };
                const resolveBoundedCard = saveEl => {
                  if (!saveEl) return null;
                  const ctrlId = findControlId(saveEl);
                  let ctrlTarget = null;
                  if (ctrlId) {
                    ctrlTarget = [...document.querySelectorAll("[id]")].find(e => (e.id || e.getAttribute("id")) === ctrlId) || null;
                    if (!ctrlTarget) return null;
                    if (getPrimaryMedia(ctrlTarget).length !== 1) return null;
                  }
                  let curEl = saveEl.parentElement;
                  let bestCard = null;
                  let bestMediaCount = 0;
                  for (let k = 0; k < 10 && curEl && curEl !== document.body && curEl !== document.documentElement; k++) {
                    if (hasMultiPostsInside(curEl, saveEl)) break;
                    if (ctrlTarget && !isInside(curEl, ctrlTarget)) {
                      if (curEl.tagName === "ARTICLE") return null;
                      curEl = curEl.parentElement;
                      continue;
                    }
                    const primaryMedia = getPrimaryMedia(curEl);
                    const mediaCount = primaryMedia.length;
                    if (bestCard && mediaCount > bestMediaCount) break;
                    if (mediaCount > 0) {
                      const saveBranch = childBranchOf(curEl, saveEl) || saveEl;
                      const mediaEl = primaryMedia[0];
                      const mediaBranch = mediaEl === curEl ? curEl : childBranchOf(curEl, mediaEl);
                      if (ctrlTarget) {
                        const ctrlBranch = ctrlTarget === curEl ? curEl : childBranchOf(curEl, ctrlTarget);
                        if (mediaBranch !== ctrlBranch) break;
                      }
                      const explicitlyLinkedToMediaBranch = Boolean(ctrlTarget && mediaBranch && isInside(mediaBranch, ctrlTarget));
                      if (mediaBranch && saveBranch && mediaBranch !== saveBranch) {
                        if (hasPendingMediaPlaceholder(saveBranch)) break;
                        if (!explicitlyLinkedToMediaBranch && mediaBranch.tagName !== "VIDEO" && mediaBranch.tagName !== "IMG") {
                          if (queryPostLinks(mediaBranch).length > 0 || queryLikeSvgs(mediaBranch).length > 0) break;
                        }
                      }
                      const allLinks = queryPostLinks(curEl);
                      const hasForeignBranchLink = allLinks.some(lnk => {
                        const lb = childBranchOf(curEl, lnk);
                        if (!lb || lb === mediaBranch || lb === saveBranch) return false;
                        return lnk.parentElement !== curEl || getPrimaryMedia(lnk).length > 0 || hasPendingMediaPlaceholder(lnk);
                      });
                      if (hasForeignBranchLink) break;
                      const hasForeignPendingBranch = [...curEl.querySelectorAll("[id], [class], [aria-busy]")].some(nd => {
                        if (!isPendingMarkerNode(nd)) return false;
                        const nb = childBranchOf(curEl, nd);
                        return Boolean(nb && nb !== mediaBranch && nb !== saveBranch && getPrimaryMedia(nb).length === 0);
                      });
                      if (hasForeignPendingBranch) break;
                      const hasForeignAvatarCard = [...curEl.querySelectorAll("img")].some(img => {
                        if (!isAvatarOrIconImg(img)) return false;
                        const ab = childBranchOf(curEl, img);
                        if (!ab || ab === mediaBranch || ab === saveBranch || img.parentElement === curEl) return false;
                        return queryPostLinks(ab).length > 0 || queryLikeSvgs(ab).length > 0;
                      });
                      if (hasForeignAvatarCard) break;

                      bestCard = curEl;
                      bestMediaCount = mediaCount;
                      const hasOwnPostLink = allLinks.length > 0;
                      if (hasOwnPostLink || curEl.tagName === "ARTICLE") {
                        break;
                      }
                      if (!curEl.closest("article") && (curEl.tagName === "SECTION" || (curEl.innerText || "").length > 25)) {
                        break;
                      }
                    } else {
                      if (hasPendingMediaPlaceholder(curEl) || curEl.tagName === "ARTICLE") {
                        break;
                      }
                    }
                    curEl = curEl.parentElement;
                  }
                  return bestCard;
                };
                const urlM = String(location.href || "").match(/\/reels?\/([\w-]{5,24})/);
                const urlCode = urlM ? urlM[1] : "";
                if (urlCode && urlCode !== expectedCode) return false;
                const vh = window.innerHeight || 900;
                const saveSvgs = [...document.querySelectorAll("svg[aria-label]")].filter(isSaveSvg);
                let bestSave = null, bestDist = 1e9;
                for (const s of saveSvgs) {
                  const r = s.getBoundingClientRect();
                  const h = r.height || 24;
                  const w = r.width || 24;
                  const d = Math.abs((r.top + h / 2) - vh / 2);
                  if (w > 0 && d < bestDist) { bestDist = d; bestSave = s; }
                }
                const card = resolveBoundedCard(bestSave);
                if (!bestSave || !card || getPrimaryMedia(card).length === 0) return false;
                const cardCodes = new Set();
                for (const a of queryPostLinks(card)) {
                  const m = (a.getAttribute("href") || "").match(/\/(?:reels?|p)\/([\w-]{5,24})/);
                  if (m) cardCodes.add(m[1]);
                }
                if (cardCodes.size !== 1 || [...cardCodes][0] !== expectedCode) return false;
                return /^(已收藏|Remove)$/i.test(bestSave.getAttribute("aria-label") || "");
              }, cur.code);
              if (verified) {
                newlyBm = true;
                bookmarkedCount++;
              }
              await sleep(rand(700, 1400));
            }
          }

          const url = `https://www.instagram.com/reel/${cur.code}/`;
          const cleanCap = cleanCaptionNoise(cur.caption || "");
          const title = cleanCap.slice(0, 120) || `Instagram @${cur.author || "creator"} 高赞 Reel`;
          const clipCover = await captureClipCover(page, cur.mediaRect);
          collected.push({
            platform: "instagram",
            post_id: cur.code,
            url,
            title,
            author: cur.author || "",
            description: cleanCap || title,
            likes,
            likes_label: likes !== null ? cur.likeRaw : "",
            published_at: "",
            cover_url: cur.poster || "",
            ...(clipCover ? { cover_data_url: clipCover } : {}),
            bookmarked: Boolean(alreadyBm || newlyBm),
            already_bookmarked: alreadyBm,
            newly_bookmarked: newlyBm,
            capture_mode: "feed_scroll",
          });
          if (collected.length >= maxKeep) break;
        }
      }
    }

    if (collected.length >= maxKeep || seenCodes.size >= targetItems) break;
    if (seenCodes.size === prevSeenSize) {
      staleStreak++;
      if (staleStreak >= 4) break;
    } else {
      staleStreak = 0;
    }
    if (i + 1 < maxAttempts) {
      await sleep(rand(4800, 9200));
      const preScrollRisk = await checkIgRisk();
      if (preScrollRisk.blocked) {
        console.log("EGORESULT:" + JSON.stringify({
          blocked: true,
          reason: preScrollRisk.reason,
          scanned: seenCodes.size,
          validCards,
          bookmarkAttempts,
          bookmarkedCount,
          items: collected,
        }));
        return;
      }
      await page.keyboard.press("ArrowDown");
      await sleep(rand(2000, 3300));
    }
  }

  const exitRisk = await checkIgRisk();
  if (exitRisk.blocked) {
    console.log("EGORESULT:" + JSON.stringify({
      blocked: true,
      reason: exitRisk.reason,
      scanned: seenCodes.size,
      validCards,
      bookmarkAttempts,
      bookmarkedCount,
      items: collected,
    }));
    return;
  }

  console.log("EGORESULT:" + JSON.stringify({
    blocked: false,
    scanned: seenCodes.size,
    validCards,
    bookmarkAttempts,
    bookmarkedCount,
    items: collected,
  }));
}

if (cfg.platform === "youtube") {
  const page = task.page("p4");
  const ytMode = cfg.mode === "favorites" ? "favorites" : "feed";
  const skipKeywordFilter = Boolean(cfg.skipKeywordFilter || cfg.skipThemeFilter);
  const targetItems = Math.max(4, Math.min(60, Number(cfg.targetItems ?? cfg.feedSteps ?? 20)));
  const knownIds = new Set(
    Array.isArray(cfg.knownIds)
      ? cfg.knownIds.map(s => String(s || "").replace(/^youtube:/i, "").trim()).filter(Boolean)
      : []
  );

  const checkYoutubeRiskAndLogin = async () => {
    return page.evaluate(() => {
      const href = String(location.href || "");
      const host = String(location.hostname || "").toLowerCase();
      const bodyText = ((document.body && document.body.innerText) || "").slice(0, 1800);
      if (
        /accounts\.google\.com/i.test(host) ||
        /\/sorry\/index|\/ServiceLogin|\/v3\/signin/i.test(href) ||
        !!document.querySelector("#recaptcha, .g-recaptcha, iframe[src*='recaptcha' i]") ||
        /confirm you['’]re not a robot|sign in to confirm you['’]re not a robot|请登录以确认您不是机器人|系统检测到您的计算机网络中存在异常流量/i.test(bodyText)
      ) {
        return { blocked: true, reason: "YouTube 触发登录墙或人机验证，请在运维模块打开窗口确认登录态" };
      }
      const ytLoggedIn = Boolean(
        (window.ytcfg && window.ytcfg.data_ && window.ytcfg.data_.LOGGED_IN === true) ||
        document.querySelector("#avatar-btn, ytd-topbar-menu-button-renderer img#img")
      );
      const hasSignInBtn = !!document.querySelector("ytd-masthead a[href*='accounts.google.com/ServiceLogin']");
      const hasLoggedOutBlankFeed = /搜索即可开始体验|Try searching to get started/i.test(bodyText);
      if (!ytLoggedIn || hasSignInBtn || hasLoggedOutBlankFeed) {
        return { blocked: true, reason: "YouTube 当前未登录账号，无法获取个性化首页推荐流或个人点赞收藏，请在运维模块登录 YouTube" };
      }
      return { blocked: false, reason: "" };
    });
  };

  // 同源轻量读取单条视频精确点赞数、发布日期与简介（复用当前已登录会话，不离开列表页滚动位置）
  const enrichYoutubeWatchMeta = async (vid) => {
    return page.evaluate(async (videoId) => {
      const out = { likes: null, likesRaw: "", views: null, publishedAt: "", durationSec: 0, description: "", author: "", authorHandle: "" };
      try {
        const res = await fetch("https://www.youtube.com/watch?v=" + encodeURIComponent(videoId) + "&hl=en", {
          credentials: "same-origin",
          signal: AbortSignal.timeout(9000),
        });
        if (!res.ok) return out;
        const html = await res.text();
        const pubM = html.match(/"(?:publishDate|uploadDate)"\s*:\s*"(\d{4}-\d{2}-\d{2})/);
        if (pubM) out.publishedAt = pubM[1];
        const viewM = html.match(/"viewCount"\s*:\s*"(\d+)"/);
        if (viewM) out.views = Number(viewM[1]);
        const lenM = html.match(/"lengthSeconds"\s*:\s*"(\d+)"/);
        if (lenM) out.durationSec = Number(lenM[1]);
        const authorM = html.match(/"ownerChannelName"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        if (authorM) {
          try { out.author = JSON.parse('"' + authorM[1] + '"'); } catch {}
        }
        const profM = html.match(/"ownerProfileUrl"\s*:\s*"https?:\\?\/\\?\/(?:www\.)?youtube\.com\\?\/@([A-Za-z0-9._-]{2,40})"/);
        if (profM) out.authorHandle = profM[1];
        const descM = html.match(/"shortDescription"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        if (descM) {
          try { out.description = JSON.parse('"' + descM[1] + '"').slice(0, 600); } catch {}
        }
        // 解析点赞数：兼容 likeCount 数值字段、accessibility label ("12,345 likes" / "1.2万 人顶过") 与 buttonViewModel title
        const exactLikeM =
          html.match(/"likeCount"\s*:\s*"?(\d{1,11})"?/) ||
          html.match(/"likeCountIfIndifferent"\s*:\s*"(\d{1,11})"/);
        if (exactLikeM) {
          out.likes = Number(exactLikeM[1]);
          out.likesRaw = String(exactLikeM[1]);
        } else {
          const ariaLikeM =
            html.match(/like this video along with ([\d,]+) other/i) ||
            html.match(/"label"\s*:\s*"([\d,]+)\s+likes"/i) ||
            html.match(/"accessibilityText"\s*:\s*"[^"]*?([\d,.]+\s*[KkMmWw万]?)\s*(?:likes|人顶过|次赞)/i) ||
            html.match(/"iconName"\s*:\s*"LIKE"[\s\S]{0,260}?"title"\s*:\s*"([\d,.]+\s*[KkMmWw万]?)"/);
          if (ariaLikeM) {
            out.likesRaw = String(ariaLikeM[1]).trim();
          }
        }
      } catch {}
      return out;
    }, vid);
  };

  const formatSecDuration = (sec) => {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    if (!s) return "";
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`
      : `${m}:${String(r).padStart(2, "0")}`;
  };

  const cutoffMs = Date.now() - publishWindowDays * 86400 * 1000 - 36 * 3600 * 1000;
  const collected = [];
  const seenVids = new Set();
  let validCards = 0;
  let bookmarkAttempts = 0;
  let bookmarkedCount = 0;

  if (ytMode === "favorites") {
    const playlists = Array.isArray(cfg.playlists) && cfg.playlists.length > 0
      ? cfg.playlists
      : [
          { listId: "LL", label: "赞过的视频" },
          { listId: "WL", label: "稍后观看" },
        ];
    for (let pIdx = 0; pIdx < playlists.length; pIdx++) {
      if (collected.length >= maxKeep) break;
      const remainingLists = Math.max(1, playlists.length - pIdx);
      const listTargetCap = Math.min(
        maxKeep,
        collected.length + Math.max(1, Math.ceil((maxKeep - collected.length) / remainingLists))
      );
      const pl = playlists[pIdx];
      const plUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(pl.listId)}`;
      try {
        await page.goto(plUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
      } catch (e) {
        console.log("EGORESULT:" + JSON.stringify({
          nav_failed: true,
          reason: `YouTube ${pl.label}页面打开失败: ${String((e && e.message) || e).slice(0, 120)}`,
          scanned: seenVids.size,
          items: collected,
        }));
        return;
      }
      await sleep(rand(2200, 3400));
      const risk = await checkYoutubeRiskAndLogin();
      if (risk.blocked) {
        console.log("EGORESULT:" + JSON.stringify({
          blocked: true,
          reason: risk.reason,
          scanned: seenVids.size,
          validCards,
          bookmarkAttempts: 0,
          bookmarkedCount: 0,
          items: collected,
        }));
        return;
      }

      const maxScrolls = Math.max(2, Math.min(10, Math.ceil(targetItems / 8)));
      let consecutiveKnown = 0;
      let staleRounds = 0;
      for (let sIdx = 0; sIdx < maxScrolls && collected.length < listTargetCap; sIdx++) {
        const prevSeen = seenVids.size;
        const rows = await page.evaluate(() => {
          const cards = [...document.querySelectorAll("ytd-playlist-video-renderer")];
          const out = [];
          for (const card of cards) {
            const a = card.querySelector("a#video-title[href*='/watch?v='], a[href*='/watch?v=']");
            if (!a) continue;
            const href = a.getAttribute("href") || "";
            const m = href.match(/[?&]v=([A-Za-z0-9_-]{11})/);
            if (!m) continue;
            const vid = m[1];
            const title = ((a.getAttribute("title") || a.textContent || "")).replace(/\s+/g, " ").trim();
            if (!title || /^\[(?:已删除视频|私享视频|Deleted video|Private video)\]$/i.test(title)) continue;
            const chEl = card.querySelector("ytd-channel-name a, .ytd-channel-name a");
            const author = chEl ? (chEl.textContent || "").replace(/\s+/g, " ").trim() : "";
            const chHref = chEl ? (chEl.getAttribute("href") || "") : "";
            const hm = chHref.match(/\/@([A-Za-z0-9._-]{2,40})/);
            const durEl = card.querySelector("ytd-thumbnail-overlay-time-status-renderer, badge-shape .yt-badge-shape__text");
            const dur = durEl ? (durEl.textContent || "").replace(/\s+/g, " ").trim() : "";
            out.push({
              vid,
              title,
              author,
              handle: hm ? hm[1] : "",
              duration: /^\d{1,2}:\d{2}(?::\d{2})?$/.test(dur) ? dur : "",
            });
          }
          return out;
        });

        for (const r of rows) {
          if (seenVids.has(r.vid)) continue;
          seenVids.add(r.vid);
          validCards++;
          if (knownIds.has(r.vid)) {
            consecutiveKnown++;
            if (consecutiveKnown >= 12) break;
            continue;
          }
          consecutiveKnown = 0;
          if (isOwnHandle(r.handle) || isOwnHandle(r.author)) continue;
          if (!skipKeywordFilter && !hasTopicSignal(r.title + " " + r.author)) continue;

          const meta = await enrichYoutubeWatchMeta(r.vid);
          await sleep(rand(220, 480));
          const authorFinal = r.author || meta.author || "";
          const handleFinal = r.handle || meta.authorHandle || "";
          if (isOwnHandle(handleFinal) || isOwnHandle(authorFinal)) continue;
          if (!skipKeywordFilter && !hasTopicSignal(r.title + " " + authorFinal + " " + (meta.description || ""))) continue;

          let likesVal = meta.likes !== null ? meta.likes : parseMetricCount(meta.likesRaw);
          const viewsVal = meta.views;
          if (minLikes > 0) {
            if (likesVal !== null) {
              if (likesVal < minLikes) continue;
            } else if (viewsVal !== null) {
              if (viewsVal < minLikes * 25) continue;
              likesVal = Math.max(minLikes, Math.round(viewsVal * 0.03));
            } else {
              continue;
            }
          }

          collected.push({
            platform: "youtube",
            post_id: r.vid,
            url: `https://www.youtube.com/watch?v=${r.vid}`,
            title: r.title.slice(0, 180),
            author: authorFinal || (handleFinal ? "@" + handleFinal : ""),
            description: cleanCaptionNoise(meta.description || r.title).slice(0, 600),
            likes: likesVal !== null ? likesVal : 0,
            likes_label: meta.likesRaw || "",
            views: viewsVal || 0,
            duration: r.duration || formatSecDuration(meta.durationSec),
            published_at: meta.publishedAt || "",
            cover_url: `https://i.ytimg.com/vi/${r.vid}/hqdefault.jpg`,
            bookmarked: true,
            already_bookmarked: true,
            newly_bookmarked: false,
            capture_mode: "favorite_sync",
            source_channel: "youtube_favorites",
            playlist_source: pl.label,
          });
          if (collected.length >= listTargetCap) break;
        }

        if (consecutiveKnown >= 12 || collected.length >= listTargetCap || seenVids.size >= targetItems * 2 * (pIdx + 1)) break;
        if (seenVids.size === prevSeen) {
          staleRounds++;
          if (staleRounds >= 2) break;
        } else {
          staleRounds = 0;
        }
        await page.evaluate(() => window.scrollBy({ top: Math.max(640, window.innerHeight * 0.9), behavior: "smooth" }));
        await sleep(rand(2200, 3600));
      }
      if (pIdx + 1 < playlists.length && collected.length < maxKeep) {
        await sleep(rand(1800, 3000));
      }
    }

    console.log("EGORESULT:" + JSON.stringify({
      blocked: false,
      scanned: seenVids.size,
      validCards,
      bookmarkAttempts: 0,
      bookmarkedCount: 0,
      items: collected,
    }));
    return;
  }

  // YouTube 首页个性化推荐刷流 (mode === "feed")
  try {
    await page.goto("https://www.youtube.com/", { waitUntil: "domcontentloaded", timeout: 30000 });
  } catch (e) {
    console.log("EGORESULT:" + JSON.stringify({
      nav_failed: true,
      reason: `YouTube 首页打开失败: ${String((e && e.message) || e).slice(0, 120)}`,
      scanned: 0,
      items: [],
    }));
    return;
  }
  await sleep(rand(2600, 3800));
  const initRisk = await checkYoutubeRiskAndLogin();
  if (initRisk.blocked) {
    console.log("EGORESULT:" + JSON.stringify({
      blocked: true,
      reason: initRisk.reason,
      scanned: 0,
      validCards: 0,
      bookmarkAttempts: 0,
      bookmarkedCount: 0,
      items: [],
    }));
    return;
  }

  const maxScrollSteps = Math.max(2, Math.min(12, Math.ceil(targetItems / 4)));
  let staleFeedRounds = 0;
  for (let step = 0; step < maxScrollSteps && collected.length < maxKeep && seenVids.size < targetItems * 2; step++) {
    const prevSeen = seenVids.size;
    const feedCards = await page.evaluate(() => {
      const nodes = [
        ...document.querySelectorAll("ytd-rich-item-renderer, yt-lockup-view-model, ytd-grid-video-renderer"),
      ];
      const out = [];
      const localSeen = new Set();
      for (const card of nodes) {
        if (card.querySelector("ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer, [is-ad]")) continue;
        const link =
          card.querySelector("a#video-title-link[href*='/watch?v='], a.yt-lockup-metadata-view-model__title[href*='/watch?v='], a#video-title[href*='/watch?v='], a[href^='/shorts/']") ||
          card.querySelector("a[href*='/watch?v=']");
        if (!link) continue;
        const href = link.getAttribute("href") || "";
        if (/[?&]list=RD/i.test(href)) continue;
        const watchM = href.match(/[?&]v=([A-Za-z0-9_-]{11})/);
        const shortsM = !watchM ? href.match(/\/shorts\/([A-Za-z0-9_-]{11})/) : null;
        const vid = watchM ? watchM[1] : (shortsM ? shortsM[1] : "");
        if (!vid || localSeen.has(vid)) continue;
        localSeen.add(vid);

        const rawTitle = (
          link.getAttribute("title") ||
          (card.querySelector(".yt-lockup-metadata-view-model__title, #video-title") || link).textContent ||
          ""
        ).replace(/\s+/g, " ").trim();
        if (!rawTitle || rawTitle.length < 2) continue;

        const cardText = (card.innerText || "").replace(/\s+/g, " ").trim();
        if (/(?:直播中|正在观看|\bLIVE\b|\bwatching\b|Sponsored|赞助商广告)/i.test(cardText)) continue;

        const chLink = card.querySelector("ytd-channel-name a, a[href^='/@'], .yt-content-metadata-view-model__metadata-row a[href^='/@']");
        let author = chLink ? (chLink.textContent || "").replace(/\s+/g, " ").trim() : "";
        if (!author) {
          const firstMetaRow = card.querySelector(".yt-content-metadata-view-model__metadata-row span");
          if (firstMetaRow) author = (firstMetaRow.textContent || "").replace(/\s+/g, " ").trim();
        }
        const chHref = chLink ? (chLink.getAttribute("href") || "") : "";
        const hm = chHref.match(/\/@([A-Za-z0-9._-]{2,40})/);
        const durEl = card.querySelector("ytd-thumbnail-overlay-time-status-renderer, badge-shape .yt-badge-shape__text");
        const dur = durEl ? (durEl.textContent || "").replace(/\s+/g, " ").trim() : "";

        out.push({
          vid,
          isShorts: Boolean(shortsM),
          title: rawTitle,
          author,
          handle: hm ? hm[1] : "",
          duration: /^\d{1,2}:\d{2}(?::\d{2})?$/.test(dur) ? dur : "",
        });
      }
      return out;
    });

    for (const c of feedCards) {
      if (seenVids.has(c.vid)) continue;
      seenVids.add(c.vid);
      validCards++;
      if (knownIds.has(c.vid)) continue;
      if (isOwnHandle(c.handle) || isOwnHandle(c.author)) continue;
      if (!skipKeywordFilter && !hasTopicSignal(c.title + " " + c.author)) continue;

      const meta = await enrichYoutubeWatchMeta(c.vid);
      await sleep(rand(220, 500));
      const authorFinal = c.author || meta.author || "";
      const handleFinal = c.handle || meta.authorHandle || "";
      if (isOwnHandle(handleFinal) || isOwnHandle(authorFinal)) continue;

      if (meta.publishedAt) {
        const pubMs = Date.parse(meta.publishedAt + "T00:00:00Z");
        if (Number.isFinite(pubMs) && pubMs < cutoffMs) continue;
      }
      if (!skipKeywordFilter && !hasTopicSignal(c.title + " " + authorFinal + " " + (meta.description || ""))) continue;

      let likesVal = meta.likes !== null ? meta.likes : parseMetricCount(meta.likesRaw);
      const viewsVal = meta.views;
      if (minLikes > 0) {
        if (likesVal !== null) {
          if (likesVal < minLikes) continue;
        } else if (viewsVal !== null) {
          if (viewsVal < minLikes * 25) continue;
          likesVal = Math.max(minLikes, Math.round(viewsVal * 0.03));
        } else {
          continue;
        }
      }

      let newlyBm = false;
      if (cfg.autoBookmark && bookmarkAttempts < maxBookmarks) {
        bookmarkAttempts++;
        const savedOk = await page.evaluate(async (targetVid) => {
          const sleepIn = ms => new Promise(r => setTimeout(r, ms));
          const anchors = [...document.querySelectorAll(`a[href*='v=${targetVid}'], a[href*='/shorts/${targetVid}']`)];
          const card = anchors.map(a => a.closest("ytd-rich-item-renderer, yt-lockup-view-model, ytd-grid-video-renderer")).find(Boolean);
          if (!card) return false;
          const menuBtn = card.querySelector("ytd-menu-renderer button, .yt-lockup-metadata-view-model__menu-button button, button[aria-label*='操作菜单'], button[aria-label*='Action menu']");
          if (!menuBtn) return false;
          menuBtn.click();
          await sleepIn(380);
          const items = [...document.querySelectorAll("ytd-menu-service-item-renderer, yt-list-item-view-model, tp-yt-paper-item")];
          const wl = items.find(el => /稍后观看|Watch later/i.test((el.textContent || "").trim()));
          if (wl) {
            wl.click();
            await sleepIn(260);
            return true;
          }
          document.body.click();
          return false;
        }, c.vid);
        if (savedOk) {
          newlyBm = true;
          bookmarkedCount++;
        }
        await sleep(rand(500, 950));
      }

      collected.push({
        platform: "youtube",
        post_id: c.vid,
        url: c.isShorts ? `https://www.youtube.com/shorts/${c.vid}` : `https://www.youtube.com/watch?v=${c.vid}`,
        title: c.title.slice(0, 180),
        author: authorFinal || (handleFinal ? "@" + handleFinal : ""),
        description: cleanCaptionNoise(meta.description || c.title).slice(0, 600),
        likes: likesVal !== null ? likesVal : 0,
        likes_label: meta.likesRaw || "",
        views: viewsVal || 0,
        duration: c.duration || formatSecDuration(meta.durationSec),
        published_at: meta.publishedAt || "",
        cover_url: `https://i.ytimg.com/vi/${c.vid}/hqdefault.jpg`,
        bookmarked: newlyBm,
        already_bookmarked: false,
        newly_bookmarked: newlyBm,
        capture_mode: "feed_scroll",
        source_channel: "youtube_feed",
      });
      if (collected.length >= maxKeep) break;
    }

    if (collected.length >= maxKeep || seenVids.size >= targetItems) break;
    if (seenVids.size === prevSeen) {
      staleFeedRounds++;
      if (staleFeedRounds >= 3) break;
    } else {
      staleFeedRounds = 0;
    }
    if (step + 1 < maxScrollSteps) {
      await sleep(rand(2800, 5200));
      const midRisk = await checkYoutubeRiskAndLogin();
      if (midRisk.blocked) {
        console.log("EGORESULT:" + JSON.stringify({
          blocked: true,
          reason: midRisk.reason,
          scanned: seenVids.size,
          validCards,
          bookmarkAttempts,
          bookmarkedCount,
          items: collected,
        }));
        return;
      }
      await page.evaluate(() => window.scrollBy({ top: Math.max(720, window.innerHeight * 0.95), behavior: "smooth" }));
      await sleep(rand(1800, 2900));
    }
  }

  const exitYtRisk = await checkYoutubeRiskAndLogin();
  if (exitYtRisk.blocked) {
    console.log("EGORESULT:" + JSON.stringify({
      blocked: true,
      reason: exitYtRisk.reason,
      scanned: seenVids.size,
      validCards,
      bookmarkAttempts,
      bookmarkedCount,
      items: collected,
    }));
    return;
  }

  console.log("EGORESULT:" + JSON.stringify({
    blocked: false,
    scanned: seenVids.size,
    validCards,
    bookmarkAttempts,
    bookmarkedCount,
    items: collected,
  }));
}
})();
"""


def run_overseas_ego(server_name: str, cfg: dict[str, Any], timeout_s: int = 600) -> dict[str, Any]:
    cfg_with_space = {"spaceName": OVERSEAS_SPACE_NAME, **cfg}
    js = OVERSEAS_EGO_JS.replace("__CONFIG__", json.dumps(cfg_with_space, ensure_ascii=False))
    ego_bin = shutil.which("ego-browser") or str(Path.home() / ".local" / "bin" / "ego-browser")
    cmd = [ego_bin]
    if server_name:
        cmd.append(f"--ego-server-name={server_name}")
    cmd.append("nodejs")
    proc = subprocess.run(cmd, input=js, capture_output=True, text=True, encoding="utf-8", timeout=timeout_s)
    combined = (proc.stdout or "") + "\n" + (proc.stderr or "")
    for line in reversed(combined.splitlines()):
        line = line.strip()
        if line.startswith("EGORESULT:"):
            return json.loads(line[len("EGORESULT:") :])
    raise RuntimeError(f"海外浏览器巡航未收到返回结果: {combined[-260:].strip()}")


def close_overseas_space(server_name: str) -> bool:
    res = run_overseas_ego(server_name, {"action": "finish"}, timeout_s=45)
    return bool(res.get("closedSpace") is True)


def build_x_weekly_queries(
    keywords: list[str] | None,
    min_likes: int,
    days: int,
    rotation_offset: int = 0,
) -> list[tuple[str, str]]:
    """构造 X 原生高赞搜索语法：
    - 若用户显式将 xSearchKeywords 清空为 `[]`，返回空列表（只跑 For You 推荐流，不强跑默认搜索词）；
    - 若配置 2 个及以上搜索词，按 `rotation_offset` 轮换选取本轮最多 3 个词，兼顾全词表覆盖与单轮防风控限频；
    - `min_likes` 支持 0（为 0 时不加 `min_faves:` 限制），`days` 支持 1 ~ 365 天。
    """
    if keywords is not None and len(keywords) == 0:
        return []
    window_days = max(1, min(365, int(days or 7)))
    since_date = (datetime.now(SH_TZ) - timedelta(days=window_days)).strftime("%Y-%m-%d")
    faves = max(0, int(min_likes if min_likes is not None else 500))
    source_kws = keywords if keywords is not None else ["AI video", "Vibe Coding"]
    cleaned = [str(kw or "").strip() for kw in source_kws if str(kw or "").strip()]
    if not cleaned:
        return []
    if len(cleaned) > 1:
        start = max(0, int(rotation_offset or 0)) % len(cleaned)
        pick_count = min(3, len(cleaned))
        picked = [cleaned[(start + i) % len(cleaned)] for i in range(pick_count)]
    else:
        picked = cleaned[:1]
    out: list[tuple[str, str]] = []
    for clean in picked:
        parts = [clean]
        if faves > 0:
            parts.append(f"min_faves:{faves}")
        parts.append(f"since:{since_date}")
        out.append((clean, " ".join(parts)))
    return out
