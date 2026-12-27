import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  cleanScrapedTitleNoise,
  deriveChineseSummaryTitle,
  hasMeaningfulChineseTitle,
  isGenericSystemRecommendationText,
  resolveDisplayTopicTitle,
  resolveTopicAiSummary,
} from '../src/topic-week.js'
import { topicIndex, topicPrompt } from '../src/agent-topics.js'

const execFileAsync = promisify(execFile)

test('中文标题净化、AI 总结提炼、黄白禁用词替换与系统自动推荐识别', () => {
  // 1. 剥离平台“查看翻译 / See translation / … 更多”尾部噪音（含表情紧贴、中文标点紧贴、纯噪音词与双后缀），但绝不破坏正常中文句子
  assert.equal(
    cleanScrapedTitleNoise('Twitch: ttakkunn #gaming #horror #twitchgamer 查看翻译'),
    'Twitch: ttakkunn #gaming #horror #twitchgamer',
  )
  assert.equal(
    cleanScrapedTitleNoise('This magic game is insane😳 See translation'),
    'This magic game is insane😳',
  )
  assert.equal(
    cleanScrapedTitleNoise('This magic game is insane😳查看翻译'),
    'This magic game is insane😳',
  )
  assert.equal(hasMeaningfulChineseTitle('Insane!😳查看翻译'), false)
  assert.equal(cleanScrapedTitleNoise('查看翻译'), '')
  assert.equal(hasMeaningfulChineseTitle('查看翻译'), false)
  assert.equal(
    cleanScrapedTitleNoise('Hello world … 更多 查看翻译'),
    'Hello world',
  )
  assert.equal(
    cleanScrapedTitleNoise('今天分享一个超强工作流… 更多 查看翻译'),
    '今天分享一个超强工作流',
  )
  assert.equal(
    cleanScrapedTitleNoise('太强了！查看翻译'),
    '太强了！',
  )
  assert.equal(
    cleanScrapedTitleNoise('教你如何查看翻译历史记录与双语字幕对比'),
    '教你如何查看翻译历史记录与双语字幕对比',
  )
  assert.equal(
    cleanScrapedTitleNoise('教你如何查看翻译'),
    '教你如何查看翻译',
  )

  // 2. 中文有效性判定：纯英文、纯表情、或英文长句夹杂极个别汉字均识别为非中文标题；中英混排真标题正常保留
  assert.equal(hasMeaningfulChineseTitle("they couldn't come with me. so they walked me to the door."), false)
  assert.equal(hasMeaningfulChineseTitle('˖＊🎄 ིྀ⋆ ｡🐟'), false)
  assert.equal(hasMeaningfulChineseTitle('Video by u.gumus1'), false)
  assert.equal(hasMeaningfulChineseTitle('A World Without Number 2：假如世界没有数字“2”的脑洞设定动画短片'), true)
  assert.equal(hasMeaningfulChineseTitle('MacBook Neo 官方宣传片视觉与动效参考'), true)

  // 3. 英文原帖或无标题时自动从 AI 总结提炼自然中文标题
  const igItem = {
    category: '参考',
    url: 'https://www.instagram.com/reel/DhTIKNtBtWe/',
    sourceAuthor: 'u.gumus1',
    title: "they couldn't come with me. so they walked me to the door. 查看翻译",
    longDescription: '这是一条获得 46 万高赞的跨年温情实拍短视频，记录了博主独自远行前家人一路送到家门口挥手告别的真实瞬间。',
    whatItDoes: '实拍记录博主跨年远行前，不能同行的家人们一路送她到家门口拥抱告别的情绪瞬间。',
    whyItsGood: '用极简第一人称镜头配合真挚字幕，前三秒直接击中异乡游子的跨年共鸣。',
  }
  const displayIgTitle = resolveDisplayTopicTitle(igItem)
  assert.equal(hasMeaningfulChineseTitle(displayIgTitle), true)
  assert.match(displayIgTitle, /家门口|跨年|远行/)

  // 已有 aiTitle 时优先采用精炼中文标题；但人工编辑过（含英文标题）或正式选题卡严格保留人工标题
  assert.equal(
    deriveChineseSummaryTitle({ ...igItem, aiTitle: '跨年远行前家人送到家门口挥手告别的温情短片' }),
    '跨年远行前家人送到家门口挥手告别的温情短片',
  )
  assert.equal(
    resolveDisplayTopicTitle({
      ...igItem,
      title: 'Seedance 2.5 Official Demo',
      aiTitle: '不应覆盖人工英文标题的AI标题',
      manuallyEditedBy: '黄白',
    }),
    'Seedance 2.5 Official Demo',
  )
  assert.equal(
    resolveDisplayTopicTitle({
      ...igItem,
      category: '选题',
      title: 'Seedance 2.5 Official Launch Topic',
      aiTitle: '不应覆盖正式选题的AI标题',
    }),
    'Seedance 2.5 Official Launch Topic',
  )

  // topicPrompt 全字段（含 angle / summary / reason）净化禁用词
  const idxForPrompt = topicIndex([
    {
      id: 'tp-1',
      url: 'https://x.com/demo/status/123456',
      category: '选题',
      title: '这个工作流接得住且不会串',
      description: '描述里接得住不会串',
      angle: '切入角度实测接得住不会串',
      sourceDescription: '原帖说明接得住不会串',
      recommendations: [{ text: '推荐理由接得住不会串', author: '黄白' }],
    },
  ])
  const promptOut = topicPrompt(idxForPrompt, '找工作流')
  assert.equal(promptOut.includes('接得住'), false)
  assert.equal(promptOut.includes('不会串'), false)

  // 4. 一段话 AI 总结优先取 longDescription，缺失时合并三段拆解，且强制净化“接得住 / 不会串”
  const summaryText = resolveTopicAiSummary({
    longDescription: '这套分镜工作流再复杂的动作也接得住，多镜头人物面部特征不会串。',
  })
  assert.equal(summaryText.includes('接得住'), false)
  assert.equal(summaryText.includes('不会串'), false)
  assert.match(summaryText, /完全搞得定/)
  assert.match(summaryText, /一直保持一致/)

  const triadFallback = resolveTopicAiSummary({
    whatItDoes: '前 3 秒直接展示白底产品照一键变五套商业海报',
    whatItTeaches: '核心演示 5 个斜杠快捷提示词模板',
    whyItsGood: '把复杂提示词包装成作弊口令极大拉高评论率',
  })
  assert.match(triadFallback, /前 3 秒直接展示.*核心演示 5 个斜杠.*极大拉高评论率/)

  // 5. 自动同步与重复原帖摘要不重复挤占人工推荐位，真实团队手写备注（包括与标题前缀重合的短推荐）完整保留
  assert.equal(isGenericSystemRecommendationText('原帖摘要 · 上传产品即可生成广告', igItem), true)
  assert.equal(isGenericSystemRecommendationText('团队参考库精选收录', igItem), true)
  assert.equal(isGenericSystemRecommendationText('团队选题总库合并收录', igItem), true)
  assert.equal(isGenericSystemRecommendationText('海外低频刷流收录（已同步原站收藏） · 「Reels刷流」', igItem), true)
  assert.equal(isGenericSystemRecommendationText(igItem.whyItsGood, igItem), true)
  assert.equal(isGenericSystemRecommendationText('这期开头可以借用它的斜杠指令盲盒形式来做即梦实测', igItem), false)
  assert.equal(
    isGenericSystemRecommendationText('用 Claude Code', {
      title: '用 Claude Code 爆改客厅电视无广告桌面',
      whatItDoes: '用 Claude Code 快速做了一套电视桌面主页',
    }),
    false,
  )
})

test('服务端 importWeeklyHot 全字段落盘、listPendingEnrichment 队列筛选与 applyBatchEnrichment 封面/标题/总结原子回填', async t => {
  const tempDir = await mkdtemp(join(tmpdir(), 'vf-topics-ai-cover-'))
  process.env.WORKBENCH_DATA = tempDir
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  process.env.VF_AUTOMATION_API_KEY = 'vf-topic-ai-test-key'

  const { api } = await import('../server.mjs')
  const { closeDatabase } = await import('../db.mjs')

  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  let cookie = ''

  t.after(async () => {
    closeDatabase()
    delete process.env.VF_AUTOMATION_API_KEY
    delete process.env.VF_DISABLE_ASYNC_ENRICH
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  })

  async function req(action, input = {}, machine = false) {
    const isGet = action.startsWith('?')
    const res = await fetch(`${base}/api/workbench${isGet ? action : ''}`, {
      method: isGet ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(machine ? { 'X-VF-Automation-Key': 'vf-topic-ai-test-key' } : (cookie ? { Cookie: cookie } : {})),
      },
      ...(isGet ? {} : { body: JSON.stringify({ action, input }) }),
    })
    if (!machine && res.headers.has('set-cookie')) {
      cookie = res.headers.get('set-cookie').split(';')[0]
    }
    const body = await res.json().catch(() => ({}))
    return { status: res.status, body }
  }

  await req('account.register', { name: '黄白', email: 'ai-cover@example.org', password: 'testpassword123' })

  const sampleJpg = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(620)]).toString('base64')

  // 1. 新抓取直接携带 AI 中文标题、一段话总结、三段拆解与内嵌封面一次性入库
  const ingDirect = await req('topics.importWeeklyHot', {
    runId: 'ai-direct-run-1',
    items: [
      {
        platform: 'instagram',
        postId: 'DhDirect01',
        url: 'https://www.instagram.com/reel/DhDirect01/',
        title: 'Raw English caption #reels 查看翻译',
        aiTitle: '用 Claude Code 爆改客厅电视无广告桌面的家庭轻喜剧短片',
        author: 'creator_one',
        likes: 460000,
        thumbnail: sampleJpg,
        longDescription: '这是一条把硬核编程拍成家庭轻喜剧的高赞短片，复杂交互完全接得住，画面风格不会串。',
        whatItDoes: '开头前 3 秒直接展示妻子回家发现电视桌面大变样的戏剧反差。',
        whatItTeaches: '演示用 Claude Code 快速构建无广告电视主页与手机联动留言板。',
        whyItsGood: '用夫妻生活反应包裹技术演示，普通观众也能看懂并产生转发欲。',
        typeTags: ['VibeCoding教程'],
        toolsMentioned: ['Claude Code'],
        hashtags: ['#vibecoding', '#claude'],
        duration: 38,
      },
      // 模拟早期未带封面与未带 AI 总结的海外刷流条目
      {
        platform: 'instagram',
        postId: 'DhPending02',
        url: 'https://www.instagram.com/reel/DhPending02/',
        title: 'This magic game is insane😳 #gaming #explore 查看翻译',
        author: 'findinglonelyfans',
        likes: 670000,
      },
    ],
  }, true)
  assert.equal(ingDirect.status, 200)
  assert.equal(ingDirect.body.added, 2)

  // 再手工添加一条团队成员人工精修过标题的参考卡，验证回填绝不覆盖人工编辑标题
  const manualAdded = await req('topics.add', {
    url: 'https://www.tiktok.com/@studio/video/7511111111111111101',
    category: '参考',
    title: 'Initial Manual Title',
    recommendation: '开头节奏极快，非常适合改编成我们的三步实测开头',
  })
  const manualId = manualAdded.body.collectedId
  await req('topics.update', { id: manualId, title: '人工钦定保留标题 Check' })

  let allItems = (await req('?topics=1')).body.items
  const directCard = allItems.find(it => it.postId === 'DhDirect01')
  assert.equal(directCard.title, '用 Claude Code 爆改客厅电视无广告桌面的家庭轻喜剧短片')
  assert.equal(directCard.sourceDescription, 'Raw English caption #reels')
  assert.equal(directCard.hasThumb, true)
  assert.equal(directCard.analysisStatus, 'analyzed')
  assert.equal(directCard.longDescription.includes('接得住'), false)
  assert.equal(directCard.longDescription.includes('不会串'), false)
  assert.deepEqual(directCard.toolsMentioned, ['Claude Code'])
  assert.equal(directCard.duration, 38)

  // 2. listPendingEnrichment 精准召回缺封面/缺总结/非中文标题条目，已完整分析的 directCard 不重复入列
  const pendingRes = await req('topics.listPendingEnrichment', { limit: 20 }, true)
  assert.equal(pendingRes.status, 200)
  assert.equal(pendingRes.body.items.some(it => it.id === directCard.id), false)
  const pendingIg = pendingRes.body.items.find(it => it.postId === 'DhPending02')
  assert.ok(pendingIg)
  assert.equal(pendingIg.needCover, true)
  assert.equal(pendingIg.needSummary, true)
  assert.equal(pendingIg.needChineseTitle, true)

  // 3. applyBatchEnrichment 原子回填封面、中文标题与一段话总结，同时保护人工编辑过的标题不被覆盖
  const enrichRes = await req('topics.applyBatchEnrichment', {
    items: [
      {
        id: pendingIg.id,
        title: '第一人称声控魔法对战独立游戏高能实机演示',
        longDescription: '这是一条获 67 万高赞的魔法对战游戏实况短视频，主播通过麦克风喊出咒语实时释放火球与护盾，戏剧效果拉满。',
        whatItDoes: '主播分屏实机演示用真实语音喊咒语施法的 3D 魔法联机游戏。',
        whatItTeaches: '展示了声控交互游戏直播的高情绪高反差切片拍法。',
        whyItsGood: '咒语触发瞬间与主播夸张表情同框，前 2 秒即锁住观众注意力。',
        typeTags: ['其他灵感'],
        toolsMentioned: ['Mage Arena'],
        cover: sampleJpg,
        duration: 24,
      },
      {
        id: manualId,
        title: '试图覆盖人工标题的新AI标题',
        longDescription: '为团队成员手工收录视频自动补齐的一段完整 AI 看片总结，详细拆解了前三秒钩子与核心工具演示过程。',
        cover: sampleJpg,
      },
    ],
  }, true)
  assert.equal(enrichRes.status, 200)
  assert.equal(enrichRes.body.coversSaved, 2)
  assert.equal(enrichRes.body.summariesUpdated, 2)
  assert.equal(enrichRes.body.titlesUpdated, 1) // 仅更新未人工编辑的 pendingIg

  allItems = (await req('?topics=1')).body.items
  const fixedIg = allItems.find(it => it.id === pendingIg.id)
  assert.equal(fixedIg.title, '第一人称声控魔法对战独立游戏高能实机演示')
  assert.equal(fixedIg.sourceDescription, 'This magic game is insane😳 #gaming #explore')
  assert.equal(fixedIg.hasThumb, true)
  assert.equal(fixedIg.analysisStatus, 'analyzed')
  assert.match(fixedIg.longDescription, /67 万高赞/)

  const fixedManual = allItems.find(it => it.id === manualId)
  assert.equal(fixedManual.title, '人工钦定保留标题 Check')
  assert.match(fixedManual.longDescription, /自动补齐的一段完整 AI 看片总结/)
  assert.equal(fixedManual.hasThumb, true)

  // 验证封面接口真实返回 200 JPEG
  const thumbHttp = await fetch(`${base}/api/workbench?topicThumb=1&id=${encodeURIComponent(fixedIg.id)}`, {
    headers: { Cookie: cookie },
  })
  assert.equal(thumbHttp.status, 200)
  assert.match(thumbHttp.headers.get('content-type') || '', /image\/jpeg/)

  // 验证队列清空后再次调用 listPendingEnrichment 为 0
  const afterPending = await req('topics.listPendingEnrichment', { limit: 20 }, true)
  assert.equal(afterPending.body.totalPending, 0)

  // 4. 红队回归：正式选题卡（category === '选题'，即使为英文标题）默认不入待补全队列、不被 AI 篡改标题
  const formalTopicRes = await req('topics.add', {
    url: 'https://x.com/openai/status/1999999999999999901',
    category: '选题',
    title: 'Seedance 2.5 Official Launch Demo',
    description: '这期评测复杂运镜完全接得住，人物脸部不会串',
    recommendation: '官方首发演示值得第一时间跟进实测',
  })
  assert.equal(formalTopicRes.status, 200)
  const formalId = formalTopicRes.body.collectedId
  const pendingCheckFormal = await req('topics.listPendingEnrichment', { limit: 20 }, true)
  assert.equal(pendingCheckFormal.body.items.some(it => it.id === formalId && (it.needChineseTitle || it.needSummary)), false)

  await req('topics.applyBatchEnrichment', {
    items: [{
      id: formalId,
      title: '试图篡改正式选题的AI标题',
      forceTitle: true,
      longDescription: '试图污染正式选题的AI总结',
      whatItDoes: '试图污染正式选题的钩子',
      typeTags: ['AIGC教程'],
      cover: sampleJpg,
    }],
  }, true)
  allItems = (await req('?topics=1')).body.items
  const formalAfter = allItems.find(it => it.id === formalId)
  assert.equal(formalAfter.title, 'Seedance 2.5 Official Launch Demo')
  assert.equal(formalAfter.aiTitle || '', '')
  assert.equal(formalAfter.longDescription || '', '')
  assert.equal(formalAfter.whatItDoes || '', '')
  assert.deepEqual(formalAfter.typeTags || [], [])
  assert.equal(formalAfter.hasThumb, true)

  // 人工编辑为英文标题的参考卡同样禁止被写入 aiTitle 或被 forceTitle 覆盖，前端展示标题保持英文原样
  await req('topics.update', { id: manualId, title: 'Seedance 2.5 Official Manual English' })
  await req('topics.applyBatchEnrichment', {
    items: [{ id: manualId, title: '试图覆盖人工英文标题的AI标题', forceTitle: true }],
  }, true)
  allItems = (await req('?topics=1')).body.items
  const manualAfterEn = allItems.find(it => it.id === manualId)
  assert.equal(manualAfterEn.title, 'Seedance 2.5 Official Manual English')
  assert.equal(manualAfterEn.aiTitle || '', '')
  assert.equal(resolveDisplayTopicTitle(manualAfterEn), 'Seedance 2.5 Official Manual English')

  // AI 助手索引与媒体详情载荷同样彻底净化“接得住 / 不会串”
  const agentIdxRes = await fetch(`${base}/api/topics/agent-index`, {
    headers: { Cookie: cookie },
  })
  assert.equal(agentIdxRes.status, 200)
  const agentIdxBody = await agentIdxRes.json()
  const agentFormal = agentIdxBody.items.find(it => it.id === formalId)
  assert.equal(agentFormal.topicDescription.includes('接得住'), false)
  assert.equal(agentFormal.topicDescription.includes('不会串'), false)

  const mediaPayloadRes = await fetch(`${base}/api/topics/${encodeURIComponent(formalId)}/media-url`, {
    headers: { Cookie: cookie },
  })
  assert.equal(mediaPayloadRes.status, 200)
  const mediaPayloadBody = await mediaPayloadRes.json()
  assert.equal(mediaPayloadBody.metadata.topicDescription.includes('接得住'), false)
  assert.equal(mediaPayloadBody.metadata.topicDescription.includes('不会串'), false)

  // 5. 红队回归：混合更新计数准确（1 条仅改标题 + 1 条仅补封面 => updated=2, titlesUpdated=1, coversSaved=1）
  await req('topics.importWeeklyHot', {
    runId: 'ai-mix-count-run',
    batchId: 'b0',
    items: [
      {
        platform: 'x',
        postId: '1999999999999999902',
        url: 'https://x.com/creator/status/1999999999999999902',
        title: 'Only need Chinese title',
        author: 'creator_a',
        likes: 1200,
        thumbnail: sampleJpg,
        longDescription: '已有完整中文一段话看片总结，仅缺中文标题。',
      },
      {
        platform: 'bilibili',
        postId: 'BV1mixCov01',
        url: 'https://www.bilibili.com/video/BV1mixCov01',
        title: '已有中文标题与总结仅缺封面的测试条目',
        author: 'creator_b',
        likes: 3500,
        longDescription: '已有完整中文一段话看片总结与中文标题，仅缺封面。',
      },
    ],
  }, true)

  // 同 runId+batchId 篡改新增字段（如 toolsMentioned / duration）必须触发 409 BATCH_CONTENT_CONFLICT
  const conflictRes = await req('topics.importWeeklyHot', {
    runId: 'ai-mix-count-run',
    batchId: 'b0',
    items: [
      {
        platform: 'x',
        postId: '1999999999999999902',
        url: 'https://x.com/creator/status/1999999999999999902',
        title: 'Only need Chinese title',
        author: 'creator_a',
        likes: 1200,
        thumbnail: sampleJpg,
        longDescription: '已有完整中文一段话看片总结，仅缺中文标题。',
        toolsMentioned: ['TamperedTool'],
      },
      {
        platform: 'bilibili',
        postId: 'BV1mixCov01',
        url: 'https://www.bilibili.com/video/BV1mixCov01',
        title: '已有中文标题与总结仅缺封面的测试条目',
        author: 'creator_b',
        likes: 3500,
        longDescription: '已有完整中文一段话看片总结与中文标题，仅缺封面。',
      },
    ],
  }, true)
  assert.equal(conflictRes.status, 409)

  allItems = (await req('?topics=1')).body.items
  const onlyTitleCard = allItems.find(it => it.postId === '1999999999999999902')
  const onlyCoverCard = allItems.find(it => it.postId === 'BV1mixCov01')

  const mixEnrich = await req('topics.applyBatchEnrichment', {
    items: [
      { id: onlyTitleCard.id, title: '补齐后的精准中文标题测试条目' },
      { id: onlyCoverCard.id, cover: sampleJpg },
    ],
  }, true)
  assert.equal(mixEnrich.status, 200)
  assert.equal(mixEnrich.body.updated, 2)
  assert.equal(mixEnrich.body.titlesUpdated, 1)
  assert.equal(mixEnrich.body.coversSaved, 1)

  // 6. 红队回归：needChineseTitle 连续 3 次失败后达到 maxAttempts=3 封顶，绝不无限死循环饿死队列
  await req('topics.importWeeklyHot', {
    runId: 'ai-retry-cap-run',
    items: [
      {
        platform: 'instagram',
        postId: 'DhRetryCap03',
        url: 'https://www.instagram.com/reel/DhRetryCap03/',
        title: 'Pure English Unresolvable Title',
        author: 'retry_creator',
        likes: 88000,
        thumbnail: sampleJpg,
        longDescription: '已有中文看片总结但标题翻译模拟连续三次失败。',
      },
    ],
  }, true)
  allItems = (await req('?topics=1')).body.items
  const retryCard = allItems.find(it => it.postId === 'DhRetryCap03')
  for (let attempt = 1; attempt <= 3; attempt++) {
    const pBefore = await req('topics.listPendingEnrichment', { limit: 20, maxAttempts: 3 }, true)
    assert.equal(pBefore.body.items.some(it => it.id === retryCard.id), true)
    await req('topics.applyBatchEnrichment', {
      items: [{ id: retryCard.id, titleAnalyzeFailed: true }],
    }, true)
  }
  const pAfter3 = await req('topics.listPendingEnrichment', { limit: 20, maxAttempts: 3 }, true)
  assert.equal(pAfter3.body.items.some(it => it.id === retryCard.id), false)
})

test('Python 抓取器封面兜底、小红书搜索卡封面注入与多模态 AI 分析模块离线回归', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'vf-py-ai-analyzer-'))
  try {
    const kbJsonl = join(tmpDir, 'instagram_b001.jsonl')
    await writeFile(kbJsonl, JSON.stringify({
      id: 'instagram:De9_1Q-OCv9',
      title: '直播间桌搭里的两只 Eilik 桌面陪伴小机器人自主猜拳互动',
    }) + '\n', 'utf8')

    const pyScript = `
import json, sys
from pathlib import Path

repo = Path.cwd()
sys.path.insert(0, str(repo / "scripts"))
import vf_macmini_scraper as sc
import vf_topic_ai_analyzer as az

# 1. 小红书 /search_result/ 链接必须在 canonical_key 前规范化为真实 24 位 postId，且提取卡片封面并净化“查看翻译”
fake_clip = "data:image/jpeg;base64," + "A" * 800
xhs_norm = sc.normalize_scraped_item({
    "platform": "xiaohongshu",
    "url": "https://www.xiaohongshu.com/search_result/6abb7bcc000000001c01ec86?xsec_token=ABtest1234567890&xsec_source=",
    "title": "AI 动画分镜实测 查看翻译",
    "author": "测试创作者",
    "likes": 5200,
    "cover_data_url": fake_clip,
    "_skip_cover_inline": True,
}, "Seedance")
assert xhs_norm is not None
assert xhs_norm["sourcePostId"] == "xiaohongshu:6abb7bcc000000001c01ec86", xhs_norm["sourcePostId"]
assert "/explore/6abb7bcc000000001c01ec86" in xhs_norm["url"]
assert xhs_norm["title"] == "AI 动画分镜实测"
assert xhs_norm["thumbnail"] == fake_clip

# 2. _enforce_structural_search_risk_guards 自动为小红书搜索卡片补齐 cover_url 提取
sample_eks = 'const cards = secs.map(sec => { return { title, author, published_label: timeText, likes_label: likeText, url: href }; });'
patched_eks = sc._enforce_structural_search_risk_guards(sample_eks)
assert "cover_url" in patched_eks and "a.cover img" in patched_eks

# 3. 历史 KB jsonl 中文标题加载与黄白用词净化
kb_map = az.load_kb_chinese_titles(${JSON.stringify(tmpDir)})
assert kb_map.get("instagram:De9_1Q-OCv9") == "直播间桌搭里的两只 Eilik 桌面陪伴小机器人自主猜拳互动"
assert az.sanitize_huangbai_wording("这个模型接得住而且不会串") == "这个模型完全搞得定而且一直保持一致"

# 4. 红队回归：表情紧贴“查看翻译”、纯噪音词、双后缀清洗一致
assert az.clean_title_noise("This magic game is insane😳查看翻译") == "This magic game is insane😳"
assert az.has_meaningful_chinese_title("Insane!😳查看翻译") is False
assert az.clean_title_noise("查看翻译") == ""
assert az.has_meaningful_chinese_title("查看翻译") is False
assert az.clean_title_noise("Hello world … 更多 查看翻译") == "Hello world"
assert az.clean_title_noise("今天分享一个超强工作流… 更多 查看翻译") == "今天分享一个超强工作流"
assert az.clean_title_noise("教你如何查看翻译") == "教你如何查看翻译"

# 5. 红队回归：协议相对封面 //... 自动补 https:，blob: 无效封面自动回退 cover_data_url
proto_norm = sc.normalize_scraped_item({
    "platform": "bilibili",
    "url": "https://www.bilibili.com/video/BV1protoTest1",
    "title": "协议相对封面测试",
    "author": "UP主测试",
    "likes": 3000,
    "cover_url": "//i0.hdslb.com/bfs/archive/abc.jpg",
    "_skip_cover_inline": True,
}, "AI")
assert proto_norm["thumbnail"] == "https://i0.hdslb.com/bfs/archive/abc.jpg", proto_norm["thumbnail"]

blob_norm = sc.normalize_scraped_item({
    "platform": "instagram",
    "url": "https://www.instagram.com/reel/DhBlobTest1/",
    "title": "Blob fallback test",
    "author": "ig_creator",
    "likes": 9000,
    "cover_url": "blob:https://www.instagram.com/1234-5678",
    "cover_data_url": fake_clip,
}, "Reels刷流")
assert blob_norm["thumbnail"] == fake_clip, blob_norm["thumbnail"]

# 6. 红队回归：Gemini 调用不把 API Key 拼进 URL，改用 x-goog-api-key 请求头并挂载防重定向；无 sourcePostId 条目单字段补全与失败回执不丢失
captured_reqs = []
orig_build_opener = az.urllib.request.build_opener
class DummyResp:
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def read(self): return b'{"candidates":[{"content":{"parts":[{"text":"not valid json"}]}}]}'
class DummyOpener:
    def __init__(self, handlers): self.handlers = handlers
    def open(self, req, timeout=30):
        captured_reqs.append((req, self.handlers))
        return DummyResp()
az.urllib.request.build_opener = lambda *h: DummyOpener(h)
try:
    res_none = az.call_gemini_topic_analysis({"platform": "instagram", "title": "English"}, [], api_key="SECRET_TEST_GKEY_999", proxy_url="")
    assert res_none is None
    assert len(captured_reqs) > 0
    first_req, first_handlers = captured_reqs[0]
    assert "SECRET_TEST_GKEY_999" not in first_req.full_url, first_req.full_url
    assert "?key=" not in first_req.full_url
    assert first_req.get_header("X-goog-api-key") == "SECRET_TEST_GKEY_999"
    assert any(isinstance(h, az._NoRedirectHandler) for h in first_handlers)
finally:
    az.urllib.request.build_opener = orig_build_opener

# 验证无 sourcePostId 条目单字段回填不被 run_backfill_once 丢弃，且标题失败回传 titleAnalyzeFailed
posted_batches = []
orig_post_wb = az._post_workbench_https
orig_extract_media = az.extract_media_cover_and_frames
orig_call_gemini = az.call_gemini_topic_analysis
try:
    def fake_post(base_url, api_key, action, payload, timeout_s=45):
        if action == "topics.listPendingEnrichment":
            return {
                "ok": True,
                "totalPending": 2,
                "items": [
                    {"id": "no-cid-cover-ok", "sourcePostId": "", "url": "https://example.com/a", "title": "已有中文标题一", "needCover": True, "needSummary": False, "needChineseTitle": False},
                    {"id": "no-cid-title-fail", "sourcePostId": "", "url": "https://example.com/b", "title": "English Only Title", "longDescription": "已有总结", "needCover": False, "needSummary": False, "needChineseTitle": True},
                ],
            }
        if action == "topics.applyBatchEnrichment":
            posted_batches.extend(payload.get("items") or [])
            return {"ok": True, "updated": len(payload.get("items") or [])}
        return {}
    az._post_workbench_https = fake_post
    az.extract_media_cover_and_frames = lambda **kw: {"coverDataUrl": fake_clip if kw.get("need_cover") else "", "framesBase64": [], "duration": None, "fetchedTitle": "", "fetchedDescription": "", "fetchedAuthor": ""}
    az.call_gemini_topic_analysis = lambda **kw: None
    az.run_backfill_once("https://127.0.0.1:4173", "wb-key", limit=10, gemini_api_key="SECRET_TEST_GKEY_999", log_fn=lambda *a: None)
    assert len(posted_batches) == 2, posted_batches
    p1 = next(x for x in posted_batches if x["id"] == "no-cid-cover-ok")
    p2 = next(x for x in posted_batches if x["id"] == "no-cid-title-fail")
    assert p1["cover"] == fake_clip
    assert p2["titleAnalyzeFailed"] is True

    # 红队第2轮回归：未配置 Gemini Key 且存在 kb_results_dir 时，不白下视频抽帧、不为 hashtags 空转提交
    posted_batches.clear()
    extract_calls = []
    def spy_extract(**kw):
        extract_calls.append(kw)
        return {"coverDataUrl": "", "framesBase64": [], "duration": None, "fetchedTitle": "", "fetchedDescription": "", "fetchedAuthor": ""}
    def fake_post_nokey(base_url, api_key, action, payload, timeout_s=45):
        if action == "topics.listPendingEnrichment":
            return {
                "ok": True,
                "totalPending": 1,
                "items": [
                    {"id": "nokey-hashtag-item", "sourcePostId": "x:999888777", "url": "https://x.com/u/status/999888777", "title": "English demo with #vibecoding", "needCover": False, "needSummary": True, "needChineseTitle": True},
                ],
            }
        if action == "topics.applyBatchEnrichment":
            posted_batches.extend(payload.get("items") or [])
            return {"ok": True, "updated": 0, "skipped": len(payload.get("items") or [])}
        return {}
    az._post_workbench_https = fake_post_nokey
    az.extract_media_cover_and_frames = spy_extract
    orig_resolve_gkey = az.resolve_gemini_api_key
    az.resolve_gemini_api_key = lambda: ""
    try:
        r_nokey = az.run_backfill_once("https://127.0.0.1:4173", "wb-key", limit=10, kb_results_dir=${JSON.stringify(tmpDir)}, gemini_api_key="", log_fn=lambda *a: None)
        assert len(extract_calls) == 0, extract_calls
        assert len(posted_batches) == 0, posted_batches
        assert r_nokey["updated"] == 0, r_nokey
    finally:
        az.resolve_gemini_api_key = orig_resolve_gkey
finally:
    az._post_workbench_https = orig_post_wb
    az.extract_media_cover_and_frames = orig_extract_media
    az.call_gemini_topic_analysis = orig_call_gemini

# 7. 类型标签“AI内容（非教程）”自动归并为“AI内容”，提示词与白名单不再出现“（非教程）”
assert "AI内容" in az.ALLOWED_TYPE_TAGS
assert "AI内容（非教程）" not in az.ALLOWED_TYPE_TAGS
orig_call_g_tag = az.call_gemini_topic_analysis
orig_extract_tag = az.extract_media_cover_and_frames
try:
    az.extract_media_cover_and_frames = lambda **kw: {"coverDataUrl": fake_clip, "framesBase64": [], "duration": 12.0, "fetchedTitle": "", "fetchedDescription": "", "fetchedAuthor": ""}
    az.call_gemini_topic_analysis = lambda *a, **kw: {
        "title": "测试AI内容标签自动归一化",
        "longDescription": "这是一段用于测试类型标签自动去掉非教程后缀的完整中文看片总结。",
        "typeTags": ["AI内容（非教程）", "AI内容(非教程)"],
        "toolsMentioned": ["Seedance"],
    }
    tag_out = az.analyze_single_topic_item(
        {"id": "tag-legacy-1", "platform": "instagram", "url": "https://www.instagram.com/reel/TagTest1/", "title": "English title"},
        api_key="DUMMY_KEY",
    )
    assert tag_out is not None
    assert tag_out.get("typeTags") == ["AI内容"], tag_out
finally:
    az.call_gemini_topic_analysis = orig_call_g_tag
    az.extract_media_cover_and_frames = orig_extract_tag

print("PY_AI_ANALYZER_OK")
`
    const repoRoot = fileURLToPath(new URL('..', import.meta.url))
    const { stdout } = await execFileAsync('python3', ['-c', pyScript], {
      cwd: repoRoot,
      timeout: 20000,
    })
    assert.match(stdout, /PY_AI_ANALYZER_OK/)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})
