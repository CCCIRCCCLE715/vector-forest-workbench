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

    // 3. 进入选题中台 → 参考视频库，验证「每周高赞」筛选与卡片标签/关键词/点赞展示
    find('.navitem[href^="#topics"]').click()
    await until(() => find('.topic-row'), 'topic card rendered')
    const weeklyBtn = find('.topic-weekly-filter-btn')
    if (!weeklyBtn) issues.push('missing weekly hot filter button')
    else {
      weeklyBtn.click()
      await frame()
      const allCardsText = Array.from(document.querySelectorAll('.topic-row')).map(el => el.innerText).join('\\n')
      if (!allCardsText.includes('每周高赞') || !allCardsText.includes('关键词：AI动画分镜') || !allCardsText.includes('2.9万')) {
        issues.push('weekly card content mismatch: ' + allCardsText)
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

    // 3.6 在选题中台验证外层精简栏不外露全部抓取条件，点击「配置抓取规则」以弹窗打开、修改并保存
    if (find('.topic-thumb-play') || find('.topic-thumb-duration')) {
      issues.push('topic thumb should not render misleading video play button or duration badge')
    }
    const outerBarText = find('.weekly-hot-compact-bar')?.innerText || ''
    if (outerBarText.includes('小红书 ≥') || outerBarText.includes('±30分浮动')) {
      issues.push('outer compact bar should not expose detailed thresholds/jitter: ' + outerBarText)
    }
    const cfgToggleBtn = Array.from(document.querySelectorAll('.weekly-hot-config-bar button')).find(b => b.textContent.includes('配置抓取规则'))
    if (!cfgToggleBtn) issues.push('missing weekly hot config button')
    else {
      cfgToggleBtn.click()
      await until(() => find('.weekly-hot-dialog .weekly-hot-config-form'), 'weekly hot config dialog open')
      const twiceBtn = Array.from(document.querySelectorAll('.weekly-hot-freq-btn')).find(b => b.textContent.includes('每周多次'))
      twiceBtn?.click()
      await frame()

      const kwInput = find('input[aria-label="新增搜索关键词"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(kwInput, '电影感提示词')
      kwInput.dispatchEvent(new Event('input', { bubbles: true }))
      await frame()

      const xhsLikesInput = find('input[aria-label="小红书最低点赞门槛"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(xhsLikesInput, '2500')
      xhsLikesInput.dispatchEvent(new Event('input', { bubbles: true }))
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
      await until(() => find('input[aria-label="海外单平台滚动步数"]'), 'advanced options expanded')
      const stepsInput = find('input[aria-label="海外单平台滚动步数"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(stepsInput, '1')
      stepsInput.dispatchEvent(new Event('input', { bubbles: true }))
      await frame()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(stepsInput, stepsInput.value + '2')
      stepsInput.dispatchEvent(new Event('input', { bubbles: true }))
      await frame()
      if (stepsInput.value !== '12') {
        issues.push('expected keystroke 1->2 to stay 12, got ' + stepsInput.value)
      }
      const closeBtn = find('.weekly-hot-dialog [aria-label="关闭抓取规则弹窗"]')
      closeBtn?.click()
      await until(() => !find('.weekly-hot-dialog'), 'weekly hot config dialog closed')
    }

    // 3.8 模拟 Mac mini 上报 1 小时浮动心跳，并在选题中台点「派发到队列」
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
    const quickQueueBtn = Array.from(document.querySelectorAll('.weekly-hot-config-bar button')).find(b => b.textContent.includes('派发到队列'))
    quickQueueBtn?.click()
    await until(() => find('.weekly-hot-config-bar')?.innerText.includes('已加入 Mac mini 队列'), 'quick queue feedback')

    // 4. 进入运维监控页面，核验 Mac mini 在线卡片、排队列表、六平台状态灯与消红点操作
    find('.navitem[href="#monitor"]').click()
    await until(() =>
      find('.ops-monitor-workspace') &&
      find('.ops-worker-panel') &&
      find('.ops-monitor-workspace').innerText.includes('在线空闲') &&
      find('.ops-monitor-workspace').innerText.includes('#1 排队中'),
    'ops monitor workspace hydrated')
    const monitorText = find('.ops-monitor-workspace').innerText
    if (!monitorText.includes('小红书筛选校验失败（已重试 10 次）') || !monitorText.includes('抖音触发登录/验证码已停机') || !monitorText.includes('10/10')) {
      issues.push('ops monitor error text missing')
    }
    for (const pill of document.querySelectorAll('.ops-platform-pill')) {
      if (pill.scrollWidth > pill.clientWidth + 1) {
        issues.push('platform pill text overflow at 1240: ' + pill.innerText.replace(/\\s+/g, ' ') + ' (' + pill.scrollWidth + '>' + pill.clientWidth + ')')
      }
    }
    if (document.querySelectorAll('.ops-monitor-lamps .ops-lamp-dot.is-red').length !== 2 || document.querySelectorAll('.ops-monitor-lamps .ops-lamp-dot.is-green').length !== 1) {
      issues.push('platform lamps mismatch')
    }
    if (document.querySelectorAll('.ops-worker-status-pill .ops-lamp-dot.is-green').length !== 1) {
      issues.push('worker online green lamp missing')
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
            default: { status: 'ok', lastSuccessAt: '2026-12-24T10:00:00Z' },
            'xhs-backup': { status: 'blocked', blockedAt: '2026-12-24T10:01:00Z', keyword: 'Seedance' },
          },
        },
      }),
    })
    window.dispatchEvent(new Event('focus'))
    await until(() =>
      find('.navitem[href="#monitor"] .nav-alert-dot.is-warning') &&
      find('.ops-monitor-workspace')?.innerText.includes('1号正常 / 2号需验证'),
    'yellow warning dot & body synced for 1-of-2 XHS blocked')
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
            default: { status: 'blocked', blockedAt: '2026-12-24T10:03:00Z', keyword: 'AI短片' },
            'xhs-backup': { status: 'blocked', blockedAt: '2026-12-24T10:01:00Z', keyword: 'Seedance' },
          },
          tiktokAccount: { status: 'blocked', slot: 'default', checkedAt: '2026-12-24T10:03:00Z', reason: 'TikTok 滑块验证' },
          instagramAccount: { status: 'blocked', slot: 'default', checkedAt: '2026-12-24T10:03:00Z', reason: 'Instagram 身份验证' },
        },
      }),
    })
    window.dispatchEvent(new Event('focus'))
    await until(() =>
      find('.navitem[href="#monitor"] .nav-alert-dot:not(.is-warning)') &&
      find('.ops-monitor-workspace')?.innerText.includes('双号均需验证'),
    'red error dot & body synced when both XHS blocked')
    for (const pill of document.querySelectorAll('.ops-platform-pill')) {
      if (pill.scrollWidth > pill.clientWidth + 1) {
        issues.push('blocked platform pill overflow at 1240: ' + pill.innerText.replace(/\\s+/g, ' ') + ' (' + pill.scrollWidth + '>' + pill.clientWidth + ')')
      }
    }

    // 6. 切换到新 Tab「Mac mini 负载与账号控制」，验证机器负载四宫格、7 槽位账号矩阵与远程一键打开登录窗口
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
            default: { status: 'ok', lastSuccessAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
            'xhs-backup': { status: 'blocked', blockedAt: '2026-12-24T10:01:00Z', keyword: 'Seedance' },
          },
          douyinAccount: { status: 'ok', slot: 'default', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
          bilibiliAccount: { status: 'ok', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
          xAccount: { status: 'ok', slot: 'default', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
          tiktokAccount: { status: 'ok', slot: 'default', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
          instagramAccount: { status: 'ok', slot: 'default', checkedAt: '2026-12-24T10:10:00Z', verifiedAt: '2026-12-24T10:10:00Z' },
        },
      }),
    })
    window.dispatchEvent(new Event('focus'))
    await until(() => find('.ops-quick-load-chip')?.innerText.includes('CPU 21%'), 'heartbeat systemMetrics synced to UI')
    const nodeTabBtn = find('.ops-node-tab-btn')
    if (!nodeTabBtn) issues.push('missing Mac mini 负载与账号控制 tab button')
    else {
      nodeTabBtn.click()
      await until(() => find('.ops-node-control-view') && find('.ops-metrics-grid'), 'node control tab rendered')
      const nodeText = find('.ops-node-control-view').innerText
      if (!nodeText.includes('21.4%') || !nodeText.includes('Ego Lite 16 进程') || !nodeText.includes('已挂载')) {
        issues.push('system metrics card text mismatch: ' + nodeText.slice(0, 500))
      }
      if (document.querySelectorAll('.ops-account-control-card').length !== 7) {
        issues.push('expected 7 account control cards, got ' + document.querySelectorAll('.ops-account-control-card').length)
      }
      if (document.documentElement.scrollWidth > window.innerWidth + 2) {
        issues.push('node control tab horizontal overflow: ' + document.documentElement.scrollWidth)
      }
      const openLoginBtn = Array.from(document.querySelectorAll('.ops-account-control-card button'))
        .find(b => b.textContent.includes('在 Mac mini 打开登录'))
      if (!openLoginBtn) issues.push('missing 在 Mac mini 打开登录 button for blocked xhs-backup slot')
      else {
        openLoginBtn.click()
        await until(() => find('.ops-cmd-notice')?.innerText.includes('在 Mac mini 打开小红书（小号2 · 备用槽）'), 'remote open command dispatched')
        if (!find('.ops-commands-log-panel')?.innerText.includes('等待 Mac mini 响应')) {
          issues.push('command log item missing after dispatch')
        }
        // 模拟节点领取并完成该打开窗口指令，解除登录流程占用后再测「释放空闲浏览器内存」(P0-04)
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

      // 6.2 验证「释放空闲浏览器内存」按钮派发
      const recycleBtn = Array.from(document.querySelectorAll('.ops-node-hero-actions button'))
        .find(b => b.textContent.includes('释放空闲浏览器内存'))
      if (!recycleBtn) issues.push('missing 释放空闲浏览器内存 button')
      else {
        recycleBtn.click()
        await until(() => find('.ops-cmd-notice')?.innerText.includes('温和重启空闲 Ego Lite 浏览器释放内存'), 'recycle browsers command dispatched')
      }

      // 6.3 验证「隔空扫码」弹窗：等待派发完成后再逐条领指令、出图前禁用核验、刷新清旧图、verified===false 不误关弹窗、关闭立即销毁截图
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

      const blockedCard = Array.from(document.querySelectorAll('.ops-account-control-card'))
        .find(el => el.innerText.includes('小红书 · 小号 2'))
      const qrBtn = blockedCard && Array.from(blockedCard.querySelectorAll('button')).find(b => b.textContent.includes('隔空扫码'))
      if (!qrBtn) issues.push('missing 隔空扫码 button on xhs-backup card')
      else {
        qrBtn.click()
        await until(() => find('.ops-qr-dialog'), 'QR modal opened')
        const verifyBtnBeforeImg = Array.from(document.querySelectorAll('.ops-qr-dialog button'))
          .find(b => b.textContent.includes('我已扫码，立即核验'))
        if (!verifyBtnBeforeImg?.disabled) {
          issues.push('verify button must be disabled before current QR screenshot arrives')
        }

        // 等派发落库后再领 capture_login_qr 指令
        let qrCmdObj = null
        await until(() => !qrBtn.textContent.includes('截图中'), 'QR capture POST settled')
        qrCmdObj = await drainPendingExcept('capture_login_qr')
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

          // 校验弹窗内部无横向溢出且核验按钮完全在弹窗可视边界内 (P1-17)
          const dlg = find('.ops-qr-dialog')
          if (dlg.scrollWidth > dlg.clientWidth + 2) {
            issues.push('QR dialog horizontal overflow: ' + dlg.scrollWidth + ' > ' + dlg.clientWidth)
          }

          // 点击「刷新二维码截图」时必须立即隐藏旧图，不允许继续显示旧二维码 (P0-01)
          const refreshQrBtn = Array.from(document.querySelectorAll('.ops-qr-dialog button'))
            .find(b => b.textContent.includes('刷新二维码截图'))
          refreshQrBtn?.click()
          await frame()
          if (find('.ops-qr-dialog .ops-qr-image')) {
            issues.push('old QR image must be cleared immediately on refresh')
          }

          // P1-06 真实侧边栏 pushState 切走再切回回归：先为刷新会话回传第二张二维码使其可见，再点击真实侧边栏「总览」->「运维监控」
          await until(() => !refreshQrBtn.textContent.includes('截图中'), 'second QR capture POST settled')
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
    }

    window.navigationIssues = issues
  `
  await writeFile(scriptFile, browserScript, 'utf8')
  const { stdout } = await run(runner, [base + '/', scriptFile, '1240'])
  assert.deepEqual(JSON.parse(stdout), [], 'UI issues: ' + stdout)

  // P1-17 多尺寸视口（320 / 390 / 768 / 1175）真机 WebKit 布局验收：负载卡片、7 槽位账号矩阵与隔空扫码弹窗零横向溢出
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
    await until(() => find('.ops-monitor-workspace') && find('.ops-node-tab-btn'), 'monitor loaded')
    find('.ops-node-tab-btn').click()
    await until(() => find('.ops-node-control-view') && document.querySelectorAll('.ops-account-control-card').length === 7, 'node control loaded')

    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push('page overflow at ' + window.innerWidth + ': ' + document.documentElement.scrollWidth)
    }
    for (const card of document.querySelectorAll('.ops-metric-card')) {
      if (card.scrollWidth > card.clientWidth + 1) {
        issues.push('metric card overflow at ' + window.innerWidth + ': ' + card.scrollWidth + ' > ' + card.clientWidth)
      }
    }

    const qrBtn = Array.from(document.querySelectorAll('.ops-account-control-card button')).find(b => b.textContent.includes('隔空扫码'))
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
    const closeBtn = find('.ops-qr-close-btn')
    closeBtn?.click()
    await until(() => !find('.ops-qr-dialog'), 'QR modal closed')

    // 同时核验选题中台「配置抓取规则」弹窗在 320px 等窄屏下无横向溢出 (QA #17)
    location.hash = '#topics'
    await until(() => find('.weekly-hot-config-bar'), 'topics config bar loaded')
    const cfgBtn = Array.from(document.querySelectorAll('.weekly-hot-config-bar button')).find(b => b.textContent.includes('配置抓取规则'))
    cfgBtn?.click()
    await until(() => find('.weekly-hot-dialog .weekly-hot-config-form'), 'weekly hot dialog open')
    const hotDlg = find('.weekly-hot-dialog')
    const hotForm = find('.weekly-hot-config-form')
    if (hotDlg.scrollWidth > hotDlg.clientWidth + 1 || hotForm.scrollWidth > hotForm.clientWidth + 1) {
      issues.push('weekly-hot-dialog overflow at ' + window.innerWidth + ': dlg=' + hotDlg.scrollWidth + '/' + hotDlg.clientWidth + ' form=' + hotForm.scrollWidth + '/' + hotForm.clientWidth)
    }
    find('.weekly-hot-dialog [aria-label="关闭抓取规则弹窗"]')?.click()
    await until(() => !find('.weekly-hot-dialog'), 'weekly hot dialog closed')

    window.navigationIssues = issues
  `
  await writeFile(responsiveScriptFile, responsiveScript, 'utf8')
  for (const width of ['320', '390', '768', '1175', '1240']) {
    const res = await run(runner, [base + '/#monitor', responsiveScriptFile, width])
    assert.deepEqual(JSON.parse(res.stdout), [], `Responsive UI issues at ${width}px: ${res.stdout}`)
  }
})
