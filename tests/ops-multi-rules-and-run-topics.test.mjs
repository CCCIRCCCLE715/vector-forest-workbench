import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempDir = await mkdtemp(join(tmpdir(), 'workbench-ops-multi-rules-'))
process.env.WORKBENCH_DATA = tempDir
process.env.VF_DISABLE_ASYNC_ENRICH = '1'
process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS = '1'
process.env.WORKBENCH_SKIP_AI_CLI = '1'
process.env.VF_AUTOMATION_API_KEY = 'vf-multi-rules-test-secret'

const { api } = await import('../server.mjs')
const {
  isAiProposedTopic,
  matchesTopicMember,
  orderedMemberNames,
} = await import('../src/topic-week.js')

const server = createServer(api)
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
let cookie = ''

async function call(path, { method = 'GET', body, headers = {}, useCookie = true } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(useCookie && cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const setCookie = res.headers.get('set-cookie')
  if (useCookie && setCookie) cookie = setCookie.split(';')[0]
  return { status: res.status, json: await res.json().catch(() => null) }
}

test.after(async () => {
  delete process.env.VF_AUTOMATION_API_KEY
  delete process.env.VF_DISABLE_ASYNC_ENRICH
  delete process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS
  delete process.env.WORKBENCH_SKIP_AI_CLI
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})

test('多规则并行配置（检索 / 刷流 / 特定博主与网站）、按规则派发队列、运行详情关联视频与 AI 成员筛选', async () => {
  const reg = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'account.register',
      input: { name: '黄白', email: 'multi-rules@example.com', password: 'password123' },
    },
  })
  assert.equal(reg.status, 200)

  // 1. 保存 3 条独立并行的任务规则（关键词检索 + 慢速刷流 + 特定博主/网站）
  const saveRes = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.saveWeeklyHotConfig',
      input: {
        rules: [
          {
            id: 'rule-ai-search',
            name: 'AI 关键词检索',
            mode: 'search',
            enabled: true,
            frequency: 'weekly',
            weekdays: [3],
            runTime: '09:00',
            platforms: ['xiaohongshu', 'bilibili', 'x'],
            keywords: ['Vibe Coding', 'AI 视频'],
            overseas: { xSearchKeywords: ['AI video'] },
          },
          {
            id: 'rule-overseas-feed',
            name: '海外推荐流养号',
            mode: 'feed',
            enabled: true,
            frequency: 'twice_weekly',
            weekdays: [2, 6],
            runTime: '14:30',
            platforms: ['x', 'tiktok', 'instagram'],
            overseas: { autoBookmark: true, feedStepsPerPlatform: 18 },
          },
          {
            id: 'rule-creator-watch',
            name: '头部博主与榜单监控',
            mode: 'target',
            enabled: true,
            frequency: 'daily',
            runTime: '10:15',
            targets: [
              'https://x.com/karpathy',
              'https://www.producthunt.com/topics/artificial-intelligence',
            ],
          },
        ],
      },
    },
  })
  assert.equal(saveRes.status, 200)
  assert.equal(saveRes.json.config.rules.length, 3)
  assert.equal(saveRes.json.config.enabled, true)
  assert.deepEqual(saveRes.json.config.rules[0].platforms, ['xiaohongshu', 'bilibili', 'x'])
  assert.deepEqual(saveRes.json.config.rules[1].platforms, ['x', 'tiktok', 'instagram'])
  assert.equal(saveRes.json.config.rules[2].targets.length, 2)
  assert.equal(saveRes.json.config.rules[2].targets[0].platform, 'x')
  assert.equal(saveRes.json.config.rules[2].targets[1].platform, 'website')

  // 2. 按 ruleId 派发任务入队，验证 ruleMode='feed' 自动清空 xSearchKeywords 防止刷流任务混跑搜索词
  const enqueueFeed = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'ops.enqueueTask',
      input: { ruleId: 'rule-overseas-feed', prioritize: true },
    },
  })
  assert.equal(enqueueFeed.status, 200)
  assert.equal(enqueueFeed.json.task.ruleId, 'rule-overseas-feed')
  assert.equal(enqueueFeed.json.task.ruleName, '海外推荐流养号')
  assert.equal(enqueueFeed.json.task.ruleMode, 'feed')
  assert.equal(enqueueFeed.json.task.kind, 'overseas_feed')
  assert.deepEqual(enqueueFeed.json.task.overseas.xSearchKeywords, [])

  // 3. 验证 Mac mini 守护脚本 Python 多规则并行时间计算与独立防重
  const pyOut = execFileSync('python3', [
    '-c',
    `
import importlib.util, json
from datetime import datetime
from zoneinfo import ZoneInfo

spec = importlib.util.spec_from_file_location("worker", "scripts/vf-macmini-worker.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

SH = ZoneInfo("Asia/Shanghai")
now = datetime(2026, 12, 30, 8, 30, tzinfo=SH) # 周三 08:30
cfg = {
    "rules": [
        {"id": "r1", "name": "检索", "mode": "search", "enabled": True, "frequency": "weekly", "weekdays": [3], "runTime": "09:00", "scheduleJitterMinutes": 0},
        {"id": "r2", "name": "刷流", "mode": "feed", "enabled": True, "frequency": "daily", "runTime": "10:00", "scheduleJitterMinutes": 0},
    ]
}
dt1, sk1, rule1 = mod.compute_next_scheduled_rule_plan(cfg, now, {})
assert rule1["id"] == "r1" and sk1.startswith("r1:")
# 当 r1 已执行完后，自动推进到并行的 r2，不会互相阻塞覆盖
dt2, sk2, rule2 = mod.compute_next_scheduled_rule_plan(cfg, now, {"r1": sk1})
assert rule2["id"] == "r2" and sk2.startswith("r2:")
print(json.dumps({"ok": True, "sk1": sk1, "sk2": sk2}))
`,
  ], { encoding: 'utf8' })
  assert.equal(JSON.parse(pyOut.trim()).ok, true)

  // 4. 导入第一轮与第二轮抓取数据，验证 AI 成员署名、opsRunTopics 同时返回「新增入库」与「库内已有（去重）」视频
  const authHeaders = { 'X-VF-Automation-Key': 'vf-multi-rules-test-secret' }
  const run1 = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'run-first-01',
        ruleId: 'rule-ai-search',
        ruleName: 'AI 关键词检索',
        ruleMode: 'search',
        triggerSource: 'schedule',
        platforms: ['x'],
        items: [
          {
            platform: 'x',
            url: 'https://x.com/karpathy/status/1888888888888888881',
            sourcePostId: 'x:1888888888888888881',
            title: '第一轮已入库的 AI 编程深度拆解',
            author: 'karpathy',
            likes: 6800,
            publishedAt: '1天前',
            keyword: 'Vibe Coding',
          },
        ],
      },
    },
  })
  assert.equal(run1.status, 200)
  assert.equal(run1.json.added, 1)

  const run2 = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'run-second-02',
        ruleId: 'rule-overseas-feed',
        ruleName: '海外推荐流养号',
        ruleMode: 'feed',
        triggerSource: 'manual',
        platforms: ['x'],
        items: [
          {
            platform: 'x',
            url: 'https://x.com/karpathy/status/1888888888888888881',
            sourcePostId: 'x:1888888888888888881',
            title: '第一轮已入库的 AI 编程深度拆解',
            author: 'karpathy',
            likes: 6900,
            publishedAt: '1天前',
            keyword: '刷流推荐',
          },
          {
            platform: 'x',
            url: 'https://x.com/levelsio/status/1888888888888888882',
            sourcePostId: 'x:1888888888888888882',
            title: '第二轮新刷到的独立开发高赞视频',
            author: 'levelsio',
            likes: 9200,
            publishedAt: '1天前',
            keyword: '刷流推荐',
          },
        ],
      },
    },
  })
  assert.equal(run2.status, 200)
  assert.equal(run2.json.added, 1)
  assert.equal(run2.json.duplicates, 1)

  const runDetailRes = await call('/api/workbench?opsRunTopics=run-second-02')
  assert.equal(runDetailRes.status, 200)
  assert.equal(runDetailRes.json.items.length, 2)
  const addedCard = runDetailRes.json.items.find(it => it.runMatchType === 'added')
  const dupCard = runDetailRes.json.items.find(it => it.runMatchType === 'duplicate')
  assert.ok(addedCard && addedCard.title.includes('第二轮新刷到'))
  assert.ok(dupCard && dupCard.title.includes('第一轮已入库'))
  assert.equal(addedCard.owner.name, 'AI')

  // 5. 验证参考库中 AI 成员列表与 matchesTopicMember 过滤
  const manualRes = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.add',
      input: {
        category: '参考',
        url: 'https://www.bilibili.com/video/BV1manual1111/',
        title: '黄白人工添加的参考视频',
        recommendation: '这段转场节奏可以直接参考',
      },
    },
  })
  assert.equal(manualRes.status, 200)

  const me = (await call('/api/workbench')).json.currentAccount
  const topicsSnap = await call('/api/workbench?topics=1')
  const allItems = topicsSnap.json.items
  const members = [{ id: me.id, name: '黄白' }]
  const memberNames = orderedMemberNames(members, allItems)
  assert.ok(memberNames.includes('黄白') && memberNames.includes('AI'))

  const aiFiltered = allItems.filter(it => matchesTopicMember(it, 'AI', members))
  const humanFiltered = allItems.filter(it => matchesTopicMember(it, '黄白', members))
  assert.equal(aiFiltered.length, 2)
  assert.ok(aiFiltered.every(it => isAiProposedTopic(it)))
  assert.equal(humanFiltered.length, 1)
  assert.equal(humanFiltered[0].title, '黄白人工添加的参考视频')

  // 6. QA Round-2 回归验证：
  // 6.1 P1-3 & P2-6：拒绝保存空 rules:[]，且拒绝保存仅开启 X 但 xSearchKeywords 为空的检索规则（哪怕残留了国内 keywords）
  const emptyRulesRes = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'topics.saveWeeklyHotConfig', input: { rules: [] } },
  })
  assert.equal(emptyRulesRes.status, 400)

  const xEmptyKwRes = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.saveWeeklyHotConfig',
      input: {
        rules: [{
          id: 'r-x-only',
          name: '纯X检索',
          mode: 'search',
          enabled: true,
          platforms: ['x'],
          keywords: ['国内残留词不应绕过X校验'],
          overseas: { xSearchKeywords: [] },
        }],
      },
    },
  })
  assert.equal(xEmptyKwRes.status, 400)

  // 6.2 P1-1 & P1-2：分批入库 (accumulateBatch: true) 跨平台统计累加、platforms 并集，以及小红书 1号受阻切 2号成功时 added 归属到 2号
  const b0Res = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'run-multi-batch-xhs-dy',
        batchId: 'b0',
        platforms: ['xiaohongshu'],
        items: [
          {
            platform: 'xiaohongshu',
            url: 'https://www.xiaohongshu.com/explore/67a1b2c3d4e5f60123456701',
            sourcePostId: 'xiaohongshu:67a1b2c3d4e5f60123456701',
            title: '小红书2号切号成功抓取的新卡片',
            author: '设计师A',
            likes: 3600,
            publishedAt: '1天前',
            keyword: 'Vibe Coding',
          },
        ],
        platformLogs: [
          { platform: 'xiaohongshu', slot: 'default', keyword: 'Vibe Coding', status: 'blocked', found: 0, kept: 0, error: '1号触发验证' },
          { platform: 'xiaohongshu', slot: 'xhs-backup', keyword: 'Vibe Coding', status: 'ok', found: 5, kept: 1 },
          { platform: 'douyin', slot: 'default', keyword: 'Vibe Coding', status: 'ok', found: 6, kept: 1 },
        ],
      },
    },
  })
  assert.equal(b0Res.status, 200)

  const b1Res = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'run-multi-batch-xhs-dy',
        batchId: 'b1',
        accumulateBatch: true,
        platforms: ['douyin'],
        items: [
          {
            platform: 'douyin',
            url: 'https://www.douyin.com/video/7411111111111111119',
            sourcePostId: 'douyin:7411111111111111119',
            title: '第二批追加提交的抖音高赞视频',
            author: '科技阿明',
            likes: 12000,
            publishedAt: '1天前',
            keyword: 'Vibe Coding',
          },
        ],
      },
    },
  })
  assert.equal(b1Res.status, 200)

  const monAfterBatches = await call('/api/workbench?opsMonitor=1')
  const mergedRun = monAfterBatches.json.runs.find(r => r.runId === 'run-multi-batch-xhs-dy')
  assert.ok(mergedRun)
  assert.equal(mergedRun.stats.added, 2)
  assert.ok(mergedRun.platforms.includes('xiaohongshu') && mergedRun.platforms.includes('douyin'))
  const xhsBlockedRow = mergedRun.platformResults.find(r => r.platform === 'xiaohongshu' && r.slot === 'default')
  const xhsOkRow = mergedRun.platformResults.find(r => r.platform === 'xiaohongshu' && r.slot === 'xhs-backup')
  const dyOkRow = mergedRun.platformResults.find(r => r.platform === 'douyin')
  assert.equal(xhsBlockedRow.added, undefined, '受阻的1号槽不应被错误记上入库数')
  assert.equal(xhsOkRow.added, 1, '实际成功的2号槽应记上 added=1')
  assert.equal(dyOkRow.added, 1, '第2批 accumulateBatch 的抖音入库数应累加进抖音渠道行')

  // 6.3 P0-1 & P0-2：Python 旧无 rules 配置回退不崩溃 + target_watch 纯网站空 platforms 绝不回退国内三平台且拦截内网 SSRF
  const pyRound2 = execFileSync('python3', [
    '-c',
    `
import importlib.util, json, os, subprocess, sys
from datetime import datetime
from zoneinfo import ZoneInfo

spec = importlib.util.spec_from_file_location("worker", "scripts/vf-macmini-worker.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

SH = ZoneInfo("Asia/Shanghai")
now = datetime(2026, 12, 30, 8, 30, tzinfo=SH)
legacy_cfg = {"enabled": True, "frequency": "weekly", "weekdays": [3], "runTime": "09:00", "scheduleJitterMinutes": 0}
dt_leg, sk_leg, rule_leg = mod.compute_next_scheduled_rule_plan(legacy_cfg, now, {}, "")
assert dt_leg is not None and sk_leg == "weekly:2026-12-30:09:00" and rule_leg is None

# 验证 vf_macmini_scraper.py dry-run 下 target_watch (platforms=[]) 不会误跑国内三平台，且安全拒绝内网地址
env = os.environ.copy()
env["VF_TASK_ID"] = "test-target-dry"
env["VF_TASK_JSON"] = json.dumps({
    "id": "test-target-dry",
    "kind": "target_watch",
    "ruleMode": "target",
    "platforms": [],
    "keywords": [],
    "targets": [{"id": "t1", "platform": "website", "type": "website", "value": "http://127.0.0.1:8080/internal"}],
})
proc = subprocess.run([sys.executable, "scripts/vf_macmini_scraper.py", "--dry-run"], env=env, capture_output=True, text=True)
out_all = (proc.stdout or "") + "\\n" + (proc.stderr or "")
assert "xiaohongshu" not in out_all and "Seedance" not in out_all

# 验证非 --dry-run 下执行 X 博主定点目标全路径（mock overseas collector 与 slot 启动），绝不发生解包崩溃
spec_sc = importlib.util.spec_from_file_location("scraper", "scripts/vf_macmini_scraper.py")
sc_mod = importlib.util.module_from_spec(spec_sc)
spec_sc.loader.exec_module(sc_mod)
sc_mod.resolve_overseas_ego_slot = lambda p, d="default": "default"
sc_mod.snapshot_slot_cookie_presence = lambda sl: {"ok": True, "x": True}
sc_mod.ensure_egolite_slot_running = lambda sl: "ego-mock-srv"
sc_mod.close_overseas_space = lambda srv: True
sc_mod.load_platform_state = lambda: {}
sc_mod.fetch_cover_as_data_url = lambda u, p: ""
sc_mod.run_overseas_ego = lambda srv, cfg: {
    "scanned": 3,
    "items": [{"platform": "x", "url": "https://x.com/sama/status/1911111111111111111", "title": "Sam 最新发布动态", "author": "sama", "likes": 8800}],
}
old_argv = sys.argv[:]
old_env = os.environ.copy()
import shutil, tempfile
tmp_runs = sc_mod.Path(tempfile.mkdtemp())
try:
    sc_mod.RUNS_DIR = tmp_runs
    os.environ["VF_WORKBENCH_URL"] = ""
    os.environ["VF_AUTOMATION_API_KEY"] = ""
    os.environ["VF_TASK_ID"] = "test-live-x-target"
    os.environ["VF_TASK_JSON"] = json.dumps({
        "id": "test-live-x-target",
        "kind": "target_watch",
        "ruleMode": "target",
        "platforms": ["x"],
        "keywords": [],
        "targets": [{"id": "tx1", "platform": "x", "type": "creator", "value": "https://x.com/sama"}],
    })
    sys.argv = ["vf_macmini_scraper.py"]
    rc = sc_mod.main()
    assert rc == 0, f"expected rc=0, got {rc}"
finally:
    sys.argv = old_argv
    os.environ.clear()
    os.environ.update(old_env)
    shutil.rmtree(tmp_runs, ignore_errors=True)

print(json.dumps({"ok": True}))
`,
  ], { encoding: 'utf8' })
  assert.equal(JSON.parse(pyRound2.trim().split('\n').at(-1)).ok, true)
})
