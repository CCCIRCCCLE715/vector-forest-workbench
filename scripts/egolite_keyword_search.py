"""通过 ego lite（ego-browser）按低频策略执行小红书/抖音一周内最多点赞搜索。

仅在用户明确要求使用 ego lite 抓取时调用；默认仍建议批量搜索优先用独立小号。
核心防风控与准确性保障：
- 全程复用单个任务空间与单个标签页 p1，严格串行
- 关键词之间随机冷却（默认 22~35 秒）
- 小红书与抖音均在设置「最多点赞 + 一周内」后双重校验（UI 状态 + 抓回卡片时间/排序），
  不符合则重新点击筛选条件，最多尝试 10 次，超过 10 次明确报失败
- 检测到登录墙或验证码立刻停止该平台，不硬撞、不绕过
- 输出标准 search_results.json，可直接接入 keyword_search.py prepare / import
"""
from __future__ import annotations

import argparse
import json
import random
import shutil
import subprocess
import time
from datetime import datetime
from pathlib import Path

try:
    from import_links import configure_output
except ImportError:  # 独立供 vf_macmini_scraper 导入 EGO_STEP_JS 时无需兄弟脚本
    def configure_output() -> None:  # type: ignore[misc]
        return None

try:
    from keyword_search import KEYWORDS
except ImportError:
    KEYWORDS: list[str] = []

SPACE_NAME = "video-collect-weekly-search"

EGO_STEP_JS = r"""
const cfg = __CONFIG__;
const MAX_ATTEMPTS = 10;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => Math.floor(a + Math.random() * (b - a));

function parseLikes(s) {
  const t = String(s || "").trim();
  const m = t.match(/^([\d.]+)\s*(万|w|k)?\+?/i);
  if (!m) return null;
  let v = parseFloat(m[1]);
  if (/万|w/i.test(m[2] || "")) v *= 10000;
  else if (/k/i.test(m[2] || "")) v *= 1000;
  return Math.round(v);
}

function isWithinWeek(label) {
  const s = String(label || "").trim();
  if (!s) return true;
  if (/刚刚|分钟前|小时前|今天|昨天/.test(s)) return true;
  const dm = s.match(/(\d+)\s*天前/);
  if (dm) return Number(dm[1]) <= 7;
  if (/周前|个月前|月前|年前/.test(s)) return false;
  const ymd = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (ymd) {
    const dt = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
    const diff = (Date.now() - dt.getTime()) / 86400000;
    return diff >= -1 && diff <= 8;
  }
  const md = s.match(/^(\d{1,2})[-/.](\d{1,2})$/);
  if (md) {
    const now = new Date();
    let dt = new Date(now.getFullYear(), Number(md[1]) - 1, Number(md[2]));
    if (dt.getTime() - now.getTime() > 86400000 * 30) {
      dt = new Date(now.getFullYear() - 1, Number(md[1]) - 1, Number(md[2]));
    }
    const diff = (now.getTime() - dt.getTime()) / 86400000;
    return diff >= -1 && diff <= 8;
  }
  return true;
}

function validateItems(items) {
  if (!items.length) return { ok: false, reason: "筛选后卡片尚未加载（0条）" };
  const oldOnes = items.filter(x => !isWithinWeek(x.published_label));
  if (oldOnes.length > 0) {
    return {
      ok: false,
      reason: `时间筛选未生效：发现 ${oldOnes.length}/${items.length} 条超过一周（示例：${oldOnes[0].published_label}）`,
    };
  }
  const likesArr = items.slice(0, 10).map(x => x.likes).filter(v => typeof v === "number");
  if (likesArr.length >= 4) {
    let inversions = 0;
    for (let i = 0; i < likesArr.length - 1; i++) {
      if (likesArr[i + 1] > Math.max(likesArr[i] * 1.5, likesArr[i] + 500)) inversions++;
    }
    if (inversions >= 2) {
      return { ok: false, reason: `排序筛选未生效：前 ${likesArr.length} 条点赞未呈降序 [${likesArr.join(",")}]` };
    }
  }
  return { ok: true, reason: "" };
}

const existing = (await listTaskSpaces()).find(s => s.name === cfg.spaceName);
const task = !existing
  ? await createTaskSpace(cfg.spaceName)
  : existing.ownership === "user"
    ? await claimTaskSpace(cfg.spaceName)
    : await useTaskSpace(cfg.spaceName);

if (cfg.action === "finish") {
  await task.finish({ keep: [] });
  console.log("EGORESULT:" + JSON.stringify({ finished: true }));
} else if (cfg.platform === "xiaohongshu") {
  const page = task.page("p1");
  await page.goto(
    `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(cfg.keyword)}&type=51&sort=popularity_descending`
  );
  await page.waitForFunction(
    () =>
      document.querySelectorAll("section.note-item").length > 0 ||
      /\/website-login\/captcha|\/website-login\/|\/login/i.test(location.pathname || "") ||
      /安全验证/.test(document.title || "") ||
      !!document.querySelector(".login-container, .captcha-container") ||
      /扫码验证身份|为保护账号安全|请完成安全验证|访问过于频繁|登录后查看/.test((document.body?.innerText || "").slice(0, 600)),
    undefined,
    { timeout: 12000 }
  ).catch(() => {});

  let lastReason = "";
  const logs = [];
  let passed = false;
  let finalItems = [];

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const isRisk = await page.evaluate(
      () =>
        !/\/search_result/i.test(location.pathname || "") ||
        /\/website-login\/captcha|\/website-login\/|\/login/i.test(location.pathname || "") ||
        /安全验证/.test(document.title || "") ||
        !!document.querySelector(".login-container, .captcha-container, [class*='captcha' i], iframe[src*='captcha' i]") ||
        /扫码验证身份|为保护账号安全|请完成安全验证|访问过于频繁|登录后查看|请先登录/.test((document.body?.innerText || "").slice(0, 800))
    );
    if (isRisk) {
      console.log("EGORESULT:" + JSON.stringify({ blocked: true, attempts: attempt, logs }));
      passed = null;
      break;
    }

    const filterBtn = await page.evaluate(() => {
      const el = [...document.querySelectorAll(".filter, div, span, button")].find(
        n => /^(筛选|已筛选)$/.test((n.innerText || "").trim()) && n.getClientRects().length
      );
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!filterBtn) {
      lastReason = "未找到「筛选」按钮";
      logs.push({ attempt, ok: false, reason: lastReason });
      await sleep(rand(2200, 3400));
      continue;
    }

    await page.mouse.move(filterBtn.x, filterBtn.y, { label: "hover xhs filter" });
    await sleep(600);
    // 若面板尚未展开再点击展开，避免把已展开的面板点关
    const panelOpen = await page.evaluate(() =>
      [...document.querySelectorAll("div, span, button, li")].some(
        n => (n.innerText || "").trim() === "最多点赞" && n.getClientRects().length
      )
    );
    if (!panelOpen) {
      await page.mouse.click(filterBtn.x, filterBtn.y, { label: "open xhs filter" });
      await sleep(800);
    }

    const clickOpt = async target => {
      const pos = await page.evaluate(lbl => {
        const nodes = [...document.querySelectorAll("div, span, button, li")].filter(
          n => (n.innerText || "").trim() === lbl && n.getClientRects().length
        );
        const leaf = nodes.reverse().find(n => n.children.length === 0) || nodes[0];
        if (!leaf) return null;
        const r = leaf.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, target);
      if (!pos) return false;
      await page.mouse.click(pos.x, pos.y, { label: `click xhs ${target}` });
      return true;
    };

    const sOk = await clickOpt("最多点赞");
    await sleep(rand(900, 1500));
    const tOk = await clickOpt("一周内");
    await sleep(rand(2400, 3400));

    const snap = await page.evaluate(() => {
      const activeOf = lbl => {
        const nodes = [...document.querySelectorAll("div, span, button, li")].filter(
          n => (n.innerText || "").trim() === lbl && n.getClientRects().length
        );
        const leaf = nodes.reverse().find(n => n.children.length === 0) || nodes[0];
        if (!leaf) return false;
        return /active|selected|checked/i.test(`${leaf.className || ""} ${leaf.parentElement?.className || ""}`);
      };
      const normalizeCardCoverUrl = raw => {
        const s = String(raw || "").trim();
        if (!s || s.startsWith("data:image/svg")) return "";
        if (s.startsWith("//")) return "https:" + s;
        return /^https?:\/\//i.test(s) || s.startsWith("data:image/") ? s : "";
      };
      const extractBgUrl = el => {
        if (!el) return "";
        const bg = el.style?.backgroundImage || getComputedStyle(el).backgroundImage || "";
        const m = bg.match(/url\(["']?([^"')]+)["']?\)/i);
        return m ? normalizeCardCoverUrl(m[1]) : "";
      };
      const cards = [...document.querySelectorAll("section.note-item")].slice(0, 20).map(sec => {
        const title = (sec.querySelector("a.title span, .title")?.innerText || "").trim();
        const author = (sec.querySelector(".author .name, .name")?.innerText || "").trim();
        const timeText = (sec.querySelector(".time, .author .time")?.innerText || "").trim();
        const likeText = (sec.querySelector(".like-wrapper .count, .count")?.innerText || "").trim();
        const href = sec.querySelector("a.cover, a[href*='/search_result/'], a[href*='/explore/']")?.href || "";
        const isAvatarImg = im =>
          !im ||
          !!im.closest(".author, .author-wrapper, .user-info, .footer") ||
          /avatar|profile|icon|emoji/i.test(`${im.className || ""} ${im.alt || ""} ${im.src || ""}`) ||
          ((im.width > 0 && im.width <= 64) || (im.height > 0 && im.height <= 64));
        const coverImg = [sec.querySelector("a.cover img"), ...sec.querySelectorAll("img")].find(im => im && !isAvatarImg(im));
        const cover_url =
          normalizeCardCoverUrl(
            coverImg?.currentSrc ||
              coverImg?.src ||
              coverImg?.dataset?.src ||
              coverImg?.getAttribute("data-src") ||
              coverImg?.getAttribute("src") ||
              ""
          ) || extractBgUrl(sec.querySelector("a.cover"));
        return { title, author, published_label: timeText, likes_label: likeText, url: href, cover_url };
      }).filter(c => c.title && c.url);
      const isFiltered = [...document.querySelectorAll(".filter, div, span")].some(
        n => (n.innerText || "").trim() === "已筛选" && n.getClientRects().length
      );
      return { isFiltered, sortActive: activeOf("最多点赞"), timeActive: activeOf("一周内"), cards };
    });

    const parsed = snap.cards
      .map(c => ({ ...c, likes: parseLikes(c.likes_label) }))
      .filter(c => typeof c.likes === "number");
    const check = validateItems(parsed);
    const ok = sOk && tOk && (snap.isFiltered || (snap.sortActive && snap.timeActive)) && check.ok;
    logs.push({ attempt, ok, count: parsed.length, reason: ok ? "" : (check.reason || "筛选状态未生效") });

    if (ok) {
      passed = true;
      finalItems = parsed.slice(0, 20);
      break;
    }
    lastReason = check.reason || "筛选状态未生效";
    await sleep(rand(2400, 3800));
  }

  if (passed !== null) {
    console.log(
      "EGORESULT:" +
        JSON.stringify(
          passed
            ? { ok: true, attempts: logs.length, items: finalItems, logs }
            : { filter_failed: true, attempts: MAX_ATTEMPTS, reason: lastReason, logs }
        )
    );
  }
} else if (cfg.platform === "douyin") {
  const page = task.page("p1");
  await page.goto(`https://www.douyin.com/search/${encodeURIComponent(cfg.keyword)}?type=video`);
  await page.waitForFunction(
    () =>
      document.querySelectorAll('a[href*="/video/"]').length > 0 ||
      !/\/search\//i.test(location.pathname || "") ||
      /验证码|安全验证/.test(document.title || "") ||
      !!document.querySelector("#captcha_container, .captcha_verify_container, [id*='captcha' i], iframe[src*='captcha' i], iframe[src*='verify' i]") ||
      /验证码|请完成下列验证|拖动完成上方拼图|扫码登录|安全验证|访问太频繁/.test((document.body?.innerText || "").slice(0, 800)),
    undefined,
    { timeout: 12000 }
  ).catch(() => {});

  const hoverFilter = async () => {
    const pos = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll("div, span, button")].filter(
        el => (el.innerText || "").trim() === "筛选" && el.getClientRects().length
      );
      const leaf = nodes.reverse().find(n => n.children.length === 0) || nodes[0];
      if (!leaf) return null;
      const r = leaf.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!pos) return false;
    await page.mouse.move(pos.x, pos.y, { label: "hover douyin filter" });
    await sleep(700);
    return true;
  };

  const clickOpt = async target => {
    if (!(await hoverFilter())) return false;
    const pos = await page.evaluate(lbl => {
      const nodes = [...document.querySelectorAll("div, span, button, li")].filter(
        el => (el.innerText || "").trim() === lbl && el.getClientRects().length
      );
      const leaf = nodes.reverse().find(n => n.children.length === 0) || nodes[0];
      if (!leaf) return null;
      const r = leaf.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, target);
    if (!pos) return false;
    await page.mouse.click(pos.x, pos.y, { label: `click douyin ${target}` });
    return true;
  };

  let lastReason = "";
  const logs = [];
  let passed = false;
  let finalItems = [];
  let sortHtml = "";
  let weekHtml = "";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const isRisk = await page.evaluate(
      () =>
        !/\/search\//i.test(location.pathname || "") ||
        /验证码|安全验证/.test(document.title || "") ||
        !!document.querySelector("#captcha_container, .captcha_verify_container, [id*='captcha' i], iframe[src*='captcha' i], iframe[src*='verify' i]") ||
        /请完成下列验证|拖动完成上方拼图|接收短信验证码|扫码登录|安全验证|访问太频繁|请先登录/.test((document.body?.innerText || "").slice(0, 900))
    );
    if (isRisk) {
      console.log("EGORESULT:" + JSON.stringify({ blocked: true, attempts: attempt, logs }));
      passed = null;
      break;
    }

    const sOk = await clickOpt("最多点赞");
    await sleep(rand(1400, 2200));
    const tOk = await clickOpt("一周内");
    await sleep(rand(2800, 3800));

    await hoverFilter();
    const state = await page.evaluate(() => {
      const inspect = lbl => {
        const nodes = [...document.querySelectorAll("div, span, button, li")].filter(
          el => (el.innerText || "").trim() === lbl && el.getClientRects().length
        );
        const leaf = nodes.reverse().find(n => n.children.length === 0) || nodes[0];
        return leaf ? { outerHTML: leaf.outerHTML, cls: leaf.className || "", color: getComputedStyle(leaf).color } : null;
      };
      const normalizeDyCoverUrl = raw => {
        const s = String(raw || "").trim();
        if (!s || s.startsWith("data:image/svg")) return "";
        if (s.startsWith("//")) return "https:" + s;
        return /^https?:\/\//i.test(s) || s.startsWith("data:image/") ? s : "";
      };
      const isDySmallOrAvatarImg = im => {
        if (!im) return true;
        if (im.closest("[class*='avatar' i], [class*='author' i], [class*='user-info' i]")) return true;
        const meta = `${im.className || ""} ${im.alt || ""} ${im.src || ""}`;
        if (/avatar|emoji|icon|profile|badge/i.test(meta)) return true;
        const r = im.getBoundingClientRect();
        if ((r.width > 0 && r.width <= 64) || (r.height > 0 && r.height <= 64)) return true;
        if ((im.naturalWidth > 0 && im.naturalWidth <= 64) || (im.naturalHeight > 0 && im.naturalHeight <= 64)) return true;
        return false;
      };
      const extractDyCardCover = (anchor, vid) => {
        const readImg = root => {
          if (!root) return "";
          for (const im of root.querySelectorAll("img")) {
            if (isDySmallOrAvatarImg(im)) continue;
            const u = normalizeDyCoverUrl(
              im.currentSrc || im.src || im.dataset?.src || im.getAttribute("data-src") || im.getAttribute("src") || ""
            );
            if (u) return u;
          }
          for (const box of root.querySelectorAll("[style*='background-image']")) {
            const m = (box.getAttribute("style") || "").match(/url\(["']?([^"')]+)["']?\)/i);
            const u = m ? normalizeDyCoverUrl(m[1]) : "";
            if (u) return u;
          }
          return "";
        };
        const direct = readImg(anchor);
        if (direct) return direct;
        let cur = anchor.parentElement;
        for (let depth = 0; depth < 3 && cur; depth++, cur = cur.parentElement) {
          const otherLinks = [...cur.querySelectorAll("a[href*='/video/']")];
          const allSame = otherLinks.every(lk => (lk.href.match(/\/video\/(\d+)/)?.[1] || "") === vid);
          if (!allSame) break;
          const found = readImg(cur);
          if (found) return found;
        }
        return "";
      };
      const cards = [...document.querySelectorAll("a[href]")]
        .filter(a => /\/video\/\d+/.test(a.href) && a.innerText.trim())
        .slice(0, 20)
        .map(a => {
          const cleanHref = a.href.split("?")[0];
          const vid = cleanHref.match(/\/video\/(\d+)/)?.[1] || "";
          const lines = a.innerText.split("\n").map(s => s.trim()).filter(Boolean);
          const durIdx = lines.findIndex(s => /^(?:\d{1,2}:)?\d{1,2}:\d{2}$/.test(s));
          const likes_label = durIdx !== -1 ? (lines[durIdx + 1] || "") : "";
          const authorIdx = durIdx !== -1 ? lines.findIndex((s, i) => i >= durIdx + 2 && s.startsWith("@")) : -1;
          const title = authorIdx > durIdx + 2 ? lines.slice(durIdx + 2, authorIdx).join(" ") : (lines[0] || "");
          const author = authorIdx !== -1 ? lines[authorIdx].replace(/^@/, "") : "";
          const published_label = lines[lines.length - 1] || "";
          const cover_url = extractDyCardCover(a, vid);
          return { url: cleanHref, title, author, likes_label, published_label, cover_url };
        });
      return {
        sortOpt: inspect("最多点赞"),
        defaultSortOpt: inspect("综合排序"),
        weekOpt: inspect("一周内"),
        otherTimeOpt: inspect("一天内"),
        cards,
      };
    });

    sortHtml = state.sortOpt?.outerHTML || "";
    weekHtml = state.weekOpt?.outerHTML || "";
    const sortSelected = Boolean(
      state.sortOpt &&
        state.defaultSortOpt &&
        (state.sortOpt.cls !== state.defaultSortOpt.cls || state.sortOpt.color !== state.defaultSortOpt.color)
    );
    const weekSelected = Boolean(
      state.weekOpt &&
        state.otherTimeOpt &&
        (state.weekOpt.cls !== state.otherTimeOpt.cls || state.weekOpt.color !== state.otherTimeOpt.color)
    );
    const parsed = state.cards
      .map(c => ({ ...c, likes: parseLikes(c.likes_label) }))
      .filter(c => typeof c.likes === "number" && c.title);
    const check = validateItems(parsed);
    const ok = sOk && tOk && sortSelected && weekSelected && check.ok;
    logs.push({ attempt, ok, sortSelected, weekSelected, count: parsed.length, reason: ok ? "" : (check.reason || "UI 未选中") });

    if (ok) {
      passed = true;
      finalItems = parsed.slice(0, 20);
      break;
    }
    lastReason = check.reason || "UI 未同时选中「最多点赞」和「一周内」";
    await sleep(rand(2400, 3800));
  }

  if (passed !== null) {
    console.log(
      "EGORESULT:" +
        JSON.stringify(
          passed
            ? { ok: true, attempts: logs.length, sort: sortHtml, week: weekHtml, items: finalItems, logs }
            : { filter_failed: true, attempts: MAX_ATTEMPTS, reason: lastReason, logs }
        )
    );
  }
}
"""


def _run_ego(ego_cli: str, cfg: dict) -> dict:
    script = EGO_STEP_JS.replace("__CONFIG__", json.dumps(cfg, ensure_ascii=False))
    proc = subprocess.run(
        [ego_cli, "nodejs"],
        input=script,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=300,
    )
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout or "ego-browser 执行失败")[:240])
    for line in proc.stdout.splitlines():
        if line.startswith("EGORESULT:"):
            return json.loads(line[len("EGORESULT:") :])
    raise RuntimeError("未读到 ego-browser 返回结果")


def collect(
    out: Path,
    platforms: list[str],
    keywords: list[str],
    min_delay: int = 22,
    max_delay: int = 35,
    ego_cli: str = "ego-browser",
) -> dict:
    cli = shutil.which(ego_cli) or ego_cli
    out.mkdir(parents=True, exist_ok=True)
    result = {
        "started_at": datetime.now().astimezone().isoformat(),
        "status": "running",
        "mode": "ego-browser",
        "items": [],
        "platform_results": [],
    }
    search_file = out / "search_results.json"

    def save() -> None:
        tmp = out / "search_results.tmp"
        tmp.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(search_file)

    try:
        for p_idx, platform in enumerate(platforms):
            if p_idx > 0:
                gap = random.uniform(min_delay, max_delay)
                print(f"平台切换冷却 {gap:.1f}s...", flush=True)
                time.sleep(gap)
            for k_idx, kw in enumerate(keywords):
                if k_idx > 0:
                    gap = random.uniform(min_delay, max_delay)
                    print(f"{platform} 防风控冷却 {gap:.1f}s...", flush=True)
                    time.sleep(gap)
                print(f"ego lite 搜索 [{platform}] {kw}", flush=True)
                try:
                    data = _run_ego(cli, {"spaceName": SPACE_NAME, "platform": platform, "keyword": kw})
                except Exception as exc:
                    result["platform_results"].append(
                        {"platform": platform, "keyword": kw, "status": "failed", "error": str(exc)[:240]}
                    )
                    save()
                    break

                if data.get("blocked"):
                    result["platform_results"].append(
                        {"platform": platform, "keyword": kw, "status": "blocked", "attempts": data.get("attempts", 0)}
                    )
                    save()
                    print(f"{platform} 触发登录或验证，立即停止！", flush=True)
                    break
                if data.get("filter_failed"):
                    err = f"筛选校验失败（已重试 {data.get('attempts', 10)} 次）：{data.get('reason', '')}"
                    result["platform_results"].append(
                        {
                            "platform": platform,
                            "keyword": kw,
                            "status": "failed",
                            "error": err,
                            "attempts": data.get("attempts", 10),
                        }
                    )
                    save()
                    print(f"❌ {platform} {kw}: {err}", flush=True)
                    continue

                stamp = datetime.now().astimezone().isoformat(timespec="seconds")
                debug = {
                    "ui_filter_full_applied": True,
                    "filter_verified": True,
                    "filter_verify_attempts": data.get("attempts", 1),
                    "sort_evidence": data.get("sort", "最多点赞"),
                    "week_evidence": data.get("week", "一周内"),
                }
                rows = []
                for it in data.get("items", []):
                    rows.append(
                        {
                            "platform": platform,
                            "url": it["url"],
                            "title": it["title"],
                            "description": it["title"],
                            "author": it.get("author", ""),
                            "likes": int(it["likes"]),
                            "likes_label": it.get("likes_label", ""),
                            "likes_approximate": "万" in str(it.get("likes_label", "")),
                            "publish_time": "",
                            "published_label": it.get("published_label", ""),
                            "captured_at": stamp,
                            "keyword": kw,
                            "search_debug": debug,
                        }
                    )
                result["items"].extend(rows)
                result["platform_results"].append(
                    {
                        "platform": platform,
                        "keyword": kw,
                        "status": "ok",
                        "found": len(rows),
                        "above_threshold": sum(x["likes"] >= 2000 for x in rows),
                        "filter_verify_attempts": data.get("attempts", 1),
                    }
                )
                save()
                print(
                    f"{platform} 完成「{kw}」：返回 {len(rows)} 条，达标 {sum(x['likes'] >= 2000 for x in rows)} 条"
                    f"（第 {data.get('attempts', 1)} 次筛选校验通过）",
                    flush=True,
                )
    finally:
        try:
            _run_ego(cli, {"spaceName": SPACE_NAME, "action": "finish"})
        except Exception:
            pass

    expected = len(platforms) * len(keywords)
    result["status"] = (
        "finished"
        if len(result["platform_results"]) == expected and all(x.get("status") == "ok" for x in result["platform_results"])
        else "partial"
    )
    result["finished_at"] = datetime.now().astimezone().isoformat()
    save()
    return result


def main() -> None:
    configure_output()
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--platform", action="append", choices=["xiaohongshu", "douyin"], help="要抓取的平台（可多选，默认小红书+抖音）")
    p.add_argument("--keyword", action="append", help="指定关键词（默认 10 个选题词）")
    p.add_argument("--out", type=Path, required=True, help="私有输出目录")
    p.add_argument("--min-delay", type=int, default=22)
    p.add_argument("--max-delay", type=int, default=35)
    p.add_argument("--cli", default="ego-browser")
    a = p.parse_args()
    platforms = a.platform or ["xiaohongshu", "douyin"]
    res = collect(a.out.expanduser().resolve(), platforms, a.keyword or KEYWORDS, a.min_delay, a.max_delay, a.cli)
    print("本轮状态：", res["status"], "候选条数：", len(res["items"]))


if __name__ == "__main__":
    main()
