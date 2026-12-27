#!/usr/bin/env node
/**
 * 从 NAS 全量选题参考总库（topic-reference-kb）替换升级工作台选题中台的「参考视频库」数据，
 * 无损保留并补齐正式「选题库」卡片、项目关联、成员标星收藏、团队评论与已缓存视频，并批量同步封面图。
 *
 * 用法：
 *   node scripts/import-nas-reference-kb.mjs --kb-dir "/Volumes/SANDISK_ELE/黄白存储/topic-reference-kb" [--dry-run] [--skip-covers] [--concurrency 16]
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDb, resolveDataDirectory } from '../db.mjs'
import { readJson, storagePrefix, writeJson } from '../storage.mjs'
import { canonicalPostKey, redNoteUrl } from '../src/favorite-rules.js'
import {
  cleanScrapedTitleNoise,
  deriveChineseSummaryTitle,
  hasMeaningfulChineseTitle,
  isPlaceholderShareTitle,
  isSystemTopicSourceType,
  normalizeTopicTags,
  normalizeTopicTypeTags,
  sanitizeTopicWording,
  shanghaiDate,
  topicWeekEnd,
  topicWeekStart,
} from '../src/topic-week.js'
import { headObject, isTosEnabled } from '../volc-tos.mjs'
import { imageType, saveFavoriteCover, topicThumbObjectKey } from '../topic-parser.mjs'
import { cleanupTopicMedia } from '../topics.mjs'

const NAME_NORMALIZE = {
  鲍朴: '豹朴',
  弈伶: '奕伶',
}

function normalizeMemberName(raw) {
  const clean = String(raw || '').trim()
  return NAME_NORMALIZE[clean] || clean
}

export function deterministicUuid(seed) {
  const hex = createHash('sha256').update(`vf-nas-topic-kb:${seed}`).digest('hex').slice(0, 32).split('')
  hex[12] = '4'
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20, 32).join('')}`
}

export function kbCanonicalKey(url, fallbackPlatform = '') {
  const u = String(url || '').trim()
  if (!u) return ''
  let parsed
  try {
    parsed = new URL(u)
  } catch {
    return ''
  }
  const host = (parsed.hostname || '').toLowerCase()
  const path = (parsed.pathname || '').replace(/\/+$/, '')
  let plat = String(fallbackPlatform || '').toLowerCase().trim()

  if (host.includes('xiaohongshu.com') || host.includes('xhslink.com') || plat === 'xhs' || plat === 'xiaohongshu') {
    const m = path.match(/\/(?:explore|discovery\/item)\/([0-9a-fA-F]{16,32})/)
    if (m) return `xiaohongshu:${m[1].toLowerCase()}`
    plat = 'xiaohongshu'
  } else if (host.includes('douyin.com') || host.includes('iesdouyin.com') || plat === 'douyin') {
    const m = path.match(/\/(?:video|note|slides)\/(\d+)/)
    if (m) return `douyin:${m[1]}`
    const modalId = parsed.searchParams.get('modal_id')
    if (modalId && /^\d+$/.test(modalId)) return `douyin:${modalId}`
    plat = 'douyin'
  } else if (host.includes('bilibili.com') || host.includes('b23.tv') || plat === 'bilibili') {
    const m = path.match(/\/video\/(BV[0-9A-Za-z]+|av\d+)/)
    if (m) return `bilibili:${m[1]}`
    plat = 'bilibili'
  } else if (host.includes('instagram.com') || plat === 'instagram') {
    const m = path.match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/)
    if (m) return `instagram:${m[1]}`
    plat = 'instagram'
  } else if (host === 'x.com' || host.endsWith('.x.com') || host.includes('twitter.com') || plat === 'x' || plat === 'twitter') {
    const m = path.match(/\/status\/(\d+)/)
    if (m) return `x:${m[1]}`
    plat = 'x'
  } else if (host.includes('tiktok.com') || plat === 'tiktok') {
    const m = path.match(/\/video\/(\d+)/)
    if (m) return `tiktok:${m[1]}`
    plat = 'tiktok'
  } else if (host.includes('youtube.com') || host.includes('youtu.be') || plat === 'youtube') {
    if (host.includes('youtu.be') && path.replace(/^\/+/, '')) {
      return `youtube:${path.replace(/^\/+/, '').split('/')[0]}`
    }
    const v = parsed.searchParams.get('v')
    if (v && /^[A-Za-z0-9_-]{6,20}$/.test(v)) return `youtube:${v}`
    const m = path.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,20})/)
    if (m) return `youtube:${m[1]}`
    plat = 'youtube'
  }

  plat = plat || 'web'
  const digest = createHash('sha1').update(u).digest('hex').slice(0, 16)
  return `${plat}:${digest}`
}

function itemMatchKeys(item) {
  const keys = new Set()
  if (typeof item?.sourcePostId === 'string' && item.sourcePostId.trim()) {
    const sp = item.sourcePostId.trim()
    keys.add(sp)
    if (sp.startsWith('bilibili:') && sp.includes(':p')) {
      keys.add(sp.split(':p')[0])
    }
  }
  const rawUrl = item?.url || ''
  const resUrl = item?.resolvedUrl || ''
  const effectiveUrl = resUrl && /v\.douyin\.com|xhslink\.com|b23\.tv/i.test(rawUrl) ? resUrl : rawUrl
  const platHint = typeof item?.sourcePostId === 'string' && item.sourcePostId.includes(':')
    ? item.sourcePostId.split(':')[0]
    : (item?.sourcePlatform || '')

  for (const u of [effectiveUrl, resUrl, rawUrl]) {
    if (!u) continue
    const k1 = kbCanonicalKey(u, platHint)
    if (k1) keys.add(k1)
    const k2 = canonicalPostKey({ url: u, sourcePostId: item?.sourcePostId })
    if (k2) {
      keys.add(k2)
      if (k2.startsWith('bilibili:') && k2.includes(':p')) keys.add(k2.split(':p')[0])
    }
  }
  return [...keys]
}

function hasValidXsecToken(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.includes('xsec_token=')) return false
  try {
    const token = new URL(rawUrl).searchParams.get('xsec_token')
    return Boolean(token && /^[A-Za-z0-9_-]{12,256}={0,2}$/.test(token))
  } catch {
    return false
  }
}

function deriveBilibiliEmbedUrl(kbId) {
  if (typeof kbId !== 'string' || !kbId.startsWith('bilibili:BV')) return ''
  const bvid = kbId.slice('bilibili:'.length).split(':p')[0]
  if (!/^BV[A-Za-z0-9]{10}$/.test(bvid)) return ''
  return `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bvid)}&autoplay=1&danmaku=0`
}

function normalizeIsoDate(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return ''
  const ms = Date.parse(trimmed + 'T00:00:00Z')
  if (!Number.isFinite(ms)) return ''
  return new Date(ms).toISOString().slice(0, 10) === trimmed ? trimmed : ''
}

function deriveCollectedDates(kbRow, fallbackNowIso) {
  const pubDate = normalizeIsoDate(kbRow.published_at)
  const months = Array.isArray(kbRow.months)
    ? kbRow.months.map(m => String(m || '').trim().slice(0, 7)).filter(m => /^\d{4}-(0[1-9]|1[0-2])$/.test(m)).sort()
    : []
  const primaryMonth = (typeof kbRow.primary_month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(kbRow.primary_month.trim()))
    ? kbRow.primary_month.trim()
    : (months[0] || (pubDate ? pubDate.slice(0, 7) : shanghaiDate(fallbackNowIso).slice(0, 7)))

  let collectedOn = ''
  if (pubDate && pubDate.startsWith(primaryMonth)) {
    collectedOn = pubDate
  } else if (primaryMonth) {
    const today = shanghaiDate(fallbackNowIso)
    collectedOn = today.startsWith(primaryMonth) ? today : `${primaryMonth}-15`
  } else {
    collectedOn = pubDate || shanghaiDate(fallbackNowIso)
  }

  const weekStart = topicWeekStart(collectedOn)
  const weekEnd = topicWeekEnd(weekStart)
  const createdAt = `${collectedOn}T04:00:00.000Z`
  const mergedMonths = [...new Set([primaryMonth, ...months].filter(Boolean))].sort()
  return { primaryMonth, months: mergedMonths, collectedOn, weekStart, weekEnd, createdAt }
}

function cleanTeamSummaryText(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const parts = raw
    .split(/\s+\/\s+/)
    .map(s => s.replace(/^原帖(?:摘要|文案)\s*·\s*/, '').trim())
    .filter(s => s && !/^收藏夹自动收录/.test(s))
  return [...new Set(parts)].join(' / ').slice(0, 1200)
}

function buildKbExtraFields(kbRow) {
  const typeTags = normalizeTopicTypeTags(kbRow.type_tags)
  const toolsMentioned = Array.isArray(kbRow.tools_mentioned)
    ? [...new Set(kbRow.tools_mentioned.map(t => String(t || '').trim()).filter(Boolean))].slice(0, 16)
    : []
  const hashtags = Array.isArray(kbRow.hashtags)
    ? [...new Set(kbRow.hashtags.map(h => String(h || '').trim()).filter(Boolean))].slice(0, 20)
    : []
  const contributors = Array.isArray(kbRow.contributors)
    ? [...new Set(kbRow.contributors.map(normalizeMemberName).filter(Boolean))]
    : []
  const likes = Number.isFinite(Number(kbRow.likes)) && kbRow.likes !== null ? Math.floor(Number(kbRow.likes)) : null
  const sourceComments = Number.isFinite(Number(kbRow.comments)) && kbRow.comments !== null ? Math.floor(Number(kbRow.comments)) : null
  const sourceViews = Number.isFinite(Number(kbRow.views)) && kbRow.views !== null ? Math.floor(Number(kbRow.views)) : null
  const duration = Number.isFinite(Number(kbRow.duration_sec)) && Number(kbRow.duration_sec) > 0
    ? Math.round(Number(kbRow.duration_sec))
    : null
  const publishedAt = normalizeIsoDate(kbRow.published_at)
  const embedUrl = deriveBilibiliEmbedUrl(kbRow.id)
  const isImagePost = kbRow.analysis_basis === 'images_post'

  return {
    sourcePlatform: String(kbRow.platform || '').trim(),
    postId: String(kbRow.post_id || '').trim(),
    appDeeplink: String(kbRow.app_deeplink || '').trim(),
    permanentSearchUrl: String(kbRow.permanent_search_url || '').trim(),
    typeTags,
    longDescription: sanitizeTopicWording(String(kbRow.long_description || '').trim()).slice(0, 3000),
    whatItDoes: sanitizeTopicWording(String(kbRow.what_it_does || '').trim()).slice(0, 1000),
    whatItTeaches: sanitizeTopicWording(String(kbRow.what_it_teaches || '').trim()).slice(0, 1000),
    whyItsGood: sanitizeTopicWording(String(kbRow.why_its_good || '').trim()).slice(0, 1000),
    spokenAndVisualNotes: sanitizeTopicWording(String(kbRow.spoken_and_visual_notes || '').trim()).slice(0, 2000),
    toolsMentioned,
    hashtags,
    contributors,
    likes,
    sourceComments,
    sourceViews,
    duration,
    publishedAt,
    embedUrl,
    isImagePost,
    teamSummary: sanitizeTopicWording(String(kbRow.team_summary || '').trim()).slice(0, 1500),
    teamTopicSuggestion: sanitizeTopicWording(String(kbRow.team_topic_suggestion || '').trim()).slice(0, 1500),
    analysisStatus: String(kbRow.analysis_status || '').trim(),
    analysisBasis: String(kbRow.analysis_basis || '').trim(),
  }
}

function applyKbEnrichmentToExistingItem(item, kbRow, memberMap, nowIso) {
  const extra = buildKbExtraFields(kbRow)
  const next = structuredClone(item)

  if (!next.sourcePostId) next.sourcePostId = kbRow.id
  if (extra.sourcePlatform) next.sourcePlatform = extra.sourcePlatform
  if (extra.postId) next.postId = extra.postId
  if (extra.appDeeplink) next.appDeeplink = extra.appDeeplink
  if (extra.permanentSearchUrl) next.permanentSearchUrl = extra.permanentSearchUrl

  // 若 KB 含有带有效 xsec_token 的小红书链接，更新到 resolvedUrl / url
  if (kbRow.url && String(kbRow.id || '').startsWith('xiaohongshu:') && hasValidXsecToken(kbRow.url) && !hasValidXsecToken(next.resolvedUrl || next.url)) {
    const parsed = new URL(kbRow.url)
    const pid = kbRow.id.split(':')[1]
    const freshLink = redNoteUrl(pid, parsed.searchParams.get('xsec_token'), parsed.searchParams.get('xsec_source') || '')
    if (/xhslink\.com/i.test(next.url || '')) next.resolvedUrl = freshLink
    else next.url = freshLink
  }

  const rawKbTitle = cleanScrapedTitleNoise(String(kbRow.title || '').trim()).slice(0, 300)
  const kbDerivedCn = !hasMeaningfulChineseTitle(rawKbTitle) ? deriveChineseSummaryTitle(extra) : ''
  const kbTitle = kbDerivedCn || rawKbTitle
  if (kbTitle) {
    const isProtectedExistingTitle = next.category !== '参考' || Boolean(next.manuallyEditedBy) || Boolean(next.manuallyEditedAt)
    const canReplaceRefTitle = !isProtectedExistingTitle && (
      hasMeaningfulChineseTitle(kbTitle) || !hasMeaningfulChineseTitle(next.title)
    )
    if (canReplaceRefTitle || (!isProtectedExistingTitle && (!next.title || isPlaceholderShareTitle(next.title)))) {
      if (rawKbTitle && rawKbTitle !== kbTitle && !next.sourceDescription) {
        next.sourceDescription = rawKbTitle
      }
      next.title = kbTitle
    }
  }

  const kbAuthor = String(kbRow.author || '').trim().replace(/^@+/, '').slice(0, 120)
  if (kbAuthor && (next.category === '参考' || !next.sourceAuthor)) {
    next.sourceAuthor = kbAuthor
  }

  const kbDesc = sanitizeTopicWording(String(kbRow.description || '').trim()).slice(0, 1500)
  if (kbDesc && (!next.sourceDescription || kbDesc.length > next.sourceDescription.length)) {
    next.sourceDescription = kbDesc
  }

  if (extra.likes !== null && (next.category === '参考' || next.likes == null || extra.likes > next.likes)) {
    next.likes = extra.likes
    delete next.likesLabel
  }
  if (extra.sourceComments !== null) next.sourceComments = extra.sourceComments
  if (extra.sourceViews !== null) next.sourceViews = extra.sourceViews
  if (extra.publishedAt && (next.category === '参考' || !next.publishedAt)) next.publishedAt = extra.publishedAt
  if (extra.duration !== null && (!next.duration || next.category === '参考')) next.duration = extra.duration
  if (extra.embedUrl && !next.embedUrl) next.embedUrl = extra.embedUrl
  if (extra.isImagePost && !next.mediaKey && !next.mediaType) {
    next.mediaType = 'image'
    next.mediaStatus = 'none'
  }

  if (extra.typeTags.length) next.typeTags = extra.typeTags
  if (extra.longDescription) next.longDescription = extra.longDescription
  if (extra.whatItDoes) next.whatItDoes = extra.whatItDoes
  if (extra.whatItTeaches) next.whatItTeaches = extra.whatItTeaches
  if (extra.whyItsGood) next.whyItsGood = extra.whyItsGood
  if (extra.spokenAndVisualNotes) next.spokenAndVisualNotes = extra.spokenAndVisualNotes
  if (extra.toolsMentioned.length) next.toolsMentioned = extra.toolsMentioned
  if (extra.hashtags.length) next.hashtags = extra.hashtags
  if (extra.teamSummary) next.teamSummary = extra.teamSummary
  if (extra.teamTopicSuggestion) next.teamTopicSuggestion = extra.teamTopicSuggestion
  if (extra.analysisStatus) next.analysisStatus = extra.analysisStatus
  if (extra.analysisBasis) next.analysisBasis = extra.analysisBasis

  if (extra.contributors.length) {
    const existingNames = [
      next.owner?.name && next.owner?.id !== 'weekly-hot' ? normalizeMemberName(next.owner.name) : '',
      ...(next.recommendations || [])
        .filter(r => r?.author && !isSystemTopicSourceType(r.sourceType))
        .map(r => normalizeMemberName(r.author)),
    ].filter(Boolean)
    next.contributors = [...new Set([...extra.contributors, ...existingNames])]
  }

  const dates = deriveCollectedDates(kbRow, nowIso)
  const existingMonth = next.month || (next.collectedOn ? next.collectedOn.slice(0, 7) : '')
  next.months = [...new Set([...dates.months, existingMonth].filter(Boolean))].sort()

  // 为参考卡补齐合并进来的其他团队成员推荐记录（不覆盖已有手写推荐）
  if (next.category === '参考') {
    next.recommendations = Array.isArray(next.recommendations) ? next.recommendations : []
    const existingAuthors = new Set(next.recommendations.map(r => normalizeMemberName(r?.author)).filter(Boolean))
    const fallbackReason = cleanTeamSummaryText(extra.teamSummary) || extra.teamTopicSuggestion || extra.whyItsGood || '团队参考库精选收录'
    for (const contrib of extra.contributors) {
      if (!contrib || existingAuthors.has(contrib)) continue
      const member = memberMap.get(contrib)
      next.recommendations.push({
        id: deterministicUuid(`rec:${kbRow.id}:${contrib}`),
        ...(member?.id ? { accountId: member.id } : {}),
        ...(member?.username ? { username: member.username } : {}),
        author: contrib,
        text: fallbackReason,
        createdAt: next.createdAt || dates.createdAt,
      })
      existingAuthors.add(contrib)
    }
    next.parseStatus = 'done'
  }

  return next
}

function buildNewReferenceItemFromKb(kbRow, memberMap, nowIso) {
  const extra = buildKbExtraFields(kbRow)
  const dates = deriveCollectedDates(kbRow, nowIso)
  const id = deterministicUuid(`item:${kbRow.id}`)
  const primaryContrib = extra.contributors[0] || '黄白'
  const ownerMember = memberMap.get(primaryContrib)
  const owner = ownerMember
    ? { id: ownerMember.id, name: ownerMember.name }
    : { id: '', name: primaryContrib }

  const reasonText =
    cleanTeamSummaryText(extra.teamSummary) ||
    extra.teamTopicSuggestion ||
    extra.whyItsGood ||
    (extra.longDescription ? extra.longDescription.slice(0, 220) : '团队选题总库合并收录')

  const recAuthors = extra.contributors.length ? extra.contributors : [primaryContrib]
  const recommendations = recAuthors.map(name => {
    const m = memberMap.get(name)
    return {
      id: deterministicUuid(`rec:${kbRow.id}:${name}`),
      ...(m?.id ? { accountId: m.id } : {}),
      ...(m?.username ? { username: m.username } : {}),
      author: name,
      text: reasonText,
      createdAt: dates.createdAt,
    }
  })

  const rawHashtagTags = extra.hashtags
    .map(h => h.replace(/^#+/, '').trim())
    .filter(Boolean)
    .slice(0, 6)
  const tags = normalizeTopicTags([...extra.toolsMentioned.slice(0, 4), ...rawHashtagTags])

  const rawKbTitle = cleanScrapedTitleNoise(String(kbRow.title || '').trim()).slice(0, 300)
  const derivedCn = !hasMeaningfulChineseTitle(rawKbTitle) ? deriveChineseSummaryTitle(extra) : ''
  const effectiveTitle = derivedCn || rawKbTitle
  const effectiveSourceDesc = String(kbRow.description || (derivedCn && rawKbTitle ? rawKbTitle : '') || '').trim().slice(0, 1500)

  return {
    id,
    url: String(kbRow.url || '').trim(),
    sourcePostId: String(kbRow.id || '').trim(),
    category: '参考',
    ...(extra.sourcePlatform ? { sourcePlatform: extra.sourcePlatform } : {}),
    ...(extra.postId ? { postId: extra.postId } : {}),
    ...(extra.appDeeplink ? { appDeeplink: extra.appDeeplink } : {}),
    ...(extra.permanentSearchUrl ? { permanentSearchUrl: extra.permanentSearchUrl } : {}),
    title: effectiveTitle,
    ...(kbRow.author ? { sourceAuthor: String(kbRow.author).trim().replace(/^@+/, '').slice(0, 120) } : {}),
    ...(effectiveSourceDesc ? { sourceDescription: effectiveSourceDesc } : {}),
    ...(extra.isImagePost ? { mediaType: 'image', mediaStatus: 'none' } : { mediaStatus: extra.embedUrl ? 'link_only' : 'pending' }),
    ...(extra.likes !== null ? { likes: extra.likes } : {}),
    ...(extra.sourceComments !== null ? { sourceComments: extra.sourceComments } : {}),
    ...(extra.sourceViews !== null ? { sourceViews: extra.sourceViews } : {}),
    ...(extra.publishedAt ? { publishedAt: extra.publishedAt } : {}),
    ...(extra.duration !== null ? { duration: extra.duration } : {}),
    ...(extra.embedUrl ? { embedUrl: extra.embedUrl } : {}),
    ...(tags.length ? { tags } : {}),
    ...(extra.typeTags.length ? { typeTags: extra.typeTags } : {}),
    ...(extra.longDescription ? { longDescription: extra.longDescription } : {}),
    ...(extra.whatItDoes ? { whatItDoes: extra.whatItDoes } : {}),
    ...(extra.whatItTeaches ? { whatItTeaches: extra.whatItTeaches } : {}),
    ...(extra.whyItsGood ? { whyItsGood: extra.whyItsGood } : {}),
    ...(extra.spokenAndVisualNotes ? { spokenAndVisualNotes: extra.spokenAndVisualNotes } : {}),
    ...(extra.toolsMentioned.length ? { toolsMentioned: extra.toolsMentioned } : {}),
    ...(extra.hashtags.length ? { hashtags: extra.hashtags } : {}),
    ...(extra.contributors.length ? { contributors: extra.contributors } : {}),
    ...(extra.teamSummary ? { teamSummary: extra.teamSummary } : {}),
    ...(extra.teamTopicSuggestion ? { teamTopicSuggestion: extra.teamTopicSuggestion } : {}),
    ...(extra.analysisStatus ? { analysisStatus: extra.analysisStatus } : {}),
    ...(extra.analysisBasis ? { analysisBasis: extra.analysisBasis } : {}),
    parseStatus: 'done',
    owner,
    collectedOn: dates.collectedOn,
    weekStart: dates.weekStart,
    weekEnd: dates.weekEnd,
    month: dates.primaryMonth,
    months: dates.months,
    createdAt: dates.createdAt,
    recommendations,
    favorites: [],
    comments: [],
  }
}

async function runPool(items, concurrency, worker) {
  let cursor = 0
  const results = []
  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length || 1)) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

export async function importNasReferenceKb({
  kbDir,
  dryRun = false,
  skipCovers = false,
  forceCovers = false,
  concurrency = 16,
  log = console.log,
} = {}) {
  if (!kbDir) throw new Error('请通过 --kb-dir 指定 topic-reference-kb 目录路径')
  const resolvedKbDir = resolve(kbDir)
  const kbJsonPath = join(resolvedKbDir, 'data', 'reference_library.json')
  const cleanedJsonPath = join(resolvedKbDir, 'data', 'cleaned_out_videos.json')
  if (!existsSync(kbJsonPath)) {
    throw new Error(`找不到参考视频主库文件: ${kbJsonPath}`)
  }

  const kbRows = JSON.parse(await readFile(kbJsonPath, 'utf8'))
  const cleanedRows = existsSync(cleanedJsonPath)
    ? JSON.parse(await readFile(cleanedJsonPath, 'utf8'))
    : []
  if (!Array.isArray(kbRows) || kbRows.length === 0) {
    throw new Error('reference_library.json 为空或格式不正确')
  }

  const dataDir = resolveDataDirectory()
  const nowIso = new Date().toISOString()

  // 1. 在线备份当前 SQLite 数据库
  let backupFile = ''
  const sqliteFile = join(dataDir, 'workbench.sqlite')
  if (!dryRun && existsSync(sqliteFile)) {
    const backupDir = join(dataDir, 'backups')
    await mkdir(backupDir, { recursive: true, mode: 0o700 })
    const stamp = nowIso.replace(/[:.]/g, '-')
    backupFile = join(backupDir, `pre-nas-kb-import-${stamp}.sqlite`)
    const db = getDb(dataDir)
    db.prepare('VACUUM INTO ?').run(backupFile)
    log(`[备份] 已生成导入前安全快照: ${backupFile}`)
  }

  // 2. 读取当前账号、项目与选题数据
  const [{ data: accountsData }, { data: workbenchData }, topicsRead] = await Promise.all([
    readJson(storagePrefix + 'accounts.json', () => ({ users: [] })),
    readJson(storagePrefix + 'workbench.json', () => ({ members: [], projects: [] })),
    readJson(storagePrefix + 'topics.json', () => ({ revision: 0, items: [], excluded: [] }), true),
  ])
  const currentTopics = topicsRead.data
  const etag = topicsRead.etag

  const memberMap = new Map()
  for (const m of workbenchData?.members || []) {
    if (m?.name) {
      memberMap.set(normalizeMemberName(m.name), {
        id: m.accountId || m.id || '',
        name: normalizeMemberName(m.name),
        username: m.username || '',
      })
    }
  }
  for (const u of accountsData?.users || accountsData?.accounts || []) {
    if (u?.name) {
      memberMap.set(normalizeMemberName(u.name), {
        id: u.id || '',
        name: normalizeMemberName(u.name),
        username: u.username || u.email || '',
      })
    }
  }

  const kbById = new Map(kbRows.map(r => [String(r.id), r]))
  const cleanedById = new Map(cleanedRows.map(r => [String(r.id), r]))

  const existingItems = Array.isArray(currentTopics.items) ? currentTopics.items : []
  const keptFormalTopics = []
  const formalTopicKbIds = new Set()
  const existingRefByKbId = new Map()
  const keptFreshUnseenRefs = []
  const keptDeletedTopics = []
  let removedCleanedRefs = 0
  let enrichedFormalTopics = 0

  for (const item of existingItems) {
    if (!item?.id) continue
    const matchKeys = itemMatchKeys(item)
    const matchedKbRow = matchKeys.map(k => kbById.get(k)).find(Boolean) || null
    const matchedCleanedRow = matchKeys.map(k => cleanedById.get(k)).find(Boolean) || null

    if (item.deletedAt) {
      // 保留已删除的正式选题回收站记录；被清洗掉的删除参考卡不再堆积
      if (item.category === '选题' || (!matchedCleanedRow && !matchedKbRow)) {
        keptDeletedTopics.push(item)
      }
      continue
    }

    if (item.category === '选题') {
      if (matchedKbRow) {
        formalTopicKbIds.add(String(matchedKbRow.id))
        const enriched = applyKbEnrichmentToExistingItem(item, matchedKbRow, memberMap, nowIso)
        keptFormalTopics.push({ item: enriched, kbRow: matchedKbRow })
        enrichedFormalTopics++
      } else {
        keptFormalTopics.push({ item: structuredClone(item), kbRow: null })
      }
      continue
    }

    // 参考视频分区
    if (matchedKbRow) {
      const kbKey = String(matchedKbRow.id)
      const prev = existingRefByKbId.get(kbKey)
      if (!prev) {
        existingRefByKbId.set(kbKey, item)
      } else {
        // 若历史曾有两条短链指向同一原帖，合并协作信息到主卡
        prev.projectIds = [...new Set([...(prev.projectIds || []), ...(item.projectIds || [])])]
        prev.favorites = [...new Set([...(prev.favorites || []), ...(item.favorites || [])])]
        prev.favoriteIds = [...new Set([...(prev.favoriteIds || []), ...(item.favoriteIds || [])])]
        prev.comments = [...(prev.comments || []), ...(item.comments || [])]
        if (!prev.mediaKey && item.mediaKey) {
          prev.mediaKey = item.mediaKey
          prev.mediaStatus = item.mediaStatus
          prev.mediaSize = item.mediaSize
          prev.mediaCachedAt = item.mediaCachedAt
        }
      }
    } else if (matchedCleanedRow) {
      removedCleanedRefs++
    } else {
      // 既不在 KB 也不在 cleaned_out（例如备份之后刚新抓取入库的每周高赞），安全保留不误删
      keptFreshUnseenRefs.push({ item: structuredClone(item), kbRow: null })
    }
  }

  // 3. 构建替换后的全量参考视频列表（按 KB 主库排序）
  const finalReferencePairs = []
  let reusedOnlineRefs = 0
  let addedFromNasRefs = 0
  let skippedDuplicateWithFormalTopics = 0

  for (const kbRow of kbRows) {
    const kbKey = String(kbRow.id)
    if (formalTopicKbIds.has(kbKey)) {
      skippedDuplicateWithFormalTopics++
      continue
    }
    const existingRef = existingRefByKbId.get(kbKey)
    if (existingRef) {
      const upgraded = applyKbEnrichmentToExistingItem(existingRef, kbRow, memberMap, nowIso)
      finalReferencePairs.push({ item: upgraded, kbRow })
      reusedOnlineRefs++
    } else {
      const created = buildNewReferenceItemFromKb(kbRow, memberMap, nowIso)
      finalReferencePairs.push({ item: created, kbRow })
      addedFromNasRefs++
    }
  }

  // 4. 合并 own_video 排除名单
  const nextExcluded = Array.isArray(currentTopics.excluded) ? [...currentTopics.excluded] : []
  const knownExcludedKeys = new Set(nextExcluded.flatMap(e => itemMatchKeys(e)))
  let addedExcludedOwn = 0
  for (const cl of cleanedRows) {
    if (cl.clean_reason !== 'own_video') continue
    const cid = String(cl.id || '').trim()
    if (!cid || knownExcludedKeys.has(cid)) continue
    nextExcluded.push({
      id: deterministicUuid(`excluded:${cid}`),
      sourcePostId: cid,
      url: String(cl.url || ''),
      title: String(cl.title || ''),
      sourceAuthor: String(cl.author || ''),
      excludedAt: nowIso,
    })
    knownExcludedKeys.add(cid)
    addedExcludedOwn++
  }

  // 5. 处理封面图同步（本地 topic-thumbs 或火山云 TOS topic-media/thumbs）
  const allActivePairs = [...keptFormalTopics, ...keptFreshUnseenRefs, ...finalReferencePairs]
  const coverTasks = []
  for (const pair of allActivePairs) {
    const relCover = pair.kbRow?.cover_path
    if (!relCover) continue
    const coverAbsPath = join(resolvedKbDir, relCover)
    if (existsSync(coverAbsPath)) {
      coverTasks.push({ item: pair.item, coverAbsPath })
    }
  }

  let coversUploaded = 0
  let coversSkippedExisting = 0
  let coversFailed = 0
  const tosActive = isTosEnabled()

  if (!dryRun && !skipCovers && coverTasks.length > 0) {
    log(`[封面] 准备同步 ${coverTasks.length} 张封面图（目标存储: ${tosActive ? '火山云上海存储桶 TOS' : '本地 data/topic-thumbs'}，并发: ${concurrency}）…`)
    await runPool(coverTasks, concurrency, async ({ item, coverAbsPath }, idx) => {
      try {
        if (!forceCovers) {
          if (tosActive) {
            const key = topicThumbObjectKey(item.id)
            const existsRemote = item.thumbKey === key && (await headObject(key).catch(() => null))
            if (existsRemote) {
              item.hasThumb = true
              item.thumbKey = key
              coversSkippedExisting++
              return
            }
          } else {
            const localThumb = join(dataDir, 'topic-thumbs', `${item.id}.jpg`)
            const info = await stat(localThumb).catch(() => null)
            if (info && info.size > 512) {
              item.hasThumb = true
              coversSkippedExisting++
              return
            }
          }
        }

        const bytes = await readFile(coverAbsPath)
        if (!bytes || bytes.length < 256 || !imageType(bytes)) {
          coversFailed++
          return
        }
        const savedKey = await saveFavoriteCover(item.id, bytes)
        item.hasThumb = true
        if (tosActive && savedKey) item.thumbKey = savedKey
        coversUploaded++
      } catch (err) {
        coversFailed++
        if (coversFailed <= 5) {
          log(`[封面警告] ${item.id} 上传失败: ${err.message}`)
        }
      }
      if ((idx + 1) % 250 === 0 || idx + 1 === coverTasks.length) {
        log(`[封面进度] ${idx + 1}/${coverTasks.length} (新增写入=${coversUploaded}, 已存在复用=${coversSkippedExisting}, 失败=${coversFailed})`)
      }
    })
  } else if (dryRun || skipCovers) {
    // 预演或仅导数据时，若本地封面已在 topic-thumbs 或原卡已有 hasThumb，保留标记
    for (const { item } of coverTasks) {
      if (!skipCovers) {
        item.hasThumb = true
        if (tosActive) item.thumbKey = topicThumbObjectKey(item.id)
      }
    }
  }

  // 6. 组装最终 items 并写入 SQLite（自动同步重建 topics_index 全文与多字段索引）
  const nextItems = [
    ...keptFormalTopics.map(p => p.item),
    ...keptFreshUnseenRefs.map(p => p.item),
    ...finalReferencePairs.map(p => p.item),
    ...keptDeletedTopics,
  ]

  const nextPayload = {
    ...currentTopics,
    revision: (Number(currentTopics.revision) || 0) + 1,
    items: nextItems,
    excluded: nextExcluded,
  }

  let orphanCleaned = 0
  if (!dryRun) {
    await writeJson(storagePrefix + 'topics.json', nextPayload, etag)
    if (!skipCovers) {
      orphanCleaned = await cleanupTopicMedia().catch(() => 0)
    }
  }

  const summary = {
    ok: true,
    dryRun,
    dataDir,
    tosActive,
    backupFile,
    previousTotalItems: existingItems.length,
    nextRevision: nextPayload.revision,
    nextTotalItems: nextItems.length,
    formalTopicsKept: keptFormalTopics.length,
    formalTopicsEnrichedFromNas: enrichedFormalTopics,
    referencesTotalAfterReplace: keptFreshUnseenRefs.length + finalReferencePairs.length,
    referencesUpgradedInPlace: reusedOnlineRefs,
    referencesAddedFromOldWeb: addedFromNasRefs,
    referencesFreshUnseenKept: keptFreshUnseenRefs.length,
    referencesCleanedOutRemoved: removedCleanedRefs,
    skippedKbDuplicatesWithFormalTopics: skippedDuplicateWithFormalTopics,
    deletedItemsKept: keptDeletedTopics.length,
    excludedOwnTotal: nextExcluded.length,
    excludedOwnAdded: addedExcludedOwn,
    coverCandidates: coverTasks.length,
    coversUploaded,
    coversSkippedExisting,
    coversFailed,
    orphanMediaCleaned: orphanCleaned,
  }

  return summary
}

function parseCliArgs(argv) {
  const opts = {
    kbDir: '/Volumes/SANDISK_ELE/黄白存储/topic-reference-kb',
    dryRun: false,
    skipCovers: false,
    forceCovers: false,
    concurrency: 16,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--kb-dir' && argv[i + 1]) opts.kbDir = argv[++i]
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--skip-covers') opts.skipCovers = true
    else if (arg === '--force-covers') opts.forceCovers = true
    else if (arg === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(1, Number(argv[++i]) || 16)
  }
  return opts
}

const isDirectMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectMain) {
  const opts = parseCliArgs(process.argv.slice(2))
  importNasReferenceKb(opts)
    .then(summary => {
      console.log(JSON.stringify(summary, null, 2))
      process.exit(0)
    })
    .catch(err => {
      console.error('导入失败:', err)
      process.exit(1)
    })
}
