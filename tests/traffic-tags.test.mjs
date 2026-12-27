import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDatabase } from '../db.mjs'
import { createTrafficTagsFeed } from '../traffic-tags.mjs'
import { readJson } from '../storage.mjs'

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'traffic-tags-'))
  const original = process.env.WORKBENCH_DATA
  process.env.WORKBENCH_DATA = dir
  t.after(async () => {
    closeDatabase(dir)
    if (original === undefined) delete process.env.WORKBENCH_DATA
    else process.env.WORKBENCH_DATA = original
    await rm(dir, { recursive: true, force: true })
  })
}

test('北京时间早八点自动更新，重启与并发读取复用完整结果，断网保留旧数据并重试', async t => {
  await setup(t)
  let time = Date.parse('2026-12-27T07:55:00+08:00')
  let count = 0
  const fetchItems = async () => {
    count++
    if (count === 2) throw new Error('模拟第二页断网')
    return [{ id: count, endsAt: '2026-12-27T07:58:00+08:00' }]
  }
  const feed = createTrafficTagsFeed(fetchItems, () => time)
  const [first, second] = await Promise.all([feed.read(), feed.read()])
  assert.equal(count, 1)
  assert.deepEqual(first, second)
  assert.equal(first.items[0].status, '进行中')

  const restarted = createTrafficTagsFeed(fetchItems, () => time)
  let next
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    next = { callback, delay }
    return { unref() {} }
  })
  await restarted.schedule()
  assert.equal(count, 1)
  assert.equal(next.delay, 5 * 60_000)
  time += next.delay
  await next.callback()
  assert.equal(count, 2)
  const stale = await restarted.read()
  assert.equal(stale.stale, true)
  assert.equal(stale.items[0].status, '已失效')
  assert.equal(stale.fetchedAt, first.fetchedAt)
  assert.equal(count, 2)
  assert.equal(next.delay, 30 * 60_000)
  time += next.delay
  await next.callback()
  assert.equal(count, 3)
  assert.equal(next.delay, 23.5 * 3600_000)
  assert.equal((await restarted.read()).items[0].id, 3)
  assert.equal((await readJson('topics.json')).exists, false)
})

test('首次抓取为空时提示暂不可用，不保存空结果', async t => {
  await setup(t)
  const feed = createTrafficTagsFeed(async () => [])
  await assert.rejects(feed.read(), { status: 503 })
  assert.equal((await readJson('traffic-tags.json')).exists, false)
})

test('外部助手与工作台工具只读同一份标签，限制未授权访问，默认过滤未开始和已失效', async t => {
  await setup(t)
  const { createServer } = await import('node:http')
  const { api } = await import('../server.mjs')
  const { writeJson } = await import('../storage.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const originalKey = process.env.WORKBENCH_AGENT_API_KEY
  process.env.WORKBENCH_AGENT_API_KEY = 'test-only-tags'
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    if (originalKey === undefined) delete process.env.WORKBENCH_AGENT_API_KEY
    else process.env.WORKBENCH_AGENT_API_KEY = originalKey
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  const url = origin + '/api/topics/traffic-tags'
  const item = { platform: '小红书', category: 'AI 教程', tags: ['#Demo'], requirements: ['手机发布'] }
  const fixture = {
    fetchedAt: new Date().toISOString(),
    items: [
      { ...item, id: 1 }, { ...item, id: 2, platform: '抖音' },
      { ...item, id: 3, endsAt: '2020-01-01T00:00:00Z' },
      { ...item, id: 4, startsAt: '2099-01-01T00:00:00Z' },
    ],
  }
  await writeJson('traffic-tags.json', fixture, null)
  assert.equal((await fetch(url)).status, 401)
  assert.equal((await fetch(url, { headers: { authorization: 'Bearer invalid' } })).status, 401)
  const get = query => fetch(url + query, { headers: { authorization: 'Bearer test-only-tags' } }).then(r => r.json())
  assert.equal((await get('')).total, 2)
  const result = await get('?platform=小红书&category=AI教程&q=demo')
  assert.deepEqual(result.items.map(x => x.id), [1])
  const all = await get('?includeInactive=true&limit=2')
  assert.equal(all.total, 4)
  assert.equal(all.items.length, 2)

  const workbench = origin + '/api/workbench'
  const registration = await fetch(workbench, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'account.register', input: { name: '验收', email: 'tags@example.com', password: 'test-tags-local' } }),
  })
  const headers = { cookie: registration.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' }
  const state = await fetch(workbench + '?agents=1', { headers }).then(r => r.json())
  assert.ok(state.toolSpecs.some(tool => tool.name === 'list_traffic_tags'))
  assert.ok(!state.tools.some(tool => tool.name === 'list_traffic_tags'))
  const input = { name: 'list_traffic_tags', args: { platform: '小红书', keyword: '手机' } }
  const tool = await fetch(workbench, {
    method: 'POST', headers, body: JSON.stringify({ action: 'agent.tool', input }),
  }).then(r => r.json())
  assert.deepEqual(tool, { dataChanged: false, result })
  const dialog = await fetch(workbench + '?trafficTags=1', { headers }).then(r => r.json())
  assert.equal(dialog.items.length, 4)
  assert.equal(dialog.fetchedAt, result.fetchedAt)
  assert.deepEqual((await readJson('traffic-tags.json')).data, fixture)
})
