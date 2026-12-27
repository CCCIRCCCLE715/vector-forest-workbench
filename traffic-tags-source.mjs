import { isSafePublicUrl } from './topic-parser.mjs'
import { shanghaiDate } from './src/topic-week.js'

const source = 'https://betteropc.com'
const platforms = new Map([
  ['xiaohongshu', '小红书'], ['douyin', '抖音'], ['wechat_mp', '公众号'], ['jike', '即刻'],
])
const hasText = value => typeof value === 'string' && value.trim().length > 0
const textList = value => Array.isArray(value) && value.every(hasText)

export function trafficTagStatus({ startsAt, endsAt }, now = Date.now()) {
  if (!startsAt && !endsAt) return '长期有效'
  if (startsAt && now < Date.parse(startsAt)) return '未开始'
  if (endsAt && now > Date.parse(endsAt)) return '已失效'
  return '进行中'
}

function dateRange({ validityType, startsAt, endsAt }) {
  if (![startsAt, endsAt].every(value => value === null || (hasText(value) && Number.isFinite(Date.parse(value))))) {
    throw new Error('BetterOPC 活动日期无效')
  }
  const start = startsAt === null ? '' : shanghaiDate(startsAt)
  const end = endsAt === null ? '' : shanghaiDate(endsAt)
  const type = start ? (end ? 'fixed_range' : 'start_only') : (end ? 'end_only' : 'long_term')
  if (type !== validityType || Date.parse(startsAt) > Date.parse(endsAt)) {
    throw new Error('BetterOPC 活动期限无效')
  }
  if (start && end) return start === end ? start : `${start} 至 ${end}`
  if (start) return `${start} 起`
  return end ? `截至 ${end}` : ''
}

function normalizeTag(item, now) {
  const { id, name, platform, field, tags, conditions, description, link, heat, updatedAt } = item ?? {}
  if (!hasText(id) || !/^[\w-]+$/.test(id) || ![name, platform, field, updatedAt].every(hasText) ||
      !textList(tags) || !tags.length || !textList(conditions) || typeof description !== 'string' ||
      !Number.isFinite(heat) || !Number.isFinite(Date.parse(updatedAt))) {
    throw new Error('BetterOPC 流量标签信息不完整')
  }
  return {
    id,
    title: name,
    platform: platforms.get(platform) ?? platform,
    category: field,
    tags: tags.map(tag => tag.trim().startsWith('#') ? tag.trim() : `#${tag.trim()}`),
    requirements: conditions,
    description,
    startsAt: item.startsAt,
    endsAt: item.endsAt,
    dateRange: dateRange(item),
    status: trafficTagStatus(item, now),
    url: `${source}/self-media/traffic-tags/${id}`,
    relatedUrl: isSafePublicUrl(link) ? new URL(link).href : '',
    heat,
    updatedAt,
  }
}

export async function fetchTrafficTags() {
  const now = Date.now()
  const signal = AbortSignal.timeout(15_000)
  const entries = new Map()
  let total
  for (let page = 1; ; page++) {
    const response = await fetch(`${source}/api/public/traffic-tags/page?platform=&field=&sort=default&page=${page}`, {
      signal, redirect: 'error',
    })
    if (!response.ok) throw new Error(`BetterOPC 第 ${page} 页获取失败（${response.status}）`)
    const data = await response.json()
    if (page === 1) total = data?.total
    if (data?.page !== page || !Number.isSafeInteger(total) || total <= 0 || data.total !== total ||
        !Array.isArray(data.items) || !data.items.length || typeof data.hasMore !== 'boolean') {
      throw new Error(`BetterOPC 第 ${page} 页数据不完整`)
    }
    for (const item of data.items) {
      const entry = normalizeTag(item, now)
      if (entries.has(entry.id)) throw new Error('BetterOPC 流量标签重复，请稍后重试')
      entries.set(entry.id, entry)
    }
    if (entries.size > total || data.hasMore !== (entries.size < total)) {
      throw new Error('BetterOPC 流量标签数量与来源不符')
    }
    if (!data.hasMore) return [...entries.values()]
  }
}
