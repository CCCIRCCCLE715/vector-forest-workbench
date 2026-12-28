// Run on macOS from the repo root with node --test tests/browser/ops-monitor-ui.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'vite'

const run = promisify(execFile)

test('WebKit 全栈验证：每周高赞卡片筛选展示 + 侧边栏 #ef4444 红点亮灭 + 运维监控消红点', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-ops-ui-'))
  process.env.WORKBENCH_DATA = join(dir, 'data')
  process.env.VF_AUTOMATION_API_KEY = 'vf-ui-e2e-secret'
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

  const { api } = await import('../../server.mjs')
  const runner = join(dir, 'runner')
  const runnerSrc = join(dir, 'WebKitRunner.m')
  const scriptFile = join(dir, 'verify-ui.js')
  const webkitSrc = (await readFile('tests/browser/WebKit.m', 'utf8')).replace(
    '[window orderBack:nil];',
    'window.alphaValue = 0.01; window.ignoresMouseEvents = YES; [window orderFront:nil];'
  )
  await writeFile(runnerSrc, webkitSrc, 'utf8')
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await run('xcrun', ['--show-sdk-path'])).stdout.trim())
  await run('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', runnerSrc, '-o', runner])

  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(file => [file.fileName, file]))

  server = createServer((req, res) => {
    if (testSessionCookie && !req.headers.cookie) {
      req.headers.cookie = testSessionCookie
    }
    if (req.url?.startsWith('/api/')) return api(req, res)
    const { pathname } = new URL(req.url, 'http://localhost')
    const key = pathname === '/' ? 'index.html' : pathname.slice(1)
    const file = files.get(key) || (!pathname.includes('.') ? files.get('index.html') : null)
    if (!file) { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript' :
      pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
    res.end(file.code ?? file.source)
  })
  let testSessionCookie = ''
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))

  const base = `http://127.0.0.1:${server.address().port}`
  const regRes = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'account.register',
      input: { name: '黄白', email: 'ui-e2e@example.com', password: 'password123' },
    }),
  })
  testSessionCookie = (regRes.headers.get('set-cookie') || '').split(';')[0]

  // 在服务端以第二位普通成员（奕伶）独立会话注册其工作电脑（带旧版客户端“本人确认后执行”服务文案），供浏览器内超管直接跨账号开关测试
  const regTeammateRes = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'account.register',
      input: { name: '奕伶', email: 'yiling-ui@example.com', password: 'password123' },
    }),
  })
  const teammateSessionCookie = (regTeammateRes.headers.get('set-cookie') || '').split(';')[0]
  if (teammateSessionCookie) {
    await fetch(base + '/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teammateSessionCookie },
      body: JSON.stringify({
        action: 'ops.clientDeviceHeartbeat',
        input: {
          deviceId: 'dev-yiling-mbp-ui',
          deviceSecret: 'vfs_yiling_ui_secret_123456789012',
          name: '奕伶的 MacBook',
          host: 'yiling-mbp.local',
          model: 'Apple M2 · 16GB',
          installedAgents: ['codex'],
          services: [
            { id: 'vf-task-receiver', label: '接收团队派单', status: 'running', detail: '在线监听 · 本人确认后执行' },
          ],
        },
      }),
    })
  }

  // 预置一条未来 10 天内「已定题」待拍商单，核验运维监控独立模块与弹窗真实展示该商单（防止 pageResult 白名单洗掉 activeDealsSummary）
  const shNowParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const shMap = Object.fromEntries(shNowParts.map(p => [p.type, p.value]))
  const nearDealDate = new Date(Date.UTC(Number(shMap.year), Number(shMap.month) - 1, Number(shMap.day) + 10)).toISOString().slice(0, 10)
  const dealSeedRes = await fetch(base + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: testSessionCookie },
    body: JSON.stringify({
      action: 'deals.save',
      input: {
        client: '即梦联名测试',
        title: '实拍转电影感商单',
        status: '已定题',
        deliveryDate: nearDealDate,
        brief: '主打实拍转超现实与电影画面',
      },
    }),
  })
  assert.equal(dealSeedRes.status, 200)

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

    await until(() => find('.navitem[href="#monitor"]') && find('main') && !/正在读取项目/.test(find('main').innerText), 'signed-in workspace')

    // 初始无报错：侧边栏不应显示红点
    if (find('.navitem[href="#monitor"] .nav-alert-dot')) {
      issues.push('initial dot should be hidden')
    }

    // 2. 模拟定时脚本通过 API Key 导入每周高赞并上报报错
    await fetch('/api/workbench', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer vf-ui-e2e-secret',
      },
      body: JSON.stringify({
        action: 'topics.importWeeklyHot',
        input: {
          runId: 'ui-run-01',
          triggerSource: 'schedule',
          platforms: ['xiaohongshu', 'douyin', 'bilibili'],
          items: [
            {
              platform: 'bilibili',
              url: 'https://www.bilibili.com/video/BV1ui411c7mK',
              sourcePostId: 'BV1ui411c7mK',
              title: '真机UI验证每周高赞视频标题',
              author: '动画导演小林',
              likes: 28500,
              publishedAt: '2天前',
              keyword: 'AI动画分镜',
              filterVerifyAttempts: 1,
            },
            {
              platform: 'xiaohongshu',
              url: 'https://www.xiaohongshu.com/explore/6b23d4610000000013008a93',
              sourcePostId: '6b23d4610000000013008a93',
              title: '小红书竖屏封面比例与文字对齐校验',
              author: '视觉设计师小陈',
              likes: 15200,
              publishedAt: '1天前',
              keyword: 'AI动画分镜',
              filterVerifyAttempts: 1,
            },
          ],
          platformResults: [
            { platform: 'bilibili', keyword: 'AI动画分镜', status: 'ok', found: 10, aboveThreshold: 1, filterVerifyAttempts: 1 },
            { platform: 'xiaohongshu', keyword: 'AI动画分镜', status: 'failed', found: 0, aboveThreshold: 0, filterVerifyAttempts: 10, error: '小红书筛选校验失败（已重试 10 次）' },
          ],
        },
      }),
    })
    await fetch('/api/workbench', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VF-Automation-Key': 'vf-ui-e2e-secret',
      },
      body: JSON.stringify({
        action: 'ops.reportJobRun',
        input: {
          runId: 'ui-run-02',
          platform: 'douyin',
          status: 'blocked',
          error: '抖音触发登录/验证码已停机',
        },
      }),
    })

    // 触发焦点同步（模拟全局轮询在不进入运维页的情况下感知红点）
    window.dispatchEvent(new Event('focus'))
    await until(() => find('.navitem[href="#monitor"] .nav-alert-dot')?.title.includes('2 条未处理报错'), 'red dot appears on sidebar')

    const dot = find('.navitem[href="#monitor"] .nav-alert-dot')
    const dotStyle = getComputedStyle(dot)
    if (dotStyle.backgroundColor !== 'rgb(239, 68, 68)' || dotStyle.width !== '8px' || dotStyle.height !== '8px') {
      issues.push('unexpected dot style: ' + dotStyle.backgroundColor + ' ' + dotStyle.width)
    }
    if (!dot.title.includes('2 条未处理报错')) {
      issues.push('unexpected dot hover title: ' + dot.title)
    }

    // 3. 进入选题中台 → 参考库，验证「参考库」命名、「AI」成员归属筛选、来源下拉「每周高赞」与卡片标签/关键词/点赞展示
    find('.navitem[href^="#topics"]').click()
    await until(() => find('.topic-row'), 'topic card rendered')
    const tabsText = find('.topic-library-tabs')?.innerText || ''
    if (!tabsText.includes('参考库') || tabsText.includes('参考视频库')) {
      issues.push('expected 参考库 tab title instead of 参考视频库: ' + tabsText)
    }
    const memberSelect = find('select[aria-label="按成员筛选"]')
    if (!memberSelect || !Array.from(memberSelect.options).some(o => o.value === 'AI')) {
      issues.push('expected AI option in member filter select')
    } else {
      memberSelect.value = 'AI'
      memberSelect.dispatchEvent(new Event('change', { bubbles: true }))
      await frame()
      if (document.querySelectorAll('.topic-row').length < 2) {
        issues.push('filtering by member AI should show AI proposed reference cards')
      }
      memberSelect.value = 'all'
      memberSelect.dispatchEvent(new Event('change', { bubbles: true }))
      await frame()
    }
    const sourceSel = find('select[aria-label="入库来源筛选"]')
    if (!sourceSel) issues.push('missing source channel select')
    else {
      sourceSel.value = 'keyword_search'
      sourceSel.dispatchEvent(new Event('change', { bubbles: true }))
      await frame()
      const allCardsText = Array.from(document.querySelectorAll('.topic-row')).map(el => el.innerText).join('\\n')
      if (!allCardsText.includes('AI') || !allCardsText.includes('哔哩哔哩') || !allCardsText.includes('真机UI验证每周高赞视频标题') || !allCardsText.includes('2.9万')) {
        issues.push('weekly card content mismatch (expected AI avatar + card fields): ' + allCardsText)
      }
      if (document.querySelector('.topic-row .topic-weekly-hot-chip, .topic-row .topic-keyword-chip, .topic-row .topic-kind-badge')) {
        issues.push('weekly card still renders redundant tags or dead kind badge')
      }
    }

    // 3.5 核验 B 站 4:3 横封面与小红书 3:4 竖封面的比例类及右侧文字信息严格左对齐
    const landscapeThumb = find('.topic-row-thumb.is-landscape')
    const portraitThumb = find('.topic-row-thumb.is-portrait')
    if (!landscapeThumb || !portraitThumb) {
      issues.push('missing adaptive aspect classes (is-landscape / is-portrait)')
    } else {
      const lr = landscapeThumb.getBoundingClientRect()
      const pr = portraitThumb.getBoundingClientRect()
      if (Math.abs((lr.width / lr.height) - (4 / 3)) > 0.08) {
        issues.push('landscape thumb aspect not ~4:3: ' + lr.width + 'x' + lr.height)
      }
      if (Math.abs((pr.width / pr.height) - (3 / 4)) > 0.08) {
        issues.push('portrait thumb aspect not ~3:4: ' + pr.width + 'x' + pr.height)
      }
      const mains = Array.from(document.querySelectorAll('.topic-row .topic-row-main'))
      if (mains.length >= 2) {
        const left0 = mains[0].getBoundingClientRect().left
        const left1 = mains[1].getBoundingClientRect().left
        if (Math.abs(left0 - left1) > 0.5) {
          issues.push('text left edge misaligned across different cover ratios: ' + left0 + ' vs ' + left1)
        }
      }
    }

    // 3.6 在选题中台验证抓取规则已迁入运维监控，仅保留轻量跳转链接，点击跳往 #monitor 后在运维打开配置弹窗修改并保存
    if (find('.topic-thumb-play') || find('.topic-thumb-duration')) {
      issues.push('topic thumb should not render misleading video play button or duration badge')
    }
    if (find('.weekly-hot-config-bar')) {
      issues.push('WeeklyHotConfigPanel should no longer be embedded inside TopicLibrary')
    }
    const jumpToOpsLink = find('a.topic-ops-rule-link[href="#monitor"]')
    if (!jumpToOpsLink) issues.push('missing topic-ops-rule-link jump link to #monitor')
    else {
      jumpToOpsLink.click()
      await until(() => find('.ops-monitor-workspace') && find('.ops-clean-rule-card'), 'jumped to ops monitor from topics')
    }
    const outerBarText = find('.ops-clean-rule-card')?.innerText || ''
    if (!outerBarText.includes('采集规则与定时任务') || outerBarText.includes('小红书 ≥') || outerBarText.includes('±30分浮动')) {
      issues.push('outer minimal rule card should be named 采集规则与定时任务 and hide detailed thresholds/jitter: ' + outerBarText)
    }
    // 验证设备与服务折叠卡片三行触发栏高度严格一致（消除 Card 默认 gap 导致的火山云服务器高度不一致 Bug）
    const infraTriggers = Array.from(document.querySelectorAll('.ops-fold-card .ops-fold-trigger'))
    if (infraTriggers.length >= 3) {
      const heights = infraTriggers.map(el => Math.round(el.getBoundingClientRect().height))
      if (heights.some(h => Math.abs(h - heights[0]) > 1)) {
        issues.push('infra fold trigger height mismatch: ' + heights.join(' vs '))
      }
    }
    // 点击展开「任务配置」，显示多条并行规则，且规则行内不重复放“派发/立即抓取”按钮
    find('.ops-minimal-rule-toggle')?.click()
    await until(() => document.querySelectorAll('.ops-parallel-rule-row').length >= 2, 'parallel rules expanded')
    if (Array.from(document.querySelectorAll('.ops-parallel-rule-row button')).some(b => b.textContent.includes('立即抓取') || b.textContent.includes('派发'))) {
      issues.push('dispatch button should only exist in one place, not repeated on rule rows')
    }
    const cfgToggleBtn = Array.from(document.querySelectorAll('.ops-parallel-rule-row button')).find(b => b.textContent.includes('配置'))
    if (!cfgToggleBtn) issues.push('missing rule row 配置 button')
    else {
      cfgToggleBtn.click()
      await until(() => find('.weekly-hot-dialog .weekly-hot-config-form'), 'weekly hot config dialog open')
      // 验证弹窗顶部具备「关键词检索」「慢速刷流」「特定博主 / 网站」三个 Tab
      const modeTabsText = find('.weekly-hot-mode-tabs')?.innerText || ''
      if (!modeTabsText.includes('关键词检索') || !modeTabsText.includes('慢速刷流')) {
        issues.push('missing search/feed tabs in rule dialog: ' + modeTabsText)
      }
      const twiceBtn = Array.from(document.querySelectorAll('.weekly-hot-freq-btn')).find(b => b.textContent.includes('每周多次'))
      twiceBtn?.click()
      await frame()

      const setInputVal = (el, val, name) => {
        if (!el) throw new Error('missing input element: ' + name)
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, val)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
      const kwInput = find('input[aria-label="新增搜索关键词"]')
      setInputVal(kwInput, '电影感提示词', 'kwInput')
      await frame()

      const xhsLikesInput = find('input[aria-label="小红书最低点赞门槛"]')
      setInputVal(xhsLikesInput, '2500', 'xhsLikesInput')
      await frame()

      if (document.documentElement.scrollWidth > window.innerWidth + 2) {
        issues.push('config panel horizontal overflow: ' + document.documentElement.scrollWidth)
      }

      const saveBtn = Array.from(document.querySelectorAll('.weekly-hot-config-form button')).find(b => b.textContent.includes('保存抓取规则'))
      saveBtn?.click()
      await until(() => find('.weekly-hot-dialog')?.innerText.includes('抓取规则已保存'), 'config saved notice')
      const dialogDescText = find('.weekly-hot-dialog .dialog-head')?.innerText || ''
      if (!dialogDescText.includes('小红书 ≥2,500赞')) {
        issues.push('updated threshold not reflected in dialog header: ' + dialogDescText)
      }
      if (find('.weekly-hot-advanced-body')) {
        issues.push('advanced options should stay collapsed by default (progressive disclosure)')
      }
      // 核验渐进式展开后逐键输入 1 -> 2 不会因即时下限钳制变成 32 (QA #4)
      find('.weekly-hot-advanced-toggle')?.click()
      await until(() => find('input[aria-label="海外单平台刷流条数"]'), 'advanced options expanded')
      const stepsInput = find('input[aria-label="海外单平台刷流条数"]')
      setInputVal(stepsInput, '1', 'stepsInput-1')
      await frame()
      setInputVal(stepsInput, stepsInput.value + '2', 'stepsInput-2')
      await frame()
      if (stepsInput.value !== '12') {
        issues.push('expected keystroke 1->2 to stay 12, got ' + stepsInput.value)
      }
      const closeBtn = find('.weekly-hot-dialog [aria-label="关闭抓取规则弹窗"]')
      closeBtn?.click()
      await until(() => !find('.weekly-hot-dialog'), 'weekly hot config dialog closed')

      // 3.7 核验运维监控独立「AI 选品与排序策略」模块两列键值展示完整可见，且可修改 6 大类权重、其他灵感比例与保留条数
      const modEl = find('.ops-curation-module')
      if (!modEl) {
        issues.push('ops-curation-module missing in ops monitor')
      } else {
        const modTxt = modEl.innerText || ''
        const kvText = key => {
          const row = modEl.querySelector('[data-curation-key="' + key + '"]')
          return row ? { dt: row.querySelector('dt')?.innerText?.trim() || '', dd: row.querySelector('dd')?.innerText?.trim() || row.innerText.trim() } : null
        }
        const otherRow = kvText('other')
        const highRow = kvText('weight-high')
        const dealsRow = kvText('deals')
        const feedFilterRow = kvText('feed-filter')
        const promptRow = kvText('prompt')
        if (
          !modTxt.includes('AI 选品与排序策略') ||
          !modTxt.includes('7 高热 + 3 黑马') ||
          feedFilterRow?.dd !== '仅按赞初筛' ||
          !highRow?.dd.includes('AIGC教程 · VibeCoding教程') ||
          otherRow?.dt !== '其他灵感' ||
          !otherRow?.dd.includes('≤20%') ||
          !dealsRow?.dd.includes('即梦联名测试') ||
          promptRow?.dt !== '选品手册'
        ) {
          issues.push('ops-curation-module missing expected structured summary: ' + modTxt)
        }
      }
      const openCurationBtn = Array.from(document.querySelectorAll('.ops-curation-module-head button')).find(b => b.textContent.includes('AI 选品标准'))
      openCurationBtn?.click()
      await until(() => find('.ops-curation-dialog'), 'curation dialog open')
      if (document.fonts?.ready) await document.fonts.ready
      await frame()
      const dealsNoteTxt = find('.ops-curation-deals-note')?.innerText || ''
      if (!dealsNoteTxt.includes('即梦联名测试')) {
        issues.push('curation dialog missing active deals note: ' + dealsNoteTxt)
      }
      const promptTa = find('textarea[aria-label="黄白账号选品手册提示词"]')
      if (!promptTa || !promptTa.value.includes('我是黄白')) {
        issues.push('default huangbai profile prompt missing in curation dialog')
      }
      // 像素级对齐检查：6 行权重同行同高同列，7 个数字输入框按列左对齐
      const weightRows = Array.from(document.querySelectorAll('.ops-curation-dialog .cfg-weight'))
      if (weightRows.length !== 6) {
        issues.push('expected 6 weight rows, got ' + weightRows.length)
      } else {
        const colLefts = [null, null, null]
        weightRows.forEach((row, rIdx) => {
          const btns = Array.from(row.querySelectorAll('.cfg-seg > button'))
          if (btns.length !== 3) {
            issues.push('weight row ' + rIdx + ' expected 3 buttons, got ' + btns.length)
            return
          }
          const rects = btns.map(b => b.getBoundingClientRect())
          for (let i = 1; i < rects.length; i++) {
            if (Math.abs(rects[i].top - rects[0].top) > 1.2 || Math.abs(rects[i].height - rects[0].height) > 1.2) {
              issues.push('weight row ' + rIdx + ' button wrapped/misaligned: ' + JSON.stringify(rects.map(r => ({ t: Math.round(r.top), h: Math.round(r.height) }))))
            }
          }
          rects.forEach((r, cIdx) => {
            if (colLefts[cIdx] === null) colLefts[cIdx] = r.left
            else if (Math.abs(r.left - colLefts[cIdx]) > 1.2) {
              issues.push('weight col ' + cIdx + ' left edge misaligned on row ' + rIdx + ': ' + r.left + ' vs ' + colLefts[cIdx])
            }
          })
        })
      }
      const quotaInputs = Array.from(document.querySelectorAll('.ops-curation-dialog .cfg-pair .cfg-number input'))
      if (quotaInputs.length !== 7) {
        issues.push('expected 7 quota numeric inputs, got ' + quotaInputs.length)
      } else {
        const leftBuckets = []
        for (const inp of quotaInputs) {
          const r = inp.getBoundingClientRect()
          const bucket = leftBuckets.find(b => Math.abs(b - r.left) <= 1.5)
          if (bucket === undefined) leftBuckets.push(r.left)
        }
        if (leftBuckets.length > 2) {
          issues.push('quota numeric inputs misaligned across >2 columns: ' + leftBuckets.map(v => Math.round(v)).join(', '))
        }
      }
      const designHighBtn = Array.from(document.querySelectorAll('[aria-label="设计教程权重"] button')).find(b => b.textContent.includes('高权重'))
      designHighBtn?.click()
      await frame()
      const pctInput = find('input[aria-label="其他灵感占比上限"]')
      setInputVal(pctInput, '30', 'pctInput')
      const keepInput = find('input[aria-label="单轮最终保留条数"]')
      setInputVal(keepInput, '15', 'keepInput')
      await frame()
      if (document.documentElement.scrollWidth > window.innerWidth + 2) {
        issues.push('curation dialog horizontal overflow: ' + document.documentElement.scrollWidth)
      }
      const saveCurBtn = Array.from(document.querySelectorAll('.ops-curation-dialog button')).find(b => b.textContent.includes('保存选品策略'))
      saveCurBtn?.click()
      await until(() => {
        const mod = find('.ops-curation-module')
        if (!mod || find('.ops-curation-dialog')) return false
        const quotaTxt = mod.querySelector('[data-curation-key="quota"]')?.innerText || ''
        const otherDd = mod.querySelector('[data-curation-key="other"] dd')?.innerText || ''
        const highDd = mod.querySelector('[data-curation-key="weight-high"] dd')?.innerText || ''
        return quotaTxt.includes('每轮留 15 条') && otherDd.includes('≤30%') && highDd.includes('AIGC教程 · VibeCoding教程 · 设计教程')
      }, 'curation config saved and reflected in ops monitor module')
      // 跨卡回归：保存 AI 选品策略后，原有采集规则数量与平台门槛均完好保留
      if (document.querySelectorAll('.ops-parallel-rule-row').length < 2) {
        issues.push('saving AI curation unexpectedly altered parallel rules list')
      }
    }

    // 3.8 模拟 Mac mini 上报 1 小时浮动心跳，并在运维页点击「派发抓取」加入队列
    await fetch('/api/workbench', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VF-Automation-Key': 'vf-ui-e2e-secret',
      },
      body: JSON.stringify({
        action: 'ops.workerHeartbeat',
        input: {
          workerName: 'Mac mini 抓取机',
          host: 'huangbaideMac-mini.local',
          state: 'idle',
          nextHeartbeatInSeconds: 3720,
          nextScheduledRunAt: '2026-12-30T01:22:00Z',
          claimNext: false,
        },
      }),
    })
    const openDispatchBtn = Array.from(document.querySelectorAll('.ops-clean-stream-actions button')).find(b => b.textContent.includes('派发抓取'))
    openDispatchBtn?.click()
    await until(() => find('.ops-dispatch-dialog'), 'dispatch dialog open')
    const defaultPresetBtn = find('.ops-dispatch-preset-btn')
    defaultPresetBtn?.click()
    await until(() => !find('.ops-dispatch-dialog') && find('.ops-clean-lines')?.innerText.includes('排第 1 位'), 'quick queue feedback')

    // 4. 在一屏运维监控页面核验健康设备行默认全部收起（仅红灯告警行允许自动展开）、7 槽位卡片、运行记录展开与消红点操作
    const nonRedExpanded = Array.from(document.querySelectorAll('.ops-fold-row.is-open'))
      .filter(row => !row.querySelector('.ops-fold-trigger .ops-lamp-dot.is-red'))
    if (nonRedExpanded.length !== 0) {
      issues.push('healthy infra rows should be collapsed by default')
    }
    const runsSubtab = Array.from(document.querySelectorAll('.ops-clean-subtab')).find(b => b.textContent.includes('运行记录'))
    runsSubtab?.click()
    await until(() => document.querySelectorAll('.ops-clean-lines .ops-line-summary').length >= 2, 'runs list rendered')
    for (const s of document.querySelectorAll('.ops-clean-lines .ops-line-summary')) s.click()
    await frame()
    const monitorText = find('.ops-monitor-workspace').innerText
    if (!monitorText.includes('小红书筛选校验失败（已重试 10 次）') || !monitorText.includes('抖音触发登录/验证码已停机')) {
      issues.push('ops monitor error text missing')
    }

    // 4.2 验证同渠道多关键词/刷流合并为单行，且点击「查看详情」弹出包含抓到的参考库同款视频卡片的大弹窗
    await fetch('/api/workbench', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer vf-ui-e2e-secret',
      },
      body: JSON.stringify({
        action: 'topics.importWeeklyHot',
        input: {
          runId: 'ui-run-x-merge',
          triggerSource: 'manual',
          ruleName: '海外慢速刷流',
          platforms: ['x'],
          items: [
            {
              platform: 'x',
              url: 'https://x.com/minchoi/status/1900000000000000001',
              sourcePostId: 'x:1900000000000000001',
              title: 'X渠道合并与大弹窗视频详情验证卡片',
              author: 'minchoi',
              likes: 4200,
              publishedAt: '1天前',
              keyword: 'AI video',
            },
          ],
          platformResults: [
            { platform: 'x', keyword: '周高赞:AI video', status: 'ok', found: 1, aboveThreshold: 1 },
            { platform: 'x', keyword: '刷流推荐', status: 'ok', found: 1, aboveThreshold: 1 },
          ],
        },
      }),
    })
    find('.ops-monitor-refresh-btn')?.click()
    await until(() => find('.ops-clean-lines')?.innerText.includes('海外慢速刷流'), 'merged x run synced in runs list')
    const xRunSummary = Array.from(document.querySelectorAll('.ops-clean-lines .ops-line-summary'))
      .find(el => el.innerText.includes('海外慢速刷流'))
    const xRunRow = xRunSummary?.closest('.ops-line-row')
    if (xRunRow && !xRunRow.classList.contains('is-open')) {
      xRunSummary?.click()
    }
    await until(() => xRunRow && xRunRow.classList.contains('is-open') && xRunRow.querySelector('.ops-line-detail'), 'merged x run row expanded')
    const xChannelRows = xRunRow ? xRunRow.querySelectorAll('.ops-plat-breakdown-row') : []
    if (xChannelRows.length !== 1) {
      issues.push('expected duplicate X channel rows to merge into 1 row, got ' + xChannelRows.length)
    }
    const viewDetailBtn = xRunRow
      ? Array.from(xRunRow.querySelectorAll('button')).find(b => b.textContent.includes('查看详情'))
      : null
    if (!viewDetailBtn) {
      issues.push('missing 查看详情 button on expanded run row')
    } else {
      viewDetailBtn.click()
      await until(() => find('.ops-run-detail-modal') && find('.ops-run-topic-card'), 'run detail modal with topic cards opened')
      const modalText = find('.ops-run-detail-modal')?.innerText || ''
      if (!modalText.includes('X渠道合并与大弹窗视频详情验证卡片') || !modalText.includes('新增入库')) {
        issues.push('run detail modal missing captured video card details: ' + modalText)
      }
      find('.ops-run-detail-modal [aria-label="关闭运行详情"]')?.click()
      await until(() => !find('.ops-run-detail-modal'), 'run detail modal closed')
    }

    // 点击「全部标为已处理」，红点应立即消失
    const ackAllBtn = Array.from(document.querySelectorAll('.ops-monitor-workspace button')).find(b => b.textContent.includes('全部标为已处理'))
    if (!ackAllBtn) issues.push('missing ack all button')
    else {
      ackAllBtn.click()
      await until(() => !find('.navitem[href="#monitor"] .nav-alert-dot'), 'red dot disappears after ack')
    }

    // 5. 验证小红书双小号：1号正常 / 2号需验证 -> 侧边栏亮 #f59e0b 黄点；双号均需验证 -> 升级亮 #ef4444 红点
    await fetch('/api/workbench', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VF-Automation-Key': 'vf-ui-e2e-secret',
      },
      body: JSON.stringify({
        action: 'ops.workerHeartbeat',
        input: {
          workerId: 'macmini',
          state: 'error',
          xhsAccounts: {
            default: { status: 'ok', accountName: '黄白探路1号', lastSuccessAt: '2026-12-24T10:00:00Z' },
            'xhs-backup': { status: 'blocked', accountName: '黄白探路2号', blockedAt: '2026-12-24T10:01:00Z', keyword: 'Seedance' },
          },
        },
      }),
    })
    window.dispatchEvent(new Event('focus'))
    await until(() =>
      find('.navitem[href="#monitor"] .nav-alert-dot.is-warning') &&
      find('.ops-monitor-workspace')?.innerText.includes('黄白探路2号'),
    'yellow warning dot & account nickname synced for 1-of-2 XHS blocked')
    const yellowDot = find('.navitem[href="#monitor"] .nav-alert-dot.is-warning')
    if (getComputedStyle(yellowDot).backgroundColor !== 'rgb(245, 158, 11)') {
      issues.push('unexpected yellow dot color: ' + getComputedStyle(yellowDot).backgroundColor)
    }

    await fetch('/api/workbench', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VF-Automation-Key': 'vf-ui-e2e-secret',
      },
      body: JSON.stringify({
        action: 'ops.workerHeartbeat',
        input: {
          workerId: 'macmini',
          state: 'error',
          xhsAccounts: {
            default: { status: 'blocked', accountName: '黄白探路1号', blockedAt: '2026-12-24T10:03:00Z', keyword: 'AI短片' },
            'xhs-backup': { status: 'blocked', accountName: '黄白探路2号', blockedAt: '2026-12-24T10:01:00Z', keyword: 'Seedance' },
          },
          tiktokAccount: { status: 'blocked', slot: 'default', checkedAt: '2026-12-24T10:03:00Z', reason: 'TikTok 滑块验证' },
          instagramAccount: { status: 'blocked', slot: 'default', checkedAt: '2026-12-24T10:03:00Z', reason: 'Instagram 身份验证' },
        },
      }),
    })
    window.dispatchEvent(new Event('focus'))
    await until(() =>
      find('.navitem[href="#monitor"] .nav-alert-dot:not(.is-warning)'),
    'red error dot synced when both XHS blocked')

    // 6. 验证 Mac mini 折叠展开四宫格、7 槽位极简账号卡片点击弹窗、远程开窗与隔空扫码完整链路
    await fetch('/api/workbench', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VF-Automation-Key': 'vf-ui-e2e-secret',
      },
      body: JSON.stringify({
        action: 'ops.workerHeartbeat',
        input: {
          workerId: 'macmini',
          host: 'huangbaideMac-mini.local',
          state: 'idle',
          claimNext: false,
          systemMetrics: {
            cpuPercent: 21.4,
            loadAvg1m: 1.62,
            loadAvg5m: 1.35,
            cpuCores: 10,
            memUsedGb: 10.4,
            memTotalGb: 16.0,
            diskFreeGb: 215.8,
            diskTotalGb: 460.4,
            nasMounted: true,
            nasName: 'SANDISK ELE',
            nasFreeGb: 1858.2,
            nasTotalGb: 1862.8,
            uptimeSeconds: 264000,
            egoProcessCount: 16,
            egoMemMb: 2350,
          },
          xhsAccounts: {
            default: { status: 'ok', accountName: '黄白探路1号', lastSuccessAt: '2026-12-24T10:10:00Z', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
            'xhs-backup': { status: 'blocked', accountName: '黄白探路2号', blockedAt: '2026-12-24T10:01:00Z', checkedAt: '2026-12-24T10:10:00Z', keyword: 'Seedance' },
          },
          douyinAccount: { status: 'ok', slot: 'default', accountName: '飞翔的海燕', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
          bilibiliAccount: { status: 'ok', slot: 'default', accountName: '海燕看科技', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
          xAccount: { status: 'ok', slot: 'default', accountName: '@vf_x', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
          tiktokAccount: { status: 'ok', slot: 'default', accountName: '@vf_tt', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
          instagramAccount: { status: 'ok', slot: 'default', accountName: '@vf_ig', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
          youtubeAccount: { status: 'ok', slot: 'default', accountName: '@vf_yt', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
        },
      }),
    })
    window.dispatchEvent(new Event('focus'))
    await until(() => find('.ops-fold-card')?.innerText.includes('素材盘已挂载'), 'heartbeat systemMetrics synced to UI')
    const macFoldTrigger = Array.from(document.querySelectorAll('.ops-fold-trigger')).find(b => b.innerText.includes('Mac mini'))
    macFoldTrigger?.click()
    await until(() => find('.ops-fold-row.is-open .ops-mini-stats-grid'), 'mac mini fold body expanded')
    const macBodyText = find('.ops-fold-row.is-open .ops-fold-body').innerText
    if (!macBodyText.includes('21.4%') || !macBodyText.includes('浏览器驻留 2350 MB')) {
      issues.push('system metrics fold body text mismatch: ' + macBodyText.slice(0, 400))
    }
    if (!macBodyText.includes('后台程序')) {
      issues.push('expected collapsed Mac mini background services bar in fold body')
    } else {
      const macSvcBar = find('.ops-fold-row.is-open .ops-svc-summary-bar')
      if (find('.ops-fold-row.is-open .ops-svc-compact-list')) {
        issues.push('healthy Mac mini background services should be collapsed by default')
      }
      macSvcBar?.click()
      await until(() => (find('.ops-fold-row.is-open')?.innerText || '').includes('向量森林抓片机器人'), 'mac mini compact service list expanded')
      macSvcBar?.click()
    }
    const getFoldRow = label => Array.from(document.querySelectorAll('.ops-fold-row'))
      .find(el => el.querySelector('.ops-fold-trigger')?.textContent.includes(label))
    if (!getFoldRow('MacBook Pro 备用机')) {
      issues.push('missing MacBook Pro 备用机 fold row in OpsMonitor UI (check pageResult normalization)')
    } else {
      getFoldRow('MacBook Pro 备用机')?.querySelector('.ops-fold-trigger')?.click()
      await until(() => Boolean(getFoldRow('MacBook Pro 备用机')?.querySelector('.ops-svc-summary-bar')), 'standby worker fold expanded')
      getFoldRow('MacBook Pro 备用机')?.querySelector('.ops-svc-summary-bar')?.click()
      await until(() => Boolean(getFoldRow('MacBook Pro 备用机')?.textContent.includes('独立外网通道')), 'standby worker compact service list expanded')
      getFoldRow('MacBook Pro 备用机')?.querySelector('.ops-fold-trigger')?.click()
    }
    if (getFoldRow('火山云服务器')) {
      await until(() => {
        const r = getFoldRow('火山云服务器')
        if (!r) return false
        if (!r.classList.contains('is-open')) {
          r.querySelector('.ops-fold-trigger')?.click()
          return false
        }
        const bar = r.querySelector('.ops-svc-summary-bar')
        if (bar && !r.querySelector('.ops-svc-compact-list')) {
          bar.click()
          return false
        }
        return r.textContent.includes('工作台主服务')
      }, 'cloud server compact service list expanded')
      getFoldRow('火山云服务器')?.querySelector('.ops-fold-trigger')?.click()
    }
    if (document.querySelectorAll('.ops-clean-acc-tile').length !== 8) {
      issues.push('expected 8 clean account tiles, got ' + document.querySelectorAll('.ops-clean-acc-tile').length)
    } else {
      const tilesWithoutCheckTime = Array.from(document.querySelectorAll('.ops-clean-acc-tile'))
        .filter(el => !(el.getAttribute('title') || '').includes('最近检测：'))
      if (tilesWithoutCheckTime.length > 0) {
        issues.push('expected all 8 account tiles to expose 最近检测 timestamp, missing count: ' + tilesWithoutCheckTime.length)
      }
    }

    // 6.1b 验证自动复检恢复黄灯「曾异常·已恢复」与点击「确认恢复绿灯」恢复绿灯，然后再切回红灯继续后续开窗与扫码验证
    await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-ui-e2e-secret' },
      body: JSON.stringify({
        action: 'ops.workerHeartbeat',
        input: {
          workerId: 'macmini',
          state: 'idle',
          claimNext: false,
          xhsAccounts: {
            default: { status: 'ok', accountName: '黄白探路1号', lastSuccessAt: '2026-12-24T10:15:00Z', checkedAt: '2026-12-24T10:15:00Z', verifiedAt: '2026-12-24T10:15:00Z' },
            'xhs-backup': {
              status: 'ok',
              accountName: '黄白探路2号',
              autoRecovered: true,
              recoveredAt: '2026-12-24T10:15:00Z',
              recoveredFromBlockedAt: '2026-12-24T10:01:00Z',
              checkedAt: '2026-12-24T10:15:00Z',
              verifiedAt: '2026-12-24T10:15:00Z',
            },
          },
        },
      }),
    })
    find('.ops-monitor-refresh-btn')?.click()
    await until(() => {
      const t2 = Array.from(document.querySelectorAll('.ops-clean-acc-tile')).find(el => el.innerText.includes('小红书 2号'))
      return Boolean(t2 && t2.classList.contains('is-warn') && t2.querySelector('.ops-lamp-dot.is-yellow'))
    }, 'autoRecovered yellow lamp rendered on 小红书 2号')

    const yellowTile = Array.from(document.querySelectorAll('.ops-clean-acc-tile')).find(el => el.innerText.includes('小红书 2号'))
    yellowTile?.click()
    await until(() => find('.ops-acc-detail-dialog')?.innerText.includes('曾异常·已恢复'), 'yellow account dialog shows 曾异常·已恢复')
    const ackGreenBtn = Array.from(document.querySelectorAll('.ops-acc-detail-dialog button'))
      .find(b => b.textContent.includes('确认恢复绿灯'))
    if (!ackGreenBtn) {
      issues.push('missing 确认恢复绿灯 button in autoRecovered account dialog')
    } else {
      ackGreenBtn.click()
      await until(() => {
        const t2 = Array.from(document.querySelectorAll('.ops-clean-acc-tile')).find(el => el.innerText.includes('小红书 2号'))
        return Boolean(t2 && !t2.classList.contains('is-warn') && t2.querySelector('.ops-lamp-dot.is-green'))
      }, 'clicking 确认恢复绿灯 turned 小红书 2号 back to green lamp')
    }
    find('.ops-acc-detail-dialog .ops-dialog-close')?.click()
    await until(() => !find('.ops-acc-detail-dialog'), 'yellow recovery dialog closed')

    // 恢复「小红书 2号」为确认后的新一轮红灯事件（时间戳新于确认时间）用于后续开窗与隔空扫码全链路校验
    const freshBlockedIso = new Date(Date.now() + 2000).toISOString()
    await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-ui-e2e-secret' },
      body: JSON.stringify({
        action: 'ops.workerHeartbeat',
        input: {
          workerId: 'macmini',
          state: 'idle',
          claimNext: false,
          xhsAccounts: {
            default: { status: 'ok', accountName: '黄白探路1号', lastSuccessAt: freshBlockedIso, checkedAt: freshBlockedIso, verifiedAt: freshBlockedIso },
            'xhs-backup': { status: 'blocked', accountName: '黄白探路2号', blockedAt: freshBlockedIso, checkedAt: freshBlockedIso, keyword: 'Seedance' },
          },
        },
      }),
    })
    find('.ops-monitor-refresh-btn')?.click()
    await until(() => {
      const t2 = Array.from(document.querySelectorAll('.ops-clean-acc-tile')).find(el => el.innerText.includes('小红书 2号'))
      return Boolean(t2 && t2.classList.contains('is-err') && t2.querySelector('.ops-lamp-dot.is-red'))
    }, '小红书 2号 restored to red blocked state for QR e2e')

    // 点开红灯的「小红书 2号」卡片弹窗，点击「在 Mac mini 打开窗口」
    const blockedTile = Array.from(document.querySelectorAll('.ops-clean-acc-tile')).find(el => el.innerText.includes('小红书 2号'))
    blockedTile?.click()
    await until(() => find('.ops-acc-detail-dialog'), 'account detail dialog open')
    const openLoginBtn = Array.from(document.querySelectorAll('.ops-acc-detail-dialog button'))
      .find(b => b.textContent.includes('在 Mac mini 打开窗口'))
    if (!openLoginBtn) issues.push('missing 在 Mac mini 打开窗口 button in account detail dialog')
    else {
      openLoginBtn.click()
      await until(() => find('.ops-cmd-notice')?.innerText.includes('在 Mac mini 打开小红书（小号2 · 备用槽）'), 'remote open command dispatched')
      const openPoll = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-ui-e2e-secret' },
        body: JSON.stringify({ action: 'ops.pollWorkerCommands', input: { waitMs: 0 } }),
      }).then(r => r.json())
      for (const c of (openPoll.commands || [])) {
        await fetch('/api/workbench', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-ui-e2e-secret' },
          body: JSON.stringify({ action: 'ops.reportWorkerCommand', input: { commandId: c.id, status: 'succeeded', resultSummary: '已打开窗口' } }),
        })
      }
    }
    find('.ops-acc-detail-dialog .ops-dialog-close')?.click()
    await until(() => !find('.ops-acc-detail-dialog'), 'account detail dialog closed')

    // 6.2 验证「释放浏览器内存」（需先取消排队中的抓取任务使其空闲）
    const recycleBtn = Array.from(document.querySelectorAll('.ops-fold-foot-btns button'))
      .find(b => b.textContent.includes('释放浏览器内存'))
    if (!recycleBtn) issues.push('missing 释放浏览器内存 button')
    else {
      recycleBtn.click()
      await until(() => find('.ops-cmd-notice')?.innerText.includes('温和重启空闲 Ego Lite 浏览器释放内存'), 'recycle browsers command dispatched')
    }

    // 6.3 验证「隔空扫码」弹窗：账号弹窗转扫码无焦点锁死、出图前禁用核验、刷新清旧图、切走侧边栏立即销毁
    async function drainPendingExcept(targetType) {
      for (let i = 0; i < 8; i++) {
        const r = await fetch('/api/workbench', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-ui-e2e-secret' },
          body: JSON.stringify({ action: 'ops.pollWorkerCommands', input: { waitMs: 0 } }),
        }).then(res => res.json())
        const cmd = (r.commands || [])[0]
        if (!cmd) return null
        if (cmd.command === targetType) return cmd
        await fetch('/api/workbench', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-ui-e2e-secret' },
          body: JSON.stringify({ action: 'ops.reportWorkerCommand', input: { commandId: cmd.id, status: 'succeeded' } }),
        })
      }
      return null
    }

    blockedTile?.click()
    await until(() => find('.ops-acc-detail-dialog'), 'account detail dialog reopened for QR')
    const qrBtn = Array.from(document.querySelectorAll('.ops-acc-detail-dialog button')).find(b => b.textContent.includes('隔空扫码'))
    if (!qrBtn) issues.push('missing 隔空扫码 button in account detail dialog')
    else {
      qrBtn.click()
      await until(() => find('.ops-qr-dialog') && !find('.ops-acc-detail-dialog'), 'QR modal opened and account dialog cleanly closed')
      const verifyBtnBeforeImg = Array.from(document.querySelectorAll('.ops-qr-dialog button'))
        .find(b => b.textContent.includes('我已扫码，立即核验'))
      if (!verifyBtnBeforeImg?.disabled) {
        issues.push('verify button must be disabled before current QR screenshot arrives')
      }

      const qrCmdObj = await drainPendingExcept('capture_login_qr')
      if (!qrCmdObj) issues.push('missing capture_login_qr command in poll')
      else {
        await fetch('/api/workbench', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-ui-e2e-secret' },
          body: JSON.stringify({
            action: 'ops.reportWorkerCommand',
            input: {
              commandId: qrCmdObj.id,
              status: 'succeeded',
              resultSummary: '已截取实时二维码画面',
              qrImageDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            },
          }),
        })
        await until(() => find('.ops-qr-dialog .ops-qr-image'), 'QR screenshot rendered in modal')

        const dlg = find('.ops-qr-dialog')
        if (dlg.scrollWidth > dlg.clientWidth + 2) {
          issues.push('QR dialog horizontal overflow: ' + dlg.scrollWidth + ' > ' + dlg.clientWidth)
        }

        const refreshQrBtn = Array.from(document.querySelectorAll('.ops-qr-dialog button'))
          .find(b => b.textContent.includes('刷新二维码'))
        refreshQrBtn?.click()
        await frame()
        if (find('.ops-qr-dialog .ops-qr-image')) {
          issues.push('old QR image must be cleared immediately on refresh')
        }

        await new Promise(r => setTimeout(r, 150))
        const qrCmdObj2 = await drainPendingExcept('capture_login_qr')
        if (qrCmdObj2) {
          await fetch('/api/workbench', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-ui-e2e-secret' },
            body: JSON.stringify({
              action: 'ops.reportWorkerCommand',
              input: {
                commandId: qrCmdObj2.id,
                claimId: qrCmdObj2.claimId,
                status: 'succeeded',
                resultSummary: '已截取第 2 张实时二维码',
                qrImageDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAADYv8WvAAAADklEQVR42mNk+M/AQAIAAfsB/ch269YAAAAASUVORK5CYII=',
              },
            }),
          })
          await until(() => find('.ops-qr-dialog .ops-qr-image'), 'second QR image visible before sidebar switch')
        }
        const sidebarOverviewLink = find('a.navitem[href="#overview"]')
        const sidebarMonitorLink = find('a.navitem[href="#monitor"]')
        if (!sidebarOverviewLink || !sidebarMonitorLink) {
          issues.push('missing real sidebar links for #overview or #monitor')
        } else {
          sidebarOverviewLink.click()
          await frame()
          await new Promise(r => setTimeout(r, 120))
          const burnedOnLeave = await fetch('/api/workbench?opsQrSnapshot=1&platform=xiaohongshu&slot=xhs-backup').then(r => r.json())
          if (burnedOnLeave.available !== false) {
            issues.push('QR snapshot must be burned immediately when leaving monitor via real sidebar pushState')
          }
          sidebarMonitorLink.click()
          if (find('.ops-qr-dialog') || find('.ops-qr-image')) {
            issues.push('stale QR dialog/image flashed at 0ms on sidebar return to #monitor')
          }
          await frame()
          if (find('.ops-qr-dialog') || find('.ops-qr-image')) {
            issues.push('stale QR dialog/image remained visible after 1 frame on sidebar return')
          }
          await new Promise(r => setTimeout(r, 400))
          if (find('.ops-qr-dialog') || find('.ops-qr-image')) {
            issues.push('stale QR dialog/image visible at 400ms on sidebar return')
          }
        }
      }
    }

    // 10. 核验「团队工作电脑」分区、单行后台程序内联开关（.ops-mini-switch）与本地智能体派单交互
    const clientHbRes = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'ops.clientDeviceHeartbeat',
        input: {
          deviceId: 'dev-hb-air-ui',
          deviceSecret: 'vfs_ui_test_secret_12345678901234',
          name: '黄白的马克布克艾尔',
          host: 'hb-air.local',
          model: 'Apple M3 · 24GB',
          installedAgents: ['codex', 'antigravity'],
          syncedSkillsCount: 26,
          systemMetrics: { cpuPercent: 11.4, memUsedGb: 9.2, memTotalGb: 24, diskFreeGb: 240, diskTotalGb: 512, batteryPercent: 92, batteryCharging: true },
        },
      }),
    }).then(r => r.json())
    if (!clientHbRes?.ok) {
      issues.push('failed to register team laptop in UI test')
    } else {
      find('.ops-monitor-refresh-btn')?.click()
      await until(() => (find('.ops-team-devices-panel')?.innerText || '').includes('黄白的马克布克艾尔'), 'team laptop rendered in TeamDevicesSection')
      const devRowTrigger = Array.from(document.querySelectorAll('.ops-team-dev-trigger')).find(el => el.textContent.includes('黄白的马克布克艾尔'))
      devRowTrigger?.click()
      await until(() => find('.ops-team-dev-row.is-open .ops-svc-summary-bar'), 'team laptop fold body opened')
      find('.ops-team-dev-row.is-open .ops-svc-summary-bar')?.click()
      await until(() => document.querySelectorAll('.ops-team-dev-row.is-open .ops-mini-switch').length >= 3, 'personal background switches rendered inline')

      const keepawakeSwitch = find('.ops-team-dev-row.is-open button[aria-label="防休眠守护开关"]')
      if (!keepawakeSwitch) {
        issues.push('missing inline 防休眠守护开关 inside compact service list')
      } else {
        const beforeChecked = keepawakeSwitch.getAttribute('aria-checked')
        keepawakeSwitch.click()
        await until(() => find('.ops-team-dev-row.is-open button[aria-label="防休眠守护开关"]')?.getAttribute('aria-checked') !== beforeChecked, 'inline switch toggled state')
      }

      // 验证另一位团队成员（奕伶）已登记的笔记本同时展示，超管可直接开关他人「接收团队派单」，且界面去除“本人确认后执行”误导并展示极简权限说明
      if (!(find('.ops-team-devices-panel')?.innerText || '').includes('奕伶的 MacBook')) {
        issues.push('second teammate laptop 奕伶的 MacBook not rendered in TeamDevicesSection')
      }
      const yilingRowBtn = Array.from(document.querySelectorAll('.ops-team-dev-trigger')).find(el => el.textContent.includes('奕伶的 MacBook'))
      yilingRowBtn?.click()
      await until(() => document.querySelectorAll('.ops-team-dev-row.is-open').length >= 2, 'second teammate laptop opened')
      const yilingOpenRow = Array.from(document.querySelectorAll('.ops-team-dev-row.is-open')).find(el => el.textContent.includes('奕伶的 MacBook'))
      yilingOpenRow?.querySelector('.ops-svc-summary-bar')?.click()
      await until(() => yilingOpenRow?.querySelector('button[aria-label="接收团队派单开关"]'), 'teammate taskReceiver switch rendered')
      if ((yilingOpenRow?.innerText || '').includes('本人确认后执行')) {
        issues.push('legacy 本人确认后执行 text should be replaced by live super-admin controllable status')
      }
      if (!find('.ops-team-devices-panel .ops-team-perm-hint')?.textContent?.includes('无需成员电脑确认')) {
        issues.push('missing concise permission hint .ops-team-perm-hint on TeamDevicesSection')
      }
      if (document.querySelectorAll('.ops-team-devices-panel .ops-team-perm-hint').length !== 1) {
        issues.push('expected single unified .ops-team-perm-hint without repeating per open device')
      }
      const rxSwitch = yilingOpenRow?.querySelector('button[aria-label="接收团队派单开关"]')
      if (rxSwitch?.disabled) {
        issues.push('super admin must be able to toggle teammate 接收团队派单开关 directly')
      } else if (rxSwitch) {
        rxSwitch.click()
        await until(() => yilingOpenRow?.querySelector('button[aria-label="接收团队派单开关"]')?.getAttribute('aria-checked') === 'false', 'super admin turned off teammate taskReceiver')
        rxSwitch.click()
        await until(() => yilingOpenRow?.querySelector('button[aria-label="接收团队派单开关"]')?.getAttribute('aria-checked') === 'true', 'super admin turned back on teammate taskReceiver')
      }

      // 打开派单弹窗并派发一条智能体任务
      const openDispatchBtn = Array.from(document.querySelectorAll('.ops-team-devices-panel button')).find(b => b.textContent.includes('派发任务'))
      if (!openDispatchBtn) {
        issues.push('missing 派发任务 button on TeamDevicesSection')
      } else {
        openDispatchBtn.click()
        await until(() => find('.ops-team-dispatch-dialog'), 'dispatch creation dialog opened')
        const titleInput = find('.ops-team-dispatch-dialog input[type="text"]')
        const promptBox = find('.ops-team-dispatch-dialog textarea')
        const setNativeVal = (el, val) => {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
          setter?.call(el, val)
          el.dispatchEvent(new Event('input', { bubbles: true }))
        }
        setNativeVal(titleInput, '自动汇总本周爆款选题')
        setNativeVal(promptBox, '读取参考库最新 10 条视频标题并提炼切入点')
        find('.ops-team-dispatch-dialog button[type="submit"]')?.click()
        await until(() => !find('.ops-team-dispatch-dialog') && (find('.ops-team-dispatches-block')?.innerText || '').includes('自动汇总本周爆款选题'), 'new dispatch row rendered')
      }

      // 11. T14 核验：Mac mini 锁屏状态下外层摘要显示「已锁屏」，账号详情弹窗提示锁屏说明及「在 Mac mini 打开窗口」返回锁屏引导
      await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-ui-e2e-secret' },
        body: JSON.stringify({
          action: 'ops.workerHeartbeat',
          input: {
            workerId: 'macmini',
            workerName: 'Mac mini',
            host: 'macmini.local',
            state: 'idle',
            systemMetrics: { cpuPercent: 14, memPercent: 52, diskFreeGb: 105, diskTotalGb: 228, nasMounted: true, nasFreeGb: 1700, nasTotalGb: 2000, screenLocked: true },
            claimNext: false,
          },
        }),
      })
      find('.ops-monitor-refresh-btn')?.click()
      await until(() => (getFoldRow('Mac mini')?.innerText || '').includes('已锁屏'), 'Mac mini fold summary shows 已锁屏')
      document.querySelector('.ops-clean-acc-tile')?.click()
      await until(() => find('.ops-acc-detail-dialog'), 'account dialog opened while Mac mini locked')
      if (!(find('.ops-acc-detail-dialog .ops-acc-feedback.warn')?.textContent || '').includes('已锁屏')) {
        issues.push('expected lock-screen warning hint inside account detail dialog when Mac mini is locked')
      }
      find('.ops-acc-detail-dialog .ops-dialog-close')?.click()
      await until(() => !find('.ops-acc-detail-dialog'), 'account dialog closed after lockscreen check')
    }

    window.navigationIssues = issues
  `
  await writeFile(scriptFile, browserScript, 'utf8')
  const { stdout } = await run(runner, [base + '/', scriptFile, '1240'])
  assert.deepEqual(JSON.parse(stdout), [], 'UI issues: ' + stdout)

  // P1-17 多尺寸视口（320 / 390 / 768 / 1175 / 1240）真机 WebKit 布局验收：一屏渐进式运维页、7 槽位卡片、规则弹窗与扫码弹窗零横向溢出
  const responsiveScriptFile = join(dir, 'verify-responsive.js')
  const responsiveScript = `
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
    location.hash = '#monitor'
    await until(() => find('.ops-monitor-workspace') && document.querySelectorAll('.ops-clean-acc-tile').length === 8, 'monitor loaded')

    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push('page overflow at ' + window.innerWidth + ': ' + document.documentElement.scrollWidth)
    }
    const teamCard = find('.ops-team-devices-panel')
    if (teamCard && teamCard.scrollWidth > teamCard.clientWidth + 1) {
      issues.push('team devices panel overflow at ' + window.innerWidth + ': ' + teamCard.scrollWidth + ' > ' + teamCard.clientWidth)
    }
    for (const tile of document.querySelectorAll('.ops-clean-acc-tile')) {
      if (tile.scrollWidth > tile.clientWidth + 1) {
        issues.push('account tile overflow at ' + window.innerWidth + ': ' + tile.scrollWidth + ' > ' + tile.clientWidth)
      }
    }

    document.querySelector('.ops-clean-acc-tile')?.click()
    await until(() => find('.ops-acc-detail-dialog'), 'account dialog opened')
    const qrBtn = Array.from(document.querySelectorAll('.ops-acc-detail-dialog button')).find(b => b.textContent.includes('隔空扫码'))
    qrBtn?.click()
    await until(() => find('.ops-qr-dialog'), 'QR modal opened')
    const dlg = find('.ops-qr-dialog')
    const dlgRect = dlg.getBoundingClientRect()
    if (dlg.scrollWidth > dlg.clientWidth + 1) {
      issues.push('dialog scroll overflow at ' + window.innerWidth + ': ' + dlg.scrollWidth + ' > ' + dlg.clientWidth)
    }
    for (const btn of dlg.querySelectorAll('.ops-qr-foot button')) {
      const br = btn.getBoundingClientRect()
      if (br.right > dlgRect.right + 1 || br.left < dlgRect.left - 1) {
        issues.push('dialog button outside bounds at ' + window.innerWidth + ': btn=' + Math.round(br.left) + '..' + Math.round(br.right) + ' dlg=' + Math.round(dlgRect.left) + '..' + Math.round(dlgRect.right))
      }
    }
    find('.ops-qr-close-btn')?.click()
    await until(() => !find('.ops-qr-dialog'), 'QR modal closed')

    if (!find('.ops-parallel-rules-list')) {
      find('.ops-minimal-rule-toggle')?.click()
      await until(() => find('.ops-parallel-rule-row'), 'parallel rules expanded for responsive test')
    }
    // 回归校验：监控平台 10 格统一矩阵（8 登录账号 + 2 免登录平台）同高齐平且无溢出，外层采集规则与选品策略无溢出
    const gridTiles = Array.from(document.querySelectorAll('.ops-clean-acc-grid > button'))
    if (gridTiles.length !== 10) {
      issues.push('expected 10 tiles in 监控平台 grid at ' + window.innerWidth + ', got ' + gridTiles.length)
    } else {
      const h0 = gridTiles[0].getBoundingClientRect().height
      for (const tile of gridTiles) {
        if (Math.abs(tile.getBoundingClientRect().height - h0) > 1.5) {
          issues.push('监控平台 tile height mismatch at ' + window.innerWidth + ': ' + tile.innerText.trim())
        }
      }
    }
    for (const sel of ['.ops-clean-pub-tile', '.ops-parallel-rule-row', '.ops-rule-col-scope', '.ops-curation-module', '.ops-curation-kv dd']) {
      for (const el of document.querySelectorAll(sel)) {
        if (el.scrollWidth > el.clientWidth + 1.5) {
          issues.push('outer element overflow at ' + window.innerWidth + ' (' + sel + '): ' + el.scrollWidth + ' > ' + el.clientWidth)
        }
      }
    }
    const checkDialogBounds = (dlg, label) => {
      const dr = dlg.getBoundingClientRect()
      const form = dlg.querySelector('.weekly-hot-config-form')
      const body = dlg.querySelector('.cfg-body')
      const foot = dlg.querySelector('.cfg-foot')
      for (const [name, el] of [['dlg', dlg], ['form', form], ['body', body], ['foot', foot]]) {
        if (el && el.scrollWidth > el.clientWidth + 1.5) {
          issues.push(label + ' ' + name + ' overflow at ' + window.innerWidth + ': ' + el.scrollWidth + '/' + el.clientWidth)
        }
      }
      for (const btn of dlg.querySelectorAll('.cfg-head .dialog-close, .cfg-foot button')) {
        const br = btn.getBoundingClientRect()
        if (br.right > dr.right + 1.5 || br.left < dr.left - 1.5) {
          issues.push(label + ' button outside bounds at ' + window.innerWidth + ': ' + btn.textContent.trim())
        }
      }
    }
    const cfgBtn = Array.from(document.querySelectorAll('.ops-parallel-rule-row button')).find(b => b.textContent.includes('配置'))
    cfgBtn?.click()
    await until(() => find('.weekly-hot-dialog .weekly-hot-config-form'), 'weekly hot dialog open')
    if (document.fonts?.ready) await document.fonts.ready
    await frame()
    checkDialogBounds(find('.weekly-hot-dialog'), 'rule-dialog')
    // 回归校验 R1-B2：桌面端启用 X 形成双列关键词时，两列顶部必须齐平（差 ≤ 1px）
    if (window.innerWidth >= 1175) {
      const xCheck = Array.from(document.querySelectorAll('.weekly-hot-dialog .cfg-plat-check')).find(el => el.innerText.includes('X (Twitter)'))?.querySelector('input')
      if (xCheck && !xCheck.checked) {
        xCheck.click()
        await frame()
      }
      const entryCols = Array.from(document.querySelectorAll('.weekly-hot-dialog .cfg-pair .cfg-entry-col'))
      if (entryCols.length === 2) {
        const top0 = entryCols[0].getBoundingClientRect().top
        const top1 = entryCols[1].getBoundingClientRect().top
        if (Math.abs(top0 - top1) > 1.2) {
          issues.push('dual keyword columns top misaligned at ' + window.innerWidth + ': ' + top0 + ' vs ' + top1)
        }
      }
      if (xCheck && xCheck.checked) {
        xCheck.click()
        await frame()
      }
    }
    find('.weekly-hot-dialog [aria-label="关闭抓取规则弹窗"]')?.click()
    await until(() => !find('.weekly-hot-dialog'), 'weekly hot dialog closed')

    const openCurBtn = Array.from(document.querySelectorAll('.ops-curation-module-head button')).find(b => b.textContent.includes('AI 选品标准'))
    openCurBtn?.click()
    await until(() => find('.ops-curation-dialog .weekly-hot-config-form'), 'curation dialog open for responsive test')
    await frame()
    const curDlg = find('.ops-curation-dialog')
    checkDialogBounds(curDlg, 'curation-dialog')
    const curWeightRows = Array.from(curDlg.querySelectorAll('.cfg-weight'))
    const colLefts = [null, null, null]
    curWeightRows.forEach((row, rIdx) => {
      const btns = Array.from(row.querySelectorAll('.cfg-seg > button'))
      const rects = btns.map(b => b.getBoundingClientRect())
      for (let i = 1; i < rects.length; i++) {
        if (Math.abs(rects[i].top - rects[0].top) > 1.2 || Math.abs(rects[i].height - rects[0].height) > 1.2) {
          issues.push('curation weight row ' + rIdx + ' wrapped at ' + window.innerWidth)
        }
      }
      rects.forEach((r, cIdx) => {
        if (colLefts[cIdx] === null) colLefts[cIdx] = r.left
        else if (Math.abs(r.left - colLefts[cIdx]) > 1.2) {
          issues.push('curation weight col ' + cIdx + ' misaligned at ' + window.innerWidth)
        }
      })
    })
    const curQuotaInputs = Array.from(curDlg.querySelectorAll('.cfg-pair .cfg-number input'))
    const qBuckets = []
    for (const inp of curQuotaInputs) {
      const r = inp.getBoundingClientRect()
      if (!qBuckets.some(b => Math.abs(b - r.left) <= 1.5)) qBuckets.push(r.left)
    }
    const maxCols = curDlg.querySelector('.cfg-body').clientWidth >= 600 ? 2 : 1
    if (qBuckets.length > maxCols) {
      issues.push('curation quota inputs misaligned at ' + window.innerWidth + ': buckets=' + qBuckets.map(v => Math.round(v)).join(','))
    }
    find('.ops-curation-dialog [aria-label="关闭 AI 选品配置弹窗"]')?.click()
    await until(() => !find('.ops-curation-dialog'), 'curation dialog closed')

    window.navigationIssues = issues
  `
  await writeFile(responsiveScriptFile, responsiveScript, 'utf8')
  for (const width of ['320', '390', '640', '641', '768', '1175', '1240', '1440']) {
    const res = await run(runner, [base + '/#monitor', responsiveScriptFile, width])
    assert.deepEqual(JSON.parse(res.stdout), [], `Responsive UI issues at ${width}px: ${res.stdout}`)
  }
})
