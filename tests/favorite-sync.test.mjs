import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FAVORITE_MIN_LIKES,
  canonicalPostKey,
  favoriteKey,
  favoriteStart,
  favoriteTheme,
  parseFavoriteLikes,
  screenFavorite,
} from '../src/favorite-rules.js'
import { shanghaiDate } from '../src/topic-week.js'

const dy = '8000000000000000004'
const xhs = '000000000000000000000003'
const xhsImg = '000000000000000000000008'
const row = { sourcePostId: 'douyin:' + dy, type: 'video', likes: 3600, title: '用 Claude 做一个会动的网页', publishedAt: '2026-07-01' }

test('D3：按原帖发布日期、6大AI分类与2000赞标准筛选，放开小红书图文笔记并支持“不过滤主题关键词”开关', () => {
  assert.deepEqual(FAVORITE_MIN_LIKES, { douyin: 2000, xiaohongshu: 2000, youtube: 500 })
  assert.equal(parseFavoriteLikes('1.2M'), 1200000)
  assert.equal(parseFavoriteLikes('赞'), 0)
  assert.equal(parseFavoriteLikes('抢首赞'), 0)
  assert.equal(parseFavoriteLikes(0), 0)
  assert.equal(parseFavoriteLikes('1,999'), 1999)
  assert.equal(parseFavoriteLikes('2000+'), 2000)
  assert.equal(parseFavoriteLikes('0.2万'), 2000)
  assert.equal(parseFavoriteLikes('1.2万+'), 12000)
  assert.equal(parseFavoriteLikes(-5), null)
  assert.ok(Object.is(parseFavoriteLikes(-0), 0))
  assert.equal(parseFavoriteLikes('1'.repeat(308) + '万'), null)
  assert.equal(parseFavoriteLikes(1e20), null)
  assert.equal(parseFavoriteLikes(NaN), null)
  assert.equal(parseFavoriteLikes('unknown'), null)

  assert.equal(favoriteStart('2026-10-29'), '2026-07-01')
  assert.equal(favoriteStart('2027-01-01'), '2026-10-01')
  const screen = (changes, opts) => screenFavorite({ ...row, ...changes }, '2026-10-29', opts)
  assert.ok(screen({}).theme)
  assert.equal(screen({ likes: undefined }).skip, 'unknown')
  assert.equal(screen({ likes: null }).skip, 'unknown')
  assert.equal(screen({ likes: '1'.repeat(308) + '万' }).skip, 'unknown')
  assert.ok(screen({ publishedAt: '2026-10-29' }).theme)
  assert.equal(screen({ publishedAt: '2026-06-30' }).skip, 'old')
  for (const publishedAt of ['2026-10-30', '2026-09-31', undefined, '']) {
    assert.equal(screen({ publishedAt, collectedOn: '2026-10-28' }).skip, 'unknown')
  }
  // 抖音仍要求视频；小红书允许 normal / image 图文笔记
  assert.equal(screen({ type: 'normal' }).skip, 'invalid')
  const redImageNote = screen({ sourcePostId: 'xiaohongshu:' + xhsImg, type: 'normal', title: 'ComfyUI 工作流排版拆解图', likes: '2.4k' })
  assert.equal(redImageNote.theme, 'AIGC教程')
  assert.equal(redImageNote.mediaType, 'image')
  assert.equal(redImageNote.likes, 2400)
  assert.equal(screen({ likes: 1999 }).skip, 'low_likes')
  assert.equal(screen({ likes: '赞' }).skip, 'low_likes')
  assert.equal(screen({ sourcePostId: 'xiaohongshu:' + xhsImg, type: 'normal', likes: '1999' }).skip, 'low_likes')
  assert.equal(screen({ likes: '2000+' }).likes, 2000)

  // 严格覆盖全部 6 大分类命中
  assert.equal(favoriteTheme('Seedance 2.5 首尾帧文生视频教程'), 'AIGC教程')
  assert.equal(favoriteTheme('普通照片变高级印刷质感海报设计'), '设计教程')
  assert.equal(favoriteTheme('用 Claude Code 写一个 3D 视差网站'), 'VibeCoding教程')
  assert.equal(favoriteTheme('飞书自动化工作流批量整理发票与会议纪要'), 'AI办公教程')
  assert.equal(favoriteTheme('OpenAI 最新大模型智能体实测'), 'AI内容')
  assert.equal(favoriteTheme('分享一个反直觉的 AI 创意邪修玩法'), '其他灵感')

  // 开启 skipThemeFilter 时，非六大固定词但点赞达标（>=2000）的灵感归入 其他灵感
  assert.equal(screen({ title: '极简桌面灯光布置灵感' }).skip, 'unrelated')
  assert.equal(screen({ title: '极简桌面灯光布置灵感', likes: 3200 }, { skipThemeFilter: true }).theme, '其他灵感')
  assert.equal(screen({ sourcePostId: 'x:' + dy }).skip, 'invalid')

  // YouTube 点赞与稍后观看收藏：默认 500 赞门槛 + 6 大分类筛选 + 不受 3 个月原视频上传日期限制（P1-2）
  const ytFavOk = screenFavorite({ sourcePostId: 'youtube:dQw4w9WgXcQ', type: 'video', likes: 620, title: 'Claude Code Vibe Coding 实战网页开发', publishedAt: '2025-05-20' }, '2026-10-29')
  assert.equal(ytFavOk.theme, 'VibeCoding教程')
  assert.equal(ytFavOk.likes, 620)
  const ytFavLow = screenFavorite({ sourcePostId: 'youtube:dQw4w9WgXcQ', type: 'video', likes: 499, title: 'Claude Code Vibe Coding 实战网页开发', publishedAt: '2026-09-15' }, '2026-10-29')
  assert.equal(ytFavLow.skip, 'low_likes')
})

test('仅允许明确 AI 六大方向的标题、标签和正文，剔除纯影视剧、泛娱乐与免责声明误命中', () => {
  for (const title of ['ＡＩ设计', 'AI工具', 'AIGC', '电影分镜', 'Web Coding', 'VibeCoding', '小程序开发', 'AI教程', 'ComfyUI 节点', 'Blender 材质']) {
    assert.ok(favoriteTheme(title), title)
  }
  for (const title of ['咖啡拉花教程', 'rainy day', 'Taiwan', '旅行日常', '普通设计教程', '春节档电影影评', '悬疑电视剧解说', '霸总短剧推荐', 'AI换脸免责声明：本作品不含AI生成内容']) {
    assert.equal(favoriteTheme(title), '', title)
  }
  assert.ok(screenFavorite({ ...row, title: '实战记录', description: '#视频特效' }, '2026-10-02').theme)
})

test('不同链接、多平台分享参数统一为原帖唯一 ID', () => {
  for (const path of ['explore/', 'user/profile/alice/', 'discovery/item/', 'search_result/']) {
    assert.equal(favoriteKey({ url: 'https://www.xiaohongshu.com/' + path + xhs + '?xsec_token=secret' }), 'xiaohongshu:' + xhs)
  }
  assert.equal(favoriteKey({ url: 'https://www.douyin.com/?modal_id=' + dy }), row.sourcePostId)
  assert.equal(favoriteKey({ resolvedUrl: 'https://www.iesdouyin.com/share/video/' + dy + '/', url: 'https://v.douyin.com/abc' }), row.sourcePostId)
  assert.equal(favoriteKey({ url: 'https://notdouyin.com/video/' + dy }), '')
  assert.equal(favoriteKey({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=LL' }), 'youtube:dQw4w9WgXcQ')
  assert.equal(favoriteKey({ url: 'https://youtu.be/dQw4w9WgXcQ?si=abc' }), 'youtube:dQw4w9WgXcQ')
  assert.equal(canonicalPostKey('https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007'), 'bilibili:BV1xx411c7mD')
  assert.equal(canonicalPostKey('https://www.bilibili.com/video/BV1xx411c7mD?p=3'), 'bilibili:BV1xx411c7mD:p3')
  assert.equal(canonicalPostKey('https://youtu.be/dQw4w9WgXcQ?si=abc'), 'youtube:dQw4w9WgXcQ')
  assert.equal(canonicalPostKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12s'), 'youtube:dQw4w9WgXcQ')
  assert.equal(canonicalPostKey('https://twitter.com/openai/status/1800000000000000001?s=20'), 'x:1800000000000000001')
})

test('同批和跨账号去重、真实点赞与六大分类落盘、中台默认 2000 赞标准对齐，不复活已删除卡片', async t => {
  process.env.WORKBENCH_DATA = await mkdtemp(join(tmpdir(), 'vf-fav-'))
  t.after(() => rm(process.env.WORKBENCH_DATA, { recursive: true, force: true }))
  const { applyBatchTopicEnrichments, importFavorites, importWeeklyHot, readTopics, setTopicDeleted, updateTopic } = await import('../topics.mjs')
  const { readWeeklyHotConfig } = await import('../ops-monitor.mjs')
  const { writeJson } = await import('../storage.mjs')

  const defaultHotCfg = await readWeeklyHotConfig()
  assert.equal(defaultHotCfg.thresholds.minLikes.xiaohongshu, 2000)
  assert.equal(defaultHotCfg.thresholds.minLikes.douyin, 2000)

  const existing = { id: 'legacy', url: 'https://www.xiaohongshu.com/discovery/item/' + xhs, category: '选题', recommendations: [{ text: '成员建议' }] }
  await writeJson('topics.json', { revision: 5, items: [existing] })
  const a = { id: 'one', name: '甲' }, b = { id: 'two', name: '乙' }
  const fresh = { ...row, likes: 4200, owner: b, publishedAt: shanghaiDate(), url: 'https://www.douyin.com/?private=secret', cover: 'https://example.com/cover' }
  const lowLikeDy = { ...row, sourcePostId: 'douyin:8000000000000000099', likes: 1500, publishedAt: shanghaiDate() }
  const missingLikeDy = { sourcePostId: 'douyin:8000000000000000098', type: 'video', title: '缺失点赞不可绕过', publishedAt: shanghaiDate() }
  const redImg = { sourcePostId: 'xiaohongshu:' + xhsImg, type: 'normal', likes: '2.8k', title: '极简杂志排版参考', publishedAt: shanghaiDate() }
  const input = { accountId: a.id, items: [fresh, fresh, lowLikeDy, missingLikeDy, { ...fresh, sourcePostId: 'xiaohongshu:' + xhs }, { ...fresh, title: '一日三餐' }, { ...fresh, publishedAt: '' }] }
  assert.throws(() => importFavorites(input, b), { status: 403 })
  assert.deepEqual(await importFavorites(input, a), { added: 1, duplicates: 2, skipped: 4 })

  // 开启 skipThemeFilter 同步小红书图文笔记，归入参考视频库并标记 mediaType === 'image'、likes 与 typeTags
  const imgRes = await importFavorites({ accountId: a.id, skipThemeFilter: true, items: [redImg] }, a)
  assert.equal(imgRes.added, 1)

  const { items } = await readTopics()
  const savedImg = items.find(i => i.sourcePostId === 'xiaohongshu:' + xhsImg)
  assert.equal(savedImg.mediaType, 'image')
  assert.equal(savedImg.category, '参考')
  assert.equal(savedImg.likes, 2800)
  assert.deepEqual(savedImg.typeTags, ['其他灵感'])

  const savedDy = items.find(i => i.sourcePostId === 'douyin:' + dy)
  assert.deepEqual(savedDy.owner, a)
  assert.equal(savedDy.category, '参考')
  assert.equal(savedDy.likes, 4200)
  assert.deepEqual(savedDy.typeTags, ['VibeCoding教程'])
  assert.equal(savedDy.url, 'https://www.douyin.com/video/' + dy)
  assert.equal(savedDy.thumbnail, undefined)
  assert.equal(savedDy.recommendations[0].accountId, a.id)

  // 首次多模态 AI 看片分析完成后，允许把收藏初筛的关键词标签精细化升级为实际看片分类
  await applyBatchTopicEnrichments({
    items: [{
      id: savedDy.id,
      longDescription: '视频前3秒直接展示了用 Claude Code 与 Three.js 生成的 3D 视差交互网页成品，随后拆解了提示词结构与组件优化方法。',
      typeTags: ['VibeCoding教程', '设计教程'],
    }],
  })
  const afterAi = (await readTopics()).items.find(i => i.id === savedDy.id)
  assert.deepEqual(afterAi.typeTags, ['VibeCoding教程', '设计教程'])

  // P1-1: 人工编辑清空标签为 [] 或改为其他标签后，即使 forceSummary: true 也绝不被看片回填覆盖
  await updateTopic({ id: savedImg.id, typeTags: [] }, a)
  await applyBatchTopicEnrichments({
    items: [{ id: savedImg.id, longDescription: '测试总结', typeTags: ['AIGC教程'], forceSummary: true }],
  })
  assert.deepEqual((await readTopics()).items.find(i => i.id === savedImg.id).typeTags, [])

  // P2-1: importWeeklyHot 交叉命中尚未看片的收藏夹初筛卡片时，同步将初筛单标签升级为多模态看片标签
  const crossId = '000000000000000000000055'
  await importFavorites({
    accountId: a.id,
    items: [{ sourcePostId: 'xiaohongshu:' + crossId, type: 'video', likes: 2500, title: 'AI 创作案例', publishedAt: shanghaiDate() }],
  }, a)
  await importWeeklyHot({
    runId: 'fav-cross-upgrade',
    items: [{
      platform: 'xiaohongshu',
      url: 'https://www.xiaohongshu.com/explore/' + crossId + '?xsec_token=ValidCrossToken123456',
      title: 'AI 创作案例',
      author: '作者甲',
      likes: 4800,
      longDescription: '完整多模态看片拆解长总结。',
      typeTags: ['AIGC教程', '设计教程'],
    }],
  })
  const crossSaved = (await readTopics()).items.find(i => i.sourcePostId === 'xiaohongshu:' + crossId)
  assert.equal(crossSaved.likes, 4800)
  assert.deepEqual(crossSaved.typeTags, ['AIGC教程', '设计教程'])

  await setTopicDeleted({ id: savedDy.id }, a)
  const before = await readTopics()
  assert.equal((await importFavorites({ ...input, accountId: b.id }, b)).added, 0)
  assert.deepEqual(await readTopics(), before)
})

test('收藏夹本机读取防风控与筛选：列表层 0 点击拦截低于 2000 赞、不限条数且连续 12 条历史重复自动停止、Mac mini 同款低频冷却', async () => {
  const { readFile } = await import('node:fs/promises')
  const vm = await import('node:vm')
  const rulesSrc = (await readFile(new URL('../src/favorite-rules.js', import.meta.url), 'utf8')).replace(/^export /gm, '')
  const readerSrc = await readFile(new URL('../macos-app/favorite-reader.js', import.meta.url), 'utf8')

  const sandbox = {
    Buffer,
    URL,
    URLSearchParams,
    Set,
    Map,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    RegExp,
    Error,
    Promise,
    console: { log() {}, warn() {} },
    globalThis: { process: { env: {} } },
  }
  vm.createContext(sandbox)
  vm.runInContext(`${rulesSrc}\n${readerSrc}\nthis.__readList = readList;`, sandbox)

  // 1) 抖音默认增量模式：顶部即使先夹了 14 条本轮刚收藏的低赞新帖（<2000赞），也不会误触发历史重复早停，仍能读到第 15 条 3500 赞新 AI 教程；随后遇到连续 12 条上次已同步的历史记录立即停止
  const makeDyRow = (n, likesRaw, title = `用 Claude 做交互网页案例 ${n}`) => ({
    id: String(8100000000000000000n + BigInt(n)),
    time: Date.now(),
    likesRaw,
    title,
    description: '#VibeCoding',
    author: '路人创作者',
    authorId: 'u_' + n,
  })
  const newLowLikes = Array.from({ length: 14 }, (_, i) => makeDyRow(i + 1, 850, `低赞日常 ${i + 1}`))
  const newValidHit = makeDyRow(15, '3.5k', '用 Claude Code 做 3D 网页教程')
  const oldKnown = Array.from({ length: 18 }, (_, i) => makeDyRow(20 + i, 5000))
  const screens = [
    [...newLowLikes.slice(0, 8)],
    [...newLowLikes.slice(8), newValidHit, ...oldKnown.slice(0, 3)],
    [...oldKnown.slice(3, 12)],
    [...oldKnown.slice(12, 18)],
  ]
  const knownIds = new Set(oldKnown.map(r => 'douyin:' + r.id))
  const dyCache = new Set()

  let scrollCount = 0
  const waits = []
  const reports = []
  const mockDyPage = {
    async goto() {},
    async waitForTimeout(ms) { waits.push(ms) },
    async evaluate(fn) {
      const src = String(fn)
      if (src.includes('请完成安全验证')) return false
      if (src.includes('scrollTop')) {
        scrollCount++
        return
      }
      const visible = screens.slice(0, scrollCount + 1).flat()
      return { rows: visible, end: false }
    },
  }

  await sandbox.__readList(
    mockDyPage,
    'douyin',
    new Set(knownIds),
    dyCache,
    payload => reports.push(payload),
    () => false,
    new Set(),
    { fullScan: false }
  )

  assert.equal(scrollCount, 2)
  assert.equal(reports.at(-1).message, '已读完')
  assert.equal(reports.at(-1).added, 1)
  const collectedItems = reports.flatMap(r => r.items || [])
  assert.equal(collectedItems.length, 1)
  assert.equal(collectedItems[0].likes, 3500)
  assert.equal(dyCache.size, 14)
  const totalWaitMs = waits.reduce((acc, v) => acc + v, 0)
  assert.ok(totalWaitMs >= 13000, `滚屏总等待应 >= 13000ms，实际 ${totalWaitMs}ms`)

  // 2) 小红书列表层 0 点击拦截低于 2000 赞（含“赞”0赞帖）：低于 2000 赞完全不触发 link.click()，仅 1.2万赞新卡点开详情并保持 >=10s 低频冷却，随后遇到连续历史重复自动停止
  let detailClicks = 0
  let cacheSaves = 0
  const redWaits = []
  const redReports = []
  const redHistory = [10, 11, 12, 13].map(n => ({
    id: String(n).padStart(24, 'b'),
    type: 'video',
    token: 'xsec_valid_token_123456',
    likesRaw: '5000',
    title: `历史已同步 ${n}`,
    author: '测试博主',
    authorId: 'red_h_' + n,
  }))
  const redRows = [
    { id: '0'.padStart(24, 'a'), type: 'video', token: 'xsec_valid_token_123456', likesRaw: '赞', title: '零赞新笔记0', author: '零', authorId: 'u0' },
    { id: '1'.padStart(24, 'a'), type: 'video', token: 'xsec_valid_token_123456', likesRaw: '680', title: '低赞AI笔记1', author: '甲', authorId: 'u1' },
    { id: '2'.padStart(24, 'a'), type: 'normal', token: 'xsec_valid_token_123456', likesRaw: '1999', title: '差一赞AI图文2', author: '乙', authorId: 'u2' },
    { id: '3'.padStart(24, 'a'), type: 'video', token: 'xsec_valid_token_123456', likesRaw: '1.2万', title: 'Seedance 2.5 分镜教程', author: '丙', authorId: 'u3' },
    ...redHistory,
  ]
  const redCache = new Set(redHistory.map(r => 'xiaohongshu:' + r.id))
  const mockRedPage = {
    async goto() {},
    async waitForFunction() {},
    async press() {},
    async waitForTimeout(ms) { redWaits.push(ms) },
    async evaluate(fn, arg) {
      const src = String(fn)
      if (src.includes('innerText.trim() === \'我\'')) return '/user/profile/abcdef0123456789abcdef01'
      if (src.includes('请完成安全验证')) return false
      if (src.includes('note-detail-mask')) return false
      if (src.includes('link.click()')) {
        detailClicks++
        return true
      }
      if (typeof arg === 'string' && /^[a-f0-9]{24}$/.test(arg)) {
        return {
          id: arg,
          noteType: 'video',
          time: Date.now(),
          likesRaw: '1.2万',
          title: 'Seedance 2.5 分镜教程',
          description: '#AIGC #即梦',
          author: '丙',
          authorId: 'u3',
        }
      }
      return { rows: redRows, end: false }
    },
  }

  await sandbox.__readList(
    mockRedPage,
    'xiaohongshu',
    new Set(),
    redCache,
    payload => redReports.push(payload),
    () => false,
    new Set(),
    { fullScan: false, repeatStopStreak: 4, saveCache: () => { cacheSaves++ } }
  )

  assert.equal(detailClicks, 1)
  assert.ok(cacheSaves >= 1)
  assert.equal(redReports.at(-1).message, '已读完')
  const redCollected = redReports.flatMap(r => r.items || [])
  assert.equal(redCollected.length, 1)
  assert.equal(redCollected[0].likes, 12000)
  assert.ok(redCache.has('xiaohongshu:' + '0'.padStart(24, 'a')))
  assert.ok(redCache.has('xiaohongshu:' + '1'.padStart(24, 'a')))
  assert.ok(redCache.has('xiaohongshu:' + '2'.padStart(24, 'a')))
  const totalRedWaitMs = redWaits.reduce((acc, v) => acc + v, 0)
  assert.ok(totalRedWaitMs >= 12600, `小红书低频点卡总等待应 >= 12600ms，实际 ${totalRedWaitMs}ms`)

  // 3) P1-2: 开启 skipThemeFilter: true 时，theme: 前缀缓存重新放行，而硬性缓存（低赞/超期）仍 0 点击跳过并正常累计连续历史重复早停
  let skipModeDetailClicks = 0
  const themeSkippedId = '9'.padStart(24, 'c')
  const hardOldIds = [1, 2, 3, 4].map(n => String(n).padStart(24, 'd'))
  const mixedCache = new Set(['theme:xiaohongshu:' + themeSkippedId, ...hardOldIds.map(id => 'xiaohongshu:' + id)])
  const skipModeRows = [
    { id: themeSkippedId, type: 'normal', token: 'xsec_valid_token_123456', likesRaw: '3600', title: '极简空间构图灵感', author: '丁', authorId: 'u4' },
    ...hardOldIds.map((id, idx) => ({ id, type: 'video', token: 'xsec_valid_token_123456', likesRaw: '8000', title: `半年前老帖 ${idx}`, author: '老', authorId: 'u_old' })),
  ]
  const skipModeReports = []
  const mockSkipModePage = {
    async goto() {},
    async waitForFunction() {},
    async press() {},
    async waitForTimeout() {},
    async evaluate(fn, arg) {
      const src = String(fn)
      if (src.includes('innerText.trim() === \'我\'')) return '/user/profile/abcdef0123456789abcdef01'
      if (src.includes('请完成安全验证')) return false
      if (src.includes('note-detail-mask')) return false
      if (src.includes('link.click()')) {
        skipModeDetailClicks++
        return true
      }
      if (typeof arg === 'string' && /^[a-f0-9]{24}$/.test(arg)) {
        return { id: arg, noteType: 'normal', time: Date.now(), likesRaw: '3600', title: '极简空间构图灵感', description: '纯构图', author: '丁', authorId: 'u4' }
      }
      return { rows: skipModeRows, end: false }
    },
  }
  await sandbox.__readList(
    mockSkipModePage,
    'xiaohongshu',
    new Set(),
    mixedCache,
    payload => skipModeReports.push(payload),
    () => false,
    new Set(),
    { skipThemeFilter: true, fullScan: false, repeatStopStreak: 4 }
  )
  assert.equal(skipModeDetailClicks, 1)
  assert.equal(skipModeReports.at(-1).message, '已读完')
  assert.equal(skipModeReports.flatMap(r => r.items || []).length, 1)
  assert.equal(mixedCache.has('theme:xiaohongshu:' + themeSkippedId), false)
})
