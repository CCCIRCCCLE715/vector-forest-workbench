import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchTrafficTags, trafficTagStatus } from '../traffic-tags-source.mjs'

const entry = {
  id: 'first', name: '创作活动', platform: 'xiaohongshu', field: 'AI 工具', tags: ['#科技', '工具'],
  description: '发布活动', conditions: ['手机发布'], link: 'https://example.com/info?q=ok',
  validityType: 'long_term', startsAt: null, endsAt: null, heat: 2048, updatedAt: '2026-12-21T08:00:00Z',
}
const expired = {
  ...entry, id: 'second', platform: 'douyin', validityType: 'fixed_range',
  startsAt: '2026-09-18T16:00:00.000Z', endsAt: '2026-09-21T15:59:59.999Z', link: null,
}
const firstPage = { page: 1, total: 2, hasMore: true, items: [entry] }
const secondPage = { page: 2, total: 2, hasMore: false, items: [expired] }

test('按来源默认顺序逐页读取，不合并同名活动，保留过期标签和北京时间', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-09-21T16:00:00Z'))
  const pages = [firstPage, secondPage]
  t.mock.method(globalThis, 'fetch', async url => {
    const page = pages.shift()
    assert.equal(url, `https://betteropc.com/api/public/traffic-tags/page?platform=&field=&sort=default&page=${page.page}`)
    return Response.json(page)
  })
  const list = await fetchTrafficTags()
  assert.deepEqual(list.map(item => item.id), ['first', 'second'])
  assert.deepEqual(list[0], {
    id: 'first', title: entry.name, platform: '小红书', category: entry.field, tags: ['#科技', '#工具'],
    requirements: entry.conditions, description: entry.description, status: '长期有效', dateRange: '',
    startsAt: null, endsAt: null, url: 'https://betteropc.com/self-media/traffic-tags/first',
    relatedUrl: entry.link, heat: 2048, updatedAt: entry.updatedAt,
  })
  assert.equal(list[1].platform, '抖音')
  assert.equal(list[1].status, '已失效')
  assert.equal(list[1].dateRange, '2026-09-19 至 2026-09-21')
  assert.equal(list[1].relatedUrl, '')
  const start = Date.parse(expired.startsAt)
  const end = Date.parse(expired.endsAt)
  assert.deepEqual([start - 1, start, end, end + 1].map(at => trafficTagStatus(list[1], at)), ['未开始', '进行中', '进行中', '已失效'])
})

test('保留单侧期限，屏蔽脚本、带凭据和内网的活动链接', async t => {
  const items = [
    { ...expired, validityType: 'start_only', endsAt: null, link: 'javascript:alert(1)' },
    { ...expired, id: 'third', validityType: 'end_only', startsAt: null, link: 'https://127.0.0.1/info' },
    { ...entry, link: 'https://name:pass@example.org' },
  ]
  t.mock.method(globalThis, 'fetch', async () => Response.json({ page: 1, total: 3, hasMore: false, items }))
  const list = await fetchTrafficTags()
  assert.deepEqual(list.map(item => item.relatedUrl), ['', '', ''])
  assert.deepEqual(list.map(item => item.dateRange), ['2026-09-19 起', '截至 2026-09-21', ''])
  assert.equal(trafficTagStatus(list[0], Date.parse(expired.endsAt) + 1), '进行中')
  assert.equal(trafficTagStatus(list[1], Date.parse(expired.endsAt) + 1), '已失效')
})

test('拒绝缺页、重复、总数变化、失效响应和字段缺失，避免用部分数据覆盖缓存', async t => {
  const responses = []
  t.mock.method(globalThis, 'fetch', async () => responses.shift())
  for (const badPage of [
    { ...secondPage, items: [] }, { ...secondPage, items: [entry] },
    { ...secondPage, total: 3 }, { ...secondPage, page: 3 }, { ...secondPage, hasMore: true },
    ...[{ tags: [] }, { startsAt: undefined }, { endsAt: 'not-a-date' }, { name: null }, { id: '../' }].map(
      fields => ({ ...secondPage, items: [{ ...expired, ...fields }] }),
    ),
  ]) {
    responses.push(Response.json(firstPage), Response.json(badPage))
    await assert.rejects(fetchTrafficTags(), /BetterOPC/)
  }
  responses.push(Response.json({ ...firstPage, hasMore: false }))
  await assert.rejects(fetchTrafficTags(), /数量/)
  responses.push(Response.json(firstPage), new Response('', { status: 502 }))
  await assert.rejects(fetchTrafficTags(), /502/)
})
