import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createMockTosServer } from './mock-tos-server.mjs'

const runFile = promisify(execFile)

async function buildSampleVideo(dir) {
  const out = join(dir, 'topic-ref.mp4')
  try {
    await runFile('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=teal:s=360x640:d=1.0:r=15',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', out,
    ], { timeout: 15000 })
    return { bytes: await readFile(out), hasFfmpeg: true }
  } catch {
    return { bytes: Buffer.alloc(4096, 0x55), hasFfmpeg: false }
  }
}

test('Step 4：选题参考视频异步落盘入桶、本地视频拖入补档、定题立项保护防转冷、删卡清媒体与 AI 助手两阶段高速接口', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-topic-agent-step4-'))
  const mediaTmp = await mkdtemp(join(tmpdir(), 'workbench-topic-mp4-'))
  const mockTos = await createMockTosServer()

  const prevEnv = {
    WORKBENCH_DATA: process.env.WORKBENCH_DATA,
    WORKBENCH_AGENT_API_KEY: process.env.WORKBENCH_AGENT_API_KEY,
    VOLC_TOS_REGION: process.env.VOLC_TOS_REGION,
    VOLC_TOS_BUCKET: process.env.VOLC_TOS_BUCKET,
    VOLC_TOS_PUBLIC_ENDPOINT: process.env.VOLC_TOS_PUBLIC_ENDPOINT,
    VOLC_TOS_INTERNAL_ENDPOINT: process.env.VOLC_TOS_INTERNAL_ENDPOINT,
    VOLC_TOS_ACCESS_KEY_ID: process.env.VOLC_TOS_ACCESS_KEY_ID,
    VOLC_TOS_SECRET_ACCESS_KEY: process.env.VOLC_TOS_SECRET_ACCESS_KEY,
  }

  Object.assign(process.env, {
    VERCEL: '0',
    WORKBENCH_DATA: dir,
    WORKBENCH_AGENT_API_KEY: 'hb-agent-secret-key-2026',
    VOLC_TOS_REGION: mockTos.region,
    VOLC_TOS_BUCKET: mockTos.bucket,
    VOLC_TOS_PUBLIC_ENDPOINT: mockTos.endpoint,
    VOLC_TOS_INTERNAL_ENDPOINT: mockTos.endpoint,
    VOLC_TOS_ACCESS_KEY_ID: mockTos.ak,
    VOLC_TOS_SECRET_ACCESS_KEY: mockTos.sk,
  })

  const { api } = await import('../server.mjs')
  const { closeDatabase } = await import('../db.mjs')
  const { readJson, writeJson } = await import('../storage.mjs')
  const { cacheTopicVideoById } = await import('../topics.mjs')

  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const endpoint = `${origin}/api/workbench`

  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    closeDatabase(dir)
    await mockTos.close()
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    await rm(mediaTmp, { recursive: true, force: true }).catch(() => {})
  })

  async function post(action, input = {}, cookie = '') {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ action, input }),
    })
    return {
      status: res.status,
      data: await res.json(),
      cookie: res.headers.get('set-cookie')?.split(';')[0] || '',
    }
  }

  const reg = await post('account.register', { name: '黄白', email: 'hb-topic@vf.sh', password: 'password-2026' })
  assert.equal(reg.status, 200)
  const cookie = reg.cookie
  const sampleVideo = await buildSampleVideo(mediaTmp)

  let refTopicId = ''
  let formalTopicId = ''

  await t.test('1. 需登录态无法自动抓取的参考卡自动标为 link_only，在详情页顺手上传本地视频补档后自动封装 MP4 + 抽帧封面入桶并支持 302 站内秒播', async () => {
    const added = await post('topics.add', {
      url: 'https://example.com/login-gated-post/998877',
      category: '参考',
      title: '可灵 4.5 动作反差转场参考',
      recommendation: '日常打水瞬间切入赛璐璐打斗作画，节奏反差极强',
      tags: ['可灵4.5', '反差动作'],
    }, cookie)
    assert.equal(added.status, 200)
    refTopicId = added.data.collectedId

    // 模拟后台尝试自动抓取但目标站点不可直拉 -> 降级为 link_only
    await cacheTopicVideoById(refTopicId)
    const listBefore = await fetch(`${endpoint}?topics=1`, { headers: { Cookie: cookie } }).then(r => r.json())
    const cardBefore = listBefore.items.find(i => i.id === refTopicId)
    assert.equal(cardBefore.mediaStatus, 'link_only')

    // 模拟在详情页拖入本地视频补档
    const upRes = await fetch(`${endpoint}?topicVideo=1&id=${encodeURIComponent(refTopicId)}&name=kling-ref.mp4`, {
      method: 'PUT',
      headers: {
        Cookie: cookie,
        'Content-Type': 'video/mp4',
        'Content-Length': String(sampleVideo.bytes.length),
      },
      body: sampleVideo.bytes,
    })
    assert.equal(upRes.status, 201)
    const upData = await upRes.json()
    assert.equal(upData.topic.mediaStatus, 'ready')
    assert.equal(upData.topic.mediaKey, `topic-media/videos/${refTopicId}.mp4`)
    assert.ok(mockTos.objects.has(`topic-media/videos/${refTopicId}.mp4`))
    if (sampleVideo.hasFfmpeg) {
      assert.equal(upData.topic.hasThumb, true)
      assert.ok(mockTos.objects.has(`topic-media/thumbs/${refTopicId}.jpg`))
    }

    // 工作台内点击播放：直接返回 302 上海存储桶预签名直链，完全绕开主机 5 兆小水管
    const playRes = await fetch(`${endpoint}?topicMedia=1&id=${encodeURIComponent(refTopicId)}`, {
      headers: { Cookie: cookie },
      redirect: 'manual',
    })
    assert.equal(playRes.status, 302)
    const signedPlay = playRes.headers.get('location')
    assert.ok(signedPlay.includes(`topic-media/videos/${refTopicId}.mp4`))
    assert.ok(signedPlay.includes('X-Amz-Signature='))
    const rangeRes = await fetch(signedPlay, { headers: { Range: 'bytes=0-31' } })
    assert.equal(rangeRes.status, 206)
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 32)
  })

  await t.test('2. 新增正式选题并补档原片后，AI 助手两阶段专属接口（毫秒级扫全库文字 + 候选条目签发高速下载直链）精准可用且拦截未授权请求', async () => {
    const addedTopic = await post('topics.add', {
      url: 'https://www.xiaohongshu.com/explore/6a87ed30000000002c0002e4',
      category: '选题',
      title: 'Seedance 2.5 角色资产图控脸实测',
      description: '用左侧大脸特写加右侧遮脸全身三视图，对比直接传几宫格分镜图的五官稳定性差异。',
      recommendation: '完全贴合我们最新的视频工作流，观众痛点明确。',
      tags: ['Seedance', '角色资产图'],
    }, cookie)
    assert.equal(addedTopic.status, 200)
    formalTopicId = addedTopic.data.collectedId

    const upTopicVid = await fetch(`${endpoint}?topicVideo=1&id=${encodeURIComponent(formalTopicId)}&name=seedance-asset.mp4`, {
      method: 'PUT',
      headers: {
        Cookie: cookie,
        'Content-Type': 'video/mp4',
        'Content-Length': String(sampleVideo.bytes.length),
      },
      body: sampleVideo.bytes,
    })
    assert.equal(upTopicVid.status, 201)

    // 未登录且无 API Key 的外部访客禁止访问 AI 助手接口
    const unauth = await fetch(`${origin}/api/topics/agent-index`)
    assert.equal(unauth.status, 401)

    // 阶段一：AI 助手持 WORKBENCH_AGENT_API_KEY 毫秒级扫全库文字索引，支持按分库、关键词、缓存状态过滤
    const tStart = performance.now()
    const idxAll = await fetch(`${origin}/api/topics/agent-index`, {
      headers: { 'x-workbench-api-key': 'hb-agent-secret-key-2026' },
    }).then(r => r.json())
    const elapsedMs = performance.now() - tStart
    assert.ok(elapsedMs < 80)
    assert.equal(idxAll.total, 2)
    assert.ok(idxAll.items.every(item => item.hasCachedVideo === true))

    const page = offset => fetch(`${origin}/api/topics/agent-index?limit=1&offset=${offset}`, {
      headers: { Authorization: 'Bearer hb-agent-secret-key-2026' },
    }).then(r => r.json())
    const first = await page(0)
    assert.equal(first.total, 2)
    assert.equal(first.hasMore, true)
    assert.equal(first.nextOffset, 1)
    const second = await page(first.nextOffset)
    assert.equal(second.nextOffset, null)
    assert.equal(second.hasMore, false)
    assert.deepEqual([...first.items, ...second.items], idxAll.items)
    const beyond = await page(2)
    assert.equal(beyond.total, 2)
    assert.deepEqual(beyond.items, [])

    const idxFiltered = await fetch(`${origin}/api/topics/agent-index?libraryKind=topic&q=遮脸全身三视图`, {
      headers: { Authorization: 'Bearer hb-agent-secret-key-2026' },
    }).then(r => r.json())
    assert.equal(idxFiltered.total, 1)
    assert.equal(idxFiltered.items[0].id, formalTopicId)
    assert.equal(idxFiltered.items[0].platform, 'xiaohongshu')
    assert.deepEqual(idxFiltered.items[0].tags, ['Seedance', '角色资产图'])

    // 阶段二：对挑出的候选条目签发上海存储桶高速下载直链（含原帖链接与完整元数据）
    const mediaInfo = await fetch(`${origin}/api/topics/${encodeURIComponent(formalTopicId)}/media-url`, {
      headers: { 'x-workbench-api-key': 'hb-agent-secret-key-2026' },
    }).then(r => r.json())
    assert.equal(mediaInfo.id, formalTopicId)
    assert.equal(mediaInfo.hasCachedVideo, true)
    assert.equal(mediaInfo.mediaStatus, 'ready')
    assert.match(mediaInfo.sourceUrl, /xiaohongshu\.com/)
    assert.equal(mediaInfo.metadata.libraryKind, 'topic')
    assert.match(mediaInfo.metadata.topicDescription, /遮脸全身三视图/)
    assert.ok(mediaInfo.downloadUrl.includes('X-Amz-Signature='))

    const pulledVideo = await fetch(mediaInfo.downloadUrl)
    assert.equal(pulledVideo.status, 200)
    assert.ok((await pulledVideo.arrayBuffer()).byteLength > 100)
  })

  await t.test('3. 正式立项关联的选题视频自动转移至 topic-media/protected/ 打标保护（防半年转冷与误删），未立项参考卡删除时同步清理桶内大视频', async () => {
    // 正式立项 formalTopicId -> 视频应从 topic-media/videos/ 迁入 topic-media/protected/
    const promoted = await post('topic.promote', {
      topicId: formalTopicId,
      name: 'Seedance 角色资产实测成片',
      month: '2026-12',
      categories: ['AIGC 类'],
      platforms: ['小红书', 'B站'],
    }, cookie)
    assert.equal(promoted.status, 200)
    assert.equal(mockTos.objects.has(`topic-media/videos/${formalTopicId}.mp4`), false)
    assert.equal(mockTos.objects.has(`topic-media/protected/${formalTopicId}.mp4`), true)

    // AI 助手在立项后依然可获取到 linkedProjectIds 与新的保护直链
    const afterPromoteMedia = await fetch(`${origin}/api/topics/${encodeURIComponent(formalTopicId)}/media-url`, {
      headers: { Cookie: cookie },
    }).then(r => r.json())
    assert.equal(afterPromoteMedia.hasCachedVideo, true)
    assert.deepEqual(afterPromoteMedia.metadata.linkedProjectIds, [promoted.data.projectId])
    assert.ok(afterPromoteMedia.downloadUrl.includes(`topic-media/protected/${formalTopicId}.mp4`))

    // 删除未立项的普通参考卡 refTopicId -> 立即清理桶内 topic-media/videos/<refTopicId>.mp4
    const deletedRef = await post('topics.delete', { id: refTopicId }, cookie)
    assert.equal(deletedRef.status, 200)
    assert.equal(mockTos.objects.has(`topic-media/videos/${refTopicId}.mp4`), false)

    // 彻底清除（purge）时连带封面图一并从桶内删除
    const purgedRef = await post('topics.delete', { id: refTopicId, purge: true }, cookie)
    assert.equal(purgedRef.status, 200)
    assert.equal(mockTos.objects.has(`topic-media/thumbs/${refTopicId}.jpg`), false)
  })

  await t.test('项目关联卡片移入回收站后不能彻底删除', async () => {
    assert.equal((await post('topics.delete', { id: formalTopicId }, cookie)).status, 200)
    assert.equal((await post('topics.delete', { id: formalTopicId, purge: true }, cookie)).status, 409)
    assert.ok(mockTos.objects.has(`topic-media/protected/${formalTopicId}.mp4`))
    assert.equal((await post('topics.delete', { id: formalTopicId, restore: true }, cookie)).status, 200)
  })

  await t.test('合并后按实际引用保留原片，迁移失败后重试，成功后释放旧文件', async () => {
    const { setTopicDeleted, cleanupTopicMedia, findTopicById, updateTopic } = await import('../topics.mjs')
    const { putObject } = await import('../volc-tos.mjs')
    const { data, etag } = await readJson('topics.json', undefined, true)
    const url = 'https://example.com/merge'
    const mediaKey = 'topic-media/videos/source.mp4'
    const dest = 'topic-media/protected/merged.mp4'
    data.items.push({ id: 'merged', title: '合并卡片', url }, {
      id: 'source', url, mediaKey, deletedAt: new Date().toISOString(),
    })
    await writeJson('topics.json', data, etag)
    await putObject(mediaKey, sampleVideo.bytes, 'video/mp4')
    await setTopicDeleted({ id: 'source', restore: true })
    await cleanupTopicMedia()
    assert.equal((await findTopicById('merged')).mediaKey, mediaKey)
    assert.ok(mockTos.objects.has(mediaKey))

    const original = mockTos.objects.get(mediaKey)
    mockTos.objects.delete(mediaKey)
    await updateTopic({ id: 'merged', projectId: 'project' })
    assert.equal((await findTopicById('merged')).mediaProtected, false)
    assert.equal((await findTopicById('merged')).mediaKey, mediaKey)
    mockTos.objects.set(mediaKey, original)
    await cleanupTopicMedia()
    assert.equal((await findTopicById('merged')).mediaKey, dest)
    assert.ok(mockTos.objects.has(dest))
    assert.ok(!mockTos.objects.has(mediaKey))
  })

  await t.test('手动补档过程中立项，上传完成时使用最新项目关联', async () => {
    const { uploadTopicLocalVideo, updateTopic } = await import('../topics.mjs')
    const { data, etag } = await readJson('topics.json', undefined, true)
    data.items.push({ id: 'inflight', title: '上传中', url: 'https://example.com/inflight' })
    await writeJson('topics.json', data, etag)
    const request = Readable.from((async function * () {
      yield sampleVideo.bytes.subarray(0, 32)
      await updateTopic({ id: 'inflight', projectId: 'during-upload' })
      yield sampleVideo.bytes.subarray(32)
    })())
    request.headers = { 'content-length': String(sampleVideo.bytes.length) }
    const result = await uploadTopicLocalVideo(request, new URLSearchParams({ id: 'inflight' }), { id: 'test', name: '测试' })
    assert.equal(result.topic.mediaKey, 'topic-media/protected/inflight.mp4')
    assert.equal(result.topic.mediaProtected, true)
    assert.ok(mockTos.objects.has(result.topic.mediaKey))
    assert.ok(!mockTos.objects.has('topic-media/videos/inflight.mp4'))
  })
})
