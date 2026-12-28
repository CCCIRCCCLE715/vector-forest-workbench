import test from 'node:test'
import assert from 'node:assert/strict'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const resolveOptionalDesktopFile = rel => {
  const candidates = [
    path.resolve(REPO_ROOT, '../orca-custom', rel),
    path.resolve(REPO_ROOT, '../向量森林中台开发/orca-custom', rel),
    path.resolve('/Users/a1/Documents/ChatGPT/向量森林中台开发/orca-custom', rel),
  ]
  return candidates.find(p => fsSync.existsSync(p)) || candidates[0]
}
const ORCA_CUSTOM_MAIN = resolveOptionalDesktopFile('main.cjs')
const ORCA_CUSTOM_PRELOAD = resolveOptionalDesktopFile('preload.cjs')

test('team client devices, configurable switches, single-primary scraper mutex & agent dispatch security', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vf-device-nodes-test-'))
  const prevDataEnv = process.env.WORKBENCH_DATA
  const prevAdminEnv = process.env.VF_OPS_ADMIN_EMAILS
  process.env.WORKBENCH_DATA = tmpDir
  process.env.VF_OPS_ADMIN_EMAILS = 'admin@huangbai.top'

  const tag = Date.now()
  const {
    clientDeviceHeartbeat,
    updateDeviceConfig,
    createAgentDispatch,
    claimAgentDispatch,
    cancelOrRejectAgentDispatch,
    reportAgentDispatchResult,
  } = await import(`../device-nodes.mjs?t=${tag}`)
  const {
    readOpsMonitor,
    readOpsAlertSummary,
    workerHeartbeat,
    standbyWorkerHeartbeat,
    enqueueWorkerTask,
    sendWorkerCommand,
    pollWorkerCommands,
    reportWorkerCommand,
    notifyWorkerTogglesUpdated,
  } = await import(`../ops-monitor.mjs?t=${tag}`)

  const adminActor = { id: 'u-admin', name: '黄白', username: 'admin@huangbai.top', role: 'admin', isSuperAdmin: true }
  const superAdminNotInEnv = { id: 'u-super2', name: '超管二号', username: 'boss2@huangbai.top', role: 'admin', isSuperAdmin: true }
  const aliceActor = { id: 'u-alice', name: '小王', username: 'alice@huangbai.top', role: 'member', isSuperAdmin: false }
  const bobActor = { id: 'u-bob', name: '小李', username: 'bob@huangbai.top', role: 'member', isSuperAdmin: false }

  try {
    const t0 = Date.parse('2026-12-28T03:00:00.000Z')

    // 1. 权限标识 canControlOps 精确反映 VF_OPS_ADMIN_EMAILS 配置
    const monForAdmin = await readOpsMonitor({ nowMs: t0, actor: adminActor, actorId: adminActor.id })
    const monForAlice = await readOpsMonitor({ nowMs: t0, actor: aliceActor, actorId: aliceActor.id })
    assert.equal(monForAdmin.canControlOps, true)
    assert.equal(monForAlice.canControlOps, false)
    assert.equal(monForAdmin.deviceConfigs.macmini.toggles.scraperWorker, true)
    assert.equal(monForAdmin.deviceConfigs.huangremote.toggles.scraperWorker, false)

    // 2. 团队笔记本注册、deviceSecret 防劫持、非管理员防伪造值班机与 120s 离线零红点告警
    const aliceHb = await clientDeviceHeartbeat({
      deviceId: 'dev-alice-mba',
      deviceSecret: 'vfs_alice_secret_token_1234567890',
      name: '小王的 MacBook Air',
      host: 'huangbaideMac-mini.local', // 非管理员即使机器名碰撞也不得误绑定为值班机
      model: 'Apple M3 · 16GB',
      platform: 'darwin',
      installedAgents: ['codex', 'antigravity'],
      syncedSkillsCount: 18,
      systemMetrics: { cpuPercent: 14.2, memUsedGb: 7.5, memTotalGb: 16, diskFreeGb: 180, diskTotalGb: 512, batteryPercent: 86, batteryCharging: false },
    }, aliceActor, t0)
    assert.equal(aliceHb.ok, true)
    assert.equal(aliceHb.linkedDutyWorkerId, '', 'non-admin must never bind linkedDutyWorkerId')
    assert.equal(aliceHb.device.online, true)
    assert.equal(aliceHb.device.lamp, 'green')
    assert.equal(aliceHb.desiredToggles.taskReceiver, true)
    assert.equal(aliceHb.desiredToggles.keepawake, false)

    // Bob 试图不带 secret 或带错 secret 劫持 Alice 的 deviceId -> 403
    await assert.rejects(
      () => clientDeviceHeartbeat({ deviceId: 'dev-alice-mba', name: '劫持机' }, bobActor, t0 + 1000),
      err => err?.status === 403,
    )
    await assert.rejects(
      () => clientDeviceHeartbeat({ deviceId: 'dev-alice-mba', deviceSecret: 'vfs_wrong_secret_0000000000000' }, bobActor, t0 + 1000),
      err => err?.status === 403,
    )

    // 管理员在 Mac mini 上打开向量森林客户端 -> 自动识别 linkedDutyWorkerId='macmini' 避免在个人电脑列表重复出现
    const miniClientHb = await clientDeviceHeartbeat({
      deviceId: 'dev-duty-mini',
      deviceSecret: 'vfs_mini_secret_token_1234567890',
      name: 'Mac mini',
      host: 'huangbaideMac-mini.local',
      installedAgents: ['codex', 'antigravity'],
    }, adminActor, t0 + 2000)
    assert.equal(miniClientHb.linkedDutyWorkerId, 'macmini')

    // 超过 120s 关盖离线后：online=false, lamp='idle'，绝不触发任何运维红点告警
    const afterCloseLid = await readOpsMonitor({ nowMs: t0 + 180_000, actor: adminActor })
    const aliceOffline = afterCloseLid.clientDevices.find(d => d.deviceId === 'dev-alice-mba')
    assert.equal(aliceOffline.online, false)
    assert.equal(aliceOffline.lamp, 'idle')
    assert.equal(aliceOffline.deviceSecretHash, undefined, 'deviceSecretHash must never leak to view')
    const alertAfterCloseLid = await readOpsAlertSummary(t0 + 180_000)
    assert.equal(alertAfterCloseLid.unresolvedErrorCount, 0)

    // 重新上线
    await clientDeviceHeartbeat({
      deviceId: 'dev-alice-mba',
      deviceSecret: 'vfs_alice_secret_token_1234567890',
      name: '小王的 MacBook Air',
    }, aliceActor, t0 + 185_000)

    // 3. 开关权限控制与多平台抓片单主互斥（Mac mini <-> MacBook Pro 备用机）
    // Alice 可以开关自己电脑的个人项，但不能开值班专属项（400），也不能改值班机（403），Bob 也不能改 Alice 电脑（403）
    const aliceToggleRes = await updateDeviceConfig({
      targetId: 'dev-alice-mba',
      toggles: { keepawake: true, autoAcceptTasks: true },
    }, aliceActor, t0 + 186_000)
    assert.equal(aliceToggleRes.toggles.keepawake, true)
    assert.equal(aliceToggleRes.toggles.autoAcceptTasks, true)

    // T13 核验：超级管理员无需成员本人确认，可直接关闭或重新打开任意团队电脑的「接收团队派单」（即使邮箱未写入 VF_OPS_ADMIN_EMAILS）
    const superCloseReceiver = await updateDeviceConfig({
      targetId: 'dev-alice-mba',
      toggles: { taskReceiver: false },
    }, superAdminNotInEnv, t0 + 186_200)
    assert.equal(superCloseReceiver.toggles.taskReceiver, false)
    const superReopenReceiver = await updateDeviceConfig({
      targetId: 'dev-alice-mba',
      toggles: { taskReceiver: true },
    }, superAdminNotInEnv, t0 + 186_400)
    assert.equal(superReopenReceiver.toggles.taskReceiver, true)

    // T04 核验：其他成员（小李）登录新版客户端上报心跳后，所有已登记团队电脑同时保留展示，不按当前登录人过滤隐藏
    await clientDeviceHeartbeat({
      deviceId: 'dev-bob-mbp',
      deviceSecret: 'vfs_bob_secret_token_123456789012',
      name: '小李的 MacBook Pro',
      host: 'bob-mbp.local',
      model: 'Apple M2 · 16GB',
      platform: 'darwin',
      installedAgents: ['codex'],
    }, bobActor, t0 + 186_500)
    const multiTeamView = await readOpsMonitor({ nowMs: t0 + 186_600, actor: adminActor })
    const personalIds = multiTeamView.clientDevices.filter(d => !d.linkedDutyWorkerId).map(d => d.deviceId)
    assert.ok(personalIds.includes('dev-alice-mba') && personalIds.includes('dev-bob-mbp'), 'all registered team laptops must appear in clientDevices')

    await assert.rejects(
      () => updateDeviceConfig({ targetId: 'dev-alice-mba', toggles: { scraperWorker: true } }, adminActor, t0 + 187_000),
      err => err?.status === 400,
    )
    await assert.rejects(
      () => updateDeviceConfig({ targetId: 'dev-alice-mba', toggles: { keepawake: false } }, bobActor, t0 + 187_000),
      err => err?.status === 403,
    )
    await assert.rejects(
      () => updateDeviceConfig({ targetId: 'huangremote', toggles: { scraperWorker: true } }, aliceActor, t0 + 187_000),
      err => err?.status === 403,
    )

    // P1-3 回归：长轮询期间切换开关或切主必须秒级唤醒（无需苦等 20s 或 60min 心跳），并即时下发 desiredToggles
    await updateDeviceConfig({ targetId: 'macmini', toggles: { scraperWorker: true, nasBackup: true } }, adminActor, t0 + 188_000)
    const pollStartMs = Date.now()
    const longPollPromise = pollWorkerCommands({ workerId: 'macmini', waitMs: 15000 }, { nowMs: t0 + 188_500 })
    await new Promise(r => setTimeout(r, 60))
    // 管理员开启 huangremote 的「多平台抓片执行」 -> 自动将 macmini 降为待命并唤醒长轮询
    const switchPrimary = await updateDeviceConfig({
      targetId: 'huangremote',
      toggles: { scraperWorker: true },
    }, adminActor, t0 + 190_000)
    notifyWorkerTogglesUpdated()
    const wokeRes = await longPollPromise
    assert.ok(Date.now() - pollStartMs < 1500, 'long poll must wake immediately upon toggle update')
    assert.equal(wokeRes.demoted, true)
    assert.equal(wokeRes.desiredToggles?.scraperWorker, false)
    assert.equal(switchPrimary.toggles.scraperWorker, true)
    assert.equal(switchPrimary.deviceNodes.deviceConfigs.macmini.toggles.scraperWorker, false)
    assert.ok(switchPrimary.notice.includes('Mac mini'))

    const sbHb = await standbyWorkerHeartbeat({
      workerId: 'huangremote',
      name: 'MacBook Pro 备用机',
      host: 'huangremote · 100.101.80.100',
    }, t0 + 191_000)
    assert.equal(sbHb.desiredToggles.scraperWorker, true)

    // 入队一条抓取任务 + 一条远控刷新指令：已被置为待命的 macmini 不得抢领任务也不得抢领远控指令！
    await enqueueWorkerTask({ platforms: ['bilibili'], keywords: ['AI工作流'] }, adminActor, t0 + 192_000)
    await sendWorkerCommand({ command: 'refresh_metrics' }, adminActor, t0 + 192_500)

    const demotedMiniHb = await workerHeartbeat({
      workerId: 'macmini',
      workerName: 'Mac mini',
      host: 'macmini.local',
      state: 'idle',
      claimNext: true,
    }, t0 + 193_000)
    assert.equal(demotedMiniHb.desiredToggles.scraperWorker, false)
    assert.equal(demotedMiniHb.claimedTask, null, 'demoted macmini must not claim queued scrape task')

    const demotedPoll = await pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: t0 + 193_500 })
    assert.deepEqual(demotedPoll.commands, [], 'demoted macmini must not steal control commands')

    // 当前主节点 huangremote 正常领到队列任务与远控指令，且期间 macmini 心跳绝不误杀 huangremote 正在运行的任务
    const promotedHb = await workerHeartbeat({
      workerId: 'huangremote',
      workerName: 'MacBook Pro 备用机',
      host: 'huangmourendemakebukepo.local',
      state: 'idle',
      bilibiliAccount: { status: 'ok' },
      claimNext: true,
    }, t0 + 194_000)
    assert.ok(promotedHb.claimedTask?.id, 'promoted huangremote must claim the queued task')

    const passiveMiniWhileRunning = await workerHeartbeat({
      workerId: 'macmini',
      workerName: 'Mac mini',
      host: 'macmini.local',
      state: 'idle',
      systemMetrics: { cpuPercent: 7.5, memPercent: 36, diskFreeGb: 120, diskTotalGb: 228, nasMounted: true, nasFreeGb: 1710, nasTotalGb: 2000 },
      claimNext: false,
    }, t0 + 195_000)
    assert.equal(passiveMiniWhileRunning.worker.workerId, 'huangremote', 'passive macmini heartbeat must not overwrite active huangremote worker')
    const checkQueueMidRun = await readOpsMonitor({ nowMs: t0 + 195_500, actor: adminActor })
    assert.equal(checkQueueMidRun.queue.runningCount, 1, 'passive macmini heartbeat must not abort huangremote running task')
    assert.equal(checkQueueMidRun.worker.workerId, 'huangremote')
    assert.equal(checkQueueMidRun.macminiHost.workerId, 'macmini', 'P1-1: macminiHost must preserve Mac mini independent metrics')
    assert.equal(checkQueueMidRun.macminiHost.systemMetrics.cpuPercent, 7.5)
    assert.equal(checkQueueMidRun.macminiHost.systemMetrics.nasMounted, true)

    const promotedPoll = await pollWorkerCommands({ workerId: 'huangremote', waitMs: 0 }, { nowMs: t0 + 196_000 })
    assert.equal(promotedPoll.commands.length, 1, 'promoted huangremote claims the control command')

    // 4. 团队智能体派单全生命周期与安全边界
    // 非管理员不能向他人电脑派单 -> 403；但可以向自己名下电脑派单
    await assert.rejects(
      () => createAgentDispatch({
        targetDeviceId: 'dev-alice-mba',
        title: '越权派单',
        prompt: '测试',
      }, bobActor, t0 + 200_000),
      err => err?.status === 403,
    )

    // 关闭接收派单开关后拒绝派单 -> 400
    await updateDeviceConfig({ targetId: 'dev-alice-mba', toggles: { taskReceiver: false } }, aliceActor, t0 + 201_000)
    await assert.rejects(
      () => createAgentDispatch({
        targetDeviceId: 'dev-alice-mba',
        title: '暂停期派单',
        prompt: '不应成功',
      }, adminActor, t0 + 202_000),
      err => err?.status === 400,
    )
    await updateDeviceConfig({ targetId: 'dev-alice-mba', toggles: { taskReceiver: true } }, aliceActor, t0 + 203_000)

    // 管理员向小王电脑派发任务
    const created = await createAgentDispatch({
      targetDeviceId: 'dev-alice-mba',
      title: '整理本周参考片脚本摘要',
      prompt: '读取指定链接并输出三段式亮点拆解到 TASK_OUTPUT.md',
      preferredAgent: 'codex',
    }, adminActor, t0 + 205_000)
    assert.equal(created.ok, true)
    assert.equal(created.dispatch.status, 'pending')
    const dispId = created.dispatch.id

    // Bob 试图抢单、Alice 不传或传错 deviceId 试图接单 -> 全部 403
    await assert.rejects(
      () => claimAgentDispatch({ dispatchId: dispId, deviceId: 'dev-alice-mba' }, bobActor, t0 + 206_000),
      err => err?.status === 403,
    )
    await assert.rejects(
      () => claimAgentDispatch({ dispatchId: dispId }, aliceActor, t0 + 206_000),
      err => err?.status === 403,
    )
    await assert.rejects(
      () => claimAgentDispatch({ dispatchId: dispId, deviceId: 'dev-other' }, aliceActor, t0 + 206_000),
      err => err?.status === 403,
    )

    // Alice 本机正常接单 -> 获得一次性 claimToken，且视图快照绝不暴露 claimTokenHash
    const claimed = await claimAgentDispatch({
      dispatchId: dispId,
      deviceId: 'dev-alice-mba',
    }, aliceActor, t0 + 207_000)
    assert.equal(claimed.ok, true)
    assert.ok(claimed.claimToken.startsWith('vfd_'))
    assert.equal(claimed.dispatch.status, 'running')
    assert.equal(claimed.dispatch.claimTokenHash, undefined)

    // 重复接单 -> 409
    await assert.rejects(
      () => claimAgentDispatch({ dispatchId: dispId, deviceId: 'dev-alice-mba' }, aliceActor, t0 + 208_000),
      err => err?.status === 409,
    )

    // 错误 token 回传（即使同时带有有效登录 actor 也必须拒绝伪造的 tokenHeader） -> 401
    await assert.rejects(
      () => reportAgentDispatchResult(
        { dispatchId: dispId, status: 'succeeded', summary: '伪造回传' },
        { actor: aliceActor, dispatchToken: 'vfd_invalid_token' },
        t0 + 209_000,
      ),
      err => err?.status === 401,
    )

    // 使用一次性 claimToken（无浏览器 Cookie）先上报进度，再上报完成并销毁凭证
    const progRes = await reportAgentDispatchResult(
      { dispatchId: dispId, status: 'running', progress: '已完成前 5 条拆解' },
      { actor: null, dispatchToken: claimed.claimToken },
      t0 + 210_000,
    )
    assert.equal(progRes.dispatch.status, 'running')
    assert.equal(progRes.dispatch.progress, '已完成前 5 条拆解')

    const doneRes = await reportAgentDispatchResult(
      {
        dispatchId: dispId,
        status: 'succeeded',
        summary: '已完成全部 10 条参考片亮点拆解并生成 Markdown 报告',
        outputFiles: ['TASK_OUTPUT.md'],
      },
      { actor: null, dispatchToken: claimed.claimToken },
      t0 + 215_000,
    )
    assert.equal(doneRes.dispatch.status, 'succeeded')
    assert.deepEqual(doneRes.dispatch.outputFiles, ['TASK_OUTPUT.md'])

    // 完结后一次性 claimToken 已销毁，重放立即返回 401
    await assert.rejects(
      () => reportAgentDispatchResult(
        { dispatchId: dispId, status: 'succeeded', summary: '重放攻击' },
        { actor: null, dispatchToken: claimed.claimToken },
        t0 + 216_000,
      ),
      err => err?.status === 401,
    )

    // 退回派单流程（reject）验证
    const disp2 = await createAgentDispatch({
      targetDeviceId: 'dev-alice-mba',
      title: '第二条测试派单',
      prompt: '测试退回',
    }, adminActor, t0 + 220_000)
    await assert.rejects(
      () => cancelOrRejectAgentDispatch({ dispatchId: disp2.dispatch.id, operation: 'reject' }, bobActor, t0 + 221_000),
      err => err?.status === 403,
    )
    const rejected = await cancelOrRejectAgentDispatch(
      { dispatchId: disp2.dispatch.id, operation: 'reject', reason: '当前正在剪片稍后处理' },
      aliceActor,
      t0 + 222_000,
    )
    assert.equal(rejected.dispatch.status, 'rejected')
    assert.equal(rejected.dispatch.resultSummary, '当前正在剪片稍后处理')

    // T14 核验：Mac mini 锁屏状态采样、open_platform 锁屏回执标记与 Python 脚本锁屏摘要分支
    await updateDeviceConfig({ targetId: 'macmini', toggles: { scraperWorker: true } }, adminActor, t0 + 225_000)
    await workerHeartbeat({
      workerId: 'macmini',
      workerName: 'Mac mini',
      host: 'macmini.local',
      state: 'idle',
      systemMetrics: { cpuPercent: 9.2, memPercent: 48, diskFreeGb: 108, diskTotalGb: 228, screenLocked: true },
      claimNext: false,
    }, t0 + 226_000)
    const lockedMon = await readOpsMonitor({ nowMs: t0 + 226_500, actor: adminActor })
    assert.equal(lockedMon.worker.systemMetrics.screenLocked, true)
    assert.equal(lockedMon.macminiHost.systemMetrics.screenLocked, true)

    const openSent = await sendWorkerCommand({ command: 'open_platform', platform: 'douyin', slot: 'default' }, adminActor, t0 + 227_000)
    const openPolled = await pollWorkerCommands({ workerId: 'macmini', waitMs: 0 }, { nowMs: t0 + 227_200 })
    assert.equal(openPolled.commands.length, 1)
    const openReported = await reportWorkerCommand({
      commandId: openSent.command.id,
      claimId: openPolled.commands[0].claimId,
      status: 'succeeded',
      screenLocked: true,
      finalUrl: 'https://www.douyin.com/',
      resultSummary: 'Mac mini 当前处于锁屏状态：已在后台备好 默认槽 (default) 的 douyin 窗口，请用 ToDesk/远程桌面或现场解锁屏幕后查看（纯扫码可直接点「隔空扫码」）',
    }, t0 + 228_000)
    assert.equal(openReported.command.screenLocked, true)
    assert.ok(openReported.command.resultSummary.includes('锁屏状态'))

    // Python vf-macmini-worker.py probe_screen_locked 解析校验
    const pyCheck = execFileSync('python3', [
      '-c',
      `
import importlib.util, plistlib, types
spec = importlib.util.spec_from_file_location("vf_worker", ${JSON.stringify(path.join(REPO_ROOT, 'scripts/vf-macmini-worker.py'))})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
fake_locked = plistlib.dumps({"IOConsoleUsers": [{"CGSSessionScreenIsLocked": True}]})
fake_unlocked = plistlib.dumps({"IOConsoleUsers": [{"CGSSessionScreenIsLocked": False}]})
orig_plat = mod.sys.platform
orig_run = mod._ORIG_SUBPROCESS_RUN
try:
    mod.sys.platform = "darwin"
    mod._ORIG_SUBPROCESS_RUN = lambda *a, **k: types.SimpleNamespace(returncode=0, stdout=fake_locked)
    assert mod.probe_screen_locked() is True
    mod._ORIG_SUBPROCESS_RUN = lambda *a, **k: types.SimpleNamespace(returncode=0, stdout=fake_unlocked)
    assert mod.probe_screen_locked() is False
    print("PY_LOCK_PROBE_OK")
finally:
    mod.sys.platform = orig_plat
    mod._ORIG_SUBPROCESS_RUN = orig_run
`,
    ], { encoding: 'utf8' })
    assert.ok(pyCheck.includes('PY_LOCK_PROBE_OK'))
  } finally {
    if (prevDataEnv === undefined) delete process.env.WORKBENCH_DATA
    else process.env.WORKBENCH_DATA = prevDataEnv
    if (prevAdminEnv === undefined) delete process.env.VF_OPS_ADMIN_EMAILS
    else process.env.VF_OPS_ADMIN_EMAILS = prevAdminEnv
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('HTTP server end-to-end callback via X-VF-Dispatch-Token without browser cookie & desktop bridge static safety', async () => {
  // 1. 核验桌面端 orca-custom 关键桥接与安全转义不退化
  const mainSrc = await fs.readFile(ORCA_CUSTOM_MAIN, 'utf8')
  const preloadSrc = await fs.readFile(ORCA_CUSTOM_PRELOAD, 'utf8')
  assert.ok(mainSrc.includes("exposeInMainWorld('vfDeviceAgent'"), 'webviewPreload must expose vfDeviceAgent')
  assert.ok(mainSrc.includes("ipcMain.handle('vf:device-agent'"), 'main process must handle vf:device-agent')
  assert.ok(mainSrc.includes("'repo','add','--path',taskDir,'--json'"), 'must call orca repo add with --path')
  assert.ok(mainSrc.includes('function shQuote(s)'), 'must use POSIX single-quote escaping in start_agent.command')
  assert.ok(!mainSrc.includes('req?.workbenchUrl'), 'must never trust renderer-supplied workbenchUrl for token callback')
  assert.ok(mainSrc.includes('hasHostKeepawakeAgent'), 'P1-2: duty machine with LaunchAgent must not spawn duplicate caffeinate')
  assert.ok(mainSrc.includes('viewOwners.get(senderWc)'), 'P2-1: WebContentsView owner lookup via viewOwners WeakMap')
  assert.ok(preloadSrc.includes("ipc.on('vf:hide-workbench',hide)"), 'preload must hide workbench overlay when revealing launched Orca chat')

  // 2. 启动真实 server.mjs 子进程验证无 Cookie 的 submit_result.mjs X-VF-Dispatch-Token 回传通路
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), 'vf-http-dispatch-'))
  const port = 39200 + Math.floor(Math.random() * 600)
  const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'server.mjs')], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      WORKBENCH_DATA: tmpData,
      WORKBENCH_INVITE_ONLY: 'false',
      VF_AUTOMATION_API_KEY: 'test-auto-key-123456',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    const base = `http://127.0.0.1:${port}`
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${base}/api/workbench?account=1`)
        if (r.ok) break
      } catch {}
      await new Promise(r => setTimeout(r, 120))
    }

    // 注册登录一个测试账号拿 session cookie
    const regRes = await fetch(`${base}/api/workbench`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'account.register',
        input: { name: '黄白测试', email: 'hb@huangbai.top', password: 'Password123!' },
      }),
    })
    assert.equal(regRes.status, 200)
    const cookie = (regRes.headers.get('set-cookie') || '').split(';')[0]
    assert.ok(cookie.includes('='))

    // 上报本机客户端心跳 -> 创建派单 -> 接单拿 claimToken
    const hbRes = await fetch(`${base}/api/workbench`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        action: 'ops.clientDeviceHeartbeat',
        input: {
          deviceId: 'dev-local-mba',
          deviceSecret: 'vfs_local_mba_secret_9876543210',
          name: '黄白的马克布克艾尔',
          installedAgents: ['codex', 'antigravity'],
        },
      }),
    }).then(r => r.json())
    assert.equal(hbRes.ok, true)

    const createRes = await fetch(`${base}/api/workbench`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        action: 'ops.createAgentDispatch',
        input: {
          targetDeviceId: 'dev-local-mba',
          title: 'HTTP 端到端回传验证',
          prompt: '生成结果并调用 submit_result.mjs 回传',
        },
      }),
    }).then(r => r.json())
    assert.equal(createRes.ok, true)

    const claimRes = await fetch(`${base}/api/workbench`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        action: 'ops.claimAgentDispatch',
        input: { dispatchId: createRes.dispatch.id, deviceId: 'dev-local-mba' },
      }),
    }).then(r => r.json())
    assert.equal(claimRes.ok, true)
    assert.ok(claimRes.claimToken)

    // 不带任何 Cookie，仅凭 X-VF-Dispatch-Token 回传完成结果（与 submit_result.mjs 完全一致）
    const cbRes = await fetch(`${base}/api/workbench`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VF-Dispatch-Token': claimRes.claimToken,
      },
      body: JSON.stringify({
        action: 'ops.reportAgentDispatch',
        input: {
          dispatchId: createRes.dispatch.id,
          status: 'succeeded',
          summary: '独立目录脚本无 Cookie 回传成功',
          outputFiles: ['report.md'],
        },
      }),
    })
    assert.equal(cbRes.status, 200)
    const cbJson = await cbRes.json()
    assert.equal(cbJson.ok, true)
    assert.equal(cbJson.dispatch.status, 'succeeded')

    // 再次重放同一个 X-VF-Dispatch-Token 必须被 401 拦截
    const replayRes = await fetch(`${base}/api/workbench`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-VF-Dispatch-Token': claimRes.claimToken,
      },
      body: JSON.stringify({
        action: 'ops.reportAgentDispatch',
        input: { dispatchId: createRes.dispatch.id, status: 'succeeded', summary: '重放' },
      }),
    })
    assert.equal(replayRes.status, 401)
  } finally {
    proc.kill('SIGTERM')
    await fs.rm(tmpData, { recursive: true, force: true }).catch(() => {})
  }
})
