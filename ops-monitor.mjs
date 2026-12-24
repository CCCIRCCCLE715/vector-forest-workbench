import { randomUUID, timingSafeEqual } from 'node:crypto'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'

const monitorPath = storagePrefix + 'ops-monitor.json'
const configPath = storagePrefix + 'weekly-hot-config.json'
const emptyMonitor = () => ({ revision: 0, runs: [], overdueAck: null, worker: null, workerOfflineAck: null, queue: { paused: false, tasks: [] } })
const MAX_STORED_RUNS = 200
const MAX_STORED_QUEUE_TASKS = 80
const DEFAULT_Returned_RUNS = 60
const DEFAULT_OVERDUE_DAYS = 8
const OVERDUE_RUN_ID = 'overdue:weekly_hot_topics'
export const WORKER_OFFLINE_RUN_ID = 'worker_offline:macmini'

export const VALID_FREQUENCIES = new Set(['weekly', 'twice_weekly', 'every_3_days', 'daily'])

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
    keywords: ['AI短片', 'Seedance', 'ComfyUI工作流', 'AIGC教程', 'Vibe Coding', 'AI分镜'],
    thresholds: {
      minLikes: {
        xiaohongshu: 1000,
        douyin: 5000,
        bilibili: 2000,
      },
      publishWindowDays: 7,
      maxItemsPerKeyword: 10,
      maxItemsPerRun: 50,
      enforceMinLikes: true,
    },
    updatedAt: null,
    updatedBy: null,
  }
}

export const MONITORED_PLATFORMS = [
  { key: 'xiaohongshu', label: '小红书' },
  { key: 'douyin', label: '抖音' },
  { key: 'bilibili', label: 'B站' },
]

const PLATFORM_LABELS = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  bilibili: 'B站',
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
  const allowedOrder = ['xiaohongshu', 'douyin', 'bilibili']
  const platSet = new Set((Array.isArray(rawPlats) ? rawPlats : []).map(normalizePlatformKey).filter(p => allowedOrder.includes(p)))
  const platforms = allowedOrder.filter(p => platSet.has(p))
  if (strict && enabled && platforms.length === 0) {
    fail('启用自动抓取时，请至少勾选一个抓取平台')
  }

  const keywords = input.keywords !== undefined
    ? parseKeywordsList(input.keywords)
    : parseKeywordsList(merged.keywords)
  if (strict && enabled && keywords.length === 0) {
    fail('启用自动抓取时，请至少配置一个搜索关键词')
  }

  const inThresh = (input.thresholds && typeof input.thresholds === 'object') ? input.thresholds : {}
  const baseThresh = merged.thresholds || defaultWeeklyHotConfig().thresholds
  const inMinLikes = (inThresh.minLikes && typeof inThresh.minLikes === 'object') ? inThresh.minLikes : {}
  const baseMinLikes = baseThresh.minLikes || { xiaohongshu: 1000, douyin: 5000, bilibili: 2000 }

  const resolveLike = (plat, label) => {
    const rawVal = inMinLikes[plat] !== undefined ? inMinLikes[plat] : baseMinLikes[plat]
    if (strict) return parseBoundedInt(rawVal, 0, 10000000, `${label}最低点赞门槛`)
    const n = Number(rawVal)
    return Number.isFinite(n) && n >= 0 && n <= 10000000 ? Math.floor(n) : baseMinLikes[plat]
  }

  const minLikes = {
    xiaohongshu: resolveLike('xiaohongshu', '小红书'),
    douyin: resolveLike('douyin', '抖音'),
    bilibili: resolveLike('bilibili', 'B站'),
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

const SENSITIVE_KV_PATTERN = /(?:^|[\s,;?&"'({\[])((?:set-cookie|cookie|authorization|x-vf-automation-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|csrf[-_]?token|passport[-_]?csrf[-_]?token|xsec[-_]?token|web[-_]?session|a1|websectiga|sec[-_]?poison[-_]?id|sessionid(?:_ss)?|sid_tt|uid_tt|odin_tt|sessdata|bili_jct|dedeuserid|buvid[34]|mstoken|ttwid|s_v_web_id|workbench_account|password|passwd|secret|token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"')}\]]+)/gi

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
  if (runId === OVERDUE_RUN_ID || runId === WORKER_OFFLINE_RUN_ID) fail('该 runId 为系统保留标识')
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

function buildPlatformSummaries(runs = []) {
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

    if (!latestEntry) {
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

function evaluateWorkerStatus(data, nowMs = Date.now(), config = null) {
  const thresholdMinutes = computeWorkerOfflineThresholdMinutes(config)
  const intervalMinutes = Number(config?.heartbeatIntervalMinutes) || 60
  const jitterMinutes = Number.isFinite(Number(config?.heartbeatJitterMinutes)) ? Number(config.heartbeatJitterMinutes) : 10
  const rawWorker = data?.worker
  const queueView = formatQueueView(data?.queue)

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
      },
      offlineAlert: {
        runId: WORKER_OFFLINE_RUN_ID,
        active: false,
        unresolved: false,
        thresholdMinutes,
      },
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

  const activeTask = queueView.activeTask
  const isBusy = !isOffline && (Boolean(activeTask) || rawWorker.state === 'busy')
  const status = isOffline ? 'offline' : (isBusy ? 'online_busy' : 'online_idle')
  const lamp = isOffline ? 'red' : (isBusy ? 'blue' : 'green')

  return {
    worker: {
      workerId: rawWorker.workerId || 'macmini',
      name: rawWorker.name || 'Mac mini 抓取节点',
      host: rawWorker.host || '',
      status,
      lamp,
      healthy: !isOffline,
      lastHeartbeatAt: rawWorker.lastHeartbeatAt,
      nextExpectedHeartbeatAt: rawWorker.nextExpectedHeartbeatAt || null,
      nextScheduledRunAt: rawWorker.nextScheduledRunAt || null,
      minutesSinceHeartbeat: minutesSince,
      heartbeatIntervalMinutes: intervalMinutes,
      heartbeatJitterMinutes: jitterMinutes,
      offlineThresholdMinutes: thresholdMinutes,
      currentTaskId: activeTask?.id || rawWorker.currentTaskId || null,
      currentStep: activeTask?.progress || rawWorker.currentStep || '',
    },
    offlineAlert,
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
    const rawState = input.state === 'busy' ? 'busy' : 'idle'
    const reportedTaskId = cleanIdentifier(input.currentTaskId, 80, '')
    const reportedStep = sanitizeOpsText(input.progress || input.currentStep || '', 200)

    const defaultNextSec = (config.heartbeatIntervalMinutes || 60) * 60
    const nextSecRaw = Number(input.nextHeartbeatInSeconds)
    const nextSec = Number.isFinite(nextSecRaw) && nextSecRaw >= 30 && nextSecRaw <= 86400 ? Math.floor(nextSecRaw) : defaultNextSec
    const nextExpectedHeartbeatAt = new Date(nowMs + nextSec * 1000).toISOString()
    const nextScheduledRunAt = input.nextScheduledRunAt ? safeIsoTime(input.nextScheduledRunAt, '') || null : (data.worker?.nextScheduledRunAt || null)

    data.worker = {
      workerId,
      name,
      host,
      state: rawState,
      lastHeartbeatAt: nowIso,
      nextExpectedHeartbeatAt,
      nextScheduledRunAt,
      currentTaskId: reportedTaskId || null,
      currentStep: reportedStep,
    }
    // 收到新心跳后自动清除旧的掉线确认状态
    data.workerOfflineAck = null

    // 检查是否有遗留 running 任务与 Mac mini 实际空闲状态不一致（例如进程重启）
    const runningTask = queue.tasks.find(t => t && t.status === 'running')
    if (runningTask) {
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
    if (input.claimNext !== false && rawState === 'idle') {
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

    // 任何任务进度上报同时刷新节点活跃心跳时间
    if (data.worker) {
      data.worker.lastHeartbeatAt = nowIso
      data.workerOfflineAck = null
    }

    const rawStatus = typeof input.status === 'string' ? input.status.trim().toLowerCase() : task.status
    if (!['running', 'succeeded', 'failed'].includes(rawStatus)) {
      fail('任务状态无效')
    }

    const progress = sanitizeOpsText(input.progress || '', 220)
    const resultSummary = sanitizeOpsText(input.resultSummary || '', 260)
    const errorText = sanitizeOpsText(input.error || '', 300)
    const linkedRunId = cleanIdentifier(input.linkedRunId || input.runId, 120, '')

    task.status = rawStatus
    task.updatedAt = nowIso
    if (!task.startedAt) task.startedAt = nowIso
    if (progress) task.progress = progress
    if (Number.isFinite(Number(input.progressPercent))) {
      task.progressPercent = Math.max(0, Math.min(100, Math.floor(Number(input.progressPercent))))
    }
    if (linkedRunId) task.linkedRunId = linkedRunId
    if (resultSummary) task.resultSummary = resultSummary

    let nextTask = null
    if (rawStatus === 'running') {
      if (data.worker) {
        data.worker.state = 'busy'
        data.worker.currentTaskId = task.id
        data.worker.currentStep = task.progress || '正在执行任务…'
      }
    } else {
      task.finishedAt = nowIso
      if (rawStatus === 'succeeded') {
        task.progressPercent = 100
        task.error = ''
        if (!progress && resultSummary) task.progress = resultSummary
        else if (!progress) task.progress = '执行完成'
      } else if (rawStatus === 'failed') {
        task.error = errorText || '任务执行失败'
        if (!progress) task.progress = task.error
        if (!linkedRunId && input.reportRunError !== false) {
          const errRun = buildRunRecord({
            runId: `qfail-${task.id}-${Date.now()}`,
            triggerSource: task.triggerSource || 'manual',
            startedAt: task.startedAt,
            finishedAt: nowIso,
            platforms: task.platforms || [],
            status: input.errorKind === 'blocked' ? 'blocked' : 'failed',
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
  const allowedOrder = ['xiaohongshu', 'douyin', 'bilibili']
  const rawPlats = Array.isArray(input.platforms) && input.platforms.length > 0 ? input.platforms : config.platforms
  const platSet = new Set(rawPlats.map(normalizePlatformKey).filter(p => allowedOrder.includes(p)))
  const platforms = allowedOrder.filter(p => platSet.has(p))
  if (kind === 'weekly_hot' && platforms.length === 0) {
    fail('请至少选择一个要抓取的平台')
  }

  const keywords = input.keywords !== undefined && (Array.isArray(input.keywords) ? input.keywords.length > 0 : String(input.keywords).trim())
    ? parseKeywordsList(input.keywords)
    : config.keywords
  if (kind === 'weekly_hot' && keywords.length === 0) {
    fail('请至少配置一个搜索关键词')
  }

  const platText = platforms.map(platformDisplayName).join(' / ')
  const defaultTitle = kind === 'weekly_hot'
    ? `高赞抓取（${platText} · ${keywords.length} 个词）`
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
  if (!['pause', 'resume', 'prioritize', 'cancel', 'retry', 'clearFinished'].includes(op)) {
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

function formatMonitorView(data, { limit = DEFAULT_Returned_RUNS, nowMs = Date.now(), config = null } = {}) {
  const runs = Array.isArray(data?.runs) ? data.runs : []
  const overdueAlert = evaluateOverdueAlert(data, nowMs, config)
  const workerState = evaluateWorkerStatus(data, nowMs, config)
  const unresolvedRunErrors = runs.filter(r => r.hasError && !r.acknowledgedAt).length
  const unresolvedErrorCount =
    unresolvedRunErrors +
    (overdueAlert.unresolved ? 1 : 0) +
    (workerState.offlineAlert.unresolved ? 1 : 0)
  const latestRun = runs[0] || null
  const latestSuccess = runs.find(r => !r.hasError && r.status === 'ok') || null

  return {
    revision: data?.revision || 0,
    unresolvedErrorCount,
    hasUnresolvedError: unresolvedErrorCount > 0,
    lastRunAt: latestRun ? (latestRun.finishedAt || latestRun.startedAt || null) : null,
    lastSuccessAt: latestSuccess ? (latestSuccess.finishedAt || latestSuccess.startedAt || null) : null,
    overdueAlert,
    workerOfflineAlert: workerState.offlineAlert,
    worker: workerState.worker,
    queue: workerState.queue,
    ...(config ? { config } : {}),
    platforms: buildPlatformSummaries(runs),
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
  const unresolvedRunErrors = runs.filter(r => r.hasError && !r.acknowledgedAt).length
  const unresolvedErrorCount =
    unresolvedRunErrors +
    (overdueAlert.unresolved ? 1 : 0) +
    (workerState.offlineAlert.unresolved ? 1 : 0)
  return {
    unresolvedErrorCount,
    hasUnresolvedError: unresolvedErrorCount > 0,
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
