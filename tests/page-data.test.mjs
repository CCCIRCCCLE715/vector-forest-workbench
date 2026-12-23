import test from 'node:test'
import assert from 'node:assert/strict'
import { coldResource, createPageStore, preparePage } from '../src/page-data.js'

test('首次进入栏目先拿到完整首屏，空列表也可直接复用', async t => {
  const pages = createPageStore()
  const reads = []
  t.mock.method(globalThis, 'fetch', async url => {
    reads.push(url)
    return Response.json({ items: [], revision: 1 })
  })
  for (const page of ['studio', 'overview', 'timeline', 'tasks', 'cover', 'review']) {
    assert.equal(coldResource(pages, page), null)
  }
  for (const page of ['topics', 'skills', 'analytics', 'expenses', 'attendance', 'monitor']) {
    const key = coldResource(pages, page)
    if (key) await preparePage(pages, key, new AbortController().signal)
    assert.equal(coldResource(pages, page), null)
  }
  assert.deepEqual(reads, ['topics', 'skills', 'analytics', 'ops', 'opsMonitor'].map(key => '/api/workbench?' + key + '=1'))
  assert.deepEqual(pages('skills').read(), [])
  assert.equal(pages('analytics.mode').read(), 'sample')
  assert.equal(pages('topics').read().revision, 1)
})

test('快速切换时，即使上一栏目的响应已在解析也不能写回旧数据', async t => {
  const pages = createPageStore()
  const controller = new AbortController()
  let finish
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, json: () => new Promise(resolve => { finish = resolve }),
  }))
  const pending = preparePage(pages, 'topics', controller.signal)
  await Promise.resolve()
  controller.abort()
  pages('topics').write({ revision: 7 })
  finish({ revision: 6 })
  await pending
  assert.equal(pages('topics').read().revision, 7)
})

test('隐藏的栏目恢复时读取新快照，不串账号，不把失败响应当成可用数据', async t => {
  const pages = createPageStore()
  const view = pages('ops')
  const changed = t.mock.fn()
  const stop = view.subscribe(changed)
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }))
  assert.equal(await preparePage(pages, 'ops', new AbortController().signal), 401)
  assert.equal(coldResource(pages, 'expenses'), 'ops')
  pages('ops').write({ expenses: [], attendance: [] })
  stop()
  pages('ops').write(previous => ({ ...previous, expenses: [{ id: 'a' }] }))
  assert.equal(changed.mock.callCount(), 1)
  assert.equal(view.read().expenses.length, 1)
  assert.equal(coldResource(pages, 'attendance'), null)
  assert.equal(coldResource(createPageStore(), 'attendance'), 'ops')
})
