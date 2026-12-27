import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')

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

test('probe_tailscale_status in both primary and standby scripts handles dual-daemon coexistence, LocalAPI, and utun fallback without false-offline', () => {
  const pyScript = `
import base64
import importlib.util
import json
import os
import tempfile
from pathlib import Path

repo = Path(${JSON.stringify(REPO_ROOT)})
mods = []
for rel in ("scripts/vf-macmini-worker.py", "scripts/vf-standby-heartbeat.py"):
    spec = importlib.util.spec_from_file_location(rel.replace("/", "_").replace("-", "_").replace(".py", ""), repo / rel)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mods.append((rel, mod))

with tempfile.TemporaryDirectory() as td:
    td_path = Path(td)
    fake_sock = td_path / "tailscaled.socket"
    fake_sock.write_text("", encoding="utf-8")
    fake_bin1 = td_path / "ts1"
    fake_bin2 = td_path / "ts2"
    fake_bin1.write_text("", encoding="utf-8")
    fake_bin2.write_text("", encoding="utf-8")
    ipn_dir = td_path / "ts_lib"
    ipn_dir.mkdir()
    os.symlink("53833", ipn_dir / "ipnport")
    (ipn_dir / "sameuserproof-ro-53833").write_text("secretproof", encoding="utf-8")

    for name, mod in mods:
        probe = mod.probe_tailscale_status

        # 1) Mac mini 真实双装场景：默认 CLI / ipnport 返回 Stopped，但 /var/run/tailscaled.socket 为 Running
        def exec_macmini(cmd, timeout=2.5):
            if any(a.startswith("--socket=") for a in cmd):
                return 0, json.dumps({"BackendState": "Running", "TailscaleIPs": ["100.112.129.18", "fd7a:115c:a1e0::8e2d:ee60"]})
            return 0, json.dumps({"BackendState": "Stopped", "TailscaleIPs": ["100.112.129.18"]})

        ok, ip, detail = probe(
            socket_path=str(fake_sock),
            ipnport_dir=str(ipn_dir),
            cli_bins=(str(fake_bin1),),
            exec_cmd_fn=exec_macmini,
            http_get_fn=lambda url, hdrs, t=2.0: (200, json.dumps({"BackendState": "Stopped"})),
            ifconfig_fn=lambda: "",
        )
        assert (ok, ip, detail) == (True, "100.112.129.18", "在线 (100.112.129.18)"), f"{name} case1 failed: {(ok, ip, detail)}"

        # 2) 反向双装场景：tailscaled.socket 为 Stopped，但桌面系统扩展 ipnport LocalAPI 为 Running
        seen_auth = {}
        def http_macsys_running(url, hdrs, t=2.0):
            seen_auth["hdr"] = hdrs.get("Authorization", "")
            return 200, json.dumps({"BackendState": "Running", "TailscaleIPs": ["fd7a:115c:a1e0::1", "100.101.80.100"]})

        ok, ip, detail = probe(
            socket_path=str(fake_sock),
            ipnport_dir=str(ipn_dir),
            cli_bins=(str(fake_bin1),),
            exec_cmd_fn=lambda cmd, t=2.5: (0, json.dumps({"BackendState": "Stopped"})),
            http_get_fn=http_macsys_running,
            ifconfig_fn=lambda: "",
        )
        expected_auth = "Basic " + base64.b64encode(b":secretproof").decode("ascii")
        assert seen_auth.get("hdr") == expected_auth, f"{name} auth header mismatch: {seen_auth}"
        assert (ok, ip, detail) == (True, "100.101.80.100", "在线 (100.101.80.100)"), f"{name} case2 failed: {(ok, ip, detail)}"

        # 3) 多 CLI 二进制并存：第一个 CLI 返回 Stopped，第二个 CLI（带告警前缀）返回 Running
        def exec_multi_cli(cmd, timeout=2.5):
            if cmd[0] == str(fake_bin1):
                return 0, json.dumps({"BackendState": "Stopped"})
            return 0, 'Warning: version mismatch\\n{"BackendState": "Running", "Self": {"TailscaleIPs": ["100.88.1.9"]}}'

        ok, ip, detail = probe(
            socket_path=str(td_path / "missing.sock"),
            ipnport_dir=str(td_path / "missing_ipn"),
            cli_bins=(str(fake_bin1), str(fake_bin2)),
            exec_cmd_fn=exec_multi_cli,
            ifconfig_fn=lambda: "",
        )
        assert (ok, ip, detail) == (True, "100.88.1.9", "在线 (100.88.1.9)"), f"{name} case3 failed: {(ok, ip, detail)}"

        # 4) App Store 沙盒版无 CLI / 无 ipnport，通过活跃 utun + ULA IPv6 识别在线
        utun_active = (
            "lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384\\n"
            "\\tinet 127.0.0.1 netmask 0xff000000\\n"
            "utun9: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1280\\n"
            "\\tinet6 fd7a:115c:a1e0::8e2d:ee60 --> fd7a:115c:a1e0::8e2d:ee60 prefixlen 128\\n"
            "\\tinet 100.112.129.18 --> 100.112.129.18 netmask 0xffffffff\\n"
        )
        ok, ip, detail = probe(
            socket_path=str(td_path / "missing.sock"),
            ipnport_dir=str(td_path / "missing_ipn"),
            cli_bins=(),
            ifconfig_fn=lambda: utun_active,
        )
        assert (ok, ip, detail) == (True, "100.112.129.18", "在线 (100.112.129.18)"), f"{name} case4 failed: {(ok, ip, detail)}"

        # 5) 真实已断开（Stopped）：即便存在其他非 Tailscale CGNAT utun（无 fd7a:115c:a1e0:），也绝不误报在线
        other_vpn_utun = (
            "utun3: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1400\\n"
            "\\tinet 100.64.0.9 --> 100.64.0.1 netmask 0xffffffff\\n"
        )
        ok, ip, detail = probe(
            ps_text="io.tailscale.ipn.macsys.network-extension",
            socket_path=str(td_path / "missing.sock"),
            ipnport_dir=str(ipn_dir),
            cli_bins=(),
            http_get_fn=lambda url, hdrs, t=2.0: (200, json.dumps({"BackendState": "Stopped"})),
            ifconfig_fn=lambda: other_vpn_utun,
        )
        assert (ok, ip, detail) == (False, "", "未连接"), f"{name} case5 failed: {(ok, ip, detail)}"

        # 6) NeedsLogin 状态转中文「未登录」
        ok, ip, detail = probe(
            socket_path=str(td_path / "missing.sock"),
            ipnport_dir=str(ipn_dir),
            cli_bins=(),
            http_get_fn=lambda url, hdrs, t=2.0: (200, json.dumps({"BackendState": "NeedsLogin"})),
            ifconfig_fn=lambda: "",
        )
        assert (ok, ip, detail) == (False, "", "未登录"), f"{name} case6 failed: {(ok, ip, detail)}"

print("ALL_TS_PROBE_TESTS_OK")
`
  const out = execFileSync('python3', ['-c', pyScript], { encoding: 'utf-8' })
  assert.ok(out.includes('ALL_TS_PROBE_TESTS_OK'))
})
