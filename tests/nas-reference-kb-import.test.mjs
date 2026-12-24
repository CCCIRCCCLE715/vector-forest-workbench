import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// 最小有效 JPEG 头尾字节（供 imageType 校验通过）
const SAMPLE_JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
  Buffer.alloc(600, 0x55),
  Buffer.from([0xff, 0xd9]),
])

test('NAS 参考视频总库替换导入、旧库索引自动补列与 AI 检索新字段全链路校验', async () => {
  const workRoot = await mkdtemp(join(tmpdir(), 'vf-nas-kb-test-'))
  const dataDir = join(workRoot, 'data')
  const kbDir = join(workRoot, 'nas-kb')
  await mkdir(dataDir, { recursive: true })
  await mkdir(join(kbDir, 'data'), { recursive: true })
  await mkdir(join(kbDir, 'covers'), { recursive: true })

  // 1. 模拟线上旧版 SQLite（topics_index 尚未包含新拆解列）
  const sqlitePath = join(dataDir, 'workbench.sqlite')
  {
    const legacyDb = new DatabaseSync(sqlitePath)
    legacyDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE kv_documents (
        key TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        etag TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE topics_index (
        id TEXT PRIMARY KEY,
        library_kind TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT '',
        source_post_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        source_author TEXT NOT NULL DEFAULT '',
        source_description TEXT NOT NULL DEFAULT '',
        topic_description TEXT NOT NULL DEFAULT '',
        reasons_text TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        likes INTEGER,
        published_at TEXT NOT NULL DEFAULT '',
        collected_on TEXT NOT NULL DEFAULT '',
        owner_id TEXT NOT NULL DEFAULT '',
        owner_name TEXT NOT NULL DEFAULT '',
        month TEXT NOT NULL DEFAULT '',
        week_start TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        resolved_url TEXT NOT NULL DEFAULT '',
        media_type TEXT NOT NULL DEFAULT 'video',
        media_key TEXT NOT NULL DEFAULT '',
        thumb_key TEXT NOT NULL DEFAULT '',
        media_status TEXT NOT NULL DEFAULT 'none',
        linked_project_ids TEXT NOT NULL DEFAULT '[]',
        is_deleted INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `)
    const now = '2026-12-20T08:00:00.000Z'
    const accountsPayload = {
      users: [
        { id: 'u-hb', name: '黄白', username: 'hb@example.com' },
        { id: 'u-zy', name: '正源', username: 'zy@example.com' },
        { id: 'u-bp', name: '豹朴', username: 'bp@example.com' },
        { id: 'u-yl', name: '奕伶', username: 'yl@example.com' },
      ],
    }
    const workbenchPayload = {
      members: accountsPayload.users.map(u => ({ ...u, accountId: u.id })),
      projects: [{ id: 'proj-1', name: 'Seedance 创意广告实测', month: '2026-12' }],
    }
    const initialTopics = {
      revision: 10,
      excluded: [],
      items: [
        // A: 线上正式选题（命中 KB，应保留为选题、保留立项与缓存视频，并无损补齐拆解新字段）
        {
          id: 'formal-topic-1',
          url: 'https://www.xiaohongshu.com/explore/6b23d4610000000013008a93',
          sourcePostId: 'xiaohongshu:6b23d4610000000013008a93',
          category: '选题',
          title: '我们准备拍的正式选题标题',
          description: '用真实产品实测 Seedance 一镜到底工作流',
          meetingDecision: '已定题',
          promotedProjectId: 'proj-1',
          promotedProjectIds: ['proj-1'],
          projectIds: ['proj-1'],
          mediaKey: 'topic-media/protected/formal-topic-1.mp4',
          mediaStatus: 'ready',
          owner: { id: 'u-hb', name: '黄白' },
          collectedOn: '2026-12-18',
          weekStart: '2026-12-17',
          month: '2026-12',
          createdAt: now,
          recommendations: [{ id: 'r1', accountId: 'u-hb', author: '黄白', text: '值得立项深挖', createdAt: now }],
          favorites: ['黄白'],
          favoriteIds: ['u-hb'],
          comments: [{ id: 'c1', author: '正源', accountId: 'u-zy', text: '已排期', createdAt: now }],
        },
        // B: 线上原有参考视频（命中 KB，有关联项目与收藏，应保留原 id 与关联并补齐拆解字段）
        {
          id: 'online-ref-keep-id',
          url: 'https://www.instagram.com/reel/DeFtavMuweb/',
          sourcePostId: 'instagram:DeFtavMuweb',
          category: '参考',
          title: '旧短标题',
          favoriteTheme: '影视创作',
          projectIds: ['proj-1'],
          favorites: ['正源'],
          favoriteIds: ['u-zy'],
          owner: { id: 'u-zy', name: '正源' },
          collectedOn: '2026-12-10',
          weekStart: '2026-12-10',
          month: '2026-12',
          createdAt: now,
          recommendations: [{ id: 'r2', accountId: 'u-zy', author: '正源', sourceType: 'browser-favorite', text: '收藏夹自动收录 · 影视创作', createdAt: now }],
          comments: [{ id: 'c2', author: '豹朴', accountId: 'u-bp', text: '转场很丝滑', createdAt: now }],
        },
        // C: 线上低赞参考视频（在 KB cleaned_out_videos 中，应被移除）
        {
          id: 'online-ref-low-likes',
          url: 'https://www.xiaohongshu.com/explore/6a0000000000000000000123',
          sourcePostId: 'xiaohongshu:6a0000000000000000000123',
          category: '参考',
          title: '低赞日常无关帖',
          likes: 45,
          owner: { id: 'u-yl', name: '奕伶' },
          collectedOn: '2026-11-05',
          weekStart: '2026-11-05',
          month: '2026-11',
          createdAt: now,
          recommendations: [],
          favorites: [],
          comments: [],
        },
      ],
    }
    const ins = legacyDb.prepare('INSERT INTO kv_documents (key, payload, revision, etag, updated_at) VALUES (?, ?, ?, ?, ?)')
    ins.run('accounts.json', JSON.stringify(accountsPayload), 1, 'etag-a', now)
    ins.run('workbench.json', JSON.stringify(workbenchPayload), 1, 'etag-w', now)
    ins.run('topics.json', JSON.stringify(initialTopics), 10, 'etag-t', now)
    legacyDb.close()
  }

  // 2. 准备模拟 NAS topic-reference-kb 数据与封面
  await writeFile(join(kbDir, 'covers', 'xhs_formal.jpg'), SAMPLE_JPEG)
  await writeFile(join(kbDir, 'covers', 'ig_transition.jpg'), SAMPLE_JPEG)
  await writeFile(join(kbDir, 'covers', 'web_apple_neo.jpg'), SAMPLE_JPEG)

  const kbLibrary = [
    {
      id: 'xiaohongshu:6b23d4610000000013008a93',
      platform: 'xiaohongshu',
      post_id: '6b23d4610000000013008a93',
      url: 'https://www.xiaohongshu.com/explore/6b23d4610000000013008a93?xsec_token=AbCdEfGhIjKlMnOp123456&xsec_source=pc_search',
      app_deeplink: 'xhsdiscover://item/6b23d4610000000013008a93',
      permanent_search_url: 'https://www.xiaohongshu.com/search_result?keyword=Seedance&type=51',
      title: 'KB 补全标题',
      author: 'AI导演小李',
      description: '原帖完整图文描述 #Seedance #AIGC',
      hashtags: ['#Seedance', '#AIGC'],
      type_tags: ['AIGC教程'],
      long_description: '这是一条深度拆解的 Seedance 一镜到底实操教程，前3秒直接放出成片对比抓住注意力。',
      what_it_does: '前3秒成片与提示词同屏对比展示一镜到底运镜。',
      what_it_teaches: '用角色资产图加五段式时间轴控制镜头衔接。',
      why_its_good: '对比直观，干货密度极高，适合做实测切入。',
      spoken_and_visual_notes: '0-3s 成品展示；4-25s 拆解提示词结构。',
      tools_mentioned: ['Seedance 2.5'],
      contributors: ['黄白', '奕伶'],
      primary_month: '2026-12',
      months: ['2026-12'],
      likes: 18500,
      comments: 420,
      views: 260000,
      published_at: '2026-12-15',
      cover_path: 'covers/xhs_formal.jpg',
      entry_types: ['topic'],
      team_summary: '实操很强',
      team_topic_suggestion: '可以做一期同款产品广告实测',
      duration_sec: 68.4,
      analysis_status: 'analyzed',
      analysis_basis: 'full_video',
    },
    {
      id: 'instagram:DeFtavMuweb',
      platform: 'instagram',
      post_id: 'DeFtavMuweb',
      url: 'https://www.instagram.com/reel/DeFtavMuweb/',
      app_deeplink: 'instagram://reel?id=DeFtavMuweb',
      permanent_search_url: 'https://www.instagram.com/reel/DeFtavMuweb/',
      title: '桌面撒盐无缝俯冲转场至夕阳麦田航拍',
      author: '@nikolaisavic',
      description: 'Where to cook next? #transition',
      hashtags: ['#transition'],
      type_tags: ['其他灵感', '设计教程'],
      long_description: '前3秒往深棕木桌撒盐粒，镜头垂直俯冲无缝匹配切换到夕阳农田干草捆高空航拍。',
      what_it_does: '桌面撒盐俯冲无缝衔接农田干草捆无人机镜头。',
      what_it_teaches: '利用色彩肌理相似与同向推镜实现跨尺度匹配转场。',
      why_its_good: '尺度骤然放大数万倍带来极强视觉爽感。',
      spoken_and_visual_notes: '全程卡点配乐无口播。',
      tools_mentioned: ['CapCut'],
      contributors: ['正源', '鲍朴'],
      primary_month: '2026-12',
      months: ['2026-11', '2026-12'],
      likes: 1484185,
      comments: 2303,
      views: null,
      published_at: '2026-10-05',
      cover_path: 'covers/ig_transition.jpg',
      entry_types: ['reference'],
      team_summary: '这种无缝转场非常适合用 AI 首尾帧复刻',
      team_topic_suggestion: '',
      duration_sec: 14.8,
      analysis_status: 'analyzed',
      analysis_basis: 'full_video',
    },
    {
      id: 'tiktok:7711168521429863688',
      platform: 'tiktok',
      post_id: '7711168521429863688',
      url: 'https://www.tiktok.com/@theappleuniverse/video/7711168521429863688',
      app_deeplink: '',
      permanent_search_url: 'https://www.tiktok.com/@theappleuniverse/video/7711168521429863688',
      title: 'MacBook Neo 官方宣传片视觉与动效参考',
      author: 'apple',
      description: 'MacBook Neo | A new chapter #Apple',
      hashtags: ['#Apple'],
      type_tags: ['VibeCoding教程', '其他灵感'],
      long_description: '三百二十万赞 MacBook Neo 概念短片，暗场手指拉开紫粉微光缝隙点亮屏幕，随后白场微距三维拟物动效卡点。',
      what_it_does: '暗场撕封条开屏切入，结合人手互动与三维微距动效展示硬件美学。',
      what_it_teaches: '真实手部交互加超现实微观动态图形的科技产品包装手法。',
      why_its_good: '打破枯燥参数罗列，把硬件拍出灵动玩具触感。',
      spoken_and_visual_notes: '前半段纯音效，30秒切入电子女声卡点。',
      tools_mentioned: ['Blender', 'After Effects'],
      contributors: ['弈伶'],
      primary_month: '2026-11',
      months: ['2026-11'],
      likes: 3200000,
      comments: 13000,
      views: 18300000,
      published_at: '2026-11-23',
      cover_path: 'covers/web_apple_neo.jpg',
      entry_types: ['reference'],
      team_summary: '260万赞苹果极简产品动效标杆',
      team_topic_suggestion: '',
      duration_sec: 54.3,
      analysis_status: 'analyzed',
      analysis_basis: 'full_video',
    },
  ]

  const kbCleaned = [
    {
      id: 'xiaohongshu:6a0000000000000000000123',
      platform: 'xiaohongshu',
      url: 'https://www.xiaohongshu.com/explore/6a0000000000000000000123',
      title: '低赞日常无关帖',
      author: '路人甲',
      likes: 45,
      clean_reason: 'hard_threshold_xhs_lt_1000',
    },
    {
      id: 'douyin:7700000000000000999',
      platform: 'douyin',
      url: 'https://www.douyin.com/video/7700000000000000999',
      title: '黄白自己的作品',
      author: '黄白AIGC',
      likes: 25000,
      clean_reason: 'own_video',
    },
  ]

  await writeFile(join(kbDir, 'data', 'reference_library.json'), JSON.stringify(kbLibrary, null, 2))
  await writeFile(join(kbDir, 'data', 'cleaned_out_videos.json'), JSON.stringify(kbCleaned, null, 2))

  const prevEnv = process.env.WORKBENCH_DATA
  process.env.WORKBENCH_DATA = dataDir

  const { closeDatabase } = await import('../db.mjs')
  const { importNasReferenceKb } = await import('../scripts/import-nas-reference-kb.mjs')
  const { readTopics, getTopicsAgentIndex, getTopicMediaUrlPayload } = await import('../topics.mjs')

  try {
    closeDatabase()
    const summary1 = await importNasReferenceKb({ kbDir, log: () => {} })
    assert.equal(summary1.formalTopicsKept, 1)
    assert.equal(summary1.formalTopicsEnrichedFromNas, 1)
    assert.equal(summary1.referencesUpgradedInPlace, 1)
    assert.equal(summary1.referencesAddedFromOldWeb, 1)
    assert.equal(summary1.referencesCleanedOutRemoved, 1)
    assert.equal(summary1.referencesTotalAfterReplace, 2)
    assert.equal(summary1.excludedOwnAdded, 1)
    assert.equal(summary1.coversUploaded, 3)

    const after1 = await readTopics()
    assert.equal(after1.items.length, 3)

    // 校验正式选题保留原标题、选题描述、立项与缓存视频，并补齐新拆解字段与 xsec_token
    const formal = after1.items.find(i => i.id === 'formal-topic-1')
    assert.ok(formal)
    assert.equal(formal.category, '选题')
    assert.equal(formal.title, '我们准备拍的正式选题标题')
    assert.equal(formal.description, '用真实产品实测 Seedance 一镜到底工作流')
    assert.equal(formal.mediaKey, 'topic-media/protected/formal-topic-1.mp4')
    assert.deepEqual(formal.promotedProjectIds, ['proj-1'])
    assert.deepEqual(formal.typeTags, ['AIGC教程'])
    assert.match(formal.url, /xsec_token=AbCdEfGhIjKlMnOp123456/)
    assert.equal(formal.appDeeplink, 'xhsdiscover://item/6b23d4610000000013008a93')
    assert.equal(formal.likes, 18500)
    assert.equal(formal.sourceComments, 420)
    assert.equal(formal.sourceViews, 260000)

    // 校验原有参考视频保留原 ID、项目参考关联、收藏、团队评论，并升级标题与拆解字段
    const upgradedRef = after1.items.find(i => i.id === 'online-ref-keep-id')
    assert.ok(upgradedRef)
    assert.equal(upgradedRef.category, '参考')
    assert.equal(upgradedRef.title, '桌面撒盐无缝俯冲转场至夕阳麦田航拍')
    assert.deepEqual(upgradedRef.projectIds, ['proj-1'])
    assert.deepEqual(upgradedRef.favorites, ['正源'])
    assert.equal(upgradedRef.comments.length, 1)
    assert.equal(upgradedRef.comments[0].text, '转场很丝滑')
    assert.equal(upgradedRef.sourceComments, 2303)
    assert.deepEqual(upgradedRef.contributors, ['正源', '豹朴'])
    assert.ok(upgradedRef.recommendations.some(r => r.author === '豹朴' && r.accountId === 'u-bp'))

    // 校验旧网页端新增合并参考卡及名字标准化（弈伶 -> 奕伶）
    const addedWebRef = after1.items.find(i => i.sourcePostId === 'tiktok:7711168521429863688')
    assert.ok(addedWebRef)
    assert.equal(addedWebRef.owner.id, 'u-yl')
    assert.equal(addedWebRef.owner.name, '奕伶')
    assert.equal(addedWebRef.sourceViews, 18300000)
    assert.deepEqual(addedWebRef.toolsMentioned, ['Blender', 'After Effects'])
    assert.equal(addedWebRef.hasThumb, true)

    // 校验幂等重跑：ID 与条数完全稳定不变
    const summary2 = await importNasReferenceKb({ kbDir, log: () => {} })
    const after2 = await readTopics()
    assert.equal(after2.items.length, 3)
    assert.equal(summary2.referencesUpgradedInPlace, 2)
    assert.equal(summary2.referencesAddedFromOldWeb, 0)
    assert.equal(after2.items.find(i => i.sourcePostId === 'tiktok:7711168521429863688')?.id, addedWebRef.id)

    // 校验 /api/topics/agent-index 新字段检索（按 typeTag、工具关键词、成员 contributors、多月份 months）
    const byType = getTopicsAgentIndex(new URLSearchParams({ libraryKind: 'reference', typeTag: 'VibeCoding教程' }))
    assert.equal(byType.total, 1)
    assert.equal(byType.items[0].id, addedWebRef.id)
    assert.match(byType.items[0].longDescription, /MacBook Neo/)
    assert.deepEqual(byType.items[0].toolsMentioned, ['Blender', 'After Effects'])

    const byToolKw = getTopicsAgentIndex(new URLSearchParams({ q: 'Blender 微距动效' }))
    assert.equal(byToolKw.total, 1)
    assert.equal(byToolKw.items[0].id, addedWebRef.id)

    const byMergedMember = getTopicsAgentIndex(new URLSearchParams({ member: '豹朴' }))
    assert.equal(byMergedMember.total, 1)
    assert.equal(byMergedMember.items[0].id, 'online-ref-keep-id')

    const byMultiMonth = getTopicsAgentIndex(new URLSearchParams({ month: '2026-11' }))
    assert.equal(byMultiMonth.total, 2) // ig_transition (months: 11, 12) + web_apple_neo (11)

    const mediaPayload = await getTopicMediaUrlPayload(addedWebRef.id, 'http://127.0.0.1:4173')
    assert.equal(mediaPayload.metadata.sourceViews, 18300000)
    assert.deepEqual(mediaPayload.metadata.typeTags, ['VibeCoding教程', '其他灵感'])
  } finally {
    closeDatabase()
    if (prevEnv === undefined) delete process.env.WORKBENCH_DATA
    else process.env.WORKBENCH_DATA = prevEnv
    await rm(workRoot, { recursive: true, force: true })
  }
})
