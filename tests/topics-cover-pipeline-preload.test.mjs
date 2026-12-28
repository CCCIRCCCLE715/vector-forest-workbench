import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { normalizeDouyinModalUrl } from '../src/favorite-rules.js'
import {
  DEFAULT_COVER_PRELOAD_COUNT,
  createTopicCoverPreloader,
  isSafeInlineCoverDataUrl,
  isSafeInlinePreviewDataUrl,
  resolveCoverAttemptUrl,
  resolveTopicCoverSources,
  selectPriorityCoverItems,
} from '../src/topic-cover-preloader.js'
import { buildThumbPreviewMeta } from '../topic-parser.mjs'

const runFile = promisify(execFile)
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

async function generateRealJpegBuffer(width = 360, height = 480, color = '0x2563eb') {
  const dir = await mkdtemp(join(tmpdir(), 'vf-test-jpg-'))
  const out = join(dir, 'sample.jpg')
  try {
    await runFile('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', `color=c=${color}:s=${width}x${height}:d=0.1`,
      '-frames:v', '1', '-q:v', '4',
      out,
    ], {
      timeout: 8000,
      env: {
        ...process.env,
        PATH: ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', process.env.PATH || ''].join(':'),
      },
    })
    const { readFile } = await import('node:fs/promises')
    return await readFile(out)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

test('抖音弹窗链接规范化、封面来源解析、签名直链保护与 100 张预加载并发重试调度', async () => {
  // 1. 抖音收藏夹/精选弹窗 modal_id 链接自动规范为标准 /video/<id>
  assert.equal(
    normalizeDouyinModalUrl('https://www.douyin.com/user/self?modal_id=7721222147373618097&showTab=favorite_collection'),
    'https://www.douyin.com/video/7721222147373618097',
  )
  assert.equal(
    normalizeDouyinModalUrl('https://www.douyin.com/jingxuan?modal_id=7400000000000000222'),
    'https://www.douyin.com/video/7400000000000000222',
  )
  assert.equal(
    normalizeDouyinModalUrl('https://www.douyin.com/note/7400000000000000333?modal_id=7400000000000000333'),
    'https://www.douyin.com/note/7400000000000000333?modal_id=7400000000000000333',
  )

  // 2. CSS 内联背景安全校验：拒绝包含引号或闭合括号的非法字符串
  assert.equal(isSafeInlinePreviewDataUrl('data:image/jpeg;base64,/9j/4AAQSkZJRg=='), true)
  assert.equal(isSafeInlinePreviewDataUrl('data:image/jpeg;base64,abc");background:url(evil)'), false)
  assert.equal(isSafeInlinePreviewDataUrl('https://evil.example.com/a.jpg'), false)

  // 3. 4 步降级重试 URL 生成：绝不破坏带 X-Amz-Signature 的对象存储签名 URL，第 2 步起自动切回工作台接口并附带 retry 参数
  const signedTosUrl = 'https://tos.example.com/topic-media/thumbs/t1.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef'
  const sources = resolveTopicCoverSources({
    id: 't1',
    hasThumb: true,
    thumbKey: 'topic-media/thumbs/t1.jpg',
    thumbUrl: signedTosUrl,
    thumbPreview: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    thumbUpdatedAt: 1735350000000,
  })
  assert.equal(sources.hasCover, true)
  assert.equal(sources.hasHighResCandidate, true)
  assert.equal(resolveCoverAttemptUrl(sources, 0), signedTosUrl)
  assert.equal(resolveCoverAttemptUrl(sources, 1), signedTosUrl, '首次重试直链不得追加任何查询参数破坏签名')
  assert.match(resolveCoverAttemptUrl(sources, 2), /^\/api\/workbench\?topicThumb=1&id=t1&t=1735350000000&retry=2$/)
  assert.match(resolveCoverAttemptUrl(sources, 3), /^\/api\/workbench\?topicThumb=1&id=t1&t=1735350000000&retry=3$/)

  // 4. 默认预加载挑选恰好 100 张有效封面（优先正式选题 + 最新周参考视频，跳过已删除与纯无图项）
  const mockPool = [
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `topic-${i}`,
      category: '选题',
      hasThumb: true,
      thumbUrl: `https://cdn.example.com/topic-${i}.jpg`,
      weekStart: '2026-12-22',
    })),
    ...Array.from({ length: 130 }, (_, i) => ({
      id: `ref-${i}`,
      category: '参考',
      hasThumb: true,
      thumbUrl: `https://cdn.example.com/ref-${i}.jpg`,
      weekStart: i < 60 ? '2026-12-22' : '2026-12-15',
    })),
    { id: 'deleted-1', category: '参考', deletedAt: '2026-12-27T00:00:00Z', hasThumb: true, thumbUrl: 'https://cdn.example.com/del.jpg' },
    { id: 'no-cover-1', category: '参考', hasThumb: false },
  ]
  const picked = selectPriorityCoverItems(mockPool)
  assert.equal(picked.length, DEFAULT_COVER_PRELOAD_COUNT)
  assert.equal(picked.length, 100)
  assert.equal(picked.filter(x => x.category === '选题').length, 12)
  assert.equal(picked.some(x => x.id === 'deleted-1' || x.id === 'no-cover-1'), false)

  // 5. 并发 6 路预加载器 + 瞬态失败自动切回退接口成功加载
  let currentInflight = 0
  let peakInflight = 0
  const requestedUrls = []
  const transientFailOnce = new Set(['https://cdn.example.com/topic-0.jpg'])
  const directAlwaysDead = new Set(['https://cdn.example.com/topic-1.jpg'])

  class FakeImage {
    set src(url) {
      this._src = url
      requestedUrls.push(url)
      currentInflight++
      if (currentInflight > peakInflight) peakInflight = currentInflight
      setTimeout(() => {
        currentInflight--
        if (transientFailOnce.has(url)) {
          transientFailOnce.delete(url)
          this.onerror?.()
          return
        }
        if (directAlwaysDead.has(url)) {
          this.onerror?.()
          return
        }
        this.onload?.()
      }, 4)
    }
  }

  const preloader = createTopicCoverPreloader({
    concurrency: 6,
    retryDelaysMs: [5, 8],
    ImageCtor: FakeImage,
  })
  const scheduled = preloader.preload(mockPool, { maxCount: 100 })
  assert.equal(scheduled, 100)
  await preloader.whenIdle()
  assert.ok(peakInflight <= 6, `并发峰值不应超过 6，实际 ${peakInflight}`)
  assert.equal(preloader.isLoaded(mockPool[0]), true, '首次失败的 topic-0 应在自动重试后加载成功')
  assert.equal(preloader.isLoaded(mockPool[1]), true, '直链失效的 topic-1 应在切回 /api/workbench?topicThumb=1 后加载成功')
  assert.equal(
    requestedUrls.some(u => u.includes('/api/workbench?topicThumb=1&id=topic-1') && u.includes('retry=2')),
    true,
    '直链连续失败后应自动切回工作台封面接口重试',
  )

  // 6. 红队回归（P0-3）：满并发在途时触发 cancelPending({ clearLoaded: true }) 切号，随后新账号 preload 绝不死锁，且旧在途回调绝不污染新账号缓存
  const pendingImgInstances = []
  class ManualFlushImage {
    set src(url) {
      this._src = url
      pendingImgInstances.push(this)
    }
  }
  const switchPreloader = createTopicCoverPreloader({
    concurrency: 2,
    retryDelaysMs: [5000],
    ImageCtor: ManualFlushImage,
  })
  const batchA = [
    { id: 'a-1', hasThumb: true, thumbUrl: 'https://cdn.example.com/a-1.jpg' },
    { id: 'a-2', hasThumb: true, thumbUrl: 'https://cdn.example.com/a-2.jpg' },
  ]
  const batchB = [
    { id: 'b-1', hasThumb: true, thumbUrl: 'https://cdn.example.com/b-1.jpg' },
    { id: 'b-2', hasThumb: true, thumbUrl: 'https://cdn.example.com/b-2.jpg' },
  ]
  assert.equal(switchPreloader.preload(batchA, { maxCount: 10, preserveOrder: true }), 2)
  assert.equal(pendingImgInstances.length, 2)
  const oldImgs = pendingImgInstances.splice(0)

  // 切号取消旧队列后立即提交新账号批次
  switchPreloader.cancelPending({ clearLoaded: true })
  await Promise.resolve()
  assert.equal(switchPreloader.preload(batchB, { maxCount: 10, preserveOrder: true }), 2)
  assert.equal(pendingImgInstances.length, 2, '取消后新批次必须立即启动，不得卡死在队列中')

  // 旧批次迟到的 onload 绝不污染新账号缓存
  for (const im of oldImgs) im.onload?.()
  assert.equal(switchPreloader.isLoaded(batchA[0]), false)

  for (const im of pendingImgInstances.splice(0)) im.onload?.()
  await switchPreloader.whenIdle()
  assert.equal(switchPreloader.isLoaded(batchB[0]), true)
  assert.equal(switchPreloader.isLoaded(batchB[1]), true)

  // 7. 红队回归（P1-4 & P0-1）：>32KB 合法内联封面不被截断、已落盘条目跳过防盗链外链直走本机缓存、伪造魔数头空缓冲不产出假预览
  const largeValidDataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(48000)
  assert.equal(isSafeInlineCoverDataUrl(largeValidDataUrl), true)
  const inline48kSources = resolveTopicCoverSources({ id: 'in48', hasThumb: false, thumbnail: largeValidDataUrl })
  assert.equal(inline48kSources.directSrc, largeValidDataUrl)
  assert.equal(inline48kSources.hasHighResCandidate, true)

  const cachedWithAntiHotlink = resolveTopicCoverSources({
    id: 'fav-1',
    hasThumb: true,
    thumbnail: 'https://sns-webpic-qc.xhscdn.com/abc!nc_n_webp_mw_1',
  })
  assert.equal(cachedWithAntiHotlink.directSrc, '', '已落盘但无 TOS 签名直链时不得优先请求防盗链平台外链')
  assert.match(cachedWithAntiHotlink.primarySrc, /^\/api\/workbench\?topicThumb=1&id=fav-1$/)

  const previewOnlySources = resolveTopicCoverSources({
    id: 'lqip-only',
    hasThumb: false,
    thumbPreview: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
  })
  assert.equal(previewOnlySources.hasCover, true)
  assert.equal(previewOnlySources.hasHighResCandidate, false, '仅有低清预览无落盘封面时不得标记高清候选防白打 404')

  const bogusJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(600)])
  const bogusMeta = await buildThumbPreviewMeta(bogusJpeg)
  assert.equal(bogusMeta.thumbPreview, '', '无合法帧头与像素的伪造 JPEG 严禁生成无效 thumbPreview')
})

test('服务端封面回执确认、48px 低清预览直出、比例识别与 healCovers 本地孤儿封面修复', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'vf-cover-pipeline-srv-'))
  const prevEnv = {
    WORKBENCH_DATA: process.env.WORKBENCH_DATA,
    VF_AUTOMATION_API_KEY: process.env.VF_AUTOMATION_API_KEY,
    VF_DISABLE_ASYNC_ENRICH: process.env.VF_DISABLE_ASYNC_ENRICH,
  }
  process.env.WORKBENCH_DATA = dataDir
  process.env.VF_AUTOMATION_API_KEY = 'vf-cover-pipeline-test-secret'
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'

  const { api } = await import('../server.mjs')
  const { closeDatabase } = await import('../db.mjs')
  const server = createServer((req, res) => api(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  let cookie = ''

  async function req(actionOrQuery, input = {}, useAutoKey = false) {
    if (actionOrQuery.startsWith('?')) {
      const r = await fetch(`${base}/api/workbench${actionOrQuery}`, {
        headers: cookie ? { Cookie: cookie } : {},
      })
      return { status: r.status, body: await r.json() }
    }
    const headers = { 'Content-Type': 'application/json' }
    if (useAutoKey) headers['X-VF-Automation-Key'] = 'vf-cover-pipeline-test-secret'
    else if (cookie) headers.Cookie = cookie
    const r = await fetch(`${base}/api/workbench`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: actionOrQuery, input }),
    })
    return { status: r.status, body: await r.json(), headers: r.headers }
  }

  try {
    const reg = await req('account.register', {
      name: '黄白',
      email: 'cover-pipeline@test.local',
      password: 'password123',
    })
    assert.equal(reg.status, 200)
    cookie = (reg.headers.get('set-cookie') || '').split(';')[0]

    const portraitJpg = await generateRealJpegBuffer(360, 480, '0xe11d48')
    const landscapeJpg = await generateRealJpegBuffer(640, 360, '0x0284c7')
    const portraitDataUrl = `data:image/jpeg;base64,${portraitJpg.toString('base64')}`
    const landscapeDataUrl = `data:image/jpeg;base64,${landscapeJpg.toString('base64')}`

    // 1. importWeeklyHot 带 includeCoverReceipts 返回明确落盘回执，并自动生成 <=4KB 的 thumbPreview 与准确 thumbAspect
    const imp = await req('topics.importWeeklyHot', {
      runId: 'cov-pipe-run-01',
      includeAddedKeys: true,
      includeCoverReceipts: true,
      items: [
        {
          platform: 'instagram',
          postId: 'CovPipeIg01',
          url: 'https://www.instagram.com/reel/CovPipeIg01/',
          title: '竖屏封面低清直出与落盘回执测试',
          author: 'ig_artist',
          likes: 52000,
          thumbnail: portraitDataUrl,
        },
        {
          platform: 'bilibili',
          postId: 'BV1covPipe02',
          url: 'https://www.bilibili.com/video/BV1covPipe02',
          title: '横屏封面比例预锁定测试',
          author: 'bili_creator',
          likes: 18000,
          thumbnail: landscapeDataUrl,
        },
        {
          platform: 'xiaohongshu',
          postId: '6b24aabbccddeeff00112233',
          url: 'https://www.xiaohongshu.com/explore/6b24aabbccddeeff00112233',
          title: '无 token 的每周高赞小红书缺图待补抓测试',
          author: 'xhs_creator',
          likes: 9600,
        },
      ],
    }, true)
    assert.equal(imp.status, 200)
    assert.equal(imp.body.added, 3)
    assert.equal(imp.body.savedCoverIds.length, 2)
    assert.deepEqual(
      new Set(imp.body.savedCoverPostIds),
      new Set(['instagram:CovPipeIg01', 'bilibili:BV1covPipe02']),
    )
    assert.deepEqual(imp.body.failedCoverIds, [])

    const list1 = (await req('?topics=1')).body.items
    const igCard = list1.find(x => x.sourcePostId === 'instagram:CovPipeIg01')
    const biliCard = list1.find(x => x.sourcePostId === 'bilibili:BV1covPipe02')
    const xhsNoTok = list1.find(x => x.sourcePostId === 'xiaohongshu:6b24aabbccddeeff00112233')

    assert.equal(igCard.hasThumb, true)
    assert.equal(igCard.thumbAspect, 'portrait')
    assert.ok(igCard.thumbPreview?.startsWith('data:image/jpeg;base64,'), '应自动生成低清直出预览 thumbPreview')
    assert.ok(igCard.thumbPreview.length < 6000, `低清预览体积应足够小，实际长度 ${igCard.thumbPreview.length}`)

    assert.equal(biliCard.hasThumb, true)
    assert.equal(biliCard.thumbAspect, 'landscape')
    assert.ok(biliCard.thumbPreview?.startsWith('data:image/jpeg;base64,'))

    // 2. 手动提交抖音收藏弹窗链接 user/self?modal_id=... 自动规范为 /video/<id> 并进入待补封面队列
    const addDy = await req('topics.add', {
      category: '参考',
      url: 'https://www.douyin.com/user/self?modal_id=7721222147373618097&showTab=favorite_collection',
      title: '抖音收藏弹窗链接封面补抓测试',
      recommendation: '开头节奏与画面转场非常值得参考',
    })
    assert.equal(addDy.status, 200)
    const dyAdded = addDy.body.items.find(x => x.id === addDy.body.collectedId)
    assert.equal(dyAdded.url, 'https://www.douyin.com/video/7721222147373618097')
    assert.equal(dyAdded.sourcePostId, 'douyin:7721222147373618097')

    // 3. listPendingEnrichment 同时纳入抖音条目与近期/高赞无 token 小红书缺封面条目
    const pendingRes = await req('topics.listPendingEnrichment', { onlyMissingCover: true, limit: 20 }, true)
    assert.equal(pendingRes.status, 200)
    const pendingPostIds = new Set(pendingRes.body.items.map(x => x.sourcePostId))
    assert.equal(pendingPostIds.has('douyin:7721222147373618097'), true)
    assert.equal(pendingPostIds.has('xiaohongshu:6b24aabbccddeeff00112233'), true)

    // 4. 模拟历史收藏同步遗留在磁盘 data/topic-thumbs/<id>.jpg 但 hasThumb 为空且无 thumbPreview 的孤儿封面，验证 topics.healCovers 一键修复
    await mkdir(join(dataDir, 'topic-thumbs'), { recursive: true })
    await writeFile(join(dataDir, 'topic-thumbs', `${xhsNoTok.id}.jpg`), portraitJpg)

    const healRes = await req('topics.healCovers', { limit: 50 }, true)
    assert.equal(healRes.status, 200)
    assert.ok(healRes.body.healedHasThumb >= 1)
    assert.ok(healRes.body.previewsGenerated >= 1)

    const list2 = (await req('?topics=1')).body.items
    const healedXhs = list2.find(x => x.id === xhsNoTok.id)
    assert.equal(healedXhs.hasThumb, true)
    assert.equal(healedXhs.thumbAspect, 'portrait')
    assert.ok(healedXhs.thumbPreview?.startsWith('data:image/jpeg;base64,'))

    // 5. applyBatchEnrichment 返回明确 savedCoverIds / savedCoverPostIds / unmatchedKeys，并对已存在封面的重传幂等返回确认回执
    const batchRes = await req('topics.applyBatchEnrichment', {
      includeCoverReceipts: true,
      items: [
        {
          id: dyAdded.id,
          sourcePostId: 'douyin:7721222147373618097',
          cover: portraitDataUrl,
        },
        {
          id: healedXhs.id,
          sourcePostId: healedXhs.sourcePostId,
          cover: portraitDataUrl,
          resolvedUrl: 'https://www.xiaohongshu.com/explore/6b24aabbccddeeff00112233?xsec_token=FreshRecoveredTok99&xsec_source=pc_search',
        },
        {
          sourcePostId: 'x:non_existent_post_99999',
          cover: portraitDataUrl,
        },
      ],
    }, true)
    assert.equal(batchRes.status, 200)
    assert.equal(batchRes.body.savedCoverIds.includes(dyAdded.id), true)
    assert.equal(batchRes.body.savedCoverIds.includes(healedXhs.id), true, '已有封面的重传请求也必须返回确认回执以便客户端移出重传队列')
    assert.equal(batchRes.body.unmatchedKeys?.includes('x:non_existent_post_99999'), true)

    const list3 = (await req('?topics=1')).body.items
    const updatedXhs = list3.find(x => x.id === healedXhs.id)
    assert.match(updatedXhs.resolvedUrl || '', /xsec_token=FreshRecoveredTok99/)

    // 6. 红队回归（P0-2）：严禁通过 applyBatchEnrichment 的 resolvedUrl 将卡片篡改为任意第三方钓鱼域名或其他作品链接
    await req('topics.applyBatchEnrichment', {
      items: [
        {
          id: healedXhs.id,
          sourcePostId: healedXhs.sourcePostId,
          resolvedUrl: 'https://evil.example.com/phishing-redirect',
        },
        {
          id: healedXhs.id,
          sourcePostId: healedXhs.sourcePostId,
          resolvedUrl: 'https://www.xiaohongshu.com/explore/ffffffffffffffffffffffff?xsec_token=OtherNoteToken',
        },
      ],
    }, true)
    const listAfterAttack = (await req('?topics=1')).body.items
    const safeXhs = listAfterAttack.find(x => x.id === healedXhs.id)
    assert.match(safeXhs.resolvedUrl || '', /6b24aabbccddeeff00112233\?xsec_token=FreshRecoveredTok99/)

    // 7. 红队回归（P1-1 & P2-3）：大量纯无图新条目绝不饿死较早的本地孤儿封面；悬空 hasThumb 自动纠偏使 remaining 收敛为 0
    await req('topics.importWeeklyHot', {
      runId: 'cov-pipe-run-starve-check',
      items: [
        {
          platform: 'x',
          postId: '1900000000000001001',
          url: 'https://x.com/u/status/1900000000000001001',
          title: '纯无图较新条目一',
          author: 'u1',
          likes: 5000,
        },
        {
          platform: 'x',
          postId: '1900000000000001002',
          url: 'https://x.com/u/status/1900000000000001002',
          title: '纯无图较新条目二',
          author: 'u2',
          likes: 6000,
        },
      ],
    }, true)
    // 给较早入库的 dyAdded 清除内存标志但留本地文件测试小 limit=1 仍精确优先命中真实孤儿文件且收敛到 remaining=0
    const healSmallLimit = await req('topics.healCovers', { limit: 1 }, true)
    assert.equal(healSmallLimit.status, 200)
    assert.equal(healSmallLimit.body.remaining, 0)

    // 8. 红队回归（Round 2 P2-1）：本地磁盘存在损坏非图片孤儿 .jpg 文件时自动清理损坏文件并使 remaining 严格收敛为 0
    const corruptTarget = listAfterAttack.find(x => !x.hasThumb) || listAfterAttack[0]
    const corruptItemRes = await req('topics.add', {
      category: '参考',
      url: 'https://x.com/demo_corrupt/status/1900000000000009999',
      title: '损坏本地孤儿封面收敛测试',
      recommendation: '用于验证损坏本地 jpg 自动清理收敛',
    })
    assert.equal(corruptItemRes.status, 200)
    const corruptId = corruptItemRes.body.collectedId
    await writeFile(join(dataDir, 'topic-thumbs', `${corruptId}.jpg`), Buffer.from('not-an-image-at-all'))
    const healCorrupt1 = await req('topics.healCovers', { limit: 50 }, true)
    assert.equal(healCorrupt1.status, 200)
    assert.equal(healCorrupt1.body.remaining, 0, '损坏的孤儿本地封面应被安全清理，remaining 必须收敛为 0')
    assert.ok(corruptTarget)
  } finally {
    await new Promise(resolve => server.close(resolve))
    closeDatabase(dataDir)
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  }
})

test('Python 抓取端抖音封面注入、大图多级压缩防丢图与本地持久化封面持续重传队列', async () => {
  const tmpQueueDir = await mkdtemp(join(tmpdir(), 'vf-py-cover-queue-'))
  const queueFile = join(tmpQueueDir, 'pending-cover-uploads.json')
  try {
    const pyScript = `
import base64
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, 'scripts'))})
os.environ["VF_PENDING_COVER_QUEUE_PATH"] = ${JSON.stringify(queueFile)}

import egolite_keyword_search as eks
import vf_macmini_scraper as sc
import vf_overseas_collector as oc
import vf_topic_ai_analyzer as az

# 1. 验证 egolite_keyword_search.py 原生包含小红书与抖音 cover_url 提取，且旧版脚本走结构化注入也能自动补上抖音 cover_url
assert "extractDyCardCover" in eks.EGO_STEP_JS
assert "cover_url" in eks.EGO_STEP_JS
legacy_dy_js = 'const cards = list.map(a => { return { url: a.href.split("?")[0], title, author, likes_label, published_label }; });'
patched_dy_js = sc._enforce_structural_search_risk_guards(legacy_dy_js)
assert "cover_url" in patched_dy_js, patched_dy_js

# 2. 验证抖音 modal_id 规范化
assert az.normalize_douyin_modal_url("https://www.douyin.com/user/self?modal_id=7721222147373618097&showTab=favorite_collection") == "https://www.douyin.com/video/7721222147373618097"
norm_item = sc.normalize_scraped_item({
    "platform": "douyin",
    "url": "https://www.douyin.com/user/self?modal_id=7721222147373618097",
    "title": "抖音弹窗作品",
    "author": "测试作者",
    "likes": 8800,
    "_skip_cover_inline": True,
}, "AI视频")
assert norm_item["url"] == "https://www.douyin.com/video/7721222147373618097"
assert norm_item["sourcePostId"] == "douyin:7721222147373618097"

# 3. 验证高细节大图（单次 480px q62 可能超体积或复杂格式）通过多级阶梯压缩稳定产出 <=135KB DataURL，绝不丢图变空字符串
with tempfile.TemporaryDirectory() as td:
    noisy_png = Path(td) / "noisy.png"
    ffmpeg_bin = az.resolve_ffmpeg_bin()
    if ffmpeg_bin:
        subprocess.run(
            [ffmpeg_bin, "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x960:rate=1", "-frames:v", "1", str(noisy_png)],
            check=True,
            timeout=10,
        )
        raw_bytes = noisy_png.read_bytes()
        d_url = az.compress_image_bytes_to_jpeg_data_url(raw_bytes, max_dim=540, quality=68, max_bytes=45_000)
        assert d_url.startswith("data:image/jpeg;base64,"), "阶梯降维压缩必须在严格体积上限下依然产出有效封面"
        raw_out = base64.b64decode(d_url.split(";base64,", 1)[1])
        assert 300 <= len(raw_out) <= 45_000, len(raw_out)

# 4. 验证持久化封面重传队列：入库异常 / 回执未确认 -> 自动落盘入队 -> 后续轮询持续重传 -> 服务端确认后自动清空队列
sample_cov = "data:image/jpeg;base64," + base64.b64encode(b"\\xff\\xd8\\xff\\xe0" + b"\\x00" * 400).decode("ascii")

call_count = 0
def flaky_post(base_url, api_key, action, payload, timeout_s=45):
    global call_count
    call_count += 1
    if call_count == 1:
        raise RuntimeError("HTTP 502 Bad Gateway")
    if call_count == 2:
        # 模拟服务端仅确认了第 1 张，第 2 张 TOS 写入瞬断未确认
        return {
            "ok": True,
            "updated": 1,
            "coversSaved": 1,
            "savedCoverIds": ["id-cov-1"],
            "savedCoverPostIds": ["x:1001"],
            "failedCoverIds": ["id-cov-2"],
            "failedCoverPostIds": ["x:1002"],
        }
    return {
        "ok": True,
        "updated": 1,
        "coversSaved": 1,
        "savedCoverIds": ["id-cov-2"],
        "savedCoverPostIds": ["x:1002"],
        "failedCoverIds": [],
        "failedCoverPostIds": [],
    }

orig_post = az._post_workbench_https
az._post_workbench_https = flaky_post
try:
    batch = [
        {"id": "id-cov-1", "sourcePostId": "x:1001", "cover": sample_cov},
        {"id": "id-cov-2", "sourcePostId": "x:1002", "cover": sample_cov},
    ]
    # 第 1 次提交抛 502，2 张封面全部持久化落盘
    failed_once = False
    try:
        az._submit_backfill_batch_with_cover_retry("https://127.0.0.1:4173", "k", batch, log_fn=lambda *a: None)
    except RuntimeError:
        failed_once = True
    assert failed_once is True
    q1 = az.load_pending_cover_uploads()
    assert set(q1.keys()) == {"x:1001", "x:1002"}, q1

    # 第 2 次 flush：x:1001 确认移出队列，x:1002 未确认保留在队列并递增 attempts
    r1 = az.flush_pending_cover_uploads("https://127.0.0.1:4173", "k", ignore_backoff=True, log_fn=lambda *a: None)
    assert r1 == {"due": 2, "confirmed": 1, "remaining": 1}, r1
    q2 = az.load_pending_cover_uploads()
    assert set(q2.keys()) == {"x:1002"}, q2
    assert q2["x:1002"]["attempts"] >= 1

    # 第 3 次 flush：x:1002 成功确认，队列彻底清空
    r2 = az.flush_pending_cover_uploads("https://127.0.0.1:4173", "k", ignore_backoff=True, log_fn=lambda *a: None)
    assert r2 == {"due": 1, "confirmed": 1, "remaining": 0}, r2
    assert az.has_pending_cover_uploads() is False

    # 5. 红队回归（P1-2、P1-3、P2-1）：备号名 xhs-backup 准确、仅含未知 URL 无 ID 记录拒绝入队、Ego 风控触发 0 重试立即熔断同平台后续条目
    assert az.enqueue_pending_cover_uploads([{"url": "https://unknown.example.com/no-id", "cover": sample_cov}]) == 0
    assert az.enqueue_pending_cover_uploads([{"url": "https://x.com/demo/status/1888777666555", "cover": sample_cov}]) == 1
    q_url_extracted = az.load_pending_cover_uploads()
    assert "x:1888777666555" in q_url_extracted
finally:
    az._post_workbench_https = orig_post

with tempfile.TemporaryDirectory() as runs_td:
    xhs_st_path = Path(runs_td) / ".vf-xhs-accounts-state.json"
    plat_st_path = Path(runs_td) / ".vf-platform-accounts-state.json"
    os.environ["VF_XHS_SLOT_STATE_FILE"] = str(xhs_st_path)
    os.environ["VF_PLATFORM_STATE_FILE"] = str(plat_st_path)

    # 验证与 vf-macmini-worker.py / vf_macmini_scraper.py 完全一致的 {"slots": {...}} 结构与状态文件路径联动
    xhs_st_path.write_text(json.dumps({"slots": {"default": {"status": "blocked"}, "xhs-backup": {"status": "ok"}}}), encoding="utf-8")
    healthy_ok, backup_srv = az._is_platform_healthy_for_ego_recovery("xiaohongshu")
    assert healthy_ok is True and backup_srv == "xhs-backup", (healthy_ok, backup_srv)

    # 双槽均 blocked 时必须拒绝访问
    xhs_st_path.write_text(json.dumps({"slots": {"default": {"status": "blocked"}, "xhs-backup": {"status": "pending_verify"}}}), encoding="utf-8")
    assert az._is_platform_healthy_for_ego_recovery("xiaohongshu") == (False, "")

    # 验证 _record_ego_recovery_blocked 写入真实 {"slots": {...}} 结构并剥离旧自动恢复字段，同时抖音写入 VF_PLATFORM_STATE_FILE
    xhs_st_path.write_text(json.dumps({"slots": {"default": {"status": "ok", "autoRecovered": True, "recoveredAt": "2026-12-20"}}}), encoding="utf-8")
    az._record_ego_recovery_blocked("xiaohongshu", "default", "测试风控拦截")
    saved_xhs = json.loads(xhs_st_path.read_text(encoding="utf-8"))
    assert saved_xhs["slots"]["default"]["status"] == "blocked", saved_xhs
    assert "autoRecovered" not in saved_xhs["slots"]["default"], saved_xhs
    assert az._is_platform_healthy_for_ego_recovery("xiaohongshu")[0] is True  # 自动切换到未封锁的 xhs-backup
    assert az._is_platform_healthy_for_ego_recovery("xiaohongshu")[1] == "xhs-backup"

    plat_st_path.write_text(json.dumps({"douyin": {"status": "ok", "verifiedAt": "2026-12-20"}}), encoding="utf-8")
    az._record_ego_recovery_blocked("douyin", "default", "抖音滑块拦截")
    saved_plat = json.loads(plat_st_path.read_text(encoding="utf-8"))
    assert saved_plat["douyin"]["status"] == "blocked" and "verifiedAt" not in saved_plat["douyin"], saved_plat
    assert az._is_platform_healthy_for_ego_recovery("douyin") == (False, "")

    # 模拟第 1 条小红书补抓触发风控 blocked，验证 run_backfill_once 立即 0 重试熔断第 2、3 条小红书补抓
    ego_attempted_ids = []
    orig_ego = az.recover_cover_via_egolite
    orig_post2 = az._post_workbench_https
    orig_ext = az.extract_media_cover_and_frames
    def fake_ego_block(it, **kw):
        ego_attempted_ids.append(it["id"])
        return {"blocked": True, "platform": "xiaohongshu"}
    def fake_wb_block(base_url, api_key, action, payload, timeout_s=45):
        if action == "topics.listPendingEnrichment":
            return {
                "ok": True,
                "totalPending": 3,
                "items": [
                    {"id": "xhs-b1", "platform": "xiaohongshu", "sourcePostId": "xiaohongshu:111111111111111111111111", "url": "https://www.xiaohongshu.com/explore/111111111111111111111111", "title": "测试一", "needCover": True, "needSummary": False, "needChineseTitle": False},
                    {"id": "xhs-b2", "platform": "xiaohongshu", "sourcePostId": "xiaohongshu:222222222222222222222222", "url": "https://www.xiaohongshu.com/explore/222222222222222222222222", "title": "测试二", "needCover": True, "needSummary": False, "needChineseTitle": False},
                    {"id": "xhs-b3", "platform": "xiaohongshu", "sourcePostId": "xiaohongshu:333333333333333333333333", "url": "https://www.xiaohongshu.com/explore/333333333333333333333333", "title": "测试三", "needCover": True, "needSummary": False, "needChineseTitle": False},
                ],
            }
        return {"ok": True, "updated": 0}
    az.recover_cover_via_egolite = fake_ego_block
    az._post_workbench_https = fake_wb_block
    az.extract_media_cover_and_frames = lambda **kw: {"coverDataUrl": "", "framesBase64": [], "duration": None, "fetchedTitle": "", "fetchedDescription": "", "fetchedAuthor": ""}
    try:
        os.environ["VF_PENDING_COVER_QUEUE_PATH"] = str(Path(runs_td) / "empty-q.json")
        az.run_backfill_once("https://127.0.0.1:4173", "k", limit=10, allow_ego_cover_recovery=True, max_ego_recoveries=3, log_fn=lambda *a: None)
        assert ego_attempted_ids == ["xhs-b1"], f"风控后必须 0 重试熔断同平台后续调用，实际调用: {ego_attempted_ids}"
    finally:
        az.recover_cover_via_egolite = orig_ego
        az._post_workbench_https = orig_post2
        az.extract_media_cover_and_frames = orig_ext
        os.environ.pop("VF_XHS_SLOT_STATE_FILE", None)
        os.environ.pop("VF_PLATFORM_STATE_FILE", None)

with tempfile.TemporaryDirectory() as kb_td:
    kb_root = Path(kb_td) / "kb"
    (kb_root / "covers").mkdir(parents=True)
    (kb_root / "data").mkdir(parents=True)
    outside_secret = Path(kb_td) / "outside.jpg"
    valid_jpeg_bytes = b"\\xff\\xd8\\xff\\xe0" + b"\\x00" * 512
    outside_secret.write_bytes(valid_jpeg_bytes)

    # 准备合法的 app_<id>.jpg 与 web_<postId>.jpg，以及尝试目录穿越的恶意条目
    ffmpeg_bin = az.resolve_ffmpeg_bin()
    if ffmpeg_bin:
        subprocess.run(
            [ffmpeg_bin, "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=0x16a34a:s=320x240", "-frames:v", "1", str(kb_root / "covers" / "app_uuid_local_1.jpg")],
            check=True,
            timeout=10,
        )
        subprocess.run(
            [ffmpeg_bin, "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=0x2563eb:s=240x360", "-frames:v", "1", str(kb_root / "covers" / "web_ig_local_2.jpg")],
            check=True,
            timeout=10,
        )
        (kb_root / "data" / "reference_library.json").write_text(
            json.dumps([
                {"id": "instagram:LocalArch02", "cover_path": "covers/web_ig_local_2.jpg"},
                {"id": "x:TraversalAttack", "cover_path": "../outside.jpg"},
                {"id": "x:AbsoluteAttack", "cover_path": str(outside_secret)},
            ]),
            encoding="utf-8",
        )
        # 软链名伪装为 .jpg 但实际指向内部 .json 文件，解析后后缀必须被拒绝
        os.symlink(str(kb_root / "data" / "reference_library.json"), str(kb_root / "covers" / "app_jsonlink.jpg"))
        kb_map = az.load_kb_local_covers(str(kb_root))
        assert "id:uuid_local_1" in kb_map, kb_map
        assert "instagram:LocalArch02" in kb_map, kb_map
        assert "id:jsonlink" not in kb_map, "软链指向非图片后缀文件必须被拦截"
        assert "x:TraversalAttack" not in kb_map, "严禁读取 kb_root_dir 之外的相对路径文件"
        assert "x:AbsoluteAttack" not in kb_map, "严禁读取 kb_root_dir 之外的绝对路径文件"

        # 验证 analyze_single_topic_item 在同时带有旧外链 thumbnail 与新注入 data:image/ cover 时优先采用 data:image/ cover
        ext_seen_cov = []
        orig_ext_prio = az.extract_media_cover_and_frames
        def spy_extract(**kw):
            ext_seen_cov.append(kw.get("existing_cover"))
            return {"coverDataUrl": kw.get("existing_cover") or "", "framesBase64": [], "duration": None, "fetchedTitle": "", "fetchedDescription": "", "fetchedAuthor": ""}
        az.extract_media_cover_and_frames = spy_extract
        try:
            az.analyze_single_topic_item(
                {"id": "prio1", "platform": "instagram", "url": "https://www.instagram.com/reel/P1/", "thumbnail": "https://expired.cdn.example.com/403.jpg", "cover": sample_cov},
                need_cover=True,
                need_summary=False,
                need_chinese_title=False,
            )
            assert ext_seen_cov == [sample_cov], ext_seen_cov
        finally:
            az.extract_media_cover_and_frames = orig_ext_prio

        # 验证 run_backfill_once(..., kb_root_dir=..., only_missing_cover=True) 零网络毫秒级恢复本机归档封面（即便原条目 needSummary=True 也不调用远端下载或 Gemini）
        submitted_batches = []
        orig_post3 = az._post_workbench_https
        orig_ext3 = az.extract_media_cover_and_frames
        def forbid_extract(**kw):
            raise AssertionError("命中本机归档封面的条目绝不应触发远端媒体拉取")
        def fake_wb_kb(base_url, api_key, action, payload, timeout_s=45):
            if action == "topics.listPendingEnrichment":
                assert payload.get("onlyMissingCover") is True
                assert payload.get("maxAttempts") == 6
                return {
                    "ok": True,
                    "totalPending": 2,
                    "items": [
                        {"id": "uuid_local_1", "platform": "xiaohongshu", "sourcePostId": "xiaohongshu:dead0001", "title": "旧归档作品一", "needCover": True, "needSummary": True, "needChineseTitle": False},
                        {"id": "uuid_other_2", "platform": "instagram", "sourcePostId": "instagram:LocalArch02", "title": "English archive title", "needCover": True, "needSummary": True, "needChineseTitle": True},
                    ],
                }
            if action == "topics.applyBatchEnrichment":
                submitted_batches.extend(payload.get("items") or [])
                return {
                    "ok": True,
                    "updated": len(payload.get("items") or []),
                    "coversSaved": len(payload.get("items") or []),
                    "savedCoverIds": [r["id"] for r in (payload.get("items") or [])],
                    "savedCoverPostIds": [r["sourcePostId"] for r in (payload.get("items") or [])],
                    "failedCoverIds": [],
                    "failedCoverPostIds": [],
                }
            return {"ok": True}
        az._post_workbench_https = fake_wb_kb
        az.extract_media_cover_and_frames = forbid_extract
        try:
            res_kb = az.run_backfill_once(
                "https://127.0.0.1:4173",
                "k",
                limit=10,
                kb_root_dir=str(kb_root),
                max_attempts=6,
                only_missing_cover=True,
                log_fn=lambda *a: None,
            )
            assert res_kb["updated"] == 2 and len(submitted_batches) == 2, (res_kb, submitted_batches)
            assert all(str(r.get("cover") or "").startswith("data:image/jpeg;base64,") for r in submitted_batches)
        finally:
            az._post_workbench_https = orig_post3
            az.extract_media_cover_and_frames = orig_ext3

print("PY_COVER_PIPELINE_OK")
`
    const { stdout } = await runFile('python3', ['-c', pyScript], {
      cwd: REPO_ROOT,
      timeout: 25000,
      env: {
        ...process.env,
        PATH: ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', process.env.PATH || ''].join(':'),
      },
    })
    assert.match(stdout, /PY_COVER_PIPELINE_OK/)
  } finally {
    await rm(tmpQueueDir, { recursive: true, force: true }).catch(() => {})
  }
})

test('TOS 远端临时目录防误删熔断、百图大面积误删拦截与桶内 404 幽灵封面索引自动对账清理', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'vf-tos-ghost-reconcile-'))
  const objects = new Map()
  let deleteCalls = 0
  let listCalls = 0
  let failList503 = false
  let failGet503 = false

  const mockTos = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const pathParts = u.pathname.replace(/^\/+/, '').split('/')
    const key = pathParts.slice(1).join('/') // strip bucket prefix in path-style

    if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
      listCalls++
      if (failList503) {
        res.writeHead(503, { 'Content-Type': 'application/xml' })
        res.end('<Error><Code>ServiceUnavailable</Code></Error>')
        return
      }
      const prefix = u.searchParams.get('prefix') || ''
      const maxKeys = Math.max(1, Number(u.searchParams.get('max-keys') || 1000))
      const matched = [...objects.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, maxKeys)
      const contentsXml = matched.map(([k, buf]) => (
        `<Contents><Key>${k}</Key><LastModified>2026-12-28T00:00:00.000Z</LastModified><Size>${buf.length}</Size></Contents>`
      )).join('')
      const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>${matched.length}</KeyCount>${contentsXml}</ListBucketResult>`
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(xml)
      return
    }
    if (req.method === 'PUT') {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        objects.set(key, Buffer.concat(chunks))
        res.writeHead(200, { ETag: '"mock-etag"' })
        res.end()
      })
      return
    }
    if (req.method === 'HEAD') {
      const buf = objects.get(key)
      if (!buf) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg', ETag: '"mock-etag"' })
      res.end()
      return
    }
    if (req.method === 'GET') {
      if (failGet503) {
        res.writeHead(503, { 'Content-Type': 'application/xml' })
        res.end('<Error><Code>ServiceUnavailable</Code></Error>')
        return
      }
      const buf = objects.get(key)
      if (!buf) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'image/jpeg', ETag: '"mock-etag"' })
      res.end(buf)
      return
    }
    if (req.method === 'DELETE') {
      deleteCalls++
      objects.delete(key)
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(resolve => mockTos.listen(0, '127.0.0.1', resolve))
  const tosPort = mockTos.address().port
  const localTosEndpoint = `http://127.0.0.1:${tosPort}`

  const prevEnv = {
    WORKBENCH_DATA: process.env.WORKBENCH_DATA,
    VF_AUTOMATION_API_KEY: process.env.VF_AUTOMATION_API_KEY,
    VF_DISABLE_ASYNC_ENRICH: process.env.VF_DISABLE_ASYNC_ENRICH,
    VOLC_TOS_BUCKET: process.env.VOLC_TOS_BUCKET,
    VOLC_TOS_ACCESS_KEY_ID: process.env.VOLC_TOS_ACCESS_KEY_ID,
    VOLC_TOS_SECRET_ACCESS_KEY: process.env.VOLC_TOS_SECRET_ACCESS_KEY,
    VOLC_TOS_PUBLIC_ENDPOINT: process.env.VOLC_TOS_PUBLIC_ENDPOINT,
    VOLC_TOS_INTERNAL_ENDPOINT: process.env.VOLC_TOS_INTERNAL_ENDPOINT,
    VOLC_TOS_FORCE_PATH_STYLE: process.env.VOLC_TOS_FORCE_PATH_STYLE,
  }

  process.env.WORKBENCH_DATA = dataDir
  process.env.VF_AUTOMATION_API_KEY = 'ghost-tos-api-key'
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  process.env.VOLC_TOS_BUCKET = 'vf-test-bucket'
  process.env.VOLC_TOS_ACCESS_KEY_ID = 'test-ak'
  process.env.VOLC_TOS_SECRET_ACCESS_KEY = 'test-sk'
  process.env.VOLC_TOS_FORCE_PATH_STYLE = '1'

  const { closeDatabase, getIndexedTopicThumbKey } = await import('../db.mjs')
  const { cleanupOrphanTopicThumbs } = await import('../topic-parser.mjs')
  const { api } = await import('../server.mjs')

  let appServer = null
  try {
    // 1) 当未显式配置本地回环 endpoint（即默认指向火山云线上 endpoint）且 WORKBENCH_DATA 位于临时目录时，必须 100% 拦截远端清理（0 次请求）
    delete process.env.VOLC_TOS_PUBLIC_ENDPOINT
    delete process.env.VOLC_TOS_INTERNAL_ENDPOINT
    const origFetch = globalThis.fetch
    let remoteFetchAttempted = 0
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('volces.com')) {
        remoteFetchAttempted++
        throw new Error('绝不允许从临时测试目录访问线上火山云 TOS')
      }
      return origFetch(url, opts)
    }
    try {
      const blockedRes = await cleanupOrphanTopicThumbs(new Set(['only-one']), { detailed: true })
      assert.equal(remoteFetchAttempted, 0, '临时数据目录下不得向线上默认火山云 TOS 发起任何列举或删除请求')
      assert.equal(blockedRes.cleanedCount, 0)
    } finally {
      globalThis.fetch = origFetch
    }

    // 2) 切换到本机回环 mock TOS：当桶内 >=100 张封面而 keep 仅 2 条时，自动触发大面积误删熔断（0 次 DELETE）
    process.env.VOLC_TOS_PUBLIC_ENDPOINT = localTosEndpoint
    process.env.VOLC_TOS_INTERNAL_ENDPOINT = localTosEndpoint
    const sampleJpg = await generateRealJpegBuffer(320, 240, '0x0ea5e9')
    for (let i = 0; i < 120; i++) {
      objects.set(`topic-media/thumbs/bulk-${i}.jpg`, sampleJpg)
    }
    const massBlocked = await cleanupOrphanTopicThumbs(new Set(['bulk-0', 'bulk-1']), { detailed: true })
    assert.equal(deleteCalls, 0, '百图以上且保留集过小时必须熔断大面积删除')
    assert.equal(objects.size, 120)
    assert.ok(massBlocked.errors.some(e => e.includes('安全熔断')))
    objects.clear()

    // 3) 启动真实服务：入库 2 条带封面视频到 TOS，然后模拟其中 1 条在 TOS 桶内被外部误删（幽灵索引），验证 healCovers 自动对账纠偏并重新进入待补封面队列
    appServer = createServer((req, res) => api(req, res))
    await new Promise(resolve => appServer.listen(0, '127.0.0.1', resolve))
    const appPort = appServer.address().port
    const apiReq = async (action, input = {}) => {
      const r = await fetch(`http://127.0.0.1:${appPort}/api/workbench`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'ghost-tos-api-key' },
        body: JSON.stringify({ action, input }),
      })
      return { status: r.status, body: await r.json() }
    }

    const jpgDataUrl = `data:image/jpeg;base64,${sampleJpg.toString('base64')}`
    const imp = await apiReq('topics.importWeeklyHot', {
      runId: 'tos-ghost-run-1',
      includeCoverReceipts: true,
      items: [
        {
          platform: 'instagram',
          postId: 'RealInTos01',
          url: 'https://www.instagram.com/reel/RealInTos01/',
          title: '桶内真实存在的封面卡片',
          author: 'a1',
          likes: 30000,
          thumbnail: jpgDataUrl,
        },
        {
          platform: 'instagram',
          postId: 'Ghost404InTos02',
          url: 'https://www.instagram.com/reel/Ghost404InTos02/',
          title: '桶内被误删但本地索引残留的幽灵封面卡片',
          author: 'a2',
          likes: 45000,
          thumbnail: jpgDataUrl,
        },
      ],
    })
    assert.equal(imp.status, 200)
    assert.equal(imp.body.savedCoverIds.length, 2)
    assert.equal(objects.size, 2)

    const [id1, id2] = imp.body.savedCoverIds
    const ghostId = objects.has(`topic-media/thumbs/${id2}.jpg`) ? id2 : id1
    // 模拟 TOS 桶中该对象丢失，但 SQLite media_objects 与 topics.json 仍记录 hasThumb=true
    objects.delete(`topic-media/thumbs/${ghostId}.jpg`)
    assert.equal(getIndexedTopicThumbKey(ghostId), `topic-media/thumbs/${ghostId}.jpg`)

    const healGhost = await apiReq('topics.healCovers', { limit: 50 })
    assert.equal(healGhost.status, 200)
    assert.equal(healGhost.body.clearedGhostThumbs, 1, '应精确识别并清理 1 条 TOS 桶内 404 的幽灵封面标记')
    assert.equal(healGhost.body.remaining, 0)
    assert.equal(getIndexedTopicThumbKey(ghostId), '', 'SQLite media_objects 中的过期幽灵索引必须同步清除')

    const pendingAfterHeal = await apiReq('topics.listPendingEnrichment', { onlyMissingCover: true, limit: 20 })
    assert.equal(pendingAfterHeal.status, 200)
    assert.equal(
      pendingAfterHeal.body.items.some(x => x.id === ghostId && x.needCover === true),
      true,
      '清理幽灵标记后该条目必须立即进入待补封面队列',
    )
    assert.ok(listCalls >= 1)

    // 4) 红队回归（Round 4 P1-1）：桶内实际已有 topic-media/thumbs/<id>.jpg 但 topics.json 中 hasThumb=false、缺 thumbKey 时，healCovers 一轮修复并收敛 remaining=0
    const unflaggedImp = await apiReq('topics.importWeeklyHot', {
      runId: 'tos-unflagged-run-2',
      includeAddedKeys: true,
      items: [
        {
          platform: 'x',
          postId: '1999888777666555001',
          url: 'https://x.com/u/status/1999888777666555001',
          title: '桶内已存在对象但数据库漏标 hasThumb 的卡片',
          author: 'u_unflag',
          likes: 12000,
        },
        {
          platform: 'x',
          postId: '1999888777666555002',
          url: 'https://x.com/u/status/1999888777666555002',
          title: '网络 503 瞬断防误清测试卡片',
          author: 'u_503',
          likes: 15000,
        },
      ],
    })
    assert.equal(unflaggedImp.status, 200)
    const { readJson, writeJson } = await import('../storage.mjs')
    const snap1 = await readJson('topics.json', { items: [] })
    const unflaggedRow = snap1.data.items.find(x => x.sourcePostId === 'x:1999888777666555001')
    const transientRow = snap1.data.items.find(x => x.sourcePostId === 'x:1999888777666555002')
    assert.ok(unflaggedRow && transientRow)

    // 直接往 TOS 桶写入两张真实图片（不走 saveFavoriteCover，因此不在内存 recentSavedThumbBytes 缓存中）
    objects.set(`topic-media/thumbs/${unflaggedRow.id}.jpg`, sampleJpg)
    objects.set(`topic-media/thumbs/${transientRow.id}.jpg`, sampleJpg)
    // 让 transientRow 处于“冷启动已有 hasThumb/thumbKey，但尚无 thumbPreview 待补生成”的真实线上状态
    transientRow.hasThumb = true
    transientRow.thumbKey = `topic-media/thumbs/${transientRow.id}.jpg`
    delete transientRow.thumbPreview
    delete transientRow.thumbAspect
    snap1.data.revision = (snap1.data.revision || 0) + 1
    await writeJson('topics.json', snap1.data, snap1.etag)

    // 5) 红队回归（Round 4 P0-1 Attack 1）：list 503 + get 503 时绝不能误清桶内真实存在的正常封面
    failList503 = true
    failGet503 = true
    const healDuring503All = await apiReq('topics.healCovers', { limit: 50 })
    assert.equal(healDuring503All.status, 200)
    assert.equal(healDuring503All.body.clearedGhostThumbs, 0, 'list+get 同时 503 时严禁误清任何正常封面')
    const afterAttack1 = (await readJson('topics.json', { items: [] })).data.items.find(x => x.id === transientRow.id)
    assert.equal(afterAttack1.hasThumb, true)
    assert.equal(afterAttack1.thumbKey, `topic-media/thumbs/${transientRow.id}.jpg`)

    // 6) 红队回归（Round 4 P0-1 Attack 2）：list 200 权威证实对象在桶内、仅 get 503 时同样绝不能误清，且能直接基于权威列举补回漏标的 hasThumb
    failList503 = false
    failGet503 = true
    const healDuringGet503 = await apiReq('topics.healCovers', { limit: 50 })
    assert.equal(healDuringGet503.status, 200)
    assert.equal(healDuringGet503.body.clearedGhostThumbs, 0, 'list 200 确认在桶内而 get 503 时严禁推翻权威存在性误清封面')
    assert.equal(healDuringGet503.body.healedHasThumb, 1, '权威列举已证实存在时可立即修复 hasThumb 标记')
    const afterAttack2 = (await readJson('topics.json', { items: [] })).data.items.find(x => x.id === transientRow.id)
    assert.equal(afterAttack2.hasThumb, true)
    assert.equal(afterAttack2.thumbKey, `topic-media/thumbs/${transientRow.id}.jpg`)

    // 7) 恢复 TOS 正常读取（并再新增一条桶内已有图但漏标 hasThumb 的卡片验证单轮一步到位）：全部生成 thumbPreview 且 remaining 严格收敛为 0
    const unflaggedImp2 = await apiReq('topics.importWeeklyHot', {
      runId: 'tos-unflagged-run-3',
      items: [
        {
          platform: 'x',
          postId: '1999888777666555003',
          url: 'https://x.com/u/status/1999888777666555003',
          title: '单轮一步到位修复测试卡片',
          author: 'u_oneshot',
          likes: 18000,
        },
      ],
    })
    assert.equal(unflaggedImp2.status, 200)
    const unflaggedRow2 = (await readJson('topics.json', { items: [] })).data.items.find(x => x.sourcePostId === 'x:1999888777666555003')
    objects.set(`topic-media/thumbs/${unflaggedRow2.id}.jpg`, sampleJpg)

    failGet503 = false
    const healRecovered = await apiReq('topics.healCovers', { limit: 50 })
    assert.equal(healRecovered.status, 200)
    assert.equal(healRecovered.body.clearedGhostThumbs, 0)
    assert.equal(healRecovered.body.healedHasThumb, 1, '桶内已有对象但漏标 hasThumb 的卡片必须单轮修复')
    assert.equal(healRecovered.body.previewsGenerated, 3)
    assert.equal(healRecovered.body.remaining, 0, '修复后 remaining 必须严格归零，不得死循环')
    const afterHealAll = (await readJson('topics.json', { items: [] })).data.items
    const healedUnflagged = afterHealAll.find(x => x.id === unflaggedRow.id)
    const healedUnflagged2 = afterHealAll.find(x => x.id === unflaggedRow2.id)
    const healedTransient = afterHealAll.find(x => x.id === transientRow.id)
    assert.equal(healedUnflagged.hasThumb, true)
    assert.equal(healedUnflagged.thumbKey, `topic-media/thumbs/${unflaggedRow.id}.jpg`)
    assert.ok(healedUnflagged.thumbPreview?.startsWith('data:image/jpeg;base64,'))
    assert.equal(getIndexedTopicThumbKey(unflaggedRow.id), `topic-media/thumbs/${unflaggedRow.id}.jpg`)
    assert.equal(healedUnflagged2.hasThumb, true)
    assert.ok(healedUnflagged2.thumbPreview?.startsWith('data:image/jpeg;base64,'))
    assert.equal(getIndexedTopicThumbKey(unflaggedRow2.id), `topic-media/thumbs/${unflaggedRow2.id}.jpg`)
    assert.ok(healedTransient.thumbPreview?.startsWith('data:image/jpeg;base64,'))
  } finally {
    if (appServer) await new Promise(resolve => appServer.close(resolve))
    await new Promise(resolve => mockTos.close(resolve))
    closeDatabase(dataDir)
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  }
})
