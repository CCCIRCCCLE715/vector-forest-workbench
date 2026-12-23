import { randomUUID, timingSafeEqual } from 'node:crypto'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'

const monitorPath = storagePrefix + 'ops-monitor.json'
const emptyMonitor = () => ({ revision: 0, runs: [], overdueAck: null })
const MAX_STORED_RUNS = 200
const DEFAULT_Returned_RUNS = 60
const DEFAULT_OVERDUE_DAYS = 8
const OVERDUE_RUN_ID = 'overdue:weekly_hot_topics'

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
  if (runId === OVERDUE_RUN_ID) fail('该 runId 为系统保留标识')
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

function evaluateOverdueAlert(data, nowMs = Date.now()) {
  const envEnabled = process.env.VF_WEEKLY_MONITOR_ENABLED?.trim().toLowerCase()
  if (envEnabled === '0' || envEnabled === 'false') {
    return { active: false, unresolved: false, thresholdDays: DEFAULT_OVERDUE_DAYS }
  }
  const rawDays = Number(process.env.VF_WEEKLY_MONITOR_MAX_DAYS)
  const thresholdDays = Number.isFinite(rawDays) && rawDays > 0 ? rawDays : DEFAULT_OVERDUE_DAYS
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

function formatMonitorView(data, { limit = DEFAULT_Returned_RUNS, nowMs = Date.now() } = {}) {
  const runs = Array.isArray(data?.runs) ? data.runs : []
  const overdueAlert = evaluateOverdueAlert(data, nowMs)
  const unresolvedRunErrors = runs.filter(r => r.hasError && !r.acknowledgedAt).length
  const unresolvedErrorCount = unresolvedRunErrors + (overdueAlert.unresolved ? 1 : 0)
  const latestRun = runs[0] || null
  const latestSuccess = runs.find(r => !r.hasError && r.status === 'ok') || null

  return {
    revision: data?.revision || 0,
    unresolvedErrorCount,
    hasUnresolvedError: unresolvedErrorCount > 0,
    lastRunAt: latestRun ? (latestRun.finishedAt || latestRun.startedAt || null) : null,
    lastSuccessAt: latestSuccess ? (latestSuccess.finishedAt || latestSuccess.startedAt || null) : null,
    overdueAlert,
    platforms: buildPlatformSummaries(runs),
    jobs: buildJobsSummary(runs, overdueAlert),
    runs: runs.slice(0, Math.max(1, Math.min(200, limit))),
  }
}

export async function readOpsMonitor(options = {}) {
  const { data } = await readJson(monitorPath, emptyMonitor)
  return formatMonitorView(data, options)
}

export async function readOpsAlertSummary(nowMs = Date.now()) {
  const { data } = await readJson(monitorPath, emptyMonitor)
  const runs = Array.isArray(data?.runs) ? data.runs : []
  const overdueAlert = evaluateOverdueAlert(data, nowMs)
  const unresolvedRunErrors = runs.filter(r => r.hasError && !r.acknowledgedAt).length
  const unresolvedErrorCount = unresolvedRunErrors + (overdueAlert.unresolved ? 1 : 0)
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

  return queueMonitorWrite(async () => {
    const { data, etag } = await readJson(monitorPath, emptyMonitor, true)
    data.runs = Array.isArray(data.runs) ? data.runs : []
    const overdue = evaluateOverdueAlert(data, nowMs)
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

    if (changed > 0) {
      data.revision = (data.revision || 0) + 1
      await writeJson(monitorPath, data, etag)
    }
    return {
      ...formatMonitorView(data, { nowMs }),
      acknowledgedCount: changed,
    }
  })
}
