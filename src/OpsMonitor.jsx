import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity, AlertTriangle, ArrowUp, Check, CheckCheck, Clock, Cpu, ExternalLink,
  HardDrive, ListOrdered, Monitor, Pause, Play, Plus, QrCode, RefreshCw, RotateCcw,
  Server, ShieldAlert, ShieldCheck, Trash2, X, Zap,
} from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { usePageState } from './Account.jsx'
import { pageResult } from './page-data.js'
import { watchRefresh } from './background-refresh.js'
import { formatWeeklyHotSchedule } from './WeeklyHotConfigPanel.jsx'
import './ops-monitor.css'

const DEFAULT_PLATFORMS = [
  { platform: 'xiaohongshu', label: '小红书', status: 'idle', lamp: 'idle', healthy: true, unresolvedErrors: 0 },
  { platform: 'douyin', label: '抖音', status: 'idle', lamp: 'idle', healthy: true, unresolvedErrors: 0 },
  { platform: 'bilibili', label: 'B站', status: 'idle', lamp: 'idle', healthy: true, unresolvedErrors: 0 },
  { platform: 'x', label: 'X', status: 'idle', lamp: 'idle', healthy: true, unresolvedErrors: 0 },
  { platform: 'tiktok', label: 'TikTok', status: 'idle', lamp: 'idle', healthy: true, unresolvedErrors: 0 },
  { platform: 'instagram', label: 'Instagram', status: 'idle', lamp: 'idle', healthy: true, unresolvedErrors: 0 },
]

const PLATFORM_NAMES = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  bilibili: 'B站',
  x: 'X',
  tiktok: 'TikTok',
  instagram: 'Instagram',
}

const dateTimeFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

function formatMonitorTime(iso) {
  if (!iso) return '暂无记录'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '暂无记录'
  return dateTimeFormatter.format(new Date(ms))
}

function statusLabel(status) {
  if (status === 'ok') return '正常'
  if (status === 'degraded') return '单号需验证'
  if (status === 'blocked') return '风控 / 需验证'
  if (status === 'filter_failed') return '筛选校验失败'
  if (status === 'empty_or_failed') return '空结果 / 校验异常'
  if (status === 'partial') return '部分平台报错'
  if (status === 'failed') return '执行报错'
  return '待首次运行'
}

function workerStatusMeta(worker) {
  const st = worker?.status || 'never_connected'
  const lamp = worker?.lamp || 'idle'
  if (st === 'online_busy') return { label: '在线 · 正在执行', lamp: 'is-blue' }
  if (st === 'online_idle') {
    if (lamp === 'red') return { label: '在线 · 账号需验证', lamp: 'is-red' }
    if (lamp === 'yellow') return { label: '在线 · 单号需验证', lamp: 'is-yellow' }
    return { label: '在线空闲', lamp: 'is-green' }
  }
  if (st === 'offline') return { label: '已掉线', lamp: 'is-red' }
  return { label: '待首次心跳接入', lamp: 'is-idle' }
}

function queueTaskStatusMeta(task) {
  if (task.status === 'running') return { label: '正在执行', cls: 'is-running' }
  if (task.status === 'queued') return { label: `#${task.queuePosition || 1} 排队中`, cls: 'is-queued' }
  if (task.status === 'succeeded') return { label: '已完成', cls: 'is-ok' }
  if (task.status === 'failed') return { label: '执行失败', cls: 'is-err' }
  return { label: '已取消', cls: 'is-canceled' }
}

function triggerLabel(triggerSource) {
  return triggerSource === 'manual' ? '手动触发' : '定时抓取'
}

function formatUptime(seconds) {
  const sec = Number(seconds)
  if (!Number.isFinite(sec) || sec <= 0) return '待采集'
  const days = Math.floor(sec / 86400)
  const hours = Math.floor((sec % 86400) / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  if (days > 0) return `${days} 天 ${hours} 小时`
  if (hours > 0) return `${hours} 小时 ${mins} 分钟`
  return `${Math.max(1, mins)} 分钟`
}

function metricBarTone(percent, warnAt = 75, highAt = 88) {
  const p = Number(percent)
  if (!Number.isFinite(p)) return 'is-idle'
  if (p >= highAt) return 'is-red'
  if (p >= warnAt) return 'is-yellow'
  return 'is-green'
}

function controlCmdStatusMeta(cmd) {
  if (cmd.status === 'succeeded') return { label: '已执行', cls: 'is-ok' }
  if (cmd.status === 'executing') return { label: '节点执行中…', cls: 'is-running' }
  if (cmd.status === 'pending') return { label: '等待 Mac mini 响应…', cls: 'is-queued' }
  if (cmd.status === 'expired') return { label: '响应超时', cls: 'is-canceled' }
  return { label: '执行失败', cls: 'is-err' }
}

export default function OpsMonitorWorkspace({ refreshAuth, onAlertCountChange, onWarningStateChange }) {
  const [snapshot, setSnapshot, refreshOnShow] = usePageState('opsMonitor', null)
  const data = snapshot ?? {
    unresolvedErrorCount: 0,
    hasUnresolvedError: false,
    warningCount: 0,
    hasWarning: false,
    warningSummary: '',
    lastRunAt: null,
    lastSuccessAt: null,
    overdueAlert: null,
    workerOfflineAlert: null,
    xhsAccountsAlert: null,
    douyinAccountAlert: null,
    xAccountAlert: null,
    tiktokAccountAlert: null,
    instagramAccountAlert: null,
    worker: null,
    queue: { paused: false, runningCount: 0, queuedCount: 0, finishedCount: 0, activeTask: null, tasks: [] },
    controlCommands: [],
    activeQrSnapshots: [],
    config: null,
    platforms: DEFAULT_PLATFORMS,
    jobs: [],
    runs: [],
  }
  const [activeTab, setActiveTab] = useState('runs')
  const [loading, setLoading] = useState(!snapshot)
  const [refreshing, setRefreshing] = useState(false)
  const [onlyErrors, setOnlyErrors] = useState(false)
  const [ackingId, setAckingId] = useState('')
  const [queueBusyKey, setQueueBusyKey] = useState('')
  const [cmdBusyKey, setCmdBusyKey] = useState('')
  const [cmdNotice, setCmdNotice] = useState('')
  const [qrModal, setQrModal] = useState(null)
  const [qrSnapshot, setQrSnapshot] = useState(null)
  const [qrRequestedAtMs, setQrRequestedAtMs] = useState(0)
  const [qrVerifying, setQrVerifying] = useState(false)
  const [qrFeedback, setQrFeedback] = useState('')
  const [customDispatchOpen, setCustomDispatchOpen] = useState(false)
  const [dispatchPlats, setDispatchPlats] = useState(['xiaohongshu', 'douyin', 'bilibili'])
  const [dispatchKeywords, setDispatchKeywords] = useState('')
  const [dispatchPrioritize, setDispatchPrioritize] = useState(false)
  const [error, setError] = useState('')
  const readVersion = useRef(0)
  const fastPollTimers = useRef([])

  function applySnapshot(next) {
    const normalized = pageResult('opsMonitor', next)
    setSnapshot(normalized)
    onAlertCountChange?.(normalized.unresolvedErrorCount || 0)
    onWarningStateChange?.(normalized.warningCount || 0, normalized.warningSummary || '')
  }

  async function load({ manual = false } = {}) {
    const version = ++readVersion.current
    if (manual) setRefreshing(true)
    try {
      const res = await fetch('/api/workbench?opsMonitor=1')
      const json = await res.json().catch(() => ({}))
      if (version !== readVersion.current) return
      if (res.status === 401) {
        await refreshAuth?.()
        return
      }
      if (!res.ok) throw new Error(json.error || '无法读取运维监控状态')
      applySnapshot(json)
      setError('')
    } catch (err) {
      if (version === readVersion.current) setError(err.message)
    } finally {
      if (version === readVersion.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }

  useEffect(() => {
    if (snapshot && typeof snapshot.unresolvedErrorCount === 'number') {
      onAlertCountChange?.(snapshot.unresolvedErrorCount)
      onWarningStateChange?.(snapshot.warningCount || 0, snapshot.warningSummary || '')
    }
  }, [snapshot?.unresolvedErrorCount, snapshot?.warningCount, snapshot?.warningSummary])

  useEffect(() => {
    refreshOnShow(() => load())
    const stop = watchRefresh(() => load(), 15000)
    return () => {
      readVersion.current++
      for (const t of fastPollTimers.current) clearTimeout(t)
      fastPollTimers.current = []
      stop()
    }
  }, [])

  async function acknowledge(input, busyKey) {
    if (ackingId) return
    setAckingId(busyKey)
    setError('')
    try {
      readVersion.current++
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.acknowledgeErrors', input }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await refreshAuth?.()
        return
      }
      if (!res.ok) throw new Error(json.error || '更新报错状态失败')
      applySnapshot(json)
    } catch (err) {
      setError(err.message)
    } finally {
      setAckingId('')
    }
  }

  async function enqueueTask(mode = 'default') {
    if (queueBusyKey) return
    setQueueBusyKey(mode === 'overseas' ? 'enqueue_overseas' : 'enqueue')
    setError('')
    try {
      readVersion.current++
      const input = mode === 'custom'
        ? {
          kind: 'weekly_hot',
          platforms: dispatchPlats,
          ...(dispatchKeywords.trim() ? { keywords: dispatchKeywords } : {}),
          prioritize: dispatchPrioritize,
        }
        : mode === 'overseas'
          ? { kind: 'overseas_feed', platforms: ['x', 'tiktok', 'instagram'] }
          : { kind: 'weekly_hot' }
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.enqueueTask', input }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await refreshAuth?.()
        return
      }
      if (!res.ok) throw new Error(json.error || '派发任务失败')
      if (json.monitor) applySnapshot(json.monitor)
      else await load()
      if (mode === 'custom') {
        setCustomDispatchOpen(false)
        setDispatchKeywords('')
        setDispatchPrioritize(false)
      }
    } catch (err) {
      setError(err.message)
    } finally {
      setQueueBusyKey('')
    }
  }

  async function manageQueue(operation, taskId = '', extraInput = {}) {
    const busyKey = `${operation}:${taskId || extraInput.slot || extraInput.platform || ''}`
    if (queueBusyKey) return
    setQueueBusyKey(busyKey)
    setError('')
    try {
      readVersion.current++
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.manageQueue',
          input: { operation, ...(taskId ? { taskId } : {}), ...extraInput },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await refreshAuth?.()
        return
      }
      if (!res.ok) throw new Error(json.error || '队列操作失败')
      applySnapshot(json)
    } catch (err) {
      setError(err.message)
    } finally {
      setQueueBusyKey('')
    }
  }

  function scheduleFastFollowupLoads() {
    for (const t of fastPollTimers.current) clearTimeout(t)
    fastPollTimers.current = [1500, 3800, 7500].map(delay => setTimeout(() => load(), delay))
  }

  async function sendControlCommand(input, busyKey) {
    if (cmdBusyKey) return
    setCmdBusyKey(busyKey)
    setError('')
    setCmdNotice('')
    try {
      readVersion.current++
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.sendWorkerCommand', input }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await refreshAuth?.()
        return
      }
      if (!res.ok) throw new Error(json.error || '发送远程控制指令失败')
      if (json.monitor) applySnapshot(json.monitor)
      const cmdTitle = json.command?.title || '远程指令'
      setCmdNotice(json.deduplicated
        ? `指令已在队列等待响应：${cmdTitle}`
        : `已发送给 Mac mini：${cmdTitle}（约 1~3 秒内自动响应）`)
      scheduleFastFollowupLoads()
      return json
    } catch (err) {
      setError(err.message)
      return null
    } finally {
      setCmdBusyKey('')
    }
  }

  async function requestQrCapture(acc) {
    const target = acc || qrModal
    if (!target) return
    setQrModal({
      platform: target.platform,
      slot: target.slot,
      title: target.title,
      slotBadge: target.slotBadge,
    })
    setQrFeedback('')
    setQrRequestedAtMs(Date.now() - 500)
    await sendControlCommand(
      { command: 'capture_login_qr', platform: target.platform, slot: target.slot },
      `qr:${target.platform}:${target.slot}`
    )
  }

  async function closeAndBurnQrModal() {
    const current = qrModal
    setQrModal(null)
    setQrSnapshot(null)
    setQrFeedback('')
    setQrVerifying(false)
    if (current) {
      fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.clearQrSnapshot',
          input: { platform: current.platform, slot: current.slot },
        }),
      }).catch(() => {})
    }
  }

  async function verifyScannedQrLogin() {
    if (!qrModal || qrVerifying) return
    setQrVerifying(true)
    setQrFeedback('已通知 Mac mini 实时核验该槽位登录会话…')
    try {
      const sent = await sendControlCommand(
        { command: 'verify_login', platform: qrModal.platform, slot: qrModal.slot },
        `verify:${qrModal.platform}:${qrModal.slot}`
      )
      const cmdId = sent?.command?.id || ''
      const deadline = Date.now() + 9000
      let verifiedOk = false
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 1100))
        const res = await fetch('/api/workbench?opsMonitor=1')
        const json = await res.json().catch(() => null)
        if (!res.ok || !json) continue
        applySnapshot(json)
        const matchedCmd = (json.controlCommands || []).find(c => c.id === cmdId)
        const xhsSlotsNow = json.xhsAccountsAlert?.slots || json.worker?.xhsAccounts?.slots || []
        const isSlotHealthy = qrModal.platform === 'xiaohongshu'
          ? xhsSlotsNow.find(s => s.slot === qrModal.slot)?.status === 'ok'
          : qrModal.platform === 'bilibili'
            ? json.worker?.bilibiliAccount?.status === 'ok'
            : json[`${qrModal.platform}AccountAlert`]?.status === 'ok'
        if (isSlotHealthy && (!cmdId || matchedCmd?.status === 'succeeded')) {
          verifiedOk = true
          break
        }
        if (matchedCmd?.status === 'succeeded' || matchedCmd?.status === 'failed') {
          setQrFeedback(matchedCmd.error || matchedCmd.resultSummary || '暂未检测到登录会话，请确认手机端已点确认登录')
          break
        }
      }
      if (verifiedOk) {
        setQrFeedback('扫码核验通过！登录态已恢复正常，内存截图已自动销毁。')
        setTimeout(() => { closeAndBurnQrModal() }, 900)
      } else if (!cmdId) {
        setQrFeedback('核验指令发送失败，请重试')
      }
    } finally {
      setQrVerifying(false)
    }
  }

  useEffect(() => {
    if (!qrModal) return undefined
    let active = true
    async function pollQr() {
      try {
        const q = new URLSearchParams({
          opsQrSnapshot: '1',
          platform: qrModal.platform,
          slot: qrModal.slot,
        })
        const res = await fetch('/api/workbench?' + q.toString())
        const json = await res.json().catch(() => null)
        if (!active || !res.ok || !json) return
        if (json.available && json.imageDataUrl) {
          setQrSnapshot(json)
        }
      } catch {}
    }
    pollQr()
    const timer = setInterval(pollQr, 1300)
    const onKey = e => { if (e.key === 'Escape') closeAndBurnQrModal() }
    window.addEventListener('keydown', onKey)
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener('keydown', onKey)
    }
  }, [qrModal?.platform, qrModal?.slot, qrRequestedAtMs])

  const platforms = data.platforms?.length ? data.platforms : DEFAULT_PLATFORMS
  const runs = Array.isArray(data.runs) ? data.runs : []
  const errorRunsCount = useMemo(() => runs.filter(r => r.hasError).length, [runs])
  const visibleRuns = useMemo(() => (onlyErrors ? runs.filter(r => r.hasError) : runs), [runs, onlyErrors])
  const unresolvedCount = Number(data.unresolvedErrorCount) || 0
  const overdue = data.overdueAlert
  const workerOffline = data.workerOfflineAlert
  const xhsAlert = data.xhsAccountsAlert || data.worker?.xhsAccounts || null
  const xhsSlots = Array.isArray(xhsAlert?.slots) ? xhsAlert.slots : []
  const douyinAlert = data.douyinAccountAlert || data.worker?.douyinAccount || null
  const bilibiliAlert = data.worker?.bilibiliAccount || null
  const xAlert = data.xAccountAlert || data.worker?.xAccount || null
  const tiktokAlert = data.tiktokAccountAlert || data.worker?.tiktokAccount || null
  const instagramAlert = data.instagramAccountAlert || data.worker?.instagramAccount || null
  const singlePlatformErrorAlerts = [
    { key: 'douyin', label: '抖音', alert: douyinAlert },
    { key: 'x', label: 'X', alert: xAlert },
    { key: 'tiktok', label: 'TikTok', alert: tiktokAlert },
    { key: 'instagram', label: 'Instagram', alert: instagramAlert },
  ].filter(entry => entry.alert?.level === 'error')
  const worker = data.worker || {}
  const workerMeta = workerStatusMeta(worker)
  const metrics = worker.systemMetrics || null
  const controlCommands = Array.isArray(data.controlCommands) ? data.controlCommands : []
  const queue = data.queue || { paused: false, runningCount: 0, queuedCount: 0, finishedCount: 0, tasks: [] }
  const queueTasks = Array.isArray(queue.tasks) ? queue.tasks : []
  const hbInterval = worker.heartbeatIntervalMinutes || data.config?.heartbeatIntervalMinutes || 60
  const hbJitter = worker.heartbeatJitterMinutes ?? data.config?.heartbeatJitterMinutes ?? 10

  const xhsSlot1 = xhsSlots.find(s => s.slot === 'default') || xhsSlots[0] || {
    slot: 'default', shortLabel: '1号', status: 'idle', statusText: '待命', lamp: 'idle',
  }
  const xhsSlot2 = xhsSlots.find(s => s.slot === 'xhs-backup') || xhsSlots[1] || {
    slot: 'xhs-backup', shortLabel: '2号', status: 'idle', statusText: '待命', lamp: 'idle',
  }

  const accountMatrix = [
    {
      id: 'xiaohongshu:default',
      platform: 'xiaohongshu',
      slot: 'default',
      title: '小红书 · 小号 1',
      slotBadge: '默认槽 · ego lite',
      lamp: xhsSlot1.status === 'blocked' ? 'red' : xhsSlot1.status === 'ok' ? 'green' : 'idle',
      statusText: xhsSlot1.status === 'blocked' ? '需扫码验证' : xhsSlot1.status === 'ok' ? '已登录正常' : '待检测',
      detail: xhsSlot1.status === 'blocked'
        ? (xhsSlot1.keyword ? `在关键词「${xhsSlot1.keyword}」触发验证，请点下方打开窗口扫码` : '触发登录或安全验证，请打开窗口扫码恢复')
        : (xhsSlot1.lastSuccessAt ? `最近正常：${formatMonitorTime(xhsSlot1.lastSuccessAt)}` : '独立默认槽浏览器会话'),
      isBlocked: xhsSlot1.status === 'blocked',
      onRecover: () => manageQueue('resetXhsSlot', '', { slot: 'default' }),
    },
    {
      id: 'xiaohongshu:xhs-backup',
      platform: 'xiaohongshu',
      slot: 'xhs-backup',
      title: '小红书 · 小号 2',
      slotBadge: '备用槽 · ego-lite-backup',
      lamp: xhsSlot2.status === 'blocked' ? 'red' : xhsSlot2.status === 'ok' ? 'green' : 'idle',
      statusText: xhsSlot2.status === 'blocked' ? '需扫码验证' : xhsSlot2.status === 'ok' ? '已登录正常' : '待检测',
      detail: xhsSlot2.status === 'blocked'
        ? (xhsSlot2.keyword ? `在关键词「${xhsSlot2.keyword}」触发验证，请点下方打开备用槽扫码` : '触发登录或安全验证，请打开备用槽扫码恢复')
        : (xhsSlot2.lastSuccessAt ? `最近正常：${formatMonitorTime(xhsSlot2.lastSuccessAt)}` : '独立备用槽浏览器会话（防串号隔离）'),
      isBlocked: xhsSlot2.status === 'blocked',
      onRecover: () => manageQueue('resetXhsSlot', '', { slot: 'xhs-backup' }),
    },
    {
      id: 'douyin:default',
      platform: 'douyin',
      slot: douyinAlert?.slot || 'default',
      title: '抖音（飞翔的海燕）',
      slotBadge: (douyinAlert?.slot === 'xhs-backup' ? '备用槽' : '默认槽') + ' · ego lite',
      lamp: douyinAlert?.lamp || 'idle',
      statusText: douyinAlert?.status === 'blocked' ? '未登录 / 需验证' : douyinAlert?.status === 'ok' ? '已登录正常' : '待检测',
      detail: douyinAlert?.status === 'blocked'
        ? (douyinAlert.reason || '未检测到有效抖音会话或触发验证码')
        : (douyinAlert?.lastCheckedAt ? `最近检测：${formatMonitorTime(douyinAlert.lastCheckedAt)}` : '随心跳只读校验本地会话'),
      isBlocked: douyinAlert?.status === 'blocked',
      onRecover: () => manageQueue('resetPlatformAccount', '', { platform: 'douyin' }),
    },
    {
      id: 'bilibili:default',
      platform: 'bilibili',
      slot: 'default',
      title: 'B站（哔哩哔哩）',
      slotBadge: '默认槽 · ego lite',
      lamp: bilibiliAlert?.lamp || 'idle',
      statusText: bilibiliAlert?.status === 'blocked' ? '需登录验证' : bilibiliAlert?.status === 'ok' ? '已登录正常' : '待检测',
      detail: bilibiliAlert?.lastCheckedAt ? `最近检测：${formatMonitorTime(bilibiliAlert.lastCheckedAt)}` : '随心跳只读校验本地会话',
      isBlocked: false,
      onRecover: null,
    },
    {
      id: 'x:default',
      platform: 'x',
      slot: xAlert?.slot || 'default',
      title: 'X (Twitter)',
      slotBadge: '默认槽 · ego lite',
      lamp: xAlert?.lamp || 'idle',
      statusText: xAlert?.status === 'blocked' ? '未登录 / 需验证' : xAlert?.status === 'ok' ? '已登录正常' : '待检测',
      detail: xAlert?.status === 'blocked'
        ? (xAlert.reason || '未检测到有效 X 会话，请打开窗口登录')
        : (xAlert?.lastCheckedAt ? `最近检测：${formatMonitorTime(xAlert.lastCheckedAt)}` : '海外周高赞搜索与自动书签账号'),
      isBlocked: xAlert?.status === 'blocked',
      onRecover: () => manageQueue('resetPlatformAccount', '', { platform: 'x' }),
    },
    {
      id: 'tiktok:default',
      platform: 'tiktok',
      slot: tiktokAlert?.slot || 'default',
      title: 'TikTok',
      slotBadge: '默认槽 · ego lite',
      lamp: tiktokAlert?.lamp || 'idle',
      statusText: tiktokAlert?.status === 'blocked' ? '未登录 / 需验证' : tiktokAlert?.status === 'ok' ? '已登录正常' : '待检测',
      detail: tiktokAlert?.status === 'blocked'
        ? (tiktokAlert.reason || '触发滑块或登录失效，请打开窗口处理')
        : (tiktokAlert?.lastCheckedAt ? `最近检测：${formatMonitorTime(tiktokAlert.lastCheckedAt)}` : '海外 For You 慢速刷流与收藏账号'),
      isBlocked: tiktokAlert?.status === 'blocked',
      onRecover: () => manageQueue('resetPlatformAccount', '', { platform: 'tiktok' }),
    },
    {
      id: 'instagram:default',
      platform: 'instagram',
      slot: instagramAlert?.slot || 'default',
      title: 'Instagram',
      slotBadge: '默认槽 · ego lite',
      lamp: instagramAlert?.lamp || 'idle',
      statusText: instagramAlert?.status === 'blocked' ? '未登录 / 需验证' : instagramAlert?.status === 'ok' ? '已登录正常' : '待检测',
      detail: instagramAlert?.status === 'blocked'
        ? (instagramAlert.reason || '未检测到有效 Instagram 会话，请打开窗口登录')
        : (instagramAlert?.lastCheckedAt ? `最近检测：${formatMonitorTime(instagramAlert.lastCheckedAt)}` : '海外 Reels 慢速刷流与收藏账号'),
      isBlocked: instagramAlert?.status === 'blocked',
      onRecover: () => manageQueue('resetPlatformAccount', '', { platform: 'instagram' }),
    },
  ]

  const blockedAccountsCount = accountMatrix.filter(a => a.lamp === 'red').length
  const nodeTabLamp = worker.status === 'offline' || blockedAccountsCount >= 2 || metrics?.lamp === 'red'
    ? 'is-red'
    : (blockedAccountsCount > 0 || metrics?.lamp === 'yellow')
      ? 'is-yellow'
      : (worker.lastHeartbeatAt ? 'is-green' : 'is-idle')

  return <section className="ops-monitor-workspace">
    <div className="ops-top-tabs-bar">
      <div className="tabs ops-view-tabs" role="tablist" aria-label="运维视图切换">
        <button type="button" role="tab"
          className={activeTab === 'runs' ? 'active' : ''}
          aria-selected={activeTab === 'runs'}
          onClick={() => setActiveTab('runs')}>
          <span>抓取运行与队列</span>
          {unresolvedCount > 0 && <span className="ops-tab-alert-pill numeric">{unresolvedCount}</span>}
        </button>
        <button type="button" role="tab"
          className={'ops-node-tab-btn' + (activeTab === 'node' ? ' active' : '')}
          aria-selected={activeTab === 'node'}
          onClick={() => setActiveTab('node')}>
          <i className={'ops-lamp-dot ' + nodeTabLamp} aria-hidden="true"/>
          <span>Mac mini 负载与账号控制</span>
          {blockedAccountsCount > 0 && (
            <span className="ops-tab-warn-pill numeric">{blockedAccountsCount} 待登录</span>
          )}
        </button>
      </div>

      <div className="ops-top-tabs-meta">
        {metrics && (
          <span className="ops-quick-load-chip numeric">
            CPU {metrics.cpuPercent !== null ? `${Math.round(metrics.cpuPercent)}%` : '--'} · 内存 {metrics.memPercent !== null ? `${Math.round(metrics.memPercent)}%` : '--'}
            {metrics.nasMounted === false ? ' · 素材盘未挂载' : ''}
          </span>
        )}
        <button type="button" className="ops-monitor-refresh-btn" disabled={refreshing}
          onClick={() => load({ manual: true })} title="刷新运维面板数据">
          <RefreshCw size={13} className={refreshing ? 'spin' : ''}/>
          <span>刷新面板</span>
        </button>
      </div>
    </div>

    {error && <p className="ops-monitor-error" role="alert">{error}</p>}
    {cmdNotice && (
      <div className="ops-cmd-notice" role="status">
        <span>{cmdNotice}</span>
        <button type="button" onClick={() => setCmdNotice('')} aria-label="关闭提示"><X size={13}/></button>
      </div>
    )}

    {activeTab === 'node' ? (
      <div className="ops-node-control-view">
        <Card className="panel ops-node-metrics-panel">
          <div className="ops-node-hero-head">
            <div className="ops-node-hero-title">
              <div className="ops-worker-title">
                <Server size={17}/>
                <strong>{worker.name || 'Mac mini 抓取节点'}</strong>
                {worker.host && <code className="ops-worker-host">{worker.host}</code>}
                <span className={'ops-worker-status-pill ' + workerMeta.lamp}>
                  <i className={'ops-lamp-dot ' + workerMeta.lamp} aria-hidden="true"/>
                  {workerMeta.label}
                </span>
              </div>
              <small className="ops-node-hero-sub numeric">
                上次采样：{formatMonitorTime(metrics?.collectedAt || worker.lastHeartbeatAt)}
                {metrics?.uptimeSeconds ? ` · 连续开机 ${formatUptime(metrics.uptimeSeconds)}` : ''}
                {worker.nextScheduledRunAt ? ` · 下次定时抓取 ${formatMonitorTime(worker.nextScheduledRunAt)}` : ''}
              </small>
            </div>

            <div className="ops-node-hero-actions">
              <Button type="button" size="sm" variant="outline"
                disabled={Boolean(cmdBusyKey) || queue.runningCount > 0 || worker.status === 'online_busy'}
                title={queue.runningCount > 0 || worker.status === 'online_busy'
                  ? '当前有抓取任务执行中，任务跑完后可安全释放空闲浏览器内存'
                  : '温和关闭空闲 Ego Lite 浏览器进程以释放驻留内存，保留所有已登录 Cookie'}
                onClick={() => sendControlCommand({ command: 'recycle_browsers' }, 'recycle_browsers')}>
                <Zap size={13}/>
                {cmdBusyKey === 'recycle_browsers' ? '释放内存中…' : '释放空闲浏览器内存'}
              </Button>
              <Button type="button" size="sm"
                disabled={Boolean(cmdBusyKey)}
                onClick={() => sendControlCommand({ command: 'refresh_metrics' }, 'refresh_metrics')}>
                <RefreshCw size={13} className={cmdBusyKey === 'refresh_metrics' ? 'spin' : ''}/>
                {cmdBusyKey === 'refresh_metrics' ? '发送指令中…' : '立即刷新负载与登录态'}
              </Button>
            </div>
          </div>

          {metrics?.warnings?.length > 0 && (
            <div className="ops-node-load-warnings" role="status">
              <AlertTriangle size={15}/>
              <span>负载提醒：{metrics.warnings.join('；')}</span>
            </div>
          )}

          <div className="ops-metrics-grid">
            <div className="ops-metric-card">
              <div className="ops-metric-top">
                <span><Cpu size={14}/> CPU 与系统负载</span>
                <strong className="numeric">
                  {metrics?.cpuPercent !== null && metrics?.cpuPercent !== undefined
                    ? `${metrics.cpuPercent}%`
                    : (metrics?.loadAvg1m !== null && metrics?.loadAvg1m !== undefined ? `负载 ${metrics.loadAvg1m}` : '待采集')}
                </strong>
              </div>
              <div className="ops-metric-bar-track">
                <div className={'ops-metric-bar-fill ' + metricBarTone(metrics?.cpuPercent, 70, 85)}
                  style={{ width: `${Math.max(4, Math.min(100, metrics?.cpuPercent || 0))}%` }}/>
              </div>
              <small className="numeric">
                {metrics
                  ? `1m / 5m 均值：${metrics.loadAvg1m ?? '--'} / ${metrics.loadAvg5m ?? '--'}${metrics.cpuCores ? `（${metrics.cpuCores} 核）` : ''}`
                  : '等待 Mac mini 上报实时 CPU 负载'}
              </small>
            </div>

            <div className="ops-metric-card">
              <div className="ops-metric-top">
                <span><Activity size={14}/> 物理内存与浏览器</span>
                <strong className="numeric">
                  {metrics?.memPercent !== null && metrics?.memPercent !== undefined ? `${metrics.memPercent}%` : '待采集'}
                </strong>
              </div>
              <div className="ops-metric-bar-track">
                <div className={'ops-metric-bar-fill ' + metricBarTone(metrics?.memPercent, 78, 88)}
                  style={{ width: `${Math.max(4, Math.min(100, metrics?.memPercent || 0))}%` }}/>
              </div>
              <small className="numeric">
                {metrics?.memUsedGb !== null && metrics?.memTotalGb
                  ? `已用 ${metrics.memUsedGb} / ${metrics.memTotalGb} GB · Ego Lite ${metrics.egoProcessCount ?? 0} 进程 (${metrics.egoMemMb ?? 0} MB)`
                  : '等待 Mac mini 上报内存与浏览器进程占用'}
              </small>
            </div>

            <div className="ops-metric-card">
              <div className="ops-metric-top">
                <span><HardDrive size={14}/> 本机磁盘空间</span>
                <strong className="numeric">
                  {metrics?.diskFreeGb !== null && metrics?.diskFreeGb !== undefined ? `剩 ${metrics.diskFreeGb} GB` : '待采集'}
                </strong>
              </div>
              <div className="ops-metric-bar-track">
                <div className={'ops-metric-bar-fill ' + metricBarTone(metrics?.diskUsedPercent, 80, 92)}
                  style={{ width: `${Math.max(4, Math.min(100, metrics?.diskUsedPercent || 0))}%` }}/>
              </div>
              <small className="numeric">
                {metrics?.diskTotalGb
                  ? `总容量 ${metrics.diskTotalGb} GB · 已用 ${metrics.diskUsedPercent ?? '--'}%`
                  : '等待 Mac mini 上报系统盘空间'}
              </small>
            </div>

            <div className={'ops-metric-card' + (metrics?.nasMounted === false ? ' is-warn' : '')}>
              <div className="ops-metric-top">
                <span><Monitor size={14}/> 外接素材盘 ({metrics?.nasName || 'SANDISK ELE'})</span>
                <strong className={'ops-nas-badge ' + (metrics?.nasMounted === true ? 'is-ok' : metrics?.nasMounted === false ? 'is-warn' : 'is-idle')}>
                  {metrics?.nasMounted === true ? '已挂载' : metrics?.nasMounted === false ? '未挂载' : '待采集'}
                </strong>
              </div>
              <div className="ops-metric-bar-track">
                <div className={'ops-metric-bar-fill ' + (metrics?.nasMounted === true ? 'is-green' : metrics?.nasMounted === false ? 'is-yellow' : 'is-idle')}
                  style={{
                    width: metrics?.nasMounted && metrics?.nasTotalGb && metrics?.nasFreeGb !== null
                      ? `${Math.max(4, Math.min(100, Math.round(((metrics.nasTotalGb - metrics.nasFreeGb) / metrics.nasTotalGb) * 100)))}%`
                      : '0%',
                  }}/>
              </div>
              <small className="numeric">
                {metrics?.nasMounted === true
                  ? `可用 ${metrics.nasFreeGb ?? '--'} GB / 总计 ${metrics.nasTotalGb ?? '--'} GB`
                  : metrics?.nasMounted === false
                    ? '未检测到共享存储盘挂载，请检查外接硬盘连接'
                    : '随心跳检测 /Volumes/SANDISK ELE 挂载状态'}
              </small>
            </div>
          </div>
        </Card>

        <Card className="panel ops-accounts-control-panel">
          <div className="ops-accounts-control-head">
            <div>
              <h2>多平台多账号状态与远程一键登录 <span className="count-tag">{accountMatrix.length} 个槽位</span></h2>
              <p>每个账号绑定固定隔离的 Ego Lite 浏览器目录。当某平台未登录或触发验证时，点击「在 Mac mini 打开登录」即可直接在 Mac mini 桌面拉起对应小号浏览器窗口供扫码，不会混用主号。</p>
            </div>
          </div>

          <div className="ops-accounts-matrix-grid">
            {accountMatrix.map(acc => {
              const lampCls = acc.lamp === 'red' ? 'is-red' : acc.lamp === 'green' ? 'is-green' : 'is-idle'
              const busyOpenKey = `open:${acc.platform}:${acc.slot}`
              return (
                <div key={acc.id} className={'ops-account-control-card ' + lampCls}>
                  <div className="ops-account-card-top">
                    <div className="ops-account-card-title">
                      <i className={'ops-lamp-dot ' + lampCls} aria-hidden="true"/>
                      <strong>{acc.title}</strong>
                    </div>
                    <span className={'ops-account-state-tag ' + lampCls}>{acc.statusText}</span>
                  </div>

                  <div className="ops-account-slot-row">
                    <code>{acc.slotBadge}</code>
                  </div>

                  <p className="ops-account-detail">{acc.detail}</p>

                  <div className="ops-account-actions">
                    <Button type="button" size="xs"
                      variant={acc.isBlocked ? 'default' : 'outline'}
                      disabled={Boolean(cmdBusyKey)}
                      onClick={() => requestQrCapture(acc)}>
                      <QrCode size={12}/>
                      {cmdBusyKey === `qr:${acc.platform}:${acc.slot}` ? '截图中…' : '隔空扫码'}
                    </Button>

                    <Button type="button" size="xs"
                      variant="outline"
                      disabled={Boolean(cmdBusyKey)}
                      onClick={() => sendControlCommand(
                        { command: 'open_platform', platform: acc.platform, slot: acc.slot },
                        busyOpenKey
                      )}>
                      <ExternalLink size={12}/>
                      {cmdBusyKey === busyOpenKey
                        ? '唤醒中…'
                        : (acc.isBlocked ? '在 Mac mini 打开登录' : '在 Mac mini 打开页面')}
                    </Button>

                    {acc.isBlocked && acc.onRecover && (
                      <Button type="button" size="xs" variant="ghost"
                        disabled={Boolean(queueBusyKey)}
                        onClick={acc.onRecover}>
                        <Check size={12}/>已登录恢复
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </Card>

        <Card className="panel ops-commands-log-panel">
          <div className="ops-accounts-control-head">
            <div>
              <h3>最近远程控制指令回执 <span className="count-tag">{controlCommands.length}</span></h3>
              <p>工作台下发给 Mac mini 的打开浏览器与实时刷新记录（Mac mini 守护进程通过轻量长轮询秒级接收）。</p>
            </div>
          </div>

          {controlCommands.length === 0 ? (
            <div className="ops-queue-empty">
              暂无远程控制指令记录。点击上方「在 Mac mini 打开登录」或「立即刷新负载与登录态」即可实时下发。
            </div>
          ) : (
            <div className="ops-commands-list">
              {controlCommands.slice(0, 8).map(cmd => {
                const meta = controlCmdStatusMeta(cmd)
                return (
                  <div key={cmd.id} className={'ops-queue-item ' + meta.cls}>
                    <div className="ops-queue-item-main">
                      <div className="ops-queue-item-top">
                        <span className={'ops-queue-badge ' + meta.cls}>{meta.label}</span>
                        <strong>{cmd.title}</strong>
                        <small className="ops-queue-by numeric">
                          {cmd.createdBy?.name || '管理员'} · {formatMonitorTime(cmd.finishedAt || cmd.createdAt)}
                        </small>
                      </div>
                      {(cmd.resultSummary || cmd.error) && (
                        <div className="ops-queue-item-sub">
                          <span>{cmd.error || cmd.resultSummary}</span>
                        </div>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </Card>
      </div>
    ) : <>
    <div className="ops-monitor-overview">
      <Card className="panel ops-monitor-summary-card">
        <div className="ops-monitor-card-label">
          <Clock size={15}/>
          <span>上次抓取时间</span>
        </div>
        <strong className="ops-monitor-card-val numeric">{formatMonitorTime(data.lastRunAt)}</strong>
        <small className="ops-monitor-card-sub">
          {data.lastSuccessAt ? `最近完整成功：${formatMonitorTime(data.lastSuccessAt)}` : '尚无完整成功运行记录'}
        </small>
        <small className="ops-monitor-card-rule">
          <span>规则：{formatWeeklyHotSchedule(data.config)}</span>
          <a href="#topics">修改规则 →</a>
        </small>
      </Card>

      <Card className={'panel ops-monitor-summary-card' + (unresolvedCount > 0 ? ' is-alert' : ' is-healthy')}>
        <div className="ops-monitor-card-label">
          {unresolvedCount > 0 ? <ShieldAlert size={15}/> : <ShieldCheck size={15}/>}
          <span>未处理报错</span>
        </div>
        <div className="ops-monitor-alert-row">
          <strong className="ops-monitor-card-val numeric">{unresolvedCount}</strong>
          {unresolvedCount > 0 && (
            <Button type="button" size="xs" variant="destructive"
              disabled={Boolean(ackingId)}
              onClick={() => acknowledge({ all: true }, 'all')}>
              <CheckCheck size={13}/>
              {ackingId === 'all' ? '处理中…' : '全部标为已处理'}
            </Button>
          )}
        </div>
        <small className="ops-monitor-card-sub">
          {unresolvedCount > 0 ? '侧边栏红点提醒中，排查恢复后请标为已处理' : '当前节点心跳、定时抓取与国内外六平台均无未处理告警'}
        </small>
      </Card>

      <Card className="panel ops-monitor-platforms-card">
        <div className="ops-monitor-card-label">
          <span>国内外六平台当前健康状态</span>
          <button type="button" className="ops-monitor-refresh-btn" disabled={refreshing}
            onClick={() => load({ manual: true })} title="刷新监控状态">
            <RefreshCw size={13} className={refreshing ? 'spin' : ''}/>
            <span>刷新</span>
          </button>
        </div>
        <div className="ops-monitor-lamps">
          {platforms.map(plat => {
            const lampClass = plat.lamp === 'red'
              ? 'is-red'
              : plat.lamp === 'yellow'
                ? 'is-yellow'
                : plat.lamp === 'green'
                  ? 'is-green'
                  : 'is-idle'
            return <div key={plat.platform} className={'ops-platform-pill ' + lampClass}>
              <div className="ops-platform-pill-top">
                <i className={'ops-lamp-dot ' + lampClass} aria-hidden="true"/>
                <strong>{plat.label}</strong>
                <span className="ops-platform-status-text">{statusLabel(plat.status)}</span>
              </div>
              <small className="ops-platform-pill-meta">
                {plat.lamp === 'idle'
                  ? '暂无上报数据'
                  : plat.error
                    ? (plat.acknowledged ? `已确认：${plat.error}` : plat.error)
                    : plat.xhsSummary
                      ? `小号状态：${plat.xhsSummary}${plat.found || plat.aboveThreshold ? ` · 最近达标 ${plat.aboveThreshold || 0} 条` : ''}`
                      : plat.accountSummary
                        ? `${plat.accountSummary}${plat.found || plat.aboveThreshold ? ` · 最近抓取 ${plat.found || 0} 条 · 达标 ${plat.aboveThreshold || 0} 条` : ''}`
                        : `最近抓取 ${plat.found || 0} 条 · 达标 ${plat.aboveThreshold || 0} 条`}
              </small>
            </div>
          })}
        </div>
      </Card>
    </div>

    {workerOffline?.active && (
      <div className={'ops-overdue-banner' + (workerOffline.unresolved ? ' is-unresolved' : ' is-acked')} role="alert">
        <div className="ops-overdue-main">
          <AlertTriangle size={17}/>
          <div>
            <strong>{workerOffline.message}</strong>
            <small>
              上次收到心跳：{formatMonitorTime(workerOffline.lastHeartbeatAt)} · Mac mini 恢复发来心跳后将自动解除告警
              {workerOffline.acknowledgedAt && ` · 已由 ${workerOffline.acknowledgedBy?.name || '管理员'} 于 ${formatMonitorTime(workerOffline.acknowledgedAt)} 确认`}
            </small>
          </div>
        </div>
        {workerOffline.unresolved && (
          <Button type="button" size="xs" variant="outline"
            disabled={Boolean(ackingId)}
            onClick={() => acknowledge({ runId: workerOffline.runId }, workerOffline.runId)}>
            <Check size={13}/>{ackingId === workerOffline.runId ? '处理中…' : '标为已处理'}
          </Button>
        )}
      </div>
    )}

    {singlePlatformErrorAlerts.map(({ key, label, alert }) => (
      <div key={key} className={'ops-overdue-banner' + (alert.unresolved ? ' is-unresolved' : ' is-acked')} role="alert">
        <div className="ops-overdue-main">
          <AlertTriangle size={17}/>
          <div>
            <strong>{alert.message}</strong>
            <small>
              {label} 心跳状态：{alert.summary}
              {alert.acknowledgedAt && ` · 已由 ${alert.acknowledgedBy?.name || '管理员'} 于 ${formatMonitorTime(alert.acknowledgedAt)} 确认`}
            </small>
          </div>
        </div>
        <div className="ops-banner-btns">
          <Button type="button" size="xs" variant="outline"
            disabled={Boolean(queueBusyKey)}
            onClick={() => manageQueue('resetPlatformAccount', '', { platform: key })}>
            已登录恢复 {label}
          </Button>
          {alert.unresolved && (
            <Button type="button" size="xs" variant="outline"
              disabled={Boolean(ackingId)}
              onClick={() => acknowledge({ runId: alert.runId }, alert.runId)}>
              <Check size={13}/>{ackingId === alert.runId ? '处理中…' : '标为已处理'}
            </Button>
          )}
        </div>
      </div>
    ))}

    {xhsAlert?.level === 'error' && (
      <div className={'ops-overdue-banner' + (xhsAlert.unresolved ? ' is-unresolved' : ' is-acked')} role="alert">
        <div className="ops-overdue-main">
          <AlertTriangle size={17}/>
          <div>
            <strong>{xhsAlert.message}</strong>
            <small>
              双号状态：{xhsAlert.detail}
              {xhsAlert.acknowledgedAt && ` · 已由 ${xhsAlert.acknowledgedBy?.name || '管理员'} 于 ${formatMonitorTime(xhsAlert.acknowledgedAt)} 确认`}
            </small>
          </div>
        </div>
        <div className="ops-banner-btns">
          <Button type="button" size="xs" variant="outline"
            disabled={Boolean(queueBusyKey)}
            onClick={() => manageQueue('resetXhsSlot', '', { slot: 'all' })}>
            已扫码恢复双号
          </Button>
          {xhsAlert.unresolved && (
            <Button type="button" size="xs" variant="outline"
              disabled={Boolean(ackingId)}
              onClick={() => acknowledge({ runId: xhsAlert.runId }, xhsAlert.runId)}>
              <Check size={13}/>{ackingId === xhsAlert.runId ? '处理中…' : '标为已处理'}
            </Button>
          )}
        </div>
      </div>
    )}

    {xhsAlert?.level === 'warning' && (
      <div className="ops-overdue-banner is-warning" role="status">
        <div className="ops-overdue-main">
          <AlertTriangle size={17}/>
          <div>
            <strong>{xhsAlert.message}</strong>
            <small>侧边栏已亮黄点提醒；可在空闲时打开 Mac mini 对应 Ego Lite 小号窗口扫码恢复，不影响当前自动抓取。</small>
          </div>
        </div>
        <Button type="button" size="xs" variant="outline"
          disabled={Boolean(queueBusyKey)}
          onClick={() => manageQueue('resetXhsSlot', '', { slot: 'all' })}>
          已扫码恢复小号
        </Button>
      </div>
    )}

    {overdue?.active && (
      <div className={'ops-overdue-banner' + (overdue.unresolved ? ' is-unresolved' : ' is-acked')} role="alert">
        <div className="ops-overdue-main">
          <AlertTriangle size={17}/>
          <div>
            <strong>{overdue.message}</strong>
            <small>
              上次基准时间：{formatMonitorTime(overdue.lastReferenceAt)}
              {overdue.acknowledgedAt && ` · 已由 ${overdue.acknowledgedBy?.name || '管理员'} 于 ${formatMonitorTime(overdue.acknowledgedAt)} 确认`}
            </small>
          </div>
        </div>
        {overdue.unresolved && (
          <Button type="button" size="xs" variant="outline"
            disabled={Boolean(ackingId)}
            onClick={() => acknowledge({ runId: overdue.runId }, overdue.runId)}>
            <Check size={13}/>{ackingId === overdue.runId ? '处理中…' : '标为已处理'}
          </Button>
        )}
      </div>
    )}

    {/* Mac mini 节点状态可视化 + 串行任务排队管理 */}
    <Card className="panel ops-worker-panel">
      <div className="ops-worker-grid">
        <div className={'ops-worker-node-card ' + workerMeta.lamp}>
          <div className="ops-worker-node-head">
            <div className="ops-worker-title">
              <Cpu size={16}/>
              <strong>{worker.name || 'Mac mini 抓取节点'}</strong>
              {worker.host && <code className="ops-worker-host">{worker.host}</code>}
            </div>
            <div className="ops-worker-head-right">
              <span className={'ops-worker-status-pill ' + workerMeta.lamp}>
                <i className={'ops-lamp-dot ' + workerMeta.lamp} aria-hidden="true"/>
                {workerMeta.label}
              </span>
              <button type="button" className="ops-goto-node-link" onClick={() => setActiveTab('node')}>
                负载与登录控制 →
              </button>
            </div>
          </div>

          <div className="ops-worker-kv-list numeric">
            <div>
              <span>上次心跳</span>
              <strong>{formatMonitorTime(worker.lastHeartbeatAt)}</strong>
            </div>
            <div>
              <span>预计下次心跳</span>
              <strong>{worker.nextExpectedHeartbeatAt ? formatMonitorTime(worker.nextExpectedHeartbeatAt) : `每 ${hbInterval} 分钟 (±${hbJitter}分浮动)`}</strong>
            </div>
            <div>
              <span>下次定时抓取</span>
              <strong>{worker.nextScheduledRunAt ? `${formatMonitorTime(worker.nextScheduledRunAt)}（含浮动）` : formatWeeklyHotSchedule(data.config)}</strong>
            </div>
            <div>
              <span>掉线告警阈值</span>
              <strong>连续 {Math.round((worker.offlineThresholdMinutes || 140) / 60 * 10) / 10} 小时无心跳亮红点</strong>
            </div>
          </div>

          {xhsSlots.length > 0 && (
            <div className="ops-xhs-accounts-box">
              <div className="ops-xhs-accounts-head">
                <span>国内外六平台账号心跳池</span>
                <strong className={'ops-xhs-summary-tag is-' + (xhsAlert?.lamp || 'idle')}>
                  小红书 {xhsAlert?.summary || '1号待命 / 2号待命'}
                </strong>
              </div>
              <div className="ops-xhs-slots-grid">
                {xhsSlots.map(slot => {
                  const slotLamp = slot.status === 'blocked' ? 'is-red' : slot.status === 'ok' ? 'is-green' : 'is-idle'
                  return (
                    <div key={slot.slot} className={'ops-xhs-slot-pill ' + slotLamp}>
                      <div className="ops-xhs-slot-top">
                        <i className={'ops-lamp-dot ' + slotLamp} aria-hidden="true"/>
                        <strong>小红书{slot.shortLabel}</strong>
                        <span>{slot.statusText}</span>
                      </div>
                      {slot.status === 'blocked' ? (
                        <div className="ops-xhs-slot-sub">
                          <small>{slot.keyword ? `于「${slot.keyword}」触发验证` : '需扫码验证'}</small>
                          <button type="button" className="ops-xhs-recover-link"
                            disabled={Boolean(queueBusyKey)}
                            onClick={() => manageQueue('resetXhsSlot', '', { slot: slot.slot })}>
                            已恢复
                          </button>
                        </div>
                      ) : slot.lastSuccessAt ? (
                        <small className="ops-xhs-slot-time numeric">心跳正常：{formatMonitorTime(slot.lastSuccessAt)}</small>
                      ) : (
                        <small className="ops-xhs-slot-time">独立 Ego Lite 实例待命</small>
                      )}
                    </div>
                  )
                })}

                {[
                  { key: 'douyin', title: '抖音小号', alert: douyinAlert },
                  { key: 'bilibili', title: 'B站通道', alert: bilibiliAlert, readOnly: true },
                  { key: 'x', title: 'X (Twitter)', alert: xAlert },
                  { key: 'tiktok', title: 'TikTok', alert: tiktokAlert },
                  { key: 'instagram', title: 'Instagram', alert: instagramAlert },
                ].map(({ key, title, alert, readOnly }) => {
                  const cls = alert?.lamp === 'red' ? 'is-red' : alert?.lamp === 'green' ? 'is-green' : 'is-idle'
                  return (
                    <div key={key} className={'ops-xhs-slot-pill ' + cls}>
                      <div className="ops-xhs-slot-top">
                        <i className={'ops-lamp-dot ' + cls} aria-hidden="true"/>
                        <strong>{title}</strong>
                        <span>{alert?.summary || '待检测'}</span>
                      </div>
                      {!readOnly && alert?.status === 'blocked' ? (
                        <div className="ops-xhs-slot-sub">
                          <small>{alert.reason || '需确认登录态'}</small>
                          <button type="button" className="ops-xhs-recover-link"
                            disabled={Boolean(queueBusyKey)}
                            onClick={() => manageQueue('resetPlatformAccount', '', { platform: key })}>
                            已恢复
                          </button>
                        </div>
                      ) : (
                        <small className="ops-xhs-slot-time numeric">
                          {alert?.lastCheckedAt ? `心跳正常：${formatMonitorTime(alert.lastCheckedAt)}` : '随 1 小时心跳检测'}
                        </small>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {queue.activeTask && (
            <div className="ops-worker-active-box">
              <div className="ops-worker-active-top">
                <strong>正在执行：{queue.activeTask.title}</strong>
                <span className="numeric">{queue.activeTask.progressPercent || 5}%</span>
              </div>
              <div className="ops-worker-progress-track">
                <div className="ops-worker-progress-bar" style={{ width: `${Math.max(5, queue.activeTask.progressPercent || 5)}%` }}/>
              </div>
              <small>{queue.activeTask.progress || '正在串行执行抓取任务…'}</small>
            </div>
          )}
        </div>

        <div className="ops-queue-box">
          <div className="ops-queue-head">
            <div>
              <h3>
                <ListOrdered size={15}/>
                <span>Mac mini 任务队列</span>
                <span className="count-tag">{queue.queuedCount || 0} 排队 · {queue.runningCount || 0} 执行中</span>
                {queue.paused && <span className="ops-queue-paused-tag">已暂停接单</span>}
              </h3>
              <p>所有抓取任务单机串行排队执行，避免多任务同时抢浏览器触发验证码；Mac mini 每 {hbInterval} 分钟（±{hbJitter}分浮动）心跳领单，跑完当前单自动顺延领下一单。</p>
            </div>

            <div className="ops-queue-actions">
              <Button type="button" size="xs"
                disabled={Boolean(queueBusyKey)}
                onClick={() => enqueueTask('default')}>
                <Plus size={13}/>{queueBusyKey === 'enqueue' ? '派发中…' : '派发默认抓取'}
              </Button>
              <Button type="button" size="xs" variant="outline"
                disabled={Boolean(queueBusyKey)}
                title="派发一次海外三平台（X 周高赞 + TikTok / INS 慢速刷流与自动收藏）串行任务"
                onClick={() => enqueueTask('overseas')}>
                <Plus size={13}/>{queueBusyKey === 'enqueue_overseas' ? '派发中…' : '派发海外刷流'}
              </Button>
              <Button type="button" size="xs" variant="outline"
                disabled={Boolean(queueBusyKey)}
                aria-expanded={customDispatchOpen}
                onClick={() => setCustomDispatchOpen(v => !v)}>
                自选补抓
              </Button>
              <Button type="button" size="xs" variant="outline"
                disabled={Boolean(queueBusyKey)}
                onClick={() => manageQueue(queue.paused ? 'resume' : 'pause')}>
                {queue.paused ? <><Play size={12}/>恢复接单</> : <><Pause size={12}/>暂停接单</>}
              </Button>
              {(queue.finishedCount > 0) && (
                <Button type="button" size="xs" variant="ghost"
                  disabled={Boolean(queueBusyKey)}
                  onClick={() => manageQueue('clearFinished')}>
                  <Trash2 size={12}/>清理已结束
                </Button>
              )}
            </div>
          </div>

          {customDispatchOpen && (
            <div className="ops-custom-dispatch">
              <div className="ops-custom-dispatch-row">
                <div className="ops-custom-plat-checks">
                  {['xiaohongshu', 'douyin', 'bilibili', 'x', 'tiktok', 'instagram'].map(key => {
                    const checked = dispatchPlats.includes(key)
                    return (
                      <label key={key} className={'ops-plat-check' + (checked ? ' is-checked' : '')}>
                        <input type="checkbox" checked={checked}
                          onChange={() => setDispatchPlats(cur => checked ? cur.filter(k => k !== key) : [...cur, key])}/>
                        <span>{PLATFORM_NAMES[key]}</span>
                      </label>
                    )
                  })}
                </div>
                <input type="text" className="ops-custom-kw-input"
                  placeholder="可选：临时指定关键词（逗号分隔，留空则用当前规则全部关键词）"
                  value={dispatchKeywords}
                  onChange={e => setDispatchKeywords(e.target.value)}/>
                <label className="ops-plat-check">
                  <input type="checkbox" checked={dispatchPrioritize}
                    onChange={e => setDispatchPrioritize(e.target.checked)}/>
                  <span>优先插队到第 1 位</span>
                </label>
                <Button type="button" size="xs"
                  disabled={Boolean(queueBusyKey) || dispatchPlats.length === 0}
                  onClick={() => enqueueTask('custom')}>
                  确认入队
                </Button>
              </div>
            </div>
          )}

          <div className="ops-queue-list">
            {queueTasks.length === 0 ? (
              <div className="ops-queue-empty">
                当前队列为空，Mac mini 将按定时浮动计划自动执行，也可点击右上角随时派发任务排队。
              </div>
            ) : queueTasks.slice(0, 12).map(task => {
              const meta = queueTaskStatusMeta(task)
              const platLabels = (task.platforms || []).map(p => PLATFORM_NAMES[p] || p).join(' / ')
              return (
                <div key={task.id} className={'ops-queue-item ' + meta.cls}>
                  <div className="ops-queue-item-main">
                    <div className="ops-queue-item-top">
                      <span className={'ops-queue-badge ' + meta.cls}>{meta.label}</span>
                      <strong>{task.title}</strong>
                      {platLabels && <small className="ops-queue-plat">{platLabels}</small>}
                      <small className="ops-queue-by">
                        {task.createdBy?.name || '系统'} · {formatMonitorTime(task.startedAt || task.createdAt)}
                      </small>
                    </div>
                    <div className="ops-queue-item-sub">
                      <span>{task.error || task.resultSummary || task.progress || '等待执行'}</span>
                      {Array.isArray(task.keywords) && task.keywords.length > 0 && (
                        <small>关键词：{task.keywords.slice(0, 4).join('、')}{task.keywords.length > 4 ? ` 等 ${task.keywords.length} 个` : ''}</small>
                      )}
                    </div>
                  </div>

                  <div className="ops-queue-item-btns">
                    {task.status === 'queued' && (task.queuePosition || 1) > 1 && (
                      <Button type="button" size="xs" variant="ghost"
                        disabled={Boolean(queueBusyKey)}
                        title="插队置顶到第 1 顺位"
                        onClick={() => manageQueue('prioritize', task.id)}>
                        <ArrowUp size={12}/>插队
                      </Button>
                    )}
                    {(task.status === 'queued' || task.status === 'running') && (
                      <Button type="button" size="xs" variant="ghost"
                        disabled={Boolean(queueBusyKey)}
                        onClick={() => manageQueue('cancel', task.id)}>
                        <X size={12}/>取消
                      </Button>
                    )}
                    {(task.status === 'failed' || task.status === 'canceled') && (
                      <Button type="button" size="xs" variant="outline"
                        disabled={Boolean(queueBusyKey)}
                        onClick={() => manageQueue('retry', task.id)}>
                        <RotateCcw size={12}/>重新排队
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </Card>

    <Card className="panel ops-monitor-runs-panel">
      <div className="panel-head ops-monitor-list-head">
        <div>
          <h2>运行记录与报错列表 <span className="count-tag">{visibleRuns.length}</span></h2>
          <p>记录每次定时或手动抓取的各平台发现/达标/入库/去重统计、筛选校验重试次数与异常原因（已自动脱敏）。</p>
        </div>
        <div className="ops-monitor-list-actions">
          <div className="tabs" role="tablist" aria-label="记录筛选">
            <button type="button" className={!onlyErrors ? 'active' : ''} aria-pressed={!onlyErrors}
              onClick={() => setOnlyErrors(false)}>
              全部记录（{runs.length}）
            </button>
            <button type="button" className={onlyErrors ? 'active' : ''} aria-pressed={onlyErrors}
              onClick={() => setOnlyErrors(true)}>
              仅看报错（{errorRunsCount}）
            </button>
          </div>
          {unresolvedCount > 0 && (
            <Button type="button" size="sm" variant="outline"
              disabled={Boolean(ackingId)}
              onClick={() => acknowledge({ all: true }, 'all')}>
              <CheckCheck size={14}/>全部标为已处理
            </Button>
          )}
        </div>
      </div>

      <div className="ops-runs-list">
        {loading ? (
          <div className="empty">正在读取监控记录…</div>
        ) : visibleRuns.length === 0 ? (
          <div className="empty">
            <ShieldCheck size={24}/>
            <p>{onlyErrors ? '当前没有报错记录' : '暂无抓取任务运行记录'}</p>
          </div>
        ) : visibleRuns.map(run => {
          const isUnresolved = run.hasError && !run.acknowledgedAt
          const stats = run.stats || {}
          const pResults = Array.isArray(run.platformResults) ? run.platformResults : []
          const reasons = Array.isArray(run.errorReasons) && run.errorReasons.length
            ? run.errorReasons
            : (run.errorSummary ? [run.errorSummary] : [])

          return <article key={run.runId} className={'ops-run-card' + (isUnresolved ? ' is-unresolved' : run.hasError ? ' is-acked-error' : '')}>
            <div className="ops-run-head">
              <div className="ops-run-meta">
                <span className={'ops-run-badge ' + (isUnresolved ? 'is-err' : run.hasError ? 'is-acked' : 'is-ok')}>
                  <i aria-hidden="true"/>
                  {isUnresolved ? `未处理 · ${statusLabel(run.status)}` : run.hasError ? `已处理 · ${statusLabel(run.status)}` : '运行正常'}
                </span>
                <span className="ops-run-trigger">{triggerLabel(run.triggerSource)}</span>
                <time className="ops-run-time numeric">{formatMonitorTime(run.finishedAt || run.startedAt)}</time>
                <code className="ops-run-id" title="任务运行唯一 ID">{run.runId}</code>
              </div>

              <div className="ops-run-actions">
                {isUnresolved ? (
                  <Button type="button" size="xs" variant="outline"
                    disabled={Boolean(ackingId)}
                    onClick={() => acknowledge({ runId: run.runId }, run.runId)}>
                    <Check size={13}/>
                    {ackingId === run.runId ? '处理中…' : '标为已处理'}
                  </Button>
                ) : run.acknowledgedAt ? (
                  <span className="ops-run-ack-info">
                    <Check size={12}/>
                    {run.acknowledgedBy?.name || '管理员'} 已于 {formatMonitorTime(run.acknowledgedAt)} 处理
                  </span>
                ) : null}
              </div>
            </div>

            <div className="ops-run-metrics numeric">
              <span>抓取发现 <b>{stats.found ?? 0}</b></span>
              <span>高赞达标 <b>{stats.aboveThreshold ?? 0}</b></span>
              <span>新增入库 <b>{stats.added ?? 0}</b></span>
              <span>跨源去重 <b>{stats.duplicates ?? 0}</b></span>
              {(stats.skipped > 0) && <span>本人/低赞过滤 <b>{stats.skipped}</b></span>}
              <span>筛选校验重试 <b>{stats.maxFilterVerifyAttempts ?? 0}/10</b></span>
            </div>

            {reasons.length > 0 && (
              <div className="ops-run-errors" role="status">
                {reasons.map((reason, idx) => (
                  <p key={idx}><AlertTriangle size={13}/><span>{reason}</span></p>
                ))}
              </div>
            )}

            {pResults.length > 0 && (
              <div className="ops-run-subrows">
                {pResults.map((row, idx) => {
                  const rowErr = row.status !== 'ok' || Boolean(row.error)
                  const pLabel = PLATFORM_NAMES[row.platform] || row.platform
                  return <div key={idx} className={'ops-subrow' + (rowErr ? ' is-err' : '')}>
                    <span className="ops-subrow-plat">{pLabel}</span>
                    {row.keyword && <span className="ops-subrow-kw">关键词：{row.keyword}</span>}
                    <span className={'ops-subrow-status ' + (rowErr ? 'is-err' : 'is-ok')}>{statusLabel(row.status)}</span>
                    <span className="numeric">抓取 {row.found ?? 0} · 达标 {row.aboveThreshold ?? 0}</span>
                    <span className="numeric">校验 {row.filterVerifyAttempts ?? 0}/10</span>
                    {row.error && <span className="ops-subrow-err">{row.error}</span>}
                  </div>
                })}
              </div>
            )}
          </article>
        })}
      </div>
    </Card>
    </>}

    {qrModal && (
      <div className="ops-qr-backdrop" role="dialog" aria-modal="true" aria-label={`远程隔空扫码 · ${qrModal.title}`}
        onClick={e => { if (e.target === e.currentTarget) closeAndBurnQrModal() }}>
        <div className="ops-qr-dialog">
          <div className="ops-qr-head">
            <div>
              <div className="ops-qr-title-row">
                <QrCode size={16}/>
                <strong>远程隔空扫码 · {qrModal.title}</strong>
                <code>{qrModal.slotBadge}</code>
              </div>
              <small className="ops-qr-burn-tag">
                内存暂存 · 用完即焚（不落盘存凭据，关闭弹窗或 3 分钟后自动销毁）
              </small>
            </div>
            <button type="button" className="ops-qr-close-btn" onClick={closeAndBurnQrModal} aria-label="关闭并销毁截图">
              <X size={16}/>
            </button>
          </div>

          <div className="ops-qr-body">
            {qrSnapshot?.available && qrSnapshot.imageDataUrl ? (
              <div className="ops-qr-preview-wrap">
                <img src={qrSnapshot.imageDataUrl} alt={`${qrModal.title} 远程登录截图`} className="ops-qr-image"/>
                <small className="ops-qr-time numeric">
                  实时画面截取于：{formatMonitorTime(qrSnapshot.capturedAt)} · 请用对应手机小号扫码确认后点击下方「我已扫码，立即核验」
                </small>
              </div>
            ) : (
              <div className="ops-qr-waiting">
                <RefreshCw size={22} className="spin"/>
                <strong>正在唤醒 Mac mini 对应浏览器槽位并截取二维码画面…</strong>
                <small>若 Mac mini 守护进程在线，约 2～5 秒自动回传画面；若二维码过期可点击左下角重新截取。</small>
              </div>
            )}

            {qrFeedback && (
              <div className={'ops-qr-feedback' + (qrFeedback.includes('核验通过') ? ' is-ok' : '')} role="status">
                {qrFeedback}
              </div>
            )}
          </div>

          <div className="ops-qr-foot">
            <Button type="button" size="sm" variant="outline"
              disabled={Boolean(cmdBusyKey) || qrVerifying}
              onClick={() => requestQrCapture(qrModal)}>
              <RefreshCw size={13} className={cmdBusyKey === `qr:${qrModal.platform}:${qrModal.slot}` ? 'spin' : ''}/>
              刷新二维码截图
            </Button>

            <div className="ops-qr-foot-right">
              <Button type="button" size="sm" variant="ghost"
                disabled={qrVerifying}
                onClick={closeAndBurnQrModal}>
                <Trash2 size={13}/>关闭并销毁截图
              </Button>
              <Button type="button" size="sm"
                disabled={qrVerifying}
                onClick={verifyScannedQrLogin}>
                <Check size={13}/>
                {qrVerifying ? '正在核验登录态…' : '我已扫码，立即核验'}
              </Button>
            </div>
          </div>
        </div>
      </div>
    )}
  </section>
}
