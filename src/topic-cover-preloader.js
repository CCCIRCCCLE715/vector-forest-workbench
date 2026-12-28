export const DEFAULT_COVER_PRELOAD_COUNT = 100
export const COVER_RETRY_DELAYS_MS = [450, 1100, 2400]

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:jpeg|jpg|png|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i
const MAX_LQIP_PREVIEW_CHARS = 32768
const MAX_INLINE_COVER_CHARS = 600000

export function isSafeInlinePreviewDataUrl(value) {
  return typeof value === 'string' && value.length <= MAX_LQIP_PREVIEW_CHARS && SAFE_DATA_IMAGE_RE.test(value)
}

export function isSafeInlineCoverDataUrl(value) {
  return typeof value === 'string' && value.length <= MAX_INLINE_COVER_CHARS && SAFE_DATA_IMAGE_RE.test(value)
}

export function resolveTopicCoverSources(item) {
  if (!item || typeof item !== 'object') {
    return {
      directSrc: '',
      fallbackSrc: '',
      primarySrc: '',
      previewSrc: '',
      hasHighResCandidate: false,
      hasCover: false,
    }
  }
  const previewSrc = isSafeInlinePreviewDataUrl(item.thumbPreview) ? item.thumbPreview : ''
  const inlineDataCover = isSafeInlineCoverDataUrl(item.thumbnail) ? item.thumbnail : ''
  // 当服务端已确认落盘（hasThumb / thumbKey）但未下发对象存储直链（如本地存储模式）时，绝不优先直连防盗链平台外链，直接走工作台本机缓存接口
  const hasPersistedServerThumb = Boolean(item.hasThumb || item.thumbKey)
  const externalHttpCover = (!hasPersistedServerThumb && typeof item.thumbnail === 'string' && /^https?:\/\//i.test(item.thumbnail))
    ? item.thumbnail
    : ''
  const fallbackSrc = item.id
    ? '/api/workbench?topicThumb=1&id=' + encodeURIComponent(String(item.id)) + (item.thumbUpdatedAt ? '&t=' + encodeURIComponent(String(item.thumbUpdatedAt)) : '')
    : ''
  const directSrc = (typeof item.thumbUrl === 'string' && item.thumbUrl)
    ? item.thumbUrl
    : (inlineDataCover || externalHttpCover)
  const primarySrc = directSrc || fallbackSrc
  const hasHighResCandidate = Boolean(hasPersistedServerThumb || directSrc)
  const hasCover = Boolean(hasHighResCandidate || previewSrc)
  return {
    directSrc,
    fallbackSrc,
    primarySrc,
    previewSrc,
    hasHighResCandidate,
    hasCover,
  }
}

function appendFallbackRetryParam(url, attempt) {
  if (!url || attempt <= 0) return url
  // 绝不篡改带签名的对象存储直链查询串（避免破坏 X-Amz-Signature），仅对工作台回退接口追加重试参数绕过瞬态失败缓存
  if (/X-Amz-Signature=/i.test(url) || url.startsWith('data:')) return url
  return url + (url.includes('?') ? '&' : '?') + 'retry=' + attempt
}

export function resolveCoverAttemptUrl(sources, attempt = 0) {
  if (!sources || typeof sources !== 'object') return ''
  const directSrc = sources.directSrc || ''
  const fallbackSrc = sources.fallbackSrc || ''
  const step = Math.max(0, Math.trunc(Number(attempt) || 0))
  if (step === 0) {
    return directSrc || fallbackSrc
  }
  if (step === 1) {
    if (directSrc && !directSrc.startsWith('data:')) return directSrc
    return fallbackSrc ? appendFallbackRetryParam(fallbackSrc, 1) : ''
  }
  if (fallbackSrc) {
    return appendFallbackRetryParam(fallbackSrc, step)
  }
  return directSrc && !directSrc.startsWith('data:') ? directSrc : ''
}

function itemRecencySortKey(item) {
  return String(item?.weekStart || item?.collectedOn || item?.createdAt || '')
}

export function selectPriorityCoverItems(items = [], {
  maxCount = DEFAULT_COVER_PRELOAD_COUNT,
  preserveOrder = false,
} = {}) {
  if (!Array.isArray(items) || !items.length) return []
  const cap = Math.max(1, Math.min(300, Math.trunc(Number(maxCount)) || DEFAULT_COVER_PRELOAD_COUNT))
  const eligible = []
  const seenIds = new Set()

  for (const item of items) {
    if (!item || item.deletedAt) continue
    const uid = item.id || item.sourcePostId || item.url || ''
    if (uid && seenIds.has(uid)) continue
    const sources = resolveTopicCoverSources(item)
    if (!sources.hasHighResCandidate || !sources.primarySrc || sources.primarySrc.startsWith('data:')) continue
    if (uid) seenIds.add(uid)
    eligible.push(item)
    if (preserveOrder && eligible.length >= cap) break
  }

  if (preserveOrder) return eligible.slice(0, cap)

  const topics = []
  const refs = []
  for (const it of eligible) {
    if (it.category === '选题') topics.push(it)
    else refs.push(it)
  }
  const byNewest = (a, b) => itemRecencySortKey(b).localeCompare(itemRecencySortKey(a))
  topics.sort(byNewest)
  refs.sort(byNewest)

  const topicQuota = Math.min(topics.length, Math.min(20, cap))
  const refQuota = Math.max(0, cap - topicQuota)
  const combined = [...topics.slice(0, topicQuota), ...refs.slice(0, refQuota)]
  if (combined.length < cap && topics.length > topicQuota) {
    combined.push(...topics.slice(topicQuota, topicQuota + (cap - combined.length)))
  }
  return combined.slice(0, cap)
}

export function createTopicCoverPreloader({
  concurrency = 6,
  retryDelaysMs = [300, 850],
  ImageCtor = typeof Image === 'function' ? Image : null,
  maxRemembered = 3000,
} = {}) {
  const safeConcurrency = Math.max(1, Math.min(16, Math.trunc(Number(concurrency)) || 6))
  const loadedKeys = new Set()
  const inflightKeys = new Set()
  const activeCancels = new Set()
  let queue = []
  let activeWorkers = 0
  let generation = 0
  let idleResolvers = []

  function rememberLoaded(key) {
    if (!key) return
    if (loadedKeys.has(key)) loadedKeys.delete(key)
    loadedKeys.add(key)
    while (loadedKeys.size > maxRemembered) {
      const oldest = loadedKeys.keys().next().value
      if (oldest === undefined) break
      loadedKeys.delete(oldest)
    }
  }

  function notifyIdleIfDone() {
    if (activeWorkers === 0 && queue.length === 0 && idleResolvers.length > 0) {
      const resolvers = idleResolvers
      idleResolvers = []
      for (const resolve of resolvers) resolve()
    }
  }

  function loadOneWithRetry(task, genAtStart) {
    return new Promise(resolve => {
      if (!ImageCtor || generation !== genAtStart) {
        resolve(false)
        return
      }
      const maxAttempts = 1 + retryDelaysMs.length
      let attempt = 0
      let retryTimer = null
      let currentImg = null
      let done = false

      const cleanupAndResolve = ok => {
        if (done) return
        done = true
        activeCancels.delete(cancelNow)
        if (retryTimer !== null) {
          clearTimeout(retryTimer)
          retryTimer = null
        }
        if (currentImg) {
          currentImg.onload = null
          currentImg.onerror = null
          currentImg = null
        }
        resolve(ok)
      }

      const cancelNow = () => cleanupAndResolve(false)
      activeCancels.add(cancelNow)

      const tryOnce = () => {
        retryTimer = null
        if (done || generation !== genAtStart) {
          cleanupAndResolve(false)
          return
        }
        const targetUrl = resolveCoverAttemptUrl(task.sources, attempt)
        if (!targetUrl) {
          cleanupAndResolve(false)
          return
        }
        let settled = false
        const img = new ImageCtor()
        currentImg = img
        try { img.decoding = 'async' } catch {}
        const finishAttempt = ok => {
          if (settled || done) return
          settled = true
          img.onload = null
          img.onerror = null
          if (currentImg === img) currentImg = null
          if (generation !== genAtStart) {
            cleanupAndResolve(false)
            return
          }
          if (ok) {
            rememberLoaded(task.cacheKey)
            rememberLoaded(targetUrl)
            cleanupAndResolve(true)
            return
          }
          if (attempt + 1 < maxAttempts) {
            const delay = Math.max(0, Number(retryDelaysMs[attempt]) || 0)
            attempt++
            retryTimer = setTimeout(tryOnce, delay)
            return
          }
          cleanupAndResolve(false)
        }
        img.onload = () => finishAttempt(true)
        img.onerror = () => finishAttempt(false)
        img.src = targetUrl
      }

      tryOnce()
    })
  }

  function pump() {
    if (!ImageCtor) {
      queue = []
      notifyIdleIfDone()
      return
    }
    const currentGen = generation
    while (activeWorkers < safeConcurrency && queue.length > 0) {
      const nextTask = queue.shift()
      if (!nextTask) break
      if (loadedKeys.has(nextTask.cacheKey) || inflightKeys.has(nextTask.cacheKey)) {
        continue
      }
      inflightKeys.add(nextTask.cacheKey)
      activeWorkers++
      void loadOneWithRetry(nextTask, currentGen).finally(() => {
        inflightKeys.delete(nextTask.cacheKey)
        activeWorkers = Math.max(0, activeWorkers - 1)
        if (queue.length > 0) {
          pump()
        } else {
          notifyIdleIfDone()
        }
      })
    }
    notifyIdleIfDone()
  }

  function preload(items = [], {
    maxCount = DEFAULT_COVER_PRELOAD_COUNT,
    preserveOrder = false,
    prioritize = false,
  } = {}) {
    if (!ImageCtor || !Array.isArray(items) || !items.length) return 0
    const selected = selectPriorityCoverItems(items, { maxCount, preserveOrder })
    if (!selected.length) return 0

    const incomingTasks = []
    const incomingSet = new Set()
    for (const item of selected) {
      const sources = resolveTopicCoverSources(item)
      const cacheKey = `${item.id || ''}::${sources.primarySrc}`
      if (!sources.primarySrc || loadedKeys.has(cacheKey) || inflightKeys.has(cacheKey) || incomingSet.has(cacheKey)) {
        continue
      }
      incomingSet.add(cacheKey)
      incomingTasks.push({ cacheKey, sources })
    }
    if (!incomingTasks.length) return 0

    if (prioritize) {
      const rest = queue.filter(t => !incomingSet.has(t.cacheKey))
      queue = [...incomingTasks, ...rest].slice(0, 240)
    } else {
      const existingSet = new Set(queue.map(t => t.cacheKey))
      for (const task of incomingTasks) {
        if (!existingSet.has(task.cacheKey) && queue.length < 240) {
          queue.push(task)
          existingSet.add(task.cacheKey)
        }
      }
    }
    pump()
    return incomingTasks.length
  }

  function cancelPending({ clearLoaded = false } = {}) {
    generation++
    queue = []
    if (clearLoaded) loadedKeys.clear()
    for (const cancelFn of [...activeCancels]) {
      cancelFn()
    }
    notifyIdleIfDone()
  }

  function isLoaded(item) {
    const sources = resolveTopicCoverSources(item)
    const cacheKey = `${item?.id || ''}::${sources.primarySrc}`
    return loadedKeys.has(cacheKey) || (Boolean(sources.primarySrc) && loadedKeys.has(sources.primarySrc))
  }

  function whenIdle() {
    if (activeWorkers === 0 && queue.length === 0) return Promise.resolve()
    return new Promise(resolve => {
      idleResolvers.push(resolve)
    })
  }

  return {
    preload,
    cancelPending,
    isLoaded,
    whenIdle,
    stats: () => ({
      loadedCount: loadedKeys.size,
      inflightCount: inflightKeys.size,
      queuedCount: queue.length,
    }),
  }
}

let defaultPreloader = null

function getDefaultPreloader() {
  if (!defaultPreloader) {
    defaultPreloader = createTopicCoverPreloader()
  }
  return defaultPreloader
}

export function preloadTopicCovers(items, options) {
  return getDefaultPreloader().preload(items, options)
}

export function cancelPendingTopicCoverPreloads(options) {
  if (!defaultPreloader) return
  defaultPreloader.cancelPending(options)
}
