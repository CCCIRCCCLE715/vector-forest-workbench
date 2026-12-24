import { emptySnapshot } from './analytics-data.js'

// One store per signed-in account. Expenses and attendance read the same snapshot.
export function createPageStore() {
  const entries = new Map()
  return function entry(key, initial = null) {
    if (!entries.has(key)) {
      const listeners = new Set()
      let value = initial
      entries.set(key, {
        read: () => value,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        write(update) {
          const next = typeof update === 'function' ? update(value) : update
          if (Object.is(value, next)) return
          value = next
          for (const listener of listeners) listener()
        },
      })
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
      xAccountAlert: data?.xAccountAlert || null,
      tiktokAccountAlert: data?.tiktokAccountAlert || null,
      instagramAccountAlert: data?.instagramAccountAlert || null,
      worker: data?.worker || null,
      queue: data?.queue || { paused: false, runningCount: 0, queuedCount: 0, finishedCount: 0, activeTask: null, tasks: [] },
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
  const cur = store(key).read()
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

function commitPagePayload(store, key, raw, { markPrepared = true } = {}) {
  const entry = store(key)
  if (key === 'skills' && raw && typeof raw === 'object' && ('revision' in raw || 'canManage' in raw)) {
    store('skills.meta').write({
      revision: raw.revision || 0,
      canManage: raw.canManage !== false,
      deletedBuiltinCount: raw.deletedBuiltinCount || 0,
    })
  }
  if (raw?.unchanged) {
    entry.fromCache = false
    entry.preloaded = true
    if (markPrepared) entry.prepared = true
    return
  }
  const result = pageResult(key, raw)
  entry.fromCache = false
  entry.preloaded = true
  entry.write(result)
  if (key === 'analytics') store('analytics.mode').write(result.kind === 'backend' ? 'backend' : 'sample')
  if (markPrepared) entry.prepared = true
}

export async function preparePage(store, key, signal) {
  const entry = store(key)
  if (entry.inflight) {
    let abortWait
    const abortPromise = new Promise(resolve => {
      abortWait = () => resolve('aborted')
      if (signal?.aborted) abortWait()
      else signal?.addEventListener('abort', abortWait, { once: true })
    })
    const status = await Promise.race([entry.inflight, abortPromise])
    signal?.removeEventListener?.('abort', abortWait)
    if (signal?.aborted || status === 'aborted') return
    if (!status && entry.read() !== null) entry.prepared = true
    return status
  }
  const response = await fetch(buildResourceUrl(store, key, false), { signal })
  if (signal?.aborted || !response.ok) return response.status
  const raw = await response.json()
  if (signal?.aborted) return
  commitPagePayload(store, key, raw, { markPrepared: true })
}

// 后台空闲预加载预先填好 store 实现点击 0ms 秒切，保留进入栏目时的轻量后台静默对账确保状态实时最新
export function preloadPage(store, key, sessionSignal) {
  if (!key || typeof store !== 'function') return Promise.resolve(0)
  const entry = store(key)
  if (entry.inflight) return entry.inflight

  const task = (async () => {
    try {
      const response = await fetch(buildResourceUrl(store, key, true), sessionSignal ? { signal: sessionSignal } : undefined)
      if (sessionSignal?.aborted) return 0
      if (!response.ok) return response.status
      const raw = await response.json()
      if (sessionSignal?.aborted) return 0
      commitPagePayload(store, key, raw, { markPrepared: false })
      return 0
    } catch (err) {
      if (err?.name === 'AbortError' || sessionSignal?.aborted) return 0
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
      if (key === activeKey && entry.read() !== null) continue
      await waitIdle(first ? 60 : 140, signal)
      first = false
      if (signal?.aborted || entry.prepared || entry.preloaded || entry.inflight) continue
      const status = await preloadPage(store, key, signal)
      if (status === 401 || status === 403) return
    }
  })()
}
