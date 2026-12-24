import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { createPageStore, preloadPage, scheduleIdlePreload } from '../src/page-data.js'

test('preloadPage 合并并发请求，并对已有缓存快照自动走 sinceRevision 轻量对账', async t => {
  const store = createPageStore()
  const urls = []
  let releaseFirst
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(String(url))
    if (urls.length === 1) {
      await new Promise(resolve => { releaseFirst = resolve })
      return Response.json({
        revision: 9,
        items: [{ id: 't1', title: '测试选题' }],
        weeklyHotConfig: { revision: 3 },
      })
    }
    return Response.json({ unchanged: true, revision: 9, configRevision: 3 })
  })

  // 并发调用两次 preloadPage（模拟后台空闲预加载进行中时用户点击选题中台）只发起 1 次底层请求
  const p1 = preloadPage(store, 'topics')
  const p2 = preloadPage(store, 'topics')
  await Promise.resolve()
  assert.equal(urls.length, 1)
  assert.equal(urls[0], '/api/workbench?topics=1')
  releaseFirst()
  await Promise.all([p1, p2])
  assert.equal(store('topics').read().revision, 9)
  assert.equal(store('topics').preloaded, true)

  // 已有缓存数据时再次预加载自动附带 sinceRevision 与 sinceConfigRevision，unchanged 时不丢失原列表
  await preloadPage(store, 'topics')
  assert.equal(urls.length, 2)
  assert.equal(urls[1], '/api/workbench?topics=1&sinceRevision=9&sinceConfigRevision=3')
  assert.equal(store('topics').read().items[0].id, 't1')
  assert.equal(store('topics').preloaded, true)
})

test('scheduleIdlePreload 优先在后台预加载选题中台及后续冷栏目', async t => {
  const store = createPageStore()
  const loadedOrder = []
  t.mock.method(globalThis, 'fetch', async url => {
    const u = new URL(url, 'http://localhost')
    const key = [...u.searchParams.keys()][0]
    loadedOrder.push(key)
    return Response.json({ revision: 1, items: [] })
  })

  const controller = new AbortController()
  t.after(() => controller.abort())
  scheduleIdlePreload(store, { activePage: 'overview', signal: controller.signal })

  const deadline = Date.now() + 2500
  while (loadedOrder.length < 6 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 40))
  }
  assert.equal(loadedOrder[0], 'topics')
  assert.deepEqual(loadedOrder, ['topics', 'deals', 'skills', 'ops', 'analytics', 'opsMonitor'])
})

test('服务端静态资源压缩与缓存头、主接口与商务排期增量跳过、选题库内存压缩缓存及即时失效', async t => {
  const wbDir = await mkdtemp(join(tmpdir(), 'vf-perf-wb-'))
  const distDir = await mkdtemp(join(tmpdir(), 'vf-perf-dist-'))
  const prevData = process.env.WORKBENCH_DATA
  process.env.WORKBENCH_DATA = wbDir

  await mkdir(join(distDir, 'assets'), { recursive: true })
  const bigJs = 'export const banner = ' + JSON.stringify('向量森林工作台性能优化测试'.repeat(200)) + ';\n'
  const indexHtml = '<!doctype html><html><body>' + '向量森林首页'.repeat(250) + '</body></html>'
  await writeFile(join(distDir, 'assets', 'main-AbCd1234.js'), bigJs, 'utf8')
  await writeFile(join(distDir, 'index.html'), indexHtml, 'utf8')

  const { api, serveStaticAsset } = await import('../server.mjs')
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/')) return api(req, res)
    return serveStaticAsset(distDir, req, res)
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))

  t.after(async () => {
    await new Promise(r => server.close(r))
    if (prevData === undefined) delete process.env.WORKBENCH_DATA
    else process.env.WORKBENCH_DATA = prevData
    await rm(wbDir, { recursive: true, force: true })
    await rm(distDir, { recursive: true, force: true })
  })

  const base = `http://127.0.0.1:${server.address().port}`

  // 1. 指纹构建资源支持 Brotli 压缩与 immutable 长期强缓存
  const assetRes = await fetch(`${base}/assets/main-AbCd1234.js`, {
    headers: { 'Accept-Encoding': 'br, gzip' },
  })
  assert.equal(assetRes.status, 200)
  assert.match(assetRes.headers.get('cache-control') || '', /immutable/)
  const assetText = await assetRes.text()
  assert.equal(assetText, bigJs)

  // 用原生 http 验证原始 Content-Encoding: br 与 ETag 304
  const http = await import('node:http')
  const rawGet = (path, headers = {}) => new Promise((resolve, reject) => {
    http.get(`${base}${path}`, { headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    }).on('error', reject)
  })

  const rawBr = await rawGet('/assets/main-AbCd1234.js', { 'Accept-Encoding': 'br, gzip' })
  assert.equal(rawBr.headers['content-encoding'], 'br')
  assert.ok(rawBr.body.length < Buffer.byteLength(bigJs) * 0.3)
  assert.equal(brotliDecompressSync(rawBr.body).toString('utf8'), bigJs)

  const rawHtml = await rawGet('/', { 'Accept-Encoding': 'gzip' })
  assert.equal(rawHtml.status, 200)
  assert.equal(rawHtml.headers['content-encoding'], 'gzip')
  assert.equal(gunzipSync(rawHtml.body).toString('utf8'), indexHtml)
  const htmlEtag = rawHtml.headers.etag
  assert.ok(htmlEtag)

  const notMod = await rawGet('/', { 'If-None-Match': htmlEtag })
  assert.equal(notMod.status, 304)
  assert.equal(notMod.body.length, 0)

  // 2. 注册两个账号，验证主接口与选题接口缓存及 sinceRevision
  async function post(action, input, cookie = '', extra = {}) {
    const res = await fetch(`${base}/api/workbench`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ action, input, ...extra }),
    })
    return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] || '' }
  }

  const u1 = await post('account.register', { email: 'u1@vf.local', name: '成员甲', password: 'password-2026' })
  const u2 = await post('account.register', { email: 'u2@vf.local', name: '成员乙', password: 'password-2026' })
  assert.equal(u1.status, 200)
  assert.equal(u2.status, 200)

  const home1 = await (await fetch(`${base}/api/workbench`, { headers: { cookie: u1.cookie } })).json()
  assert.ok(Number.isFinite(home1.revision))

  // 同账号未变更时通过请求头快速返回 unchanged（URL 保持纯净无 query 参数）
  const homeUnchanged = await (await fetch(`${base}/api/workbench`, {
    headers: {
      cookie: u1.cookie,
      'X-VF-Since-Revision': String(home1.revision),
      'X-VF-Since-Actor': u1.data.user.id,
    },
  })).json()
  assert.equal(homeUnchanged.unchanged, true)

  // 切换账号（cookie 变为 u2 但 X-VF-Since-Actor 还是 u1）绝不返回 unchanged，确保权限标记立即刷新
  const homeSwitched = await (await fetch(`${base}/api/workbench`, {
    headers: {
      cookie: u2.cookie,
      'X-VF-Since-Revision': String(home1.revision),
      'X-VF-Since-Actor': u1.data.user.id,
    },
  })).json()
  assert.equal(homeSwitched.unchanged, undefined)
  assert.equal(homeSwitched.currentAccount.id, u2.data.user.id)

  // 3. 选题库预压缩缓存命中与写操作后即时失效
  for (let i = 0; i < 12; i++) {
    const added = await post('topics.add', {
      url: `https://example.com/ref-${i}`,
      category: '参考',
      title: `深度拆解参考视频第 ${i} 期`,
      recommendation: '开头三秒直接展示成品对比，节奏极其紧凑，适合团队借鉴。'.repeat(3),
    }, u1.cookie)
    assert.equal(added.status, 200)
  }

  const topicsGzip1 = await rawGet('/api/workbench?topics=1', { cookie: u1.cookie, 'Accept-Encoding': 'gzip' })
  assert.equal(topicsGzip1.status, 200)
  assert.equal(topicsGzip1.headers['content-encoding'], 'gzip')
  const parsed1 = JSON.parse(gunzipSync(topicsGzip1.body).toString('utf8'))
  assert.equal(parsed1.items.length, 12)

  // 第二次读取命中内存预压缩缓存，内容一致
  const topicsGzip2 = await rawGet('/api/workbench?topics=1', { cookie: u1.cookie, 'Accept-Encoding': 'gzip' })
  assert.equal(topicsGzip2.headers['content-encoding'], 'gzip')
  assert.deepEqual(topicsGzip2.body, topicsGzip1.body)

  // 新增第 13 条后缓存立即失效并返回最新 13 条
  await post('topics.add', {
    url: 'https://example.com/ref-new',
    category: '选题',
    title: '新增正式选题',
    description: '验证服务端选题缓存能在写入后毫秒级即时更新，绝不返回旧快照。',
    recommendation: '很有实操价值的新选题。',
  }, u1.cookie)
  const topicsAfterWrite = await (await fetch(`${base}/api/workbench?topics=1`, { headers: { cookie: u1.cookie } })).json()
  assert.equal(topicsAfterWrite.items.length, 13)
})
