import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { build } from 'vite'

const runExec = promisify(execFile)

const tempDir = await mkdtemp(join(tmpdir(), 'workbench-ops-round2-'))
const dataDir = join(tempDir, 'data')
process.env.WORKBENCH_DATA = dataDir
process.env.VF_AUTOMATION_API_KEY = 'vf-round2-auto-secret-key'
process.env.VF_DISABLE_ASYNC_ENRICH = '1'
process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS = '1'
process.env.WORKBENCH_SKIP_AI_CLI = '1'
process.env.WORKBENCH_TEAM_ACCOUNTS = JSON.stringify([
  ['admin@vf-round2.test', '黄白', 'admin-pass-2026', 'admin'],
  ['member@vf-round2.test', '普通成员', 'member-pass-2026', 'member'],
])

const { api, runMediaCleanup } = await import('../server.mjs')
const dbMod = await import('../db.mjs')
const opsMod = await import('../ops-monitor.mjs')
const { createPageStore, mergeMonotonicWeeklyConfig, preparePage } = await import('../src/page-data.js')

const server = createServer(api)
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

async function httpJson(path, { method = 'GET', body, cookie = '', headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const setCookie = res.headers.get('set-cookie')
  const parsedCookie = setCookie ? setCookie.split(';')[0] : ''
  return {
    status: res.status,
    cookie: parsedCookie,
    json: await res.json().catch(() => null),
  }
}

test.after(async () => {
  delete process.env.VF_AUTOMATION_API_KEY
  delete process.env.VF_OPS_ADMIN_EMAILS
  delete process.env.VOLC_TOS_BUCKET
  delete process.env.VOLC_TOS_ACCESS_KEY_ID
  delete process.env.VOLC_TOS_SECRET_ACCESS_KEY
  delete process.env.VOLC_TOS_PUBLIC_ENDPOINT
  delete process.env.VOLC_TOS_INTERNAL_ENDPOINT
  delete process.env.VOLC_TOS_FORCE_PATH_STYLE
  delete process.env.WORKBENCH_TEAM_ACCOUNTS
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
  dbMod.closeDatabase(dataDir)
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})

test('P0-1: 备份与清理权限门控 — 未登录 401，普通成员无白名单 403 且禁自提权，空/无效白名单 403，可信管理员 200', async () => {
  delete process.env.VF_OPS_ADMIN_EMAILS

  const adminSign = await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'admin@vf-round2.test', password: 'admin-pass-2026' } },
  })
  assert.equal(adminSign.status, 200)
  assert.equal(adminSign.json.user.role, 'admin')

  const memberSign = await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'member@vf-round2.test', password: 'member-pass-2026' } },
  })
  assert.equal(memberSign.status, 200)
  assert.equal(memberSign.json.user.role, undefined)

  // 未登录 -> 401
  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.backupDatabase', input: {} },
  })).status, 401)
  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'ops.cleanupExpiredMedia', input: {} },
  })).status, 401)

  // 普通成员不能通过 account.setAccess 把自己或他人提权为 admin
  const selfPromote = await httpJson('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'account.setAccess', input: { accountId: memberSign.json.user.id, role: 'admin' } },
  })
  assert.equal(selfPromote.status, 403)

  // 未设 VF_OPS_ADMIN_EMAILS 时：普通成员 403 & canManage=false；可信 admin 200 & canManage=true
  const memMon = await httpJson('/api/workbench?opsMonitor=1', { cookie: memberSign.cookie })
  assert.equal(memMon.status, 200)
  assert.equal(memMon.json.storageStatus.canManage, false)

  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'ops.backupDatabase', input: {} },
  })).status, 403)
  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    cookie: memberSign.cookie,
    body: { action: 'ops.cleanupExpiredMedia', input: {} },
  })).status, 403)

  const admMon = await httpJson('/api/workbench?opsMonitor=1', { cookie: adminSign.cookie })
  assert.equal(admMon.json.storageStatus.canManage, true)
  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'ops.backupDatabase', input: {} },
  })).status, 200)
  assert.equal((await httpJson('/api/workbench', {
    method: 'POST',
    cookie: adminSign.cookie,
    body: { action: 'ops.cleanupExpiredMedia', input: {} },
  })).status, 200)

  // 配置空串、纯分隔符或无效邮箱时：一律不得放行（包括 role=admin 也受显式无效配置拦截）
  for (const invalidVal of ['', '  , ; ', 'not-an-email']) {
    process.env.VF_OPS_ADMIN_EMAILS = invalidVal
    try {
      assert.equal((await httpJson('/api/workbench', {
        method: 'POST',
        cookie: memberSign.cookie,
        body: { action: 'ops.backupDatabase', input: {} },
      })).status, 403)
      assert.equal((await httpJson('/api/workbench', {
        method: 'POST',
        cookie: adminSign.cookie,
        body: { action: 'ops.backupDatabase', input: {} },
      })).status, 403)
      assert.equal((await httpJson('/api/workbench', {
        method: 'POST',
        cookie: adminSign.cookie,
        body: { action: 'ops.cleanupExpiredMedia', input: {} },
      })).status, 403)
    } finally {
      delete process.env.VF_OPS_ADMIN_EMAILS
    }
  }
})

test('P1-3, P2-1 & P2-6: 按槽隔离单平台昵称（禁止跨槽继承）、抓取写回保名与 HTML/凭据/占位符昵称拒绝', async () => {
  // P2-6: 拒绝 HTML 标签、脱敏占位符、URL、JSON 与凭据键值对，绝不覆盖旧真名
  for (const dirty of [
    '<script>alert(1)</script>',
    '<html><body>error</body></html>',
    '[已过滤页面HTML]',
    '[已脱敏凭据]',
    'cookie=session123456',
    'Authorization: Bearer abc.def.ghi',
    'https://www.xiaohongshu.com/explore',
    '{"name":"bad"}',
  ]) {
    assert.equal(opsMod.sanitizeAccountNickname(dirty), '', `should reject: ${dirty}`)
  }
  assert.equal(opsMod.sanitizeAccountNickname('甲号真名'), '甲号真名')

  const t0 = Date.now() + 100_000
  const iso0 = new Date(t0).toISOString()
  const iso1 = new Date(t0 + 10_000).toISOString()
  const iso2 = new Date(t0 + 20_000).toISOString()
  const iso3 = new Date(t0 + 30_000).toISOString()

  // 1. 抖音默认槽登记为「甲号真名」
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', accountName: '甲号真名', checkedAt: iso0, verifiedAt: iso0 },
  }, t0)
  let mon = await opsMod.readOpsMonitor({ nowMs: t0 })
  assert.equal(mon.douyinAccountAlert.slot, 'default')
  assert.equal(mon.douyinAccountAlert.accountName, '甲号真名')

  // 2. 注入脚本标签脏昵称 -> 不得变成「[已过滤页面HTML]」覆盖「甲号真名」
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', accountName: '<script>evil()</script>', checkedAt: iso1, verifiedAt: iso1 },
  }, t0 + 10_000)
  mon = await opsMod.readOpsMonitor({ nowMs: t0 + 10_000 })
  assert.equal(mon.douyinAccountAlert.accountName, '甲号真名')

  // 3. P1-3: 默认槽失效切到备用槽 xhs-backup（尚未探测出备用槽昵称）-> 严禁把默认槽「甲号真名」继承给备用槽！
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'xhs-backup', passiveProbe: true, checkedAt: iso2 },
  }, t0 + 20_000)
  mon = await opsMod.readOpsMonitor({ nowMs: t0 + 20_000 })
  assert.equal(mon.douyinAccountAlert.slot, 'xhs-backup')
  assert.equal(mon.douyinAccountAlert.accountName, '')

  // 4. 确认备用槽身份为「乙号真名」，再切回默认槽时「甲号真名」依然独立保留
  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'xhs-backup', accountName: '乙号真名', checkedAt: iso2, verifiedAt: iso2 },
  }, t0 + 25_000)
  mon = await opsMod.readOpsMonitor({ nowMs: t0 + 25_000 })
  assert.equal(mon.douyinAccountAlert.slot, 'xhs-backup')
  assert.equal(mon.douyinAccountAlert.accountName, '乙号真名')

  await opsMod.workerHeartbeat({
    workerId: 'macmini',
    state: 'idle',
    claimNext: false,
    douyinAccount: { status: 'ok', slot: 'default', passiveProbe: true, checkedAt: iso3 },
  }, t0 + 30_000)
  mon = await opsMod.readOpsMonitor({ nowMs: t0 + 30_000 })
  assert.equal(mon.douyinAccountAlert.slot, 'default')
  assert.equal(mon.douyinAccountAlert.accountName, '甲号真名')

  // 5. Python 节点与爬虫跨槽隔离 + P2-1 抓取写回（ok & blocked）保留同槽昵称
  const pyOut = execFileSync('python3', ['-c', `
import importlib.util, json, os, pathlib, sys, tempfile

w_spec = importlib.util.spec_from_file_location("vf_worker", "scripts/vf-macmini-worker.py")
w_mod = importlib.util.module_from_spec(w_spec)
w_spec.loader.exec_module(w_mod)

with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    xhs_f = root / "xhs.json"
    plat_f = root / "plat.json"
    os.environ["VF_XHS_SLOT_STATE_FILE"] = str(xhs_f)
    os.environ["VF_PLATFORM_STATE_FILE"] = str(plat_f)

    sys.path.insert(0, str(pathlib.Path("scripts").resolve()))
    s_spec = importlib.util.spec_from_file_location("vf_scraper", "scripts/vf_macmini_scraper.py")
    s_mod = importlib.util.module_from_spec(s_spec)
    s_spec.loader.exec_module(s_mod)
    s_mod.XHS_SLOT_STATE_FILE = xhs_f
    s_mod.PLATFORM_STATE_FILE = plat_f

    # P2-6 Python 侧拒绝 HTML 标签与占位符
    assert w_mod.sanitize_account_nickname("<script>alert(1)</script>") == ""
    assert w_mod.sanitize_account_nickname("[已过滤页面HTML]") == ""
    assert s_mod.sanitize_account_nickname("<script>alert(1)</script>") == ""

    # 保存小红书双槽与抖音默认槽昵称
    assert w_mod.save_local_account_nickname("xiaohongshu", "default", "小红书甲") == "小红书甲"
    assert w_mod.save_local_account_nickname("xiaohongshu", "xhs-backup", "小红书乙") == "小红书乙"
    assert w_mod.save_local_account_nickname("douyin", "default", "抖音默认甲") == "抖音默认甲"

    # P2-1: 爬虫实际抓取写回 ok 和 blocked 分支均不得抹除昵称
    s_mod.update_single_xhs_slot_state("default", {"status": "ok", "lastSuccessAt": "2026-12-27T10:00:00+08:00"})
    assert w_mod.load_xhs_accounts_slots()["default"]["accountName"] == "小红书甲"
    s_mod.update_single_xhs_slot_state("default", {"status": "blocked", "blockedAt": "2026-12-27T10:05:00+08:00", "keyword": "AI"})
    assert w_mod.load_xhs_accounts_slots()["default"]["accountName"] == "小红书甲"

    s_mod.update_platform_state("douyin", {"status": "ok", "slot": "default", "checkedAt": "2026-12-27T10:00:00+08:00"})
    assert w_mod.load_platform_accounts_state()["douyin"]["accountName"] == "抖音默认甲"
    s_mod.update_platform_state("douyin", {"status": "blocked", "slot": "default", "blockedAt": "2026-12-27T10:06:00+08:00", "reason": "验证"})
    assert w_mod.load_platform_accounts_state()["douyin"]["accountName"] == "抖音默认甲"

    # P1-3: 模拟抖音默认槽无 Cookie、备用槽有 Cookie -> 节点心跳必须上报 slot=xhs-backup 且不带「抖音默认甲」
    w_mod.clear_local_blocked_account_state("douyin", "default", account_name="抖音默认甲")
    def _mock_pres(sl):
        if sl == "default":
            return {"has_dir": True, "db_count": 1, "read_ok": True, "douyin": False, "xiaohongshu": True, "bilibili": False, "x": False, "tiktok": False, "instagram": False}
        return {"has_dir": True, "db_count": 1, "read_ok": True, "douyin": True, "xiaohongshu": True, "bilibili": False, "x": False, "tiktok": False, "instagram": False}
    w_mod._check_slot_cookie_presence = _mock_pres
    hb = w_mod.probe_all_accounts_health()
    assert hb["douyinAccount"]["slot"] == "xhs-backup", hb["douyinAccount"]
    assert hb["douyinAccount"].get("accountName", "") == "", hb["douyinAccount"]
    assert hb["douyinAccount"]["accountNamesBySlot"]["default"] == "抖音默认甲"
    print(json.dumps({"ok": True}))
`], { cwd: process.cwd(), encoding: 'utf8' })
  assert.equal(JSON.parse(pyOut.trim().split('\n').pop()).ok, true)
})

test('P1-4 & P2-4: 昵称 DOM 提取严禁误采发现流/帖子他人作者，探测内部超时与异常仅关闭自建 agent 空间保护用户页', async () => {
  const pyDomAndCleanup = execFileSync('python3', ['-c', `
import importlib.util, json, os, pathlib, subprocess, tempfile
spec = importlib.util.spec_from_file_location("vf_worker_dom", "scripts/vf-macmini-worker.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 导出 _JS_EXTRACT_ACCOUNT_NICK_FN 供 Node 在模拟 DOM 下直接核验小红书发现页与 Instagram 帖子头像防串号
print("JS_FN_START")
print(mod._JS_EXTRACT_ACCOUNT_NICK_FN)
print("JS_FN_END")

# P2-4: 验证 closedSpace=False 及 TimeoutExpired 时触发 agent-only 清理且绝不关闭 ownership=='user' 的空间
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    os.environ["VF_XHS_SLOT_STATE_FILE"] = str(root / "xhs.json")
    os.environ["VF_PLATFORM_STATE_FILE"] = str(root / "plat.json")
    mod._prepare_ego_slot_cmd = lambda sl: ["mock-ego"]
    calls = []
    def _mock_run_unclosed(cmd, *a, **kw):
        js = str(kw.get("input") or "")
        calls.append(js)
        class _R:
            returncode = 0
            stdout = ""
            stderr = ""
        r = _R()
        if "VF_NICK_CLEANUP:" in js:
            r.stdout = 'VF_NICK_CLEANUP:{"ok":true}\\n'
        else:
            r.stdout = 'VF_NICK_RESULT:{"accountName":"测试真名","closedSpace":false,"timedOutInternally":true}\\n'
        return r
    mod.subprocess.run = _mock_run_unclosed
    saved = mod._probe_single_account_nickname("douyin", "default")
    assert saved == "测试真名"
    assert len(calls) == 2, f"expected probe + agent-only cleanup, got {len(calls)}"
    assert "INTERNAL_PROBE_BUDGET_EXCEEDED" in calls[0]
    assert 's.ownership !== "agent"' in calls[1]
    assert "claimTaskSpace" not in calls[0] and "claimTaskSpace" not in calls[1]

    # 外层 TimeoutExpired 时同样执行 agent-only 兜底清理
    calls.clear()
    def _mock_run_timeout(cmd, *a, **kw):
        js = str(kw.get("input") or "")
        calls.append(js)
        if "VF_NICK_CLEANUP:" not in js:
            raise subprocess.TimeoutExpired(cmd, 26)
        class _R:
            returncode = 0
            stdout = 'VF_NICK_CLEANUP:{"ok":true}\\n'
            stderr = ""
        return _R()
    mod.subprocess.run = _mock_run_timeout
    assert mod._probe_single_account_nickname("douyin", "default") == ""
    assert len(calls) == 2 and "VF_NICK_CLEANUP:" in calls[1]
print("PY_P2_4_OK")
`], { cwd: process.cwd(), encoding: 'utf8' })

  assert.ok(pyDomAndCleanup.includes('PY_P2_4_OK'))
  const jsExtractFn = pyDomAndCleanup.split('JS_FN_START\n')[1].split('\nJS_FN_END')[0]

  // 在真实 WebKit 浏览器环境中执行 _JS_EXTRACT_ACCOUNT_NICK_FN，严格复现 P1-4 两个攻击面
  if (process.platform === 'darwin') {
    const webkitDir = await mkdtemp(join(tmpdir(), 'vf-nick-dom-'))
    try {
      const runner = join(webkitDir, 'runner')
      const runnerSrc = join(webkitDir, 'WebKitRunner.m')
      const scriptFile = join(webkitDir, 'dom-check.js')
      const webkitSrc = (await readFile('tests/browser/WebKit.m', 'utf8')).replace(
        '[window orderBack:nil];',
        'window.alphaValue = 0.01; window.ignoresMouseEvents = YES; [window orderFront:nil];'
      )
      await writeFile(runnerSrc, webkitSrc, 'utf8')
      const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
      const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await runExec('xcrun', ['--show-sdk-path'])).stdout.trim())
      await runExec('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', runnerSrc, '-o', runner])

      const domPageServer = createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body><div id="app"></div></body></html>')
      })
      await new Promise(r => domPageServer.listen(0, '127.0.0.1', r))
      const domUrl = `http://127.0.0.1:${domPageServer.address().port}/explore`

      const checkScript = `
        ${jsExtractFn}
        const failures = [];

        // 场景 1：小红书发现页首条笔记带作者链接与 .user-name「他人作者」（无本人登录信息）-> 必须返回空串
        delete window.__INITIAL_STATE__;
        history.replaceState(null, "", "/explore");
        document.body.innerHTML = \`
          <div class="feeds-page">
            <section class="note-item">
              <a class="author link-wrapper" href="/user/profile/other_uid_001">
                <span class="user-name">他人作者</span>
              </a>
            </section>
          </div>
        \`;
        const xhsLeak = extractAccountNicknameInDom("xiaohongshu", "");
        if (xhsLeak !== "") failures.push("xhs leaked feed author: " + xhsLeak);

        // 场景 2：小红书进入他人主页 /user/profile/other_uid_001，但左侧栏「我」指向 self_uid_999 -> 严禁读取他人主页名字
        history.replaceState(null, "", "/user/profile/other_uid_001");
        document.body.innerHTML = \`
          <div class="side-bar"><div class="user"><a href="/user/profile/self_uid_999">我</a></div></div>
          <div class="user-info"><div class="user-name">他人主页昵称</div></div>
        \`;
        const xhsOtherProf = extractAccountNicknameInDom("xiaohongshu", "self_uid_999");
        if (xhsOtherProf !== "") failures.push("xhs leaked other profile: " + xhsOtherProf);

        // 场景 3：小红书进入本人主页 /user/profile/self_uid_999 且匹配本人 uid -> 正确提取本人昵称
        history.replaceState(null, "", "/user/profile/self_uid_999");
        document.body.innerHTML = \`
          <div class="side-bar"><div class="user"><a href="/user/profile/self_uid_999">我</a></div></div>
          <div class="user-info"><div class="user-name">黄白本人小号</div></div>
        \`;
        const xhsSelfProf = extractAccountNicknameInDom("xiaohongshu", "self_uid_999");
        if (xhsSelfProf !== "黄白本人小号") failures.push("xhs self profile failed: " + xhsSelfProf);

        // 场景 4：Instagram 帖子流中 @other 头像出现在本人 nav 导航之前 -> 必须忽略 @other，仅返回本人 @my_real_ig
        history.replaceState(null, "", "/");
        document.body.innerHTML = \`
          <main>
            <article>
              <header><a href="/other/"><img alt="other的头像"/></a></header>
            </article>
          </main>
          <nav>
            <a href="/explore/">探索</a>
            <a href="/my_real_ig/"><img alt="my_real_ig的头像"/><span>个人主页</span></a>
          </nav>
        \`;
        const igNick = extractAccountNicknameInDom("instagram", "");
        if (igNick !== "@my_real_ig") failures.push("ig expected @my_real_ig but got: " + igNick);

        // 场景 5：Instagram 未渲染本人导航，仅有帖子 @other 头像 -> 必须返回空串
        document.body.innerHTML = \`
          <main><article><a href="/other/"><img alt="other's profile picture"/></a></article></main>
          <nav><a href="/explore/">Explore</a></nav>
        \`;
        const igNoSelf = extractAccountNicknameInDom("instagram", "");
        if (igNoSelf !== "") failures.push("ig leaked feed avatar when nav absent: " + igNoSelf);

        return JSON.stringify({ failures });
      `
      await writeFile(scriptFile, checkScript, 'utf8')
      try {
        const { stdout } = await runExec(runner, [domUrl, scriptFile, '1280', '800'])
        const parsed = JSON.parse(stdout.trim())
        assert.deepEqual(parsed.failures, [])
      } finally {
        domPageServer.closeAllConnections?.()
        await new Promise(r => domPageServer.close(r))
      }
    } finally {
      await rm(webkitDir, { recursive: true, force: true }).catch(() => {})
    }
  }
})

test('P1-5: 监控版本与配置版本独立时，旧监控快照晚到绝不回退刚保存的新抓取配置', async () => {
  const olderCfg = { revision: 2, enabled: true, runTime: '09:00' }
  const newerCfg = { revision: 3, enabled: false, runTime: '11:30' }
  assert.deepEqual(mergeMonotonicWeeklyConfig(newerCfg, olderCfg), newerCfg)
  assert.deepEqual(mergeMonotonicWeeklyConfig(olderCfg, newerCfg), newerCfg)

  // 验证 page-data store 级别：即便 opsMonitor.revision 更高但携带的 config.revision 较旧，也保留较新的 config
  const store = createPageStore()
  store('opsMonitor').write({ revision: 10, config: newerCfg, runs: [] })
  store('topics').write({ revision: 4, items: [], weeklyHotConfig: newerCfg })

  const origFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(
    JSON.stringify({
      revision: 11,
      config: olderCfg,
      runs: [],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
  try {
    await preparePage(store, 'opsMonitor')
  } finally {
    globalThis.fetch = origFetch
  }
  assert.equal(store('opsMonitor').read().revision, 11)
  assert.equal(store('opsMonitor').read().config.revision, 3)
  assert.equal(store('opsMonitor').read().config.enabled, false)
  assert.equal(store('topics').read().weeklyHotConfig.enabled, false)
})

test('P1-6 & P2-2: 模拟火山云 TOS 对象存储备份统计与桶校准、未知/未备份区分，以及 review-raw/review-smooth 与备份分类汇总', async () => {
  // P2-2: 分别插入 1 MiB review-raw 与 1 MiB review-smooth -> reviewBytes 应精确等于 2 MiB
  const MiB = 1024 * 1024
  dbMod.upsertMediaObject({
    objectKey: 'review-videos/st-r2/v1-raw.mp4',
    category: 'review-raw',
    sizeBytes: MiB,
    status: 'active',
  }, dataDir)
  dbMod.upsertMediaObject({
    objectKey: 'review-videos/st-r2/v1-smooth.mp4',
    category: 'review-smooth',
    sizeBytes: MiB,
    status: 'active',
  }, dataDir)
  opsMod.invalidateOpsInfraCache()

  const localMon = await opsMod.readOpsMonitor()
  assert.equal(localMon.storageStatus.reviewBytes, 2 * MiB)
  assert.equal(localMon.storageStatus.mediaTotalBytes, 2 * MiB)

  // P1-6: 启动本地模拟火山云 TOS S3 服务（支持 PUT / DELETE / GET list-type=2）
  const tosObjects = new Map()
  let failTosList = false
  const mockTosServer = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const parts = u.pathname.replace(/^\/+/, '').split('/')
    const bucket = parts[0]
    const objKey = decodeURIComponent(parts.slice(1).join('/'))
    if (bucket !== 'vf-mock-bucket') {
      res.writeHead(404).end()
      return
    }
    if (req.method === 'PUT' && objKey) {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const buf = Buffer.concat(chunks)
      tosObjects.set(objKey, { size: buf.length, lastModified: new Date().toISOString() })
      res.writeHead(200, { ETag: '"mock-etag"' }).end()
      return
    }
    if (req.method === 'DELETE' && objKey) {
      tosObjects.delete(objKey)
      res.writeHead(204).end()
      return
    }
    if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
      if (failTosList) {
        res.writeHead(503).end('Service Unavailable')
        return
      }
      const prefix = u.searchParams.get('prefix') || ''
      const matched = [...tosObjects.entries()].filter(([k]) => k.startsWith(prefix)).sort((a, b) => a[0].localeCompare(b[0]))
      const contentsXml = matched.map(([k, meta]) =>
        `<Contents><Key>${k}</Key><Size>${meta.size}</Size><LastModified>${meta.lastModified}</LastModified></Contents>`
      ).join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contentsXml}</ListBucketResult>`)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(r => mockTosServer.listen(0, '127.0.0.1', r))
  const tosOrigin = `http://127.0.0.1:${mockTosServer.address().port}`

  const adminSign = await httpJson('/api/workbench', {
    method: 'POST',
    body: { action: 'account.signIn', input: { email: 'admin@vf-round2.test', password: 'admin-pass-2026' } },
  })

  try {
    // 先清理此前本地测试写入的 db-backup 记录，验证启用 TOS 时：桶不可达 -> unknown，桶校准为空 -> none，备份后 -> backed_up_today
    const existingBackups = dbMod.listMediaObjects({ category: 'db-backup', status: 'active', customDir: dataDir })
    if (existingBackups.length) {
      dbMod.removeMediaObjects(existingBackups.map(r => r.object_key), { hardDelete: true, customDir: dataDir })
    }
    opsMod.invalidateOpsInfraCache()

    process.env.VOLC_TOS_BUCKET = 'vf-mock-bucket'
    process.env.VOLC_TOS_ACCESS_KEY_ID = 'mock-ak'
    process.env.VOLC_TOS_SECRET_ACCESS_KEY = 'mock-sk'
    process.env.VOLC_TOS_PUBLIC_ENDPOINT = tosOrigin
    process.env.VOLC_TOS_INTERNAL_ENDPOINT = tosOrigin
    process.env.VOLC_TOS_FORCE_PATH_STYLE = '1'

    // 1) 桶列举失败且本地索引无快照 -> backupState='unknown', backedUpToday=null
    failTosList = true
    await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    opsMod.invalidateOpsInfraCache()
    let cloudMon = await opsMod.readOpsMonitor()
    assert.equal(cloudMon.storageStatus.tosEnabled, true)
    assert.equal(cloudMon.storageStatus.backupState, 'unknown')
    assert.equal(cloudMon.storageStatus.backedUpToday, null)

    // 2) 桶恢复可达但尚无备份对象 -> 校准后 backupState='none', backedUpToday=false, backupCount=0
    failTosList = false
    await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    opsMod.invalidateOpsInfraCache()
    cloudMon = await opsMod.readOpsMonitor()
    assert.equal(cloudMon.storageStatus.backupState, 'none')
    assert.equal(cloudMon.storageStatus.backedUpToday, false)
    assert.equal(cloudMon.storageStatus.backupCount, 0)

    // 3) 手动执行云端数据库备份 -> 对象写入 TOS 桶，且立刻返回 backupCount=1, backedUpToday=true, latestBackupAt!=null
    const bRes = await httpJson('/api/workbench', {
      method: 'POST',
      cookie: adminSign.cookie,
      body: { action: 'ops.backupDatabase', input: {} },
    })
    assert.equal(bRes.status, 200)
    assert.ok([...tosObjects.keys()].some(k => /^backups\/db\/workbench-\d{4}-\d{2}-\d{2}\.sqlite\.gz$/.test(k)))
    const st = bRes.json.monitor.storageStatus
    assert.equal(st.tosEnabled, true)
    assert.equal(st.backupCount, 1)
    assert.equal(st.backedUpToday, true)
    assert.ok(st.latestBackupAt)
    assert.ok(st.backupBytes > 0)
    // 备份大小单独计入 backupBytes，不污染 active mediaTotalBytes（仍为 2 MiB 审片媒体）
    assert.equal(st.reviewBytes, 2 * MiB)
    assert.equal(st.mediaTotalBytes, 2 * MiB)

    // 4) 模拟桶中另有历史快照（本地未索引）-> 定期校准自动补入索引
    tosObjects.set('backups/db/workbench-2026-01-01.sqlite.gz', { size: 4096, lastModified: '2026-01-01T01:00:00.000Z' })
    await opsMod.calibrateTosDatabaseBackups(dataDir, { force: true })
    opsMod.invalidateOpsInfraCache()
    cloudMon = await opsMod.readOpsMonitor()
    assert.equal(cloudMon.storageStatus.backupCount, 2)
  } finally {
    delete process.env.VOLC_TOS_BUCKET
    delete process.env.VOLC_TOS_ACCESS_KEY_ID
    delete process.env.VOLC_TOS_SECRET_ACCESS_KEY
    delete process.env.VOLC_TOS_PUBLIC_ENDPOINT
    delete process.env.VOLC_TOS_INTERNAL_ENDPOINT
    delete process.env.VOLC_TOS_FORCE_PATH_STYLE
    opsMod.invalidateOpsInfraCache()
    mockTosServer.closeAllConnections?.()
    await new Promise(r => mockTosServer.close(r))
  }
})

test('P2-5: 到期媒体清理子项异常不静默吞为 0，逐项返回失败原因与剩余待清理到期文件数', async () => {
  const pastIso = new Date(Date.now() - 3600_000).toISOString()
  dbMod.upsertMediaObject({
    objectKey: 'studio-temp/expired-still-remaining-01',
    category: 'studio-temp',
    sizeBytes: 65536,
    status: 'active',
    expireAfterAt: pastIso,
  }, dataDir)

  const partialRes = await runMediaCleanup(Date.now(), {
    overrides: {
      review: async () => ({ cleanedCount: 0, failedCount: 0 }),
      cover: async () => { throw new Error('模拟云存储删除超时') },
      topicMedia: async () => 0,
      studio: async () => ({ cleanedCount: 0, failedCount: 1 }),
    },
  })
  assert.equal(partialRes.partialFailure, true)
  assert.equal(partialRes.totalCleaned, 0)
  assert.ok(partialRes.failedItemsCount >= 2)
  assert.equal(partialRes.errors.length, 1)
  assert.equal(partialRes.errors[0].scope, 'cover')
  assert.ok(partialRes.remainingExpiredFiles >= 1)

  dbMod.removeMediaObjects(['studio-temp/expired-still-remaining-01'], { hardDelete: true, customDir: dataDir })
  const cleanRes = await runMediaCleanup(Date.now(), {
    overrides: {
      review: async () => ({ cleanedCount: 0, failedCount: 0 }),
      cover: async () => ({ cleanedCount: 0, failedCount: 0 }),
      topicMedia: async () => 0,
      studio: async () => ({ cleanedCount: 0, failedCount: 0 }),
    },
  })
  assert.equal(cleanRes.partialFailure, false)
  assert.equal(cleanRes.errors.length, 0)
  assert.equal(cleanRes.remainingExpiredFiles, 0)
})

test('P1-7: 10 万条媒体记录（~20MB 库）冷读低延迟、后台线程流式压缩不阻塞事件循环且并发备份自动合并', async () => {
  const perfDir = await mkdtemp(join(tmpdir(), 'vf-perf-100k-'))
  try {
    const db = dbMod.getDb(perfDir)
    const nowIso = new Date().toISOString()
    db.prepare(`
      INSERT INTO kv_documents (key, payload, revision, etag, updated_at)
      VALUES ('seed.json', '{"hello":"world"}', 1, 'e1', ?)
    `).run(nowIso)

    const ins = db.prepare(`
      INSERT INTO media_objects (object_key, category, owner_id, size_bytes, status, expire_after_at, created_at, updated_at)
      VALUES (?, ?, 'u1', 4096, 'active', '', ?, ?)
    `)
    const cats = ['topic-thumb', 'topic-video', 'review-raw', 'cover-final']
    db.exec('BEGIN IMMEDIATE')
    for (let i = 0; i < 100_000; i++) {
      ins.run(`media/perf-bulk-${i}-${'x'.repeat(64)}.jpg`, cats[i & 3], nowIso, nowIso)
    }
    db.exec('COMMIT')
    dbMod.invalidateStorageSummaryCache(perfDir)

    // 1) 冷读聚合（首次未命中内存缓存，走覆盖索引 + expire_after_at > '' 范围索引）与热读耗时
    const tCold0 = performance.now()
    const coldLedger = dbMod.getFastOpsStorageLedger(nowIso, perfDir)
    const coldMs = performance.now() - tCold0
    assert.equal(coldLedger.mediaUsage.totalFiles, 100_000)

    const tWarm0 = performance.now()
    const warmLedger = dbMod.getFastOpsStorageLedger(nowIso, perfDir)
    const warmMs = performance.now() - tWarm0
    assert.equal(warmLedger.mediaUsage.totalFiles, 100_000)
    assert.ok(warmMs < 5, `expected warm ledger < 5ms, got ${warmMs.toFixed(2)}ms`)
    assert.ok(coldMs < 120, `expected indexed cold ledger < 120ms, got ${coldMs.toFixed(2)}ms`)

    // 2) 并发发起 3 个数据库快照备份：必须合并为同一单飞任务，且主事件循环最大停顿 < 80ms（原同步全库复制压缩停顿 534ms）
    let maxLoopLagMs = 0
    let lastTick = performance.now()
    const lagTimer = setInterval(() => {
      const now = performance.now()
      const lag = now - lastTick - 5
      if (lag > maxLoopLagMs) maxLoopLagMs = lag
      lastTick = now
    }, 5)

    let b1, b2, b3
    try {
      ;[b1, b2, b3] = await Promise.all([
        dbMod.createDatabaseBackupSnapshot({ date: '2026-12-27', customDir: perfDir }),
        dbMod.createDatabaseBackupSnapshot({ date: '2026-12-27', customDir: perfDir }),
        dbMod.createDatabaseBackupSnapshot({ date: '2026-12-27', customDir: perfDir }),
      ])
    } finally {
      clearInterval(lagTimer)
    }
    assert.equal(b1.objectKey, 'backups/db/workbench-2026-12-27.sqlite.gz')
    assert.equal(b1.sizeBytes, b2.sizeBytes)
    assert.equal(b2.sizeBytes, b3.sizeBytes)
    assert.ok(b1.rawBytes > 10 * 1024 * 1024, `expected >10MB raw sqlite, got ${b1.rawBytes}`)
    assert.ok(maxLoopLagMs < 80, `expected non-blocking main event loop (<80ms lag), got ${maxLoopLagMs.toFixed(1)}ms`)
  } finally {
    dbMod.closeDatabase(perfDir)
    await rm(perfDir, { recursive: true, force: true }).catch(() => {})
  }
})

test('P1-1, P1-2, P1-5 & P2-3 WebKit 真机 UI 回归：二维码到期主动销毁与关远端页、小红书槽位归属与歧义双按钮、7+ 远控与队列不截断按序排列', { skip: process.platform !== 'darwin' }, async t => {
  const uiDir = await mkdtemp(join(tmpdir(), 'vf-round2-webkit-'))
  const uiDataDir = join(uiDir, 'ui-data')
  const prevWbData = process.env.WORKBENCH_DATA
  process.env.WORKBENCH_DATA = uiDataDir

  let uiServer = null
  t.after(async () => {
    process.env.WORKBENCH_DATA = prevWbData
    if (uiServer) {
      uiServer.closeAllConnections?.()
      await new Promise(r => uiServer.close(r))
    }
    dbMod.closeDatabase(uiDataDir)
    await rm(uiDir, { recursive: true, force: true }).catch(() => {})
  })

  const runner = join(uiDir, 'runner')
  const runnerSrc = join(uiDir, 'WebKitRunner.m')
  const scriptFile = join(uiDir, 'verify-round2-ui.js')
  const webkitSrc = (await readFile('tests/browser/WebKit.m', 'utf8')).replace(
    '[window orderBack:nil];',
    'window.alphaValue = 0.01; window.ignoresMouseEvents = YES; [window orderFront:nil];'
  )
  await writeFile(runnerSrc, webkitSrc, 'utf8')
  const toolsSDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk'
  const sdk = process.env.SDKROOT || (existsSync(toolsSDK) ? toolsSDK : (await runExec('xcrun', ['--show-sdk-path'])).stdout.trim())
  await runExec('clang', ['-isysroot', sdk, '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit', runnerSrc, '-o', runner])

  const { output } = await build({ logLevel: 'error', publicDir: false, build: { write: false } })
  const files = new Map(output.map(file => [file.fileName, file]))

  const clearQrRequests = []
  const sentWorkerCommands = []
  let uiSessionCookie = ''

  uiServer = createServer(async (req, res) => {
    if (uiSessionCookie && !req.headers.cookie) {
      req.headers.cookie = uiSessionCookie
    }
    if (req.url?.startsWith('/api/')) {
      if (req.method === 'POST') {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const rawStr = Buffer.concat(chunks).toString('utf8')
        try {
          const parsed = JSON.parse(rawStr)
          if (parsed?.action === 'ops.clearQrSnapshot') {
            clearQrRequests.push(parsed.input)
          } else if (parsed?.action === 'ops.sendWorkerCommand') {
            sentWorkerCommands.push(parsed.input)
          }
        } catch {}
        // 重建可读请求流交给 api
        const { Readable } = await import('node:stream')
        const replay = Object.assign(Readable.from([Buffer.from(rawStr, 'utf8')]), {
          method: req.method,
          url: req.url,
          headers: req.headers,
          socket: req.socket,
        })
        return api(replay, res)
      }
      return api(req, res)
    }
    const { pathname } = new URL(req.url, 'http://localhost')
    const key = pathname === '/' ? 'index.html' : pathname.slice(1)
    const file = files.get(key) || (!pathname.includes('.') ? files.get('index.html') : null)
    if (!file) { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', pathname.endsWith('.js') ? 'application/javascript' :
      pathname.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8')
    res.end(file.code ?? file.source)
  })
  await new Promise(r => uiServer.listen(0, '127.0.0.1', r))
  const uiBase = `http://127.0.0.1:${uiServer.address().port}`

  const signRes = await fetch(uiBase + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'account.signIn',
      input: { email: 'admin@vf-round2.test', password: 'admin-pass-2026' },
    }),
  })
  uiSessionCookie = (signRes.headers.get('set-cookie') || '').split(';')[0]

  // 预置数据：
  // 1) 小红书 1号当前绿灯（昵称「一号主理人」），小红书 2号当前红灯（昵称「二号备用君」）
  const nowMs = Date.now()
  const isoNow = new Date(nowMs).toISOString()
  await fetch(uiBase + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-round2-auto-secret-key' },
    body: JSON.stringify({
      action: 'ops.workerHeartbeat',
      input: {
        workerId: 'macmini',
        state: 'idle',
        claimNext: false,
        xhsAccounts: {
          default: { status: 'ok', slot: 'default', accountName: '一号主理人', lastSuccessAt: isoNow, verifiedAt: isoNow },
          'xhs-backup': { status: 'blocked', slot: 'xhs-backup', accountName: '二号备用君', blockedAt: isoNow, keyword: 'AI设计' },
        },
      },
    }),
  })

  // 2) P1-2: 写入三条运行记录：
  // - run-legacy-slot1: 旧数据无 row.slot，报错「小号1 登录过期」（此时 2号红灯，必须仍精确识别为 1号，严禁显示二号备用君或发往 xhs-backup！）
  // - run-slotted-normal: 带 slot='default' 的正常记录（只出现在 1号历史，不在 2号重复）
  // - run-legacy-ambig: 旧数据无 row.slot 且报错「小红书触发验证码」无槽位线索 -> 展开必须同时提供「扫码 1号」与「扫码 2号」由操作者选择
  for (const runPayload of [
    {
      runId: 'run-legacy-slot1',
      triggerSource: 'manual',
      platforms: ['xiaohongshu'],
      status: 'blocked',
      platformResults: [{ platform: 'xiaohongshu', keyword: 'AI短片', status: 'blocked', error: '小号1 登录过期' }],
    },
    {
      runId: 'run-slotted-normal',
      triggerSource: 'schedule',
      platforms: ['xiaohongshu'],
      status: 'ok',
      platformResults: [{ platform: 'xiaohongshu', slot: 'default', keyword: 'ComfyUI', status: 'ok', found: 12, aboveThreshold: 4 }],
    },
    {
      runId: 'run-legacy-ambig',
      triggerSource: 'manual',
      platforms: ['xiaohongshu'],
      status: 'blocked',
      platformResults: [{ platform: 'xiaohongshu', keyword: 'VibeCoding', status: 'blocked', error: '小红书触发滑块或扫码验证' }],
    },
  ]) {
    await fetch(uiBase + '/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VF-Automation-Key': 'vf-round2-auto-secret-key' },
      body: JSON.stringify({ action: 'ops.reportJobRun', input: runPayload }),
    })
  }

  // 3) P2-3: 暂停队列后压入 9 个抓取任务（排第 1~9 位）+ 7 条远控指令（共 16 条在途项，远超旧版 6/14 截断上限）
  await fetch(uiBase + '/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: uiSessionCookie },
    body: JSON.stringify({ action: 'ops.manageQueue', input: { operation: 'pause' } }),
  })
  for (let i = 1; i <= 9; i++) {
    await fetch(uiBase + '/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: uiSessionCookie },
      body: JSON.stringify({
        action: 'ops.enqueueTask',
        input: { kind: 'weekly_hot', platforms: ['bilibili'], keywords: [`顺序词${i}`], title: `排队任务-${i}` },
      }),
    })
  }
  const sevenPlats = [
    ['xiaohongshu', 'default'],
    ['xiaohongshu', 'xhs-backup'],
    ['douyin', 'default'],
    ['bilibili', 'default'],
    ['x', 'default'],
    ['tiktok', 'default'],
    ['instagram', 'default'],
  ]
  for (const [p, sl] of sevenPlats) {
    const r = await fetch(uiBase + '/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: uiSessionCookie },
      body: JSON.stringify({ action: 'ops.sendWorkerCommand', input: { command: 'open_platform', platform: p, slot: sl } }),
    })
    assert.equal(r.status, 200)
  }

  const TinyPngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

  const uiVerifyScript = `
    const issues = [];
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    async function until(fn, label, timeout = 7000) {
      const deadline = performance.now() + timeout;
      while (!fn()) {
        if (performance.now() > deadline) throw new Error("Timeout: " + label);
        await sleep(30);
      }
    }

    location.hash = "#monitor";
    await until(() => document.querySelector(".ops-monitor-workspace") && document.querySelectorAll(".ops-clean-acc-tile").length === 7, "ops monitor mounted");

    // A) 验证 P2-3：7 条在途远控 + 9 条排队任务全部显示（共 16 行，0 截断），且排队任务严格按排第 1..9 位升序排列
    const queueRows = [...document.querySelectorAll(".ops-clean-lines .ops-line-summary")];
    if (queueRows.length < 16) {
      issues.push("P2-3 expected >=16 in-flight rows, got " + queueRows.length);
    }
    const taskTitlesInOrder = queueRows
      .map(el => el.innerText.replace(/\\s+/g, " ").trim())
      .filter(t => t.includes("排队任务-"));
    const expectedOrder = Array.from({ length: 9 }, (_, i) => "排队任务-" + (i + 1));
    if (taskTitlesInOrder.length !== 9 || !expectedOrder.every((prefix, idx) => taskTitlesInOrder[idx].includes(prefix))) {
      issues.push("P2-3 queue order mismatch: " + JSON.stringify(taskTitlesInOrder));
    }

    // B) 验证 P1-2：
    // 1) 点开「小红书 2号」历史弹窗：不应包含带 slot=default 的正常记录，也不应包含「小号1 登录过期」
    const tiles = [...document.querySelectorAll(".ops-clean-acc-tile")];
    const tile2 = tiles.find(el => el.innerText.includes("小红书 2号"));
    tile2.click();
    await until(() => document.querySelector(".ops-acc-detail-dialog"), "slot2 dialog open");
    const slot2HistoryTxt = document.querySelector(".ops-acc-detail-dialog").innerText;
    if (slot2HistoryTxt.includes("小号1 登录过期")) {
      issues.push("P1-2 slot2 history wrongly showed slot1 legacy error");
    }
    if (slot2HistoryTxt.includes("抓取 12 条")) {
      issues.push("P1-2 slot2 history duplicated slot1 normal run");
    }
    document.querySelector(".ops-acc-detail-dialog .ops-dialog-close").click();
    await until(() => !document.querySelector(".ops-acc-detail-dialog"), "slot2 dialog closed");

    // 2) 切换到「运行记录」展开旧报错「小号1 登录过期」（此时 2号红灯）：必须显示「小红书 1号（一号主理人）」，点击扫码恢复必须发往 slot='default'！
    const runsTab = [...document.querySelectorAll(".ops-clean-subtab")].find(b => b.innerText.includes("运行记录"));
    runsTab.click();
    await until(() => document.querySelectorAll(".ops-clean-lines .ops-line-summary").length >= 3, "runs rendered");
    for (const btn of document.querySelectorAll(".ops-clean-lines .ops-line-summary")) {
      btn.click();
    }
    await sleep(80);
    const breakdownRows = [...document.querySelectorAll(".ops-plat-breakdown-row")];
    const legacySlot1Row = breakdownRows.find(el => el.innerText.includes("小号1 登录过期"));
    if (!legacySlot1Row) {
      issues.push("P1-2 missing legacySlot1Row");
    } else {
      if (!legacySlot1Row.innerText.includes("小红书 1号（一号主理人）") || legacySlot1Row.innerText.includes("二号备用君")) {
        issues.push("P1-2 legacy slot1 row bound wrong nickname: " + legacySlot1Row.innerText);
      }
    }
    const ambigRow = breakdownRows.find(el => el.innerText.includes("小红书触发滑块或扫码验证"));
    if (!ambigRow) {
      issues.push("P1-2 missing ambigRow");
    } else {
      const btnTexts = [...ambigRow.querySelectorAll("button")].map(b => b.innerText.trim());
      if (!btnTexts.includes("扫码 1号") || !btnTexts.includes("扫码 2号")) {
        issues.push("P1-2 ambiguous legacy row missing dual slot choice buttons: " + JSON.stringify(btnTexts));
      }
    }

    // C) 验证 P1-1：在 legacySlot1Row 点击「扫码恢复」-> 确认发往 xiaohongshu:default；
    // 拦截 opsQrSnapshot 返回 350ms 后到期的二维码图片，不按 Escape，等待自然到期：
    // 必须自动消失图片、展示到期提示、保留「刷新二维码」可点，且立即向服务端发出 clearQrSnapshot(burnOwnedSlot=true, closeRemoteTab=true)！
    const origFetch = window.fetch.bind(window);
    let injectedShortExpiry = false;
    window.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : (input?.url || "");
      if (!injectedShortExpiry && urlStr.includes("opsQrSnapshot=1") && !urlStr.includes("checkOnly=1")) {
        const u = new URL(urlStr, location.origin);
        const cid = u.searchParams.get("commandId") || "";
        const qsid = u.searchParams.get("qrSessionId") || "";
        if (cid) {
          injectedShortExpiry = true;
          return new Response(JSON.stringify({
            ok: true,
            available: true,
            platform: "xiaohongshu",
            slot: "default",
            commandId: cid,
            qrSessionId: qsid,
            imageDataUrl: ${JSON.stringify(TinyPngDataUrl)},
            capturedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 350).toISOString(),
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
      }
      return origFetch(input, init);
    };

    const qrBtnOnSlot1Row = [...legacySlot1Row.querySelectorAll("button")].find(b => b.innerText.includes("扫码恢复"));
    qrBtnOnSlot1Row.click();
    await until(() => document.querySelector(".ops-qr-dialog img.ops-qr-image"), "qr image rendered");
    // 等待 350ms 到期触发（不按 Escape、不关弹窗）
    await until(() => !document.querySelector(".ops-qr-dialog img.ops-qr-image") && document.querySelector(".ops-qr-waiting.is-error"), "qr expired automatically");
    const refreshQrBtn = [...document.querySelectorAll(".ops-qr-foot button")].find(b => b.innerText.includes("刷新二维码"));
    if (!refreshQrBtn || refreshQrBtn.disabled) {
      issues.push("P1-1 refresh button missing or disabled after expiry");
    }
    await sleep(150);
    // 关闭弹窗
    document.querySelector(".ops-qr-close-btn").click();
    await until(() => !document.querySelector(".ops-qr-dialog"), "qr modal closed");

    // D) 验证 P1-5：延迟一条在途 opsMonitor=1 刷新请求（携带旧 config enabled=true），期间保存暂停自动抓取（enabled=false），随后放回旧响应 -> UI 仍保持「已暂停」不被旧响应覆盖
    let releaseDelayedMonitor = null;
    let trappedOnce = false;
    window.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : (input?.url || "");
      if (!trappedOnce && urlStr.includes("opsMonitor=1")) {
        trappedOnce = true;
        const staleResp = await origFetch(input, init);
        const staleBody = await staleResp.text();
        await new Promise(r => { releaseDelayedMonitor = r; });
        return new Response(staleBody, { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return origFetch(input, init);
    };

    // 触发一次顶部刷新（被拦截挂起）
    document.querySelector(".ops-monitor-refresh-btn").click();
    await until(() => typeof releaseDelayedMonitor === "function", "monitor refresh trapped");

    // 打开自动抓取「配置」弹窗，取消勾选「自动抓取已开启」并保存
    const openCfgBtn = [...document.querySelectorAll(".ops-clean-rule-card button")].find(b => b.innerText.includes("配置"));
    openCfgBtn.click();
    await until(() => document.querySelector(".weekly-hot-dialog"), "rule config dialog open");
    const enableCheckbox = document.querySelector(".weekly-hot-dialog .weekly-hot-switch input[type='checkbox']");
    if (enableCheckbox && enableCheckbox.checked) {
      enableCheckbox.click();
    }
    await sleep(40);
    const saveCfgBtn = [...document.querySelectorAll(".weekly-hot-dialog button")].find(b => b.innerText.includes("保存抓取规则"));
    saveCfgBtn.click();
    await until(() => document.querySelector(".ops-clean-rule-card").innerText.includes("已暂停"), "rule paused saved");
    document.querySelector(".weekly-hot-dialog [aria-label='关闭抓取规则弹窗']")?.click();
    await until(() => !document.querySelector(".weekly-hot-dialog"), "rule dialog closed");

    // 放回此前挂起的旧 opsMonitor=1 响应 -> 必须不得把「已暂停」翻回启用状态！
    releaseDelayedMonitor();
    await sleep(180);
    if (!document.querySelector(".ops-clean-rule-card").innerText.includes("已暂停")) {
      issues.push("P1-5 stale monitor poll overwrote newly paused config!");
    }

    // 切到选题中台再切回运维监控，两边均保持暂停一致
    const topicsNav = document.querySelector("a.navitem[href^='#topics']");
    if (topicsNav) {
      topicsNav.click();
      await sleep(120);
      document.querySelector("a.navitem[href='#monitor']")?.click();
      await until(() => document.querySelector(".ops-clean-rule-card"), "returned to monitor");
      if (!document.querySelector(".ops-clean-rule-card").innerText.includes("已暂停")) {
        issues.push("P1-5 config reverted after tab switch!");
      }
    }

    window.navigationIssues = issues;
  `

  await writeFile(scriptFile, uiVerifyScript, 'utf8')
  sentWorkerCommands.length = 0
  clearQrRequests.length = 0

  const { stdout } = await runExec(runner, [uiBase + '/#monitor', scriptFile, '1360', '900'])
  const uiIssues = JSON.parse(stdout.trim())
  assert.deepEqual(uiIssues, [])

  // 核验 P1-2 服务端收到的扫码指令确实发往 xiaohongshu + default（而非红灯中的 xhs-backup）
  const qrCaptureCmd = sentWorkerCommands.find(c => c.command === 'capture_login_qr')
  assert.ok(qrCaptureCmd, 'expected capture_login_qr command')
  assert.equal(qrCaptureCmd.platform, 'xiaohongshu')
  assert.equal(qrCaptureCmd.slot, 'default')

  // 核验 P1-1 二维码自然到期（未按 Escape 前）就已主动发出 clearQrSnapshot(burnOwnedSlot=true, closeRemoteTab=true)
  assert.ok(clearQrRequests.length >= 1, 'expected clearQrSnapshot sent on expiry')
  assert.equal(clearQrRequests[0].platform, 'xiaohongshu')
  assert.equal(clearQrRequests[0].slot, 'default')
  assert.equal(clearQrRequests[0].burnOwnedSlot, true)
  assert.equal(clearQrRequests[0].closeRemoteTab, true)
})
