#!/usr/bin/env python3
"""
向量森林 · 选题参考视频多模态 AI 看片总结、中文标题生成与封面抽帧补全模块

核心能力：
1. 封面与关键帧提取（即用即删，零残留）：
   - 对缺封面或待分析的新视频，在临时目录调用 yt-dlp + ffmpeg 提取高清压缩封面（<=130KB JPEG DataURL）与 4 张跨时间轴代表帧；
   - 海外平台（X / TikTok / Instagram / YouTube）自动走本机代理，国内平台（B站 / 带有效口令的小红书 / 抖音）直连；
   - 临时原片与抽帧目录退出即销毁，不占磁盘。
2. 多模态 AI 看片拆解（Gemini Flash）：
   - 结合关键帧/封面画面与原帖标题、完整文案、作者、互动数据，一次输出：
     * 简洁自然的中文标题（14～38 字，杜绝英文原帖堆砌与“查看翻译”噪音）
     * 一段完整连贯的 AI 看片总结（longDescription，180～360 字单段话）
     * 画面与开头钩子（whatItDoes）、核心方法与信息（whatItTeaches）、为什么好·可借鉴点（whyItsGood）
     * 6 大内容类型标签（typeTags）与涉及工具词（toolsMentioned）
   - 强制执行黄白写稿用词规范（自动净化“接得住”“不会串”等生硬说法）。
3. 双通道复用：
   - 供 `vf_macmini_scraper.py` 在抓取入库前实时分析每条新视频；
   - 供 `vf-macmini-worker.py` 空闲轮询及 `--backfill` 命令批量回填工作台存量缺封面、缺总结与英文标题条目。
"""

from __future__ import annotations

import argparse
import base64
import fcntl
import glob
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ALLOWED_TYPE_TAGS = (
    "AIGC教程",
    "设计教程",
    "VibeCoding教程",
    "AI办公教程",
    "AI内容",
    "其他灵感",
)

LEGACY_TYPE_TAG_ALIASES = {
    "AI内容（非教程）": "AI内容",
    "AI内容(非教程)": "AI内容",
}

OVERSEAS_PLATFORMS = {"x", "tiktok", "instagram", "youtube", "github"}
HASHTAG_RE = re.compile(r"#([^\s#\[\]，。！？、；：\"'<>]{1,40})(?:\[话题\])?#?")
HAN_RE = re.compile(r"[\u4e00-\u9fff]")
LATIN_RE = re.compile(r"[A-Za-z]")

DEFAULT_GEMINI_MODELS = (
    "gemini-3.1-pro-preview",
    "gemini-3.1-flash-lite-preview",
    "gemini-2.5-flash",
    "gemini-3-flash-preview",
)

MODEL_ALIAS_MAP = {
    "neon": "gemini-3.1-pro-preview",
    "antigravity-neon": "gemini-3.1-pro-preview",
    "antigravity neon": "gemini-3.1-pro-preview",
    "gemini-neon": "gemini-3.1-pro-preview",
    "gemini neon": "gemini-3.1-pro-preview",
    "pro": "gemini-3.1-pro-preview",
    "flash": "gemini-2.5-flash",
}


def resolve_curation_model_chain(preferred_model: str = "") -> list[str]:
    env_model = os.environ.get("VF_TOPIC_GEMINI_MODEL", "").strip()
    raw_pref = (preferred_model or "").strip()
    mapped_pref = MODEL_ALIAS_MAP.get(raw_pref.lower(), raw_pref) if raw_pref else ""
    candidates = [mapped_pref, env_model, *DEFAULT_GEMINI_MODELS]
    seen: set[str] = set()
    ordered: list[str] = []
    for m in candidates:
        if m and m not in seen:
            seen.add(m)
            ordered.append(m)
    return ordered


def _clamp_score(val: Any) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        n = int(round(float(val)))
    except Exception:
        return None
    if 1 <= n <= 5:
        return n
    return None


def _normalize_matched_deals(raw_val: Any, active_deals: list[dict[str, Any]] | None = None) -> list[dict[str, str]]:
    if not isinstance(raw_val, list):
        return []
    deals_by_id = {
        str(d.get("id") or "").strip(): d
        for d in (active_deals or [])
        if isinstance(d, dict) and str(d.get("id") or "").strip()
    }
    deals_by_client = {
        str(d.get("client") or "").strip().lower(): d
        for d in (active_deals or [])
        if isinstance(d, dict) and str(d.get("client") or "").strip()
    }
    out: list[dict[str, str]] = []
    seen_keys: set[str] = set()
    for entry in raw_val[:5]:
        if isinstance(entry, str):
            c_txt = entry.strip()[:80]
            if not c_txt:
                continue
            ref = deals_by_client.get(c_txt.lower())
            did = str((ref or {}).get("id") or "")
            client = str((ref or {}).get("client") or c_txt)[:80]
            key = did or client.lower()
            if key in seen_keys:
                continue
            seen_keys.add(key)
            out.append({"dealId": did, "client": client, "angle": ""})
        elif isinstance(entry, dict):
            did = str(entry.get("dealId") or entry.get("id") or "").strip()[:80]
            client = str(entry.get("client") or entry.get("brand") or "").strip()[:80]
            angle = sanitize_huangbai_wording(str(entry.get("angle") or entry.get("reason") or ""))[:180]
            ref = deals_by_id.get(did) or (deals_by_client.get(client.lower()) if client else None)
            if ref:
                did = str(ref.get("id") or did)[:80]
                client = str(ref.get("client") or client)[:80]
            if not client and not did:
                continue
            key = did or client.lower()
            if key in seen_keys:
                continue
            seen_keys.add(key)
            out.append({"dealId": did, "client": client, "angle": angle})
    return out


DEFAULT_CATEGORY_WEIGHTS = {
    "AIGC教程": "high",
    "VibeCoding教程": "high",
    "设计教程": "medium",
    "AI办公教程": "medium",
    "AI内容": "medium",
    "其他灵感": "low",
}

WEIGHT_LEVEL_BONUS = {"high": 2, "medium": 1, "low": 0}


def _resolve_category_weights(cfg: dict[str, Any] | None) -> dict[str, str]:
    merged = dict(DEFAULT_CATEGORY_WEIGHTS)
    raw = cfg.get("categoryWeights") if isinstance(cfg, dict) else None
    if isinstance(raw, dict):
        for k in DEFAULT_CATEGORY_WEIGHTS:
            lv = str(raw.get(k) or "").strip().lower()
            if lv in WEIGHT_LEVEL_BONUS:
                merged[k] = lv
    return merged


def _type_weight_bonus(item: dict[str, Any], category_weights: dict[str, str] | None = None) -> int:
    tags = item.get("typeTags")
    if not isinstance(tags, list) or not tags:
        return 0
    weights = category_weights or DEFAULT_CATEGORY_WEIGHTS
    best = 0
    for raw_t in tags:
        clean_t = str(raw_t or "").strip()
        if not clean_t:
            continue
        lv = weights.get(clean_t, "low")
        best = max(best, WEIGHT_LEVEL_BONUS.get(lv, 0))
    return best


def _is_other_inspiration_only(item: dict[str, Any]) -> bool:
    tags = item.get("typeTags")
    if not isinstance(tags, list) or not tags:
        return False
    clean = [str(t or "").strip() for t in tags if str(t or "").strip()]
    return bool(clean) and all(t == "其他灵感" for t in clean)


def _max_other_allowed_for_main(main_count: int, max_other_cap: int, max_percent: int) -> int:
    if max_other_cap <= 0 or max_percent <= 0:
        return 0
    if max_percent >= 100:
        return max_other_cap
    if main_count <= 0:
        return 0
    return min(max_other_cap, (main_count * max_percent) // (100 - max_percent))


def curate_and_rank_items(
    items: list[dict[str, Any]],
    curation_config: dict[str, Any] | None = None,
    log_fn=None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """根据 AI 打分、可配置品类权重、其他灵感占比与精选门槛、商单绿色通道与双轨配额执行精筛与排序。"""
    if not items:
        return [], []
    cfg = curation_config if isinstance(curation_config, dict) else {}
    if cfg.get("enabled") is False:
        return list(items), []

    keep_per_run = max(1, min(50, int(cfg.get("keepPerRun") or 10)))
    raw_max_total = cfg.get("maxTotalItems")
    max_total_items = max(1, min(500, int(raw_max_total))) if raw_max_total is not None and int(raw_max_total) > 0 else None
    raw_hot_slots = max(0, int(cfg.get("hotSlots") if cfg.get("hotSlots") is not None else 7))
    raw_dark_slots = max(0, int(cfg.get("darkHorseSlots") if cfg.get("darkHorseSlots") is not None else 3))
    raw_max_other = max(0, min(keep_per_run, int(cfg.get("maxOtherInspiration") if cfg.get("maxOtherInspiration") is not None else 2)))
    other_max_pct = max(0, min(100, int(cfg.get("otherInspirationMaxPercent") if cfg.get("otherInspirationMaxPercent") is not None else 20)))
    other_min_score = max(1, min(5, int(cfg.get("otherInspirationMinScore") if cfg.get("otherInspirationMinScore") is not None else 4)))
    min_match = max(1, min(5, int(cfg.get("minMatchScore") or 3)))
    category_weights = _resolve_category_weights(cfg)

    scored_any = any(
        _clamp_score(it.get("aiMatchScore")) is not None or _clamp_score(it.get("aiTutorialScore")) is not None
        for it in items
        if isinstance(it, dict)
    )
    if not scored_any:
        fallback_keep = min(keep_per_run, max_total_items) if max_total_items is not None else keep_per_run
        ordered_fallback = sorted(
            [it for it in items if isinstance(it, dict)],
            key=lambda x: int(x.get("likes") or 0),
            reverse=True,
        )
        return ordered_fallback[:fallback_keep], ordered_fallback[fallback_keep:]

    deal_green_lane: list[dict[str, Any]] = []
    qualified: list[dict[str, Any]] = []
    filtered_out: list[dict[str, Any]] = []

    for it in items:
        if not isinstance(it, dict):
            continue
        m_score = _clamp_score(it.get("aiMatchScore"))
        t_score = _clamp_score(it.get("aiTutorialScore"))
        v_score = _clamp_score(it.get("aiViralScore"))
        matched_deals = it.get("matchedDeals") if isinstance(it.get("matchedDeals"), list) else []

        eff_match = m_score if m_score is not None else min_match
        eff_tut = t_score if t_score is not None else eff_match
        eff_viral = v_score if v_score is not None else 3

        if matched_deals and eff_match >= max(2, min_match - 1):
            it["aiCurationSlot"] = "deal_match"
            deal_green_lane.append(it)
            continue

        if eff_match < min_match:
            it["aiCurationSlot"] = "filtered_out"
            filtered_out.append(it)
            continue

        # 「其他灵感」按可配置的最低精选分过滤（默认 >= 4 分）
        if _is_other_inspiration_only(it) and eff_match < max(other_min_score, min_match) and eff_tut < other_min_score:
            it["aiCurationSlot"] = "filtered_out"
            filtered_out.append(it)
            continue

        it["_effMatch"] = eff_match
        it["_effTut"] = eff_tut
        it["_effViral"] = eff_viral
        it["_typeBonus"] = _type_weight_bonus(it, category_weights)
        qualified.append(it)

    deal_green_lane.sort(key=lambda x: (int(x.get("aiMatchScore") or 0), int(x.get("likes") or 0)), reverse=True)
    if max_total_items is not None and len(deal_green_lane) > max_total_items:
        for overflow_deal in deal_green_lane[max_total_items:]:
            overflow_deal["aiCurationSlot"] = "filtered_out"
            filtered_out.append(overflow_deal)
        deal_green_lane = deal_green_lane[:max_total_items]

    effective_keep = (
        min(keep_per_run, max(0, max_total_items - len(deal_green_lane)))
        if max_total_items is not None
        else keep_per_run
    )
    if raw_hot_slots + raw_dark_slots > effective_keep and (raw_hot_slots + raw_dark_slots) > 0:
        if raw_dark_slots > 0 and effective_keep >= 2:
            dark_horse_slots = max(1, min(raw_dark_slots, round(effective_keep * raw_dark_slots / (raw_hot_slots + raw_dark_slots))))
            hot_slots = max(0, min(raw_hot_slots, effective_keep - dark_horse_slots))
        else:
            hot_slots = min(raw_hot_slots, effective_keep)
            dark_horse_slots = max(0, effective_keep - hot_slots)
    else:
        hot_slots = min(raw_hot_slots, effective_keep)
        dark_horse_slots = min(raw_dark_slots, effective_keep)
    max_other = min(raw_max_other, (effective_keep * other_max_pct) // 100) if other_max_pct < 100 else min(raw_max_other, effective_keep)

    picked: list[dict[str, Any]] = []
    picked_ids: set[int] = set()
    other_insp_count = 0

    def _try_pick(cand_list: list[dict[str, Any]], quota: int, slot_name: str, enforce_other_cap: bool = True) -> int:
        nonlocal other_insp_count
        added = 0
        for cand in cand_list:
            if added >= quota or len(picked) >= effective_keep:
                break
            oid = id(cand)
            if oid in picked_ids:
                continue
            is_other = _is_other_inspiration_only(cand)
            if enforce_other_cap and is_other and other_insp_count >= max_other:
                continue
            cand["aiCurationSlot"] = slot_name
            picked.append(cand)
            picked_ids.add(oid)
            if is_other:
                other_insp_count += 1
            added += 1
        return added

    hot_sorted = sorted(
        qualified,
        key=lambda x: (int(x.get("likes") or 0), int(x.get("_typeBonus") or 0), int(x.get("_effViral") or 0), int(x.get("_effTut") or 0), int(x.get("_effMatch") or 0)),
        reverse=True,
    )
    _try_pick(hot_sorted, hot_slots, "hot", enforce_other_cap=True)

    dark_sorted = sorted(
        qualified,
        key=lambda x: (int(x.get("_effTut") or 0) * 2 + int(x.get("_effMatch") or 0) * 2 + int(x.get("_typeBonus") or 0) * 2, int(x.get("_effViral") or 0), int(x.get("likes") or 0)),
        reverse=True,
    )
    _try_pick(dark_sorted, dark_horse_slots, "dark_horse", enforce_other_cap=True)

    if len(picked) < effective_keep:
        _try_pick(dark_sorted, effective_keep - len(picked), "dark_horse", enforce_other_cap=True)
    if len(picked) < effective_keep:
        _try_pick(hot_sorted, effective_keep - len(picked), "hot", enforce_other_cap=True)

    # 按实际常规入选量复核「其他灵感」严格不超过可配置比例上限（默认 <= 20%）
    picked_main = [c for c in picked if not _is_other_inspiration_only(c)]
    picked_other = [c for c in picked if _is_other_inspiration_only(c)]
    allowed_other_actual = _max_other_allowed_for_main(len(picked_main), max_other, other_max_pct)
    if len(picked_other) > allowed_other_actual:
        ranked_other = sorted(
            picked_other,
            key=lambda x: (
                int(x.get("_effMatch") or 0) * 2 + int(x.get("_effTut") or 0) * 2,
                int(x.get("_effViral") or 0),
                int(x.get("likes") or 0),
            ),
            reverse=True,
        )
        keep_other_ids = {id(x) for x in ranked_other[:allowed_other_actual]}
        kept_reduced: list[dict[str, Any]] = []
        for cand in picked:
            if _is_other_inspiration_only(cand) and id(cand) not in keep_other_ids:
                picked_ids.discard(id(cand))
            else:
                kept_reduced.append(cand)
        picked = kept_reduced
        other_insp_count = len(keep_other_ids)
        non_other_rem = [c for c in dark_sorted if id(c) not in picked_ids and not _is_other_inspiration_only(c)]
        for cand in non_other_rem:
            if len(picked) >= effective_keep:
                break
            cand["aiCurationSlot"] = "dark_horse"
            picked.append(cand)
            picked_ids.add(id(cand))
        final_main_cnt = sum(1 for c in picked if not _is_other_inspiration_only(c))
        final_other_cap = _max_other_allowed_for_main(final_main_cnt, max_other, other_max_pct)
        if other_insp_count < final_other_cap and len(picked) < effective_keep:
            for cand in ranked_other:
                if other_insp_count >= final_other_cap or len(picked) >= effective_keep:
                    break
                if id(cand) in picked_ids:
                    continue
                picked.append(cand)
                picked_ids.add(id(cand))
                other_insp_count += 1

    for cand in qualified:
        cand.pop("_effMatch", None)
        cand.pop("_effTut", None)
        cand.pop("_effViral", None)
        cand.pop("_typeBonus", None)
        if id(cand) not in picked_ids:
            cand["aiCurationSlot"] = "filtered_out"
            filtered_out.append(cand)

    final_kept = [*deal_green_lane, *picked]
    if callable(log_fn):
        log_fn(
            f"🎯 [AI 精筛排序完成] 候选 {len(items)} 条 -> 入选 {len(final_kept)} 条"
            f"（商单匹配 {len(deal_green_lane)} · 高热位 {sum(1 for x in picked if x.get('aiCurationSlot') == 'hot')} · "
            f"黑马位 {sum(1 for x in picked if x.get('aiCurationSlot') == 'dark_horse')} · 淘汰 {len(filtered_out)} 条）"
        )
    return final_kept, filtered_out


def sanitize_huangbai_wording(text: str) -> str:
    if not isinstance(text, str) or not text:
        return ""
    return (
        text.replace("接得住", "完全搞得定")
        .replace("不会串", "一直保持一致")
        .strip()
    )


_TRAILING_TITLE_NOISE_ONLY_RE = re.compile(
    r"^(?:查看翻译|See\s+translation|Translate\s+post|展开全文|展开|收起|…\s*更多|\.\.\.\s*more)$",
    re.IGNORECASE,
)
_TRAILING_TITLE_NOISE_SUFFIX_RE = re.compile(
    r"(?:(?<=[^\u4e00-\u9fff])(?:查看翻译|展开全文)|(?<=[^A-Za-z])(?:See\s+translation|Translate\s+post)|…\s*更多|\.\.\.\s*more)\s*$",
    re.IGNORECASE,
)


def clean_title_noise(raw_title: str) -> str:
    if not isinstance(raw_title, str):
        return ""
    s = sanitize_huangbai_wording(raw_title)
    s = re.sub(r"[\u200b-\u200d\ufeff]", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    for _ in range(6):
        if not s:
            break
        if _TRAILING_TITLE_NOISE_ONLY_RE.fullmatch(s):
            return ""
        nxt = _TRAILING_TITLE_NOISE_SUFFIX_RE.sub("", s).strip()
        if nxt == s:
            break
        s = nxt
    return s


def has_meaningful_chinese_title(raw_title: str) -> bool:
    clean = clean_title_noise(raw_title)
    if not clean:
        return False
    if re.fullmatch(
        r"(?:小红书|抖音|哔哩哔哩|bilibili|快手|视频号|YouTube|Instagram|TikTok)(?:App)?",
        clean,
        flags=re.IGNORECASE,
    ):
        return False
    if re.fullmatch(r"[^【】\s]{1,40}的作品", clean):
        return False
    if re.fullmatch(r"(?:Video|Reel|Post)\s+by\s+@?[\w.-]+", clean, flags=re.IGNORECASE):
        return False
    han_cnt = len(HAN_RE.findall(clean))
    if han_cnt == 0:
        return False
    latin_cnt = len(LATIN_RE.findall(clean))
    if han_cnt <= 3 and latin_cnt >= 18:
        return False
    return True


def extract_hashtags(text: str, extra: list[str] | None = None) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in extra or []:
        t = str(raw or "").strip().lstrip("#").replace("[话题]", "").strip()
        if t and len(t) <= 40 and t.lower() not in seen:
            seen.add(t.lower())
            out.append(f"#{t}")
    for m in HASHTAG_RE.finditer(text or ""):
        t = m.group(1).strip().replace("[话题]", "").strip()
        if t and len(t) <= 40 and t.lower() not in seen:
            seen.add(t.lower())
            out.append(f"#{t}")
    return out[:20]


def detect_local_proxy() -> str:
    env_p = (os.environ.get("VF_OVERSEAS_PROXY") or os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY") or "").strip()
    if env_p:
        return env_p
    for port in (7890, 7897, 7891, 6152, 1087):
        s = socket.socket()
        s.settimeout(0.25)
        try:
            if s.connect_ex(("127.0.0.1", port)) == 0:
                return f"http://127.0.0.1:{port}"
        except Exception:
            pass
        finally:
            s.close()
    return ""


def resolve_gemini_api_key() -> str:
    for key_name in ("VF_GEMINI_API_KEY", "GEMINI_API_KEY"):
        val = os.environ.get(key_name, "").strip().strip('"').strip("'")
        if val:
            return val
    worker_env = Path.home() / ".config" / "vf-macmini-worker" / "worker.env"
    if worker_env.is_file():
        try:
            for line in worker_env.read_text(encoding="utf-8", errors="ignore").splitlines():
                s = line.strip()
                if s.startswith("export "):
                    s = s[7:].strip()
                if s.startswith(("VF_GEMINI_API_KEY=", "GEMINI_API_KEY=")):
                    val = s.split("=", 1)[1].strip().strip('"').strip("'")
                    if val:
                        return val
        except Exception:
            pass
    return ""


def _resolve_bin(name: str, extra_paths: list[str]) -> str:
    for p in extra_paths:
        if p and Path(p).is_file() and os.access(p, os.X_OK):
            return p
    found = shutil.which(name)
    return found or ""


def resolve_ytdlp_bin() -> str:
    return _resolve_bin(
        "yt-dlp",
        [
            str(Path.home() / "orca/projects/Home/topic-reference-kb/.venv/bin/yt-dlp"),
            str(Path.home() / ".local/bin/yt-dlp"),
            "/opt/homebrew/bin/yt-dlp",
            "/usr/local/bin/yt-dlp",
            "/usr/bin/yt-dlp",
        ],
    )


def resolve_ffmpeg_bin() -> str:
    return _resolve_bin(
        "ffmpeg",
        [
            "/opt/homebrew/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/usr/bin/ffmpeg",
        ],
    )


def resolve_ffprobe_bin() -> str:
    return _resolve_bin(
        "ffprobe",
        [
            "/opt/homebrew/bin/ffprobe",
            "/usr/local/bin/ffprobe",
            "/usr/bin/ffprobe",
        ],
    )


def normalize_douyin_modal_url(raw_url: str) -> str:
    s = (raw_url or "").strip()
    if not s.startswith(("http://", "https://")):
        return s
    try:
        parsed = urllib.parse.urlparse(s)
        host = (parsed.hostname or "").lower()
        if (host == "douyin.com" or host.endswith(".douyin.com") or host == "iesdouyin.com" or host.endswith(".iesdouyin.com")) and not re.search(
            r"/(?:video|note)/\d+(?:/|$)", parsed.path or ""
        ):
            qs = urllib.parse.parse_qs(parsed.query or "")
            modal_vals = qs.get("modal_id") or []
            modal_id = (modal_vals[0] if modal_vals else "").strip()
            if re.fullmatch(r"\d{15,21}", modal_id):
                return f"https://www.douyin.com/video/{modal_id}"
    except Exception:
        pass
    return s


def compress_image_bytes_to_jpeg_data_url(
    raw_bytes: bytes,
    max_dim: int = 540,
    quality: int = 68,
    max_bytes: int = 135_000,
) -> str:
    if not raw_bytes or len(raw_bytes) < 256:
        return ""
    sips_steps = [(max_dim, quality), (440, min(quality, 56)), (360, min(quality, 46)), (280, min(quality, 38))]
    ffmpeg_steps = [(max_dim, "5"), (400, "8"), (300, "11")]
    with tempfile.TemporaryDirectory(prefix="vf_img_") as td:
        src = Path(td) / "in.img"
        out = Path(td) / "out.jpg"
        src.write_bytes(raw_bytes)
        if Path("/usr/bin/sips").is_file():
            for step_dim, step_q in sips_steps:
                try:
                    if out.exists():
                        out.unlink()
                    proc = subprocess.run(
                        [
                            "/usr/bin/sips",
                            "-Z",
                            str(step_dim),
                            "-s",
                            "format",
                            "jpeg",
                            "-s",
                            "formatOptions",
                            str(step_q),
                            str(src),
                            "--out",
                            str(out),
                        ],
                        capture_output=True,
                        timeout=8,
                    )
                    if proc.returncode == 0 and out.is_file() and 300 <= out.stat().st_size <= max_bytes:
                        return "data:image/jpeg;base64," + base64.b64encode(out.read_bytes()).decode("ascii")
                except Exception:
                    continue
        ffmpeg_bin = resolve_ffmpeg_bin()
        if ffmpeg_bin:
            for step_dim, step_qv in ffmpeg_steps:
                try:
                    if out.exists():
                        out.unlink()
                    proc = subprocess.run(
                        [
                            ffmpeg_bin,
                            "-y",
                            "-v",
                            "error",
                            "-i",
                            str(src),
                            "-vf",
                            f"scale='min({step_dim},iw)':'min({step_dim},ih)':force_original_aspect_ratio=decrease",
                            "-frames:v",
                            "1",
                            "-q:v",
                            step_qv,
                            str(out),
                        ],
                        capture_output=True,
                        timeout=10,
                    )
                    if proc.returncode == 0 and out.is_file() and 300 <= out.stat().st_size <= max_bytes:
                        return "data:image/jpeg;base64," + base64.b64encode(out.read_bytes()).decode("ascii")
                except Exception:
                    continue
    if raw_bytes[:3] == b"\xff\xd8\xff" and len(raw_bytes) <= max_bytes:
        return "data:image/jpeg;base64," + base64.b64encode(raw_bytes).decode("ascii")
    return ""


def download_image_as_data_url(image_url: str, platform: str = "", proxy_url: str = "") -> str:
    u = (image_url or "").strip()
    if u.startswith("//"):
        u = "https:" + u
    if u.startswith("data:image/"):
        return u if len(u) <= 220_000 else ""
    if not u.startswith(("http://", "https://")):
        return ""
    if u.startswith("http://") and any(d in u for d in ("hdslb.com", "xhscdn.com", "douyinpic.com", "byteimg.com")):
        u = "https://" + u[len("http://") :]
    referer_map = {
        "x": "https://x.com/",
        "tiktok": "https://www.tiktok.com/",
        "instagram": "https://www.instagram.com/",
        "bilibili": "https://www.bilibili.com/",
        "xiaohongshu": "https://www.xiaohongshu.com/",
        "douyin": "https://www.douyin.com/",
        "youtube": "https://www.youtube.com/",
        "github": "https://github.com/",
        "hellogithub": "https://hellogithub.com/",
    }
    headers = {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Referer": referer_map.get((platform or "").lower(), "https://www.bilibili.com/"),
    }
    eff_proxy = proxy_url or detect_local_proxy()
    prefer_proxy = (platform or "").lower() in OVERSEAS_PLATFORMS or any(
        h in u.lower() for h in ("twimg.com", "cdninstagram.com", "fbcdn.net", "tiktokcdn", "ytimg.com", "githubassets.com", "githubusercontent.com")
    )
    openers: list[urllib.request.OpenerDirector] = []
    if eff_proxy and prefer_proxy:
        openers.append(urllib.request.build_opener(urllib.request.ProxyHandler({"http": eff_proxy, "https": eff_proxy})))
        openers.append(urllib.request.build_opener(urllib.request.ProxyHandler({})))
    else:
        openers.append(urllib.request.build_opener(urllib.request.ProxyHandler({})))
        if eff_proxy:
            openers.append(urllib.request.build_opener(urllib.request.ProxyHandler({"http": eff_proxy, "https": eff_proxy})))

    for opener in openers:
        try:
            req = urllib.request.Request(u, headers=headers)
            with opener.open(req, timeout=10) as resp:
                raw = resp.read(3 * 1024 * 1024)
            cov = compress_image_bytes_to_jpeg_data_url(raw)
            if cov:
                return cov
        except Exception:
            continue
    return ""


def _parse_data_url_base64(data_url: str) -> str:
    if not isinstance(data_url, str) or not data_url.startswith("data:image/"):
        return ""
    parts = data_url.split(";base64,", 1)
    return parts[1].strip() if len(parts) == 2 else ""


def _try_fetch_douyin_share_page_cover(clean_url: str, proxy_url: str = "") -> dict[str, Any]:
    m = re.search(r"/(?:video|note)/(\d{15,21})", clean_url)
    if not m:
        return {}
    vid = m.group(1)
    share_url = f"https://www.iesdouyin.com/share/video/{vid}/"
    headers = {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        "Referer": "https://www.douyin.com/",
    }
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        req = urllib.request.Request(share_url, headers=headers)
        with opener.open(req, timeout=8) as resp:
            html = resp.read(1024 * 1024).decode("utf-8", errors="ignore")
        router_m = re.search(r"window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*</script>", html)
        out: dict[str, Any] = {}
        if router_m:
            data = json.loads(router_m.group(1))
            loader = data.get("loaderData") or {}
            item_info = None
            for val in loader.values():
                if isinstance(val, dict):
                    res_list = ((val.get("videoInfoRes") or {}).get("item_list")) or []
                    if res_list and isinstance(res_list[0], dict):
                        item_info = res_list[0]
                        break
            if item_info:
                desc = str(item_info.get("desc") or "").strip()
                author_nick = str(((item_info.get("author") or {}).get("nickname")) or "").strip()
                if desc:
                    out["fetchedTitle"] = desc.splitlines()[0].strip()[:200]
                    out["fetchedDescription"] = desc[:1000]
                if author_nick:
                    out["fetchedAuthor"] = author_nick
                vid_obj = item_info.get("video") or {}
                dur_ms = vid_obj.get("duration")
                if isinstance(dur_ms, (int, float)) and dur_ms > 0:
                    out["duration"] = int(round(dur_ms / 1000.0)) if dur_ms > 1000 else int(round(dur_ms))
                for cov_key in ("origin_cover", "cover", "dynamic_cover"):
                    url_list = ((vid_obj.get(cov_key) or {}).get("url_list")) or []
                    for cu in url_list:
                        if isinstance(cu, str) and cu.startswith(("http://", "https://")):
                            d_url = download_image_as_data_url(cu, "douyin", proxy_url)
                            if d_url:
                                out["coverDataUrl"] = d_url
                                return out
        og_m = re.search(r'<meta\s+(?:property|name)=["\']og:image["\']\s+content=["\'](https?://[^"\']+)["\']', html, re.IGNORECASE)
        if og_m:
            d_url = download_image_as_data_url(og_m.group(1), "douyin", proxy_url)
            if d_url:
                out["coverDataUrl"] = d_url
        return out
    except Exception:
        return {}


EGO_COVER_BACKFILL_SPACE = "vf-cover-backfill"

_AUTO_RECOVERY_FIELDS = (
    "autoRecovered",
    "recoveredAt",
    "recoveredFromBlockedAt",
    "recoveredKeyword",
    "recoveredReason",
    "verifiedAt",
)


def _resolve_xhs_slot_state_file() -> Path:
    custom = os.environ.get("VF_XHS_SLOT_STATE_FILE", "").strip()
    return Path(custom) if custom else (Path.home() / ".vf-xhs-accounts-state.json")


def _resolve_platform_state_file() -> Path:
    custom = os.environ.get("VF_PLATFORM_STATE_FILE", "").strip()
    return Path(custom) if custom else (Path.home() / ".vf-platform-accounts-state.json")


def _resolve_browser_lock_path() -> Path:
    custom = os.environ.get("VF_BROWSER_LOCK_FILE", "").strip()
    return Path(custom) if custom else (Path.home() / ".vf-macmini-browser.lock")


def _locked_update_state_json_file(target_file: Path, mutator_fn) -> None:
    target_file.parent.mkdir(parents=True, exist_ok=True)
    lock_path = Path(str(target_file) + ".lock")
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        cur: dict[str, Any] = {}
        if target_file.is_file():
            try:
                loaded = json.loads(target_file.read_text(encoding="utf-8", errors="ignore") or "{}")
                if isinstance(loaded, dict):
                    cur = loaded
            except Exception:
                cur = {}
        updated = mutator_fn(cur)
        if isinstance(updated, dict):
            tmp_f = target_file.parent / f".{target_file.name}.{os.getpid()}.{threading.get_ident()}.tmp"
            tfd = os.open(str(tmp_f), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(tfd, "w", encoding="utf-8") as wf:
                wf.write(json.dumps(updated, ensure_ascii=False))
            os.replace(str(tmp_f), str(target_file))
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except Exception:
            pass
        try:
            os.close(fd)
        except Exception:
            pass


def _strip_auto_recovery_fields(obj: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in obj.items() if k not in _AUTO_RECOVERY_FIELDS}


def _record_ego_recovery_blocked(plat: str, slot_name: str, reason: str = "Ego Lite 封面补抓检测到登录或安全验证") -> None:
    try:
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        eff_slot = "xhs-backup" if slot_name == "xhs-backup" else "default"
        if plat == "xiaohongshu":
            xhs_file = _resolve_xhs_slot_state_file()

            def _mut_xhs(cur: dict[str, Any]) -> dict[str, Any]:
                slots = cur.get("slots") if isinstance(cur.get("slots"), dict) else {}
                prev_raw = slots.get(eff_slot) if isinstance(slots.get(eff_slot), dict) else {}
                prev = _strip_auto_recovery_fields(prev_raw)
                slots[eff_slot] = {**prev, "status": "blocked", "reason": reason, "blockedAt": now_iso}
                cur["slots"] = slots
                return cur

            _locked_update_state_json_file(xhs_file, _mut_xhs)
        elif plat == "douyin":
            plat_file = _resolve_platform_state_file()

            def _mut_plat(cur: dict[str, Any]) -> dict[str, Any]:
                prev_raw = cur.get("douyin") if isinstance(cur.get("douyin"), dict) else {}
                prev = _strip_auto_recovery_fields(prev_raw)
                cur["douyin"] = {**prev, "status": "blocked", "slot": eff_slot, "reason": reason, "blockedAt": now_iso}
                return cur

            _locked_update_state_json_file(plat_file, _mut_plat)
    except Exception:
        pass


def _is_platform_healthy_for_ego_recovery(plat: str) -> tuple[bool, str]:
    backup_srv_name = (
        os.environ.get("VF_EGO_SERVER_NAME", "").strip()
        or os.environ.get("VF_EGO_BACKUP_SERVER_NAME", "").strip()
        or "xhs-backup"
    )
    if plat == "xiaohongshu":
        xhs_file = _resolve_xhs_slot_state_file()
        slot_order = ["default", "xhs-backup"]
        if xhs_file.is_file():
            try:
                raw = json.loads(xhs_file.read_text(encoding="utf-8", errors="ignore") or "{}")
                slots = (raw.get("slots") if isinstance(raw.get("slots"), dict) else raw) if isinstance(raw, dict) else {}
                healthy_slots = [
                    sl
                    for sl in slot_order
                    if not (isinstance(slots.get(sl), dict) and slots[sl].get("status") in ("blocked", "pending_verify", "offline"))
                ]
                if not healthy_slots:
                    return False, ""
                return True, (backup_srv_name if healthy_slots[0] == "xhs-backup" else "")
            except Exception:
                pass
        return True, ""
    if plat == "douyin":
        plat_file = _resolve_platform_state_file()
        if plat_file.is_file():
            try:
                st = json.loads(plat_file.read_text(encoding="utf-8", errors="ignore") or "{}")
                dy_st = st.get("douyin") if isinstance(st, dict) and isinstance(st.get("douyin"), dict) else {}
                if dy_st.get("status") in ("blocked", "pending_verify", "offline"):
                    return False, ""
            except Exception:
                pass
        return True, ""
    return False, ""


def recover_cover_via_egolite(
    item: dict[str, Any],
    proxy_url: str = "",
    log_fn=None,
) -> dict[str, Any]:
    """当常规接口/yt-dlp 无法获取小红书无 token 或抖音封面时，通过本机 Ego Lite 临时任务空间低频补抓封面并强制关闭空间。"""
    if os.environ.get("VF_DISABLE_EGO_COVER_RECOVERY") == "1":
        return {}
    plat = str(item.get("platform") or item.get("sourcePlatform") or "").lower().strip()
    if plat not in ("xiaohongshu", "douyin"):
        return {}
    ego_bin = _resolve_bin("ego-browser", [str(Path.home() / ".local" / "bin" / "ego-browser"), "/usr/local/bin/ego-browser"])
    if not ego_bin:
        return {}
    healthy, ego_srv = _is_platform_healthy_for_ego_recovery(plat)
    if not healthy:
        return {"blocked": True, "platform": plat}

    raw_url = normalize_douyin_modal_url(str(item.get("resolvedUrl") or item.get("url") or "").strip())
    source_post_id = str(item.get("sourcePostId") or "").strip()
    post_id = str(item.get("postId") or "").strip()
    if not post_id and ":" in source_post_id:
        post_id = source_post_id.split(":", 1)[1].strip()
    if not post_id:
        m_xhs = re.search(r"/(?:explore|discovery/item|search_result)/([0-9a-f]{24})", raw_url, re.IGNORECASE)
        m_dy = re.search(r"/(?:video|note)/(\d{15,21})", raw_url)
        post_id = (m_xhs.group(1).lower() if m_xhs else (m_dy.group(1) if m_dy else ""))

    title_clean = clean_title_noise(str(item.get("title") or "")).strip()
    author_clean = str(item.get("author") or item.get("sourceAuthor") or "").strip().lstrip("@")
    if plat == "xiaohongshu" and not title_clean:
        return {}
    if plat == "douyin" and not re.fullmatch(r"\d{15,21}", post_id):
        return {}

    lock_path = _resolve_browser_lock_path()
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        lock_fp = open(lock_path, "a+", encoding="utf-8")
    except Exception:
        return {"skipped": "lock_open_failed"}

    try:
        try:
            fcntl.flock(lock_fp.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return {"skipped": "browser_locked"}

        cfg = {
            "space": EGO_COVER_BACKFILL_SPACE,
            "platform": plat,
            "postId": post_id,
            "url": f"https://www.douyin.com/video/{post_id}" if plat == "douyin" else raw_url,
            "title": title_clean[:60],
            "author": author_clean[:40],
        }

        ego_js = r"""
(async () => {
  const cfg = __CFG__;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const spaces = await listTaskSpaces();
  if (spaces.some(s => s && typeof s.name === "string" && s.name !== cfg.space && s.name.startsWith("vf-"))) {
    console.log("EGOCOVER:" + JSON.stringify({ skipped: "active_vf_space" }));
    return;
  }
  const existing = spaces.find(s => s && s.name === cfg.space);
  if (existing && existing.ownership === "user") {
    console.log("EGOCOVER:" + JSON.stringify({ skipped: "user_owned_space" }));
    return;
  }
  const task = existing ? await useTaskSpace(cfg.space) : await createTaskSpace(cfg.space);
  let out = { ok: false };
  try {
    const page = task.page("cov1");
    if (cfg.platform === "douyin") {
      await page.goto(cfg.url);
      await sleep(2600);
      out = await page.evaluate(() => {
        const bodyTxt = (document.body?.innerText || "").slice(0, 900);
        if (
          /验证码|安全验证/.test(document.title || "") ||
          !!document.querySelector("#captcha_container, .captcha_verify_container, [id*='captcha' i], iframe[src*='captcha' i], iframe[src*='verify' i]") ||
          /请完成下列验证|拖动完成上方拼图|安全验证|访问太频繁/.test(bodyTxt)
        ) {
          return { blocked: true };
        }
        const norm = u => {
          const s = String(u || "").trim();
          if (!s || s.startsWith("data:image/svg")) return "";
          return s.startsWith("//") ? "https:" + s : s;
        };
        const vid = document.querySelector("video");
        if (vid && vid.poster) {
          const p = norm(vid.poster);
          if (p.startsWith("http")) return { ok: true, coverUrl: p };
        }
        if (vid && vid.videoWidth >= 120 && vid.videoHeight >= 120 && vid.readyState >= 2) {
          try {
            const scale = Math.min(1, 520 / Math.max(vid.videoWidth, vid.videoHeight));
            const cv = document.createElement("canvas");
            cv.width = Math.max(64, Math.round(vid.videoWidth * scale));
            cv.height = Math.max(64, Math.round(vid.videoHeight * scale));
            cv.getContext("2d").drawImage(vid, 0, 0, cv.width, cv.height);
            const dUrl = cv.toDataURL("image/jpeg", 0.72);
            if (dUrl && dUrl.length > 800) return { ok: true, coverDataUrl: dUrl };
          } catch {}
        }
        const og = document.querySelector("meta[property='og:image'], meta[name='og:image']")?.content || "";
        if (norm(og).startsWith("http")) return { ok: true, coverUrl: norm(og) };
        const bgImgs = [...document.querySelectorAll("[class*='poster' i] img, [class*='cover' i] img, xg-poster")];
        for (const el of bgImgs) {
          const u = norm(el.currentSrc || el.src || "");
          if (u.startsWith("http")) return { ok: true, coverUrl: u };
          const bg = el.style?.backgroundImage || getComputedStyle(el).backgroundImage || "";
          const m = bg.match(/url\(["']?([^"')]+)["']?\)/i);
          if (m && norm(m[1]).startsWith("http")) return { ok: true, coverUrl: norm(m[1]) };
        }
        return { ok: false };
      });
    } else if (cfg.platform === "xiaohongshu") {
      const kw = [cfg.title, cfg.author].filter(Boolean).join(" ").slice(0, 56);
      await page.goto("https://www.xiaohongshu.com/search_result?keyword=" + encodeURIComponent(kw) + "&source=web_search_result_notes");
      await sleep(2800);
      out = await page.evaluate(target => {
        const bodyTxt = (document.body?.innerText || "").slice(0, 900);
        if (
          !/\/search_result/i.test(location.pathname || "") ||
          /安全验证/.test(document.title || "") ||
          !!document.querySelector(".login-container, .captcha-container, [class*='captcha' i], iframe[src*='captcha' i]") ||
          /扫码验证身份|为保护账号安全/.test(bodyTxt)
        ) {
          return { blocked: true };
        }
        const norm = u => {
          const s = String(u || "").trim();
          if (!s || s.startsWith("data:image/svg")) return "";
          return s.startsWith("//") ? "https:" + s : s;
        };
        const normTxt = s => String(s || "").toLowerCase().replace(/\s+/g, "");
        const wantId = /^[0-9a-f]{24}$/i.test(String(target.postId || "")) ? String(target.postId).toLowerCase() : "";
        const wantTitle = normTxt(target.title).slice(0, 24);
        const wantAuthor = normTxt(target.author);
        const secs = [...document.querySelectorAll("section.note-item")];
        let matched = null;
        for (const sec of secs) {
          const href = sec.querySelector("a.cover, a[href*='/search_result/'], a[href*='/explore/']")?.href || "";
          const cardId = (href.match(/\/(?:explore|discovery\/item|search_result)\/([0-9a-f]{24})/i)?.[1] || "").toLowerCase();
          if (wantId) {
            // 已知明确 24 位笔记 ID 时，只允许严格 ID 一致命中，绝不模糊匹配其他作品防串图
            if (cardId === wantId) {
              matched = { sec, href };
              break;
            }
            continue;
          }
          const t = normTxt(sec.querySelector("a.title span, .title")?.innerText || "");
          const a = normTxt(sec.querySelector(".author .name, .name")?.innerText || "");
          if (wantTitle.length >= 10 && t && t.includes(wantTitle) && wantAuthor && a && a === wantAuthor) {
            matched = { sec, href };
            break;
          }
        }
        if (!matched) return { ok: false };
        const isAvatar = im =>
          !im ||
          !!im.closest(".author, .author-wrapper, .user-info, .footer") ||
          /avatar|profile|icon|emoji/i.test(`${im.className || ""} ${im.alt || ""} ${im.src || ""}`) ||
          ((im.width > 0 && im.width <= 64) || (im.height > 0 && im.height <= 64));
        const img = [matched.sec.querySelector("a.cover img"), ...matched.sec.querySelectorAll("img")].find(im => im && !isAvatar(im));
        const coverUrl = norm(img?.currentSrc || img?.src || img?.dataset?.src || img?.getAttribute("data-src") || img?.getAttribute("src") || "");
        let resolvedUrl = matched.href || "";
        if (resolvedUrl.includes("/search_result/")) {
          resolvedUrl = resolvedUrl.replace("/search_result/", "/explore/");
        }
        return { ok: Boolean(coverUrl), coverUrl, resolvedUrl };
      }, cfg);
    }
  } finally {
    const fin = await task.finish({ keep: [] }).catch(() => ({ closedSpace: false }));
    out.closedSpace = Boolean(fin && fin.closedSpace);
  }
  console.log("EGOCOVER:" + JSON.stringify(out));
})();
""".replace("__CFG__", json.dumps(cfg, ensure_ascii=False))

        cmd = [ego_bin]
        if ego_srv:
            cmd.append(f"--ego-server-name={ego_srv}")
        cmd.append("nodejs")
        try:
            proc = subprocess.run(cmd, input=ego_js, capture_output=True, text=True, encoding="utf-8", timeout=45)
            parsed: dict[str, Any] = {}
            for line in reversed(((proc.stdout or "") + "\n" + (proc.stderr or "")).splitlines()):
                s = line.strip()
                if s.startswith("EGOCOVER:"):
                    parsed = json.loads(s[len("EGOCOVER:") :])
                    break
            if not parsed:
                return {}
            if parsed.get("skipped"):
                return {"skipped": str(parsed["skipped"])}
            if parsed.get("blocked"):
                slot_used = "xhs-backup" if ego_srv else "default"
                _record_ego_recovery_blocked(plat, slot_used)
                if callable(log_fn):
                    log_fn(f"🛑 [Ego Lite 封面补抓触发风控熔断] {plat}:{slot_used}，已 0 重试停止该平台补抓")
                return {"blocked": True, "platform": plat}
            if not parsed.get("ok"):
                return {}
            cov_data = str(parsed.get("coverDataUrl") or "").strip()
            if cov_data.startswith("data:image/"):
                raw_b64 = _parse_data_url_base64(cov_data)
                if raw_b64:
                    compressed = compress_image_bytes_to_jpeg_data_url(base64.b64decode(raw_b64))
                    cov_data = compressed or cov_data
            elif parsed.get("coverUrl"):
                cov_data = download_image_as_data_url(str(parsed["coverUrl"]), plat, proxy_url)
            if not cov_data.startswith("data:image/"):
                return {}
            res_out: dict[str, Any] = {"coverDataUrl": cov_data}
            res_u = str(parsed.get("resolvedUrl") or "").strip()
            if res_u.startswith("https://") and "xsec_token=" in res_u:
                res_out["resolvedUrl"] = res_u
            if callable(log_fn):
                log_fn(f"🖼️ [Ego Lite 封面补抓成功] {source_post_id or raw_url} (spaceClosed={parsed.get('closedSpace')})")
            return res_out
        except Exception:
            return {}
    finally:
        try:
            fcntl.flock(lock_fp.fileno(), fcntl.LOCK_UN)
        except Exception:
            pass
        try:
            lock_fp.close()
        except Exception:
            pass


def extract_media_cover_and_frames(
    url: str,
    platform: str = "",
    existing_cover: str = "",
    need_cover: bool = True,
    need_frames: bool = True,
    proxy_url: str = "",
) -> dict[str, Any]:
    """安全提取封面 DataURL、4 张代表帧 base64、时长与原帖补充文案；临时文件退出即删。"""
    plat = (platform or "").lower().strip()
    clean_url = normalize_douyin_modal_url((url or "").strip())
    eff_proxy = proxy_url or detect_local_proxy()

    cover_data_url = ""
    if isinstance(existing_cover, str):
        ec = existing_cover.strip()
        if ec.startswith("//"):
            ec = "https:" + ec
        if ec.startswith("data:image/"):
            cover_data_url = ec
        elif ec.startswith(("http://", "https://")):
            cover_data_url = download_image_as_data_url(ec, plat, eff_proxy)

    result: dict[str, Any] = {
        "coverDataUrl": cover_data_url,
        "framesBase64": [],
        "duration": None,
        "fetchedTitle": "",
        "fetchedDescription": "",
        "fetchedAuthor": "",
    }
    if not clean_url.startswith(("http://", "https://")):
        return result
    if plat in ("github", "hellogithub") or any(h in clean_url.lower() for h in ("github.com/", "hellogithub.com/")):
        if need_cover and not result["coverDataUrl"]:
            gh_m = re.search(r"(?:github\.com|hellogithub\.com/repository)/([^/#?]+/[^/#?]+)", clean_url, re.I)
            if gh_m:
                clean_slug = re.sub(r"\.git$", "", gh_m.group(1).rstrip("/"), flags=re.I).rstrip("/")
                og_u = f"https://opengraph.githubassets.com/1/{clean_slug}"
                result["coverDataUrl"] = download_image_as_data_url(og_u, "github", eff_proxy)
        return result
    if plat == "xiaohongshu" and "xsec_token=" not in clean_url:
        return result
    if not need_frames and (not need_cover or bool(result["coverDataUrl"])):
        return result

    ytdlp_bin = resolve_ytdlp_bin()
    ffmpeg_bin = resolve_ffmpeg_bin()
    ffprobe_bin = resolve_ffprobe_bin()
    use_proxy = eff_proxy if plat in OVERSEAS_PLATFORMS else ""

    # B站优先调轻量公开接口秒拿高清封面与简介，无需等待整片下载即可保全封面
    if plat == "bilibili" and (not result["coverDataUrl"] or not result["fetchedDescription"]):
        bvid_m = re.search(r"/video/(BV[A-Za-z0-9]{10})", clean_url)
        if bvid_m:
            try:
                api_u = f"https://api.bilibili.com/x/web-interface/view?bvid={bvid_m.group(1)}"
                req = urllib.request.Request(
                    api_u,
                    headers={
                        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
                        "Referer": "https://www.bilibili.com/",
                    },
                )
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                with opener.open(req, timeout=8) as resp:
                    b_info = (json.loads(resp.read().decode("utf-8", errors="ignore")) or {}).get("data") or {}
                if b_info:
                    result["fetchedTitle"] = str(b_info.get("title") or "").strip()
                    result["fetchedDescription"] = str(b_info.get("desc") or "").strip()
                    result["fetchedAuthor"] = str((b_info.get("owner") or {}).get("name") or "").strip()
                    if isinstance(b_info.get("duration"), (int, float)) and b_info["duration"] > 0:
                        result["duration"] = int(round(b_info["duration"]))
                    pic_u = str(b_info.get("pic") or "").strip()
                    if pic_u and not result["coverDataUrl"]:
                        result["coverDataUrl"] = download_image_as_data_url(pic_u, "bilibili", eff_proxy)
            except Exception:
                pass

    if plat == "douyin" and (not result["coverDataUrl"] or not result["fetchedDescription"]):
        dy_share = _try_fetch_douyin_share_page_cover(clean_url, eff_proxy)
        if dy_share.get("coverDataUrl") and not result["coverDataUrl"]:
            result["coverDataUrl"] = dy_share["coverDataUrl"]
        for k in ("fetchedTitle", "fetchedDescription", "fetchedAuthor", "duration"):
            if dy_share.get(k) and not result.get(k):
                result[k] = dy_share[k]

    if not need_frames and (not need_cover or bool(result["coverDataUrl"])):
        return result

    if not ytdlp_bin:
        return result

    with tempfile.TemporaryDirectory(prefix="vf_ai_media_") as td:
        td_path = Path(td)
        proxy_args = ["--proxy", use_proxy] if use_proxy else []

        # 1) 先用 --dump-single-json 快速拿元数据与原站缩略图（避免大视频超时导致连封面都没拿到）
        try:
            meta_proc = subprocess.run(
                [
                    ytdlp_bin,
                    "--no-playlist",
                    "--no-warnings",
                    "--socket-timeout",
                    "10",
                    *proxy_args,
                    "--dump-single-json",
                    "--no-download",
                    clean_url,
                ],
                capture_output=True,
                text=True,
                timeout=18,
            )
            if meta_proc.returncode == 0 and meta_proc.stdout.strip():
                info = json.loads(meta_proc.stdout.splitlines()[-1])
                if not result["fetchedTitle"]:
                    result["fetchedTitle"] = str(info.get("title") or "").strip()
                if not result["fetchedDescription"]:
                    result["fetchedDescription"] = str(info.get("description") or "").strip()
                if not result["fetchedAuthor"]:
                    result["fetchedAuthor"] = str(info.get("uploader") or info.get("channel") or "").strip()
                dur = info.get("duration")
                if isinstance(dur, (int, float)) and dur > 0 and not result["duration"]:
                    result["duration"] = int(round(dur))
                thumb_u = str(info.get("thumbnail") or "").strip()
                if thumb_u and not result["coverDataUrl"]:
                    result["coverDataUrl"] = download_image_as_data_url(thumb_u, plat, eff_proxy)
        except Exception:
            pass

        if not need_frames and (not need_cover or bool(result["coverDataUrl"])):
            return result

        # 2) 下载低分辨率短片抽 4 张代表帧（若仍无封面则用首帧兜底），结束后自动销毁临时目录
        if ffmpeg_bin and (need_frames or not result["coverDataUrl"]):
            out_tpl = str(td_path / "vid.%(ext)s")
            try:
                dl_proc = subprocess.run(
                    [
                        ytdlp_bin,
                        "--no-playlist",
                        "--no-warnings",
                        "--socket-timeout",
                        "12",
                        "--max-filesize",
                        "60M",
                        *proxy_args,
                        "-f",
                        "best[height<=720][ext=mp4]/bestvideo[height<=720]+bestaudio/best[height<=720]/best",
                        "--merge-output-format",
                        "mp4",
                        "-o",
                        out_tpl,
                        clean_url,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=32,
                )
                vfiles = [
                    p
                    for p in td_path.glob("vid.*")
                    if p.is_file() and not p.name.endswith((".part", ".ytdl", ".json"))
                ]
                if dl_proc.returncode == 0 and vfiles:
                    vpath = vfiles[0]
                    dur_sec = float(result["duration"] or 0)
                    if dur_sec <= 0 and ffprobe_bin:
                        try:
                            pr = subprocess.run(
                                [
                                    ffprobe_bin,
                                    "-v",
                                    "error",
                                    "-show_entries",
                                    "format=duration",
                                    "-of",
                                    "default=noprint_wrappers=1:nokey=1",
                                    str(vpath),
                                ],
                                capture_output=True,
                                text=True,
                                timeout=8,
                            )
                            dur_sec = float((pr.stdout or "0").strip() or 0)
                            if dur_sec > 0:
                                result["duration"] = int(round(dur_sec))
                        except Exception:
                            dur_sec = 0.0

                    offsets = (
                        [round(dur_sec * r, 2) for r in (0.08, 0.35, 0.65, 0.88)]
                        if dur_sec >= 3.0
                        else [0.2, 1.0, 2.0]
                    )
                    frames_b64: list[str] = []
                    first_frame_bytes: bytes = b""
                    for idx, sec in enumerate(offsets):
                        fp = td_path / f"f_{idx}.jpg"
                        subprocess.run(
                            [
                                ffmpeg_bin,
                                "-y",
                                "-v",
                                "error",
                                "-ss",
                                f"{max(0.0, sec):.2f}",
                                "-i",
                                str(vpath),
                                "-vf",
                                "scale='min(540,iw)':-2",
                                "-frames:v",
                                "1",
                                "-q:v",
                                "5",
                                str(fp),
                            ],
                            capture_output=True,
                            timeout=10,
                        )
                        if fp.is_file() and fp.stat().st_size > 400:
                            fbytes = fp.read_bytes()
                            if not first_frame_bytes:
                                first_frame_bytes = fbytes
                            d_url = compress_image_bytes_to_jpeg_data_url(fbytes, max_dim=540, quality=66, max_bytes=95_000)
                            b64 = _parse_data_url_base64(d_url)
                            if b64:
                                frames_b64.append(b64)
                    result["framesBase64"] = frames_b64[:4]
                    if not result["coverDataUrl"] and first_frame_bytes:
                        result["coverDataUrl"] = compress_image_bytes_to_jpeg_data_url(
                            first_frame_bytes, max_dim=540, quality=70, max_bytes=135_000
                        )
            except Exception:
                pass

    return result


def _parse_json_object_from_text(raw_text: str) -> dict[str, Any] | None:
    s = (raw_text or "").strip()
    if not s:
        return None
    if s.startswith("```"):
        s = re.sub(r"^```(?:json)?\s*", "", s, flags=re.IGNORECASE)
        s = re.sub(r"\s*```$", "", s)
    try:
        obj = json.loads(s)
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    m = re.search(r"\{[\s\S]*\}", s)
    if m:
        try:
            obj = json.loads(m.group(0))
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    return None


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"拒绝携密钥重定向 ({code})", headers, fp)


def call_gemini_topic_analysis(
    meta: dict[str, Any],
    images_base64: list[str],
    api_key: str = "",
    proxy_url: str = "",
    only_title: bool = False,
    curation_config: dict[str, Any] | None = None,
    active_deals: list[dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    gkey = (api_key or resolve_gemini_api_key()).strip()
    if not gkey:
        return None
    eff_proxy = proxy_url or detect_local_proxy()
    handlers: list[urllib.request.BaseHandler] = (
        [urllib.request.ProxyHandler({"http": eff_proxy, "https": eff_proxy}), _NoRedirectHandler()]
        if eff_proxy
        else [urllib.request.ProxyHandler({}), _NoRedirectHandler()]
    )
    opener = urllib.request.build_opener(*handlers)

    cur_cfg = curation_config if isinstance(curation_config, dict) else {}
    ordered_models = resolve_curation_model_chain(str(cur_cfg.get("model") or ""))

    plat = str(meta.get("platform") or "").strip()
    author = str(meta.get("author") or "").strip()
    likes = meta.get("likes")
    raw_title = clean_title_noise(str(meta.get("title") or ""))
    raw_desc = sanitize_huangbai_wording(str(meta.get("description") or meta.get("sourceDescription") or ""))
    existing_long = sanitize_huangbai_wording(str(meta.get("longDescription") or ""))
    existing_what = sanitize_huangbai_wording(str(meta.get("whatItDoes") or ""))
    existing_why = sanitize_huangbai_wording(str(meta.get("whyItsGood") or ""))

    if only_title and (existing_long or existing_what):
        system_text = (
            "你是短视频选题中台的资深中文编导。请根据已有的中文看片总结与原帖信息，提炼一句简洁、自然、一眼能看懂视频拍了什么的中文标题。"
            "严格返回 JSON：{\"title\": \"...\"}。"
            "要求：14～36 个汉字左右，直接讲清画面主体与核心看点，不带 #标签、不带多余表情符号、不带“查看翻译”，禁用“接得住”“不会串”等生硬词。"
        )
        user_text = json.dumps(
            {
                "platform": plat,
                "author": author,
                "originalTitle": raw_title[:240],
                "summary": existing_long[:600],
                "whatItDoes": existing_what[:300],
                "whyItsGood": existing_why[:300],
            },
            ensure_ascii=False,
        )
    else:
        profile_prompt = str(cur_cfg.get("profilePrompt") or "").strip()
        deals_list = [d for d in (active_deals or []) if isinstance(d, dict) and (d.get("client") or d.get("title"))]
        eff_weights = _resolve_category_weights(cur_cfg)
        high_cats = [k for k, v in eff_weights.items() if v == "high"]
        med_cats = [k for k, v in eff_weights.items() if v == "medium"]
        low_cats = [k for k, v in eff_weights.items() if v == "low"]
        eff_pct = max(0, min(100, int(cur_cfg.get("otherInspirationMaxPercent") if cur_cfg.get("otherInspirationMaxPercent") is not None else 20)))
        eff_other_min = max(1, min(5, int(cur_cfg.get("otherInspirationMinScore") if cur_cfg.get("otherInspirationMinScore") is not None else 4)))
        eff_min_match = max(1, min(5, int(cur_cfg.get("minMatchScore") if cur_cfg.get("minMatchScore") is not None else 3)))
        high_cats_hint = f"尤其当前高权重品类（{' / '.join(high_cats)}）或顶尖作品 case" if high_cats else "尤其当前重点品类或顶尖作品 case"

        curation_block = ""
        if profile_prompt:
            curation_block += f"\n\n【黄白账号选品手册（参考定位与案例标准）】\n{profile_prompt[:6000]}\n"
        curation_block += (
            "\n【当前生效结构化权重与配额配置（优先级最高：若与上方手册正文中的权重分组、比例或门槛分数存在差异，一律以本段为准）】\n"
            f"- 高权重：{'、'.join(high_cats) or '无'}\n"
            f"- 中权重：{'、'.join(med_cats) or '无'}\n"
            f"- 低权重：{'、'.join(low_cats) or '无'}\n"
            f"- 常规最低匹配分门槛：≥{eff_min_match} 分\n"
            f"- 「其他灵感」独立约束：占比上限 {eff_pct}%，最低精选分 ≥{eff_other_min} 分\n"
        )
        if deals_list:
            deal_lines = []
            for d in deals_list[:15]:
                ddate = f"（预计交付 {d.get('deliveryDate')}）" if d.get("deliveryDate") else ""
                brief_snip = str(d.get("brief") or "").strip()[:240]
                deal_lines.append(f"- dealId={d.get('id', '')} | 品牌={d.get('client', '')} | 项目={d.get('title', '')}{ddate} | 简报要点={brief_snip or '暂无详细文字'}")
            curation_block += "\n【近期待拍商单清单（若该视频很适合作为某商单的灵感或案例，请填入 matchedDeals，否则返回 []）】\n" + "\n".join(deal_lines) + "\n"

        is_repo_source = plat in ("github", "hellogithub")
        source_noun = "开源项目 / 新工具选题卡片" if is_repo_source else "参考视频"
        system_text = (
            f"你是黄白短视频团队选题中台的资深看片编导与选品官。请结合提供的画面/预览图与原帖信息，"
            f"为这条{source_noun}生成中文标题、深度拆解总结，并对照下方选品手册与当前生效结构化权重配置打分，严格输出 JSON 对象，包含以下键：\n"
            "1. \"title\": 简洁自然的中文标题（14～36 字）。若原帖本身已有清晰准确的中文标题，保留核心意思并去掉多余话题标签、表情和“查看翻译”；"
            "若原帖是英文、仓库名、纯标签或无标题，必须根据内容提炼一句直白好懂、适合做短视频选题的中文标题。\n"
            "2. \"longDescription\": 一段完整连贯的中文 AI 拆解总结（180～340 字，单段话不分点）。自然讲清："
            + (
                "这个开源项目或工具具体解决什么痛点、有哪些直观可见的界面/效果亮点、如果拍成黄白的短视频前 3 秒可以怎么展示惊艳成果，以及为什么近期星标暴涨或值得我们跟进。\n"
                if is_repo_source
                else "视频画面里具体展示了什么、开头前 3 秒怎么抓人、核心用了什么工具/方法/创意设定，以及为什么互动表现好、有什么值得我们借鉴的地方。\n"
            )
            + "3. \"whatItDoes\": "
            + ("界面效果与建议开头钩子（45～100 字）。\n" if is_repo_source else "画面与开头钩子（45～100 字）。\n")
            + "4. \"whatItTeaches\": 核心方法与信息（45～100 字）。\n"
            "5. \"whyItsGood\": 为什么好·可借鉴点（45～100 字）。\n"
            "6. \"typeTags\": 数组，严格从 [\"AIGC教程\", \"设计教程\", \"VibeCoding教程\", \"AI办公教程\", \"AI内容\", \"其他灵感\"] 中选 1～2 个。\n"
            "7. \"toolsMentioned\": 数组，视频明确展示或提到的具体 AI 模型/软件/工具名（如 [\"Seedance\", \"Claude Code\", \"Blender\"]，不确定或无则填 []）。\n"
            "8. \"tutorialScore\": 1～5 整数（教程与案例转化度：5=极易拆成黄白实操教程，或原视频虽非教程但本身是极佳作品 case，可直接拿来做开头钩子或演示改编；3=有一定借鉴价值；1=较难转化为教程或案例）。\n"
            f"9. \"matchScore\": 1～5 整数（账号匹配度：5=高度契合黄白定位与当前生效权重，{high_cats_hint}；3=基本匹配可上选题会；1～2=不匹配建议剔除）。\n"
            "10. \"viralScore\": 1～5 整数（内容传播势能与画面冲击力）。\n"
            "11. \"curationReason\": 一句精炼中文（18～60 字）说明为什么推荐上选题会或为什么建议剔除。\n"
            "12. \"matchedDeals\": 数组，仅当该视频明显贴合上述待拍商单清单中的某条时填入 [{\"dealId\": \"...\", \"client\": \"品牌名\", \"angle\": \"一句结合思路\"}]，不贴合一律填 []。\n"
            "用词要求：口语自然直白，客观依据实际画面与原帖信息，严禁编造画面里没有的细节，绝对禁止出现“接得住”“不会串”等生硬说法。"
            + curation_block
        )
        user_text = json.dumps(
            {
                "platform": plat,
                "author": author,
                "likes": likes,
                "originalTitle": raw_title[:300],
                "originalDescription": raw_desc[:1500],
                "visualFramesProvided": len(images_base64),
            },
            ensure_ascii=False,
        )

    parts: list[dict[str, Any]] = [{"text": user_text}]
    for b64 in images_base64[:4]:
        if b64:
            parts.append({"inlineData": {"mimeType": "image/jpeg", "data": b64}})

    body = json.dumps(
        {
            "systemInstruction": {"parts": [{"text": system_text}]},
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": {
                "temperature": 0.25,
                "maxOutputTokens": 400 if only_title else 2048,
                "responseMimeType": "application/json",
            },
        },
        ensure_ascii=False,
    ).encode("utf-8")

    for model_name in ordered_models:
        api_url = f"https://generativelanguage.googleapis.com/v1beta/models/{urllib.parse.quote(model_name)}:generateContent"
        for attempt in range(2):
            req = urllib.request.Request(
                api_url,
                data=body,
                method="POST",
                headers={
                    "Content-Type": "application/json; charset=utf-8",
                    "x-goog-api-key": gkey,
                },
            )
            try:
                with opener.open(req, timeout=35) as resp:
                    payload = json.loads(resp.read().decode("utf-8", errors="replace"))
                cand_parts = (((payload.get("candidates") or [{}])[0].get("content") or {}).get("parts")) or []
                text_out = "\n".join(str(p.get("text") or "") for p in cand_parts if p.get("text")).strip()
                parsed = _parse_json_object_from_text(text_out)
                if parsed:
                    return parsed
            except urllib.error.HTTPError as err:
                if err.code in (429, 500, 502, 503, 504) and attempt == 0:
                    time.sleep(1.5)
                    continue
                break
            except Exception:
                if attempt == 0:
                    time.sleep(1.0)
                    continue
                break
    return None


def analyze_single_topic_item(
    item: dict[str, Any],
    api_key: str = "",
    proxy_url: str = "",
    need_cover: bool = True,
    need_summary: bool = True,
    need_chinese_title: bool = True,
    curation_config: dict[str, Any] | None = None,
    active_deals: list[dict[str, Any]] | None = None,
    allow_ego_cover_recovery: bool = False,
    log_fn=None,
) -> dict[str, Any]:
    """对单条视频执行封面提取 + AI 看片分析，返回可直接合并或提交 applyBatchEnrichment 的字段字典。"""
    plat = str(item.get("platform") or item.get("sourcePlatform") or "").lower().strip()
    url = normalize_douyin_modal_url(str(item.get("resolvedUrl") or item.get("url") or "").strip())
    raw_cov_field = str(item.get("cover") or "").strip()
    raw_thumb_field = str(item.get("thumbnail") or "").strip()
    existing_cov = raw_cov_field if raw_cov_field.startswith("data:image/") else (raw_thumb_field or raw_cov_field)
    raw_title = clean_title_noise(str(item.get("title") or ""))
    raw_desc = str(item.get("sourceDescription") or item.get("description") or "").strip()
    eff_gkey = (api_key or resolve_gemini_api_key()).strip()
    eff_need_summary = bool(need_summary and eff_gkey)

    media_res = extract_media_cover_and_frames(
        url=url,
        platform=plat,
        existing_cover=existing_cov,
        need_cover=need_cover,
        need_frames=eff_need_summary,
        proxy_url=proxy_url,
    )

    cover_data_url = media_res.get("coverDataUrl") or ""
    recovered_resolved_url = ""
    ego_blocked_plat = ""
    ego_deferred = False
    if need_cover and not cover_data_url and allow_ego_cover_recovery and plat in ("xiaohongshu", "douyin"):
        ego_cov = recover_cover_via_egolite(item, proxy_url=proxy_url, log_fn=log_fn)
        if ego_cov.get("blocked"):
            ego_blocked_plat = str(ego_cov.get("platform") or plat)
            ego_deferred = True
        elif ego_cov.get("skipped"):
            ego_deferred = True
        else:
            if ego_cov.get("coverDataUrl"):
                cover_data_url = str(ego_cov["coverDataUrl"])
            if ego_cov.get("resolvedUrl"):
                recovered_resolved_url = str(ego_cov["resolvedUrl"])

    frames_b64 = list(media_res.get("framesBase64") or [])
    if not frames_b64 and cover_data_url.startswith("data:image/"):
        cov_b64 = _parse_data_url_base64(cover_data_url)
        if cov_b64:
            frames_b64 = [cov_b64]

    eff_title = raw_title or clean_title_noise(str(media_res.get("fetchedTitle") or ""))
    eff_desc = raw_desc or str(media_res.get("fetchedDescription") or "").strip()
    eff_author = str(item.get("author") or item.get("sourceAuthor") or media_res.get("fetchedAuthor") or "").strip()

    out: dict[str, Any] = {}
    if item.get("id"):
        out["id"] = item["id"]
    if item.get("sourcePostId"):
        out["sourcePostId"] = item["sourcePostId"]

    if cover_data_url:
        out["cover"] = cover_data_url
    elif need_cover and not ego_deferred:
        out["coverFetchFailed"] = True
    if recovered_resolved_url:
        out["resolvedUrl"] = recovered_resolved_url
    if ego_blocked_plat:
        out["_egoBlockedPlatform"] = ego_blocked_plat

    if media_res.get("duration") and not item.get("duration"):
        out["duration"] = int(media_res["duration"])

    if eff_desc and not raw_desc:
        out["sourceDescription"] = eff_desc[:2000]

    if raw_title != str(item.get("title") or ""):
        out["title"] = raw_title

    still_need_cn_ai = need_chinese_title and not has_meaningful_chinese_title(raw_title)
    only_title_mode = (not eff_need_summary) and still_need_cn_ai and bool(item.get("longDescription") or item.get("whatItDoes"))
    if eff_need_summary or (still_need_cn_ai and bool(eff_gkey)):
        ai_meta = {
            "platform": plat,
            "author": eff_author,
            "likes": item.get("likes"),
            "title": eff_title,
            "description": eff_desc,
            "longDescription": item.get("longDescription") or "",
            "whatItDoes": item.get("whatItDoes") or "",
            "whyItsGood": item.get("whyItsGood") or "",
        }
        ai_res = call_gemini_topic_analysis(
            meta=ai_meta,
            images_base64=frames_b64,
            api_key=eff_gkey,
            proxy_url=proxy_url,
            only_title=only_title_mode,
            curation_config=curation_config,
            active_deals=active_deals,
        )
        if ai_res:
            cand_title = clean_title_noise(str(ai_res.get("title") or ""))[:120]
            if cand_title and has_meaningful_chinese_title(cand_title):
                out["aiTitle"] = cand_title
                if not has_meaningful_chinese_title(raw_title):
                    out["title"] = cand_title
                    if raw_title and not out.get("sourceDescription") and not raw_desc:
                        out["sourceDescription"] = raw_title

            if not only_title_mode:
                long_d = sanitize_huangbai_wording(str(ai_res.get("longDescription") or ai_res.get("long_description") or ""))[:3000]
                what_d = sanitize_huangbai_wording(str(ai_res.get("whatItDoes") or ai_res.get("what_it_does") or ""))[:1000]
                teach_d = sanitize_huangbai_wording(str(ai_res.get("whatItTeaches") or ai_res.get("what_it_teaches") or ""))[:1000]
                why_d = sanitize_huangbai_wording(str(ai_res.get("whyItsGood") or ai_res.get("why_its_good") or ""))[:1000]
                raw_tags = ai_res.get("typeTags") or ai_res.get("type_tags") or []
                if isinstance(raw_tags, str):
                    raw_tags = [x.strip() for x in raw_tags.split(",") if x.strip()]
                valid_tags: list[str] = []
                for raw_t in (raw_tags if isinstance(raw_tags, list) else []):
                    clean_t = str(raw_t or "").strip()
                    mapped_t = LEGACY_TYPE_TAG_ALIASES.get(clean_t, clean_t)
                    if mapped_t in ALLOWED_TYPE_TAGS and mapped_t not in valid_tags:
                        valid_tags.append(mapped_t)
                if not valid_tags and long_d:
                    valid_tags = ["其他灵感"]
                raw_tools = ai_res.get("toolsMentioned") or ai_res.get("tools_mentioned") or []
                valid_tools = (
                    [str(t).strip()[:48] for t in raw_tools if str(t or "").strip()][:12]
                    if isinstance(raw_tools, list)
                    else []
                )
                if long_d:
                    out["longDescription"] = long_d
                    out["analysisStatus"] = "analyzed"
                    out["analysisBasis"] = (
                        "video_frames_ai"
                        if len(frames_b64) >= 2
                        else ("cover_and_text_ai" if frames_b64 else "metadata_ai")
                    )
                if what_d:
                    out["whatItDoes"] = what_d
                if teach_d:
                    out["whatItTeaches"] = teach_d
                if why_d:
                    out["whyItsGood"] = why_d
                if valid_tags:
                    out["typeTags"] = valid_tags
                if valid_tools:
                    out["toolsMentioned"] = valid_tools
                t_score = _clamp_score(ai_res.get("tutorialScore") or ai_res.get("tutorial_score"))
                m_score = _clamp_score(ai_res.get("matchScore") or ai_res.get("match_score"))
                v_score = _clamp_score(ai_res.get("viralScore") or ai_res.get("viral_score"))
                c_reason = sanitize_huangbai_wording(str(ai_res.get("curationReason") or ai_res.get("curation_reason") or ""))[:240]
                m_deals = _normalize_matched_deals(ai_res.get("matchedDeals") or ai_res.get("matched_deals"), active_deals)
                if t_score is not None:
                    out["aiTutorialScore"] = t_score
                if m_score is not None:
                    out["aiMatchScore"] = m_score
                if v_score is not None:
                    out["aiViralScore"] = v_score
                if c_reason:
                    out["aiCurationReason"] = c_reason
                if m_deals:
                    out["matchedDeals"] = m_deals
        if eff_need_summary and not out.get("longDescription"):
            out["aiAnalyzeFailed"] = True
        if still_need_cn_ai and not has_meaningful_chinese_title(str(out.get("title") or "")):
            out["titleAnalyzeFailed"] = True

    merged_hashtags = extract_hashtags(f"{eff_title}\n{eff_desc}", item.get("hashtags"))
    has_substantive_change = any(k not in ("id", "sourcePostId") for k in out)
    if merged_hashtags and (not item.get("id") or has_substantive_change):
        out["hashtags"] = merged_hashtags

    return out


def enrich_scraped_items_in_place(
    items: list[dict[str, Any]],
    log_fn=None,
    cancel_check_fn=None,
    curation_config: dict[str, Any] | None = None,
    active_deals: list[dict[str, Any]] | None = None,
) -> int:
    """在抓取脚本入库前逐条补充缺失封面、中文标题、一段话 AI 看片总结与选品打分。"""
    if not items:
        return 0
    gkey = resolve_gemini_api_key()
    proxy_url = detect_local_proxy()
    enriched_count = 0

    for idx, it in enumerate(items):
        if not isinstance(it, dict):
            continue
        if callable(cancel_check_fn) and cancel_check_fn(idx, len(items)):
            break

        has_cov = str(it.get("thumbnail") or "").startswith("data:image/")
        has_long = bool(str(it.get("longDescription") or "").strip())
        has_scores = _clamp_score(it.get("aiMatchScore")) is not None
        has_cn_title = has_meaningful_chinese_title(str(it.get("title") or ""))
        need_cov = not has_cov
        need_sum = (not has_long or (bool(curation_config and curation_config.get("enabled")) and not has_scores)) and bool(gkey)
        need_title = (not has_cn_title) and bool(gkey)

        cleaned_t = clean_title_noise(str(it.get("title") or ""))
        if cleaned_t and cleaned_t != it.get("title"):
            it["title"] = cleaned_t

        if not (need_cov or need_sum or need_title):
            continue

        try:
            patch = analyze_single_topic_item(
                it,
                api_key=gkey,
                proxy_url=proxy_url,
                need_cover=need_cov,
                need_summary=need_sum,
                need_chinese_title=need_title,
                curation_config=curation_config,
                active_deals=active_deals,
            )
            if patch.get("cover") and not has_cov:
                it["thumbnail"] = patch["cover"]
            if patch.get("aiTitle"):
                it["aiTitle"] = patch["aiTitle"]
            if patch.get("title"):
                old_t = clean_title_noise(str(it.get("title") or ""))
                if old_t and old_t != patch["title"] and (not it.get("description") or it.get("description") == it.get("title")):
                    it["description"] = old_t
                it["title"] = patch["title"]
            if patch.get("sourceDescription") and not it.get("description"):
                it["description"] = patch["sourceDescription"]
            for k in (
                "longDescription",
                "whatItDoes",
                "whatItTeaches",
                "whyItsGood",
                "typeTags",
                "toolsMentioned",
                "hashtags",
                "duration",
                "analysisStatus",
                "analysisBasis",
                "aiTutorialScore",
                "aiMatchScore",
                "aiViralScore",
                "aiCurationReason",
                "matchedDeals",
            ):
                if patch.get(k):
                    it[k] = patch[k]
            if patch.get("longDescription") or patch.get("cover"):
                enriched_count += 1
                if callable(log_fn):
                    log_fn(
                        f"✨ [AI看片拆解 {idx + 1}/{len(items)}] {it.get('sourcePostId') or it.get('url')} -> "
                        f"标题={it.get('title', '')[:28]!r} | 总结={'已生成' if it.get('longDescription') else '未生成'} | "
                        f"封面={'已就绪' if str(it.get('thumbnail') or '').startswith('data:image/') else '缺'}"
                    )
        except Exception as exc:
            if callable(log_fn):
                log_fn(f"⚠️ [AI看片拆解跳过] {it.get('sourcePostId')}: {str(exc)[:120]}")
    return enriched_count


def _post_workbench_https(base_url: str, api_key: str, action: str, payload: dict[str, Any], timeout_s: int = 45) -> dict[str, Any]:
    endpoint = base_url.rstrip("/") + "/api/workbench"
    parsed = urllib.parse.urlparse(endpoint)
    host_lower = (parsed.hostname or "").strip().lower()
    is_loopback = host_lower in ("127.0.0.1", "localhost", "::1")
    if parsed.scheme != "https" and not is_loopback:
        raise RuntimeError(f"非本机回环地址必须使用 HTTPS ({parsed.scheme}://{host_lower})")
    handlers: list[urllib.request.BaseHandler] = [urllib.request.ProxyHandler({}), _NoRedirectHandler()]
    if parsed.scheme == "https":
        ca_file = os.environ.get("VF_CA_CERT_FILE", "").strip()
        ctx = ssl.create_default_context(cafile=ca_file) if (ca_file and Path(ca_file).is_file()) else ssl.create_default_context()
        handlers.append(urllib.request.HTTPSHandler(context=ctx))
    opener = urllib.request.build_opener(*handlers)
    body_bytes = json.dumps({"action": action, "input": payload}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=body_bytes,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "X-VF-Automation-Key": api_key,
            "User-Agent": "VF-Topic-AI-Analyzer/1.0",
        },
    )
    with opener.open(req, timeout=timeout_s) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw) if raw.strip() else {}


def load_kb_chinese_titles(kb_results_dir: str) -> dict[str, str]:
    out: dict[str, str] = {}
    if not kb_results_dir or not Path(kb_results_dir).is_dir():
        return out
    for jf in sorted(glob.glob(str(Path(kb_results_dir) / "*.jsonl"))):
        try:
            for line in Path(jf).read_text(encoding="utf-8", errors="replace").splitlines():
                s = line.strip()
                if not s:
                    continue
                rec = json.loads(s)
                cid = str(rec.get("id") or "").strip()
                t = clean_title_noise(str(rec.get("title") or ""))
                if cid and t and has_meaningful_chinese_title(t):
                    out[cid] = t
        except Exception:
            continue
    return out


PENDING_COVER_MAX_ENTRIES = 300
PENDING_COVER_MAX_ATTEMPTS = 24
PENDING_COVER_MAX_UNMATCHED = 6


def resolve_pending_cover_queue_path() -> Path:
    custom = os.environ.get("VF_PENDING_COVER_QUEUE_PATH", "").strip()
    if custom:
        return Path(custom)
    return Path.home() / ".vf-scraper-runs" / "pending-cover-uploads.json"


def _compute_cover_retry_backoff_sec(attempts: int) -> float:
    step = max(0, min(int(attempts), 6))
    return float(min(1800, 20 * (2 ** step)))


def _with_pending_cover_queue_lock(mutator_fn):
    qpath = resolve_pending_cover_queue_path()
    qpath.parent.mkdir(parents=True, exist_ok=True)
    lock_path = qpath.parent / (qpath.name + ".lock")
    with open(lock_path, "a+", encoding="utf-8") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            current: dict[str, dict[str, Any]] = {}
            if qpath.is_file():
                try:
                    loaded = json.loads(qpath.read_text(encoding="utf-8", errors="replace") or "{}")
                    if isinstance(loaded, dict) and isinstance(loaded.get("entries"), dict):
                        current = {
                            str(k): v
                            for k, v in loaded["entries"].items()
                            if isinstance(v, dict) and str(v.get("cover") or "").startswith("data:image/")
                        }
                except Exception:
                    current = {}
            result, dirty = mutator_fn(current)
            if dirty:
                if len(current) > PENDING_COVER_MAX_ENTRIES:
                    ordered_keys = sorted(
                        current.keys(),
                        key=lambda k: float(current[k].get("firstQueuedAt") or 0.0),
                    )
                    for drop_k in ordered_keys[: len(current) - PENDING_COVER_MAX_ENTRIES]:
                        current.pop(drop_k, None)
                tmp_path = qpath.parent / f".{qpath.name}.{os.getpid()}.{threading.get_ident()}.{int(time.time() * 1000000)}.tmp"
                payload_txt = json.dumps({"version": 1, "updatedAt": time.time(), "entries": current}, ensure_ascii=False)
                fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as wf:
                    wf.write(payload_txt)
                os.replace(str(tmp_path), str(qpath))
            return result
        finally:
            try:
                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)
            except Exception:
                pass


def load_pending_cover_uploads() -> dict[str, dict[str, Any]]:
    qpath = resolve_pending_cover_queue_path()
    if not qpath.is_file():
        return {}
    try:
        loaded = json.loads(qpath.read_text(encoding="utf-8", errors="replace") or "{}")
        if isinstance(loaded, dict) and isinstance(loaded.get("entries"), dict):
            return {
                str(k): v
                for k, v in loaded["entries"].items()
                if isinstance(v, dict) and str(v.get("cover") or "").startswith("data:image/")
            }
    except Exception:
        pass
    return {}


def has_pending_cover_uploads(due_only: bool = False) -> bool:
    entries = load_pending_cover_uploads()
    if not entries:
        return False
    if not due_only:
        return True
    now_ts = time.time()
    return any(now_ts >= float(v.get("nextRetryAt") or 0.0) for v in entries.values())


def _extract_canonical_post_key_from_url(raw_url: str) -> str:
    u = normalize_douyin_modal_url(str(raw_url or "").strip())
    if not u.startswith(("http://", "https://")):
        return ""
    patterns = (
        (r"/(?:explore|discovery/item|search_result)/([0-9a-f]{24})(?:[/?#]|$)", lambda m: f"xiaohongshu:{m.group(1).lower()}"),
        (r"(?:douyin\.com|iesdouyin\.com)/video/(\d{15,21})(?:[/?#]|$)", lambda m: f"douyin:{m.group(1)}"),
        (r"bilibili\.com/video/(BV[A-Za-z0-9]{10})(?:[/?#]|$)", lambda m: f"bilibili:{m.group(1)}"),
        (r"(?:x\.com|twitter\.com)/(?:[^/]+/)?status/(\d{10,24})(?:[/?#]|$)", lambda m: f"x:{m.group(1)}"),
        (r"tiktok\.com/(?:@[^/]+/)?(?:video|photo)/(\d{15,24})(?:[/?#]|$)", lambda m: f"tiktok:{m.group(1)}"),
        (r"instagram\.com/(?:[^/]+/)?(?:reels?|p|tv)/([\w-]{5,24})(?:[/?#]|$)", lambda m: f"instagram:{m.group(1)}"),
        (r"(?:youtube\.com/(?:watch\?v=|shorts/)|youtu\.be/)([A-Za-z0-9_-]{11})(?:[/?#&]|$)", lambda m: f"youtube:{m.group(1)}"),
    )
    for pat, fmt in patterns:
        m = re.search(pat, u, re.IGNORECASE)
        if m:
            return fmt(m)
    return ""


def _normalize_pending_cover_identifiers(entry: dict[str, Any]) -> tuple[str, str, str]:
    tid = str(entry.get("id") or "").strip()
    sid = str(entry.get("sourcePostId") or "").strip()
    url = str(entry.get("url") or "").strip()
    if not sid and url:
        sid = _extract_canonical_post_key_from_url(url)
    if not sid and not tid:
        return "", "", ""
    key = sid or f"id:{tid}"
    return key, tid, sid


def enqueue_pending_cover_uploads(entries: list[dict[str, Any]], error_reason: str = "") -> int:
    valid_rows: list[dict[str, Any]] = []
    for raw in entries or []:
        if not isinstance(raw, dict):
            continue
        cov = str(raw.get("cover") or raw.get("thumbnail") or "").strip()
        if not cov.startswith("data:image/"):
            continue
        ekey, tid, sid = _normalize_pending_cover_identifiers(raw)
        if not ekey:
            continue
        valid_rows.append(
            {
                "key": ekey,
                "id": tid,
                "sourcePostId": sid,
                "url": str(raw.get("url") or "").strip(),
                "cover": cov,
            }
        )
    if not valid_rows:
        return 0

    now_ts = time.time()

    def _mutate(cur: dict[str, dict[str, Any]]):
        queued = 0
        for row in valid_rows:
            k = row["key"]
            prev = cur.get(k)
            prev_attempts = int((prev or {}).get("attempts") or 0)
            next_attempts = prev_attempts + (1 if prev else 0)
            cur[k] = {
                "key": k,
                "id": row["id"] or str((prev or {}).get("id") or ""),
                "sourcePostId": row["sourcePostId"] or str((prev or {}).get("sourcePostId") or ""),
                "url": row["url"] or str((prev or {}).get("url") or ""),
                "cover": row["cover"],
                "attempts": next_attempts,
                "unmatchedAttempts": int((prev or {}).get("unmatchedAttempts") or 0),
                "firstQueuedAt": float((prev or {}).get("firstQueuedAt") or now_ts),
                "lastAttemptAt": now_ts,
                "nextRetryAt": now_ts + _compute_cover_retry_backoff_sec(next_attempts),
                "lastError": str(error_reason or "")[:200],
            }
            queued += 1
        return queued, queued > 0

    return int(_with_pending_cover_queue_lock(_mutate) or 0)


def mark_pending_cover_uploads_confirmed(
    saved_ids: list[str] | set[str] | None = None,
    saved_post_ids: list[str] | set[str] | None = None,
) -> int:
    id_set = {str(x).strip() for x in (saved_ids or []) if str(x or "").strip()}
    post_set = {str(x).strip() for x in (saved_post_ids or []) if str(x or "").strip()}
    if not id_set and not post_set:
        return 0
    if not resolve_pending_cover_queue_path().is_file():
        return 0

    def _mutate(cur: dict[str, dict[str, Any]]):
        removed = 0
        for k in list(cur.keys()):
            v = cur[k]
            if (v.get("id") and v["id"] in id_set) or (v.get("sourcePostId") and v["sourcePostId"] in post_set) or (k in post_set):
                cur.pop(k, None)
                removed += 1
        return removed, removed > 0

    return int(_with_pending_cover_queue_lock(_mutate) or 0)


def flush_pending_cover_uploads(
    base_url: str,
    workbench_api_key: str,
    batch_size: int = 8,
    max_batches: int = 4,
    ignore_backoff: bool = False,
    log_fn=None,
) -> dict[str, int]:
    qpath = resolve_pending_cover_queue_path()
    if not base_url or not workbench_api_key or not qpath.is_file():
        return {"due": 0, "confirmed": 0, "remaining": 0}
    flush_lock_path = qpath.parent / (qpath.name + ".flush.lock")
    try:
        flush_lock_path.parent.mkdir(parents=True, exist_ok=True)
        flush_lf = open(flush_lock_path, "a+", encoding="utf-8")
    except Exception:
        return {"due": 0, "confirmed": 0, "remaining": 0}

    try:
        try:
            fcntl.flock(flush_lf.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return {"due": 0, "confirmed": 0, "remaining": len(load_pending_cover_uploads())}

        entries_map = load_pending_cover_uploads()
        if not entries_map:
            return {"due": 0, "confirmed": 0, "remaining": 0}

        now_ts = time.time()
        due_entries = [
            v
            for v in sorted(entries_map.values(), key=lambda x: float(x.get("nextRetryAt") or 0.0))
            if ignore_backoff or now_ts >= float(v.get("nextRetryAt") or 0.0)
        ]
        if not due_entries:
            return {"due": 0, "confirmed": 0, "remaining": len(entries_map)}

        safe_batch = max(1, min(20, int(batch_size)))
        selected = due_entries[: safe_batch * max(1, int(max_batches))]
        confirmed_keys: set[str] = set()
        dropped_keys: set[str] = set()
        failed_updates: dict[str, tuple[str, bool]] = {}

        for start in range(0, len(selected), safe_batch):
            chunk = []
            req_items = []
            for ent in selected[start : start + safe_batch]:
                eid = str(ent.get("id") or "").strip()
                epid = str(ent.get("sourcePostId") or "").strip() or _extract_canonical_post_key_from_url(str(ent.get("url") or ""))
                if not eid and not epid:
                    dropped_keys.add(ent["key"])
                    continue
                row_payload: dict[str, Any] = {"cover": ent["cover"]}
                if eid:
                    row_payload["id"] = eid
                if epid:
                    row_payload["sourcePostId"] = epid
                chunk.append((ent, eid, epid))
                req_items.append(row_payload)
            if not req_items:
                continue
            try:
                resp = _post_workbench_https(
                    base_url,
                    workbench_api_key,
                    "topics.applyBatchEnrichment",
                    {"items": req_items, "includeCoverReceipts": True},
                )
                has_receipt_fields = any(
                    rk in resp for rk in ("savedCoverIds", "savedCoverPostIds", "failedCoverIds", "failedCoverPostIds")
                )
                saved_ids = {str(x) for x in (resp.get("savedCoverIds") or []) if x}
                saved_posts = {str(x) for x in (resp.get("savedCoverPostIds") or []) if x}
                unmatched_keys = {str(x) for x in (resp.get("unmatchedKeys") or []) if x}
                for ent, eid, epid in chunk:
                    ek = ent["key"]
                    if (
                        (eid and eid in saved_ids)
                        or (epid and epid in saved_posts)
                        or (not has_receipt_fields and int(resp.get("coversSaved") or 0) == len(chunk))
                    ):
                        confirmed_keys.add(ek)
                    else:
                        is_unmatched = bool((eid and eid in unmatched_keys) or (epid and epid in unmatched_keys))
                        failed_updates[ek] = ("unmatched_on_server" if is_unmatched else "cover_not_confirmed", is_unmatched)
            except Exception as exc:
                err_msg = str(exc)[:180]
                for ent, _eid, _epid in chunk:
                    failed_updates[ent["key"]] = (err_msg, False)

        done_ts = time.time()

        def _commit(cur: dict[str, dict[str, Any]]):
            dirty = False
            for dk in dropped_keys:
                if dk in cur:
                    cur.pop(dk, None)
                    dirty = True
            for ck in confirmed_keys:
                if ck in cur:
                    cur.pop(ck, None)
                    dirty = True
            for fk, (err_txt, is_unmatched) in failed_updates.items():
                ent = cur.get(fk)
                if not ent:
                    continue
                att = int(ent.get("attempts") or 0) + 1
                unm = int(ent.get("unmatchedAttempts") or 0) + (1 if is_unmatched else 0)
                if att >= PENDING_COVER_MAX_ATTEMPTS or unm >= PENDING_COVER_MAX_UNMATCHED:
                    cur.pop(fk, None)
                    dropped_keys.add(fk)
                    dirty = True
                else:
                    ent["attempts"] = att
                    ent["unmatchedAttempts"] = unm
                    ent["lastAttemptAt"] = done_ts
                    ent["nextRetryAt"] = done_ts + _compute_cover_retry_backoff_sec(att)
                    ent["lastError"] = err_txt
                    dirty = True
            return len(cur), dirty

        rem_cnt = int(_with_pending_cover_queue_lock(_commit) or 0)
        if callable(log_fn) and (confirmed_keys or failed_updates or dropped_keys):
            log_fn(
                f"🔄 [封面重传队列] 本轮到期 {len(selected)} 条 -> 确认落盘 {len(confirmed_keys)} 条 | "
                f"待继续重试 {rem_cnt} 条"
                + (f" | 超限淘汰 {len(dropped_keys)} 条" if dropped_keys else "")
            )
        return {"due": len(selected), "confirmed": len(confirmed_keys), "remaining": rem_cnt}
    finally:
        try:
            fcntl.flock(flush_lf.fileno(), fcntl.LOCK_UN)
        except Exception:
            pass
        try:
            flush_lf.close()
        except Exception:
            pass


def _flush_print(msg: str) -> None:
    print(msg, flush=True)


def _submit_backfill_batch_with_cover_retry(
    base_url: str,
    workbench_api_key: str,
    batch_updates: list[dict[str, Any]],
    log_fn=None,
) -> int:
    cover_candidates = [u for u in batch_updates if str(u.get("cover") or "").startswith("data:image/")]
    try:
        batch_resp = _post_workbench_https(
            base_url,
            workbench_api_key,
            "topics.applyBatchEnrichment",
            {"items": batch_updates, "includeCoverReceipts": True},
        )
    except Exception as exc:
        if cover_candidates:
            enqueue_pending_cover_uploads(cover_candidates, error_reason=f"applyBatchEnrichment failed: {str(exc)[:140]}")
            if callable(log_fn):
                log_fn(f"⚠️ [封面入队待重传] 提交异常，已暂存 {len(cover_candidates)} 张封面持续重传: {str(exc)[:120]}")
        raise

    if cover_candidates and isinstance(batch_resp, dict):
        has_receipt = any(k in batch_resp for k in ("savedCoverIds", "savedCoverPostIds", "failedCoverIds", "failedCoverPostIds"))
        if has_receipt:
            saved_ids = {str(x) for x in (batch_resp.get("savedCoverIds") or []) if x}
            saved_posts = {str(x) for x in (batch_resp.get("savedCoverPostIds") or []) if x}
            unmatched = {str(x) for x in (batch_resp.get("unmatchedKeys") or []) if x}
            mark_pending_cover_uploads_confirmed(saved_ids, saved_posts)
            unconfirmed = []
            for u in cover_candidates:
                uid = str(u.get("id") or "")
                upid = str(u.get("sourcePostId") or "")
                if (uid and uid in saved_ids) or (upid and upid in saved_posts):
                    continue
                if (uid and uid in unmatched) or (upid and upid in unmatched):
                    continue
                unconfirmed.append(u)
            if unconfirmed:
                enqueue_pending_cover_uploads(unconfirmed, error_reason="server cover receipt unconfirmed")
                if callable(log_fn):
                    log_fn(f"⚠️ [封面回执未确认] 已将 {len(unconfirmed)} 张未确认落盘封面加入持续重传队列")
    return int((batch_resp or {}).get("updated") or 0)


MAX_LOCAL_ARCHIVE_IMAGE_BYTES = 20 * 1024 * 1024


def _is_safe_archive_image_inside_root(cand: Path, root_resolved: Path) -> Path | None:
    try:
        resolved = cand.resolve(strict=True)
        if not resolved.is_file():
            return None
        if resolved.suffix.lower() not in (".jpg", ".jpeg", ".png", ".webp"):
            return None
        if resolved != root_resolved and root_resolved not in resolved.parents:
            return None
        st_size = resolved.stat().st_size
        if st_size < 320 or st_size > MAX_LOCAL_ARCHIVE_IMAGE_BYTES:
            return None
        return resolved
    except Exception:
        return None


def load_kb_local_covers(kb_root_dir: str) -> dict[str, str]:
    """从本机历史参考库归档目录（covers/ 与 data/reference_library.json）建立零网络请求的毫秒级本地封面索引。"""
    out: dict[str, str] = {}
    if not kb_root_dir:
        return out
    root = Path(kb_root_dir)
    if not root.is_dir():
        return out
    try:
        root_resolved = root.resolve(strict=True)
    except Exception:
        return out
    covers_dir = root_resolved / "covers"
    if covers_dir.is_dir():
        try:
            for p in covers_dir.iterdir():
                if p.name.startswith("app_"):
                    safe_p = _is_safe_archive_image_inside_root(p, root_resolved)
                    app_id = p.stem[4:]
                    if safe_p and app_id:
                        out[f"id:{app_id}"] = str(safe_p)
        except Exception:
            pass
    ref_json = root_resolved / "data" / "reference_library.json"
    if ref_json.is_file():
        try:
            raw = json.loads(ref_json.read_text(encoding="utf-8", errors="replace") or "[]")
            rows = raw if isinstance(raw, list) else (raw.get("items") or [])
            for rec in rows:
                if not isinstance(rec, dict):
                    continue
                cid = str(rec.get("id") or rec.get("sourcePostId") or "").strip()
                cpath = str(rec.get("cover_path") or "").strip()
                if not cid or not cpath:
                    continue
                cand = Path(cpath) if Path(cpath).is_absolute() else (root_resolved / cpath)
                safe_cand = _is_safe_archive_image_inside_root(cand, root_resolved)
                if safe_cand:
                    out[cid] = str(safe_cand)
        except Exception:
            pass
    return out


def run_backfill_once(
    base_url: str,
    workbench_api_key: str,
    limit: int = 50,
    kb_results_dir: str = "",
    kb_root_dir: str = "",
    gemini_api_key: str = "",
    allow_ego_cover_recovery: bool = False,
    max_ego_recoveries: int = 3,
    max_attempts: int = 3,
    only_missing_cover: bool = False,
    log_fn=_flush_print,
) -> dict[str, Any]:
    flush_res = flush_pending_cover_uploads(
        base_url=base_url,
        workbench_api_key=workbench_api_key,
        log_fn=log_fn,
    )
    gkey = (gemini_api_key or resolve_gemini_api_key()).strip()
    proxy_url = detect_local_proxy()
    kb_titles = load_kb_chinese_titles(kb_results_dir) if kb_results_dir else {}
    eff_kb_root = kb_root_dir
    if not eff_kb_root and kb_results_dir:
        cand_root = Path(kb_results_dir).resolve().parent.parent
        if (cand_root / "covers").is_dir():
            eff_kb_root = str(cand_root)
    kb_covers = load_kb_local_covers(eff_kb_root) if eff_kb_root else {}

    pending_query: dict[str, Any] = {
        "limit": max(1, min(200, limit)),
        "maxAttempts": max(1, min(10, int(max_attempts) or 3)),
    }
    if only_missing_cover or (not gkey and not kb_titles):
        pending_query["onlyMissingCover"] = True
    pending_resp = _post_workbench_https(
        base_url,
        workbench_api_key,
        "topics.listPendingEnrichment",
        pending_query,
    )
    pending_items = pending_resp.get("items") or []
    total_pending = int(pending_resp.get("totalPending") or len(pending_items))
    if not pending_items:
        return {
            "ok": True,
            "totalPending": 0,
            "processed": 0,
            "updated": int(flush_res.get("confirmed") or 0),
            "flushedCovers": int(flush_res.get("confirmed") or 0),
        }

    updates: list[dict[str, Any]] = []
    actual_updated = int(flush_res.get("confirmed") or 0)
    ego_recovery_used = 0
    ego_blocked_platforms: set[str] = set()
    for idx, item in enumerate(pending_items):
        cid = str(item.get("sourcePostId") or "").strip()
        tid = str(item.get("id") or "").strip()
        need_cov = bool(item.get("needCover"))
        need_sum = False if only_missing_cover else bool(item.get("needSummary"))
        need_cn = False if only_missing_cover else bool(item.get("needChineseTitle"))
        raw_t = str(item.get("title") or "")
        has_title_noise = (not only_missing_cover) and (clean_title_noise(raw_t) != raw_t)

        local_cov_data_url = ""
        if need_cov and kb_covers:
            local_cov_file = kb_covers.get(cid) or (kb_covers.get(f"id:{tid}") if tid else "")
            if local_cov_file and Path(local_cov_file).is_file():
                try:
                    local_cov_data_url = compress_image_bytes_to_jpeg_data_url(Path(local_cov_file).read_bytes())
                except Exception:
                    local_cov_data_url = ""

        # 若本地历史库已有现成封面（且不缺总结），直接毫秒级零网络请求恢复封面与历史中文标题
        if need_cov and local_cov_data_url and not need_sum and (not need_cn or cid in kb_titles):
            fast_patch: dict[str, Any] = {"id": tid, "sourcePostId": cid, "cover": local_cov_data_url}
            if need_cn and cid in kb_titles:
                fast_patch["title"] = kb_titles[cid]
                fast_patch["aiTitle"] = kb_titles[cid]
            elif has_title_noise:
                fast_patch["title"] = clean_title_noise(raw_t)
            updates.append(fast_patch)
            if callable(log_fn):
                log_fn(f"[{idx + 1}/{len(pending_items)}] 从本机归档秒级恢复封面 {cid or tid}")
        # 若仅缺中文标题且历史拆解结果 jsonl 已有中文标题，直接毫秒级零成本恢复
        elif not need_cov and not need_sum and need_cn and cid in kb_titles:
            updates.append(
                {
                    "id": item["id"],
                    "sourcePostId": cid,
                    "title": kb_titles[cid],
                    "aiTitle": kb_titles[cid],
                }
            )
            if callable(log_fn):
                log_fn(f"[{idx + 1}/{len(pending_items)}] 恢复历史 AI 中文标题 {cid} -> {kb_titles[cid]!r}")
        elif not gkey and not need_cov and cid not in kb_titles and not has_title_noise:
            # 未配置 Gemini Key 且既不缺封面、也不在历史 KB 标题映射中、也无标题尾部噪音时直接跳过，绝不白下视频或空转
            continue
        else:
            item_for_analyze = (
                {**item, "cover": local_cov_data_url, "thumbnail": local_cov_data_url}
                if local_cov_data_url
                else item
            )
            eff_need_cov_remote = need_cov and not bool(local_cov_data_url)
            plat_low = str(item.get("platform") or "").lower().strip()
            can_try_ego = (
                allow_ego_cover_recovery
                and eff_need_cov_remote
                and plat_low in ("xiaohongshu", "douyin")
                and plat_low not in ego_blocked_platforms
                and ego_recovery_used < max(0, int(max_ego_recoveries))
            )
            patch = analyze_single_topic_item(
                item_for_analyze,
                api_key=gkey,
                proxy_url=proxy_url,
                need_cover=need_cov,
                need_summary=need_sum,
                need_chinese_title=need_cn,
                allow_ego_cover_recovery=can_try_ego,
                log_fn=log_fn,
            )
            blocked_plat = str(patch.pop("_egoBlockedPlatform", "") or "").strip()
            if blocked_plat:
                ego_blocked_platforms.add(blocked_plat)
            elif can_try_ego and (patch.get("cover") or patch.get("resolvedUrl") or patch.get("coverFetchFailed")):
                ego_recovery_used += 1
            if cid in kb_titles and need_cn and not has_meaningful_chinese_title(str(patch.get("title") or "")):
                patch["title"] = kb_titles[cid]
                patch["aiTitle"] = kb_titles[cid]
                patch.pop("titleAnalyzeFailed", None)

            if any(k not in ("id", "sourcePostId") for k in patch):
                updates.append(patch)
                if callable(log_fn):
                    log_fn(
                        f"[{idx + 1}/{len(pending_items)}] 完成补全 {cid or item.get('id')} | "
                        f"标题={str(patch.get('title') or item.get('title') or '')[:30]!r} | "
                        f"总结={'✓' if patch.get('longDescription') else '-'} | "
                        f"封面={'✓' if patch.get('cover') else '-'}"
                    )

        # 每满 8 条分批提交一次（控制请求体体积在 1MB 以内，断点安全）
        if len(updates) >= 8:
            actual_updated += _submit_backfill_batch_with_cover_retry(base_url, workbench_api_key, updates, log_fn=log_fn)
            updates.clear()

    if updates:
        actual_updated += _submit_backfill_batch_with_cover_retry(base_url, workbench_api_key, updates, log_fn=log_fn)

    return {
        "ok": True,
        "totalPending": total_pending,
        "processed": len(pending_items),
        "updated": actual_updated,
        "flushedCovers": int(flush_res.get("confirmed") or 0),
    }


def call_gemini_weekly_summary(
    ctx: dict[str, Any],
    api_key: str = "",
    proxy_url: str = "",
) -> tuple[dict[str, Any] | None, str]:
    gkey = (api_key or resolve_gemini_api_key()).strip()
    if not gkey or os.environ.get("WORKBENCH_SKIP_AI_CLI") == "1":
        return None, ""
    eff_proxy = proxy_url or detect_local_proxy()
    handlers: list[urllib.request.BaseHandler] = (
        [urllib.request.ProxyHandler({"http": eff_proxy, "https": eff_proxy}), _NoRedirectHandler()]
        if eff_proxy
        else [urllib.request.ProxyHandler({}), _NoRedirectHandler()]
    )
    opener = urllib.request.build_opener(*handlers)

    ai_cur = ctx.get("aiCuration") if isinstance(ctx.get("aiCuration"), dict) else {}
    sum_cfg = ctx.get("summaryConfig") if isinstance(ctx.get("summaryConfig"), dict) else {}
    proposal_count = max(2, min(12, int(sum_cfg.get("proposalCount") or 5)))
    ordered_models = resolve_curation_model_chain(str(ai_cur.get("model") or ""))

    weights_map = _resolve_category_weights(ai_cur)
    weights_desc = "、".join(
        f"{k}:{'高权重' if v == 'high' else '低权重' if v == 'low' else '中权重'}"
        for k, v in weights_map.items()
    )

    prompt = "\n".join([
        "你是黄白团队的资深选题策划主编。请通读本周选题中台【参考库】收录的高表现素材（以及补充召回的历史高赞参考），结合账号选品标准与待拍商单，生成一份高质量的《本周选题分析总结简报》。",
        "",
        "【硬性策划与表达要求】",
        "1. 严格遵循黄白自然口语实操风格：严禁使用“接得住”“不会串”等生硬说法（改用“完全搞得定”“一直保持一致”“前后统一”等顺口大白话）。",
        "2. 重点做「跨参考组合提案 + 历史排重」：优先将 2～3 条互补的参考组合起来（主参考借前 3 秒惊艳成果或反差钩子，辅助参考借 3 步实操方法、开源工具或对比验证环节）；单条素材极具爆款改编潜力时也可单条深挖。",
        "3. 严格与【已有正式选题库】排重：已有正式选题拍过或定过题的相同切口必须换新场景或跳过。",
        "4. 若【近期 30 天待拍商单】非空且有自然贴合切口，可安排 1～2 个 track='deal_match' 的合作选题并关联真实 matchedDeal；不贴合绝不硬凑。",
        f"5. 共生成 {proposal_count} 个方向互补、可直接上选题会讨论定题的候选提案。",
        "6. references 中的 topicId 必须 100% 原样取自下方参考池的 id，严禁编造！",
        "",
        f"【品类权重】{weights_desc}",
        str(ai_cur.get("profilePrompt") or ""),
        "",
        f"【目标周表】{ctx.get('weekLabel') or ''}（本周参考 {ctx.get('analyzedRefCount') or 0} 条，历史补充 {ctx.get('historyRecallCount') or 0} 条）",
        "【近期 30 天待拍商单】",
        json.dumps(ctx.get("activeDeals") or [], ensure_ascii=False),
        "【已有正式选题库（必须排重）】",
        json.dumps(ctx.get("existingTopics") or [], ensure_ascii=False),
        "【本周新增参考素材池】",
        json.dumps(ctx.get("primaryReferences") or [], ensure_ascii=False),
        "【历史补充参考池】",
        json.dumps(ctx.get("historyReferences") or [], ensure_ascii=False),
        "",
        "请只输出合法 JSON 对象，字段包含 trendOverview (120-240字趋势风向)、hotKeywords (4-6个高频词数组)、proposals (提案数组，每项含 title, track, matchedDeal, typeTags, angle, description, tags, references:[{topicId, role, borrowPoint}])。",
    ])

    base_api = (os.environ.get("VF_GEMINI_BASE_URL") or "https://generativelanguage.googleapis.com/v1beta").rstrip("/")
    body_bytes = json.dumps(
        {
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": {"temperature": 0.45, "responseMimeType": "application/json"},
        },
        ensure_ascii=False,
    ).encode("utf-8")

    for model in ordered_models:
        url = f"{base_api}/models/{urllib.parse.quote(model, safe='')}:generateContent?key={urllib.parse.quote(gkey, safe='')}"
        req = urllib.request.Request(url, data=body_bytes, headers={"Content-Type": "application/json"}, method="POST")
        try:
            with opener.open(req, timeout=45) as resp:
                raw_payload = json.loads(resp.read().decode("utf-8", errors="replace"))
            parts = (((raw_payload.get("candidates") or [{}])[0].get("content") or {}).get("parts")) or []
            text_out = "\n".join(str(p.get("text") or "") for p in parts if isinstance(p, dict))
            parsed = _parse_json_object_from_text(text_out)
            if isinstance(parsed, dict) and isinstance(parsed.get("proposals"), list) and len(parsed["proposals"]) > 0:
                parsed["trendOverview"] = sanitize_huangbai_wording(str(parsed.get("trendOverview") or ""))
                for prop in parsed["proposals"]:
                    if isinstance(prop, dict):
                        prop["title"] = sanitize_huangbai_wording(str(prop.get("title") or ""))
                        prop["angle"] = sanitize_huangbai_wording(str(prop.get("angle") or ""))
                        prop["description"] = sanitize_huangbai_wording(str(prop.get("description") or ""))
                        if isinstance(prop.get("references"), list):
                            for ref in prop["references"]:
                                if isinstance(ref, dict) and "borrowPoint" in ref:
                                    ref["borrowPoint"] = sanitize_huangbai_wording(str(ref.get("borrowPoint") or ""))
                return parsed, model
        except Exception:
            continue
    return None, ""


def run_weekly_topic_summary_task(
    base_url: str,
    workbench_api_key: str,
    task: dict[str, Any],
    gemini_api_key: str = "",
    log_fn=_flush_print,
) -> dict[str, Any]:
    task_id = str(task.get("id") or task.get("runId") or "").strip()
    attempt_id = str(task.get("attemptId") or "").strip()
    rule_id = str(task.get("ruleId") or "").strip()
    rule_name = str(task.get("ruleName") or "本周选题分析总结").strip()
    trigger_source = "schedule" if task.get("triggerSource") == "schedule" else "manual"
    sum_cfg = task.get("summaryConfig") if isinstance(task.get("summaryConfig"), dict) else {}
    week_start_req = str(task.get("weekStart") or "").strip()
    started_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    ctx_req: dict[str, Any] = {
        **({"ruleId": rule_id} if rule_id else {}),
        **({"summaryConfig": sum_cfg} if sum_cfg else {}),
        **({"weekStart": week_start_req} if week_start_req else {}),
        **({"aiCuration": task["aiCuration"]} if isinstance(task.get("aiCuration"), dict) else {}),
    }
    ctx = _post_workbench_https(base_url, workbench_api_key, "topics.prepareWeeklySummaryContext", ctx_req)
    analyzed_cnt = int(ctx.get("analyzedRefCount") or 0)
    week_label = str(ctx.get("weekLabel") or ctx.get("weekStart") or "本周")

    if callable(log_fn):
        log_fn(f"已加载 {week_label} 参考素材上下文：主力参考 {analyzed_cnt} 条，历史召回 {ctx.get('historyRecallCount') or 0} 条")

    ai_parsed = None
    used_model = ""
    if analyzed_cnt > 0:
        ai_parsed, used_model = call_gemini_weekly_summary(ctx, api_key=gemini_api_key)

    save_payload: dict[str, Any] = {
        "runId": task_id,
        "taskId": task_id if task_id.startswith("qtask-") else "",
        **({"attemptId": attempt_id} if attempt_id else {}),
        **({"ruleId": rule_id} if rule_id else {}),
        "ruleName": rule_name,
        "triggerSource": trigger_source,
        "weekStart": ctx.get("weekStart") or week_start_req,
        "summaryConfig": ctx.get("summaryConfig") or sum_cfg,
        "startedAt": started_at,
        "analyzedRefCount": analyzed_cnt,
        "historyRecallCount": int(ctx.get("historyRecallCount") or 0),
        "excludedExistingTopicsCount": int(ctx.get("excludedExistingTopicsCount") or 0),
    }
    if isinstance(ai_parsed, dict):
        save_payload.update({
            "generationMode": "ai",
            "model": used_model,
            "trendOverview": ai_parsed.get("trendOverview") or "",
            "hotKeywords": ai_parsed.get("hotKeywords") or [],
            "proposals": ai_parsed.get("proposals") or [],
        })
    else:
        save_payload["generationMode"] = "heuristic"

    saved = _post_workbench_https(base_url, workbench_api_key, "topics.saveWeeklySummary", save_payload)
    summary_obj = saved.get("summary") if isinstance(saved.get("summary"), dict) else {}
    proposals_out = summary_obj.get("proposals") if isinstance(summary_obj.get("proposals"), list) else []
    return {
        "ok": True,
        "runId": saved.get("runId") or task_id,
        "weekStart": summary_obj.get("weekStart") or ctx.get("weekStart"),
        "weekLabel": summary_obj.get("weekLabel") or week_label,
        "analyzedRefCount": analyzed_cnt,
        "proposalCount": len(proposals_out),
        "generationMode": summary_obj.get("generationMode") or save_payload["generationMode"],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="向量森林选题参考视频 AI 看片总结与封面补全执行器")
    parser.add_argument("--url", default=os.environ.get("VF_WORKBENCH_URL", "").strip(), help="工作台 HTTPS 地址")
    parser.add_argument("--limit", type=int, default=60, help="单轮最多处理条数")
    parser.add_argument(
        "--kb-results-dir",
        default=str(Path.home() / "orca/projects/Home/topic-reference-kb/batches/results"),
        help="历史 AI 拆解结果目录（可选，用于直接恢复被英文覆盖的历史中文标题）",
    )
    parser.add_argument(
        "--kb-root-dir",
        default=str(Path.home() / "orca/projects/Home/topic-reference-kb"),
        help="本机历史参考库根目录（含 covers/ 与 data/reference_library.json，用于毫秒级零网络恢复历史封面）",
    )
    parser.add_argument("--max-attempts", type=int, default=3, help="单条最大补抓尝试上限")
    parser.add_argument("--max-rounds", type=int, default=45, help="循环模式最大轮数")
    parser.add_argument("--only-missing-cover", action="store_true", help="仅处理缺封面条目")
    parser.add_argument("--loop", action="store_true", help="循环处理直至待补全队列清空")
    parser.add_argument("--no-ego-cover-recovery", action="store_true", help="禁用 Ego Lite 封面兜底补抓")
    args = parser.parse_args()

    wb_key = os.environ.get("VF_AUTOMATION_API_KEY", "").strip()
    if not args.url or not wb_key:
        print("错误：请通过环境变量设置 VF_WORKBENCH_URL 与 VF_AUTOMATION_API_KEY", file=sys.stderr)
        return 2

    rounds = 0
    total_processed = 0
    while True:
        rounds += 1
        res = run_backfill_once(
            base_url=args.url,
            workbench_api_key=wb_key,
            limit=args.limit,
            kb_results_dir=args.kb_results_dir,
            kb_root_dir=args.kb_root_dir,
            max_attempts=args.max_attempts,
            only_missing_cover=args.only_missing_cover,
            allow_ego_cover_recovery=(not args.no_ego_cover_recovery and os.environ.get("VF_DISABLE_EGO_COVER_RECOVERY") != "1"),
        )
        processed = int(res.get("processed") or 0)
        updated_cnt = int(res.get("updated") or 0)
        total_processed += updated_cnt
        rem = max(0, int(res.get("totalPending") or 0) - processed)
        print(f"=== 第 {rounds} 轮完成：扫描 {processed} 条，提交更新 {updated_cnt} 条，预计剩余待处理 {rem} 条 ===")
        if not args.loop or processed == 0 or updated_cnt == 0 or rem == 0 or rounds >= max(1, args.max_rounds):
            break
    print(json.dumps({"ok": True, "rounds": rounds, "totalProcessed": total_processed}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
