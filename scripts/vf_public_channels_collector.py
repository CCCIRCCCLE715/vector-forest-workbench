#!/usr/bin/env python3
"""
向量森林 · 免登录公开三渠道（YouTube / GitHub 周星标榜 / HelloGitHub 相关精选）直连采集模块

设计原则：
1. 全程免浏览器 Cookie、免扫码登录，零封号与滑块风控风险；
2. 海外流量自动优先走本机代理并支持直连回退，国内接口优先直连；
3. GitHub 周榜聚焦 `since=weekly` 本周新增 Star 最多且具备可视化/AI/设计/编程/效率选题潜力的项目（支持官方 Search API 兜底）；
4. HelloGitHub 聚焦与黄白账号 6 大方向（AIGC、Vibe Coding、设计视觉、AI 办公提效、AI 内容、创意交互工具）相关的精选开源项目，并自动补齐星标、中文亮点、项目截图与双链接。
"""

from __future__ import annotations

import html
import ipaddress
import json
import os
import re
import socket
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from vf_topic_ai_analyzer import (
    clean_title_noise,
    detect_local_proxy,
    download_image_as_data_url,
    resolve_ytdlp_bin,
    sanitize_huangbai_wording,
)

SH_TZ = ZoneInfo("Asia/Shanghai")
DESKTOP_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

# 与黄白 6 大内容方向高度相关的信号词（用于开源项目相关性判定与离线分类兜底）
RELEVANCE_RULES: list[tuple[str, re.Pattern[str]]] = [
    (
        "AIGC教程",
        re.compile(
            r"(?:\baigc\b|\bdiffusion\b|\bcomfyui\b|\bstable[- ]?diffusion\b|\bflux\b|\blora\b|"
            r"\btext[- ]to[- ](?:video|image|3d|audio|speech)\b|\bimage[- ]to[- ]video\b|"
            r"\btts\b|\bvoice[- ]?clon|\bspeech\b|\bavatar\b|\bdigital[- ]?human\b|\blip[- ]?sync\b|"
            r"\bvideo[- ]?(?:gen|edit|upscal|matting)\b|\binpaint|\boutpaint|\b3d[- ]?gen|\bnerf\b|\bgaussian[- ]?splat|"
            r"生图|生视频|文生图|图生视频|文生视频|视频生成|图像生成|语音合成|配音|音色克隆|数字人|换脸|抠像|高清修复|超分|定格动画|分镜|短剧|三维生成)",
            re.IGNORECASE,
        ),
    ),
    (
        "VibeCoding教程",
        re.compile(
            r"(?:\bvibe[- ]?coding\b|\bclaude[- ]?code\b|\bcursor\b|\bcodex\b|\bwindsurf\b|\bcopilot\b|"
            r"\bcoding[- ]?agent\b|\bcode[- ]?gen|\bapp[- ]?builder\b|\bweb[- ]?builder\b|\blow[- ]?code\b|"
            r"\bmcp\b|\bmodel[- ]?context[- ]?protocol\b|\bbrowser[- ]?use\b|\bcomputer[- ]?use\b|\bplaywright\b|"
            r"\bcli\b|\bterminal\b|\btui\b|\bnextjs\b|\breact\b|\bshadcn\b|\bthree\.?js\b|\bwebgl\b|"
            r"AI\s*编程|代码生成|一句话生成|交互网页|小游戏|小工具|命令行|终端|自动化脚本|开源应用|桌面应用)",
            re.IGNORECASE,
        ),
    ),
    (
        "设计教程",
        re.compile(
            r"(?:\bblender\b|\bfigma\b|\bcanvas\b|\bsvg\b|\banimation\b|\bmotion[- ]?graphics?\b|"
            r"\bposter\b|\btypography\b|\bcolor[- ]?palette\b|\bui[- ]?ux\b|\bdesign[- ]?system\b|"
            r"\bshader\b|\bparallax\b|\binfographic\b|\bimage[- ]?editor\b|\bphoto[- ]?edit|"
            r"设计|海报|封面|配色|字体|排版|动效|动画|建模|渲染|修图|图像处理|视觉|插画|信息图|视差)",
            re.IGNORECASE,
        ),
    ),
    (
        "AI办公教程",
        re.compile(
            r"(?:\bworkflow\b|\bautomation\b|\brpa\b|\bocr\b|\bpdf\b|\bppt\b|\bslides?\b|\bmarkdown\b|"
            r"\bnotion\b|\bobsidian\b|\bfeishu\b|\blark\b|\bwechat\b|\bscraper\b|\bcrawler\b|"
            r"\btranscri(?:be|pt)\b|\bwhisper\b|\bsummariz|\bknowledge[- ]?base\b|\brag\b|\bnote[- ]?taking\b|"
            r"办公|效率|工作流|自动化|文档|演示文稿|幻灯片|表格|转写|会议纪要|知识库|检索|翻译|爬虫|抓取|批量|发票|简历|邮件)",
            re.IGNORECASE,
        ),
    ),
    (
        "AI内容",
        re.compile(
            r"(?:\bllm\b|\bgpt\b|\bclaude\b|\bgemini\b|\bdeepseek\b|\bqwen\b|\bllama\b|\bmistral\b|"
            r"\bagent(?:s|ic)?\b|\bmulti[- ]?agent\b|\bprompt\b|\bopen[- ]?source[- ]?ai\b|\bai[- ]?assistant\b|"
            r"\bchatbot\b|\bmultimodal\b|\bvision[- ]?language\b|\bvlm\b|\bollama\b|"
            r"大模型|智能体|人工智能|\bAI\b|多模态|提示词|开源模型|本地部署|对话助手)",
            re.IGNORECASE,
        ),
    ),
]

# 明确偏底层运维/内核/刷题/纯安全渗透等不适合黄白自媒体拍视频的排除模式（仅在未命中强视觉/AI应用词时生效）
HARD_IRRELEVANT_RE = re.compile(
    r"(?:\bleetcode\b|面试八股|八股文|刷题|\bkernel[- ]?module\b|\bebpf\b|\bRTOS\b|嵌入式驱动)",
    re.IGNORECASE,
)

KNOWN_TOOL_NAMES = [
    "Claude Code",
    "Cursor",
    "Codex",
    "ComfyUI",
    "Blender",
    "Seedance",
    "Flux",
    "DeepSeek",
    "Qwen",
    "Gemini",
    "Ollama",
    "Playwright",
    "MCP",
    "Whisper",
    "FFmpeg",
    "Three.js",
    "Next.js",
    "Figma",
]


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _host_matches_allowed(host: str, allowed_hosts: tuple[str, ...] | None) -> bool:
    if not allowed_hosts:
        return True
    h = (host or "").strip().lower().rstrip(".")
    for dom in allowed_hosts:
        d = dom.strip().lower().lstrip(".")
        if h == d or h.endswith("." + d):
            return True
    return False


def _is_safe_public_url(raw_url: str, allowed_hosts: tuple[str, ...] | None = None) -> tuple[bool, str]:
    try:
        parsed = urllib.parse.urlparse((raw_url or "").strip())
    except Exception:
        return False, "URL 解析失败"
    if parsed.scheme not in ("http", "https"):
        return False, "仅支持 http/https 协议"
    if parsed.username or parsed.password:
        return False, "不允许包含认证凭据的 URL"
    host = (parsed.hostname or "").strip().lower().strip("[]")
    if not host or host in ("localhost", "ip6-localhost", "metadata.google.internal") or host.endswith((".local", ".internal", ".localhost")) or "." not in host:
        return False, "拒绝访问本机或内网主机名"
    if not _host_matches_allowed(host, allowed_hosts):
        return False, f"域名不在允许范围内 ({host})"
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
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


def _build_openers(prefer_proxy: bool = True, proxy_url: str = "") -> list[tuple[bool, urllib.request.OpenerDirector]]:
    eff_proxy = (proxy_url or detect_local_proxy() or "").strip()
    direct = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())
    if not eff_proxy:
        return [(False, direct)]
    proxied = urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": eff_proxy, "https": eff_proxy}),
        _NoRedirectHandler(),
    )
    return [(True, proxied), (False, direct)] if prefer_proxy else [(False, direct), (True, proxied)]


def _http_get_text(
    url: str,
    *,
    prefer_proxy: bool = True,
    proxy_url: str = "",
    headers: dict[str, str] | None = None,
    timeout: int = 15,
    max_bytes: int = 1_800_000,
    allowed_hosts: tuple[str, ...] | None = None,
) -> str:
    # 先做协议、凭据、白名单域名与字面量内网 IP 静态拦截；走直连时强制 DNS 公网 IP 校验防 SSRF
    parsed_init = urllib.parse.urlparse((url or "").strip())
    init_host = (parsed_init.hostname or "").strip().lower().strip("[]")
    if parsed_init.scheme not in ("http", "https") or parsed_init.username or parsed_init.password:
        raise RuntimeError("非法 URL 协议或包含凭据")
    if not init_host or init_host in ("localhost", "ip6-localhost", "metadata.google.internal") or init_host.endswith((".local", ".internal", ".localhost")) or "." not in init_host:
        raise RuntimeError(f"安全策略拦截本机或内网地址 ({init_host or 'empty'})")
    if not _host_matches_allowed(init_host, allowed_hosts):
        raise RuntimeError(f"目标域名不在允许范围内 ({init_host})")
    try:
        lit_ip = ipaddress.ip_address(init_host)
        if lit_ip.is_private or lit_ip.is_loopback or lit_ip.is_link_local or lit_ip.is_multicast or lit_ip.is_reserved or lit_ip.is_unspecified:
            raise RuntimeError(f"安全策略拦截非公网 IP ({init_host})")
    except ValueError:
        pass

    req_headers = {
        "User-Agent": DESKTOP_UA,
        "Accept": "text/html,application/xhtml+xml,application/json,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        **(headers or {}),
    }
    last_err: Exception | None = None
    for uses_proxy, opener in _build_openers(prefer_proxy=prefer_proxy, proxy_url=proxy_url):
        current_url = url
        try:
            for _hop in range(4):
                if not uses_proxy:
                    ok_safe, reason_safe = _is_safe_public_url(current_url, allowed_hosts=allowed_hosts)
                    if not ok_safe:
                        raise RuntimeError(reason_safe)
                else:
                    hop_parsed = urllib.parse.urlparse(current_url)
                    hop_host = (hop_parsed.hostname or "").strip().lower().strip("[]")
                    if hop_parsed.scheme not in ("http", "https") or hop_parsed.username or hop_parsed.password or not _host_matches_allowed(hop_host, allowed_hosts):
                        raise RuntimeError(f"重定向目标被安全策略拦截 ({hop_host})")
                    try:
                        hop_ip = ipaddress.ip_address(hop_host)
                        if hop_ip.is_private or hop_ip.is_loopback or hop_ip.is_link_local or hop_ip.is_multicast or hop_ip.is_reserved or hop_ip.is_unspecified:
                            raise RuntimeError(f"重定向目标指向非公网 IP ({hop_host})")
                    except ValueError:
                        pass
                req = urllib.request.Request(current_url, headers=req_headers)
                try:
                    with opener.open(req, timeout=timeout) as resp:
                        if resp.status in (301, 302, 303, 307, 308):
                            loc = resp.headers.get("Location") if resp.headers else ""
                            if not loc:
                                raise RuntimeError(f"HTTP {resp.status} 缺少重定向目标")
                            current_url = urllib.parse.urljoin(current_url, loc)
                            continue
                        raw = resp.read(max_bytes)
                        return raw.decode("utf-8", errors="replace")
                except urllib.error.HTTPError as herr:
                    if herr.code in (301, 302, 303, 307, 308):
                        loc = herr.headers.get("Location") if herr.headers else ""
                        if not loc:
                            raise
                        current_url = urllib.parse.urljoin(current_url, loc)
                        continue
                    raise
            raise RuntimeError("重定向次数超过上限 (3 次)")
        except Exception as exc:
            last_err = exc
            if "安全策略拦截" in str(exc) or "不在允许范围内" in str(exc) or "本机或内网" in str(exc):
                break
            continue
    if last_err:
        raise last_err
    raise RuntimeError(f"无法读取 {url}")


def _extract_known_tools(text: str) -> list[str]:
    found: list[str] = []
    lower = text.lower()
    for tool in KNOWN_TOOL_NAMES:
        if tool.lower() in lower and tool not in found:
            found.append(tool)
    return found[:8]


def evaluate_open_source_relevance(
    title: str,
    summary: str,
    tags: list[str] | None = None,
    primary_lang: str = "",
    extra_keywords: list[str] | None = None,
) -> tuple[bool, list[str], list[str]]:
    """判断开源项目是否与黄白账号内容方向相关，并返回初步 6 大分类标签与涉及工具。"""
    tag_str = " ".join(str(t or "") for t in (tags or []))
    combined = f"{title}\n{summary}\n{tag_str}\n{primary_lang}".strip()
    if not combined:
        return False, [], []

    matched_cats: list[str] = []
    for cat_name, pattern in RELEVANCE_RULES:
        if pattern.search(combined):
            matched_cats.append(cat_name)

    if extra_keywords:
        lower_c = combined.lower()
        for kw in extra_keywords:
            clean_kw = str(kw or "").strip().lower()
            if len(clean_kw) >= 2 and clean_kw in lower_c and not matched_cats:
                matched_cats.append("其他灵感")
                break

    if HARD_IRRELEVANT_RE.search(combined) and "AIGC教程" not in matched_cats and "设计教程" not in matched_cats:
        return False, [], []

    if not matched_cats:
        return False, [], []

    # 优先保留更具体的教程/创作分类，把泛化的 AI内容 排在具体分类之后
    specific = [c for c in matched_cats if c != "AI内容"]
    ordered_cats = (specific + (["AI内容"] if "AI内容" in matched_cats else []))[:2]
    tools = _extract_known_tools(combined)
    return True, ordered_cats, tools


def _parse_int_from_text(raw: Any) -> int | None:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        return max(0, int(raw))
    s = str(raw or "").strip().replace(",", "").replace(" ", "")
    if not s:
        return None
    m = re.match(r"^(\d+(?:\.\d+)?)([kKmMwW万])?$", s)
    if m:
        num = float(m.group(1))
        unit = (m.group(2) or "").lower()
        if unit == "k":
            num *= 1000
        elif unit == "m":
            num *= 1_000_000
        elif unit in ("w", "万"):
            num *= 10_000
        return max(0, int(round(num)))
    digits = re.search(r"\d+", s)
    return int(digits.group(0)) if digits else None


def _format_upload_date(raw_date: Any) -> str:
    s = str(raw_date or "").strip()
    if re.fullmatch(r"\d{8}", s):
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    if re.match(r"^\d{4}-\d{2}-\d{2}", s):
        return s[:10]
    return ""


def _run_ytdlp_json(args_list: list[str], timeout_s: int = 24) -> dict[str, Any] | None:
    ytdlp_bin = resolve_ytdlp_bin()
    if not ytdlp_bin:
        raise RuntimeError("本机未找到 yt-dlp，无法执行 YouTube 免登录采集")
    proc = subprocess.run(
        [ytdlp_bin, "--no-warnings", *args_list],
        capture_output=True,
        text=True,
        timeout=timeout_s,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        err_tail = ((proc.stderr or proc.stdout or "").strip().splitlines()[-1:] or ["yt-dlp 无输出"])[0]
        raise RuntimeError(err_tail[:180])
    for line in reversed(proc.stdout.strip().splitlines()):
        line = line.strip()
        if line.startswith("{"):
            return json.loads(line)
    return None


def _enrich_youtube_video_detail(video_id: str, proxy_url: str = "") -> dict[str, Any] | None:
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id):
        return None
    eff_proxy = (proxy_url or detect_local_proxy() or "").strip()
    proxy_args = ["--proxy", eff_proxy] if eff_proxy else []
    watch_url = f"https://www.youtube.com/watch?v={video_id}"
    info = _run_ytdlp_json(
        ["--no-playlist", "--socket-timeout", "10", *proxy_args, "--dump-single-json", "--no-download", watch_url],
        timeout_s=20,
    )
    return info if isinstance(info, dict) else None


def scrape_youtube_keyword(
    keyword: str,
    min_likes: int = 500,
    max_items: int = 8,
    days: int = 7,
    proxy_url: str = "",
) -> dict[str, Any]:
    """按关键词检索 YouTube 近期高赞/高播视频（支持中文与英文关键词，全程免登录）。"""
    kw = str(keyword or "").strip()
    if not kw:
        return {"status": "ok", "scanned": 0, "items": []}

    eff_proxy = (proxy_url or detect_local_proxy() or "").strip()
    proxy_args = ["--proxy", eff_proxy] if eff_proxy else []

    # sp=EgIIAw%3D%3D 为 YouTube 原生「本周上传（This week）」过滤参数；若窗口 > 10 天则切换「本月（EgIIBA%3D%3D）」
    sp_param = "EgIIAw%3D%3D" if days <= 10 else ("EgIIBA%3D%3D" if days <= 35 else "")
    encoded_q = urllib.parse.quote_plus(kw)
    search_url = f"https://www.youtube.com/results?search_query={encoded_q}" + (f"&sp={sp_param}" if sp_param else "")

    flat_data: dict[str, Any] | None = None
    try:
        flat_data = _run_ytdlp_json(
            [
                "--flat-playlist",
                "--playlist-end",
                str(max(12, min(25, max_items * 3))),
                "--socket-timeout",
                "10",
                *proxy_args,
                "--dump-single-json",
                search_url,
            ],
            timeout_s=25,
        )
    except Exception:
        flat_data = None

    if not flat_data or not flat_data.get("entries"):
        try:
            flat_data = _run_ytdlp_json(
                [
                    "--flat-playlist",
                    "--socket-timeout",
                    "10",
                    *proxy_args,
                    "--dump-single-json",
                    f"ytsearch{max(10, min(20, max_items * 2))}:{kw}",
                ],
                timeout_s=25,
            )
        except Exception as exc:
            return {"status": "failed", "error": f"YouTube 检索异常: {str(exc)[:160]}", "scanned": 0, "items": []}

    raw_entries = [e for e in (flat_data.get("entries") or []) if isinstance(e, dict)]
    scanned_count = len(raw_entries)
    if not raw_entries:
        return {"status": "ok", "scanned": 0, "items": []}

    # 按播放量优先挑候选拉取精确点赞数与发布日，避免逐条探测耗时过长
    min_views_hint = max(0, min_likes * 12)
    candidates: list[dict[str, Any]] = []
    for ent in raw_entries:
        vid = str(ent.get("id") or "").strip()
        if not re.fullmatch(r"[A-Za-z0-9_-]{11}", vid):
            u_m = re.search(r"(?:v=|/shorts/|youtu\.be/)([A-Za-z0-9_-]{11})", str(ent.get("url") or ""))
            vid = u_m.group(1) if u_m else ""
        if not vid:
            continue
        vc = _parse_int_from_text(ent.get("view_count"))
        if min_likes > 0 and vc is not None and vc < min_views_hint:
            continue
        candidates.append({**ent, "id": vid, "_views": vc or 0})

    candidates.sort(key=lambda x: x.get("_views", 0), reverse=True)
    cutoff_date = (datetime.now(SH_TZ) - timedelta(days=max(1, days))).strftime("%Y-%m-%d")

    kept_items: list[dict[str, Any]] = []
    detail_budget = min(len(candidates), max(6, max_items * 2))
    for cand in candidates[:detail_budget]:
        if len(kept_items) >= max_items:
            break
        vid = cand["id"]
        detail = None
        try:
            detail = _enrich_youtube_video_detail(vid, proxy_url=eff_proxy)
        except Exception:
            detail = None

        src = detail if isinstance(detail, dict) else cand
        pub_date = _format_upload_date(src.get("upload_date"))
        if not pub_date and isinstance(src.get("timestamp"), (int, float)) and src["timestamp"] > 0:
            pub_date = datetime.fromtimestamp(float(src["timestamp"]), tz=SH_TZ).strftime("%Y-%m-%d")
        if days > 0 and pub_date and pub_date < cutoff_date:
            continue

        likes_num = _parse_int_from_text(src.get("like_count"))
        views_num = _parse_int_from_text(src.get("view_count")) or cand.get("_views") or 0
        comments_num = _parse_int_from_text(src.get("comment_count"))
        # 部分创作者隐藏精确点赞数时，仅在播放量显著超标（>= min_likes * 35）时按估算达标放行，否则严格校验点赞数
        if min_likes > 0:
            if likes_num is not None:
                if likes_num < min_likes:
                    continue
            elif views_num < min_likes * 35:
                continue

        title = clean_title_noise(str(src.get("title") or cand.get("title") or "").strip())
        if not title:
            continue
        author = str(src.get("uploader") or src.get("channel") or cand.get("uploader") or "").strip()
        desc = sanitize_huangbai_wording(str(src.get("description") or "").strip())[:1600]
        thumb = str(src.get("thumbnail") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg").strip()
        dur = _parse_int_from_text(src.get("duration") or cand.get("duration"))

        kept_items.append(
            {
                "platform": "youtube",
                "sourcePostId": f"youtube:{vid}",
                "postId": vid,
                "url": f"https://www.youtube.com/watch?v={vid}",
                "title": title,
                "author": author,
                "description": desc or title,
                "likes": likes_num if likes_num is not None else max(min_likes, views_num // 35),
                "views": views_num if views_num > 0 else None,
                "comments": comments_num,
                "duration": dur,
                "published_at": pub_date,
                "cover_url": thumb,
                "keyword": kw,
                "capture_mode": "weekly_search",
            }
        )

    return {"status": "ok", "scanned": scanned_count, "items": kept_items}


def scrape_youtube_channel_target(
    target_val: str,
    min_likes: int = 0,
    max_items: int = 6,
    days: int = 14,
    proxy_url: str = "",
) -> dict[str, Any]:
    """定点追更指定 YouTube 博主频道（支持 @handle、频道主页链接或 YouTube RSS 地址）。"""
    raw = str(target_val or "").strip()
    if not raw:
        return {"status": "failed", "error": "缺少 YouTube 频道地址或 @账号名", "scanned": 0, "items": []}

    eff_proxy = (proxy_url or detect_local_proxy() or "").strip()
    proxy_args = ["--proxy", eff_proxy] if eff_proxy else []
    allowed_yt_hosts = ("youtube.com", "youtu.be")

    video_ids: list[str] = []
    if raw.startswith(("http://", "https://")):
        sp_u = urllib.parse.urlsplit(raw)
        host_lower = (sp_u.hostname or "").strip().lower().strip("[]")
        if sp_u.username or sp_u.password or not _host_matches_allowed(host_lower, allowed_yt_hosts):
            return {
                "status": "failed",
                "error": f"仅支持合法的 YouTube 频道或订阅链接 (收到域名: {host_lower or '无效'})",
                "scanned": 0,
                "items": [],
            }
        # 剥离分享追踪参数，规范化路径（防止把 /videos 拼进 ?si=... 查询串末尾）
        qs_pairs = [
            (k, v)
            for k, v in urllib.parse.parse_qsl(sp_u.query, keep_blank_values=False)
            if not re.match(r"^(?:si|feature|pp|utm_.*)$", k, re.I)
        ]
        clean_path = (sp_u.path or "").rstrip("/")
        # 兼容单条 YouTube 视频链接
        single_vid = ""
        if host_lower == "youtu.be":
            cand_id = clean_path.lstrip("/").split("/")[0]
            if re.fullmatch(r"[A-Za-z0-9_-]{11}", cand_id):
                single_vid = cand_id
        elif clean_path == "/watch":
            v_param = dict(qs_pairs).get("v", "")
            if re.fullmatch(r"[A-Za-z0-9_-]{11}", v_param):
                single_vid = v_param
        else:
            m_short = re.match(r"^/(?:shorts|embed|live)/([A-Za-z0-9_-]{11})(?:/|$)", clean_path)
            if m_short:
                single_vid = m_short.group(1)

        if single_vid:
            video_ids = [single_vid]
            channel_url = f"https://www.youtube.com/watch?v={single_vid}"
        else:
            if clean_path != "/feeds/videos.xml" and not clean_path.endswith(("/videos", "/shorts", "/streams")) and "/playlist" not in clean_path:
                clean_path = f"{clean_path}/videos" if clean_path else "/videos"
            clean_query = urllib.parse.urlencode(qs_pairs)
            channel_url = urllib.parse.urlunsplit((sp_u.scheme, sp_u.netloc, clean_path, clean_query, ""))
    elif raw.startswith("@"):
        handle_clean = raw.split("?")[0].split("#")[0].rstrip("/")
        if not re.fullmatch(r"@[\w.\-]+", handle_clean):
            return {"status": "failed", "error": "无效的 YouTube @频道名格式", "scanned": 0, "items": []}
        channel_url = f"https://www.youtube.com/{handle_clean}/videos"
    else:
        handle_clean = raw.lstrip("@").split("/")[0].split("?")[0].strip()
        if not re.fullmatch(r"[\w.\-]+", handle_clean):
            return {"status": "failed", "error": "无效的 YouTube 频道标识格式", "scanned": 0, "items": []}
        channel_url = f"https://www.youtube.com/@{handle_clean}/videos"

    # 若是公开 Atom Feed，严格限定 youtube.com 域名 + 公网 IP 校验后轻量 XML 解析
    if not video_ids and "/feeds/videos.xml" in channel_url:
        try:
            xml_text = _http_get_text(
                channel_url,
                prefer_proxy=True,
                proxy_url=eff_proxy,
                timeout=15,
                allowed_hosts=("youtube.com",),
            )
            root = ET.fromstring(xml_text)
            for entry in root.findall(".//{http://www.w3.org/2005/Atom}entry"):
                vid_el = entry.find("{http://www.youtube.com/xml/schemas/2015}videoId")
                if vid_el is not None and vid_el.text and re.fullmatch(r"[A-Za-z0-9_-]{11}", vid_el.text.strip()):
                    video_ids.append(vid_el.text.strip())
        except Exception as exc:
            return {"status": "failed", "error": f"YouTube 频道订阅源读取失败: {str(exc)[:150]}", "scanned": 0, "items": []}
    elif not video_ids:
        try:
            flat = _run_ytdlp_json(
                [
                    "--flat-playlist",
                    "--playlist-end",
                    str(max(8, max_items * 2)),
                    "--socket-timeout",
                    "10",
                    *proxy_args,
                    "--dump-single-json",
                    channel_url,
                ],
                timeout_s=25,
            )
            for ent in (flat or {}).get("entries") or []:
                if isinstance(ent, dict) and re.fullmatch(r"[A-Za-z0-9_-]{11}", str(ent.get("id") or "")):
                    video_ids.append(str(ent["id"]))
        except Exception as exc:
            return {"status": "failed", "error": f"YouTube 频道主页读取失败: {str(exc)[:150]}", "scanned": 0, "items": []}

    cutoff_date = (datetime.now(SH_TZ) - timedelta(days=max(1, days))).strftime("%Y-%m-%d")
    items: list[dict[str, Any]] = []
    for vid in video_ids[: max(6, max_items * 2)]:
        if len(items) >= max_items:
            break
        try:
            det = _enrich_youtube_video_detail(vid, proxy_url=eff_proxy)
        except Exception:
            det = None
        if not isinstance(det, dict):
            continue
        pub_date = _format_upload_date(det.get("upload_date"))
        if days > 0 and pub_date and pub_date < cutoff_date:
            continue
        likes_num = _parse_int_from_text(det.get("like_count"))
        if min_likes > 0 and likes_num is not None and likes_num < min_likes:
            continue
        author = str(det.get("uploader") or det.get("channel") or raw).strip()
        title = clean_title_noise(str(det.get("title") or "").strip())
        if not title:
            continue
        items.append(
            {
                "platform": "youtube",
                "sourcePostId": f"youtube:{vid}",
                "postId": vid,
                "url": f"https://www.youtube.com/watch?v={vid}",
                "title": title,
                "author": author,
                "description": sanitize_huangbai_wording(str(det.get("description") or title))[:1600],
                "likes": likes_num,
                "views": _parse_int_from_text(det.get("view_count")),
                "comments": _parse_int_from_text(det.get("comment_count")),
                "duration": _parse_int_from_text(det.get("duration")),
                "published_at": pub_date,
                "cover_url": str(det.get("thumbnail") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"),
                "keyword": f"频道:{author[:36]}",
                "capture_mode": "target_watch",
            }
        )
    return {"status": "ok", "scanned": len(video_ids), "items": items}


def _parse_github_trending_html(page_html: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    articles = re.findall(r"<article\b[^>]*class=[\"'][^\"']*Box-row[^\"']*[\"'][^>]*>(.*?)</article>", page_html, flags=re.S | re.I)
    for art in articles:
        h2_m = re.search(r"<h2\b[^>]*>.*?<a\b[^>]*href=[\"']/([^\"'/#?]+/[^\"'/#?]+)[\"']", art, flags=re.S | re.I)
        if not h2_m:
            continue
        full_name = h2_m.group(1).strip().strip("/")
        if full_name.count("/") != 1:
            continue
        owner, repo_name = full_name.split("/", 1)
        desc_m = re.search(r"<p\b[^>]*class=[\"'][^\"']*col-9[^\"']*[\"'][^>]*>(.*?)</p>", art, flags=re.S | re.I)
        desc = ""
        if desc_m:
            desc = " ".join(html.unescape(re.sub(r"<[^>]+>", " ", desc_m.group(1))).split()).strip()
        lang_m = re.search(r"itemprop=[\"']programmingLanguage[\"'][^>]*>(.*?)</span>", art, flags=re.S | re.I)
        lang = html.unescape(re.sub(r"<[^>]+>", "", lang_m.group(1))).strip() if lang_m else ""

        star_link_m = re.search(
            rf"href=[\"']/{re.escape(full_name)}/stargazers[\"'][^>]*>(.*?)</a>",
            art,
            flags=re.S | re.I,
        )
        total_stars = _parse_int_from_text(re.sub(r"<[^>]+>", "", star_link_m.group(1))) if star_link_m else None

        weekly_m = re.search(r"([\d,]+)\s+stars\s+this\s+week", art, flags=re.I)
        if not weekly_m:
            weekly_m = re.search(r"([\d,]+)\s+stars\s+(?:today|this\s+month)", art, flags=re.I)
        weekly_stars = _parse_int_from_text(weekly_m.group(1)) if weekly_m else None

        rows.append(
            {
                "full_name": full_name,
                "owner": owner,
                "repo": repo_name,
                "description": desc,
                "language": lang,
                "total_stars": total_stars or weekly_stars or 0,
                "weekly_stars": weekly_stars if weekly_stars is not None else (total_stars or 0),
            }
        )
    return rows


def _fetch_github_api_weekly_fallback(days: int = 7, proxy_url: str = "") -> list[dict[str, Any]]:
    since_date = (datetime.now(SH_TZ) - timedelta(days=max(7, min(21, days)))).strftime("%Y-%m-%d")
    q = urllib.parse.quote(f"created:>={since_date} stars:>=100")
    api_url = f"https://api.github.com/search/repositories?q={q}&sort=stars&order=desc&per_page=25"
    raw = _http_get_text(
        api_url,
        prefer_proxy=True,
        proxy_url=proxy_url,
        headers={"Accept": "application/vnd.github+json"},
        timeout=15,
    )
    payload = json.loads(raw)
    rows: list[dict[str, Any]] = []
    for repo in payload.get("items") or []:
        if not isinstance(repo, dict):
            continue
        full_name = str(repo.get("full_name") or "").strip()
        if "/" not in full_name:
            continue
        owner, repo_name = full_name.split("/", 1)
        stars = int(repo.get("stargazers_count") or 0)
        topics = [str(t) for t in (repo.get("topics") or []) if t]
        rows.append(
            {
                "full_name": full_name,
                "owner": owner,
                "repo": repo_name,
                "description": str(repo.get("description") or "").strip(),
                "language": str(repo.get("language") or "").strip(),
                "topics": topics,
                "total_stars": stars,
                "weekly_stars": stars,
                "published_at": str(repo.get("created_at") or "")[:10],
            }
        )
    return rows


def scrape_github_weekly_trending(
    min_weekly_stars: int = 200,
    max_items: int = 12,
    keywords: list[str] | None = None,
    only_relevant: bool = True,
    proxy_url: str = "",
) -> dict[str, Any]:
    """抓取 GitHub 每周上升 Star 最多的热门项目（Trending since=weekly + Search API 补充/兜底）。"""
    eff_proxy = (proxy_url or detect_local_proxy() or "").strip()
    seen_full: dict[str, dict[str, Any]] = {}
    trending_urls = [
        "https://github.com/trending?since=weekly",
        "https://github.com/trending/python?since=weekly",
        "https://github.com/trending/typescript?since=weekly",
    ]
    last_error = ""
    for t_url in trending_urls:
        try:
            page_html = _http_get_text(t_url, prefer_proxy=True, proxy_url=eff_proxy, timeout=15)
            for r in _parse_github_trending_html(page_html):
                key = r["full_name"].lower()
                if key not in seen_full or (r["weekly_stars"] > seen_full[key]["weekly_stars"]):
                    seen_full[key] = r
        except Exception as exc:
            last_error = str(exc)
            continue

    # 补充近 7 天全新爆火的高星新仓库（防止刚发布 2~3 天的新 AI 工具尚未挤进全语言总榜）
    try:
        for r in _fetch_github_api_weekly_fallback(days=7, proxy_url=eff_proxy):
            key = r["full_name"].lower()
            if key not in seen_full:
                seen_full[key] = r
    except Exception as exc:
        if not seen_full and not last_error:
            last_error = str(exc)

    if not seen_full:
        return {
            "status": "failed",
            "error": f"GitHub 周趋势榜读取失败: {(last_error or '无有效数据')[:160]}",
            "scanned": 0,
            "items": [],
        }

    all_rows = sorted(seen_full.values(), key=lambda x: (int(x.get("weekly_stars") or 0), int(x.get("total_stars") or 0)), reverse=True)
    scanned_count = len(all_rows)
    today_str = datetime.now(SH_TZ).strftime("%Y-%m-%d")

    kept: list[dict[str, Any]] = []
    for row in all_rows:
        if len(kept) >= max_items:
            break
        weekly_stars = int(row.get("weekly_stars") or 0)
        total_stars = int(row.get("total_stars") or weekly_stars)
        if min_weekly_stars > 0 and weekly_stars < min_weekly_stars:
            continue

        full_name = row["full_name"]
        desc = row.get("description") or ""
        lang = row.get("language") or ""
        topics = row.get("topics") or []
        is_rel, matched_cats, tools = evaluate_open_source_relevance(
            full_name,
            desc,
            tags=topics,
            primary_lang=lang,
            extra_keywords=keywords,
        )
        if only_relevant and not is_rel:
            continue

        type_tags = matched_cats or ["VibeCoding教程"]
        og_cover = f"https://opengraph.githubassets.com/1/{full_name}"
        cover_data = download_image_as_data_url(og_cover, "github", eff_proxy) or og_cover
        weekly_fmt = f"{weekly_stars / 1000:.1f}k".replace(".0k", "k") if weekly_stars >= 1000 else str(weekly_stars)
        total_fmt = f"{total_stars / 1000:.1f}k".replace(".0k", "k") if total_stars >= 1000 else str(total_stars)
        rich_desc = (
            f"GitHub 本周暴涨 +{weekly_stars:,} Star（当前总计 {total_stars:,} Star"
            f"{f' · 主语言 {lang}' if lang else ''}）。项目简介：{desc or full_name}"
        )

        kept.append(
            {
                "platform": "github",
                "mediaType": "repo",
                "sourcePostId": f"github:{full_name.lower()}",
                "postId": full_name,
                "url": f"https://github.com/{full_name}",
                "title": f"{full_name}：{desc[:90]}" if desc else full_name,
                "author": row["owner"],
                "description": sanitize_huangbai_wording(rich_desc)[:1800],
                "likes": weekly_stars,
                "likes_label": f"本周 +{weekly_fmt} (总 {total_fmt})",
                "views": total_stars,
                "published_at": row.get("published_at") or today_str,
                "cover_url": cover_data,
                "type_tags": type_tags,
                "tools_mentioned": tools,
                "keyword": "GitHub每周星标榜",
                "capture_mode": "trending_weekly",
            }
        )

    return {"status": "ok", "scanned": scanned_count, "items": kept}


def _fetch_github_repo_stars(full_name: str, proxy_url: str = "") -> int | None:
    if not full_name or full_name.count("/") != 1:
        return None
    owner, repo = full_name.split("/", 1)
    api_url = f"https://api.github.com/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(repo)}"
    try:
        raw = _http_get_text(
            api_url,
            prefer_proxy=True,
            proxy_url=proxy_url,
            headers={"Accept": "application/vnd.github+json"},
            timeout=10,
            max_bytes=250_000,
            allowed_hosts=("api.github.com",),
        )
        info = json.loads(raw)
        if isinstance(info, dict) and isinstance(info.get("stargazers_count"), (int, float)):
            return max(0, int(info["stargazers_count"]))
    except Exception:
        return None
    return None


def _fetch_hellogithub_repo_detail(full_name: str, proxy_url: str = "") -> dict[str, Any]:
    page_url = f"https://hellogithub.com/repository/{full_name}"
    try:
        page_html = _http_get_text(page_url, prefer_proxy=False, proxy_url=proxy_url, timeout=12, max_bytes=450_000)
    except Exception:
        return {}
    out: dict[str, Any] = {}
    og_m = re.search(r'<meta[^>]+property=["\']og:image["\'][^>]+content=["\']([^"\']+)["\']', page_html, re.I)
    if og_m:
        out["og_image"] = html.unescape(og_m.group(1).strip())
    nd_m = re.search(r'<script id="__NEXT_DATA__" type="application/json">(.*?)</script>', page_html, re.S)
    if nd_m:
        try:
            nd = json.loads(nd_m.group(1))
            repo = ((nd.get("props") or {}).get("pageProps") or {}).get("repo") or {}
            if isinstance(repo, dict):
                if isinstance(repo.get("stars"), (int, float)):
                    out["stars"] = int(repo["stars"])
                if repo.get("summary"):
                    out["summary"] = str(repo["summary"]).strip()
                if repo.get("title"):
                    out["title"] = str(repo["title"]).strip()
                if repo.get("url"):
                    out["github_url"] = str(repo["url"]).strip()
                if repo.get("volume_name"):
                    out["volume_name"] = str(repo["volume_name"]).strip()
                raw_tags = repo.get("tags")
                if isinstance(raw_tags, list):
                    out["tags"] = [str(t.get("name") or "").strip() for t in raw_tags if isinstance(t, dict) and t.get("name")]
        except Exception:
            pass
    return out


def scrape_hellogithub_relevant(
    min_stars: int = 50,
    max_items: int = 10,
    keywords: list[str] | None = None,
    proxy_url: str = "",
) -> dict[str, Any]:
    """抓取 HelloGitHub 近期精选中与黄白账号 6 大方向（AI / 设计 / Vibe Coding / 办公效率）相关的开源项目。"""
    eff_proxy = (proxy_url or detect_local_proxy() or "").strip()
    api_bases = [
        "https://api.hellogithub.com/v1/",
        "https://abroad.hellogithub.com/v1/",
    ]
    raw_rows: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    last_err = ""

    # 同时扫描最新精选（featured + newest）与近期热门（all + hot），覆盖月刊与日常新推好项目
    query_variants = [
        "sort_by=featured&page=1&rank_by=newest&tid=all",
        "sort_by=featured&page=2&rank_by=newest&tid=all",
        "sort_by=all&page=1&rank_by=newest&tid=all",
    ]
    for qv in query_variants:
        fetched_page = False
        for base in api_bases:
            try:
                txt = _http_get_text(f"{base}?{qv}", prefer_proxy=False, proxy_url=eff_proxy, timeout=12)
                payload = json.loads(txt)
                data_list = payload.get("data")
                if isinstance(data_list, list) and data_list:
                    for entry in data_list:
                        if not isinstance(entry, dict):
                            continue
                        fn = str(entry.get("full_name") or entry.get("item_id") or "").strip()
                        if not fn or fn.lower() in seen_ids:
                            continue
                        seen_ids.add(fn.lower())
                        raw_rows.append(entry)
                    fetched_page = True
                    break
            except Exception as exc:
                last_err = str(exc)
                continue
        if not fetched_page and not raw_rows:
            continue

    if not raw_rows:
        return {
            "status": "failed",
            "error": f"HelloGitHub 精选接口读取失败: {(last_err or '空响应')[:160]}",
            "scanned": 0,
            "items": [],
        }

    scanned_count = len(raw_rows)
    kept: list[dict[str, Any]] = []

    for entry in raw_rows:
        if len(kept) >= max_items:
            break
        full_name = str(entry.get("full_name") or "").strip().strip("/")
        if "/" not in full_name:
            continue
        owner, repo_name = full_name.split("/", 1)
        cn_headline = clean_title_noise(str(entry.get("title") or "").strip())
        summary = sanitize_huangbai_wording(str(entry.get("summary") or entry.get("summary_en") or "").strip())
        lang = str(entry.get("primary_lang") or "").strip()

        # 第一轮先用列表摘要快速粗筛相关性，命中后再拉详情页补精确 Star 数、标签与实机截图
        prelim_ok, prelim_cats, prelim_tools = evaluate_open_source_relevance(
            f"{full_name} {cn_headline}",
            summary,
            primary_lang=lang,
            extra_keywords=keywords,
        )
        if not prelim_ok:
            continue

        detail = _fetch_hellogithub_repo_detail(full_name, proxy_url=eff_proxy)
        tags = detail.get("tags") or []
        full_summary = sanitize_huangbai_wording(str(detail.get("summary") or summary))
        is_rel, matched_cats, tools = evaluate_open_source_relevance(
            f"{full_name} {cn_headline}",
            full_summary,
            tags=tags,
            primary_lang=lang,
            extra_keywords=keywords,
        )
        if not is_rel:
            continue

        stars = detail.get("stars")
        if not isinstance(stars, int):
            stars = _fetch_github_repo_stars(full_name, proxy_url=eff_proxy)
        clicks = _parse_int_from_text(entry.get("clicks_total")) or 0
        # 严格只以真实 GitHub Star 数核对星标门槛，绝不用列表点击量 clicks_total 冒充 Star 数
        if min_stars > 0:
            if not isinstance(stars, int) or stars < min_stars:
                continue

        og_img = str(detail.get("og_image") or f"https://opengraph.githubassets.com/1/{full_name}").strip()
        cover_data = download_image_as_data_url(og_img, "hellogithub", eff_proxy) or og_img
        github_url = str(detail.get("github_url") or f"https://github.com/{full_name}").strip()
        updated_str = str(entry.get("updated_at") or "")[:10]
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", updated_str):
            updated_str = datetime.now(SH_TZ).strftime("%Y-%m-%d")

        display_title = f"{repo_name}：{cn_headline}" if cn_headline else full_name
        vol_prefix = f"【HelloGitHub {detail['volume_name']}】" if detail.get("volume_name") else "【HelloGitHub 精选】"
        tag_suffix = f"（标签：{' / '.join(tags[:5])}）" if tags else ""
        rich_desc = f"{vol_prefix}{full_name}{tag_suffix} — {full_summary}"

        stars_label = ""
        if isinstance(stars, int) and stars > 0:
            stars_label = f"{stars / 1000:.1f}k Star".replace(".0k", "k") if stars >= 1000 else f"{stars} Star"

        kept.append(
            {
                "platform": "hellogithub",
                "mediaType": "repo",
                "sourcePostId": f"hellogithub:{full_name.lower()}",
                "postId": full_name,
                "url": f"https://hellogithub.com/repository/{full_name}",
                "permanent_search_url": github_url,
                "title": display_title[:180],
                "author": owner,
                "description": sanitize_huangbai_wording(rich_desc)[:1800],
                "likes": stars if isinstance(stars, int) else None,
                "likes_label": stars_label,
                "views": clicks if clicks > 0 else None,
                "comments": _parse_int_from_text(entry.get("comment_total")),
                "published_at": updated_str,
                "cover_url": cover_data,
                "type_tags": matched_cats or prelim_cats or ["VibeCoding教程"],
                "tools_mentioned": tools or prelim_tools,
                "hashtags": [t for t in tags[:8] if t],
                "keyword": "HelloGitHub相关精选",
                "capture_mode": "trending_weekly",
            }
        )

    return {"status": "ok", "scanned": scanned_count, "items": kept}
