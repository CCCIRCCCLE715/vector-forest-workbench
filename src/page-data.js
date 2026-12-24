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

export async function preparePage(store, key, signal) {
  const response = await fetch('/api/workbench?' + key + '=1', { signal })
  if (signal.aborted || !response.ok) return response.status
  const result = pageResult(key, await response.json())
  if (signal.aborted) return
  const entry = store(key)
  entry.write(result)
  if (key === 'analytics') store('analytics.mode').write(result.kind === 'backend' ? 'backend' : 'sample')
  entry.prepared = true
}
