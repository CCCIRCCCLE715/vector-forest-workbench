import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'

import { canonicalPostKey, extractUrlHandle, openSourceRepoSlug } from '../src/favorite-rules.js'
import { playbackPost } from '../src/topic-playback.js'
import {
  isOpenSourceTopic,
  isOverseasTopic,
  isPlayableTopicMedia,
  matchesTopicSourceChannel,
  resolveDisplayTopicTitle,
  sourceLabel,
} from '../src/topic-week.js'

const runAsync = promisify(execFile)

test('三渠道主键解析、播放嵌入、开源卡片分类与来源渠道隔离规则', () => {
  // YouTube
  assert.equal(canonicalPostKey('https://www.youtube.com/watch?v=Z3Zww2Q3J3g&t=12s'), 'youtube:Z3Zww2Q3J3g')
  assert.equal(canonicalPostKey('https://youtu.be/Z3Zww2Q3J3g?si=abc'), 'youtube:Z3Zww2Q3J3g')
  assert.equal(canonicalPostKey('https://www.youtube.com/shorts/Z3Zww2Q3J3g'), 'youtube:Z3Zww2Q3J3g')
  const ytPlay = playbackPost('https://www.youtube.com/watch?v=Z3Zww2Q3J3g')
  assert.equal(ytPlay?.platform, 'youtube')
  assert.equal(ytPlay?.embed, 'https://www.youtube.com/embed/Z3Zww2Q3J3g?autoplay=1&rel=0')

  // GitHub & HelloGitHub（含末尾斜杠与 .git 后缀归一化、跨站同仓库识别）
  assert.equal(canonicalPostKey('https://github.com/Browser-Use/Web-UI'), 'github:browser-use/web-ui')
  assert.equal(canonicalPostKey('https://github.com/Browser-Use/Web-UI.git/'), 'github:browser-use/web-ui')
  assert.equal(canonicalPostKey({ sourcePostId: 'github:Browser-Use/Web-UI.git/' }), 'github:browser-use/web-ui')
  assert.equal(canonicalPostKey('https://github.com/trending?since=weekly'), '')
  assert.equal(canonicalPostKey('https://hellogithub.com/repository/baidu-baige/LoongSage'), 'hellogithub:baidu-baige/loongsage')
  assert.equal(canonicalPostKey('https://hellogithub.com/repository/OpenCanvas/PosterCraft.git/'), 'hellogithub:opencanvas/postercraft')
  assert.equal(openSourceRepoSlug('https://github.com/OpenCanvas/PosterCraft.git/'), 'opencanvas/postercraft')
  assert.equal(openSourceRepoSlug('https://hellogithub.com/repository/OpenCanvas/PosterCraft'), 'opencanvas/postercraft')
  assert.deepEqual(extractUrlHandle('https://github.com/Browser-Use/Web-UI'), { platform: 'github', handle: 'browser-use' })

  const ghCard = {
    url: 'https://github.com/Browser-Use/Web-UI',
    sourcePlatform: 'github',
    mediaType: 'repo',
    topicSource: 'weekly_hot',
  }
  const hgCard = {
    url: 'https://hellogithub.com/repository/baidu-baige/LoongSage',
    sourcePlatform: 'hellogithub',
    mediaType: 'repo',
    topicSource: 'weekly_hot',
  }
  const ytCard = {
    url: 'https://www.youtube.com/watch?v=Z3Zww2Q3J3g',
    sourcePlatform: 'youtube',
    topicSource: 'weekly_hot',
  }

  assert.equal(sourceLabel(ghCard.url, ghCard), 'GitHub')
  assert.equal(sourceLabel(hgCard.url, hgCard), 'HelloGitHub')
  assert.equal(sourceLabel(ytCard.url, ytCard), 'YouTube')

  assert.equal(isOpenSourceTopic(ghCard), true)
  assert.equal(isOpenSourceTopic(hgCard), true)
  assert.equal(isOpenSourceTopic(ytCard), false)
  assert.equal(isOverseasTopic(ytCard), true)
  assert.equal(isPlayableTopicMedia(ghCard), false)
  assert.equal(isPlayableTopicMedia(ytCard), true)
  assert.match(resolveDisplayTopicTitle(ghCard), /GitHub 开源项目/)

  // 来源渠道过滤：GitHub / HelloGitHub 归入 open_source 与 weekly_hot，绝不误混入 domestic_hot
  assert.equal(matchesTopicSourceChannel(ghCard, 'open_source'), true)
  assert.equal(matchesTopicSourceChannel(hgCard, 'open_source'), true)
  assert.equal(matchesTopicSourceChannel(ghCard, 'domestic_hot'), false)
  assert.equal(matchesTopicSourceChannel(ytCard, 'overseas_hot'), true)
  assert.equal(matchesTopicSourceChannel(ytCard, 'domestic_hot'), false)
})

test('Python 免登录采集器解析、相关性过滤、Worker 免 Cookie 放行与 dry-run 全链路', () => {
  const pyOut = execFileSync('python3', [
    '-c',
    `
import importlib.util, json, subprocess, sys
sys.path.insert(0, "scripts")
import vf_public_channels_collector as pub

sample_html = '''
<article class="Box-row">
  <h2 class="h3 lh-condensed"><a href="/browser-use/browser-use">browser-use / browser-use</a></h2>
  <p class="col-9 color-fg-muted my-1 pr-4">Make websites accessible for AI agents and vibe coding workflows</p>
  <div>
    <span itemprop="programmingLanguage">Python</span>
    <a href="/browser-use/browser-use/stargazers">42,500</a>
    <span class="d-inline-block float-sm-right">6,420 stars this week</span>
  </div>
</article>
'''
parsed = pub._parse_github_trending_html(sample_html)
assert len(parsed) == 1
assert parsed[0]["full_name"] == "browser-use/browser-use"
assert parsed[0]["weekly_stars"] == 6420
assert parsed[0]["total_stars"] == 42500

rel_ok, cats, tools = pub.evaluate_open_source_relevance(
    "browser-use/browser-use",
    "Make websites accessible for AI agents and Claude Code Playwright workflows",
    tags=["AI", "Agent"],
    primary_lang="Python",
)
assert rel_ok is True
assert "VibeCoding教程" in cats
assert "Claude Code" in tools and "Playwright" in tools

irrel_ok, _, _ = pub.evaluate_open_source_relevance(
    "foo/leetcode-cpp",
    "每日刷题面试八股文合集",
    primary_lang="C++",
)
assert irrel_ok is False

# P0-2: SSRF 拦截回环与非 YouTube 域名
ssrf_res = pub.scrape_youtube_channel_target("http://127.0.0.1:9999/feeds/videos.xml?channel_id=123")
assert ssrf_res["status"] == "failed" and "YouTube" in ssrf_res["error"], ssrf_res

# P1-6: 带 ?si= 参数的 YouTube 频道分享链接不得把 /videos 拼进 query
orig_ytdlp = pub._run_ytdlp_json
captured_yt_args = []
def _mock_ytdlp(args_list, timeout_s=24):
    captured_yt_args.append(list(args_list))
    return {"entries": []}
pub._run_ytdlp_json = _mock_ytdlp
pub.scrape_youtube_channel_target("https://www.youtube.com/@TwoMinutePapers?si=share123")
pub._run_ytdlp_json = orig_ytdlp
assert captured_yt_args and captured_yt_args[0][-1] == "https://www.youtube.com/@TwoMinutePapers/videos", captured_yt_args

# P0-3: HelloGitHub 详情缺 stars 时绝不把 clicks_total 当作 likes 放行过 min_stars
orig_http = pub._http_get_text
orig_det = pub._fetch_hellogithub_repo_detail
orig_gh_stars = pub._fetch_github_repo_stars
pub._http_get_text = lambda *a, **kw: json.dumps({"success": True, "data": [{"item_id": "1", "full_name": "foo/ai-agent", "title": "大模型智能体工具", "summary": "AI agent workflow", "primary_lang": "Python", "clicks_total": 850}]})
pub._fetch_hellogithub_repo_detail = lambda *a, **kw: {}
pub._fetch_github_repo_stars = lambda *a, **kw: None
hg_blocked = pub.scrape_hellogithub_relevant(min_stars=500, max_items=5)
assert hg_blocked["status"] == "ok" and len(hg_blocked["items"]) == 0, hg_blocked
hg_zero_min = pub.scrape_hellogithub_relevant(min_stars=0, max_items=5)
assert len(hg_zero_min["items"]) == 1 and hg_zero_min["items"][0]["likes"] is None and hg_zero_min["items"][0]["views"] == 850
pub._http_get_text = orig_http
pub._fetch_hellogithub_repo_detail = orig_det
pub._fetch_github_repo_stars = orig_gh_stars

spec = importlib.util.spec_from_file_location("worker", "scripts/vf-macmini-worker.py")
worker_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker_mod)
for p in ("youtube", "github", "hellogithub"):
    assert worker_mod.is_platform_locally_blocked(p, {}, {}, {}) is False
    assert worker_mod._is_platform_confirmed_on_server_worker(p, {}) is True

proc = subprocess.run(
    [sys.executable, "scripts/vf_macmini_scraper.py", "--dry-run", "--platform", "youtube", "--platform", "github", "--platform", "hellogithub"],
    capture_output=True,
    text=True,
    timeout=20,
)
assert proc.returncode == 0, proc.stderr
print(json.dumps({"ok": True, "cats": cats}))
`,
  ], { encoding: 'utf8' })
  assert.equal(JSON.parse(pyOut.trim()).ok, true)
})

test('全栈 API + WebKit 多视口验证：三渠道规则配置、免登录渠道卡片、单独派发、入库去重与选题中台筛选展示', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-three-channels-'))
  process.env.WORKBENCH_DATA = join(dir, 'data')
  process.env.VF_AUTOMATION_API_KEY = 'vf-three-ch-secret'
  process.env.VF_DISABLE_ASYNC_ENRICH = '1'
  process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS = '1'
  process.env.WORKBENCH_SKIP_AI_CLI = '1'

  let server
  t.after(async () => {
    delete process.env.VF_AUTOMATION_API_KEY
    delete process.env.VF_DISABLE_ASYNC_ENRICH
    delete process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS
    delete process.env.WORKBENCH_SKIP_AI_CLI
    if (server) {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  })

  const { api } = await import('../server.mjs')
  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(file => [file.fileName, file]))

  let sessionCookie = ''
  server = createServer((req, res) => {
    if (sessionCookie && !req.headers.cookie) req.headers.cookie = sessionCookie
    if (req.url?.startsWith('/api/')) return api(req, res)
    const { pathname } = new URL(req.url, 'http://localhost')
    const key = pathname === '/' ? 'index.html' : pathname.slice(1)
    const file = files.get(key) || (!pathname.includes('.') ? files.get('index.html') : null)
    if (!file) { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript'
      : pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
    res.end(file.code ?? file.source)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  async function call(path, { method = 'GET', body, headers = {}, useCookie = true } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(useCookie && sessionCookie ? { Cookie: sessionCookie } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const sc = res.headers.get('set-cookie')
    if (useCookie && sc) sessionCookie = sc.split(';')[0]
    return { status: res.status, json: await res.json().catch(() => null) }
  }

  const reg = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'account.register', input: { name: '黄白', email: 'three-ch@example.com', password: 'password123' } },
  })
  assert.equal(reg.status, 200)

  // 1. 验证可保存「仅 YouTube 检索规则」「开源榜单规则（GitHub + HelloGitHub）」「YouTube 频道定点规则」
  const saveCfg = await call('/api/workbench', {
    method: 'POST',
    body: {
      action: 'topics.saveWeeklyHotConfig',
      input: {
        rules: [
          {
            id: 'rule-yt-search',
            name: 'YouTube 高赞教程检索',
            mode: 'search',
            enabled: true,
            frequency: 'weekly',
            weekdays: [3],
            runTime: '09:30',
            platforms: ['youtube'],
            keywords: ['AI video workflow', 'Claude Code'],
            thresholds: { minLikes: { youtube: 600 }, publishWindowDays: 7, maxItemsPerKeyword: 8, maxItemsPerRun: 30, enforceMinLikes: true },
          },
          {
            id: 'rule-open-trending',
            name: '开源周榜精选',
            mode: 'trending',
            enabled: true,
            frequency: 'weekly',
            weekdays: [4],
            runTime: '10:30',
            platforms: ['github', 'hellogithub'],
            thresholds: { minLikes: { github: 300, hellogithub: 50 }, publishWindowDays: 7, maxItemsPerKeyword: 10, maxItemsPerRun: 30, enforceMinLikes: true },
          },
          {
            id: 'rule-yt-creator',
            name: 'YouTube 头部频道追更',
            mode: 'target',
            enabled: true,
            frequency: 'daily',
            runTime: '11:00',
            targets: ['https://www.youtube.com/@TwoMinutePapers'],
          },
        ],
      },
    },
  })
  assert.equal(saveCfg.status, 200)
  assert.deepEqual(saveCfg.json.config.platforms, ['youtube', 'github', 'hellogithub'])
  assert.equal(saveCfg.json.config.rules[2].targets[0].platform, 'youtube')

  // 2. 验证单独派发 GitHub（无需搜索词）与开源榜单规则派发
  const enqGh = await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.enqueueTask', input: { kind: 'weekly_hot', ruleMode: 'trending', platforms: ['github'], prioritize: true } },
  })
  assert.equal(enqGh.status, 200)
  assert.deepEqual(enqGh.json.task.platforms, ['github'])
  assert.match(enqGh.json.task.title, /开源榜单抓取（GitHub 周榜）/)

  // 3. 导入三渠道真实形态数据（含超过 7 天创建但本周飙升的 GitHub/HelloGitHub 仓库，验证不被 publishWindowDays 误杀）
  const authHeaders = { 'X-VF-Automation-Key': 'vf-three-ch-secret' }
  const ingest = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'run-three-channels-01',
        ruleId: 'rule-open-trending',
        ruleName: '开源与YouTube联调',
        triggerSource: 'manual',
        platforms: ['youtube', 'github', 'hellogithub'],
        items: [
          {
            platform: 'youtube',
            url: 'https://www.youtube.com/watch?v=Z3Zww2Q3J3g',
            sourcePostId: 'youtube:Z3Zww2Q3J3g',
            title: 'YouTube 电影感 AI 视频分镜实操全流程',
            author: 'CinemaAILab',
            likes: 4800,
            views: 92000,
            comments: 310,
            publishedAt: new Date().toISOString().slice(0, 10),
            keyword: 'AI video workflow',
            typeTags: ['AIGC教程'],
            toolsMentioned: ['Seedance'],
            longDescription: '详细演示了如何用角色资产图结合分镜提示词生成电影感短片。',
          },
          {
            platform: 'github',
            mediaType: 'repo',
            url: 'https://github.com/browser-use/web-ui',
            sourcePostId: 'github:browser-use/web-ui',
            postId: 'browser-use/web-ui',
            title: '一句话操控浏览器的可视化智能体工作台',
            author: 'browser-use',
            likes: 5600,
            likesLabel: '本周 +5.6k (总 28k)',
            views: 28000,
            publishedAt: '2025-11-10',
            keyword: 'GitHub每周星标榜',
            typeTags: ['VibeCoding教程', 'AI办公教程'],
            toolsMentioned: ['Playwright'],
            longDescription: '提供开箱即用的网页界面，让普通人也能直观看到智能体自动操作网页全过程。',
          },
          {
            platform: 'hellogithub',
            mediaType: 'repo',
            url: 'https://hellogithub.com/repository/OpenCanvas/PosterCraft',
            permanentSearchUrl: 'https://github.com/OpenCanvas/PosterCraft',
            sourcePostId: 'hellogithub:opencanvas/postercraft',
            postId: 'OpenCanvas/PosterCraft',
            title: 'PosterCraft：随拍照片一键转印刷级海报的开源设计工具',
            author: 'OpenCanvas',
            likes: 1850,
            likesLabel: '1.9k Star',
            views: 6400,
            publishedAt: '2026-06-01',
            keyword: 'HelloGitHub相关精选',
            typeTags: ['设计教程'],
            longDescription: '内置多种纸张肌理与配色方案，非常适合拍成普通照片变高级海报的前后对比教程。',
          },
        ],
        platformResults: [
          { platform: 'youtube', keyword: 'AI video workflow', status: 'ok', found: 18, aboveThreshold: 1 },
          { platform: 'github', keyword: 'GitHub每周星标榜', status: 'ok', found: 25, aboveThreshold: 1 },
          { platform: 'hellogithub', keyword: 'HelloGitHub相关精选', status: 'ok', found: 30, aboveThreshold: 1 },
        ],
      },
    },
  })
  assert.equal(ingest.status, 200)
  assert.equal(ingest.json.added, 3)

  // P0-1: 验证数值 likes 与格式化 likesLabel 同时完整保留
  const topicsSnap1 = await call('/api/workbench?topics=1')
  const ghSaved1 = topicsSnap1.json.items.find(it => it.sourcePostId === 'github:browser-use/web-ui')
  const hgSaved1 = topicsSnap1.json.items.find(it => it.sourcePostId === 'hellogithub:opencanvas/postercraft')
  assert.equal(ghSaved1?.likes, 5600)
  assert.equal(ghSaved1?.likesLabel, '本周 +5.6k (总 28k)')
  assert.equal(hgSaved1?.likes, 1850)
  assert.equal(hgSaved1?.likesLabel, '1.9k Star')

  // P1-2 & P1-3: 同一仓库涨星重抓更新 views/comments/likesLabel，且跨 GitHub 周榜导入 HelloGitHub 已收录的同名仓库自动去重合并
  const ingest2 = await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'run-three-channels-02',
        platforms: ['github'],
        items: [
          {
            platform: 'github',
            mediaType: 'repo',
            url: 'https://github.com/browser-use/web-ui',
            sourcePostId: 'github:browser-use/web-ui',
            likes: 9200,
            likesLabel: '本周 +9.2k (总 35k)',
            views: 35000,
            comments: 120,
          },
          {
            platform: 'github',
            mediaType: 'repo',
            url: 'https://github.com/OpenCanvas/PosterCraft',
            sourcePostId: 'github:opencanvas/postercraft',
            likes: 2400,
            likesLabel: '本周 +2.4k (总 2.4k)',
            views: 8900,
          },
        ],
      },
    },
  })
  assert.equal(ingest2.status, 200)
  assert.equal(ingest2.json.added, 0)
  assert.equal(ingest2.json.duplicates, 2)
  const topicsSnap2 = await call('/api/workbench?topics=1')
  const ghSaved2 = topicsSnap2.json.items.find(it => it.sourcePostId === 'github:browser-use/web-ui')
  assert.equal(ghSaved2?.likes, 9200)
  assert.equal(ghSaved2?.likesLabel, '本周 +9.2k (总 35k)')
  assert.equal(ghSaved2?.sourceViews, 35000)
  assert.equal(ghSaved2?.sourceComments, 120)

  // P1-4: 公开渠道报错亮红灯后，标为已处理联动解除红灯
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: { action: 'ops.reportJobRun', input: { runId: 'run-yt-err-01', platform: 'youtube', status: 'failed', error: 'YouTube 连接超时' } },
  })
  const monErr = await call('/api/workbench?opsMonitor=1')
  assert.equal(monErr.json.publicChannels.find(c => c.platform === 'youtube')?.lamp, 'red')
  await call('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.acknowledgeErrors', input: { runId: 'run-yt-err-01' } },
  })
  const monAck = await call('/api/workbench?opsMonitor=1')
  const ytAfterAck = monAck.json.publicChannels.find(c => c.platform === 'youtube')
  assert.equal(ytAfterAck?.acknowledged, true)
  assert.notEqual(ytAfterAck?.lamp, 'red')

  // 重新补一条成功运行恢复三绿灯供后续 UI 校验
  await call('/api/workbench', {
    method: 'POST',
    useCookie: false,
    headers: authHeaders,
    body: {
      action: 'topics.importWeeklyHot',
      input: {
        runId: 'run-yt-ok-02',
        platforms: ['youtube'],
        items: [],
        platformResults: [{ platform: 'youtube', keyword: 'AI video workflow', status: 'ok', found: 5, aboveThreshold: 0 }],
      },
    },
  })

  const monRes = await call('/api/workbench?opsMonitor=1')
  assert.equal(monRes.status, 200)
  assert.equal(monRes.json.platforms.length, 6)
  assert.equal(monRes.json.publicChannels.length, 3)
  for (const chKey of ['youtube', 'github', 'hellogithub']) {
    const ch = monRes.json.publicChannels.find(c => c.platform === chKey)
    assert.equal(ch?.lamp, 'green', `${chKey} should turn green after successful run`)
  }

  // 4. WebKit 真机多视口（1280 / 768 / 390 / 320）验证运维模块与选题中台交互及零横向溢出
  const runner = join(dir, 'runner')
  const runnerSrc = join(dir, 'WebKitRunner.m')
  const scriptFile = join(dir, 'verify-three-channels.js')
  const webkitSrc = (await readFile('tests/browser/WebKit.m', 'utf8')).replace(
    '[window orderBack:nil];',
    'window.alphaValue = 0.01; window.ignoresMouseEvents = YES; [window orderFront:nil];'
  )
  await writeFile(runnerSrc, webkitSrc, 'utf8')
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await runAsync('xcrun', ['--show-sdk-path'])).stdout.trim())
  await runAsync('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', runnerSrc, '-o', runner])

  const browserScript = `
    const issues = []
    const find = sel => document.querySelector(sel)
    const frame = () => new Promise(requestAnimationFrame)
    async function until(ready, label = '') {
      const end = performance.now() + 5000
      while (!ready()) {
        if (performance.now() > end) throw new Error('Timeout waiting for ' + label)
        await frame()
      }
    }

    // A. 验证运维监控模块
    location.hash = '#monitor'
    await until(() => find('.ops-monitor-workspace') && document.querySelectorAll('.ops-clean-pub-tile').length === 3, 'ops monitor public channels rendered')
    if (document.querySelectorAll('.ops-clean-acc-tile').length !== 7) {
      issues.push('expected 7 login account tiles untouched')
    }
    const pubText = find('.ops-clean-pub-section')?.innerText || ''
    if (!pubText.includes('YouTube') || !pubText.includes('GitHub 周榜') || !pubText.includes('HelloGitHub')) {
      issues.push('missing public channel labels: ' + pubText)
    }

    // 点击 GitHub 周榜公开渠道卡片查看详情弹窗（确保无误导的隔空扫码按钮）
    const ghTile = Array.from(document.querySelectorAll('.ops-clean-pub-tile')).find(el => el.innerText.includes('GitHub 周榜'))
    ghTile?.click()
    await until(() => find('.ops-pub-channel-dialog'), 'public channel dialog open')
    const pubDlgText = find('.ops-pub-channel-dialog')?.innerText || ''
    if (!pubDlgText.includes('免扫码直连') || !pubDlgText.includes('单独立即抓取') || pubDlgText.includes('隔空扫码')) {
      issues.push('unexpected public channel dialog content: ' + pubDlgText)
    }
    find('.ops-pub-channel-dialog .ops-dialog-close')?.click()
    await until(() => !find('.ops-pub-channel-dialog'), 'public channel dialog closed')

    // 打开派发抓取弹窗，核验「开源榜单」Tab 与「关键词检索」中的 YouTube
    const dispatchBtn = Array.from(document.querySelectorAll('.ops-clean-stream-actions button')).find(b => b.textContent.includes('派发抓取'))
    dispatchBtn?.click()
    await until(() => find('.ops-dispatch-dialog'), 'dispatch dialog open')
    const dispText = find('.ops-dispatch-dialog')?.innerText || ''
    if (!dispText.includes('YouTube') || !dispText.includes('开源榜单')) {
      issues.push('dispatch dialog missing YouTube or 开源榜单: ' + dispText)
    }
    find('.ops-dispatch-dialog .ops-dialog-close')?.click()
    await until(() => !find('.ops-dispatch-dialog'), 'dispatch dialog closed')

    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push('ops monitor overflow at ' + window.innerWidth)
    }

    // B. 验证选题中台 → 参考库展示、开源徽章、平台过滤、开源项目榜过滤与详情双链接
    location.hash = '#topics'
    await until(() => document.querySelectorAll('.topic-row').length === 3, '3 ingested cards rendered in TopicLibrary')
    const sourceSel = find('select[aria-label="入库来源筛选"]')
    if (!sourceSel || !Array.from(sourceSel.options).some(o => o.value === 'open_source')) {
      issues.push('missing open_source option in sourceChannel select')
    } else {
      sourceSel.value = 'open_source'
      sourceSel.dispatchEvent(new Event('change', { bubbles: true }))
      await frame()
      if (document.querySelectorAll('.topic-row').length !== 2) {
        issues.push('expected 2 cards under open_source filter, got ' + document.querySelectorAll('.topic-row').length)
      }
      const kinds = Array.from(document.querySelectorAll('.topic-row .topic-thumb-kind')).map(el => el.textContent.trim())
      if (!kinds.every(k => k === '开源')) {
        issues.push('expected 开源 thumb badge on repo cards, got ' + kinds.join(','))
      }
      sourceSel.value = ''
      sourceSel.dispatchEvent(new Event('change', { bubbles: true }))
      await frame()
    }

    const platSel = find('select[aria-label="平台筛选"]')
    const platOpts = Array.from(platSel?.options || []).map(o => o.value)
    for (const expectedPlat of ['YouTube', 'GitHub', 'HelloGitHub']) {
      if (!platOpts.includes(expectedPlat)) {
        issues.push('missing platform filter option: ' + expectedPlat)
      }
    }

    // 点击 HelloGitHub 卡片打开详情，校验「开源项目」副标题与直达「GitHub 仓库」按钮
    const hgRow = Array.from(document.querySelectorAll('.topic-row')).find(el => el.innerText.includes('HelloGitHub'))
    hgRow?.click()
    await until(() => find('.topic-detail'), 'HelloGitHub detail dialog opened')
    const detText = find('.topic-detail')?.innerText || ''
    if (!detText.includes('开源项目') || !detText.includes('GitHub 仓库') || detText.includes('本地视频补档')) {
      issues.push('HelloGitHub detail dialog mismatch or unexpected 本地视频补档: ' + detText)
    }
    const detDlg = find('.topic-detail')
    if (detDlg && detDlg.scrollWidth > detDlg.clientWidth + 1) {
      issues.push('topic-detail dialog horizontal overflow at ' + window.innerWidth + ': ' + detDlg.scrollWidth + ' > ' + detDlg.clientWidth)
    }
    find('.topic-detail .dialog-close')?.click()
    await until(() => !find('.topic-detail'), 'detail dialog closed')

    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push('topics library overflow at ' + window.innerWidth)
    }

    window.navigationIssues = issues
  `
  await writeFile(scriptFile, browserScript, 'utf8')

  for (const width of ['1280', '768', '390', '320']) {
    const { stdout } = await runAsync(runner, [base + '/#monitor', scriptFile, width])
    assert.deepEqual(JSON.parse(stdout), [], `WebKit issues at ${width}px: ${stdout}`)
  }
})
