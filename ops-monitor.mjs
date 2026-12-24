import { randomUUID, timingSafeEqual } from 'node:crypto'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'

const monitorPath = storagePrefix + 'ops-monitor.json'
const configPath = storagePrefix + 'weekly-hot-config.json'
const emptyMonitor = () => ({
  revision: 0,
  runs: [],
  overdueAck: null,
  worker: null,
  workerOfflineAck: null,
  xhsDualBlockedAck: null,
  douyinOfflineAck: null,
  xOfflineAck: null,
  tiktokOfflineAck: null,
  instagramOfflineAck: null,
  queue: { paused: false, tasks: [] },
  controlCommands: [],
})
const MAX_STORED_RUNS = 200
const MAX_STORED_QUEUE_TASKS = 80
const MAX_STORED_CONTROL_COMMANDS = 30
const CONTROL_COMMAND_TTL_MS = 10 * 60 * 1000
const DEFAULT_Returned_RUNS = 60
const DEFAULT_OVERDUE_DAYS = 8
const OVERDUE_RUN_ID = 'overdue:weekly_hot_topics'
export const WORKER_OFFLINE_RUN_ID = 'worker_offline:macmini'
export const XHS_DUAL_BLOCKED_RUN_ID = 'xhs_accounts:all_blocked'
export const DOUYIN_OFFLINE_RUN_ID = 'douyin_account:offline'
export const X_OFFLINE_RUN_ID = 'x_account:offline'
export const TIKTOK_OFFLINE_RUN_ID = 'tiktok_account:offline'
export const INSTAGRAM_OFFLINE_RUN_ID = 'instagram_account:offline'
const DEFAULT_XHS_SLOTS = ['default', 'xhs-backup']

export const VALID_FREQUENCIES = new Set(['weekly', 'twice_weekly', 'every_3_days', 'daily'])
export const ALL_ALLOWED_PLATFORMS = ['xiaohongshu', 'douyin', 'bilibili', 'x', 'tiktok', 'instagram']
export const OVERSEAS_PLATFORMS = new Set(['x', 'tiktok', 'instagram'])

export function defaultWeeklyHotConfig() {
  return {
    revision: 0,
    enabled: true,
    frequency: 'weekly',
    weekdays: [3],
    runTime: '09:00',
    scheduleJitterMinutes: 30,
    heartbeatIntervalMinutes: 60,
    heartbeatJitterMinutes: 10,
    platforms: ['xiaohongshu', 'douyin', 'bilibili'],
    keywords: ['AI', 'AI教程', 'AI工具', 'Coding', '编程', 'Vibe Coding', 'AI 视频', 'AI 视频教程', 'AIGC', 'AI 设计'],
    thresholds: {
      minLikes: {
        xiaohongshu: 1000,
        douyin: 5000,
        bilibili: 2000,
        x: 500,
        tiktok: 5000,
        instagram: 2000,
      },
      publishWindowDays: 7,
      maxItemsPerKeyword: 10,
      maxItemsPerRun: 50,
      enforceMinLikes: true,
    },
    overseas: {
      autoBookmark: true,
      feedStepsPerPlatform: 16,
      xSearchKeywords: ['AI video', 'Vibe Coding', 'ComfyUI'],
    },
    updatedAt: null,
    updatedBy: null,
  }
}

export const MONITORED_PLATFORMS = [
  { key: 'xiaohongshu', label: '小红书' },
  { key: 'douyin', label: '抖音' },
  { key: 'bilibili', label: 'B站' },
  { key: 'x', label: 'X' },
  { key: 'tiktok', label: 'TikTok' },
  { key: 'instagram', label: 'Instagram' },
]

const PLATFORM_LABELS = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  bilibili: 'B站',
  x: 'X',
  tiktok: 'TikTok',
  instagram: 'Instagram',
}

export const PLATFORM_LOGIN_URLS = {
  xiaohongshu: 'https://www.xiaohongshu.com/explore',
  douyin: 'https://www.douyin.com/',
  bilibili: 'https://www.bilibili.com/',
  x: 'https://x.com/home',
  tiktok: 'https://www.tiktok.com/',
  instagram: 'https://www.instagram.com/',
}

const VALID_EGO_SLOTS = new Set(['default', 'xhs-backup'])
const QR_SNAPSHOT_TTL_MS = 3 * 60 * 1000
const commandWaiters = new Set()
// 内存级「用完即焚」远程扫码截图暂存表：严禁写入磁盘 JSON 或日志，3 分钟自动销毁
const ephemeralQrSnapshots = new Map()

function pruneExpiredQrSnapshots(nowMs = Date.now()) {
  for (const [key, entry] of ephemeralQrSnapshots.entries()) {
    if (!entry || entry.expiresAt <= nowMs) {
      ephemeralQrSnapshots.delete(key)
    }
  }
}

function listActiveQrSnapshotMeta(nowMs = Date.now()) {
  pruneExpiredQrSnapshots(nowMs)
  return [...ephemeralQrSnapshots.values()].map(entry => ({
    key: entry.key,
    platform: entry.platform,
    slot: entry.slot,
    commandId: entry.commandId,
    capturedAt: entry.capturedAt,
    expiresAt: new Date(entry.expiresAt).toISOString(),
  }))
}

export function readQrSnapshot(input = {}, actor, nowMs = Date.now()) {
  if (!actor?.id) fail('请先登录账号', 401)
  pruneExpiredQrSnapshots(nowMs)
  const platform = normalizePlatformKey(input.platform)
  const slot = cleanIdentifier(input.slot, 40, 'default')
  const key = `${platform}:${slot}`
  const entry = ephemeralQrSnapshots.get(key)
  if (!entry) {
    return { ok: true, available: false, platform, slot, imageDataUrl: '', capturedAt: null, expiresAt: null, commandId: '' }
  }
  return {
    ok: true,
    available: true,
    platform: entry.platform,
    slot: entry.slot,
    commandId: entry.commandId,
    imageDataUrl: entry.imageDataUrl,
    capturedAt: entry.capturedAt,
    expiresAt: new Date(entry.expiresAt).toISOString(),
  }
}

export function clearQrSnapshot(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  if (input?.all) {
    ephemeralQrSnapshots.clear()
    return { ok: true, burned: true }
  }
  const platform = normalizePlatformKey(input?.platform)
  const slot = cleanIdentifier(input?.slot, 40, 'default')
  const existed = ephemeralQrSnapshots.delete(`${platform}:${slot}`)
  return { ok: true, burned: true, existed }
}

function wakeCommandWaiters() {
  for (const notify of [...commandWaiters]) {
    commandWaiters.delete(notify)
    try { notify() } catch {}
  }
}

const VALID_STATUSES = new Set(['ok', 'blocked', 'failed', 'filter_failed', 'empty_or_failed', 'partial'])

let monitorWrites = Promise.resolve()
let configWrites = Promise.resolve()

function queueConfigWrite(updater) {
  const attempt = async () => {
    const maxAttempts = cloud ? 3 : 1
    for (let i = 1; i <= maxAttempts; i++) {
      try {
        return await updater()
      } catch (error) {
        if (cloud && error?.status === 409 && i < maxAttempts) continue
        throw error
      }
    }
  }
  const op = configWrites.then(attempt)
  configWrites = op.catch(() => {})
  return op
}

function parseKeywordsList(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，、;\n\r]+/)
      : []
  const out = []
  const seen = new Set()
  for (const entry of list) {
    if (typeof entry !== 'string') continue
    const clean = entry.trim().replace(/^#+/, '').trim().slice(0, 40)
    if (!clean) continue
    const lower = clean.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(clean)
    if (out.length >= 40) break
  }
  return out
}

function parseBoundedInt(raw, min, max, label) {
  const num = Number(raw)
  if (!Number.isFinite(num) || !Number.isInteger(Math.floor(num)) || num < min || num > max) {
    fail(`${label}需在 ${min} 到 ${max} 之间`)
  }
  return Math.floor(num)
}

export function normalizeWeeklyHotConfig(input = {}, base = defaultWeeklyHotConfig(), strict = false) {
  const merged = { ...defaultWeeklyHotConfig(), ...base }
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : Boolean(merged.enabled)

  const rawFreq = typeof input.frequency === 'string' ? input.frequency.trim() : merged.frequency
  if (strict && !VALID_FREQUENCIES.has(rawFreq)) fail('请选择有效的抓取频率')
  const frequency = VALID_FREQUENCIES.has(rawFreq) ? rawFreq : 'weekly'

  const rawWeekdays = Array.isArray(input.weekdays) ? input.weekdays : merged.weekdays
  const weekdays = [...new Set(
    (Array.isArray(rawWeekdays) ? rawWeekdays : [])
      .map(d => Number(d))
      .filter(d => Number.isInteger(d) && d >= 1 && d <= 7)
  )].sort((a, b) => a - b)
  if (strict && (frequency === 'weekly' || frequency === 'twice_weekly') && weekdays.length === 0) {
    fail('请至少选择一个每周执行的星期')
  }
  const finalWeekdays = weekdays.length > 0 ? weekdays : [3]

  const rawTime = typeof input.runTime === 'string' ? input.runTime.trim() : merged.runTime
  if (strict && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(rawTime)) {
    fail('请填写有效的执行时间（格式 HH:mm，如 09:00）')
  }
  const runTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(rawTime) ? rawTime : '09:00'

  const resolveTopInt = (field, min, max, fallback, label) => {
    const rawVal = input[field] !== undefined ? input[field] : (merged[field] ?? fallback)
    if (strict && input[field] !== undefined) return parseBoundedInt(rawVal, min, max, label)
    const n = Number(rawVal)
    return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback
  }

  const scheduleJitterMinutes = resolveTopInt('scheduleJitterMinutes', 0, 240, 30, '定时随机浮动分钟数')
  const heartbeatIntervalMinutes = resolveTopInt('heartbeatIntervalMinutes', 5, 360, 60, '心跳间隔分钟数')
  const heartbeatJitterMinutes = resolveTopInt(
    'heartbeatJitterMinutes',
    0,
    Math.min(120, Math.floor(heartbeatIntervalMinutes / 2)),
    Math.min(10, Math.floor(heartbeatIntervalMinutes / 2)),
    '心跳浮动分钟数',
  )

  const rawPlats = Array.isArray(input.platforms) ? input.platforms : merged.platforms
  const allowedOrder = ALL_ALLOWED_PLATFORMS
  const platSet = new Set((Array.isArray(rawPlats) ? rawPlats : []).map(normalizePlatformKey).filter(p => allowedOrder.includes(p)))
  const platforms = allowedOrder.filter(p => platSet.has(p))
  if (strict && enabled && platforms.length === 0) {
    fail('启用自动抓取时，请至少勾选一个抓取平台')
  }

  const hasDomesticSearchPlat = platforms.some(p => !OVERSEAS_PLATFORMS.has(p))
  const keywords = input.keywords !== undefined
    ? parseKeywordsList(input.keywords)
    : parseKeywordsList(merged.keywords)
  if (strict && enabled && hasDomesticSearchPlat && keywords.length === 0) {
    fail('启用国内搜索平台自动抓取时，请至少配置一个搜索关键词')
  }

  const inThresh = (input.thresholds && typeof input.thresholds === 'object') ? input.thresholds : {}
  const baseThresh = merged.thresholds || defaultWeeklyHotConfig().thresholds
  const inMinLikes = (inThresh.minLikes && typeof inThresh.minLikes === 'object') ? inThresh.minLikes : {}
  const baseMinLikes = {
    ...defaultWeeklyHotConfig().thresholds.minLikes,
    ...(baseThresh.minLikes || {}),
  }

  const resolveLike = (plat, label) => {
    const rawVal = inMinLikes[plat] !== undefined ? inMinLikes[plat] : baseMinLikes[plat]
    if (strict && inMinLikes[plat] !== undefined) return parseBoundedInt(rawVal, 0, 10000000, `${label}最低点赞门槛`)
    const n = Number(rawVal)
    return Number.isFinite(n) && n >= 0 && n <= 10000000 ? Math.floor(n) : baseMinLikes[plat]
  }

  const minLikes = {
    xiaohongshu: resolveLike('xiaohongshu', '小红书'),
    douyin: resolveLike('douyin', '抖音'),
    bilibili: resolveLike('bilibili', 'B站'),
    x: resolveLike('x', 'X'),
    tiktok: resolveLike('tiktok', 'TikTok'),
    instagram: resolveLike('instagram', 'Instagram'),
  }

  const resolveNum = (field, min, max, label) => {
    const rawVal = inThresh[field] !== undefined ? inThresh[field] : baseThresh[field]
    if (strict) return parseBoundedInt(rawVal, min, max, label)
    const n = Number(rawVal)
    return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : baseThresh[field]
  }

  const publishWindowDays = resolveNum('publishWindowDays', 1, 365, '发布时间范围（天）')
  const maxItemsPerKeyword = resolveNum('maxItemsPerKeyword', 1, 100, '单关键词抓取上限')
  const maxItemsPerRun = resolveNum('maxItemsPerRun', 1, 500, '单次总入库上限')
  const enforceMinLikes = inThresh.enforceMinLikes !== undefined
    ? Boolean(inThresh.enforceMinLikes)
    : Boolean(baseThresh.enforceMinLikes ?? true)

  const baseOverseas = {
    ...defaultWeeklyHotConfig().overseas,
    ...(merged.overseas && typeof merged.overseas === 'object' ? merged.overseas : {}),
  }
  const inOverseas = (input.overseas && typeof input.overseas === 'object') ? input.overseas : {}
  const autoBookmark = inOverseas.autoBookmark !== undefined ? Boolean(inOverseas.autoBookmark) : Boolean(baseOverseas.autoBookmark)
  const rawSteps = inOverseas.feedStepsPerPlatform !== undefined ? inOverseas.feedStepsPerPlatform : baseOverseas.feedStepsPerPlatform
  const feedStepsPerPlatform = (strict && inOverseas.feedStepsPerPlatform !== undefined)
    ? parseBoundedInt(rawSteps, 3, 60, '海外单次刷流条数')
    : (Number.isFinite(Number(rawSteps)) && Number(rawSteps) >= 3 && Number(rawSteps) <= 60 ? Math.floor(Number(rawSteps)) : 16)
  const xSearchKeywords = inOverseas.xSearchKeywords !== undefined
    ? parseKeywordsList(inOverseas.xSearchKeywords)
    : parseKeywordsList(baseOverseas.xSearchKeywords)

  return {
    revision: Number(merged.revision) || 0,
    enabled,
    frequency,
    weekdays: finalWeekdays,
    runTime,
    scheduleJitterMinutes,
    heartbeatIntervalMinutes,
    heartbeatJitterMinutes,
    platforms,
    keywords,
    thresholds: {
      minLikes,
      publishWindowDays,
      maxItemsPerKeyword,
      maxItemsPerRun,
      enforceMinLikes,
    },
    overseas: {
      autoBookmark,
      feedStepsPerPlatform,
      xSearchKeywords,
    },
    updatedAt: merged.updatedAt || null,
    updatedBy: merged.updatedBy || null,
  }
}

export async function readWeeklyHotConfig() {
  const { data, exists } = await readJson(configPath, defaultWeeklyHotConfig)
  return normalizeWeeklyHotConfig(exists ? data : {}, exists ? data : defaultWeeklyHotConfig(), false)
}

export async function saveWeeklyHotConfig(input = {}, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  if (!input || typeof input !== 'object') fail('请提供有效的抓取配置')
  return queueConfigWrite(async () => {
    const { data, exists, etag } = await readJson(configPath, defaultWeeklyHotConfig, true)
    const current = normalizeWeeklyHotConfig(exists ? data : {}, exists ? data : defaultWeeklyHotConfig(), false)
    const next = normalizeWeeklyHotConfig(input, current, true)
    next.revision = (current.revision || 0) + 1
    next.updatedAt = new Date().toISOString()
    next.updatedBy = { id: actor.id, name: actor.name }
    await writeJson(configPath, next, etag)
    return next
  })
}

function queueMonitorWrite(updater) {
  const attempt = async () => {
    const maxAttempts = cloud ? 3 : 1
    for (let i = 1; i <= maxAttempts; i++) {
      try {
        return await updater()
      } catch (error) {
        if (cloud && error?.status === 409 && i < maxAttempts) continue
        throw error
      }
    }
  }
  const op = monitorWrites.then(attempt)
  monitorWrites = op.catch(() => {})
  return op
}

export function normalizePlatformKey(raw) {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!clean) return ''
  if (clean === 'xiaohongshu' || clean === 'xhs' || clean === 'red' || clean === '小红书') return 'xiaohongshu'
  if (clean === 'douyin' || clean === 'dy' || clean === '抖音') return 'douyin'
  if (clean === 'bilibili' || clean === 'bili' || clean === 'b站' || clean === '哔哩哔哩') return 'bilibili'
  if (clean === 'x' || clean === 'twitter' || clean === '推特') return 'x'
  if (clean === 'tiktok' || clean === 'tt') return 'tiktok'
  if (clean === 'instagram' || clean === 'ins' || clean === 'ig') return 'instagram'
  const safe = clean.replace(/[^a-z0-9_-]/g, '').slice(0, 32)
  return safe
}

export function platformDisplayName(key) {
  const norm = normalizePlatformKey(key)
  return PLATFORM_LABELS[norm] || norm || '未知平台'
}

export function extractAutomationKey(request) {
  const custom = request?.headers?.['x-vf-automation-key']
  if (typeof custom === 'string' && custom.trim()) return custom.trim()
  const auth = request?.headers?.authorization
  if (typeof auth === 'string') {
    const matched = auth.match(/^Bearer\s+(.+)$/i)
    if (matched?.[1]?.trim()) return matched[1].trim()
  }
  return ''
}

export function hasAutomationHeader(request) {
  return Boolean(request?.headers?.['x-vf-automation-key'] || /^Bearer\s+/i.test(request?.headers?.authorization || ''))
}

export function verifyAutomationKey(request) {
  const expected = process.env.VF_AUTOMATION_API_KEY?.trim() || ''
  const provided = extractAutomationKey(request)
  if (!expected || !provided) {
    throw Object.assign(new Error('自动化任务鉴权失败：未配置或缺少 API Key'), {
      status: 401,
      code: 'AUTOMATION_AUTH_REQUIRED',
    })
  }
  const left = Buffer.from(provided)
  const right = Buffer.from(expected)
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    throw Object.assign(new Error('自动化任务鉴权失败：API Key 无效'), {
      status: 401,
      code: 'AUTOMATION_AUTH_INVALID',
    })
  }
  return {
    id: 'system-automation',
    username: 'automation@vector-forest.local',
    name: '每周高赞抓取',
  }
}

const SENSITIVE_KV_PATTERN = /(?:^|[\s,;?&"'({\[])((?:set-cookie|cookie|authorization|x-vf-automation-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|csrf[-_]?token|passport[-_]?csrf[-_]?token|xsec[-_]?token|web[-_]?session|a1|websectiga|sec[-_]?poison[-_]?id|sessionid(?:_ss)?|sid_tt|uid_tt|odin_tt|sessdata|bili_jct|dedeuserid|buvid[34]|mstoken|ttwid|s_v_web_id|auth_token|ct0|ds_user_id|csrftoken|workbench_account|password|passwd|secret|token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"')}\]]+)/gi

// 严格脱敏：严禁把任何 Cookie、Token、页面 HTML 或隐私凭据存入日志或返回给前端。
export function sanitizeOpsText(raw, maxLength = 320) {
  if (typeof raw !== 'string') return ''
  let text = raw
  if (/<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<script[\s>]|<style[\s>]/i.test(text)) {
    return '[已过滤页面HTML]'
  }
  if (/<\/?[a-z][\w:-]*(?:\s[^>]*)?>/i.test(text)) {
    text = text.replace(/<[^>]+>/g, ' ')
  }
  text = text.replace(/\b(?:Set-Cookie|Cookie|Authorization|X-VF-Automation-Key)\s*:\s*[^\r\n]+/gi, '[已脱敏凭据]')
  text = text.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '[已脱敏凭据]')
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[已脱敏凭据]')
  text = text.replace(SENSITIVE_KV_PATTERN, match => {
    const trimmed = match.trimStart()
    const lead = match.slice(0, match.length - trimmed.length)
    const punct = /^[,;?&({"\[]$/.test(trimmed[0]) ? trimmed[0] : ''
    return lead + punct + '[已脱敏凭据]'
  })
  text = text.replace(/([?&])(?:token|access_token|xsec_token|cookie|session|sessionid|key|api_key|secret|sig|signature|sessdata|bili_jct|mstoken)=[^&\s]+/gi, '$1[已脱敏参数]')
  text = text.replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[已脱敏凭据]')
  return text.replace(/\s+/g, ' ').trim().slice(0, maxLength)
}

function cleanIdentifier(raw, limit = 120, fallback = '') {
  if (typeof raw !== 'string') return fallback
  const safe = sanitizeOpsText(raw, limit).replace(/[^\w.:@-]/g, '-').replace(/-{2,}/g, '-').replace(/^-|-$/g, '')
  return safe.slice(0, limit) || fallback
}

function safeIsoTime(raw, fallbackIso) {
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim())
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000
    return new Date(ms).toISOString()
  }
  return fallbackIso
}

function safeNonNegInt(raw, fallback = 0) {
  const num = Number(raw)
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback
}

function defaultPlatformErrorText(platform, keyword, status, attempts) {
  const label = platformDisplayName(platform)
  const kwText = keyword ? `（关键词：${keyword}）` : ''
  if (status === 'blocked') return `${label}触发登录/验证码已停机${kwText}`
  if (status === 'filter_failed' || (status === 'failed' && attempts >= 10)) {
    return `${label}筛选校验失败（已重试 ${attempts || 10} 次）${kwText}`
  }
  if (status === 'empty_or_failed') return `${label}结果为空或页面校验失败${kwText}`
  if (status !== 'ok') return `${label}抓取任务执行失败${kwText}`
  return ''
}

function normalizePlatformResults(rawList, topLevel = {}) {
  const rows = Array.isArray(rawList) ? rawList : []
  const normalized = []
  for (const row of rows.slice(0, 120)) {
    if (!row || typeof row !== 'object') continue
    const platform = normalizePlatformKey(row.platform)
    const keyword = sanitizeOpsText(row.keyword || '', 80)
    const found = safeNonNegInt(row.found, 0)
    const aboveThreshold = safeNonNegInt(row.aboveThreshold, 0)
    const filterVerifyAttempts = safeNonNegInt(row.filterVerifyAttempts, 0)
    let error = sanitizeOpsText(row.error || row.message || row.reason || '', 300)
    const rawStatus = typeof row.status === 'string' ? row.status.trim().toLowerCase() : ''
    const status = VALID_STATUSES.has(rawStatus)
      ? rawStatus
      : (error ? 'failed' : 'ok')
    if (status !== 'ok' && !error) {
      error = defaultPlatformErrorText(platform, keyword, status, filterVerifyAttempts)
    }
    normalized.push({
      platform: platform || 'unknown',
      keyword,
      status,
      found,
      aboveThreshold,
      filterVerifyAttempts,
      ...(error ? { error } : {}),
    })
  }
  // 兼容独立上报时直接在顶层传 platform + status/error
  if (!normalized.length && topLevel.platform) {
    const platform = normalizePlatformKey(topLevel.platform)
    if (platform) {
      const keyword = sanitizeOpsText(topLevel.keyword || '', 80)
      const filterVerifyAttempts = safeNonNegInt(topLevel.filterVerifyAttempts, 0)
      const rawStatus = typeof topLevel.status === 'string' ? topLevel.status.trim().toLowerCase() : ''
      let error = sanitizeOpsText(topLevel.error || topLevel.message || topLevel.reason || '', 300)
      const status = VALID_STATUSES.has(rawStatus) ? rawStatus : (error ? 'failed' : 'ok')
      if (status !== 'ok' && !error) {
        error = defaultPlatformErrorText(platform, keyword, status, filterVerifyAttempts)
      }
      normalized.push({
        platform,
        keyword,
        status,
        found: safeNonNegInt(topLevel.found, 0),
        aboveThreshold: safeNonNegInt(topLevel.aboveThreshold, 0),
        filterVerifyAttempts,
        ...(error ? { error } : {}),
      })
    }
  }
  return normalized
}

function buildRunRecord(input = {}, extraStats = {}) {
  const nowIso = new Date().toISOString()
  const runId = cleanIdentifier(input.runId, 120, '') || ('run-' + randomUUID())
  if ([
    OVERDUE_RUN_ID,
    WORKER_OFFLINE_RUN_ID,
    XHS_DUAL_BLOCKED_RUN_ID,
    DOUYIN_OFFLINE_RUN_ID,
    X_OFFLINE_RUN_ID,
    TIKTOK_OFFLINE_RUN_ID,
    INSTAGRAM_OFFLINE_RUN_ID,
  ].includes(runId)) fail('该 runId 为系统保留标识')
  const jobName = cleanIdentifier(input.jobName, 80, 'weekly_hot_topics')
  const triggerSource = input.triggerSource === 'manual' ? 'manual' : 'schedule'
  const startedAt = safeIsoTime(input.startedAt, nowIso)
  const finishedAt = safeIsoTime(input.finishedAt, nowIso)
  const platformResults = normalizePlatformResults(input.platformResults, input)

  const rawPlatforms = Array.isArray(input.platforms) ? input.platforms : []
  const platforms = [...new Set([
    ...rawPlatforms.map(normalizePlatformKey).filter(Boolean),
    ...platformResults.map(r => r.platform).filter(p => p && p !== 'unknown'),
  ])]

  const topRawStatus = typeof input.status === 'string' ? input.status.trim().toLowerCase() : ''
  const topError = sanitizeOpsText(input.error || input.message || input.reason || '', 300)
  const anyPlatformError = platformResults.some(r => r.status !== 'ok' || Boolean(r.error))
  const hasBlocked = topRawStatus === 'blocked' || platformResults.some(r => r.status === 'blocked')
  const hasFilterFailed = topRawStatus === 'filter_failed' || platformResults.some(r => r.status === 'filter_failed')
  const topIsError = Boolean(topRawStatus && topRawStatus !== 'ok') || Boolean(topError)
  const hasError = anyPlatformError || topIsError

  let status = 'ok'
  if (VALID_STATUSES.has(topRawStatus) && (topRawStatus !== 'ok' || !hasError)) {
    status = topRawStatus
  } else if (hasBlocked) {
    status = 'blocked'
  } else if (hasFilterFailed) {
    status = 'filter_failed'
  } else if (hasError) {
    const allErr = platformResults.length > 0 && platformResults.every(r => r.status !== 'ok')
    status = allErr || !platformResults.length ? 'failed' : 'partial'
  }

  const reasons = []
  if (topError) reasons.push(topError)
  for (const row of platformResults) {
    if (row.status === 'ok' && !row.error) continue
    const label = platformDisplayName(row.platform)
    const errText = row.error || defaultPlatformErrorText(row.platform, row.keyword, row.status, row.filterVerifyAttempts)
    const formatted = errText.includes(label) ? errText : `${label}：${errText}`
    if (!reasons.includes(formatted)) reasons.push(formatted)
  }
  if (hasError && !reasons.length) {
    reasons.push(status === 'blocked' ? '触发平台风控或登录校验已停机' : status === 'filter_failed' ? '筛选校验重试超限失败' : '任务运行异常')
  }

  const totalFound = platformResults.reduce((sum, r) => sum + r.found, 0) || safeNonNegInt(input.found, 0)
  const totalAbove = platformResults.reduce((sum, r) => sum + r.aboveThreshold, 0) || safeNonNegInt(input.aboveThreshold, 0)
  const maxAttempts = Math.max(
    safeNonNegInt(input.filterVerifyAttempts, 0),
    ...platformResults.map(r => r.filterVerifyAttempts),
    0,
  )

  return {
    runId,
    jobName,
    triggerSource,
    status,
    hasError,
    startedAt,
    finishedAt,
    updatedAt: nowIso,
    platforms,
    stats: {
      found: totalFound,
      aboveThreshold: totalAbove,
      added: safeNonNegInt(extraStats.added ?? input.added ?? input.stats?.added, 0),
      duplicates: safeNonNegInt(extraStats.duplicates ?? input.duplicates ?? input.stats?.duplicates, 0),
      skipped: safeNonNegInt(extraStats.skipped ?? input.skipped ?? input.stats?.skipped, 0),
      maxFilterVerifyAttempts: maxAttempts,
    },
    platformResults,
    errorReasons: reasons,
    errorSummary: reasons.join('；'),
    acknowledgedAt: null,
    acknowledgedBy: null,
  }
}

export async function recordJobRun(input = {}, extraStats = {}) {
  const record = buildRunRecord(input, extraStats)
  await queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    data.runs = Array.isArray(data.runs) ? data.runs : []
    const existingIdx = data.runs.findIndex(r => r.runId === record.runId)
    if (existingIdx >= 0) {
      const prev = data.runs[existingIdx]
      // 若本次上报没有新增错误且之前没有错误，保留原状态；若有错误则确保亮红点（除非只是补充统计）
      const mergedStats = {
        found: record.stats.found || prev.stats?.found || 0,
        aboveThreshold: record.stats.aboveThreshold || prev.stats?.aboveThreshold || 0,
        added: Math.max(record.stats.added, prev.stats?.added || 0),
        duplicates: Math.max(record.stats.duplicates, prev.stats?.duplicates || 0),
        skipped: Math.max(record.stats.skipped, prev.stats?.skipped || 0),
        maxFilterVerifyAttempts: Math.max(record.stats.maxFilterVerifyAttempts, prev.stats?.maxFilterVerifyAttempts || 0),
      }
      data.runs[existingIdx] = {
        ...prev,
        ...record,
        stats: mergedStats,
        acknowledgedAt: record.hasError ? null : prev.acknowledgedAt,
        acknowledgedBy: record.hasError ? null : prev.acknowledgedBy,
      }
    } else {
      data.runs.unshift(record)
    }
    data.runs.sort((a, b) => (b.finishedAt || b.startedAt || '').localeCompare(a.finishedAt || a.startedAt || ''))
    if (data.runs.length > MAX_STORED_RUNS) data.runs.length = MAX_STORED_RUNS
    // 一旦有一次完全正常的每周抓取成功上报，自动清除旧的超时确认缓存
    if (!record.hasError && record.status === 'ok') {
      data.overdueAck = null
    }
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)
  })
  return record
}

export async function reportJobRun(input = {}) {
  if (!input || typeof input !== 'object') fail('请提供有效的任务运行状态数据')
  const record = await recordJobRun(input)
  return {
    ok: true,
    runId: record.runId,
    status: record.status,
    hasError: record.hasError,
  }
}

function overdueDaysForFrequency(frequency) {
  if (frequency === 'daily') return 3
  if (frequency === 'every_3_days' || frequency === 'twice_weekly') return 5
  return DEFAULT_OVERDUE_DAYS
}

function evaluateOverdueAlert(data, nowMs = Date.now(), config = null) {
  const envEnabled = process.env.VF_WEEKLY_MONITOR_ENABLED?.trim().toLowerCase()
  if (envEnabled === '0' || envEnabled === 'false') {
    return { active: false, unresolved: false, thresholdDays: DEFAULT_OVERDUE_DAYS }
  }
  if (config && config.enabled === false && envEnabled !== '1' && envEnabled !== 'true') {
    return { active: false, unresolved: false, paused: true, thresholdDays: overdueDaysForFrequency(config.frequency) }
  }
  const rawDays = Number(process.env.VF_WEEKLY_MONITOR_MAX_DAYS)
  const fallbackDays = config ? overdueDaysForFrequency(config.frequency) : DEFAULT_OVERDUE_DAYS
  const thresholdDays = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : fallbackDays
  const thresholdMs = thresholdDays * 86400 * 1000

  const runs = Array.isArray(data?.runs) ? data.runs : []
  const weeklyRuns = runs.filter(r => !r.jobName || r.jobName === 'weekly_hot_topics')
  const latestSuccess = weeklyRuns.find(r => !r.hasError && r.status === 'ok')
  const earliestRun = weeklyRuns.at(-1)
  const envSince = process.env.VF_WEEKLY_MONITOR_SINCE?.trim()
  const envSinceMs = envSince && Number.isFinite(Date.parse(envSince)) ? Date.parse(envSince) : null

  let referenceIso = ''
  if (latestSuccess) {
    referenceIso = latestSuccess.finishedAt || latestSuccess.startedAt || ''
  } else if (earliestRun) {
    referenceIso = earliestRun.finishedAt || earliestRun.startedAt || ''
  } else if ((envEnabled === '1' || envEnabled === 'true') && envSinceMs !== null) {
    referenceIso = new Date(envSinceMs).toISOString()
  }

  if (!referenceIso) {
    return { active: false, unresolved: false, thresholdDays }
  }
  const referenceMs = Date.parse(referenceIso)
  if (!Number.isFinite(referenceMs) || nowMs - referenceMs <= thresholdMs) {
    return { active: false, unresolved: false, thresholdDays, lastReferenceAt: referenceIso }
  }

  const daysSince = Math.floor((nowMs - referenceMs) / 86400000)
  const ack = data?.overdueAck
  const ackMs = ack?.acknowledgedAt ? Date.parse(ack.acknowledgedAt) : NaN
  const isAcked = Boolean(
    ack &&
    ack.referenceIso === referenceIso &&
    Number.isFinite(ackMs) &&
    nowMs - ackMs <= thresholdMs
  )

  return {
    runId: OVERDUE_RUN_ID,
    active: true,
    unresolved: !isAcked,
    thresholdDays,
    daysSinceLastSuccess: daysSince,
    lastReferenceAt: referenceIso,
    message: latestSuccess
      ? `每周抓取超时未执行（距上次成功已 ${daysSince} 天，超过 ${thresholdDays} 天阈值）`
      : `每周抓取超时未执行（连续 ${daysSince} 天无任何成功上报）`,
    acknowledgedAt: isAcked ? ack.acknowledgedAt : null,
    acknowledgedBy: isAcked ? ack.acknowledgedBy : null,
  }
}

function buildPlatformSummaries(runs = [], xhsHealth = null, douyinHealth = null, bilibiliHealth = null, overseasHealth = {}) {
  const singleHealthByKey = {
    douyin: douyinHealth,
    x: overseasHealth?.x || null,
    tiktok: overseasHealth?.tiktok || null,
    instagram: overseasHealth?.instagram || null,
  }
  return MONITORED_PLATFORMS.map(({ key, label }) => {
    let latestEntry = null
    let latestRun = null
    for (const run of runs) {
      const matches = (run.platformResults || []).filter(r => r.platform === key)
      if (matches.length > 0) {
        latestRun = run
        const errRow = matches.find(r => r.status === 'blocked')
          || matches.find(r => r.status !== 'ok' || r.error)
          || matches[0]
        const sumFound = matches.reduce((s, r) => s + (r.found || 0), 0)
        const sumAbove = matches.reduce((s, r) => s + (r.aboveThreshold || 0), 0)
        const maxAttempts = Math.max(...matches.map(r => r.filterVerifyAttempts || 0), 0)
        latestEntry = {
          status: errRow.status,
          error: errRow.error || '',
          found: sumFound,
          aboveThreshold: sumAbove,
          filterVerifyAttempts: maxAttempts,
        }
        break
      }
      if (Array.isArray(run.platforms) && run.platforms.includes(key)) {
        latestRun = run
        latestEntry = {
          status: run.hasError ? (run.status === 'ok' ? 'failed' : run.status) : 'ok',
          error: run.hasError ? (run.errorSummary || '') : '',
          found: 0,
          aboveThreshold: 0,
          filterVerifyAttempts: run.stats?.maxFilterVerifyAttempts || 0,
        }
        break
      }
    }

    const unresolvedForPlatform = runs.filter(run =>
      run.hasError && !run.acknowledgedAt && (
        (run.platformResults || []).some(r => r.platform === key && (r.status !== 'ok' || r.error)) ||
        (!(run.platformResults?.length) && Array.isArray(run.platforms) && run.platforms.includes(key))
      )
    ).length

    const singleHealth = singleHealthByKey[key]
    if (singleHealth?.level === 'error') {
      return {
        platform: key,
        label,
        status: 'blocked',
        healthy: false,
        lamp: 'red',
        acknowledged: !singleHealth.unresolved && unresolvedForPlatform === 0,
        lastRunAt: latestRun?.finishedAt || latestRun?.startedAt || null,
        lastRunId: latestRun?.runId || '',
        unresolvedErrors: unresolvedForPlatform + (singleHealth.unresolved ? 1 : 0),
        error: singleHealth.message || `${label}账号掉线或需重新登录验证`,
        found: latestEntry?.found || 0,
        aboveThreshold: latestEntry?.aboveThreshold || 0,
        filterVerifyAttempts: latestEntry?.filterVerifyAttempts || 0,
        accountSummary: singleHealth.summary,
      }
    }

    if (key === 'xiaohongshu' && xhsHealth && xhsHealth.level !== 'idle') {
      if (xhsHealth.level === 'error') {
        return {
          platform: key,
          label,
          status: 'blocked',
          healthy: false,
          lamp: 'red',
          acknowledged: !xhsHealth.unresolved && unresolvedForPlatform === 0,
          lastRunAt: latestRun?.finishedAt || latestRun?.startedAt || null,
          lastRunId: latestRun?.runId || '',
          unresolvedErrors: unresolvedForPlatform + (xhsHealth.unresolved ? 1 : 0),
          error: `双小号均需验证（${xhsHealth.detail}）`,
          found: latestEntry?.found || 0,
          aboveThreshold: latestEntry?.aboveThreshold || 0,
          filterVerifyAttempts: latestEntry?.filterVerifyAttempts || 0,
          xhsSummary: xhsHealth.summary,
        }
      }
      if (xhsHealth.level === 'warning' && unresolvedForPlatform === 0) {
        return {
          platform: key,
          label,
          status: 'degraded',
          healthy: true,
          lamp: 'yellow',
          acknowledged: false,
          lastRunAt: latestRun?.finishedAt || latestRun?.startedAt || null,
          lastRunId: latestRun?.runId || '',
          unresolvedErrors: 0,
          error: `${xhsHealth.summary}（已自动切换健康小号分摊）`,
          found: latestEntry?.found || 0,
          aboveThreshold: latestEntry?.aboveThreshold || 0,
          filterVerifyAttempts: latestEntry?.filterVerifyAttempts || 0,
          xhsSummary: xhsHealth.summary,
        }
      }
    }

    if (!latestEntry) {
      if (key === 'xiaohongshu' && xhsHealth?.level === 'ok') {
        return {
          platform: key,
          label,
          status: 'ok',
          healthy: true,
          lamp: 'green',
          lastRunAt: null,
          unresolvedErrors: 0,
          error: '',
          found: 0,
          aboveThreshold: 0,
          filterVerifyAttempts: 0,
          xhsSummary: xhsHealth.summary,
        }
      }
      if (singleHealth?.level === 'ok') {
        return {
          platform: key,
          label,
          status: 'ok',
          healthy: true,
          lamp: 'green',
          lastRunAt: singleHealth.lastCheckedAt || null,
          unresolvedErrors: 0,
          error: '',
          found: 0,
          aboveThreshold: 0,
          filterVerifyAttempts: 0,
          accountSummary: `心跳在线（${singleHealth.slotLabel}）`,
        }
      }
      if (key === 'bilibili' && bilibiliHealth?.level === 'ok') {
        return {
          platform: key,
          label,
          status: 'ok',
          healthy: true,
          lamp: 'green',
          lastRunAt: bilibiliHealth.lastCheckedAt || null,
          unresolvedErrors: 0,
          error: '',
          found: 0,
          aboveThreshold: 0,
          filterVerifyAttempts: 0,
          accountSummary: '心跳在线',
        }
      }
      return {
        platform: key,
        label,
        status: 'idle',
        healthy: true,
        lamp: 'idle',
        lastRunAt: null,
        unresolvedErrors: 0,
        error: '',
        found: 0,
        aboveThreshold: 0,
        filterVerifyAttempts: 0,
      }
    }

    const isError = latestEntry.status !== 'ok' || Boolean(latestEntry.error)
    const hbSummary = !isError && singleHealth?.level === 'ok'
      ? '心跳在线'
      : (!isError && key === 'bilibili' && bilibiliHealth?.level === 'ok' ? '心跳在线' : '')
    return {
      platform: key,
      label,
      status: latestEntry.status,
      healthy: !isError && unresolvedForPlatform === 0,
      lamp: isError || unresolvedForPlatform > 0 ? 'red' : 'green',
      acknowledged: Boolean(isError && latestRun?.acknowledgedAt && unresolvedForPlatform === 0),
      lastRunAt: latestRun?.finishedAt || latestRun?.startedAt || null,
      lastRunId: latestRun?.runId || '',
      unresolvedErrors: unresolvedForPlatform,
      error: latestEntry.error,
      found: latestEntry.found,
      aboveThreshold: latestEntry.aboveThreshold,
      filterVerifyAttempts: latestEntry.filterVerifyAttempts,
      ...(key === 'xiaohongshu' && xhsHealth?.level === 'ok' ? { xhsSummary: xhsHealth.summary } : {}),
      ...(hbSummary ? { accountSummary: hbSummary } : {}),
    }
  })
}

function buildJobsSummary(runs = [], overdueAlert) {
  const byJob = new Map()
  for (const run of runs) {
    const name = run.jobName || 'weekly_hot_topics'
    if (!byJob.has(name)) {
      byJob.set(name, {
        jobName: name,
        lastRunAt: run.finishedAt || run.startedAt || null,
        lastStatus: run.status,
        lastSuccessAt: null,
        totalRuns: 0,
        unresolvedErrorCount: 0,
      })
    }
    const entry = byJob.get(name)
    entry.totalRuns++
    if (!entry.lastSuccessAt && !run.hasError && run.status === 'ok') {
      entry.lastSuccessAt = run.finishedAt || run.startedAt || null
    }
    if (run.hasError && !run.acknowledgedAt) {
      entry.unresolvedErrorCount++
    }
  }
  if (!byJob.has('weekly_hot_topics')) {
    byJob.set('weekly_hot_topics', {
      jobName: 'weekly_hot_topics',
      lastRunAt: null,
      lastStatus: 'idle',
      lastSuccessAt: null,
      totalRuns: 0,
      unresolvedErrorCount: 0,
    })
  }
  if (overdueAlert?.unresolved) {
    const weekly = byJob.get('weekly_hot_topics')
    if (weekly) weekly.unresolvedErrorCount++
  }
  return [...byJob.values()]
}

function computeWorkerOfflineThresholdMinutes(config = null) {
  const interval = Number(config?.heartbeatIntervalMinutes) || 60
  const jitter = Number.isFinite(Number(config?.heartbeatJitterMinutes)) ? Number(config.heartbeatJitterMinutes) : 10
  return Math.max(interval * 2 + jitter * 2, interval + 30)
}

function ensureQueueStruct(data) {
  if (!data.queue || typeof data.queue !== 'object') {
    data.queue = { paused: false, tasks: [] }
  }
  if (!Array.isArray(data.queue.tasks)) data.queue.tasks = []
  data.queue.paused = Boolean(data.queue.paused)
  return data.queue
}

function orderedQueuedCandidates(tasks = []) {
  return tasks
    .filter(t => t && t.status === 'queued')
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || (a.createdAt || '').localeCompare(b.createdAt || ''))
}

function formatQueueView(rawQueue) {
  const paused = Boolean(rawQueue?.paused)
  const rawTasks = Array.isArray(rawQueue?.tasks) ? rawQueue.tasks : []
  const runningTasks = rawTasks.filter(t => t && t.status === 'running')
  const queuedTasks = orderedQueuedCandidates(rawTasks).map((task, idx) => ({
    ...task,
    queuePosition: idx + 1,
  }))
  const finishedTasks = rawTasks
    .filter(t => t && t.status !== 'running' && t.status !== 'queued')
    .sort((a, b) => (b.finishedAt || b.updatedAt || b.createdAt || '').localeCompare(a.finishedAt || a.updatedAt || a.createdAt || ''))

  return {
    paused,
    runningCount: runningTasks.length,
    queuedCount: queuedTasks.length,
    finishedCount: finishedTasks.length,
    activeTask: runningTasks[0] || null,
    tasks: [...runningTasks, ...queuedTasks, ...finishedTasks].slice(0, MAX_STORED_QUEUE_TASKS),
  }
}

function normalizeXhsAccountsMap(rawInput, prevMap = {}) {
  const merged = {}
  const copySlot = (slotKey, src) => {
    if (!slotKey || !src || typeof src !== 'object') return
    const cleanSlot = cleanIdentifier(slotKey, 40, '')
    if (!cleanSlot) return
    const rawStatus = typeof src.status === 'string' ? src.status.trim().toLowerCase() : 'idle'
    const status = rawStatus === 'blocked' || rawStatus === 'verify_required' || rawStatus === 'error'
      ? 'blocked'
      : rawStatus === 'ok' || rawStatus === 'healthy' || rawStatus === 'normal'
        ? 'ok'
        : 'idle'
    merged[cleanSlot] = {
      status,
      ...(src.lastSuccessAt ? { lastSuccessAt: safeIsoTime(src.lastSuccessAt, '') || undefined } : {}),
      ...(src.blockedAt ? { blockedAt: safeIsoTime(src.blockedAt, '') || undefined } : {}),
      ...(src.keyword ? { keyword: sanitizeOpsText(String(src.keyword), 60) } : {}),
    }
  }

  if (prevMap && typeof prevMap === 'object' && !Array.isArray(prevMap)) {
    for (const [k, v] of Object.entries(prevMap)) copySlot(k, v)
  }
  if (Array.isArray(rawInput)) {
    rawInput.slice(0, 6).forEach((entry, idx) => {
      if (entry && typeof entry === 'object') {
        copySlot(entry.slot || entry.id || entry.name || DEFAULT_XHS_SLOTS[idx] || `slot-${idx + 1}`, entry)
      }
    })
  } else if (rawInput && typeof rawInput === 'object') {
    for (const [k, v] of Object.entries(rawInput).slice(0, 6)) {
      if (typeof v === 'string') copySlot(k, { status: v })
      else copySlot(k, v)
    }
  }
  return merged
}

function evaluateXhsAccounts(rawSlotsMap, data = null) {
  const map = rawSlotsMap && typeof rawSlotsMap === 'object' ? rawSlotsMap : {}
  const extraKeys = Object.keys(map).filter(k => !DEFAULT_XHS_SLOTS.includes(k)).slice(0, 4)
  const slotOrder = [...DEFAULT_XHS_SLOTS, ...extraKeys]

  const slots = slotOrder.map((slotKey, idx) => {
    const entry = map[slotKey] || {}
    const status = entry.status === 'blocked' ? 'blocked' : entry.status === 'ok' ? 'ok' : 'idle'
    const num = idx + 1
    const shortLabel = `${num}号`
    const label = slotKey === 'default'
      ? '小号1（默认槽）'
      : slotKey === 'xhs-backup'
        ? '小号2（备用槽）'
        : `小号${num}（${slotKey}）`
    const statusText = status === 'blocked' ? '需验证' : status === 'ok' ? '正常' : '待命'
    return {
      slot: slotKey,
      index: num,
      shortLabel,
      label,
      status,
      statusText,
      lamp: status === 'blocked' ? 'red' : status === 'ok' ? 'green' : 'idle',
      lastSuccessAt: entry.lastSuccessAt || null,
      blockedAt: entry.blockedAt || null,
      keyword: entry.keyword || '',
    }
  })

  const totalCount = slots.length
  const blockedCount = slots.filter(s => s.status === 'blocked').length
  const okCount = slots.filter(s => s.status === 'ok').length
  const detail = slots.map(s => `${s.shortLabel}${s.statusText}`).join(' / ')

  if (totalCount > 0 && blockedCount >= totalCount) {
    const fingerprint = slots.map(s => `${s.slot}:${s.blockedAt || 'blocked'}`).join('|')
    const ack = data?.xhsDualBlockedAck
    const isAcked = Boolean(ack && ack.fingerprint === fingerprint)
    return {
      runId: XHS_DUAL_BLOCKED_RUN_ID,
      level: 'error',
      lamp: 'red',
      summary: '双号均需验证',
      detail,
      message: `小红书双小号均触发登录/安全验证（${detail}），请在 Mac mini 独立小号窗口扫码恢复`,
      totalCount,
      blockedCount,
      okCount,
      unresolved: !isAcked,
      warning: false,
      fingerprint,
      acknowledgedAt: isAcked ? ack.acknowledgedAt : null,
      acknowledgedBy: isAcked ? ack.acknowledgedBy : null,
      slots,
    }
  }

  if (blockedCount > 0) {
    return {
      runId: '',
      level: 'warning',
      lamp: 'yellow',
      summary: detail,
      detail,
      message: `小红书小号状态提醒：${detail}（已自动切换健康小号继续分摊抓取）`,
      totalCount,
      blockedCount,
      okCount,
      unresolved: false,
      warning: true,
      slots,
    }
  }

  if (okCount > 0) {
    return {
      runId: '',
      level: 'ok',
      lamp: 'green',
      summary: detail,
      detail,
      message: '',
      totalCount,
      blockedCount: 0,
      okCount,
      unresolved: false,
      warning: false,
      slots,
    }
  }

  return {
    runId: '',
    level: 'idle',
    lamp: 'idle',
    summary: detail,
    detail,
    message: '',
    totalCount,
    blockedCount: 0,
    okCount: 0,
    unresolved: false,
    warning: false,
    slots,
  }
}

function normalizeSinglePlatformAccount(rawInput, prevObj = null) {
  if (rawInput === undefined || rawInput === null) return prevObj || null
  const src = typeof rawInput === 'string' ? { status: rawInput } : (typeof rawInput === 'object' ? rawInput : null)
  if (!src) return prevObj || null
  const rawStatus = typeof src.status === 'string' ? src.status.trim().toLowerCase() : 'idle'
  const status = ['blocked', 'offline', 'verify_required', 'login_required', 'error'].includes(rawStatus)
    ? 'blocked'
    : ['ok', 'online', 'healthy', 'normal'].includes(rawStatus)
      ? 'ok'
      : 'idle'
  const slot = cleanIdentifier(src.slot || prevObj?.slot || 'default', 40, 'default')
  return {
    status,
    slot,
    ...(src.checkedAt || src.lastSuccessAt
      ? { lastCheckedAt: safeIsoTime(src.checkedAt || src.lastSuccessAt, '') || prevObj?.lastCheckedAt || undefined }
      : (prevObj?.lastCheckedAt ? { lastCheckedAt: prevObj.lastCheckedAt } : {})),
    ...(status === 'blocked'
      ? {
        blockedAt: safeIsoTime(src.blockedAt || src.checkedAt, new Date().toISOString()),
        ...(src.reason || src.keyword ? { reason: sanitizeOpsText(String(src.reason || src.keyword), 100) } : {}),
      }
      : {}),
  }
}

const SINGLE_ACCOUNT_META = {
  douyin: { label: '抖音小号', runId: DOUYIN_OFFLINE_RUN_ID, ackField: 'douyinOfflineAck', workerField: 'douyinAccount' },
  x: { label: 'X 账号', runId: X_OFFLINE_RUN_ID, ackField: 'xOfflineAck', workerField: 'xAccount' },
  tiktok: { label: 'TikTok 账号', runId: TIKTOK_OFFLINE_RUN_ID, ackField: 'tiktokOfflineAck', workerField: 'tiktokAccount' },
  instagram: { label: 'Instagram 账号', runId: INSTAGRAM_OFFLINE_RUN_ID, ackField: 'instagramOfflineAck', workerField: 'instagramAccount' },
}

function evaluateSinglePlatformAccount(platKey, rawAcc, data = null) {
  const meta = SINGLE_ACCOUNT_META[platKey] || SINGLE_ACCOUNT_META.douyin
  if (!rawAcc || !rawAcc.status || rawAcc.status === 'idle') {
    return {
      platform: platKey,
      label: meta.label,
      runId: '',
      level: 'idle',
      lamp: 'idle',
      status: 'idle',
      slot: 'default',
      slotLabel: '默认槽',
      summary: '待心跳检测',
      unresolved: false,
      lastCheckedAt: null,
    }
  }
  const slotLabel = rawAcc.slot === 'xhs-backup' ? '备用槽' : '默认槽'
  if (rawAcc.status === 'blocked') {
    const fingerprint = `${platKey}:${rawAcc.blockedAt || 'blocked'}`
    const ack = data?.[meta.ackField]
    const isAcked = Boolean(ack && ack.fingerprint === fingerprint)
    return {
      platform: platKey,
      label: meta.label,
      runId: meta.runId,
      level: 'error',
      lamp: 'red',
      status: 'blocked',
      slot: rawAcc.slot || 'default',
      slotLabel,
      summary: '掉线 / 需验证',
      reason: rawAcc.reason || '',
      message: `${meta.label}掉线或触发验证（${slotLabel}${rawAcc.reason ? ' · ' + rawAcc.reason : ''}），请在 Mac mini 浏览器确认登录态`,
      fingerprint,
      unresolved: !isAcked,
      lastCheckedAt: rawAcc.lastCheckedAt || rawAcc.blockedAt || null,
      acknowledgedAt: isAcked ? ack.acknowledgedAt : null,
      acknowledgedBy: isAcked ? ack.acknowledgedBy : null,
    }
  }
  return {
    platform: platKey,
    label: meta.label,
    runId: '',
    level: 'ok',
    lamp: 'green',
    status: 'ok',
    slot: rawAcc.slot || 'default',
    slotLabel,
    summary: '在线正常',
    unresolved: false,
    lastCheckedAt: rawAcc.lastCheckedAt || null,
  }
}

function evaluateDouyinAccount(rawDy, data = null) {
  return evaluateSinglePlatformAccount('douyin', rawDy, data)
}

function evaluateBilibiliAccount(rawBili) {
  if (!rawBili || !rawBili.status || rawBili.status === 'idle') {
    return { level: 'idle', lamp: 'idle', status: 'idle', summary: '待检测', lastCheckedAt: null }
  }
  if (rawBili.status === 'blocked') {
    return { level: 'error', lamp: 'red', status: 'blocked', summary: '需验证', lastCheckedAt: rawBili.lastCheckedAt || null }
  }
  return { level: 'ok', lamp: 'green', status: 'ok', summary: '在线正常', lastCheckedAt: rawBili.lastCheckedAt || null }
}

function safeMetricFloat(raw, min, max, digits = 1) {
  if (raw === undefined || raw === null || raw === '') return null
  const num = Number(raw)
  if (!Number.isFinite(num)) return null
  const clamped = Math.max(min, Math.min(max, num))
  const factor = 10 ** digits
  return Math.round(clamped * factor) / factor
}

export function normalizeSystemMetrics(rawInput, prevObj = null) {
  if (!rawInput || typeof rawInput !== 'object') return prevObj || null
  const cpuPercent = safeMetricFloat(rawInput.cpuPercent, 0, 100, 1)
  const loadAvg1m = safeMetricFloat(rawInput.loadAvg1m, 0, 999, 2)
  const loadAvg5m = safeMetricFloat(rawInput.loadAvg5m, 0, 999, 2)
  const loadAvg15m = safeMetricFloat(rawInput.loadAvg15m, 0, 999, 2)
  const cpuCores = safeMetricFloat(rawInput.cpuCores, 1, 512, 0)
  const memUsedGb = safeMetricFloat(rawInput.memUsedGb, 0, 4096, 2)
  const memTotalGb = safeMetricFloat(rawInput.memTotalGb, 0.1, 4096, 2)
  const explicitMemPct = safeMetricFloat(rawInput.memPercent, 0, 100, 1)
  const memPercent = explicitMemPct !== null
    ? explicitMemPct
    : (memUsedGb !== null && memTotalGb ? Math.round((memUsedGb / memTotalGb) * 1000) / 10 : null)
  const diskFreeGb = safeMetricFloat(rawInput.diskFreeGb, 0, 1000000, 1)
  const diskTotalGb = safeMetricFloat(rawInput.diskTotalGb, 0.1, 1000000, 1)
  const explicitDiskPct = safeMetricFloat(rawInput.diskUsedPercent ?? rawInput.diskPercent, 0, 100, 1)
  const diskUsedPercent = explicitDiskPct !== null
    ? explicitDiskPct
    : (diskFreeGb !== null && diskTotalGb ? Math.round(((diskTotalGb - diskFreeGb) / diskTotalGb) * 1000) / 10 : null)
  const nasMounted = rawInput.nasMounted !== undefined
    ? Boolean(rawInput.nasMounted)
    : (prevObj?.nasMounted ?? null)
  const nasName = sanitizeOpsText(String(rawInput.nasName || prevObj?.nasName || 'SANDISK ELE'), 60) || 'SANDISK ELE'
  const nasFreeGb = nasMounted === false ? null : safeMetricFloat(rawInput.nasFreeGb, 0, 1000000, 1)
  const nasTotalGb = nasMounted === false ? null : safeMetricFloat(rawInput.nasTotalGb, 0.1, 1000000, 1)
  const uptimeSeconds = rawInput.uptimeSeconds !== undefined ? safeNonNegInt(rawInput.uptimeSeconds, 0) : (prevObj?.uptimeSeconds ?? null)
  const egoProcessCount = rawInput.egoProcessCount !== undefined ? safeNonNegInt(rawInput.egoProcessCount, 0) : (prevObj?.egoProcessCount ?? null)
  const egoMemMb = rawInput.egoMemMb !== undefined ? safeNonNegInt(rawInput.egoMemMb, 0) : (prevObj?.egoMemMb ?? null)
  const collectedAt = safeIsoTime(rawInput.collectedAt, new Date().toISOString())

  return {
    cpuPercent,
    loadAvg1m,
    loadAvg5m,
    loadAvg15m,
    cpuCores,
    memUsedGb,
    memTotalGb,
    memPercent,
    diskFreeGb,
    diskTotalGb,
    diskUsedPercent,
    nasMounted,
    nasName,
    nasFreeGb,
    nasTotalGb,
    uptimeSeconds,
    egoProcessCount,
    egoMemMb,
    collectedAt,
  }
}

export function evaluateSystemMetrics(rawMetrics) {
  if (!rawMetrics || typeof rawMetrics !== 'object') return null
  const warnings = []
  let level = 'normal'

  if (typeof rawMetrics.cpuPercent === 'number') {
    if (rawMetrics.cpuPercent >= 85) {
      level = 'high'
      warnings.push(`CPU 占用偏高（${Math.round(rawMetrics.cpuPercent)}%）`)
    } else if (rawMetrics.cpuPercent >= 70 && level === 'normal') {
      level = 'warning'
    }
  }
  if (typeof rawMetrics.memPercent === 'number') {
    if (rawMetrics.memPercent >= 88) {
      level = 'high'
      warnings.push(`内存占用偏高（${Math.round(rawMetrics.memPercent)}%）`)
    } else if (rawMetrics.memPercent >= 78 && level === 'normal') {
      level = 'warning'
    }
  }
  if (typeof rawMetrics.diskFreeGb === 'number' && rawMetrics.diskFreeGb < 10) {
    level = 'high'
    warnings.push(`本机磁盘空间不足（仅剩 ${rawMetrics.diskFreeGb} GB）`)
  }
  if (rawMetrics.nasMounted === false) {
    if (level === 'normal') level = 'warning'
    warnings.push(`外接素材盘 ${rawMetrics.nasName || 'SANDISK ELE'} 未挂载`)
  }

  return {
    ...rawMetrics,
    level,
    lamp: level === 'high' ? 'red' : level === 'warning' ? 'yellow' : 'green',
    warnings,
  }
}

function evaluateWorkerStatus(data, nowMs = Date.now(), config = null) {
  const thresholdMinutes = computeWorkerOfflineThresholdMinutes(config)
  const intervalMinutes = Number(config?.heartbeatIntervalMinutes) || 60
  const jitterMinutes = Number.isFinite(Number(config?.heartbeatJitterMinutes)) ? Number(config.heartbeatJitterMinutes) : 10
  const rawWorker = data?.worker
  const queueView = formatQueueView(data?.queue)
  const xhsAccounts = evaluateXhsAccounts(rawWorker?.xhsAccounts, data)
  const douyinAccount = evaluateSinglePlatformAccount('douyin', rawWorker?.douyinAccount, data)
  const bilibiliAccount = evaluateBilibiliAccount(rawWorker?.bilibiliAccount)
  const xAccount = evaluateSinglePlatformAccount('x', rawWorker?.xAccount, data)
  const tiktokAccount = evaluateSinglePlatformAccount('tiktok', rawWorker?.tiktokAccount, data)
  const instagramAccount = evaluateSinglePlatformAccount('instagram', rawWorker?.instagramAccount, data)
  const overseasAccounts = { x: xAccount, tiktok: tiktokAccount, instagram: instagramAccount }
  const systemMetrics = evaluateSystemMetrics(rawWorker?.systemMetrics)

  if (!rawWorker || !rawWorker.lastHeartbeatAt) {
    return {
      worker: {
        workerId: 'macmini',
        name: 'Mac mini 抓取节点',
        host: '',
        status: 'never_connected',
        lamp: 'idle',
        healthy: true,
        lastHeartbeatAt: null,
        nextExpectedHeartbeatAt: null,
        nextScheduledRunAt: null,
        minutesSinceHeartbeat: null,
        heartbeatIntervalMinutes: intervalMinutes,
        heartbeatJitterMinutes: jitterMinutes,
        offlineThresholdMinutes: thresholdMinutes,
        currentTaskId: null,
        currentStep: '',
        lastAlert: '',
        systemMetrics: null,
        xhsAccounts,
        douyinAccount,
        bilibiliAccount,
        xAccount,
        tiktokAccount,
        instagramAccount,
      },
      offlineAlert: {
        runId: WORKER_OFFLINE_RUN_ID,
        active: false,
        unresolved: false,
        thresholdMinutes,
      },
      xhsAccounts,
      douyinAccount,
      bilibiliAccount,
      xAccount,
      tiktokAccount,
      instagramAccount,
      overseasAccounts,
      queue: queueView,
    }
  }

  const hbMs = Date.parse(rawWorker.lastHeartbeatAt)
  const elapsedMs = Number.isFinite(hbMs) ? Math.max(0, nowMs - hbMs) : 0
  const minutesSince = Math.floor(elapsedMs / 60000)
  const isOffline = Number.isFinite(hbMs) && elapsedMs > thresholdMinutes * 60000

  let offlineAlert = {
    runId: WORKER_OFFLINE_RUN_ID,
    active: false,
    unresolved: false,
    thresholdMinutes,
    lastHeartbeatAt: rawWorker.lastHeartbeatAt,
  }

  if (isOffline) {
    const ack = data?.workerOfflineAck
    const isAcked = Boolean(ack && ack.lastHeartbeatAt === rawWorker.lastHeartbeatAt)
    const hoursText = minutesSince >= 60
      ? `${Math.floor(minutesSince / 60)} 小时 ${minutesSince % 60} 分钟`
      : `${minutesSince} 分钟`
    offlineAlert = {
      runId: WORKER_OFFLINE_RUN_ID,
      active: true,
      unresolved: !isAcked,
      thresholdMinutes,
      minutesSinceHeartbeat: minutesSince,
      lastHeartbeatAt: rawWorker.lastHeartbeatAt,
      message: `${rawWorker.name || 'Mac mini'} 已掉线（距上次心跳 ${hoursText}，超过 ${Math.round(thresholdMinutes / 60 * 10) / 10} 小时阈值）`,
      acknowledgedAt: isAcked ? ack.acknowledgedAt : null,
      acknowledgedBy: isAcked ? ack.acknowledgedBy : null,
    }
  }

  const anySingleError = [douyinAccount, xAccount, tiktokAccount, instagramAccount].some(a => a.level === 'error')
  const activeTask = queueView.activeTask
  const isBusy = !isOffline && (Boolean(activeTask) || rawWorker.state === 'busy')
  const status = isOffline ? 'offline' : (isBusy ? 'online_busy' : 'online_idle')
  const lamp = isOffline
    ? 'red'
    : isBusy
      ? 'blue'
      : (xhsAccounts.level === 'error' || anySingleError)
        ? 'red'
        : xhsAccounts.level === 'warning'
          ? 'yellow'
          : 'green'

  return {
    worker: {
      workerId: rawWorker.workerId || 'macmini',
      name: rawWorker.name || 'Mac mini 抓取节点',
      host: rawWorker.host || '',
      status,
      lamp,
      healthy: !isOffline && xhsAccounts.level !== 'error' && !anySingleError,
      lastHeartbeatAt: rawWorker.lastHeartbeatAt,
      nextExpectedHeartbeatAt: rawWorker.nextExpectedHeartbeatAt || null,
      nextScheduledRunAt: rawWorker.nextScheduledRunAt || null,
      minutesSinceHeartbeat: minutesSince,
      heartbeatIntervalMinutes: intervalMinutes,
      heartbeatJitterMinutes: jitterMinutes,
      offlineThresholdMinutes: thresholdMinutes,
      currentTaskId: activeTask?.id || rawWorker.currentTaskId || null,
      currentStep: activeTask?.progress || rawWorker.currentStep || '',
      lastAlert: rawWorker.lastAlert || '',
      systemMetrics,
      xhsAccounts,
      douyinAccount,
      bilibiliAccount,
      xAccount,
      tiktokAccount,
      instagramAccount,
    },
    offlineAlert,
    xhsAccounts,
    douyinAccount,
    bilibiliAccount,
    xAccount,
    tiktokAccount,
    instagramAccount,
    overseasAccounts,
    queue: queueView,
  }
}

function claimFirstQueuedTask(queue, worker, nowIso) {
  if (queue.paused) return null
  const alreadyRunning = queue.tasks.find(t => t && t.status === 'running')
  if (alreadyRunning) return null
  const candidates = orderedQueuedCandidates(queue.tasks)
  const next = candidates[0]
  if (!next) return null
  next.status = 'running'
  next.startedAt = nowIso
  next.updatedAt = nowIso
  next.progress = 'Mac mini 已领单，正在启动执行…'
  next.progressPercent = 5
  if (worker) {
    worker.state = 'busy'
    worker.currentTaskId = next.id
    worker.currentStep = next.progress
  }
  return { ...next }
}

function trimQueueTasks(queue) {
  const active = queue.tasks.filter(t => t && (t.status === 'running' || t.status === 'queued'))
  const done = queue.tasks
    .filter(t => t && t.status !== 'running' && t.status !== 'queued')
    .sort((a, b) => (b.finishedAt || b.updatedAt || b.createdAt || '').localeCompare(a.finishedAt || a.updatedAt || a.createdAt || ''))
  const maxDone = Math.max(10, MAX_STORED_QUEUE_TASKS - active.length)
  queue.tasks = [...active, ...done.slice(0, maxDone)]
}

export async function workerHeartbeat(input = {}, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString()
  const config = await readWeeklyHotConfig()

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    data.runs = Array.isArray(data.runs) ? data.runs : []
    const queue = ensureQueueStruct(data)

    const workerId = cleanIdentifier(input.workerId, 60, 'macmini')
    const name = sanitizeOpsText(input.workerName || input.name || data.worker?.name || 'Mac mini 抓取节点', 60) || 'Mac mini 抓取节点'
    const host = sanitizeOpsText(input.host || data.worker?.host || '', 80)
    const isErrorReport = input.state === 'error'
    const rawState = input.state === 'busy' ? 'busy' : isErrorReport ? (data.worker?.state || 'idle') : 'idle'
    const reportedTaskId = cleanIdentifier(input.currentTaskId, 80, '')
    const reportedStep = sanitizeOpsText(input.progress || input.currentStep || '', 200)
    const lastAlert = isErrorReport
      ? sanitizeOpsText(input.alert || input.lastError || '', 300)
      : (input.alert || input.lastError ? sanitizeOpsText(input.alert || input.lastError, 300) : '')
    const xhsAccountsMap = normalizeXhsAccountsMap(input.xhsAccounts, data.worker?.xhsAccounts)
    const douyinAccount = normalizeSinglePlatformAccount(input.douyinAccount, data.worker?.douyinAccount)
    const bilibiliAccount = normalizeSinglePlatformAccount(input.bilibiliAccount, data.worker?.bilibiliAccount)
    const xAccount = normalizeSinglePlatformAccount(input.xAccount, data.worker?.xAccount)
    const tiktokAccount = normalizeSinglePlatformAccount(input.tiktokAccount, data.worker?.tiktokAccount)
    const instagramAccount = normalizeSinglePlatformAccount(input.instagramAccount, data.worker?.instagramAccount)
    const systemMetrics = normalizeSystemMetrics(input.systemMetrics, data.worker?.systemMetrics)

    const defaultNextSec = (config.heartbeatIntervalMinutes || 60) * 60
    const nextSecRaw = Number(input.nextHeartbeatInSeconds)
    const nextSec = Number.isFinite(nextSecRaw) && nextSecRaw >= 30 && nextSecRaw <= 86400 ? Math.floor(nextSecRaw) : defaultNextSec
    const nextExpectedHeartbeatAt = input.nextHeartbeatInSeconds !== undefined || !data.worker?.nextExpectedHeartbeatAt
      ? new Date(nowMs + nextSec * 1000).toISOString()
      : data.worker.nextExpectedHeartbeatAt
    const nextScheduledRunAt = input.nextScheduledRunAt ? safeIsoTime(input.nextScheduledRunAt, '') || null : (data.worker?.nextScheduledRunAt || null)

    data.worker = {
      workerId,
      name,
      host,
      state: rawState,
      lastHeartbeatAt: nowIso,
      nextExpectedHeartbeatAt,
      nextScheduledRunAt,
      currentTaskId: reportedTaskId || (isErrorReport ? data.worker?.currentTaskId || null : null),
      currentStep: reportedStep || (isErrorReport ? data.worker?.currentStep || '' : ''),
      lastAlert,
      ...(systemMetrics ? { systemMetrics } : {}),
      xhsAccounts: xhsAccountsMap,
      ...(douyinAccount ? { douyinAccount } : {}),
      ...(bilibiliAccount ? { bilibiliAccount } : {}),
      ...(xAccount ? { xAccount } : {}),
      ...(tiktokAccount ? { tiktokAccount } : {}),
      ...(instagramAccount ? { instagramAccount } : {}),
    }
    // 收到新心跳后自动清除旧的掉线确认状态；若双小号或任意平台账号已恢复，自动清除对应确认状态
    data.workerOfflineAck = null
    const xhsEval = evaluateXhsAccounts(xhsAccountsMap, data)
    if (xhsEval.level !== 'error') {
      data.xhsDualBlockedAck = null
    }
    if (evaluateSinglePlatformAccount('douyin', douyinAccount, data).level !== 'error') data.douyinOfflineAck = null
    if (evaluateSinglePlatformAccount('x', xAccount, data).level !== 'error') data.xOfflineAck = null
    if (evaluateSinglePlatformAccount('tiktok', tiktokAccount, data).level !== 'error') data.tiktokOfflineAck = null
    if (evaluateSinglePlatformAccount('instagram', instagramAccount, data).level !== 'error') data.instagramOfflineAck = null

    // 检查是否有遗留 running 任务与 Mac mini 实际空闲状态不一致（error 上报时不误杀正在收尾的任务）
    const runningTask = queue.tasks.find(t => t && t.status === 'running')
    if (runningTask && !isErrorReport) {
      if (reportedTaskId === runningTask.id) {
        if (reportedStep) runningTask.progress = reportedStep
        if (Number.isFinite(Number(input.progressPercent))) {
          runningTask.progressPercent = Math.max(0, Math.min(100, Math.floor(Number(input.progressPercent))))
        }
        runningTask.updatedAt = nowIso
        data.worker.state = 'busy'
        data.worker.currentTaskId = runningTask.id
      } else if (rawState === 'idle' && !reportedTaskId) {
        runningTask.status = 'failed'
        runningTask.finishedAt = nowIso
        runningTask.updatedAt = nowIso
        runningTask.error = 'Mac mini 重启或连接恢复时该任务已中断，可点击重试'
        runningTask.progress = runningTask.error
      }
    }

    let claimedTask = null
    if (!isErrorReport && input.claimNext !== false && rawState === 'idle') {
      claimedTask = claimFirstQueuedTask(queue, data.worker, nowIso)
    }

    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)

    const view = evaluateWorkerStatus(data, nowMs, config)
    return {
      ok: true,
      serverTime: nowIso,
      queuePaused: queue.paused,
      config,
      claimedTask,
      worker: view.worker,
    }
  })
}

export async function updateWorkerTask(input = {}, nowMs = Date.now()) {
  if (!input || typeof input !== 'object') fail('请提供有效的任务进度数据')
  const taskId = cleanIdentifier(input.taskId || input.id, 80, '')
  if (!taskId) fail('缺少 taskId')
  const nowIso = new Date(nowMs).toISOString()
  const config = await readWeeklyHotConfig()

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    data.runs = Array.isArray(data.runs) ? data.runs : []
    const queue = ensureQueueStruct(data)
    const task = queue.tasks.find(t => t && t.id === taskId)
    if (!task) fail('找不到对应的队列任务', 404)

    // 任何任务进度上报同时刷新节点活跃心跳时间与小红书小号状态（若附带）
    if (data.worker) {
      data.worker.lastHeartbeatAt = nowIso
      data.workerOfflineAck = null
      if (input.xhsAccounts) {
        data.worker.xhsAccounts = normalizeXhsAccountsMap(input.xhsAccounts, data.worker.xhsAccounts)
        if (evaluateXhsAccounts(data.worker.xhsAccounts, data).level !== 'error') {
          data.xhsDualBlockedAck = null
        }
      }
      if (input.douyinAccount) {
        data.worker.douyinAccount = normalizeSinglePlatformAccount(input.douyinAccount, data.worker.douyinAccount)
        if (evaluateDouyinAccount(data.worker.douyinAccount, data).level !== 'error') {
          data.douyinOfflineAck = null
        }
      }
      if (input.bilibiliAccount) {
        data.worker.bilibiliAccount = normalizeSinglePlatformAccount(input.bilibiliAccount, data.worker.bilibiliAccount)
      }
      if (input.systemMetrics) {
        data.worker.systemMetrics = normalizeSystemMetrics(input.systemMetrics, data.worker.systemMetrics)
      }
      for (const [pKey, meta] of Object.entries(SINGLE_ACCOUNT_META)) {
        if (pKey === 'douyin') continue
        if (input[meta.workerField]) {
          data.worker[meta.workerField] = normalizeSinglePlatformAccount(input[meta.workerField], data.worker[meta.workerField])
          if (evaluateSinglePlatformAccount(pKey, data.worker[meta.workerField], data).level !== 'error') {
            data[meta.ackField] = null
          }
        }
      }
    }

    const rawStatus = typeof input.status === 'string' ? input.status.trim().toLowerCase() : task.status
    if (!['running', 'succeeded', 'failed'].includes(rawStatus)) {
      fail('任务状态无效')
    }

    const progress = sanitizeOpsText(input.progress || '', 220)
    const resultSummary = sanitizeOpsText(input.resultSummary || '', 260)
    const errorText = sanitizeOpsText(input.error || '', 300)
    const linkedRunId = cleanIdentifier(input.linkedRunId || input.runId, 120, '')

    // 判断是否为「单小红书小号遇验证但已成功切另一健康小号兜底」（此时亮黄点提醒，不误报红点崩溃）
    const xhsEvalNow = evaluateXhsAccounts(data.worker?.xhsAccounts, data)
    const isSingleXhsFailover =
      rawStatus === 'failed' &&
      xhsEvalNow.level === 'warning' &&
      /\[xiaohongshu:[^\]]+\]/.test(errorText) &&
      !/\[(?:douyin|bilibili)\]/.test(errorText) &&
      !errorText.includes('均处于需验证')

    const effectiveStatus = isSingleXhsFailover ? 'succeeded' : rawStatus

    task.status = effectiveStatus
    task.updatedAt = nowIso
    if (!task.startedAt) task.startedAt = nowIso
    if (progress) task.progress = progress
    if (Number.isFinite(Number(input.progressPercent))) {
      task.progressPercent = Math.max(0, Math.min(100, Math.floor(Number(input.progressPercent))))
    }
    if (linkedRunId) task.linkedRunId = linkedRunId
    if (resultSummary) task.resultSummary = resultSummary

    let nextTask = null
    if (effectiveStatus === 'running') {
      if (data.worker) {
        data.worker.state = 'busy'
        data.worker.currentTaskId = task.id
        data.worker.currentStep = task.progress || '正在执行任务…'
      }
    } else {
      task.finishedAt = nowIso
      if (effectiveStatus === 'succeeded') {
        task.progressPercent = 100
        task.error = ''
        if (isSingleXhsFailover) {
          const note = `已完成（小红书 ${xhsEvalNow.summary}，已自动切健康小号完成抓取）`
          task.resultSummary = note
          task.progress = note
        } else if (!progress && resultSummary) {
          task.progress = resultSummary
        } else if (!progress) {
          task.progress = '执行完成'
        }
      } else if (effectiveStatus === 'failed') {
        task.error = errorText || '任务执行失败'
        if (!progress) task.progress = task.error
        const isDualXhsErrorOnly = xhsEvalNow.level === 'error' && /xiaohongshu/.test(task.error) && !/douyin|bilibili/.test(task.error)
        if (!linkedRunId && input.reportRunError !== false && !isDualXhsErrorOnly) {
          const errRun = buildRunRecord({
            runId: `qfail-${task.id}-${Date.now()}`,
            triggerSource: task.triggerSource || 'manual',
            startedAt: task.startedAt,
            finishedAt: nowIso,
            platforms: task.platforms || [],
            status: input.errorKind === 'blocked' || /验证|登录/.test(task.error) ? 'blocked' : 'failed',
            error: `${task.title}：${task.error}`,
          })
          data.runs.unshift(errRun)
          if (data.runs.length > MAX_STORED_RUNS) data.runs.length = MAX_STORED_RUNS
        }
      }
      if (data.worker && data.worker.currentTaskId === task.id) {
        data.worker.currentTaskId = null
        data.worker.state = 'idle'
        data.worker.currentStep = ''
      }
      // 串行续领：当前任务跑完后如队列还有等待任务，直接接着领下一条，全部跑完再进入 1 小时休眠
      if (input.claimNext === true) {
        nextTask = claimFirstQueuedTask(queue, data.worker, nowIso)
      }
    }

    trimQueueTasks(queue)
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)

    return {
      ok: true,
      task,
      nextTask,
      queuePaused: queue.paused,
    }
  })
}

export async function enqueueWorkerTask(input = {}, actor, nowMs = Date.now()) {
  if (!actor?.id) fail('请先登录账号', 401)
  const config = await readWeeklyHotConfig()
  const nowIso = new Date(nowMs).toISOString()

  const kind = cleanIdentifier(input.kind, 40, 'weekly_hot')
  const allowedOrder = ALL_ALLOWED_PLATFORMS
  const defaultPlats = kind === 'overseas_feed' ? ['x', 'tiktok', 'instagram'] : config.platforms
  const rawPlats = Array.isArray(input.platforms) && input.platforms.length > 0 ? input.platforms : defaultPlats
  const platSet = new Set(rawPlats.map(normalizePlatformKey).filter(p => allowedOrder.includes(p)))
  const platforms = allowedOrder.filter(p => platSet.has(p))
  if ((kind === 'weekly_hot' || kind === 'overseas_feed') && platforms.length === 0) {
    fail('请至少选择一个要执行的平台')
  }

  const hasDomesticPlat = platforms.some(p => !OVERSEAS_PLATFORMS.has(p))
  const keywords = input.keywords !== undefined && (Array.isArray(input.keywords) ? input.keywords.length > 0 : String(input.keywords).trim())
    ? parseKeywordsList(input.keywords)
    : config.keywords
  if (kind === 'weekly_hot' && hasDomesticPlat && keywords.length === 0) {
    fail('包含国内搜索平台时，请至少配置一个搜索关键词')
  }

  const allOverseasOnly = platforms.length > 0 && platforms.every(p => OVERSEAS_PLATFORMS.has(p))
  const platText = platforms.map(platformDisplayName).join(' / ')
  const defaultTitle = (kind === 'overseas_feed' || allOverseasOnly)
    ? `海外低频刷流与收藏（${platText}）`
    : kind === 'weekly_hot'
      ? `高赞抓取（${platText}${hasDomesticPlat ? ` · ${keywords.length} 个词` : ''}）`
      : 'Mac mini 调度任务'
  const title = sanitizeOpsText(input.title || '', 120) || defaultTitle

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    const queue = ensureQueueStruct(data)

    const maxPriority = queue.tasks
      .filter(t => t && t.status === 'queued')
      .reduce((max, t) => Math.max(max, Number(t.priority) || 0), 0)
    const priority = input.prioritize ? maxPriority + 1 : 0

    const task = {
      id: 'qtask-' + randomUUID().slice(0, 8),
      kind,
      title,
      triggerSource: input.triggerSource === 'schedule' ? 'schedule' : 'manual',
      platforms,
      keywords,
      thresholds: config.thresholds,
      overseas: {
        ...config.overseas,
        ...(input.overseas && typeof input.overseas === 'object' ? input.overseas : {}),
      },
      priority,
      status: 'queued',
      progress: queue.paused ? '已入队（当前队列已暂停接单）' : '排队等待 Mac mini 领单',
      progressPercent: 0,
      linkedRunId: '',
      resultSummary: '',
      error: '',
      createdAt: nowIso,
      startedAt: null,
      finishedAt: null,
      updatedAt: nowIso,
      createdBy: { id: actor.id, name: actor.name },
    }

    queue.tasks.push(task)
    trimQueueTasks(queue)
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)

    const monitor = formatMonitorView(data, { nowMs, config })
    const queuedView = monitor.queue.tasks.find(t => t.id === task.id) || task
    return {
      ok: true,
      task: queuedView,
      monitor,
    }
  })
}

export async function manageWorkerQueue(input = {}, actor, nowMs = Date.now()) {
  if (!actor?.id) fail('请先登录账号', 401)
  const op = typeof input.operation === 'string' ? input.operation.trim() : ''
  if (!['pause', 'resume', 'prioritize', 'cancel', 'retry', 'clearFinished', 'resetXhsSlot', 'resetDouyinAccount', 'resetPlatformAccount'].includes(op)) {
    fail('不支持的队列管理操作')
  }
  const taskId = cleanIdentifier(input.taskId || input.id, 80, '')
  const nowIso = new Date(nowMs).toISOString()
  const config = await readWeeklyHotConfig()

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    const queue = ensureQueueStruct(data)

    if (op === 'pause') {
      queue.paused = true
    } else if (op === 'resume') {
      queue.paused = false
    } else if (op === 'clearFinished') {
      queue.tasks = queue.tasks.filter(t => t && (t.status === 'running' || t.status === 'queued'))
    } else if (op === 'resetDouyinAccount' || op === 'resetPlatformAccount') {
      const targetPlat = op === 'resetDouyinAccount' ? 'douyin' : normalizePlatformKey(input.platform)
      const meta = SINGLE_ACCOUNT_META[targetPlat]
      if (!meta) fail('不支持重置该平台账号状态')
      if (data.worker) {
        data.worker[meta.workerField] = {
          ...(data.worker[meta.workerField] || { slot: 'default' }),
          status: 'ok',
          lastCheckedAt: nowIso,
        }
        delete data.worker[meta.workerField].blockedAt
        delete data.worker[meta.workerField].reason
        data[meta.ackField] = null
      }
    } else if (op === 'resetXhsSlot') {
      const targetSlot = cleanIdentifier(input.slot, 40, 'all')
      if (data.worker && data.worker.xhsAccounts && typeof data.worker.xhsAccounts === 'object') {
        for (const [slotKey, val] of Object.entries(data.worker.xhsAccounts)) {
          if (targetSlot === 'all' || slotKey === targetSlot) {
            data.worker.xhsAccounts[slotKey] = {
              ...(val && typeof val === 'object' ? val : {}),
              status: 'ok',
              lastSuccessAt: nowIso,
            }
            delete data.worker.xhsAccounts[slotKey].blockedAt
            delete data.worker.xhsAccounts[slotKey].keyword
          }
        }
        data.xhsDualBlockedAck = null
      }
    } else {
      if (!taskId) fail('请指定要操作的队列任务')
      const task = queue.tasks.find(t => t && t.id === taskId)
      if (!task) fail('找不到该队列任务', 404)

      if (op === 'prioritize') {
        if (task.status !== 'queued') fail('只能对排队等待中的任务执行插队')
        const maxPriority = queue.tasks
          .filter(t => t && t.status === 'queued')
          .reduce((max, t) => Math.max(max, Number(t.priority) || 0), 0)
        task.priority = maxPriority + 1
        task.updatedAt = nowIso
      } else if (op === 'cancel') {
        if (task.status !== 'queued' && task.status !== 'running') {
          fail('该任务已结束，无需取消')
        }
        task.status = 'canceled'
        task.finishedAt = nowIso
        task.updatedAt = nowIso
        task.progress = `已由 ${actor.name} 取消`
        if (data.worker && data.worker.currentTaskId === task.id) {
          data.worker.currentTaskId = null
          data.worker.state = 'idle'
          data.worker.currentStep = ''
        }
      } else if (op === 'retry') {
        if (!['failed', 'canceled'].includes(task.status)) {
          fail('只能重试失败或已取消的任务')
        }
        task.status = 'queued'
        task.startedAt = null
        task.finishedAt = null
        task.updatedAt = nowIso
        task.error = ''
        task.resultSummary = ''
        task.linkedRunId = ''
        task.progressPercent = 0
        task.progress = `已由 ${actor.name} 重新加入排队`
      }
    }

    trimQueueTasks(queue)
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)
    return formatMonitorView(data, { nowMs, config })
  })
}

function ensureControlCommands(data, nowMs = Date.now()) {
  if (!Array.isArray(data.controlCommands)) data.controlCommands = []
  let expiredChanged = false
  for (const cmd of data.controlCommands) {
    if (!cmd || (cmd.status !== 'pending' && cmd.status !== 'executing')) continue
    const refMs = Date.parse(cmd.claimedAt || cmd.createdAt || '')
    if (Number.isFinite(refMs) && nowMs - refMs > CONTROL_COMMAND_TTL_MS) {
      cmd.status = 'expired'
      cmd.finishedAt = new Date(nowMs).toISOString()
      cmd.error = 'Mac mini 超时未响应，请检查节点是否在线'
      expiredChanged = true
    }
  }
  return { list: data.controlCommands, expiredChanged }
}

export async function sendWorkerCommand(input = {}, actor, nowMs = Date.now()) {
  if (!actor?.id) fail('请先登录账号', 401)
  if (!input || typeof input !== 'object') fail('请提供有效的控制指令参数')
  const rawCmd = typeof input.command === 'string' ? input.command.trim() : ''
  if (!['open_platform', 'capture_login_qr', 'verify_login', 'recycle_browsers', 'refresh_metrics'].includes(rawCmd)) {
    fail('不支持的远程控制指令')
  }

  let platform = ''
  let slot = ''
  let targetUrl = ''
  let title = '立即刷新 Mac mini 负载与全平台登录态'
  let dedupWindowMs = 6_000

  if (rawCmd === 'open_platform' || rawCmd === 'capture_login_qr' || rawCmd === 'verify_login') {
    platform = normalizePlatformKey(input.platform)
    if (!ALL_ALLOWED_PLATFORMS.includes(platform)) {
      fail('请选择有效的目标平台')
    }
    slot = cleanIdentifier(input.slot, 40, 'default')
    if (!VALID_EGO_SLOTS.has(slot)) {
      fail('不支持的浏览器账号槽位')
    }
    const slotLabel = slot === 'xhs-backup'
      ? '小号2 · 备用槽'
      : (platform === 'xiaohongshu' ? '小号1 · 默认槽' : '默认槽')
    targetUrl = PLATFORM_LOGIN_URLS[platform]
    if (rawCmd === 'open_platform') {
      title = `在 Mac mini 打开${platformDisplayName(platform)}（${slotLabel}）`
      dedupWindowMs = 30_000
    } else if (rawCmd === 'capture_login_qr') {
      title = `获取${platformDisplayName(platform)}（${slotLabel}）远程扫码截图`
      dedupWindowMs = 4_000
    } else {
      title = `核验${platformDisplayName(platform)}（${slotLabel}）扫码登录状态`
      dedupWindowMs = 4_000
    }
  } else if (rawCmd === 'recycle_browsers') {
    title = '温和重启空闲 Ego Lite 浏览器释放内存'
    dedupWindowMs = 15_000
  }

  const nowIso = new Date(nowMs).toISOString()
  const config = await readWeeklyHotConfig()

  const result = await queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    const queue = ensureQueueStruct(data)
    if (rawCmd === 'recycle_browsers' && !input.force) {
      const hasRunningTask = queue.tasks.some(t => t && t.status === 'running') || data.worker?.state === 'busy'
      if (hasRunningTask) {
        fail('Mac mini 当前正在执行抓取任务，请等当前任务完成后再释放浏览器内存', 409)
      }
    }
    const { list, expiredChanged } = ensureControlCommands(data, nowMs)

    const duplicate = list.find(c =>
      c &&
      (c.status === 'pending' || c.status === 'executing') &&
      c.command === rawCmd &&
      (c.platform || '') === platform &&
      (c.slot || '') === slot &&
      Number.isFinite(Date.parse(c.createdAt)) &&
      (nowMs - Date.parse(c.createdAt)) < dedupWindowMs
    )

    if (duplicate) {
      if (expiredChanged) {
        data.revision = (data.revision || 0) + 1
        await writeJson(monitorPath, data, etag)
      }
      return {
        ok: true,
        deduplicated: true,
        command: duplicate,
        monitor: formatMonitorView(data, { nowMs, config }),
      }
    }

    const commandRecord = {
      id: 'cmd-' + randomUUID().slice(0, 8),
      command: rawCmd,
      platform,
      slot,
      targetUrl,
      title,
      status: 'pending',
      resultSummary: '',
      error: '',
      createdAt: nowIso,
      claimedAt: null,
      finishedAt: null,
      createdBy: { id: actor.id, name: actor.name },
    }
    list.unshift(commandRecord)
    if (list.length > MAX_STORED_CONTROL_COMMANDS) list.length = MAX_STORED_CONTROL_COMMANDS
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)

    return {
      ok: true,
      deduplicated: false,
      command: commandRecord,
      monitor: formatMonitorView(data, { nowMs, config }),
    }
  })

  wakeCommandWaiters()
  return result
}

async function claimPendingControlCommands(nowMs = Date.now()) {
  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    const { list, expiredChanged } = ensureControlCommands(data, nowMs)
    const pending = list.filter(c => c && c.status === 'pending').reverse()
    if (pending.length === 0) {
      if (expiredChanged) {
        data.revision = (data.revision || 0) + 1
        await writeJson(monitorPath, data, etag)
      }
      return []
    }
    const nowIso = new Date(nowMs).toISOString()
    for (const cmd of pending) {
      cmd.status = 'executing'
      cmd.claimedAt = nowIso
    }
    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)
    return pending.map(cmd => ({ ...cmd }))
  })
}

export async function pollWorkerCommands(input = {}, { signal = null, nowMs = Date.now() } = {}) {
  const firstClaim = await claimPendingControlCommands(nowMs)
  if (firstClaim.length > 0) {
    return { ok: true, commands: firstClaim }
  }
  const waitMs = Math.max(0, Math.min(25000, safeNonNegInt(input?.waitMs, 0)))
  if (waitMs <= 0 || signal?.aborted) {
    return { ok: true, commands: [] }
  }

  await new Promise(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      commandWaiters.delete(finish)
      signal?.removeEventListener?.('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, waitMs)
    commandWaiters.add(finish)
    signal?.addEventListener?.('abort', finish, { once: true })
  })

  if (signal?.aborted) {
    return { ok: true, commands: [] }
  }
  const secondClaim = await claimPendingControlCommands(Date.now())
  return { ok: true, commands: secondClaim }
}

export async function reportWorkerCommand(input = {}, nowMs = Date.now()) {
  if (!input || typeof input !== 'object') fail('请提供有效的控制指令回执')
  const commandId = cleanIdentifier(input.commandId || input.id, 80, '')
  if (!commandId) fail('缺少 commandId')
  const rawStatus = typeof input.status === 'string' ? input.status.trim().toLowerCase() : 'succeeded'
  if (!['succeeded', 'failed'].includes(rawStatus)) {
    fail('控制指令回执状态无效')
  }
  const nowIso = new Date(nowMs).toISOString()

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    const { list } = ensureControlCommands(data, nowMs)
    const cmd = list.find(c => c && c.id === commandId)
    if (!cmd) fail('找不到对应的远程控制指令', 404)

    cmd.status = rawStatus
    cmd.finishedAt = nowIso
    cmd.resultSummary = sanitizeOpsText(input.resultSummary || input.message || '', 240)
    cmd.error = rawStatus === 'failed'
      ? sanitizeOpsText(input.error || input.message || 'Mac mini 执行远程指令失败', 240)
      : ''

    // 若携带远程扫码截图：仅存入内存级「用完即焚」Map（3 分钟 TTL），绝不落盘写入 ops-monitor.json
    const rawQr = typeof input.qrImageDataUrl === 'string' ? input.qrImageDataUrl.trim() : ''
    const qrPlat = normalizePlatformKey(cmd.platform || input.platform)
    const qrSlot = cleanIdentifier(cmd.slot || input.slot, 40, 'default')
    pruneExpiredQrSnapshots(nowMs)
    if (rawQr && qrPlat && /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]{20,900000}$/.test(rawQr)) {
      const qrKey = `${qrPlat}:${qrSlot}`
      ephemeralQrSnapshots.set(qrKey, {
        key: qrKey,
        commandId: cmd.id,
        platform: qrPlat,
        slot: qrSlot,
        imageDataUrl: rawQr,
        capturedAt: nowIso,
        expiresAt: nowMs + QR_SNAPSHOT_TTL_MS,
      })
      cmd.hasQrSnapshot = true
    }

    if (!data.worker && (input.systemMetrics || input.xhsAccounts || input.host)) {
      data.worker = {
        workerId: cleanIdentifier(input.workerId, 60, 'macmini'),
        name: sanitizeOpsText(input.workerName || 'Mac mini 抓取节点', 60) || 'Mac mini 抓取节点',
        host: sanitizeOpsText(input.host || '', 80),
        state: 'idle',
        lastHeartbeatAt: nowIso,
        nextExpectedHeartbeatAt: null,
        nextScheduledRunAt: null,
        currentTaskId: null,
        currentStep: '',
        lastAlert: '',
        xhsAccounts: {},
      }
    }
    if (data.worker) {
      data.worker.lastHeartbeatAt = nowIso
      data.workerOfflineAck = null
      if (input.host) data.worker.host = sanitizeOpsText(input.host, 80)
      if (input.systemMetrics) {
        data.worker.systemMetrics = normalizeSystemMetrics(input.systemMetrics, data.worker.systemMetrics)
      }
      if (input.xhsAccounts) {
        data.worker.xhsAccounts = normalizeXhsAccountsMap(input.xhsAccounts, data.worker.xhsAccounts)
        if (evaluateXhsAccounts(data.worker.xhsAccounts, data).level !== 'error') {
          data.xhsDualBlockedAck = null
        }
      }
      if (input.douyinAccount) {
        data.worker.douyinAccount = normalizeSinglePlatformAccount(input.douyinAccount, data.worker.douyinAccount)
        if (evaluateDouyinAccount(data.worker.douyinAccount, data).level !== 'error') {
          data.douyinOfflineAck = null
        }
      }
      if (input.bilibiliAccount) {
        data.worker.bilibiliAccount = normalizeSinglePlatformAccount(input.bilibiliAccount, data.worker.bilibiliAccount)
      }
      for (const [pKey, meta] of Object.entries(SINGLE_ACCOUNT_META)) {
        if (pKey === 'douyin') continue
        if (input[meta.workerField]) {
          data.worker[meta.workerField] = normalizeSinglePlatformAccount(input[meta.workerField], data.worker[meta.workerField])
          if (evaluateSinglePlatformAccount(pKey, data.worker[meta.workerField], data).level !== 'error') {
            data[meta.ackField] = null
          }
        }
      }

      // 用完即焚：若核验后目标账号槽位已恢复在线（status === 'ok'），立即销毁内存中的扫码截图
      if (qrPlat) {
        const isNowOk = qrPlat === 'xiaohongshu'
          ? data.worker.xhsAccounts?.[qrSlot]?.status === 'ok'
          : qrPlat === 'bilibili'
            ? data.worker.bilibiliAccount?.status === 'ok'
            : data.worker[SINGLE_ACCOUNT_META[qrPlat]?.workerField]?.status === 'ok'
        if (cmd.command === 'verify_login' && isNowOk) {
          ephemeralQrSnapshots.delete(`${qrPlat}:${qrSlot}`)
        }
      }
    }

    data.revision = (data.revision || 0) + 1
    await writeJson(monitorPath, data, etag)
    return { ok: true, command: cmd }
  })
}

function formatMonitorView(data, { limit = DEFAULT_Returned_RUNS, nowMs = Date.now(), config = null } = {}) {
  const runs = Array.isArray(data?.runs) ? data.runs : []
  const overdueAlert = evaluateOverdueAlert(data, nowMs, config)
  const workerState = evaluateWorkerStatus(data, nowMs, config)
  const xhsHealth = workerState.xhsAccounts
  const douyinHealth = workerState.douyinAccount
  const bilibiliHealth = workerState.bilibiliAccount
  const xHealth = workerState.xAccount
  const tiktokHealth = workerState.tiktokAccount
  const instagramHealth = workerState.instagramAccount
  const unresolvedRunErrors = runs.filter(r => r.hasError && !r.acknowledgedAt).length
  const unresolvedErrorCount =
    unresolvedRunErrors +
    (overdueAlert.unresolved ? 1 : 0) +
    (workerState.offlineAlert.unresolved ? 1 : 0) +
    (xhsHealth.unresolved ? 1 : 0) +
    (douyinHealth.unresolved ? 1 : 0) +
    (xHealth.unresolved ? 1 : 0) +
    (tiktokHealth.unresolved ? 1 : 0) +
    (instagramHealth.unresolved ? 1 : 0)
  const warningCount = xhsHealth.warning ? 1 : 0
  const warningSummary = xhsHealth.warning ? `小红书双小号：${xhsHealth.summary}` : ''
  const latestRun = runs[0] || null
  const latestSuccess = runs.find(r => !r.hasError && r.status === 'ok') || null

  return {
    revision: data?.revision || 0,
    unresolvedErrorCount,
    hasUnresolvedError: unresolvedErrorCount > 0,
    warningCount,
    hasWarning: warningCount > 0,
    warningSummary,
    lastRunAt: latestRun ? (latestRun.finishedAt || latestRun.startedAt || null) : null,
    lastSuccessAt: latestSuccess ? (latestSuccess.finishedAt || latestSuccess.startedAt || null) : null,
    overdueAlert,
    workerOfflineAlert: workerState.offlineAlert,
    xhsAccountsAlert: xhsHealth,
    douyinAccountAlert: douyinHealth,
    xAccountAlert: xHealth,
    tiktokAccountAlert: tiktokHealth,
    instagramAccountAlert: instagramHealth,
    worker: workerState.worker,
    queue: workerState.queue,
    controlCommands: (Array.isArray(data?.controlCommands) ? data.controlCommands : []).slice(0, 12),
    activeQrSnapshots: listActiveQrSnapshotMeta(nowMs),
    ...(config ? { config } : {}),
    platforms: buildPlatformSummaries(runs, xhsHealth, douyinHealth, bilibiliHealth, workerState.overseasAccounts),
    jobs: buildJobsSummary(runs, overdueAlert),
    runs: runs.slice(0, Math.max(1, Math.min(200, limit))),
  }
}

export async function readOpsMonitor(options = {}) {
  const [{ data }, config] = await Promise.all([
    readJson(monitorPath, emptyMonitor),
    readWeeklyHotConfig(),
  ])
  return formatMonitorView(data, { ...options, config })
}

export async function readOpsAlertSummary(nowMs = Date.now()) {
  const [{ data }, config] = await Promise.all([
    readJson(monitorPath, emptyMonitor),
    readWeeklyHotConfig(),
  ])
  const runs = Array.isArray(data?.runs) ? data.runs : []
  const overdueAlert = evaluateOverdueAlert(data, nowMs, config)
  const workerState = evaluateWorkerStatus(data, nowMs, config)
  const xhsHealth = workerState.xhsAccounts
  const douyinHealth = workerState.douyinAccount
  const xHealth = workerState.xAccount
  const tiktokHealth = workerState.tiktokAccount
  const instagramHealth = workerState.instagramAccount
  const unresolvedRunErrors = runs.filter(r => r.hasError && !r.acknowledgedAt).length
  const unresolvedErrorCount =
    unresolvedRunErrors +
    (overdueAlert.unresolved ? 1 : 0) +
    (workerState.offlineAlert.unresolved ? 1 : 0) +
    (xhsHealth.unresolved ? 1 : 0) +
    (douyinHealth.unresolved ? 1 : 0) +
    (xHealth.unresolved ? 1 : 0) +
    (tiktokHealth.unresolved ? 1 : 0) +
    (instagramHealth.unresolved ? 1 : 0)
  const warningCount = xhsHealth.warning ? 1 : 0
  return {
    unresolvedErrorCount,
    hasUnresolvedError: unresolvedErrorCount > 0,
    warningCount,
    hasWarning: warningCount > 0,
    warningSummary: xhsHealth.warning ? `小红书双小号：${xhsHealth.summary}` : '',
  }
}

export async function acknowledgeOpsErrors(input = {}, actor, nowMs = Date.now()) {
  if (!actor?.id) fail('请先登录账号', 401)
  const ackAll = Boolean(input?.all)
  const targetIds = new Set([
    ...(typeof input?.runId === 'string' && input.runId.trim() ? [input.runId.trim()] : []),
    ...(Array.isArray(input?.runIds) ? input.runIds.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()) : []),
  ])
  if (!ackAll && targetIds.size === 0) {
    fail('请指定要处理的 runId 或选择全部标为已处理')
  }
  const nowIso = new Date(nowMs).toISOString()
  const operator = { id: actor.id, name: actor.name }
  const config = await readWeeklyHotConfig()

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    data.runs = Array.isArray(data.runs) ? data.runs : []
    const overdue = evaluateOverdueAlert(data, nowMs, config)
    const workerState = evaluateWorkerStatus(data, nowMs, config)
    const xhsHealth = workerState.xhsAccounts
    const douyinHealth = workerState.douyinAccount
    let changed = 0

    for (const run of data.runs) {
      if (!run.hasError || run.acknowledgedAt) continue
      if (ackAll || targetIds.has(run.runId)) {
        run.acknowledgedAt = nowIso
        run.acknowledgedBy = operator
        changed++
      }
    }

    if (overdue.active && (ackAll || targetIds.has(OVERDUE_RUN_ID))) {
      if (overdue.unresolved) changed++
      data.overdueAck = {
        referenceIso: overdue.lastReferenceAt,
        acknowledgedAt: nowIso,
        acknowledgedBy: operator,
      }
    }

    if (workerState.offlineAlert.active && (ackAll || targetIds.has(WORKER_OFFLINE_RUN_ID))) {
      if (workerState.offlineAlert.unresolved) changed++
      data.workerOfflineAck = {
        lastHeartbeatAt: workerState.offlineAlert.lastHeartbeatAt,
        acknowledgedAt: nowIso,
        acknowledgedBy: operator,
      }
    }

    if (xhsHealth.level === 'error' && (ackAll || targetIds.has(XHS_DUAL_BLOCKED_RUN_ID))) {
      if (xhsHealth.unresolved) changed++
      data.xhsDualBlockedAck = {
        fingerprint: xhsHealth.fingerprint,
        acknowledgedAt: nowIso,
        acknowledgedBy: operator,
      }
    }

    for (const [pKey, meta] of Object.entries(SINGLE_ACCOUNT_META)) {
      const pHealth = workerState[meta.workerField]
      if (pHealth?.level === 'error' && (ackAll || targetIds.has(meta.runId))) {
        if (pHealth.unresolved) changed++
        data[meta.ackField] = {
          fingerprint: pHealth.fingerprint,
          acknowledgedAt: nowIso,
          acknowledgedBy: operator,
        }
      }
    }

    if (changed > 0) {
      data.revision = (data.revision || 0) + 1
      await writeJson(monitorPath, data, etag)
    }
    return {
      ...formatMonitorView(data, { nowMs, config }),
      acknowledgedCount: changed,
    }
  })
}
