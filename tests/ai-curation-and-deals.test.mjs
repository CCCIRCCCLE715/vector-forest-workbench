import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('AI 选品策略配置、黄白账号画像默认值、待拍商单联动下发与双轨精筛排序闭环', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'vf-ai-curation-'))
  process.env.WORKBENCH_DATA = dataDir
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  process.env.VF_AUTOMATION_API_KEY = 'qa-curation-secret-key'

  const { api } = await import('../server.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  t.after(async () => {
    delete process.env.WORKBENCH_DATA
    delete process.env.VF_DISABLE_ASYNC_ENRICH
    delete process.env.VF_AUTOMATION_API_KEY
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    rmSync(dataDir, { recursive: true, force: true })
  })

  let cookie = ''
  async function req(actionOrQuery, input, asWorker = false) {
    const isQuery = actionOrQuery.startsWith('?')
    const headers = {}
    if (asWorker) headers['X-VF-Automation-Key'] = 'qa-curation-secret-key'
    else if (cookie) headers.Cookie = cookie
    let res
    if (isQuery) {
      res = await fetch(baseUrl + '/api/workbench' + actionOrQuery, { headers })
    } else {
      headers['Content-Type'] = 'application/json'
      res = await fetch(baseUrl + '/api/workbench', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: actionOrQuery, input }),
      })
    }
    const setCookie = res.headers.get('set-cookie')
    if (setCookie) cookie = setCookie.split(';')[0]
    const data = await res.json().catch(() => ({}))
    return { status: res.status, data }
  }

  // 1. 注册并检查默认配置已预填黄白选品画像与 aiCuration 默认值
  const reg = await req('account.register', { name: '黄白', email: 'hb-curation@example.org', password: 'testpassword123' })
  assert.equal(reg.status, 200)

  const initMon = await req('?opsMonitor=1')
  assert.equal(initMon.status, 200)
  assert.equal(initMon.data.config.aiCuration.enabled, true)
  assert.equal(initMon.data.config.aiCuration.keepPerRun, 10)
  assert.equal(initMon.data.config.aiCuration.hotSlots, 7)
  assert.equal(initMon.data.config.aiCuration.darkHorseSlots, 3)
  assert.equal(initMon.data.config.aiCuration.maxOtherInspiration, 2)
  assert.equal(initMon.data.config.aiCuration.otherInspirationMaxPercent, 20)
  assert.equal(initMon.data.config.aiCuration.otherInspirationMinScore, 4)
  assert.equal(initMon.data.config.aiCuration.minMatchScore, 3)
  assert.deepEqual(initMon.data.config.aiCuration.categoryWeights, {
    AIGC教程: 'high',
    VibeCoding教程: 'high',
    设计教程: 'medium',
    AI办公教程: 'medium',
    AI内容: 'medium',
    其他灵感: 'low',
  })
  assert.equal(initMon.data.config.aiCuration.skipFeedKeywordFilter, true)
  assert.equal(initMon.data.config.aiCuration.linkActiveDeals, true)
  assert.match(initMon.data.config.aiCuration.profilePrompt, /我是黄白/)
  assert.match(initMon.data.config.aiCuration.profilePrompt, /高权重.*AIGC教程.*VibeCoding教程/)
  assert.match(initMon.data.config.aiCuration.profilePrompt, /中权重.*设计教程.*AI办公教程.*AI内容/)
  assert.match(initMon.data.config.aiCuration.profilePrompt, /仅选最优秀的/)
  assert.match(initMon.data.config.aiCuration.profilePrompt, /不一定非得是教程/)
  assert.doesNotMatch(initMon.data.config.aiCuration.profilePrompt, /明确排除/)
  assert.equal(initMon.data.activeDealsSummary.count, 0)

  // 验证前端 pageResult('opsMonitor', ...) 保留 activeDealsSummary 不被白名单洗掉
  const { pageResult } = await import('../src/page-data.js')
  const mappedPage = pageResult('opsMonitor', {
    activeDealsSummary: { enabled: true, windowDays: 30, count: 1, items: [{ id: 'd1', client: '即梦' }] },
  })
  assert.equal(mappedPage.activeDealsSummary.count, 1)
  assert.equal(mappedPage.activeDealsSummary.items[0].client, '即梦')

  // 2. 新建未来 10 天待拍商单 + 3 天前过期商单 + 无日期商单 + 已交付商单 + 60 天后远期商单
  const fmtShanghaiOffset = days => {
    const shParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date())
    const byT = Object.fromEntries(shParts.map(p => [p.type, p.value]))
    const d = new Date(Date.UTC(Number(byT.year), Number(byT.month) - 1, Number(byT.day) + days))
    return d.toISOString().slice(0, 10)
  }
  const nearDealRes = await req('deals.save', {
    client: '即梦 Seedance',
    title: 'Seedance 实拍转电影感合作',
    status: '已定题',
    deliveryDate: fmtShanghaiOffset(10),
    brief: '主打实拍转超现实与电影画面，展示人物一致与镜头张力。',
  })
  assert.equal(nearDealRes.status, 200)
  await req('deals.save', {
    client: '已过期品牌',
    title: '三天前已过交付日',
    status: '已定题',
    deliveryDate: fmtShanghaiOffset(-3),
    brief: '过期商单不应进入未来窗口',
  })
  await req('deals.save', {
    client: '未定日期品牌',
    title: '未填交付日期',
    status: '已定题',
    deliveryDate: '',
    brief: '无日期商单不应进入未来窗口',
  })
  await req('deals.save', {
    client: '已完结旧品牌',
    title: '旧合作',
    status: '已交付',
    deliveryDate: fmtShanghaiOffset(5),
    brief: '已完成不应参与匹配',
  })
  await req('deals.save', {
    client: '远期品牌',
    title: '两个月后合作',
    status: '待提案',
    deliveryDate: fmtShanghaiOffset(60),
    brief: '超出 30 天窗口',
  })

  // 3. 保存自定义 AI 选品配置并验证运维监控摘要立刻可见活跃商单与配置项
  const saveCfg = await req('topics.saveWeeklyHotConfig', {
    rules: [
      {
        id: 'rule-feed-noon',
        name: '海外刷流·午间档',
        mode: 'feed',
        enabled: true,
        frequency: 'daily',
        runTime: '12:30',
        platforms: ['x', 'tiktok', 'instagram'],
        thresholds: { minLikes: { x: 500, instagram: 1000, tiktok: 3000 } },
        overseas: { autoBookmark: false, feedStepsPerPlatform: 25 },
      },
    ],
    aiCuration: {
      enabled: true,
      model: 'neon',
      profilePrompt: '【测试画像】重点找能拆成 3 步教程的 AIGC 与 Vibe Coding 案例。',
      keepPerRun: 12,
      hotSlots: 8,
      darkHorseSlots: 4,
      maxOtherInspiration: 2,
      otherInspirationMaxPercent: 30,
      otherInspirationMinScore: 3,
      categoryWeights: {
        AIGC教程: 'high',
        VibeCoding教程: 'high',
        设计教程: 'high',
        AI办公教程: 'medium',
        AI内容: 'medium',
        其他灵感: 'low',
      },
      minMatchScore: 3,
      skipFeedKeywordFilter: true,
      linkActiveDeals: true,
      dealWindowDays: 30,
    },
  })
  assert.equal(saveCfg.status, 200)
  assert.equal(saveCfg.data.config.aiCuration.model, 'neon')
  assert.equal(saveCfg.data.config.aiCuration.keepPerRun, 12)
  assert.equal(saveCfg.data.config.aiCuration.otherInspirationMaxPercent, 30)
  assert.equal(saveCfg.data.config.aiCuration.otherInspirationMinScore, 3)
  assert.equal(saveCfg.data.config.aiCuration.categoryWeights.设计教程, 'high')
  assert.equal(saveCfg.data.config.rules[0].overseas.feedStepsPerPlatform, 25)

  const monAfter = await req('?opsMonitor=1')
  assert.equal(monAfter.status, 200)
  assert.equal(monAfter.data.activeDealsSummary.count, 1)
  assert.equal(monAfter.data.activeDealsSummary.items[0].client, '即梦 Seedance')

  // 4. 连续派发两条刷流任务，验证首次领单（workerHeartbeat）与续领下一单（updateWorkerTask claimNext=true）均携带 aiCuration 与未来 30 天活跃商单
  const enq = await req('ops.enqueueTask', { ruleId: 'rule-feed-noon' })
  assert.equal(enq.status, 200)
  const enq2 = await req('ops.enqueueTask', { ruleId: 'rule-feed-noon' })
  assert.equal(enq2.status, 200)
  const hb = await req('ops.workerHeartbeat', {
    workerId: 'macmini',
    state: 'idle',
    xAccount: 'ok',
    tiktokAccount: 'ok',
    instagramAccount: 'ok',
    claimNext: true,
  }, true)
  assert.equal(hb.status, 200)
  assert.ok(hb.data.claimedTask, '应领到刷流任务')
  assert.equal(hb.data.activeDeals.length, 1)
  assert.equal(hb.data.activeDeals[0].client, '即梦 Seedance')
  assert.equal(hb.data.claimedTask.aiCuration.model, 'neon')
  assert.equal(hb.data.claimedTask.aiCuration.keepPerRun, 12)
  assert.equal(hb.data.claimedTask.activeDeals.length, 1)
  assert.equal(hb.data.claimedTask.activeDeals[0].client, '即梦 Seedance')

  // 4.1 校验超过 6000 字的选品手册在严格保存时被拦截提示
  const tooLongSave = await req('topics.saveWeeklyHotConfig', {
    aiCuration: { profilePrompt: '甲'.repeat(6005) },
  })
  assert.equal(tooLongSave.status, 400)
  assert.match(tooLongSave.data.error || '', /6000/)

  // 5. 入库接口持久化 AI 评分、双轨标记与命中商单标签
  const ing = await req('topics.importWeeklyHot', {
    runId: hb.data.claimedTask.id,
    taskId: hb.data.claimedTask.id,
    attemptId: hb.data.claimedTask.attemptId,
    platforms: ['x'],
    items: [
      {
        platform: 'x',
        url: 'https://x.com/demo/status/999000111222',
        title: '三步把手机实拍转成赛博电影镜头',
        author: 'demo',
        likes: 1800,
        captureMode: 'feed_scroll',
        typeTags: ['AIGC教程'],
        aiMatchScore: 5,
        aiTutorialScore: 5,
        aiViralScore: 4,
        aiCurationSlot: 'deal_match',
        aiCurationReason: '可直接改编为即梦实拍转电影感商单开头案例',
        matchedDeals: [{ dealId: nearDealRes.data.savedId, client: '即梦 Seedance', angle: '实拍转电影镜头对比' }],
      },
    ],
  }, true)
  assert.equal(ing.status, 200)
  assert.equal(ing.data.added, 1)

  // 5.1 完成第一单并连续领第二单，验证 nextTask 同样携带 aiCuration 与 activeDeals
  const doneAndNext = await req('ops.updateWorkerTask', {
    taskId: hb.data.claimedTask.id,
    attemptId: hb.data.claimedTask.attemptId,
    status: 'succeeded',
    claimNext: true,
  }, true)
  assert.equal(doneAndNext.status, 200)
  assert.ok(doneAndNext.data.nextTask, '应连续领到第二单')
  assert.equal(doneAndNext.data.nextTask.aiCuration.model, 'neon')
  assert.equal(doneAndNext.data.nextTask.activeDeals.length, 1)
  assert.equal(doneAndNext.data.nextTask.activeDeals[0].client, '即梦 Seedance')

  const topicsRes = await req('?topics=1')
  const savedTopic = topicsRes.data.items.find(it => it.url.includes('999000111222'))
  assert.ok(savedTopic)
  assert.equal(savedTopic.aiMatchScore, 5)
  assert.equal(savedTopic.aiTutorialScore, 5)
  assert.equal(savedTopic.aiCurationSlot, 'deal_match')
  assert.equal(savedTopic.matchedDeals[0].client, '即梦 Seedance')
  assert.match(savedTopic.recommendations[0].text, /适配商单：即梦 Seedance/)

  // 6. 校验 Python 端双轨精筛算法（商单绿色通道 + 匹配分剔除 + 7 高热 + 3 黑马 + 其他灵感上限 <= 2）
  const pyCheck = `
import json, sys
sys.path.insert(0, 'scripts')
from vf_topic_ai_analyzer import curate_and_rank_items, resolve_curation_model_chain

assert resolve_curation_model_chain('neon')[0] == 'gemini-3.1-pro-preview'

items = [
    # 1 条高赞但匹配度仅 2 分 -> 必须淘汰
    {"sourcePostId": "bad-viral", "likes": 999999, "aiMatchScore": 2, "aiTutorialScore": 1, "aiViralScore": 5, "typeTags": ["其他灵感"]},
    # 1 条赞数一般但命中商单 -> 必须走绿色通道保留且排第一
    {"sourcePostId": "deal-1", "likes": 1200, "aiMatchScore": 4, "aiTutorialScore": 4, "aiViralScore": 3, "typeTags": ["AIGC教程"], "matchedDeals": [{"dealId": "d1", "client": "即梦"}]},
    # 1 条普通 3 分「其他灵感」 -> 仅选最优秀的，应直接被过滤
    {"sourcePostId": "other-mediocre", "likes": 90000, "aiMatchScore": 3, "aiTutorialScore": 3, "aiViralScore": 4, "typeTags": ["其他灵感"]},
    # 4 条高赞高分「其他灵感」 -> 20% 上限（10条最多2条），其余必须被教程类替补
    {"sourcePostId": "other-1", "likes": 80000, "aiMatchScore": 4, "aiTutorialScore": 4, "aiViralScore": 5, "typeTags": ["其他灵感"]},
    {"sourcePostId": "other-2", "likes": 70000, "aiMatchScore": 5, "aiTutorialScore": 4, "aiViralScore": 5, "typeTags": ["其他灵感"]},
    {"sourcePostId": "other-3", "likes": 60000, "aiMatchScore": 4, "aiTutorialScore": 4, "aiViralScore": 5, "typeTags": ["其他灵感"]},
    {"sourcePostId": "other-4", "likes": 50000, "aiMatchScore": 4, "aiTutorialScore": 4, "aiViralScore": 5, "typeTags": ["其他灵感"]},
    # 7 条高热教程候选
    *[{"sourcePostId": f"hot-{i}", "likes": 30000 - i * 1000, "aiMatchScore": 3, "aiTutorialScore": 3, "aiViralScore": 4, "typeTags": ["AIGC教程"]} for i in range(7)],
    # 3 条低赞但教程/案例转化度与匹配度双满分的黑马候选（高权重 AIGC/VibeCoding 应优先于同分中权重）
    {"sourcePostId": "med-same-score", "likes": 1500, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 4, "typeTags": ["设计教程"]},
    *[{"sourcePostId": f"dh-{i}", "likes": 1100 + i * 50, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 4, "typeTags": ["VibeCoding教程"]} for i in range(3)],
]

kept, dropped = curate_and_rank_items(items, {
    "enabled": True,
    "keepPerRun": 10,
    "hotSlots": 7,
    "darkHorseSlots": 3,
    "maxOtherInspiration": 5,
    "minMatchScore": 3,
})

kept_ids = [x["sourcePostId"] for x in kept]
dropped_ids = [x["sourcePostId"] for x in dropped]

assert "bad-viral" in dropped_ids, "低匹配高赞必须被剔除"
assert "other-mediocre" in dropped_ids, "普通3分其他灵感不得入选"
assert kept_ids[0] == "deal-1" and kept[0]["aiCurationSlot"] == "deal_match", "商单绿色通道必须排第一且不占常规10条名额"
assert len(kept) == 11, f"商单1条 + 常规10条应共11条，实际 {len(kept)}"
other_kept = [x for x in kept if x.get("typeTags") == ["其他灵感"]]
assert len(other_kept) == 2, f"其他灵感即使配置5条也必须被20%硬上限控制在2条，实际 {len(other_kept)}"
dh_kept = [x["sourcePostId"] for x in kept if x.get("aiCurationSlot") == "dark_horse"]
assert set(dh_kept) == {"dh-0", "dh-1", "dh-2"}, f"同分时高权重VibeCoding黑马应优先于中权重设计，实际 {dh_kept}"

# 小批次测试：2 条 AIGC + 2 条高分其他灵感 -> 其他灵感必须严格 <= 20%（不得出现 2/4=50%）
small_items = [
    {"sourcePostId": "sm-a1", "likes": 5000, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 4, "typeTags": ["AIGC教程"]},
    {"sourcePostId": "sm-a2", "likes": 4000, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 4, "typeTags": ["AIGC教程"]},
    {"sourcePostId": "sm-o1", "likes": 9000, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 5, "typeTags": ["其他灵感"]},
    {"sourcePostId": "sm-o2", "likes": 8000, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 5, "typeTags": ["其他灵感"]},
]
sm_kept, _ = curate_and_rank_items(small_items, {"enabled": True, "keepPerRun": 10, "hotSlots": 7, "darkHorseSlots": 3, "maxOtherInspiration": 2, "minMatchScore": 3})
sm_other = [x for x in sm_kept if x.get("typeTags") == ["其他灵感"]]
assert len(sm_other) == 0 and len(sm_kept) == 2, f"小批次2条教程时其他灵感必须为0条(<=20%)，实际 {len(sm_other)}/{len(sm_kept)}"

# 4 条教程 + 2 条其他灵感 -> 最多留 1 条其他灵感（1/5 = 20%）
mid_items = [
    *[{"sourcePostId": f"md-a{i}", "likes": 5000 - i * 100, "aiMatchScore": 4, "aiTutorialScore": 4, "aiViralScore": 4, "typeTags": ["AIGC教程"]} for i in range(4)],
    {"sourcePostId": "md-o1", "likes": 9000, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 5, "typeTags": ["其他灵感"]},
    {"sourcePostId": "md-o2", "likes": 8000, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 5, "typeTags": ["其他灵感"]},
]
md_kept, _ = curate_and_rank_items(mid_items, {"enabled": True, "keepPerRun": 10, "hotSlots": 7, "darkHorseSlots": 3, "maxOtherInspiration": 2, "minMatchScore": 3})
md_other = [x for x in md_kept if x.get("typeTags") == ["其他灵感"]]
assert len(md_other) == 1 and len(md_kept) == 5, f"4条教程时其他灵感最多1条(20%)，实际 {len(md_other)}/{len(md_kept)}"

# 自定义可配置权重与比例上限生效验证：把设计教程调高权重、把其他灵感上限放宽到 50% / >=3 分
custom_items = [
    {"sourcePostId": "c-design", "likes": 1200, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 4, "typeTags": ["设计教程"]},
    {"sourcePostId": "c-aigc", "likes": 1200, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 4, "typeTags": ["AIGC教程"]},
    {"sourcePostId": "c-other3", "likes": 8000, "aiMatchScore": 3, "aiTutorialScore": 3, "aiViralScore": 4, "typeTags": ["其他灵感"]},
]
custom_kept, _ = curate_and_rank_items(custom_items, {
    "enabled": True,
    "keepPerRun": 2,
    "hotSlots": 0,
    "darkHorseSlots": 2,
    "maxOtherInspiration": 2,
    "otherInspirationMaxPercent": 50,
    "otherInspirationMinScore": 3,
    "minMatchScore": 3,
    "categoryWeights": {"AIGC教程": "low", "VibeCoding教程": "medium", "设计教程": "high", "AI办公教程": "medium", "AI内容": "medium", "其他灵感": "low"},
})
assert custom_kept[0]["sourcePostId"] == "c-design", f"自定义设计教程高权重应排第一，实际 {[x['sourcePostId'] for x in custom_kept]}"
custom_kept_all, _ = curate_and_rank_items(custom_items, {
    "enabled": True,
    "keepPerRun": 3,
    "hotSlots": 1,
    "darkHorseSlots": 2,
    "maxOtherInspiration": 2,
    "otherInspirationMaxPercent": 50,
    "otherInspirationMinScore": 3,
    "minMatchScore": 3,
    "categoryWeights": {"AIGC教程": "low", "VibeCoding教程": "medium", "设计教程": "high", "AI办公教程": "medium", "AI内容": "medium", "其他灵感": "low"},
})
assert any(x["sourcePostId"] == "c-other3" for x in custom_kept_all), "调宽其他灵感门槛至3分且占比上限50%后应允许3分其他灵感入选"

# 验证修改权重与比例后，实际发给模型的 systemInstruction 第 9 条动态反映当前高权重，无硬编码冲突，且声明结构化配置优先
import urllib.request
from vf_topic_ai_analyzer import call_gemini_topic_analysis
captured_sys = {}
class _FakeResp:
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def read(self): return json.dumps({"candidates": [{"content": {"parts": [{"text": json.dumps({"title": "测试中文标题示例视频", "longDescription": "这是一段用于测试完整请求构造的中文看片总结内容", "matchScore": 4, "tutorialScore": 4, "viralScore": 4, "typeTags": ["设计教程"]})}]}}]}).encode("utf-8")
class _FakeOpener:
    def open(self, req, timeout=35):
        payload = json.loads(req.data.decode("utf-8"))
        captured_sys["text"] = payload["systemInstruction"]["parts"][0]["text"]
        return _FakeResp()
orig_build = urllib.request.build_opener
urllib.request.build_opener = lambda *a, **kw: _FakeOpener()
try:
    call_gemini_topic_analysis(
        meta={"platform": "x", "author": "demo", "likes": 1200, "title": "demo", "description": "demo"},
        images_base64=[],
        api_key="fake-key",
        curation_config={
            "enabled": True,
            "model": "neon",
            "profilePrompt": "默认手册内容",
            "otherInspirationMaxPercent": 50,
            "otherInspirationMinScore": 5,
            "minMatchScore": 3,
            "categoryWeights": {"AIGC教程": "low", "VibeCoding教程": "low", "设计教程": "high", "AI办公教程": "high", "AI内容": "medium", "其他灵感": "high"},
        },
    )
finally:
    urllib.request.build_opener = orig_build
sys_txt = captured_sys.get("text", "")
assert "设计教程 / AI办公教程 / 其他灵感" in sys_txt, f"第9条应动态引用当前高权重: {sys_txt}"
assert "尤其高权重的 AIGC教程 / VibeCoding教程" not in sys_txt, "不得写死旧高权重示例"
assert "优先级最高" in sys_txt and "「其他灵感」独立约束：占比上限 50%，最低精选分 ≥5 分" in sys_txt

# 验证开启 AI 精筛时，三平台 3x25=75 刷流不会被 maxItemsPerRun=50 提前截断而跳过 Instagram，且单平台 60 条完整传入 targetItems=60, maxItems=60
import contextlib, io, os, tempfile
from pathlib import Path
import vf_macmini_scraper as scr
def _sim_run(platforms, feed_steps):
    calls = []
    orig_env = dict(os.environ)
    orig_argv = list(sys.argv)
    try:
        with tempfile.TemporaryDirectory() as td:
            os.environ["VF_TASK_JSON"] = json.dumps({
                "id": "qtask-pool-1",
                "kind": "overseas_feed",
                "ruleMode": "feed",
                "platforms": platforms,
                "thresholds": {"maxItemsPerRun": 50, "maxItemsPerKeyword": 10},
                "overseas": {"autoBookmark": False, "feedStepsPerPlatform": feed_steps},
                "aiCuration": {"enabled": True, "skipFeedKeywordFilter": True, "keepPerRun": 10},
            })
            os.environ["VF_WORKBENCH_URL"] = ""
            os.environ["VF_AUTOMATION_API_KEY"] = ""
            sys.argv = ["vf_macmini_scraper.py"]
            saved = {k: getattr(scr, k) for k in ("RUNS_DIR", "load_platform_state", "update_platform_state", "resolve_overseas_ego_slot", "ensure_egolite_slot_running", "run_overseas_ego", "close_overseas_space", "enrich_scraped_items_with_ai", "time")}
            class _NoSleep:
                @staticmethod
                def sleep(_s): pass
                @staticmethod
                def time(): return 1700000000
            def _fake_ego(_srv, cfg):
                calls.append((cfg["platform"], cfg.get("maxItems"), cfg.get("targetItems")))
                cnt = int(cfg.get("maxItems") or 0)
                return {"scanned": cnt, "validCards": cnt, "items": [{"platform": cfg["platform"], "url": f"https://x.com/u/status/{cfg['platform']}{i}", "title": f"t{i}", "author": "u", "likes": 5000 + i} for i in range(cnt)]}
            try:
                scr.RUNS_DIR = Path(td)
                scr.load_platform_state = lambda: {}
                scr.update_platform_state = lambda *a, **kw: {}
                scr.resolve_overseas_ego_slot = lambda *a, **kw: "default"
                scr.ensure_egolite_slot_running = lambda *a, **kw: ""
                scr.run_overseas_ego = _fake_ego
                scr.close_overseas_space = lambda *a, **kw: True
                scr.enrich_scraped_items_with_ai = lambda items, **kw: 0
                scr.time = _NoSleep
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    rc = scr.main()
                assert rc == 0
            finally:
                for k, v in saved.items():
                    setattr(scr, k, v)
    finally:
        os.environ.clear()
        os.environ.update(orig_env)
        sys.argv = orig_argv
    return calls

c3 = _sim_run(["x", "tiktok", "instagram"], 25)
assert [p for p, _, _ in c3] == ["x", "tiktok", "instagram"], f"三平台刷流不得跳过 Instagram，实际 {c3}"
assert all(mx == 25 and tg == 25 for _, mx, tg in c3), f"每平台应完整允许 25 条候选，实际 {c3}"
c60 = _sim_run(["tiktok"], 60)
assert c60 == [("tiktok", 60, 60)], f"单平台 60 条刷流不得被 50 截断，实际 {c60}"

# 验证规则 maxItemsPerRun=5 小于全局 keepPerRun=10 时，按最终可入库名额计算比例（2条最高赞其他灵感不得占 2/5=40%，最多 1/5=20%）
cap5_items = [
    {"sourcePostId": "cap5-o1", "likes": 90000, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 5, "typeTags": ["其他灵感"]},
    {"sourcePostId": "cap5-o2", "likes": 85000, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 5, "typeTags": ["其他灵感"]},
    *[{"sourcePostId": f"cap5-a{i}", "likes": 50000 - i * 100, "aiMatchScore": 5, "aiTutorialScore": 5, "aiViralScore": 4, "typeTags": ["AIGC教程"]} for i in range(10)],
]
cap5_kept, _ = curate_and_rank_items(cap5_items, {
    "enabled": True,
    "keepPerRun": 10,
    "maxTotalItems": 5,
    "hotSlots": 7,
    "darkHorseSlots": 3,
    "maxOtherInspiration": 2,
    "otherInspirationMaxPercent": 20,
    "otherInspirationMinScore": 4,
    "minMatchScore": 3,
})
cap5_other = [x for x in cap5_kept if x.get("typeTags") == ["其他灵感"]]
assert len(cap5_kept) == 5 and len(cap5_other) <= 1, f"maxTotalItems=5 时其他灵感最多 1 条(20%)，实际 {len(cap5_other)}/{len(cap5_kept)}"
print("PY_CURATION_OK")
`
  const pyOut = execFileSync('python3', ['-c', pyCheck], { encoding: 'utf8' })
  assert.match(pyOut, /PY_CURATION_OK/)
})
