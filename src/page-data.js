import { emptySnapshot } from './analytics-data.js'

// One store per signed-in account. Expenses and attendance read the same snapshot.
export function createPageStore() {
  const entries = new Map()
  return function entry(key, initial = null) {
    if (!entries.has(key)) {
      const listeners = new Set()
      let value = initial
      let version = 0
      const record = {
        get version() {
          return version
        },
        read: () => value,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        write(update) {
          const next = typeof update === 'function' ? update(value) : update
          if (Object.is(value, next)) return
          value = next
          // 本机 IndexedDB 旧快照回填仅作首屏占位展示，不递增真实写版本号，避免误杀已在飞行中的最新网络请求
          if (!record.hydrating) version++
          for (const listener of listeners) listener()
        },
      }
      entries.set(key, record)
    }
    return entries.get(key)
  }
}

const resources = { deals: 'deals', topics: 'topics', skills: 'skills', analytics: 'analytics', expenses: 'ops', attendance: 'ops', monitor: 'opsMonitor' }
export const PRELOAD_ORDER = ['topics', 'deals', 'skills', 'ops', 'analytics', 'opsMonitor']

export function resourceKeyForPage(page) {
  return resources[page] || null
}

export function coldResource(store, page) {
  const key = resources[page]
  return key && store(key).read() === null ? key : null
}

export function pageResult(key, data) {
  if (key === 'skills') return Array.isArray(data.items) ? data.items : []
  if (key === 'ops') return { expenses: data.expenses || [], attendance: data.attendance || [] }
  if (key === 'opsMonitor') {
    return {
      revision: Number(data?.revision) || 0,
      unresolvedErrorCount: Number(data?.unresolvedErrorCount) || 0,
      hasUnresolvedError: Boolean(data?.unresolvedErrorCount > 0),
      warningCount: Number(data?.warningCount) || 0,
      hasWarning: Boolean(data?.warningCount > 0),
      warningSummary: data?.warningSummary || '',
      lastRunAt: data?.lastRunAt || null,
      lastSuccessAt: data?.lastSuccessAt || null,
      overdueAlert: data?.overdueAlert || null,
      workerOfflineAlert: data?.workerOfflineAlert || null,
      xhsAccountsAlert: data?.xhsAccountsAlert || null,
      douyinAccountAlert: data?.douyinAccountAlert || null,
      bilibiliAccountAlert: data?.bilibiliAccountAlert || null,
      xAccountAlert: data?.xAccountAlert || null,
      tiktokAccountAlert: data?.tiktokAccountAlert || null,
      instagramAccountAlert: data?.instagramAccountAlert || null,
      worker: data?.worker || null,
      serverStatus: data?.serverStatus || null,
      storageStatus: data?.storageStatus || null,
      queue: data?.queue || { paused: false, runningCount: 0, queuedCount: 0, finishedCount: 0, activeTask: null, tasks: [] },
      controlCommands: Array.isArray(data?.controlCommands) ? data.controlCommands : [],
      activeQrSnapshots: Array.isArray(data?.activeQrSnapshots) ? data.activeQrSnapshots : [],
      config: data?.config || null,
      platforms: Array.isArray(data?.platforms) ? data.platforms : [],
      jobs: Array.isArray(data?.jobs) ? data.jobs : [],
      runs: Array.isArray(data?.runs) ? data.runs : [],
    }
  }
  if (key === 'analytics') return data?.kind === 'backend' && Array.isArray(data.accounts) && data.end ? data : emptySnapshot
  return data
}

function buildResourceUrl(store, key, allowIncremental = false) {
  const base = '/api/workbench?' + key + '=1'
  if (!allowIncremental) return base
  const entry = store(key)
  if (entry.needsFullRefresh) return base
  const cur = entry.read()
  if (cur === null || cur === undefined) return base
  if (key === 'topics' && Array.isArray(cur?.items) && Number.isFinite(cur.revision)) {
    const cfgRev = Number(cur.weeklyHotConfig?.revision) || 0
    return `${base}&sinceRevision=${cur.revision}&sinceConfigRevision=${cfgRev}`
  }
  if (key === 'deals' && Array.isArray(cur?.items) && Number.isFinite(cur.revision)) {
    return `${base}&sinceRevision=${cur.revision}`
  }
  if (key === 'skills' && Array.isArray(cur)) {
    const metaRev = store('skills.meta').read()?.revision
    if (Number.isFinite(metaRev) && metaRev > 0) return `${base}&sinceRevision=${metaRev}`
  }
  return base
}

function snapshotReadVersions(store, key) {
  return {
    startVersion: store(key).version,
    startMetaVersion: key === 'skills' ? store('skills.meta').version : undefined,
    startModeVersion: key === 'analytics' ? store('analytics.mode').version : undefined,
  }
}

export function mergeMonotonicWeeklyConfig(currentConfig, incomingConfig) {
  if (!incomingConfig || typeof incomingConfig !== 'object') return currentConfig || null
  if (!currentConfig || typeof currentConfig !== 'object') return incomingConfig
  const curRev = Number(currentConfig.revision)
  const nextRev = Number(incomingConfig.revision)
  if (Number.isFinite(curRev) && Number.isFinite(nextRev) && curRev > nextRev) {
    return currentConfig
  }
  return incomingConfig
}

function isStaleAgainstCurrent(store, key, raw, versions) {
  const entry = store(key)
  if (versions?.startVersion !== undefined && entry.version !== versions.startVersion) {
    return true
  }
  const cur = entry.read()
  if (!raw?.unchanged && (key === 'topics' || key === 'deals' || key === 'opsMonitor') && Number.isFinite(cur?.revision) && Number.isFinite(raw?.revision)) {
    if (raw.revision < cur.revision) return true
    if (key === 'topics' && raw.revision === cur.revision) {
      const curCfgRev = Number(cur.weeklyHotConfig?.revision) || 0
      const nextCfgRev = Number(raw.weeklyHotConfig?.revision) || 0
      if (nextCfgRev < curCfgRev) return true
    }
    if (key === 'opsMonitor' && raw.revision === cur.revision) {
      const curCfgRev = Number(cur.config?.revision) || 0
      const nextCfgRev = Number(raw.config?.revision) || 0
      if (nextCfgRev < curCfgRev) return true
    }
  }
  if (key === 'skills') {
    const curMeta = store('skills.meta').read()
    if (Number.isFinite(curMeta?.revision) && Number.isFinite(raw?.revision) && raw.revision < curMeta.revision) {
      return true
    }
  }
  return false
}

function commitPagePayload(store, key, raw, { markPrepared = true, versions } = {}) {
  if (isStaleAgainstCurrent(store, key, raw, versions)) return false
  const entry = store(key)
  if (key === 'skills' && raw && typeof raw === 'object' && ('revision' in raw || 'canManage' in raw)) {
    const metaEntry = store('skills.meta')
    if (versions?.startMetaVersion === undefined || metaEntry.version === versions.startMetaVersion) {
      metaEntry.write({
        revision: raw.revision || 0,
        canManage: raw.canManage !== false,
        deletedBuiltinCount: raw.deletedBuiltinCount || 0,
      })
    }
  }
  entry.needsFullRefresh = false
  if (raw?.unchanged) {
    entry.fromCache = false
    entry.preloaded = true
    if (markPrepared) entry.prepared = true
    return true
  }
  let result = pageResult(key, raw)
  if (key === 'opsMonitor' && result && typeof result === 'object') {
    const curMonCfg = entry.read()?.config || null
    const curTopicsCfg = store('topics').read()?.weeklyHotConfig || null
    const bestCfg = mergeMonotonicWeeklyConfig(mergeMonotonicWeeklyConfig(curMonCfg, curTopicsCfg), result.config)
    if (bestCfg !== result.config) {
      result = { ...result, config: bestCfg }
    }
  } else if (key === 'topics' && result && typeof result === 'object') {
    const curTopicsCfg = entry.read()?.weeklyHotConfig || null
    const curMonCfg = store('opsMonitor').read()?.config || null
    const bestCfg = mergeMonotonicWeeklyConfig(mergeMonotonicWeeklyConfig(curTopicsCfg, curMonCfg), result.weeklyHotConfig)
    if (bestCfg && bestCfg !== result.weeklyHotConfig) {
      result = { ...result, weeklyHotConfig: bestCfg }
    }
  }
  entry.fromCache = false
  entry.preloaded = true
  entry.write(result)
  if (key === 'analytics') {
    const modeEntry = store('analytics.mode')
    if (modeEntry.read() === null || versions?.startModeVersion === undefined || modeEntry.version === versions.startModeVersion) {
      modeEntry.write(result.kind === 'backend' ? 'backend' : 'sample')
    }
  }
  if (markPrepared) entry.prepared = true
  return true
}

export async function preparePage(store, key, signal) {
  const entry = store(key)
  if (entry.inflight) {
    let abortWait
    const abortPromise = new Promise(resolve => {
      abortWait = () => resolve('caller-aborted')
      if (signal?.aborted) abortWait()
      else signal?.addEventListener('abort', abortWait, { once: true })
    })
    const status = await Promise.race([entry.inflight, abortPromise])
    signal?.removeEventListener?.('abort', abortWait)
    if (signal?.aborted || status === 'caller-aborted') return
    if (status === 0) {
      if (entry.read() !== null) entry.prepared = true
      return
    }
    if (status !== 'aborted') return status
  }
  const versions = snapshotReadVersions(store, key)
  const response = await fetch(buildResourceUrl(store, key, false), { signal })
  if (signal?.aborted || !response.ok) return response.status
  const raw = await response.json()
  if (signal?.aborted) return
  commitPagePayload(store, key, raw, { markPrepared: true, versions })
}

// 后台空闲预加载预先填好 store 实现点击 0ms 秒切；成功返回 0，中止返回 'aborted'，失败返回 HTTP 状态码或 -1。
export function preloadPage(store, key, sessionSignal) {
  if (!key || typeof store !== 'function') return Promise.resolve(0)
  if (sessionSignal?.aborted) return Promise.resolve('aborted')
  const entry = store(key)
  if (entry.inflight) return entry.inflight

  const task = (async () => {
    try {
      const versions = snapshotReadVersions(store, key)
      const response = await fetch(buildResourceUrl(store, key, true), sessionSignal ? { signal: sessionSignal } : undefined)
      if (sessionSignal?.aborted) return 'aborted'
      if (!response.ok) return response.status
      const raw = await response.json()
      if (sessionSignal?.aborted) return 'aborted'
      commitPagePayload(store, key, raw, { markPrepared: false, versions })
      return 0
    } catch (err) {
      if (err?.name === 'AbortError' || sessionSignal?.aborted) return 'aborted'
      return -1
    } finally {
      if (entry.inflight === task) entry.inflight = null
    }
  })()

  entry.inflight = task
  return task
}

function waitIdle(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return }
    let settled = false
    let idleId = null
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      if (idleId !== null && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId)
      resolve()
    }, ms)
    if (typeof requestIdleCallback === 'function') {
      idleId = requestIdleCallback(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }, { timeout: Math.max(ms, 180) })
    }
    signal?.addEventListener('abort', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (idleId !== null && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId)
      resolve()
    }, { once: true })
  })
}

export function scheduleIdlePreload(store, { activePage = '', signal } = {}) {
  const activeKey = resourceKeyForPage(activePage)
  ;(async () => {
    if (store?._hydratedPromise) {
      await store._hydratedPromise.catch(() => {})
    }
    if (signal?.aborted) return
    let first = true
    for (const key of PRELOAD_ORDER) {
      if (signal?.aborted) return
      const entry = store(key)
      if (entry.prepared || entry.preloaded || entry.inflight) continue
      if (key === activeKey && entry.read() !== null && !entry.needsFullRefresh) continue
      await waitIdle(first ? 60 : 140, signal)
      first = false
      if (signal?.aborted || entry.prepared || entry.preloaded || entry.inflight) continue
      const status = await preloadPage(store, key, signal)
      if (status === 'aborted' || status === 401 || status === 403) return
    }
  })()
}
