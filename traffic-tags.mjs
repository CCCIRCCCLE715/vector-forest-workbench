import { fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { fetchTrafficTags, trafficTagStatus } from './traffic-tags-source.mjs'

const key = storagePrefix + 'traffic-tags.json'
const day = 86_400_000
const startOfDay = time => time - time % day
const retryDelay = 30 * 60_000

// 北京时间每天 08:00 是 UTC 零点。定时任务和打开弹窗时的补抓共用同一份数据。
export function createTrafficTagsFeed(fetchItems = fetchTrafficTags, now = Date.now) {
  let pending
  let retryAt = 0

  async function load() {
    const { data: saved, etag } = await readJson(key, () => null, true)
    const time = now()
    const hasItems = saved?.items?.length > 0
    if (hasItems && Date.parse(saved.fetchedAt) >= startOfDay(time)) return saved

    if (time >= retryAt) {
      try {
        const items = await fetchItems()
        if (!items.length) throw new Error('未获取到标签')
        const snapshot = { fetchedAt: new Date(time).toISOString(), items }
        await writeJson(key, snapshot, etag)
        retryAt = 0
        return snapshot
      } catch (error) {
        console.warn('流量标签更新失败', error.message)
        retryAt = now() + retryDelay
      }
    }
    if (!hasItems) fail('暂时无法获取流量标签，请稍后再试或访问原站。', 503)
    return { ...saved, stale: true }
  }

  async function read() {
    pending ??= load().finally(() => { pending = null })
    const snapshot = await pending
    const time = now()
    return {
      ...snapshot,
      items: snapshot.items.map(item => ({ ...item, status: trafficTagStatus(item, time) })),
    }
  }

  async function schedule() {
    let delay = retryDelay
    try {
      const result = await read()
      if (!result.stale) delay = Math.max(1, startOfDay(Date.parse(result.fetchedAt)) + day - now())
    } catch (error) {
      if (error.status !== 503) console.warn('流量标签读取失败', error.message)
    }
    setTimeout(schedule, delay).unref()
  }

  return { read, schedule }
}

export const trafficTags = createTrafficTagsFeed()

// 助手默认只给出现在可以用的标签，沿用原站顺序与活动条件。
export async function listTrafficTags({ platform, category, keyword, q, includeInactive, limit } = {}) {
  const feed = await trafficTags.read()
  const normalize = value => String(value || '').toLowerCase().replace(/\s+/g, '')
  const term = normalize(keyword || q)
  const all = [true, 'true', '1'].includes(includeInactive)
  const matches = feed.items.filter(item => {
    if (!all && !['进行中', '长期有效'].includes(item.status)) return false
    if (platform && normalize(item.platform) !== normalize(platform)) return false
    if (category && normalize(item.category) !== normalize(category)) return false
    return !term || [item.title, item.category, ...item.tags, item.description, ...item.requirements]
      .some(text => normalize(text).includes(term))
  })
  const count = Math.min(100, Math.max(1, Math.trunc(Number(limit)) || 20))
  return {
    source: 'https://betteropc.com/self-media/traffic-tags',
    fetchedAt: feed.fetchedAt, stale: Boolean(feed.stale),
    total: matches.length, items: matches.slice(0, count),
  }
}
