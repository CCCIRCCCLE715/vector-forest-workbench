// 按登录账号隔离的本机 IndexedDB 栏目快照暂存：重启应用后点选题中台等栏目 0ms 秒出旧快照，后台再用 sinceRevision 极速对账增量。
const DB_NAME = 'vf-workbench-page-cache-v1'
const STORE_NAME = 'snapshots'
export const PERSISTED_PAGE_KEYS = ['topics', 'deals', 'skills', 'ops', 'analytics', 'opsMonitor']

let dbPromise = null

function hasIndexedDB() {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function'
  } catch {
    return false
  }
}

function openCacheDb() {
  if (!hasIndexedDB()) return Promise.resolve(null)
  if (dbPromise) return dbPromise
  dbPromise = new Promise(resolve => {
    try {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'cacheKey' })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

function readCachedRecord(db, cacheKey) {
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const req = tx.objectStore(STORE_NAME).get(cacheKey)
      req.onsuccess = () => resolve(req.result || null)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

function writeCachedRecord(db, record) {
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).put(record)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
      tx.onabort = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

export async function hydratePageStore(userId, store) {
  if (!userId || typeof store !== 'function' || !hasIndexedDB()) return false
  const timeout = new Promise(resolve => setTimeout(() => resolve(null), 150))
  const db = await Promise.race([openCacheDb(), timeout])
  if (!db) return false

  await Promise.all(PERSISTED_PAGE_KEYS.map(async key => {
    const rec = await readCachedRecord(db, `${userId}:${key}`)
    if (!rec || rec.userId !== userId || rec.value == null) return
    const entry = store(key)
    // 仅在网络尚未返回新数据时回填本机缓存，绝不覆盖刚拉到的最新数据
    if (entry.read() !== null) return
    entry.hydrating = true
    try {
      entry.fromCache = true
      entry.write(rec.value)
      if (key === 'skills' && rec.meta) {
        const metaEntry = store('skills.meta')
        if (metaEntry.read() === null) metaEntry.write(rec.meta)
      }
      if (key === 'analytics') {
        const modeEntry = store('analytics.mode')
        if (modeEntry.read() === null) {
          modeEntry.write(rec.value?.kind === 'backend' ? 'backend' : 'sample')
        }
      }
    } finally {
      entry.hydrating = false
    }
  }))
  return true
}

export function bindPageStorePersistence(userId, store) {
  if (!userId || typeof store !== 'function' || !hasIndexedDB()) return () => {}
  let disposed = false
  const timers = new Map()

  const scheduleWrite = key => {
    clearTimeout(timers.get(key))
    timers.set(key, setTimeout(async () => {
      timers.delete(key)
      if (disposed) return
      const value = store(key).read()
      if (value === null || value === undefined) return
      const db = await openCacheDb()
      if (!db || disposed) return
      const record = {
        cacheKey: `${userId}:${key}`,
        userId,
        key,
        updatedAt: Date.now(),
        value,
        ...(key === 'skills' ? { meta: store('skills.meta').read() || null } : {}),
      }
      await writeCachedRecord(db, record)
    }, 350))
  }

  const unsubs = PERSISTED_PAGE_KEYS.map(key => {
    const entry = store(key)
    return entry.subscribe(() => {
      if (disposed || entry.hydrating) return
      entry.fromCache = false
      scheduleWrite(key)
    })
  })

  return () => {
    disposed = true
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    for (const unsub of unsubs) unsub()
  }
}

export async function clearUserPageCache(userId) {
  if (!userId || !hasIndexedDB()) return
  const db = await openCacheDb()
  if (!db) return
  await Promise.all(PERSISTED_PAGE_KEYS.map(key => new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).delete(`${userId}:${key}`)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
    } catch {
      resolve(false)
    }
  })))
}
