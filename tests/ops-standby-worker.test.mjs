import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

test('standby worker heartbeats track huangremote without overwriting primary worker or raising offline alerts', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vf-ops-standby-'))
  process.env.WORKBENCH_DATA = tmpDir
  const {
    readOpsMonitor,
    readOpsAlertSummary,
    standbyWorkerHeartbeat,
    workerHeartbeat,
    buildServerServicesList,
    applyServerServicesAlerts,
  } = await import(`../ops-monitor.mjs?standby=${Date.now()}`)

  try {
    const t0 = Date.parse('2026-12-27T16:00:00.000Z')
    const initial = await readOpsMonitor({ nowMs: t0 })
    assert.ok(Array.isArray(initial.standbyWorkers))
    assert.ok(Array.isArray(initial.worker?.services) && initial.worker.services.length >= 5, 'primary worker should include preset services')
    assert.ok(Array.isArray(initial.serverStatus?.services) && initial.serverStatus.services.length === 6, 'serverStatus should include 6 configured services')

    // 校验 Linux systemd 宿主机上的服务与定时任务状态映射
    const linuxAllUp = buildServerServicesList({
      isLinuxSystemd: true,
      hasVideoCleanupScript: true,
      backupState: 'backed_up_today',
      latestBackupDay: '2026-12-28',
      tosEnabled: true,
      unitStates: {
        'vector-forest-workbench.service': 'active',
        'caddy.service': 'active',
        'video-download-web.service': 'active',
        'video-download-healthcheck.timer': 'active',
        'live-subtitles.service': 'active',
        'live-subtitles-cloudflared.service': 'active',
        'huangbai-ai.service': 'active',
        'huangbai-ai-tunnel.service': 'active',
        'huangbai-ai-rebind.timer': 'active',
        'huangbai-ai-login-monitor.timer': 'active',
      },
    })
    assert.equal(linuxAllUp.length, 6)
    assert.ok(linuxAllUp.every(s => s.status === 'running'))

    const linuxPartialDown = buildServerServicesList({
      isLinuxSystemd: true,
      hasVideoCleanupScript: true,
      backupState: 'stale',
      latestBackupDay: '2026-12-20',
      tosEnabled: true,
      unitStates: {
        'vector-forest-workbench.service': 'active',
        'caddy.service': 'inactive',
        'video-download-web.service': 'active',
        'video-download-healthcheck.timer': 'inactive',
        'live-subtitles.service': 'active',
        'live-subtitles-cloudflared.service': 'inactive',
        'huangbai-ai.service': 'inactive',
        'huangbai-ai-tunnel.service': 'inactive',
      },
    })
    assert.equal(linuxPartialDown.find(s => s.id === 'caddy')?.status, 'error')
    assert.equal(linuxPartialDown.find(s => s.id === 'video-download')?.status, 'warning')
    assert.equal(linuxPartialDown.find(s => s.id === 'live-subtitles')?.status, 'warning')
    assert.equal(linuxPartialDown.find(s => s.id === 'huangbai-ai')?.status, 'error')
    assert.equal(linuxPartialDown.find(s => s.id === 'db-backup')?.status, 'warning')

    // 校验 probeFailed 超时不误报停机 & 云端服务停机联动外层告警灯
    const linuxTimedOut = buildServerServicesList({ isLinuxSystemd: true, probeFailed: true, backupState: 'backed_up_today' })
    assert.equal(linuxTimedOut.find(s => s.id === 'caddy')?.status, 'ready')
    const mockServer = { lamp: 'green', healthy: true, warnings: [] }
    applyServerServicesAlerts(mockServer, linuxPartialDown, true)
    assert.equal(mockServer.lamp, 'red')
    assert.equal(mockServer.healthy, false)
    assert.ok(mockServer.warnings.some(w => w.includes('网页入口转发')))

    const preset = initial.standbyWorkers.find(w => w.workerId === 'huangremote')
    assert.ok(preset, 'should include preset huangremote standby worker')
    assert.equal(preset.online, false)
    assert.equal(preset.lamp, 'idle')
    assert.equal(initial.unresolvedErrorCount, 0)

    await workerHeartbeat({
      workerId: 'macmini',
      workerName: 'Mac mini 抓取机',
      host: 'macmini-lan',
      state: 'idle',
      systemMetrics: { cpuPercent: 18, memPercent: 42, memUsedGb: 6.7, memTotalGb: 16, diskFreeGb: 112, diskTotalGb: 228 },
      services: [
        { id: 'vf-worker', label: '向量森林抓片机器人', status: 'running', detail: '主力运行中' },
        { id: 'cloudflared-ssh', label: '独立外网通道', status: 'running', detail: 'macmini-ssh.huangbai.top' },
        { id: 'nas-backup', label: '外接盘索引备份', status: 'running', detail: '每日 03:30 · 最近同步 12-28' },
      ],
    }, t0)

    const sbRes = await standbyWorkerHeartbeat({
      workerId: 'huangremote',
      name: 'MacBook Pro 备用机',
      host: 'huangremote · 100.101.80.100',
      model: '2019 16 寸 MacBook Pro',
      sshAlias: 'ssh huangremote',
      nextHeartbeatInSeconds: 120,
      systemMetrics: {
        cpuPercent: 12.5,
        loadAvg1m: 1.4,
        cpuCores: 12,
        memUsedGb: 8.2,
        memTotalGb: 16,
        memPercent: 51.3,
        diskFreeGb: 114.2,
        diskTotalGb: 466,
        diskUsedPercent: 75.5,
        batteryPercent: 60,
        batteryCharging: true,
        chargeLimitPercent: 60,
        uptimeSeconds: 560000,
      },
      services: [
        { id: 'tailscale', label: '异地组网直连', status: 'running', detail: '在线 (100.101.80.100)' },
        { id: 'vf-worker', label: '向量森林抓取程序', status: 'ready', detail: '已预备待命（不抢主队列）' },
      ],
    }, t0 + 5000)

    assert.equal(sbRes.ok, true)
    assert.equal(sbRes.standbyWorker.online, true)
    assert.equal(sbRes.standbyWorker.lamp, 'green')
    assert.equal(sbRes.standbyWorker.systemMetrics.batteryPercent, 60)
    assert.equal(sbRes.standbyWorker.systemMetrics.chargeLimitPercent, 60)

    const liveView = await readOpsMonitor({ nowMs: t0 + 60_000 })
    assert.equal(liveView.worker.workerId, 'macmini')
    assert.equal(liveView.worker.name, 'Mac mini 抓取机')
    assert.equal(liveView.worker.services.length, 3)
    assert.equal(liveView.worker.services[2].id, 'nas-backup')

    // P1-1 & P1-3 回归：空 services: [] 不得清空已有真实服务列表；备用机顶班上报 nasStatus: 'optional' 不误报未挂载黄灯
    await workerHeartbeat({
      workerId: 'macmini',
      workerName: 'MacBook Pro 顶班机',
      state: 'idle',
      systemMetrics: { cpuPercent: 16, memPercent: 48, diskFreeGb: 110, diskTotalGb: 465, nasMounted: null, nasStatus: 'optional', nasName: '无外接盘（本机暂存）' },
      services: [],
    }, t0 + 90_000)
    const afterEmptySvcHb = await readOpsMonitor({ nowMs: t0 + 95_000 })
    assert.equal(afterEmptySvcHb.worker.services.length, 3, 'empty services array must preserve previous non-empty services')
    assert.equal(afterEmptySvcHb.worker.systemMetrics.nasStatus, 'optional')
    assert.equal(afterEmptySvcHb.worker.systemMetrics.nasMounted, null)
    assert.equal(afterEmptySvcHb.worker.systemMetrics.lamp, 'green', 'optional NAS on laptop worker must not raise unmounted warning')

    const sbEmptyRes = await standbyWorkerHeartbeat({
      workerId: 'huangremote',
      services: [],
    }, t0 + 96_000)
    assert.equal(sbEmptyRes.standbyWorker.services.length, 2, 'empty standby services array must preserve previous services')
    const liveSb = liveView.standbyWorkers.find(w => w.workerId === 'huangremote')
    assert.equal(liveSb.online, true)
    assert.equal(liveSb.services.length, 2)

    // 超过 15 分钟无心跳后自动变为离线待命，但不产生主告警
    const laterView = await readOpsMonitor({ nowMs: t0 + 20 * 60_000 })
    const offlineSb = laterView.standbyWorkers.find(w => w.workerId === 'huangremote')
    assert.equal(offlineSb.online, false)
    assert.equal(offlineSb.status, 'offline')
    assert.equal(offlineSb.lamp, 'idle')
    const alertSummary = await readOpsAlertSummary(t0 + 20 * 60_000)
    assert.equal(alertSummary.unresolvedErrorCount, 0)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
