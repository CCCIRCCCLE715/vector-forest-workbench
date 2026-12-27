// Run on macOS from the repo root with node --test tests/browser/topics-card-ux-cleanup.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'
import {
  TOPIC_TYPE_TAGS,
  displayCardTypeTags,
  humanTopicRecommenders,
  meaningfulWeeklyKeywords,
  normalizeTopicTypeTag,
  normalizeTopicTypeTags,
} from '../../src/topic-week.js'
import { topicTypeTags } from '../../src/model.js'

const run = promisify(execFile)

test('类型标签去“（非教程）”归一化、卡片推荐人提取与刷流伪关键词过滤单元测试', () => {
  assert.ok(TOPIC_TYPE_TAGS.includes('AI内容'))
  assert.ok(!TOPIC_TYPE_TAGS.includes('AI内容（非教程）'))
  assert.deepEqual(topicTypeTags, TOPIC_TYPE_TAGS)

  assert.equal(normalizeTopicTypeTag('AI内容（非教程）'), 'AI内容')
  assert.equal(normalizeTopicTypeTag('AI内容(非教程)'), 'AI内容')
  assert.deepEqual(
    normalizeTopicTypeTags(['AI内容（非教程）', 'AI内容(非教程)', 'AI内容', '设计教程']),
    ['AI内容', '设计教程'],
  )

  // 有明确分类时不把兜底“其他灵感”挤上卡片，当前正按“其他灵感”筛选时保留显示
  assert.deepEqual(displayCardTypeTags(['其他灵感', 'AI内容（非教程）']), ['AI内容'])
  assert.deepEqual(displayCardTypeTags(['其他灵感', 'AI内容（非教程）'], '其他灵感'), ['其他灵感', 'AI内容'])
  assert.deepEqual(displayCardTypeTags(['其他灵感']), ['其他灵感'])

  // 纯 AI 抓取条目不返回冗余 AI 推荐人；人工提报条目仅保留真实成员且不重复
  assert.deepEqual(
    humanTopicRecommenders({
      owner: { id: 'weekly-hot', name: 'AI' },
      topicSource: 'weekly_hot',
      contributors: ['AI', '海外高赞'],
      recommendations: [{ author: 'AI', text: '每周高赞自动收录', sourceType: 'weekly-hot' }],
    }),
    [],
  )
  assert.deepEqual(
    humanTopicRecommenders({
      owner: { id: 'u1', name: '黄白' },
      contributors: ['AI', '黄白', '奕伶', '黄白'],
      recommendations: [{ author: '正源', text: '开头分屏很抓人', sourceType: 'manual' }],
    }),
    ['黄白', '奕伶', '正源'],
  )

  assert.deepEqual(
    meaningfulWeeklyKeywords({ weeklyHotKeywords: ['Reels刷流', 'ForYou刷流', 'Seedance实测'] }),
    ['Seedance实测'],
  )
})

test('服务端与 SQLite 索引自动将历史“AI内容（非教程）”迁移为“AI内容”并兼容新旧检索', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'vf-topics-ux-db-'))
  const prevData = process.env.WORKBENCH_DATA
  process.env.WORKBENCH_DATA = dataDir
  t.after(async () => {
    if (prevData === undefined) delete process.env.WORKBENCH_DATA
    else process.env.WORKBENCH_DATA = prevData
    const { closeDatabase } = await import('../../db.mjs')
    closeDatabase(dataDir)
    await rm(dataDir, { recursive: true, force: true })
  })

  await writeFile(
    join(dataDir, 'topics.json'),
    JSON.stringify({
      revision: 1,
      items: [
        {
          id: 'legacy-ai-content-1',
          category: '参考',
          url: 'https://www.instagram.com/reel/LegacyAi1/',
          title: '主播玩恐怖游戏被吓到变形，这反应太真实了',
          sourceAuthor: 'ttakkunn_',
          likes: 1420000,
          typeTags: ['AI内容（非教程）'],
          createdAt: '2026-12-26T10:00:00.000Z',
          collectedOn: '2026-12-26',
          recommendations: [],
        },
      ],
    }),
    'utf8',
  )

  const { readTopics, getTopicsAgentIndex } = await import('../../topics.mjs')
  const loaded = await readTopics()
  const card = loaded.items.find(i => i.id === 'legacy-ai-content-1')
  assert.ok(card)
  assert.deepEqual(card.typeTags, ['AI内容'])

  const byNewTag = getTopicsAgentIndex(new URLSearchParams({ libraryKind: 'reference', typeTag: 'AI内容' }))
  assert.equal(byNewTag.total, 1)
  assert.deepEqual(byNewTag.items[0].typeTags, ['AI内容'])

  const byLegacyAlias = getTopicsAgentIndex(new URLSearchParams({ libraryKind: 'reference', typeTag: 'AI内容（非教程）' }))
  assert.equal(byLegacyAlias.total, 1)
  assert.deepEqual(byLegacyAlias.items[0].typeTags, ['AI内容'])
})

test('WebKit 真机渲染校验：卡片移除 AI AI / 海外刷流·已藏 / 关键词标签 / 按不动的参考视频徽章，类型统一显示 AI内容', { skip: process.platform !== 'darwin' }, async t => {
  const user = { id: 'u1', name: '黄白', username: 'hb@example.org' }
  const now = new Date().toISOString()
  const items = [
    {
      id: 'ai-card-1',
      url: 'https://www.instagram.com/reel/DhSvRwuSfKp/',
      createdAt: now,
      category: '参考',
      title: '主播玩恐怖游戏被吓到变形，这反应太真实了',
      longDescription: '视频展示了一位主播在直播游玩恐怖游戏时的真实反应，上下分屏极具张力。',
      owner: { id: 'weekly-hot', name: 'AI' },
      contributors: ['AI', '海外高赞'],
      topicSource: 'weekly_hot',
      isOverseasHot: true,
      captureMode: 'overseas_feed',
      sourceBookmarked: true,
      weeklyHotKeyword: 'Reels刷流',
      weeklyHotKeywords: ['Reels刷流'],
      sourcePlatform: 'instagram',
      sourceAuthor: 'ttakkunn_',
      likes: 1420000,
      typeTags: ['AI内容（非教程）', '其他灵感'],
      comments: [],
      recommendations: [{ id: 'r1', author: '海外高赞', text: '海外低频刷流收录', sourceType: 'weekly-hot', createdAt: now }],
    },
    {
      id: 'human-card-2',
      url: 'https://www.xiaohongshu.com/explore/66aa11223344556677889900',
      createdAt: now,
      category: '参考',
      title: '人工推荐的设计教程案例',
      owner: { id: 'u2', name: '黄少帅' },
      contributors: ['黄少帅'],
      sourcePlatform: 'xiaohongshu',
      sourceAuthor: 'designer',
      likes: 8600,
      typeTags: ['设计教程'],
      comments: [],
      recommendations: [{ id: 'r2', accountId: 'u2', author: '黄少帅', text: '排版节奏非常清晰', createdAt: now }],
    },
    {
      id: 'topic-card-3',
      url: 'https://www.tiktok.com/@minecraftice2025/video/7705242468542860000',
      createdAt: now,
      category: '选题',
      title: '百万赞《我的世界》港风王菲混音创意动画 MV（三维方块动态歌词与转场参考）',
      description: 'The weekend+我的世界 创意视频',
      owner: { id: 'u3', name: '奕伶' },
      sourcePlatform: 'tiktok',
      sourceAuthor: 'minecraftice2025',
      likes: 1000000,
      typeTags: ['AI内容（非教程）'],
      comments: [],
      recommendations: [],
    },
  ]

  function serve(req, res, files) {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost')
    res.setHeader('Cache-Control', 'no-store')
    if (pathname !== '/api/workbench') {
      const file = files.get(pathname === '/' ? 'index.html' : pathname.slice(1))
      if (!file) { res.writeHead(404).end(); return }
      res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript'
        : pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
      return res.end(file.code ?? file.source)
    }
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'POST') return res.end('{}')
    if (searchParams.has('account')) return res.end(JSON.stringify({ user, policy: {} }))
    if (searchParams.has('topics')) return res.end(JSON.stringify({ items, revision: 1 }))
    if (searchParams.has('opsMonitor')) return res.end(JSON.stringify({ unresolvedErrorCount: 0, hasUnresolvedError: false, platforms: [], jobs: [], runs: [] }))
    if (searchParams.size) return res.end('{"items":[]}')
    res.end(JSON.stringify({ currentAccount: user, members: [user], projects: [], stages: [], revision: 1 }))
  }

  const browserScript = `
const sleep = ms => new Promise(r => setTimeout(r, ms))
const issues = []
while (!document.querySelector('.topic-toolbar')) await sleep(25)
await sleep(50)

const refTab = Array.from(document.querySelectorAll('.topic-library-tab')).find(b => b.textContent.includes('参考库'))
refTab?.click()
await sleep(60)

// 1. 类型筛选栏必须显示“AI内容”且计数包含历史“AI内容（非教程）”，绝不出现“（非教程）”
const filterBarText = document.querySelector('.topic-type-filter-bar')?.innerText || ''
if (filterBarText.includes('非教程')) issues.push('filter bar still contains 非教程: ' + filterBarText)
if (!filterBarText.includes('AI内容')) issues.push('filter bar missing AI内容: ' + filterBarText)

// 2. AI 自动抓取卡片绝不渲染 AI AI、海外刷流·已藏、每周高赞、关键词：Reels刷流 或按不动的“参考视频”假按钮
const aiCard = document.getElementById('topic-ai-card-1')
if (!aiCard) {
  issues.push('missing topic-ai-card-1')
} else {
  const metaText = aiCard.querySelector('.topic-row-meta')?.innerText || ''
  if (aiCard.querySelector('.topic-owner-chip')) issues.push('AI card should not render .topic-owner-chip: ' + metaText)
  if (aiCard.querySelector('.topic-weekly-hot-chip')) issues.push('card still renders .topic-weekly-hot-chip')
  if (aiCard.querySelector('.topic-keyword-chip')) issues.push('card still renders .topic-keyword-chip')
  for (const banned of ['海外刷流', '已藏', '每周高赞', '关键词：', '非教程']) {
    if (metaText.includes(banned)) issues.push('AI card meta still contains ' + banned + ': ' + metaText)
  }
  const typeChips = Array.from(aiCard.querySelectorAll('.topic-type-chip')).map(el => el.textContent.trim())
  if (JSON.stringify(typeChips) !== JSON.stringify(['AI内容'])) {
    issues.push('expected concise card typeChips ["AI内容"], got ' + JSON.stringify(typeChips))
  }
  const side = aiCard.querySelector('.topic-row-side')
  if (side?.querySelector('.topic-kind-badge')) issues.push('card still renders dead .topic-kind-badge')
  const nonButtons = Array.from(side?.children || []).filter(el => el.tagName !== 'BUTTON')
  if (nonButtons.length > 0) issues.push('non-button element in .topic-row-side: ' + nonButtons.map(e => e.outerHTML).join(','))

  // 点开 AI 抓取卡片详情，校验拆解面板徽章不出现“推荐人：AI、海外高赞”
  aiCard.click()
  await sleep(50)
  const detailBadgesText = document.querySelector('.topic-detail .topic-breakdown-badges')?.innerText || ''
  if (detailBadgesText.includes('推荐人：') || detailBadgesText.includes('海外高赞') || detailBadgesText.includes('非教程')) {
    issues.push('AI card detail breakdown badges still contain system contributor or legacy tag: ' + detailBadgesText)
  }
  document.querySelector('.topic-detail .dialog-close')?.click()
  await sleep(40)
}

// 3. 人工提报卡片（3 字姓名）只清晰展示一次成员名，不出现“少帅 黄少帅”重复头像文字
const humanCard = document.getElementById('topic-human-card-2')
const ownerChipText = humanCard?.querySelector('.topic-owner-chip')?.textContent?.trim() || ''
if (ownerChipText !== '黄少帅') {
  issues.push('expected clean single human owner name 黄少帅, got: ' + ownerChipText)
}

// 4. 点击“AI内容”类型胶囊能正常过滤出历史“AI内容（非教程）”卡片
const aiContentPill = Array.from(document.querySelectorAll('.topic-type-filter-bar .topic-type-pill')).find(b => b.textContent.includes('AI内容'))
aiContentPill?.click()
await sleep(50)
const visibleIdsAfterFilter = Array.from(document.querySelectorAll('.topic-feed .topic-row')).map(el => el.id)
if (JSON.stringify(visibleIdsAfterFilter) !== JSON.stringify(['topic-ai-card-1'])) {
  issues.push('filtering by AI内容 failed, got: ' + JSON.stringify(visibleIdsAfterFilter))
}

// 5. 切到选题库校验右侧无按不动的“选题”徽章，操作列首项直接是可点击的“定题立项”按钮
const topicTab = Array.from(document.querySelectorAll('.topic-library-tab')).find(b => b.textContent.includes('选题库'))
topicTab?.click()
await sleep(60)
const topicCard = document.getElementById('topic-topic-card-3')
if (!topicCard) {
  issues.push('missing topic-topic-card-3 after switching to 选题库')
} else {
  if (topicCard.querySelector('.topic-kind-badge')) issues.push('topic card still renders dead .topic-kind-badge')
  const sideBtns = Array.from(topicCard.querySelectorAll('.topic-row-side > *')).map(el => el.tagName + ':' + el.textContent.trim())
  if (!sideBtns[0]?.startsWith('BUTTON:定题立项')) {
    issues.push('expected primary button 定题立项 first in .topic-row-side, got: ' + sideBtns.join(','))
  }
}

window.navigationIssues = issues
`

  const dir = await mkdtemp(join(tmpdir(), 'workbench-topics-card-ux-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runner = join(dir, 'runner')
  const scriptPath = join(dir, 'check.js')
  await writeFile(scriptPath, browserScript)
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await run('xcrun', ['--show-sdk-path'])).stdout.trim())
  await run('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', 'tests/browser/WebKit.m', '-o', runner])
  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(file => [file.fileName, file]))
  const server = createServer((req, res) => serve(req, res, files))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())

  const url = 'http://127.0.0.1:' + server.address().port + '/#topics'
  const { stdout } = await run(runner, [url, scriptPath, '1440'])
  assert.deepEqual(JSON.parse(stdout), [], stdout)
})
