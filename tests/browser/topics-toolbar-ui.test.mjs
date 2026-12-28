// Run on macOS from the repo root with node --test tests/browser/topics-toolbar-ui.test.mjs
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

const run = promisify(execFile)
const user = { id: 'u1', name: '黄白', username: 'hb@example.org', role: 'admin', isSuperAdmin: true }
const now = new Date().toISOString()
const items = [
  {
    id: '1', url: 'https://x.com/FredrikGateh/status/1', createdAt: now, category: '参考',
    title: '海外刷流高赞案例 Seedance 实测', owner: user, sourcePlatform: 'x', sourceAuthor: 'FredrikGateh',
    sourceType: 'overseas_feed', sourceChannel: 'overseas_feed', sourceBookmarked: true, likes: 1000,
    weeklyKeywords: ['刷流推荐'], typeTags: ['AIGC教程'], comments: [],
    recommendations: [{ author: '系统', text: '每周高赞自动收录', sourceType: 'overseas_feed' }],
  },
  {
    id: '2', url: 'https://www.xiaohongshu.com/explore/2', createdAt: now, category: '参考',
    title: '设计教程参考', owner: user, sourcePlatform: 'xiaohongshu',
    sourceType: 'weekly_hot', sourceChannel: 'weekly_hot', likes: 5200,
    typeTags: ['设计教程'], comments: [],
    recommendations: [{ author: '系统', text: '每周高赞自动收录', sourceType: 'weekly_hot' }],
  },
  {
    id: '3', url: 'https://www.bilibili.com/video/BV1', createdAt: now, category: '选题',
    title: '正式选题案例', description: '完整测试选题描述内容', owner: user, sourcePlatform: 'bilibili',
    likes: 12000, typeTags: ['AI办公教程'], comments: [], recommendations: [],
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
await sleep(40)
const refTab = Array.from(document.querySelectorAll('.topic-library-tab')).find(b => b.textContent.includes('参考库'))
refTab?.click()
await sleep(60)

// 1. 校验冗余筛选器与旧拆散按钮已彻底移除
for (const obsolete of [
  '.topic-weekly-filter-btn',
  '.topic-sync-filter-btn',
  '.favorite-sync-gear',
  'select[aria-label="拆解状态筛选"]',
  'select[aria-label="最低点赞筛选"]',
]) {
  if (document.querySelector(obsolete)) issues.push('obsolete control still rendered: ' + obsolete)
}
if (document.querySelector('.topic-collect-foot')) {
  issues.push('idle collector card should not render extra footer row')
}

// 2. 校验顶栏收录区四个控件（链接框、单一展开按钮、一键读取收藏夹、自动抓取规则图标）紧凑同排
const quickAdd = document.querySelector('.topic-quick-add')
const ruleIconLink = quickAdd?.querySelector('a.topic-ops-rule-link[href="#monitor"]')
const favBtn = quickAdd?.querySelector('.favorite-sync-btn')
if (!ruleIconLink) issues.push('missing rule icon button in .topic-quick-add')
if (!favBtn) issues.push('missing favorite-sync-btn in .topic-quick-add')
if (window.innerWidth >= 1024 && ruleIconLink && favBtn) {
  const urlR = quickAdd.querySelector('.topic-url-field').getBoundingClientRect()
  const favR = favBtn.getBoundingClientRect()
  const ruleR = ruleIconLink.getBoundingClientRect()
  if (Math.abs(urlR.top - favR.top) > 1 || Math.abs(urlR.top - ruleR.top) > 1) {
    issues.push('desktop quick-add controls not on same row')
  }
}

// 3. 点击「一键读取收藏夹」打开标准设置弹窗，绝不跳转 vfworkbench://；启动同步出现 .favorite-report 时规则图标仍稳居原行
window.vfFavoriteReader = { postMessage() {} }
favBtn?.click()
await sleep(60)
const favModal = document.querySelector('.vf-modal[role="dialog"]')
if (!favModal || !favModal.innerText.includes('一键读取收藏夹') || !favModal.innerText.includes('同步平台')) {
  issues.push('clicking favorite-sync-btn did not open settings modal')
}
const ruleTopBeforeSync = ruleIconLink?.getBoundingClientRect().top
const startSyncBtn = Array.from(favModal?.querySelectorAll('button') || []).find(b => b.textContent.includes('开始读取'))
startSyncBtn?.click()
await sleep(60)
const reportBanner = document.querySelector('.favorite-report')
if (!reportBanner) {
  issues.push('starting sync did not render .favorite-report')
} else if (ruleIconLink) {
  const favTopDuring = favBtn.getBoundingClientRect().top
  const ruleTopDuring = ruleIconLink.getBoundingClientRect().top
  const repTop = reportBanner.getBoundingClientRect().top
  if (Math.abs(favTopDuring - ruleTopDuring) > 1 || Math.abs(ruleTopBeforeSync - ruleTopDuring) > 1 || repTop <= ruleTopDuring) {
    issues.push('ruleIconLink pushed below favorite-report: fav=' + favTopDuring + ' rule=' + ruleTopDuring + ' rep=' + repTop)
  }
}
window.__vfFavorites?.(btoa(JSON.stringify({ done: true, stopped: true })))
await sleep(40)
document.querySelector('.favorite-report button[aria-label="关闭同步结果"]')?.click()
await sleep(30)
delete window.vfFavoriteReader

// 4. 展开收录区后校验全部下拉框均包裹在标准 .vf-select 内，且右侧箭头留出标准边距
document.querySelector('.topic-url-field input')?.focus()
await sleep(40)
for (const sel of document.querySelectorAll('.topic-workspace select')) {
  const wrap = sel.closest('.vf-select')
  if (!wrap) {
    issues.push('raw select without .vf-select: ' + (sel.getAttribute('aria-label') || sel.className))
    continue
  }
  const wr = wrap.getBoundingClientRect()
  if (!wr.width || !wr.height) continue
  const arrow = wrap.querySelector(':scope > svg')
  if (!arrow) {
    issues.push('missing chevron svg in .vf-select: ' + sel.getAttribute('aria-label'))
    continue
  }
  const ar = arrow.getBoundingClientRect()
  const rightGap = Math.round(wr.right - ar.right)
  if (rightGap < 7 || rightGap > 12) {
    issues.push('unexpected arrow right gap ' + rightGap + 'px on ' + sel.getAttribute('aria-label'))
  }
  const displayEl = wrap.querySelector('.vf-input') || sel
  const padRight = parseFloat(getComputedStyle(displayEl).paddingRight)
  if (padRight < 28) {
    issues.push('insufficient padding-right ' + padRight + 'px on ' + sel.getAttribute('aria-label'))
  }
}

// 5. 校验精简后的 4 个下拉框 + 搜索框高度一致、<=860px 字号一致、桌面端单行对齐、手机端通栏搜索+双列网格且无横向溢出
const toolbar = document.querySelector('.topic-toolbar')
const tr = toolbar.getBoundingClientRect()
const searchBox = toolbar.querySelector('.topic-search')
const selects = Array.from(toolbar.querySelectorAll(':scope > .vf-select'))
if (selects.length !== 4) {
  issues.push('expected 4 selects in reference toolbar, got ' + selects.length)
}
if (window.innerWidth <= 860) {
  const memberFont = getComputedStyle(toolbar.querySelector('.topic-member-display')).fontSize
  const selectFont = getComputedStyle(selects[1].querySelector('select')).fontSize
  if (memberFont !== selectFont) {
    issues.push('member font ' + memberFont + ' != select font ' + selectFont + ' at ' + window.innerWidth)
  }
}
const sr = searchBox.getBoundingClientRect()
const heights = [sr, ...selects.map(s => s.getBoundingClientRect())].map(r => Math.round(r.height))
if (new Set(heights).size > 1) {
  issues.push('inconsistent toolbar control heights: ' + heights.join(','))
}
if (window.innerWidth >= 1200) {
  const tops = [sr, ...selects.map(s => s.getBoundingClientRect())].map(r => Math.round(r.top))
  if (new Set(tops).size > 1) {
    issues.push('desktop 4 filters and search should sit on one single row, got tops: ' + tops.join(','))
  }
}
if (window.innerWidth <= 430 && Math.abs(sr.width - tr.width) > 2) {
  issues.push('mobile search should span full toolbar width: ' + sr.width + ' vs ' + tr.width)
}
for (const el of [searchBox, ...selects]) {
  const r = el.getBoundingClientRect()
  if (Math.round(r.right - tr.right) > 1 || Math.round(tr.left - r.left) > 1) {
    issues.push('control overflows toolbar at width ' + window.innerWidth)
  }
}

// 6. 打开并关闭详情弹窗验证无未捕获异常
let runtimeErr = ''
const onErr = e => { runtimeErr = String(e.error || e.message || 'error') }
window.addEventListener('error', onErr)
document.querySelector('.topic-row')?.click()
await sleep(50)
document.querySelector('.topic-detail .dialog-close')?.click()
await sleep(40)
window.removeEventListener('error', onErr)
if (runtimeErr) issues.push('detail dialog close error: ' + runtimeErr)

if (document.documentElement.scrollWidth > window.innerWidth + 1) {
  issues.push('document horizontal overflow at width ' + window.innerWidth)
}
window.navigationIssues = issues
`

test('WebKit 多宽度校验：精简筛选栏单行自适应、顶栏单行整合自动抓取图标、收藏夹弹窗化不乱跳外部应用', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-topics-toolbar-'))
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

  for (const width of [1440, 1024, 780, 390, 320]) {
    const url = 'http://127.0.0.1:' + server.address().port + '/#topics'
    const { stdout } = await run(runner, [url, scriptPath, String(width)])
    assert.deepEqual(JSON.parse(stdout), [], 'width ' + width + ': ' + stdout)
  }
})
