import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

test('standby worker heartbeats track huangremote without overwriting primary worker or raising offline alerts', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vf-ops-standby-'))
  process.env.WORKBENCH_DATA = tmpDir
  const { readOpsMonitor, readOpsAlertSummary, standbyWorkerHeartbeat, workerHeartbeat } = await import(`../ops-monitor.mjs?standby=${Date.now()}`)

  try {
    const t0 = Date.parse('2026-12-27T16:00:00.000Z')
    const initial = await readOpsMonitor({ nowMs: t0 })
    assert.ok(Array.isArray(initial.standbyWorkers))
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
