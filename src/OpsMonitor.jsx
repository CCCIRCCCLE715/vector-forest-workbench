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
  if (status === 'recovered') return '曾异常·已恢复'
  if (status === 'degraded') return '单号需验证'
  if (status === 'blocked') return '风控 / 需验证'
  if (status === 'filter_failed') return '筛选校验失败'
  if (status === 'empty_or_failed') return '空结果 / 校验异常'
  if (status === 'partial') return '部分平台报错'
  if (status === 'failed') return '执行报错'
  if (status === 'canceled_partial') return '已取消，部分入库'
  if (status === 'canceled') return '已取消'
  return '待首次运行'
}

function workerStatusMeta(worker) {
  const st = worker?.status || 'never_connected'
  const lamp = worker?.lamp || 'idle'
  if (st === 'online_busy') return { label: '在线 · 正在执行', lamp: 'is-blue' }
  if (st === 'online_idle') {
    if (lamp === 'red') return { label: '在线 · 账号需验证', lamp: 'is-red' }
    if (lamp === 'yellow') {
      const hasBlockedXhs = (worker?.xhsAccounts?.blockedCount || 0) > 0
      return { label: hasBlockedXhs ? '在线 · 单号需验证' : '在线 · 曾异常已恢复', lamp: 'is-yellow' }
    }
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
  if (cmd.status === 'succeeded') {
    if (cmd.command === 'verify_login' && cmd.verified === false) {
      return { label: '核验未登录', cls: 'is-canceled' }
    }
    return { label: '已执行', cls: 'is-ok' }
  }
  if (cmd.status === 'executing') return { label: '节点执行中…', cls: 'is-running' }
  if (cmd.status === 'pending') return { label: '等待 Mac mini 响应…', cls: 'is-queued' }
  if (cmd.status === 'expired') return { label: '响应超时', cls: 'is-canceled' }
  if (cmd.status === 'canceled') return { label: '已取消', cls: 'is-canceled' }
  return { label: '执行失败', cls: 'is-err' }
}

function formatSlotBadge(slot) {
  return slot === 'xhs-backup' ? '备用槽 · ego-lite-backup' : '默认槽 · ego lite'
}

export default function OpsMonitorWorkspace({ active = true, refreshAuth, onAlertCountChange, onWarningStateChange }) {
  const [snapshot, setSnapshot, refreshOnShow] = usePageState('opsMonitor', null)
  const data = snapshot ?? {
    revision: 0,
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
    bilibiliAccountAlert: null,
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
  useEffect(() => {
    if (snapshot !== null) setLoading(false)
  }, [snapshot])
  const [refreshing, setRefreshing] = useState(false)
  const [onlyErrors, setOnlyErrors] = useState(false)
  const [ackingId, setAckingId] = useState('')
  const [queueBusyKey, setQueueBusyKey] = useState('')
  const [cmdBusyKey, setCmdBusyKey] = useState('')
  const [cmdNotice, setCmdNotice] = useState('')
  const [cardCmdFeedback, setCardCmdFeedback] = useState({})
  const [qrCleanupNotice, setQrCleanupNotice] = useState('')
  const [qrModal, setQrModal] = useState(null)
  const [qrSnapshot, setQrSnapshot] = useState(null)
  const [qrImageDecoded, setQrImageDecoded] = useState(false)
  const [qrCaptureError, setQrCaptureError] = useState('')
  const [qrVerifying, setQrVerifying] = useState(false)
  const [qrFeedback, setQrFeedback] = useState('')
  const [customDispatchOpen, setCustomDispatchOpen] = useState(false)
  const [dispatchPlats, setDispatchPlats] = useState(['xiaohongshu', 'douyin', 'bilibili'])
  const [dispatchKeywords, setDispatchKeywords] = useState('')
  const [dispatchPrioritize, setDispatchPrioritize] = useState(false)
  const [error, setError] = useState('')

  const readVersion = useRef(0)
  const latestRevisionRef = useRef(Number(snapshot?.revision) || 0)
  const isVisibleRef = useRef(active)
  const fastPollTimers = useRef([])
  const qrSessionSeqRef = useRef(0)
  const qrAbortRef = useRef(null)
  const qrModalRef = useRef(null)
  const qrSnapshotRef = useRef(null)
  const qrCaptureErrorRef = useRef('')
  const qrAutoCloseTimerRef = useRef(null)
  const qrExpiryTimerRef = useRef(null)
  const qrDialogRef = useRef(null)
  const lastFocusElRef = useRef(null)
  const loadAbortRef = useRef(null)
  const latestWorkerBusyRef = useRef(false)
  const [qrWaitStage, setQrWaitStage] = useState('capturing')

  isVisibleRef.current = active
  qrModalRef.current = qrModal
  qrSnapshotRef.current = qrSnapshot
  qrCaptureErrorRef.current = qrCaptureError
  latestWorkerBusyRef.current = (data.worker?.status === 'online_busy') || ((data.queue?.runningCount || 0) > 0)

  function abortActiveQrRequests() {
    if (qrAbortRef.current) {
      try { qrAbortRef.current.abort() } catch {}
      qrAbortRef.current = null
    }
  }

  function abortInFlightMonitorLoad() {
    if (loadAbortRef.current) {
      try { loadAbortRef.current.abort() } catch {}
      loadAbortRef.current = null
    }
  }

  async function safeRefreshAuthBounded() {
    if (!refreshAuth) return
    await Promise.race([
      Promise.resolve().then(() => refreshAuth()),
      new Promise(r => setTimeout(r, 5000)),
    ]).catch(() => {})
  }

  async function fetchJsonWithDeadline(url, init, deadlineMs, parentSignal) {
    const remainingMs = deadlineMs - Date.now()
    if (remainingMs <= 0) throw new Error('DEADLINE_EXCEEDED')
    const ac = new AbortController()
    const onParentAbort = () => ac.abort()
    if (parentSignal) {
      if (parentSignal.aborted) throw new Error('SESSION_ABORTED')
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
    const timer = setTimeout(() => ac.abort(), Math.max(80, remainingMs))
    try {
      const res = await fetch(url, { ...init, signal: ac.signal })
      const rawText = await res.text()
      let json = null
      if (rawText) {
        try { json = JSON.parse(rawText) } catch { json = null }
      }
      return { res, json }
    } catch (err) {
      if (Date.now() >= deadlineMs) throw new Error('DEADLINE_EXCEEDED')
      throw err
    } finally {
      clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
    }
  }

  function clearFastPollTimers() {
    for (const t of fastPollTimers.current) clearTimeout(t)
    fastPollTimers.current = []
  }

  function applySnapshot(next) {
    if (!next || typeof next !== 'object') return false
    const rawRev = Number(next.revision)
    const hasPosRev = Number.isFinite(rawRev) && rawRev > 0
    if (latestRevisionRef.current > 0 && (!hasPosRev || rawRev < latestRevisionRef.current)) {
      return false
    }
    if (hasPosRev && rawRev > latestRevisionRef.current) {
      latestRevisionRef.current = rawRev
    }
    const normalized = pageResult('opsMonitor', next)
    setSnapshot(normalized)
    onAlertCountChange?.(normalized.unresolvedErrorCount || 0)
    onWarningStateChange?.(normalized.warningCount || 0, normalized.warningSummary || '')
    return true
  }

  async function load({ manual = false, silentError = false } = {}) {
    const version = ++readVersion.current
    abortInFlightMonitorLoad()
    const loadCtrl = new AbortController()
    loadAbortRef.current = loadCtrl
    if (manual) setRefreshing(true)
    try {
      const { res, json: parsedJson } = await fetchJsonWithDeadline(
        '/api/workbench?opsMonitor=1',
        {},
        Date.now() + 8000,
        loadCtrl.signal
      )
      const json = parsedJson || {}
      if (version !== readVersion.current || loadCtrl.signal.aborted) return
      if (res.status === 401) {
        await safeRefreshAuthBounded()
        return
      }
      if (!res.ok) throw new Error(json.error || '无法读取运维监控状态')
      applySnapshot(json)
      setError('')
    } catch (err) {
      if (loadCtrl.signal.aborted || version !== readVersion.current) return
      if (!silentError) {
        setError(err?.message === 'DEADLINE_EXCEEDED' ? '刷新运维监控数据超时，请稍后点击刷新重试' : (err?.message || '读取失败'))
      }
    } finally {
      if (loadAbortRef.current === loadCtrl) loadAbortRef.current = null
      if (manual) setRefreshing(false)
      if (version === readVersion.current) setLoading(false)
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
    const stop = watchRefresh(() => {
      if (isVisibleRef.current) load()
    }, 15000)
    const onRouteLeaveMonitor = () => {
      if (typeof window === 'undefined') return
      const hashPage = (window.location.hash || '').replace(/^#\/?/, '').split('/')[0]
      if (hashPage && hashPage !== 'monitor') {
        isVisibleRef.current = false
        clearFastPollTimers()
        if (qrModalRef.current) {
          void closeAndBurnQrModal({ closeRemoteTab: true, restoreFocus: false })
        }
      }
    }
    window.addEventListener('hashchange', onRouteLeaveMonitor)
    window.addEventListener('popstate', onRouteLeaveMonitor)
    return () => {
      window.removeEventListener('hashchange', onRouteLeaveMonitor)
      window.removeEventListener('popstate', onRouteLeaveMonitor)
      readVersion.current++
      clearFastPollTimers()
      abortInFlightMonitorLoad()
      abortActiveQrRequests()
      if (qrAutoCloseTimerRef.current) clearTimeout(qrAutoCloseTimerRef.current)
      if (qrExpiryTimerRef.current) clearTimeout(qrExpiryTimerRef.current)
      if (qrModalRef.current) {
        void burnServerQrWithRetry(qrModalRef.current, true)
      }
      stop()
    }
  }, [])

  // 独立到期硬定时器：无需等轮询返回，二维码满有效期瞬间立即清图并禁用核验 (P0-01)
  useEffect(() => {
    if (qrExpiryTimerRef.current) {
      clearTimeout(qrExpiryTimerRef.current)
      qrExpiryTimerRef.current = null
    }
    if (!qrSnapshot?.available || !qrSnapshot?.expiresAt) return undefined
    const expMs = Date.parse(qrSnapshot.expiresAt)
    if (!Number.isFinite(expMs)) return undefined
    const delayMs = Math.max(0, expMs - Date.now())
    qrExpiryTimerRef.current = setTimeout(() => {
      setQrSnapshot(null)
      qrSnapshotRef.current = null
      setQrImageDecoded(false)
      qrCaptureErrorRef.current = '该二维码临时截图已到期自动销毁，请点击「刷新二维码截图」获取新码'
      setQrCaptureError(qrCaptureErrorRef.current)
    }, delayMs)
    return () => {
      if (qrExpiryTimerRef.current) {
        clearTimeout(qrExpiryTimerRef.current)
        qrExpiryTimerRef.current = null
      }
    }
  }, [qrSnapshot?.commandId, qrSnapshot?.expiresAt, qrSnapshot?.available])

  // 离开运维监控页或切走「负载与账号控制」标签时，统一停止快速轮询并立即销毁内存扫码截图
  useEffect(() => {
    if (!active) {
      clearFastPollTimers()
      if (qrModalRef.current) {
        void closeAndBurnQrModal({ closeRemoteTab: true, restoreFocus: false })
      }
    }
  }, [active])

  useEffect(() => {
    if (activeTab !== 'node' && qrModalRef.current) {
      void closeAndBurnQrModal({ closeRemoteTab: true, restoreFocus: false })
    }
  }, [activeTab])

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
        await safeRefreshAuthBounded()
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
        await safeRefreshAuthBounded()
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
        await safeRefreshAuthBounded()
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
    clearFastPollTimers()
    if (!isVisibleRef.current || (typeof document !== 'undefined' && document.hidden)) return
    fastPollTimers.current = [1500, 3800, 7500].map(delay => setTimeout(() => {
      if (isVisibleRef.current && (typeof document === 'undefined' || !document.hidden)) {
        load()
      }
    }, delay))
  }

  function buildDispatchNoticeText(cmdTitle, deduplicated) {
    const wStatus = data.worker?.status || 'never_connected'
    const isBusy = wStatus === 'online_busy' || (data.queue?.runningCount || 0) > 0
    if (deduplicated) return `指令已在队列等待响应：${cmdTitle}（有效期 10 分钟）`
    if (wStatus === 'offline' || wStatus === 'never_connected') {
      return `指令已入队（${cmdTitle}）：当前 Mac mini 离线或未接入，指令保留 10 分钟（超时失效后可重新下发）`
    }
    if (isBusy) {
      return `指令已入队（${cmdTitle}）：Mac mini 正在执行抓取任务（只读刷新将实时响应，浏览器类操作在任务完成后且 10 分钟有效期内执行）`
    }
    return `已发送给 Mac mini：${cmdTitle}（节点空闲，约 1~3 秒内响应）`
  }

  async function sendControlCommand(input, busyKey, { silentNotice = false, deadlineMs = 0, signal = null } = {}) {
    if (cmdBusyKey) return null
    setCmdBusyKey(busyKey)
    setError('')
    if (!silentNotice) setCmdNotice('')
    try {
      readVersion.current++
      const effDeadline = deadlineMs > 0 ? deadlineMs : (Date.now() + 20_000)
      const { res, json: parsedJson } = await fetchJsonWithDeadline(
        '/api/workbench',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'ops.sendWorkerCommand', input }),
        },
        effDeadline,
        signal
      )
      const json = parsedJson || {}
      if (res.status === 401) {
        const authMsg = '登录会话已失效，请重新登录工作台后再试'
        if (isVisibleRef.current && !silentNotice) setError(authMsg)
        await safeRefreshAuthBounded()
        return { __dispatchError: authMsg, __unauthorized: true }
      }
      if (!res.ok) {
        const httpErr = new Error(json.error || '发送远程控制指令失败')
        httpErr.status = res.status
        httpErr.httpRejected = true
        throw httpErr
      }
      if (json.monitor && isVisibleRef.current) applySnapshot(json.monitor)
      const cmdTitle = json.command?.title || '远程指令'
      if (!silentNotice && isVisibleRef.current) {
        setCmdNotice(buildDispatchNoticeText(cmdTitle, json.deduplicated))
      }
      if (isVisibleRef.current) scheduleFastFollowupLoads()
      return json
    } catch (err) {
      if (signal?.aborted) return null
      const msg = err?.message === 'DEADLINE_EXCEEDED' ? '发送远程控制指令超时，请检查网络连接后重试' : (err?.message || '发送指令失败')
      if (isVisibleRef.current && !silentNotice) setError(msg)
      return { __dispatchError: msg, __status: err?.status || 0, __httpRejected: Boolean(err?.httpRejected) }
    } finally {
      setCmdBusyKey(cur => (cur === busyKey ? '' : cur))
    }
  }

  async function handleOpenPlatformOnNode(acc, busyOpenKey) {
    setCardCmdFeedback(cur => ({
      ...cur,
      [acc.id]: { tone: 'pending', text: '正在唤醒 Mac mini 对应浏览器窗口…' },
    }))
    const sent = await sendControlCommand(
      { command: 'open_platform', platform: acc.platform, slot: acc.slot },
      busyOpenKey
    )
    const cmdId = sent?.command?.id || ''
    if (!cmdId) {
      if (isVisibleRef.current) {
        setCardCmdFeedback(cur => ({
          ...cur,
          [acc.id]: { tone: 'err', text: sent?.__dispatchError || '发送打开窗口指令失败，请重试' },
        }))
      }
      return
    }
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline && isVisibleRef.current) {
      await new Promise(r => setTimeout(r, 900))
      if (!isVisibleRef.current) return
      try {
        const { res, json } = await fetchJsonWithDeadline(
          '/api/workbench?opsCommand=' + encodeURIComponent(cmdId),
          {},
          Math.min(deadline, Date.now() + 5000),
          null
        )
        if (!res.ok || !json?.command) continue
        const c = json.command
        if (c.status === 'pending' || c.status === 'executing') continue
        if (c.status === 'succeeded') {
          const okText = c.resultSummary || `已在 Mac mini 弹出 ${acc.title} 登录窗口`
          setCardCmdFeedback(cur => ({ ...cur, [acc.id]: { tone: 'ok', text: okText } }))
          setCmdNotice(okText)
          void load({ silentError: true })
        } else {
          const errText = c.error || 'Mac mini 打开浏览器窗口失败，请检查节点是否在线'
          setCardCmdFeedback(cur => ({ ...cur, [acc.id]: { tone: 'err', text: errText } }))
          setError(errText)
          void load({ silentError: true })
        }
        return
      } catch {}
    }
    if (isVisibleRef.current) {
      setCardCmdFeedback(cur => ({
        ...cur,
        [acc.id]: { tone: 'err', text: '等待 Mac mini 打开窗口回执超时，请检查节点在线状态' },
      }))
    }
  }

  async function burnServerQrWithRetry(modalTarget, closeRemoteTab = true, { burnOwnedSlot = false } = {}) {
    if (!modalTarget) return
    const payload = {
      action: 'ops.clearQrSnapshot',
      input: {
        platform: modalTarget.platform,
        slot: modalTarget.slot,
        ...(modalTarget.commandId ? { commandId: modalTarget.commandId } : {}),
        ...(modalTarget.qrSessionId ? { qrSessionId: modalTarget.qrSessionId } : {}),
        ...(burnOwnedSlot ? { burnOwnedSlot: true } : {}),
        closeRemoteTab: Boolean(closeRemoteTab),
      },
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { res } = await fetchJsonWithDeadline(
          '/api/workbench',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
          Date.now() + 8000,
          null
        )
        if (res.ok) return
        if (res.status === 401) {
          setQrCleanupNotice('登录会话已失效，服务端将在 3 分钟到期后自动销毁临时扫码截图')
          void safeRefreshAuthBounded()
          return
        }
      } catch {}
      if (attempt === 0) await new Promise(r => setTimeout(r, 600))
    }
    setQrCleanupNotice('清理远端临时扫码截图时网络波动，服务端将在到期后自动销毁')
  }

  async function requestQrCapture(acc, triggerEl = null) {
    const target = acc || qrModalRef.current
    if (!target) return
    if (triggerEl instanceof HTMLElement) {
      lastFocusElRef.current = triggerEl
    } else if (!qrModalRef.current && typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      lastFocusElRef.current = document.activeElement
    }

    if (qrAutoCloseTimerRef.current) {
      clearTimeout(qrAutoCloseTimerRef.current)
      qrAutoCloseTimerRef.current = null
    }
    abortActiveQrRequests()
    const sessionAbort = new AbortController()
    qrAbortRef.current = sessionAbort

    const prevModal = qrModalRef.current
    const mySeq = ++qrSessionSeqRef.current
    const qrSessionId = `qrs-${Date.now().toString(36)}-${mySeq}`

    // 每次打开或刷新先立即清空旧图片与解码标记，杜绝在等待新截图期间展示或误扫旧二维码
    setQrSnapshot(null)
    qrSnapshotRef.current = null
    setQrImageDecoded(false)
    setQrFeedback('')
    setQrCleanupNotice('')
    qrCaptureErrorRef.current = ''
    setQrCaptureError('')
    setQrVerifying(false)

    // 若是从另一个槽位切换过来，先销毁旧槽位全部己方会话
    if (prevModal && (prevModal.platform !== target.platform || prevModal.slot !== target.slot)) {
      void burnServerQrWithRetry(prevModal, true, { burnOwnedSlot: true })
    }

    const workerNowStatus = data.worker?.status || 'never_connected'
    const workerInitiallyBusy = workerNowStatus === 'online_busy' || (data.queue?.runningCount || 0) > 0
    setQrWaitStage(workerInitiallyBusy ? 'queued_busy' : (workerNowStatus === 'offline' || workerNowStatus === 'never_connected' ? 'queued_offline' : 'capturing'))

    const captureDeadline = Date.now() + 32_000
    const queueTtlDeadline = Date.now() + 10 * 60 * 1000
    setQrModal({
      sessionSeq: mySeq,
      qrSessionId,
      commandId: '',
      captureDeadline,
      queueTtlDeadline,
      workerInitiallyBusy,
      platform: target.platform,
      slot: target.slot,
      title: target.title,
      slotBadge: target.slotBadge,
    })

    const sent = await sendControlCommand(
      { command: 'capture_login_qr', platform: target.platform, slot: target.slot, qrSessionId },
      `qr:${target.platform}:${target.slot}`,
      { silentNotice: true, deadlineMs: captureDeadline, signal: sessionAbort.signal }
    )

    // 若在请求返回前用户已关闭弹窗或又发起了下一次刷新，立即按会话编号与指令编号作废销毁
    if (qrSessionSeqRef.current !== mySeq) {
      void burnServerQrWithRetry({
        platform: target.platform,
        slot: target.slot,
        ...(sent?.command?.id ? { commandId: sent.command.id } : {}),
        qrSessionId,
      }, true)
      return
    }

    if (!sent?.command?.id) {
      const errMsg = sent?.__dispatchError || '发送远程截图指令失败，请检查连接后点击「刷新二维码截图」重试'
      qrCaptureErrorRef.current = errMsg
      setQrCaptureError(errMsg)
      // P2-22 & P1-13：仅在网络超时/响应丢失（非明确 4xx/429 服务端拒绝）时按 qrSessionId 请求撤销，既防止在途请求滞后入队，又不在 429 时误发多余撤销
      if (!sent?.__unauthorized && !sent?.__httpRejected) {
        void burnServerQrWithRetry({
          platform: target.platform,
          slot: target.slot,
          qrSessionId,
        }, true)
      }
      return
    }

    setQrModal(cur => (cur && cur.sessionSeq === mySeq ? { ...cur, commandId: sent.command.id } : cur))
  }

  async function closeAndBurnQrModal({ closeRemoteTab = true, restoreFocus = true } = {}) {
    const current = qrModalRef.current
    qrSessionSeqRef.current++
    abortActiveQrRequests()
    if (qrAutoCloseTimerRef.current) {
      clearTimeout(qrAutoCloseTimerRef.current)
      qrAutoCloseTimerRef.current = null
    }
    if (qrExpiryTimerRef.current) {
      clearTimeout(qrExpiryTimerRef.current)
      qrExpiryTimerRef.current = null
    }
    setQrModal(null)
    qrModalRef.current = null
    setQrSnapshot(null)
    qrSnapshotRef.current = null
    setQrImageDecoded(false)
    qrCaptureErrorRef.current = ''
    setQrCaptureError('')
    setQrFeedback('')
    setQrVerifying(false)
    setCmdBusyKey(cur => (cur.startsWith('qr:') || cur.startsWith('verify:') ? '' : cur))

    if (restoreFocus && lastFocusElRef.current && typeof lastFocusElRef.current.focus === 'function') {
      const el = lastFocusElRef.current
      lastFocusElRef.current = null
      setTimeout(() => { try { el.focus() } catch {} }, 0)
    }

    if (current) {
      await burnServerQrWithRetry(current, closeRemoteTab, { burnOwnedSlot: true })
    }
  }

  async function verifyScannedQrLogin() {
    const currentModal = qrModalRef.current
    const currentSnap = qrSnapshotRef.current
    if (!currentModal || !currentModal.commandId || qrVerifying) return
    if (!currentSnap?.available || currentSnap.commandId !== currentModal.commandId || !qrImageDecoded) {
      setQrFeedback('请等待当前最新二维码画面加载并解码完成后再核验')
      return
    }
    const expMs = Date.parse(currentSnap.expiresAt || '')
    if (Number.isFinite(expMs) && Date.now() >= expMs) {
      setQrSnapshot(null)
      qrSnapshotRef.current = null
      setQrImageDecoded(false)
      setQrCaptureError('该二维码临时截图已到期自动销毁，请点击「刷新二维码截图」获取新码')
      return
    }

    const mySeq = currentModal.sessionSeq
    const sessionSignal = qrAbortRef.current?.signal
    const deadline = Date.now() + 22_000
    setQrVerifying(true)
    setQrFeedback('已通知 Mac mini 实时核验该槽位登录会话…')
    try {
      const sent = await sendControlCommand(
        {
          command: 'verify_login',
          platform: currentModal.platform,
          slot: currentModal.slot,
          captureCommandId: currentModal.commandId,
          ...(currentModal.qrSessionId ? { qrSessionId: currentModal.qrSessionId } : {}),
        },
        `verify:${currentModal.platform}:${currentModal.slot}`,
        { silentNotice: true, deadlineMs: deadline, signal: sessionSignal }
      )
      if (qrSessionSeqRef.current !== mySeq || sessionSignal?.aborted) return
      const verifyCmdId = sent?.command?.id || ''
      if (!verifyCmdId) {
        setQrFeedback(sent?.__dispatchError || '核验指令发送失败，请检查网络或刷新二维码后重试')
        return
      }

      let finished = false
      let hadNetworkError = false
      while (Date.now() < deadline && qrSessionSeqRef.current === mySeq && !sessionSignal?.aborted) {
        const waitSlice = Math.min(1100, Math.max(0, deadline - Date.now()))
        if (waitSlice <= 0) break
        await new Promise(r => setTimeout(r, waitSlice))
        if (qrSessionSeqRef.current !== mySeq || sessionSignal?.aborted || Date.now() >= deadline) break
        try {
          const { res, json } = await fetchJsonWithDeadline(
            '/api/workbench?opsCommand=' + encodeURIComponent(verifyCmdId),
            {},
            deadline,
            sessionSignal
          )
          if (qrSessionSeqRef.current !== mySeq || sessionSignal?.aborted) return
          if (res.status === 401) {
            setQrFeedback('登录会话已过期，请重新登录工作台后再试')
            await safeRefreshAuthBounded()
            return
          }
          if (!res.ok || !json?.command) {
            hadNetworkError = true
            continue
          }
          hadNetworkError = false
          const vCmd = json.command
          if (vCmd.status === 'pending' || vCmd.status === 'executing') {
            continue
          }
          finished = true
          if (vCmd.status === 'succeeded' && vCmd.verified === true) {
            // P1-08：先立即更新弹窗并释放按钮，再异步刷新监控面板，绝不因后续监控列表请求慢或超时卡死弹窗
            setQrVerifying(false)
            setQrSnapshot(null)
            qrSnapshotRef.current = null
            setQrImageDecoded(false)
            setQrFeedback('扫码核验通过！登录态已恢复正常，内存截图已自动销毁。')
            void load({ silentError: true })
            qrAutoCloseTimerRef.current = setTimeout(() => {
              if (qrSessionSeqRef.current === mySeq && isVisibleRef.current) {
                void closeAndBurnQrModal({ closeRemoteTab: false })
              }
            }, 900)
          } else {
            setQrFeedback(vCmd.error || vCmd.resultSummary || '暂未检测到目标槽位有效登录会话，请确认手机端已点确认登录')
          }
          break
        } catch (err) {
          if (sessionSignal?.aborted) return
          if (err?.message === 'DEADLINE_EXCEEDED' || Date.now() >= deadline) break
          hadNetworkError = true
        }
      }

      if (!finished && qrSessionSeqRef.current === mySeq && !sessionSignal?.aborted) {
        setQrFeedback(hadNetworkError
          ? '核验过程中网络连接异常或超时，请检查网络后重试'
          : '等待 Mac mini 核验响应超时（22 秒），请确认节点在线后重试')
      }
    } finally {
      if (qrSessionSeqRef.current === mySeq) {
        setQrVerifying(false)
      }
    }
  }

  // 弹窗初始焦点与 Tab 焦点环管理
  useEffect(() => {
    if (!qrModal) return undefined
    const dlg = qrDialogRef.current
    if (dlg) {
      const closeBtn = dlg.querySelector('.ops-qr-close-btn')
      if (closeBtn instanceof HTMLElement) closeBtn.focus()
    }
    const onKeyDown = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        void closeAndBurnQrModal()
        return
      }
      if (e.key === 'Tab' && qrDialogRef.current) {
        const focusables = Array.from(
          qrDialogRef.current.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])')
        )
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [Boolean(qrModal)])

  // 严格串行、带剩余截止中止且不重复下载整图/完整监控数据的二维码轮询循环 (P0-01 / P1-08)
  useEffect(() => {
    if (!qrModal || !qrModal.commandId || !active) return undefined
    const { sessionSeq, commandId, qrSessionId, platform, slot } = qrModal
    const sessionSignal = qrAbortRef.current?.signal
    let cancelled = false

    async function runLoop() {
      let execDeadline = qrModal.captureDeadline || (Date.now() + 32_000)
      const queueTtlDeadline = qrModal.queueTtlDeadline || (Date.now() + 10 * 60 * 1000)
      let hasSeenExecuting = false
      let stayQueuedForBusyWorker = Boolean(qrModal.workerInitiallyBusy)

      const abortAndBurnOnTimeout = msg => {
        qrCaptureErrorRef.current = msg
        setQrCaptureError(msg)
        void burnServerQrWithRetry({ platform, slot, commandId, qrSessionId }, true)
      }

      while (!cancelled && qrSessionSeqRef.current === sessionSeq && isVisibleRef.current && !sessionSignal?.aborted) {
        if (qrCaptureErrorRef.current) return
        const currentSnap = qrSnapshotRef.current
        // 1. 已有本次有效图片后：仅做极轻量 checkOnly=1 存活校验（一旦解码失败或到期，立即退出循环不重新取图 P1-08）
        if (currentSnap && currentSnap.commandId === commandId && currentSnap.available) {
          const expMs = Date.parse(currentSnap.expiresAt || '')
          if (Number.isFinite(expMs) && Date.now() >= expMs) {
            setQrSnapshot(null)
            qrSnapshotRef.current = null
            setQrImageDecoded(false)
            qrCaptureErrorRef.current = '该二维码临时截图已满 3 分钟自动销毁，请点击「刷新二维码截图」获取新码'
            setQrCaptureError(qrCaptureErrorRef.current)
            return
          }
          await new Promise(r => setTimeout(r, 3000))
          if (cancelled || qrSessionSeqRef.current !== sessionSeq || !isVisibleRef.current || sessionSignal?.aborted || qrCaptureErrorRef.current) return
          try {
            const checkQ = new URLSearchParams({
              opsQrSnapshot: '1',
              checkOnly: '1',
              platform,
              slot,
              commandId,
              qrSessionId,
            })
            const { res: chkRes, json: chkJson } = await fetchJsonWithDeadline('/api/workbench?' + checkQ.toString(), {}, Date.now() + 5000, sessionSignal)
            if (cancelled || qrSessionSeqRef.current !== sessionSeq || sessionSignal?.aborted) return
            if (chkRes.status === 401) {
              setQrSnapshot(null)
              qrSnapshotRef.current = null
              setQrImageDecoded(false)
              qrCaptureErrorRef.current = '登录会话已失效，请重新登录工作台'
              setQrCaptureError(qrCaptureErrorRef.current)
              await safeRefreshAuthBounded()
              return
            }
            if (chkRes.ok && chkJson && !chkJson.available) {
              setQrSnapshot(null)
              qrSnapshotRef.current = null
              setQrImageDecoded(false)
              qrCaptureErrorRef.current = '临时二维码截图已被销毁或失效，如需继续扫码请点击「刷新二维码截图」'
              setQrCaptureError(qrCaptureErrorRef.current)
              return
            }
          } catch {}
          continue
        }

        if (qrCaptureErrorRef.current) return
        const activeDeadline = (stayQueuedForBusyWorker && !hasSeenExecuting) ? queueTtlDeadline : execDeadline
        if (Date.now() >= activeDeadline) {
          abortAndBurnOnTimeout(
            stayQueuedForBusyWorker && !hasSeenExecuting
              ? '扫码排队等待已超过 10 分钟有效期，已自动撤销请求，请点击「刷新二维码截图」重试'
              : '等待 Mac mini 回传二维码截图超时（32 秒），已同步撤销本次请求，请检查节点在线后点击「刷新二维码截图」重试'
          )
          return
        }

        // 2. 尚未拿到本次图片时：单轮查询设 8 秒时限且不超过当前总截止时间
        const pollReqDeadline = Math.min(activeDeadline, Date.now() + 8000)
        try {
          const q = new URLSearchParams({
            opsQrSnapshot: '1',
            platform,
            slot,
            commandId,
            qrSessionId,
          })
          const [snapOut, cmdOut] = await Promise.all([
            fetchJsonWithDeadline('/api/workbench?' + q.toString(), {}, pollReqDeadline, sessionSignal),
            fetchJsonWithDeadline('/api/workbench?opsCommand=' + encodeURIComponent(commandId), {}, pollReqDeadline, sessionSignal),
          ])
          if (cancelled || qrSessionSeqRef.current !== sessionSeq || sessionSignal?.aborted || qrCaptureErrorRef.current) return
          if (snapOut.res.status === 401 || cmdOut.res.status === 401) {
            qrCaptureErrorRef.current = '登录会话已过期，请重新登录后重试'
            setQrCaptureError(qrCaptureErrorRef.current)
            await safeRefreshAuthBounded()
            return
          }
          const snapJson = snapOut.json
          const cmdJson = cmdOut.json

          if (snapOut.res.ok && snapJson?.available && snapJson.commandId === commandId && snapJson.imageDataUrl) {
            setQrWaitStage('capturing')
            setQrImageDecoded(false)
            setQrSnapshot(snapJson)
            qrSnapshotRef.current = snapJson
            qrCaptureErrorRef.current = ''
            setQrCaptureError('')
            continue
          }

          const cmdState = cmdJson?.command
          if (cmdState?.status === 'executing' && !hasSeenExecuting) {
            // P2-22：节点已结束前序抓取并实际认领截图指令，切换为「正在截取」状态并从认领时刻起算 32 秒执行时限
            hasSeenExecuting = true
            stayQueuedForBusyWorker = false
            execDeadline = Date.now() + 32_000
            setQrWaitStage('capturing')
          } else if (cmdState?.status === 'pending') {
            const liveBusy = Boolean(cmdJson?.workerBusy) || latestWorkerBusyRef.current
            if (liveBusy) {
              stayQueuedForBusyWorker = true
              setQrWaitStage('queued_busy')
            }
          }

          if (cmdState?.alreadyLoggedIn) {
            // P1-08：先更新弹窗与反馈、释放等待态，再后台异步刷新面板
            setQrFeedback(cmdState.resultSummary || '检测到该槽位已处于有效登录态，已自动恢复正常！')
            void load({ silentError: true })
            qrAutoCloseTimerRef.current = setTimeout(() => {
              if (qrSessionSeqRef.current === sessionSeq && isVisibleRef.current) {
                void closeAndBurnQrModal({ closeRemoteTab: false })
              }
            }, 900)
            return
          }
          if (cmdState && ['failed', 'expired', 'canceled'].includes(cmdState.status)) {
            setQrSnapshot(null)
            qrSnapshotRef.current = null
            setQrImageDecoded(false)
            qrCaptureErrorRef.current = cmdState.error || 'Mac mini 截取二维码画面失败，请点击「刷新二维码截图」重试'
            setQrCaptureError(qrCaptureErrorRef.current)
            return
          }
        } catch (err) {
          if (sessionSignal?.aborted) return
          const nextBoundary = (stayQueuedForBusyWorker && !hasSeenExecuting) ? queueTtlDeadline : execDeadline
          if (Date.now() >= nextBoundary) {
            abortAndBurnOnTimeout('等待 Mac mini 回传二维码截图超时（32 秒），已同步撤销本次请求，请点击「刷新二维码截图」重试')
            return
          }
        }

        const postBoundary = (stayQueuedForBusyWorker && !hasSeenExecuting) ? queueTtlDeadline : execDeadline
        if (Date.now() >= postBoundary) {
          abortAndBurnOnTimeout('等待 Mac mini 回传二维码截图超时（32 秒），已同步撤销本次请求，请点击「刷新二维码截图」重试')
          return
        }
        const pollGap = (stayQueuedForBusyWorker && !hasSeenExecuting) ? 1800 : 1200
        const sleepSlice = Math.min(pollGap, Math.max(50, postBoundary - Date.now()))
        await new Promise(r => setTimeout(r, sleepSlice))
      }
    }

    void runLoop()
    return () => { cancelled = true }
  }, [qrModal?.sessionSeq, qrModal?.commandId, active])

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
  const bilibiliAlert = data.bilibiliAccountAlert || data.worker?.bilibiliAccount || null
  const xAlert = data.xAccountAlert || data.worker?.xAccount || null
  const tiktokAlert = data.tiktokAccountAlert || data.worker?.tiktokAccount || null
  const instagramAlert = data.instagramAccountAlert || data.worker?.instagramAccount || null
  const singlePlatformAlerts = [
    { key: 'douyin', label: '抖音', alert: douyinAlert },
    { key: 'bilibili', label: 'B站', alert: bilibiliAlert },
    { key: 'x', label: 'X', alert: xAlert },
    { key: 'tiktok', label: 'TikTok', alert: tiktokAlert },
    { key: 'instagram', label: 'Instagram', alert: instagramAlert },
  ]
  const singlePlatformErrorAlerts = singlePlatformAlerts.filter(entry => entry.alert?.level === 'error')
  const singlePlatformWarningAlerts = singlePlatformAlerts.filter(entry => entry.alert?.level === 'warning' && entry.alert?.autoRecovered)
  const worker = data.worker || {}
  const workerMeta = workerStatusMeta(worker)
  const metrics = worker.systemMetrics || null
  const controlCommands = Array.isArray(data.controlCommands) ? data.controlCommands : []
  const queue = data.queue || { paused: false, runningCount: 0, queuedCount: 0, finishedCount: 0, tasks: [] }
  const queueTasks = Array.isArray(queue.tasks) ? queue.tasks : []
  const hbInterval = worker.heartbeatIntervalMinutes || data.config?.heartbeatIntervalMinutes || 60
  const hbJitter = worker.heartbeatJitterMinutes ?? data.config?.heartbeatJitterMinutes ?? 10

  const xhsSlot1 = xhsSlots.find(s => s.slot === 'default') || xhsSlots[0] || {
    slot: 'default', shortLabel: '1号', status: 'idle', statusText: '待检测', lamp: 'idle',
  }
  const xhsSlot2 = xhsSlots.find(s => s.slot === 'xhs-backup') || xhsSlots[1] || {
    slot: 'xhs-backup', shortLabel: '2号', status: 'idle', statusText: '待检测', lamp: 'idle',
  }

  const singleIdleText = alertObj => (alertObj?.pendingVerification ? '待核验' : '待检测')

  const buildXhsAccountCard = (slotObj, { id, slot, title, slotBadge, idleHint, blockedHint }) => {
    const isBlocked = slotObj.status === 'blocked'
    const isAutoRecovered = Boolean(slotObj.status === 'ok' && slotObj.autoRecovered)
    const lamp = isBlocked ? 'red' : isAutoRecovered ? 'yellow' : slotObj.status === 'ok' ? 'green' : 'idle'
    const statusText = isBlocked
      ? '需扫码验证'
      : isAutoRecovered
        ? '曾异常·已恢复'
        : slotObj.status === 'ok'
          ? '已登录正常'
          : (slotObj.pendingVerification ? '待核验' : '待检测')
    const hbTime = slotObj.lastCheckedAt || slotObj.lastSuccessAt
    const checkedSuffix = hbTime ? ` · 最近检测：${formatMonitorTime(hbTime)}` : ''
    const detail = isBlocked
      ? `${slotObj.keyword ? `在关键词「${slotObj.keyword}」触发验证，${blockedHint}` : `触发登录或安全验证，${blockedHint}`}${checkedSuffix}`
      : isAutoRecovered
        ? `曾触发验证，已于 ${formatMonitorTime(slotObj.recoveredAt || hbTime)} 自动复检恢复正常（当前可用）${checkedSuffix}`
        : slotObj.pendingVerification
          ? `已提交恢复申请，等待 Mac mini 实时核验该槽位会话${checkedSuffix}`
          : (hbTime ? `最近心跳：${formatMonitorTime(hbTime)}` : idleHint)
    return {
      id,
      platform: 'xiaohongshu',
      slot,
      title,
      slotBadge,
      lamp,
      statusText,
      detail,
      isBlocked,
      isAutoRecovered,
      onRecover: () => manageQueue('resetXhsSlot', '', { slot }),
      onAckRecovered: () => manageQueue('ackRecoveredAccount', '', { platform: 'xiaohongshu', slot }),
    }
  }

  const buildSingleAccountCard = (platform, title, alertObj, { blockedFallback, idleFallback }) => {
    const isBlocked = alertObj?.status === 'blocked'
    const isAutoRecovered = Boolean(alertObj?.status === 'ok' && alertObj?.autoRecovered)
    const slot = alertObj?.slot || 'default'
    return {
      id: `${platform}:default`,
      platform,
      slot,
      title,
      slotBadge: formatSlotBadge(slot),
      lamp: alertObj?.lamp || 'idle',
      statusText: isBlocked
        ? '未登录 / 需验证'
        : isAutoRecovered
          ? '曾异常·已恢复'
          : alertObj?.status === 'ok'
            ? '已登录正常'
            : singleIdleText(alertObj),
      detail: (() => {
        const checkedSuffix = alertObj?.lastCheckedAt ? ` · 最近检测：${formatMonitorTime(alertObj.lastCheckedAt)}` : ''
        if (isBlocked) return `${alertObj.reason || blockedFallback}${checkedSuffix}`
        if (isAutoRecovered) return `曾触发验证，已于 ${formatMonitorTime(alertObj.recoveredAt || alertObj.lastCheckedAt)} 自动复检恢复正常（当前可用）${checkedSuffix}`
        if (alertObj?.pendingVerification) return `已提交恢复申请，等待 Mac mini 实时核验登录态${checkedSuffix}`
        return alertObj?.lastCheckedAt ? `最近心跳：${formatMonitorTime(alertObj.lastCheckedAt)}` : idleFallback
      })(),
      isBlocked,
      isAutoRecovered,
      onRecover: () => manageQueue('resetPlatformAccount', '', { platform, slot }),
      onAckRecovered: () => manageQueue('ackRecoveredAccount', '', { platform, slot }),
    }
  }

  const accountMatrix = [
    buildXhsAccountCard(xhsSlot1, {
      id: 'xiaohongshu:default',
      slot: 'default',
      title: '小红书 · 小号 1',
      slotBadge: '默认槽 · ego lite',
      idleHint: '独立默认槽浏览器会话',
      blockedHint: '请点下方打开窗口扫码',
    }),
    buildXhsAccountCard(xhsSlot2, {
      id: 'xiaohongshu:xhs-backup',
      slot: 'xhs-backup',
      title: '小红书 · 小号 2',
      slotBadge: '备用槽 · ego-lite-backup',
      idleHint: '独立备用槽浏览器会话（防串号隔离）',
      blockedHint: '请点下方打开备用槽扫码',
    }),
    buildSingleAccountCard('douyin', '抖音（飞翔的海燕）', douyinAlert, {
      blockedFallback: '未检测到有效抖音会话或触发验证码',
      idleFallback: '随心跳只读校验本地会话',
    }),
    buildSingleAccountCard('bilibili', 'B站（哔哩哔哩）', bilibiliAlert, {
      blockedFallback: '未检测到有效 B站会话，请扫码恢复',
      idleFallback: '随心跳只读校验本地会话',
    }),
    buildSingleAccountCard('x', 'X (Twitter)', xAlert, {
      blockedFallback: '未检测到有效 X 会话，请打开窗口登录',
      idleFallback: '海外周高赞搜索与自动书签账号',
    }),
    buildSingleAccountCard('tiktok', 'TikTok', tiktokAlert, {
      blockedFallback: '触发滑块或登录失效，请打开窗口处理',
      idleFallback: '海外 For You 慢速刷流与收藏账号',
    }),
    buildSingleAccountCard('instagram', 'Instagram', instagramAlert, {
      blockedFallback: '未检测到有效 Instagram 会话，请打开窗口登录',
      idleFallback: '海外 Reels 慢速刷流与收藏账号',
    }),
  ]

  const blockedAccountsCount = accountMatrix.filter(a => a.lamp === 'red').length
  const yellowAccountsCount = accountMatrix.filter(a => a.lamp === 'yellow').length
  const hasSevereAccountError = worker.status === 'offline' || worker.lamp === 'red' || metrics?.lamp === 'red'
  const hasWarnAccount = worker.lamp === 'yellow' || blockedAccountsCount > 0 || yellowAccountsCount > 0 || metrics?.lamp === 'yellow'
  const nodeTabLamp = hasSevereAccountError
    ? 'is-red'
    : hasWarnAccount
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
            {metrics.nasStatus === 'timeout'
              ? ' · 素材盘访问超时'
              : metrics.nasStatus === 'access_error'
                ? ' · 素材盘读取受限'
                : metrics.nasMounted === false
                  ? ' · 素材盘未挂载'
                  : ''}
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
    {qrCleanupNotice && (
      <div className="ops-cmd-notice" role="alert">
        <span>{qrCleanupNotice}</span>
        <button type="button" onClick={() => setQrCleanupNotice('')} aria-label="关闭清理提示"><X size={13}/></button>
      </div>
    )}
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
                  {typeof metrics?.cpuPercent === 'number' ? `${metrics.cpuPercent}%` : '待采集'}
                </strong>
              </div>
              <div className="ops-metric-bar-track">
                <div className={'ops-metric-bar-fill ' + metricBarTone(metrics?.cpuPercent, 70, 85)}
                  style={{ width: `${typeof metrics?.cpuPercent === 'number' ? Math.max(4, Math.min(100, metrics.cpuPercent)) : 0}%` }}/>
              </div>
              <small className="numeric">
                {metrics && (metrics.loadAvg1m !== null || metrics.cpuPercent !== null)
                  ? `1m / 5m 均值：${metrics.loadAvg1m ?? '--'} / ${metrics.loadAvg5m ?? '--'}${metrics.cpuCores ? `（${metrics.cpuCores} 核）` : ''}`
                  : '等待 Mac mini 上报实时 CPU 负载'}
              </small>
            </div>

            <div className="ops-metric-card">
              <div className="ops-metric-top">
                <span><Activity size={14}/> 物理内存与浏览器</span>
                <strong className="numeric">
                  {typeof metrics?.memPercent === 'number' ? `${metrics.memPercent}%` : '待采集'}
                </strong>
              </div>
              <div className="ops-metric-bar-track">
                <div className={'ops-metric-bar-fill ' + metricBarTone(metrics?.memPercent, 78, 88)}
                  style={{ width: `${typeof metrics?.memPercent === 'number' ? Math.max(4, Math.min(100, metrics.memPercent)) : 0}%` }}/>
              </div>
              <small className="numeric">
                {typeof metrics?.memUsedGb === 'number' && metrics?.memTotalGb
                  ? `已用 ${metrics.memUsedGb} / ${metrics.memTotalGb} GB · Ego Lite ${metrics.egoProcessCount ?? '--'} 进程 (${metrics.egoMemMb ?? '--'} MB)`
                  : '等待 Mac mini 上报内存与浏览器进程占用'}
              </small>
            </div>

            <div className="ops-metric-card">
              <div className="ops-metric-top">
                <span><HardDrive size={14}/> 本机磁盘空间</span>
                <strong className="numeric">
                  {typeof metrics?.diskFreeGb === 'number' ? `剩 ${metrics.diskFreeGb} GB` : '待采集'}
                </strong>
              </div>
              <div className="ops-metric-bar-track">
                <div className={'ops-metric-bar-fill ' + metricBarTone(metrics?.diskUsedPercent, 80, 92)}
                  style={{ width: `${typeof metrics?.diskUsedPercent === 'number' ? Math.max(4, Math.min(100, metrics.diskUsedPercent)) : 0}%` }}/>
              </div>
              <small className="numeric">
                {metrics?.diskTotalGb
                  ? `总容量 ${metrics.diskTotalGb} GB · 已用 ${metrics.diskUsedPercent ?? '--'}%`
                  : '等待 Mac mini 上报系统盘空间'}
              </small>
            </div>

            <div className={'ops-metric-card' + ((metrics?.nasMounted === false || metrics?.nasStatus === 'timeout' || metrics?.nasStatus === 'access_error') ? ' is-warn' : '')}>
              <div className="ops-metric-top">
                <span><Monitor size={14}/> 外接素材盘 ({metrics?.nasName || 'SANDISK ELE'})</span>
                <strong className={'ops-nas-badge ' + (metrics?.nasMounted === true ? 'is-ok' : (metrics?.nasMounted === false || metrics?.nasStatus === 'timeout' || metrics?.nasStatus === 'access_error') ? 'is-warn' : 'is-idle')}>
                  {metrics?.nasStatus === 'timeout'
                    ? '访问超时'
                    : metrics?.nasStatus === 'access_error'
                      ? '读取受限'
                      : metrics?.nasMounted === true
                        ? '已挂载'
                        : metrics?.nasMounted === false
                          ? '未挂载'
                          : '待采集'}
                </strong>
              </div>
              <div className="ops-metric-bar-track">
                <div className={'ops-metric-bar-fill ' + (metrics?.nasMounted === true ? 'is-green' : (metrics?.nasMounted === false || metrics?.nasStatus === 'timeout' || metrics?.nasStatus === 'access_error') ? 'is-yellow' : 'is-idle')}
                  style={{
                    width: metrics?.nasMounted === true && metrics?.nasTotalGb && typeof metrics?.nasFreeGb === 'number'
                      ? `${Math.max(4, Math.min(100, Math.round(((metrics.nasTotalGb - metrics.nasFreeGb) / metrics.nasTotalGb) * 100)))}%`
                      : '0%',
                  }}/>
              </div>
              <small className="numeric">
                {metrics?.nasStatus === 'timeout'
                  ? '外接盘响应超时，已隔离保护主循环，请检查硬盘连接'
                  : metrics?.nasStatus === 'access_error'
                    ? '外接盘权限或容量读取受限，请检查磁盘挂载权限'
                    : metrics?.nasMounted === true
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
              const lampCls = acc.lamp === 'red' ? 'is-red' : acc.lamp === 'yellow' ? 'is-yellow' : acc.lamp === 'green' ? 'is-green' : 'is-idle'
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
                      onClick={e => requestQrCapture(acc, e.currentTarget)}>
                      <QrCode size={12}/>
                      {cmdBusyKey === `qr:${acc.platform}:${acc.slot}` ? '截图中…' : '隔空扫码'}
                    </Button>

                    <Button type="button" size="xs"
                      variant="outline"
                      disabled={Boolean(cmdBusyKey)}
                      onClick={() => handleOpenPlatformOnNode(acc, busyOpenKey)}>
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

                    {acc.isAutoRecovered && acc.onAckRecovered && (
                      <Button type="button" size="xs" variant="ghost"
                        disabled={Boolean(queueBusyKey)}
                        onClick={acc.onAckRecovered}>
                        <Check size={12}/>确认恢复绿灯
                      </Button>
                    )}
                  </div>

                  {cardCmdFeedback[acc.id]?.text && (
                    <small
                      role="status"
                      style={{
                        display: 'block',
                        marginTop: '6px',
                        lineHeight: 1.4,
                        wordBreak: 'break-word',
                        color: cardCmdFeedback[acc.id].tone === 'err'
                          ? '#dc2626'
                          : cardCmdFeedback[acc.id].tone === 'ok'
                            ? '#15803d'
                            : 'var(--muted-foreground, #64748b)',
                      }}>
                      {cardCmdFeedback[acc.id].text}
                    </small>
                  )}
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

    {singlePlatformWarningAlerts.map(({ key, label, alert }) => (
      <div key={`warn-${key}`} className="ops-overdue-banner is-warning" role="status">
        <div className="ops-overdue-main">
          <AlertTriangle size={17}/>
          <div>
            <strong>{alert.message}</strong>
            <small>
              {label} 曾触发验证，节点已于 {formatMonitorTime(alert.recoveredAt || alert.lastCheckedAt)} 自动复检确认恢复正常；点击右侧确认后即可恢复绿灯。
            </small>
          </div>
        </div>
        <Button type="button" size="xs" variant="outline"
          disabled={Boolean(queueBusyKey)}
          onClick={() => manageQueue('ackRecoveredAccount', '', { platform: key, slot: alert.slot || 'default' })}>
          已知悉，恢复绿灯
        </Button>
      </div>
    ))}

    {xhsAlert?.level === 'warning' && (
      <div className="ops-overdue-banner is-warning" role="status">
        <div className="ops-overdue-main">
          <AlertTriangle size={17}/>
          <div>
            <strong>{xhsAlert.message}</strong>
            <small>
              {xhsAlert.autoRecoveredOnly
                ? '曾经触发过验证的小号已通过 Mac mini 自动复检恢复可用，当前以黄灯标记提醒，确认知悉后可恢复绿灯。'
                : '侧边栏已亮黄点提醒；可在空闲时打开 Mac mini 对应 Ego Lite 小号窗口扫码恢复，不影响当前自动抓取。'}
            </small>
          </div>
        </div>
        {xhsAlert.autoRecoveredOnly ? (
          <Button type="button" size="xs" variant="outline"
            disabled={Boolean(queueBusyKey)}
            onClick={() => manageQueue('ackRecoveredAccount', '', { platform: 'xiaohongshu', slot: 'all' })}>
            已知悉，恢复绿灯
          </Button>
        ) : (
          <Button type="button" size="xs" variant="outline"
            disabled={Boolean(queueBusyKey)}
            onClick={() => {
              const blockedSlots = xhsSlots.filter(s => s.status === 'blocked').map(s => s.slot)
              const targetSlot = blockedSlots.length === 1 ? blockedSlots[0] : 'all'
              manageQueue('resetXhsSlot', '', { slot: targetSlot })
            }}>
            已扫码恢复小号
          </Button>
        )}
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
                  小红书 {xhsAlert?.summary || '1号待检测 / 2号待检测'}
                </strong>
              </div>
              <div className="ops-xhs-slots-grid">
                {xhsSlots.map(slot => {
                  const slotLamp = slot.status === 'blocked'
                    ? 'is-red'
                    : (slot.status === 'ok' && slot.autoRecovered)
                      ? 'is-yellow'
                      : slot.status === 'ok'
                        ? 'is-green'
                        : 'is-idle'
                  const hbTs = slot.lastCheckedAt || slot.lastSuccessAt
                  return (
                    <div key={slot.slot} className={'ops-xhs-slot-pill ' + slotLamp}>
                      <div className="ops-xhs-slot-top">
                        <i className={'ops-lamp-dot ' + slotLamp} aria-hidden="true"/>
                        <strong>小红书{slot.shortLabel}</strong>
                        <span>{slot.statusText}</span>
                      </div>
                      {slot.status === 'blocked' ? (
                        <>
                          <div className="ops-xhs-slot-sub">
                            <small>{slot.keyword ? `于「${slot.keyword}」触发验证` : '需扫码验证'}</small>
                            <button type="button" className="ops-xhs-recover-link"
                              disabled={Boolean(queueBusyKey)}
                              onClick={() => manageQueue('resetXhsSlot', '', { slot: slot.slot })}>
                              已恢复
                            </button>
                          </div>
                          {hbTs && <small className="ops-xhs-slot-time numeric">最近检测：{formatMonitorTime(hbTs)}</small>}
                        </>
                      ) : slot.pendingVerification ? (
                        <small className="ops-xhs-slot-time numeric">
                          等待节点实时核验{hbTs ? ` · 最近检测：${formatMonitorTime(hbTs)}` : ''}
                        </small>
                      ) : slot.autoRecovered ? (
                        <>
                          <div className="ops-xhs-slot-sub">
                            <small className="numeric">已自动恢复：{formatMonitorTime(slot.recoveredAt || hbTs)}</small>
                            <button type="button" className="ops-xhs-recover-link"
                              disabled={Boolean(queueBusyKey)}
                              onClick={() => manageQueue('ackRecoveredAccount', '', { platform: 'xiaohongshu', slot: slot.slot })}>
                              确认绿灯
                            </button>
                          </div>
                          {hbTs && <small className="ops-xhs-slot-time numeric">最近检测：{formatMonitorTime(hbTs)}</small>}
                        </>
                      ) : hbTs ? (
                        <small className="ops-xhs-slot-time numeric">心跳正常：{formatMonitorTime(hbTs)}</small>
                      ) : (
                        <small className="ops-xhs-slot-time">独立实例待检测</small>
                      )}
                    </div>
                  )
                })}

                {[
                  { key: 'douyin', title: '抖音小号', alert: douyinAlert },
                  { key: 'bilibili', title: 'B站通道', alert: bilibiliAlert },
                  { key: 'x', title: 'X (Twitter)', alert: xAlert },
                  { key: 'tiktok', title: 'TikTok', alert: tiktokAlert },
                  { key: 'instagram', title: 'Instagram', alert: instagramAlert },
                ].map(({ key, title, alert, readOnly }) => {
                  const cls = alert?.lamp === 'red'
                    ? 'is-red'
                    : alert?.lamp === 'yellow'
                      ? 'is-yellow'
                      : alert?.lamp === 'green'
                        ? 'is-green'
                        : 'is-idle'
                  return (
                    <div key={key} className={'ops-xhs-slot-pill ' + cls}>
                      <div className="ops-xhs-slot-top">
                        <i className={'ops-lamp-dot ' + cls} aria-hidden="true"/>
                        <strong>{title}</strong>
                        <span>{alert?.summary || '待检测'}</span>
                      </div>
                      {!readOnly && alert?.status === 'blocked' ? (
                        <>
                          <div className="ops-xhs-slot-sub">
                            <small>{alert.reason || '需确认登录态'}</small>
                            <button type="button" className="ops-xhs-recover-link"
                              disabled={Boolean(queueBusyKey)}
                              onClick={() => manageQueue('resetPlatformAccount', '', { platform: key })}>
                              已恢复
                            </button>
                          </div>
                          {alert?.lastCheckedAt && <small className="ops-xhs-slot-time numeric">最近检测：{formatMonitorTime(alert.lastCheckedAt)}</small>}
                        </>
                      ) : alert?.pendingVerification ? (
                        <small className="ops-xhs-slot-time numeric">
                          等待节点实时核验{alert?.lastCheckedAt ? ` · 最近检测：${formatMonitorTime(alert.lastCheckedAt)}` : ''}
                        </small>
                      ) : !readOnly && alert?.autoRecovered ? (
                        <>
                          <div className="ops-xhs-slot-sub">
                            <small className="numeric">已自动恢复：{formatMonitorTime(alert.recoveredAt || alert.lastCheckedAt)}</small>
                            <button type="button" className="ops-xhs-recover-link"
                              disabled={Boolean(queueBusyKey)}
                              onClick={() => manageQueue('ackRecoveredAccount', '', { platform: key, slot: alert.slot || 'default' })}>
                              确认绿灯
                            </button>
                          </div>
                          {alert?.lastCheckedAt && <small className="ops-xhs-slot-time numeric">最近检测：{formatMonitorTime(alert.lastCheckedAt)}</small>}
                        </>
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

          const isCanceledRun = !run.hasError && (run.status === 'canceled_partial' || run.status === 'canceled')
          return <article key={run.runId} className={'ops-run-card' + (isUnresolved ? ' is-unresolved' : run.hasError ? ' is-acked-error' : '')}>
            <div className="ops-run-head">
              <div className="ops-run-meta">
                <span className={'ops-run-badge ' + (isUnresolved ? 'is-err' : (run.hasError || isCanceledRun) ? 'is-acked' : 'is-ok')}>
                  <i aria-hidden="true"/>
                  {isUnresolved ? `未处理 · ${statusLabel(run.status)}` : run.hasError ? `已处理 · ${statusLabel(run.status)}` : isCanceledRun ? statusLabel(run.status) : '运行正常'}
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
              <span>{stats.cumulativeAdded > (stats.added ?? 0)
                ? <>本次新增 <b>{stats.added ?? 0}</b>（累计入库 <b>{stats.cumulativeAdded}</b>）</>
                : <>新增入库 <b>{stats.added ?? 0}</b></>}
              </span>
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

    {active && qrModal && (
      <div className="ops-qr-backdrop" role="dialog" aria-modal="true" aria-label={`远程隔空扫码 · ${qrModal.title}`}
        onClick={e => { if (e.target === e.currentTarget) void closeAndBurnQrModal() }}>
        <div className="ops-qr-dialog" ref={qrDialogRef}>
          <div className="ops-qr-head">
            <div className="ops-qr-head-main">
              <div className="ops-qr-title-row">
                <QrCode size={16}/>
                <strong>远程隔空扫码 · {qrModal.title}</strong>
                <code>{qrModal.slotBadge}</code>
              </div>
              <small className="ops-qr-burn-tag">
                纯内存截取与暂存 · 用完即焚（全程 0 临时文件落盘，关闭弹窗或 3 分钟到期立即销毁）
              </small>
            </div>
            <button type="button" className="ops-qr-close-btn" onClick={() => void closeAndBurnQrModal()} aria-label="关闭并销毁截图">
              <X size={16}/>
            </button>
          </div>

          <div className="ops-qr-body">
            {qrSnapshot?.available && qrSnapshot.commandId === qrModal.commandId && qrSnapshot.imageDataUrl ? (
              <div className="ops-qr-preview-wrap">
                <img
                  src={qrSnapshot.imageDataUrl}
                  alt={`${qrModal.title} 远程登录截图`}
                  className="ops-qr-image"
                  onLoad={e => {
                    const valid = e.currentTarget.naturalWidth > 0 && e.currentTarget.naturalHeight > 0
                    setQrImageDecoded(valid)
                    if (!valid) {
                      setQrSnapshot(null)
                      qrSnapshotRef.current = null
                      qrCaptureErrorRef.current = '远程二维码截图尺寸异常，请点击「刷新二维码截图」重试'
                      setQrCaptureError(qrCaptureErrorRef.current)
                    }
                  }}
                  onError={() => {
                    setQrImageDecoded(false)
                    setQrSnapshot(null)
                    qrSnapshotRef.current = null
                    qrCaptureErrorRef.current = '远程二维码图片解码失败，请点击「刷新二维码截图」重试'
                    setQrCaptureError(qrCaptureErrorRef.current)
                  }}
                />
                <small className="ops-qr-time numeric">
                  实时画面截取于：{formatMonitorTime(qrSnapshot.capturedAt)} · 手机扫码确认登录后点击下方「我已扫码，立即核验」
                </small>
              </div>
            ) : qrCaptureError ? (
              <div className="ops-qr-waiting is-error" role="alert">
                <AlertTriangle size={22}/>
                <strong>{qrCaptureError}</strong>
                <small>点击左下角「刷新二维码截图」可重新向 Mac mini 请求实时画面。</small>
              </div>
            ) : qrFeedback ? null : (
              <div className="ops-qr-waiting">
                <RefreshCw size={22} className="spin"/>
                {qrWaitStage === 'queued_busy' ? (
                  <>
                    <strong>Mac mini 正在执行抓取任务，本次扫码请求已入队等待…</strong>
                    <small>指令在队列保留 10 分钟；当前抓取完成后节点将自动认领并在 32 秒内回传二维码画面，也可随时关闭取消。</small>
                  </>
                ) : qrWaitStage === 'queued_offline' ? (
                  <>
                    <strong>Mac mini 当前离线或未连接，扫码请求等待节点响应中…</strong>
                    <small>若 32 秒内节点未上线认领将自动终止并撤销本次请求（队列保留上限 10 分钟）。</small>
                  </>
                ) : (
                  <>
                    <strong>正在唤醒 Mac mini 对应浏览器槽位并纯内存截取画面…</strong>
                    <small>Mac mini 节点空闲认领后约 2～5 秒自动回传画面（单次截取最长等待 32 秒）。</small>
                  </>
                )}
              </div>
            )}

            {qrFeedback && (
              <div className={'ops-qr-feedback' + (qrFeedback.includes('核验通过') || qrFeedback.includes('恢复正常') ? ' is-ok' : '')} role="status">
                {qrFeedback}
              </div>
            )}
          </div>

          <div className="ops-qr-foot">
            <Button type="button" size="sm" variant="outline"
              disabled={Boolean(cmdBusyKey) || qrVerifying}
              onClick={() => void requestQrCapture(qrModal)}>
              <RefreshCw size={13} className={cmdBusyKey === `qr:${qrModal.platform}:${qrModal.slot}` ? 'spin' : ''}/>
              刷新二维码截图
            </Button>

            <div className="ops-qr-foot-right">
              <Button type="button" size="sm" variant="ghost"
                disabled={qrVerifying}
                onClick={() => void closeAndBurnQrModal()}>
                <Trash2 size={13}/>关闭并销毁截图
              </Button>
              <Button type="button" size="sm"
                disabled={qrVerifying || !qrImageDecoded || !qrSnapshot?.available || qrSnapshot.commandId !== qrModal.commandId}
                title={(!qrImageDecoded || !qrSnapshot?.available || qrSnapshot.commandId !== qrModal.commandId)
                  ? '请等待本次实时二维码画面加载并解码完成后再执行核验'
                  : '实时校验 Mac mini 目标槽位会话是否已登录成功'}
                onClick={() => void verifyScannedQrLogin()}>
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
