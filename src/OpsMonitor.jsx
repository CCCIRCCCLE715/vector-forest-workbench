import React, { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  AlertTriangle, ArrowUp, Check, CheckCheck, ChevronRight, Database, ExternalLink,
  Pause, Play, Plus, QrCode, RefreshCw, RotateCcw, Trash2, X, Zap,
} from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { useAccount, usePageState } from './Account.jsx'
import {
  buildAccountHistory, formatOpsTime, inferSlotFromLegacyText, inferXhsSlotFromLegacyText,
  mergeMonotonicWeeklyConfig, pageResult, resolvePlatformRowSlot,
  resolvePlatformRowSlotTargets, resolveXhsRowSlot,
} from './page-data.js'
import { watchRefresh } from './background-refresh.js'
import WeeklyHotConfigPanel from './WeeklyHotConfigPanel.jsx'
import './ops-monitor.css'

const PLATFORM_NAMES = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  bilibili: 'B站',
  x: 'X',
  tiktok: 'TikTok',
  instagram: 'Instagram',
}

function formatMonitorTime(iso, short = false) {
  return formatOpsTime(iso, short)
}

function statusLabel(status) {
  if (status === 'ok') return '正常'
  if (status === 'recovered') return '曾异常·已恢复'
  if (status === 'degraded') return '单号需验证'
  if (status === 'blocked') return '需验证'
  if (status === 'filter_failed') return '筛选校验失败'
  if (status === 'empty_or_failed') return '空结果 / 校验异常'
  if (status === 'partial') return '部分异常'
  if (status === 'failed') return '执行报错'
  if (status === 'canceled_partial') return '已取消（部分入库）'
  if (status === 'canceled') return '已取消'
  return '待运行'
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

function formatBytesCompact(bytes) {
  const b = Number(bytes)
  if (!Number.isFinite(b) || b <= 0) return '0 MB'
  const gb = b / (1024 ** 3)
  if (gb >= 1) return `${Math.round(gb * 10) / 10} GB`
  const mb = b / (1024 ** 2)
  if (mb >= 0.1) return `${Math.round(mb * 10) / 10} MB`
  return `${Math.max(1, Math.round(b / 1024))} KB`
}

function formatStorageGbOrTb(gbVal) {
  const g = Number(gbVal)
  if (!Number.isFinite(g) || g < 0) return '--'
  if (g >= 1024) return `${Math.round((g / 1024) * 100) / 100} TB`
  return `${Math.round(g * 10) / 10} GB`
}

function metricBarTone(percent, warnAt = 75, highAt = 88) {
  const p = Number(percent)
  if (!Number.isFinite(p)) return 'is-idle'
  if (p >= highAt) return 'is-red'
  if (p >= warnAt) return 'is-yellow'
  return 'is-green'
}

function lampToDotClass(lamp) {
  if (lamp === 'red' || lamp === 'is-red') return 'is-red'
  if (lamp === 'yellow' || lamp === 'is-yellow') return 'is-yellow'
  if (lamp === 'blue' || lamp === 'is-blue') return 'is-blue'
  if (lamp === 'green' || lamp === 'is-green') return 'is-green'
  return 'is-idle'
}

export {
  buildAccountHistory, inferSlotFromLegacyText, inferXhsSlotFromLegacyText,
  resolvePlatformRowSlot, resolvePlatformRowSlotTargets, resolveXhsRowSlot,
}

export default function OpsMonitorWorkspace({ active = true, refreshAuth, onAlertCountChange, onWarningStateChange }) {
  const { pages: pageStore } = useAccount()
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
    standbyWorkers: [],
    serverStatus: null,
    storageStatus: null,
    queue: { paused: false, runningCount: 0, queuedCount: 0, finishedCount: 0, activeTask: null, tasks: [] },
    controlCommands: [],
    activeQrSnapshots: [],
    config: null,
    platforms: [],
    jobs: [],
    runs: [],
  }

  // 渐进式露出视图状态：设备列表默认全部收起，队列/运行记录默认单行收起
  const [openInfraKeys, setOpenInfraKeys] = useState(() => new Set())
  const autoExpandedAlarmsRef = useRef(new Set())
  const [listTab, setListTab] = useState('queue')
  const [openQueueIds, setOpenQueueIds] = useState(() => new Set())
  const [showFinishedQueueHistory, setShowFinishedQueueHistory] = useState(false)
  const [openRunIds, setOpenRunIds] = useState(() => new Set())
  const [selectedAccountId, setSelectedAccountId] = useState('')
  const [dispatchDialogOpen, setDispatchDialogOpen] = useState(false)

  const [loading, setLoading] = useState(!snapshot)
  useEffect(() => {
    if (snapshot !== null) setLoading(false)
  }, [snapshot])
  const [refreshing, setRefreshing] = useState(false)
  const [onlyErrors, setOnlyErrors] = useState(false)
  const [ackingId, setAckingId] = useState('')
  const [queueBusyKey, setQueueBusyKey] = useState('')
  const [cmdBusyKey, setCmdBusyKey] = useState('')
  const [infraBusyKey, setInfraBusyKey] = useState('')
  const [cmdNotice, setCmdNotice] = useState('')
  const [cardCmdFeedback, setCardCmdFeedback] = useState({})
  const [qrCleanupNotice, setQrCleanupNotice] = useState('')
  const [qrModal, setQrModal] = useState(null)
  const [qrSnapshot, setQrSnapshot] = useState(null)
  const [qrImageDecoded, setQrImageDecoded] = useState(false)
  const [qrCaptureError, setQrCaptureError] = useState('')
  const [qrVerifying, setQrVerifying] = useState(false)
  const [qrFeedback, setQrFeedback] = useState('')
  const [qrAutoCatchup, setQrAutoCatchup] = useState(true)
  const [dispatchPlats, setDispatchPlats] = useState(['xiaohongshu', 'douyin', 'bilibili'])
  const [dispatchKeywords, setDispatchKeywords] = useState('')
  const [dispatchPrioritize, setDispatchPrioritize] = useState(false)
  const [error, setError] = useState('')

  const readVersion = useRef(0)
  const latestRevisionRef = useRef(Number(snapshot?.revision) || 0)
  const latestConfigRef = useRef(snapshot?.config || null)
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

  function toggleInfra(key) {
    setOpenInfraKeys(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function toggleQueueRow(id) {
    setOpenQueueIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleRunRow(id) {
    setOpenRunIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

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

  function syncTopicsConfigStore(bestConfig) {
    if (!bestConfig || typeof bestConfig !== 'object') return
    try {
      const topicsEntry = pageStore?.('topics')
      const curTopics = topicsEntry?.read?.()
      if (curTopics && typeof curTopics === 'object') {
        const mergedCfg = mergeMonotonicWeeklyConfig(curTopics.weeklyHotConfig, bestConfig)
        if (mergedCfg !== curTopics.weeklyHotConfig) {
          topicsEntry.write({ ...curTopics, weeklyHotConfig: mergedCfg })
        }
      }
    } catch {}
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
    const curTopicsCfg = pageStore?.('topics')?.read?.()?.weeklyHotConfig || null
    const bestConfig = mergeMonotonicWeeklyConfig(
      mergeMonotonicWeeklyConfig(latestConfigRef.current, mergeMonotonicWeeklyConfig(snapshot?.config, curTopicsCfg)),
      normalized.config,
    )
    if (bestConfig) {
      latestConfigRef.current = bestConfig
      normalized.config = bestConfig
      syncTopicsConfigStore(bestConfig)
    }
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
        void burnServerQrWithRetry(qrModalRef.current, true, { burnOwnedSlot: true })
      }
      stop()
    }
  }, [])

  function expireActiveQrSnapshot(reasonMsg, targetOverride = null) {
    const modalNow = qrModalRef.current
    const snapNow = qrSnapshotRef.current
    const burnTarget = targetOverride || (modalNow ? {
      platform: modalNow.platform,
      slot: modalNow.slot,
      ...(snapNow?.commandId || modalNow.commandId ? { commandId: snapNow?.commandId || modalNow.commandId } : {}),
      ...(snapNow?.qrSessionId || modalNow.qrSessionId ? { qrSessionId: snapNow?.qrSessionId || modalNow.qrSessionId } : {}),
    } : null)
    qrSessionSeqRef.current++
    abortActiveQrRequests()
    if (qrExpiryTimerRef.current) {
      clearTimeout(qrExpiryTimerRef.current)
      qrExpiryTimerRef.current = null
    }
    setQrVerifying(false)
    setQrSnapshot(null)
    qrSnapshotRef.current = null
    setQrImageDecoded(false)
    setQrFeedback('')
    setCmdBusyKey(cur => (cur.startsWith('qr:') || cur.startsWith('verify:') ? '' : cur))
    qrCaptureErrorRef.current = reasonMsg
    setQrCaptureError(reasonMsg)
    if (modalNow) {
      const resetModal = { ...modalNow, commandId: '' }
      qrModalRef.current = resetModal
      setQrModal(resetModal)
    }
    if (burnTarget && burnTarget.platform) {
      void burnServerQrWithRetry(burnTarget, true, { burnOwnedSlot: true })
    }
  }

  // 独立到期硬定时器：二维码满 3 分钟有效期立即清图、取消核验轮询并同步向服务端发送销毁与关页指令
  useEffect(() => {
    if (qrExpiryTimerRef.current) {
      clearTimeout(qrExpiryTimerRef.current)
      qrExpiryTimerRef.current = null
    }
    if (!qrSnapshot?.available || !qrSnapshot?.expiresAt) return undefined
    const expMs = Date.parse(qrSnapshot.expiresAt)
    if (!Number.isFinite(expMs)) return undefined
    const targetForExpiry = {
      platform: qrSnapshot.platform || qrModalRef.current?.platform || '',
      slot: qrSnapshot.slot || qrModalRef.current?.slot || 'default',
      ...(qrSnapshot.commandId ? { commandId: qrSnapshot.commandId } : {}),
      ...(qrSnapshot.qrSessionId || qrModalRef.current?.qrSessionId
        ? { qrSessionId: qrSnapshot.qrSessionId || qrModalRef.current?.qrSessionId }
        : {}),
    }
    const delayMs = Math.max(0, expMs - Date.now())
    qrExpiryTimerRef.current = setTimeout(() => {
      expireActiveQrSnapshot('该二维码临时截图已到期自动销毁，请点击「刷新二维码」获取新码', targetForExpiry)
    }, delayMs)
    return () => {
      if (qrExpiryTimerRef.current) {
        clearTimeout(qrExpiryTimerRef.current)
        qrExpiryTimerRef.current = null
      }
    }
  }, [qrSnapshot?.commandId, qrSnapshot?.expiresAt, qrSnapshot?.available])

  useEffect(() => {
    if (!active) {
      clearFastPollTimers()
      setSelectedAccountId('')
      setDispatchDialogOpen(false)
      if (qrModalRef.current) {
        void closeAndBurnQrModal({ closeRemoteTab: true, restoreFocus: false })
      }
    }
  }, [active])

  // 设备与云服务平时默认全收起；仅当某一项首次出现红灯严重异常时自动展开该项提醒
  const macOfflineOrRed = data.worker?.status === 'offline' || data.worker?.systemMetrics?.lamp === 'red'
  const volcRed = data.serverStatus?.lamp === 'red'
  const dbRed = data.storageStatus?.lamp === 'red'
  useEffect(() => {
    const toOpen = []
    if (macOfflineOrRed && !autoExpandedAlarmsRef.current.has('mac')) {
      autoExpandedAlarmsRef.current.add('mac')
      toOpen.push('mac')
    } else if (!macOfflineOrRed) {
      autoExpandedAlarmsRef.current.delete('mac')
    }
    if (volcRed && !autoExpandedAlarmsRef.current.has('volc')) {
      autoExpandedAlarmsRef.current.add('volc')
      toOpen.push('volc')
    } else if (!volcRed) {
      autoExpandedAlarmsRef.current.delete('volc')
    }
    if (dbRed && !autoExpandedAlarmsRef.current.has('db')) {
      autoExpandedAlarmsRef.current.add('db')
      toOpen.push('db')
    } else if (!dbRed) {
      autoExpandedAlarmsRef.current.delete('db')
    }
    if (toOpen.length > 0) {
      setOpenInfraKeys(prev => {
        const next = new Set(prev)
        for (const k of toOpen) next.add(k)
        return next
      })
    }
  }, [macOfflineOrRed, volcRed, dbRed])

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

  async function enqueueTask(mode = 'default', customPlatforms = null) {
    if (queueBusyKey) return
    const key = mode === 'single' ? `single:${(customPlatforms || [])[0] || ''}` : (mode === 'overseas' ? 'enqueue_overseas' : 'enqueue')
    setQueueBusyKey(key)
    setError('')
    try {
      readVersion.current++
      let input
      if (mode === 'single' && Array.isArray(customPlatforms) && customPlatforms.length > 0) {
        const p = customPlatforms[0]
        const isOverseasFeed = p === 'tiktok' || p === 'instagram'
        input = {
          kind: isOverseasFeed ? 'overseas_feed' : 'weekly_hot',
          platforms: [p],
          prioritize: true,
        }
      } else if (mode === 'custom') {
        input = {
          kind: 'weekly_hot',
          platforms: dispatchPlats,
          ...(dispatchKeywords.trim() ? { keywords: dispatchKeywords } : {}),
          prioritize: dispatchPrioritize,
        }
      } else if (mode === 'overseas') {
        input = { kind: 'overseas_feed', platforms: ['x', 'tiktok', 'instagram'] }
      } else {
        input = { kind: 'weekly_hot' }
      }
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
      setDispatchDialogOpen(false)
      if (mode === 'custom') {
        setDispatchKeywords('')
        setDispatchPrioritize(false)
      }
      setListTab('queue')
      setCmdNotice(`已加入排队：${json.task?.title || '抓取任务'}`)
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

  async function runStorageAction(actionName, label) {
    if (infraBusyKey) return
    setInfraBusyKey(actionName)
    setError('')
    try {
      readVersion.current++
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: actionName, input: {} }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await safeRefreshAuthBounded()
        return
      }
      if (!res.ok) throw new Error(json.error || `${label}失败`)
      if (json.monitor) applySnapshot(json.monitor)
      else await load()
      if (actionName === 'ops.backupDatabase') {
        setCmdNotice(json.backup?.skipped ? '当前数据库为空，无需生成快照' : '已完成一次数据库在线快照备份')
      } else {
        const c = json.cleanup || {}
        const total = typeof c.totalCleaned === 'number'
          ? c.totalCleaned
          : ((c.reviewCleaned || 0) + (c.coverCleaned || 0) + (c.studioCleaned || 0) + (c.topicThumbsCleaned || 0))
        const rem = Number(c.remainingExpiredFiles) || 0
        if (c.partialFailure) {
          const scopeText = Array.isArray(c.errors) && c.errors.length > 0
            ? c.errors.map(e => `${e.label || e.scope}：${e.message || '执行失败'}`).join('；')
            : `${c.failedItemsCount || 1} 项文件未能完成删除`
          const remSuffix = rem > 0 ? `（仍剩 ${rem} 项到期文件待重试）` : ''
          setError(total > 0
            ? `已清理 ${total} 项到期媒体，但部分子项失败（${scopeText}）${remSuffix}`
            : `清理到期媒体遇到失败（${scopeText}）${remSuffix}`)
        } else if (total > 0) {
          setCmdNotice(rem > 0
            ? `已清理 ${total} 项到期临时媒体文件（另有 ${rem} 项因审阅或引用保护暂保留）`
            : `已清理 ${total} 项到期临时媒体文件`)
        } else if (rem > 0) {
          setCmdNotice(`巡检完成，当前有 ${rem} 项到期记录处于保护状态暂不删除`)
        } else {
          setCmdNotice('巡检完成，当前没有待清理的到期媒体')
        }
      }
    } catch (err) {
      setError(err.message)
    } finally {
      setInfraBusyKey('')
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
    if (deduplicated) return `指令已在队列等待响应：${cmdTitle}`
    if (wStatus === 'offline' || wStatus === 'never_connected') {
      return `指令已入队（${cmdTitle}）：等待 Mac mini 上线后执行（保留 10 分钟）`
    }
    if (isBusy) {
      return `指令已入队（${cmdTitle}）：当前抓取完成后自动执行`
    }
    return `已发送给 Mac mini：${cmdTitle}`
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
    const deadline = Date.now() + 18_000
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
          const okText = c.resultSummary || `已在 Mac mini 弹出 ${acc.title} 窗口`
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
    setSelectedAccountId('')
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

    setQrSnapshot(null)
    qrSnapshotRef.current = null
    setQrImageDecoded(false)
    setQrFeedback('')
    setQrCleanupNotice('')
    qrCaptureErrorRef.current = ''
    setQrCaptureError('')
    setQrVerifying(false)
    if (!prevModal) {
      setQrAutoCatchup(Boolean(target.isBlocked))
    }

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
      accountName: target.accountName || '',
      isBlocked: Boolean(target.isBlocked),
    })

    const sent = await sendControlCommand(
      { command: 'capture_login_qr', platform: target.platform, slot: target.slot, qrSessionId },
      `qr:${target.platform}:${target.slot}`,
      { silentNotice: true, deadlineMs: captureDeadline, signal: sessionAbort.signal }
    )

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
      const errMsg = sent?.__dispatchError || '发送远程截图指令失败，请检查连接后点击「刷新二维码」重试'
      qrCaptureErrorRef.current = errMsg
      setQrCaptureError(errMsg)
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
      expireActiveQrSnapshot('该二维码临时截图已到期自动销毁，请点击「刷新二维码」获取新码')
      return
    }

    const mySeq = currentModal.sessionSeq
    const shouldAutoCatchup = qrAutoCatchup
    const targetPlat = currentModal.platform
    const sessionSignal = qrAbortRef.current?.signal
    const deadline = Date.now() + 22_000
    setQrVerifying(true)
    setQrFeedback('正在通知 Mac mini 实时核验登录态…')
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
          if (vCmd.status === 'pending' || vCmd.status === 'executing') continue
          finished = true
          if (vCmd.status === 'succeeded' && vCmd.verified === true) {
            setQrVerifying(false)
            setQrSnapshot(null)
            qrSnapshotRef.current = null
            setQrImageDecoded(false)
            setQrFeedback(shouldAutoCatchup
              ? '扫码核验通过！已自动恢复正常并派发补抓，内存截图已销毁。'
              : '扫码核验通过！登录态已恢复正常，内存截图已销毁。')
            if (shouldAutoCatchup && targetPlat) {
              void enqueueTask('single', [targetPlat])
            } else {
              void load({ silentError: true })
            }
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
        if (currentSnap && currentSnap.commandId === commandId && currentSnap.available) {
          const expMs = Date.parse(currentSnap.expiresAt || '')
          if (Number.isFinite(expMs) && Date.now() >= expMs) {
            expireActiveQrSnapshot('该二维码临时截图已满 3 分钟自动销毁，请点击「刷新二维码」获取新码', {
              platform,
              slot,
              commandId,
              qrSessionId,
            })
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
              expireActiveQrSnapshot('临时二维码截图已被销毁或到期失效，如需继续扫码请点击「刷新二维码」', {
                platform,
                slot,
                commandId,
                qrSessionId,
              })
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
              ? '扫码排队等待已超过 10 分钟有效期，已自动撤销请求，请点击「刷新二维码」重试'
              : '等待 Mac mini 回传二维码截图超时（32 秒），已同步撤销本次请求，请检查节点在线后点击「刷新二维码」重试'
          )
          return
        }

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
            setQrFeedback(cmdState.resultSummary || '检测到该账号已处于有效登录态，已自动恢复正常！')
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
            qrCaptureErrorRef.current = cmdState.error || 'Mac mini 截取二维码画面失败，请点击「刷新二维码」重试'
            setQrCaptureError(qrCaptureErrorRef.current)
            return
          }
        } catch {
          if (sessionSignal?.aborted) return
          const nextBoundary = (stayQueuedForBusyWorker && !hasSeenExecuting) ? queueTtlDeadline : execDeadline
          if (Date.now() >= nextBoundary) {
            abortAndBurnOnTimeout('等待 Mac mini 回传二维码截图超时（32 秒），已同步撤销本次请求，请点击「刷新二维码」重试')
            return
          }
        }

        const postBoundary = (stayQueuedForBusyWorker && !hasSeenExecuting) ? queueTtlDeadline : execDeadline
        if (Date.now() >= postBoundary) {
          abortAndBurnOnTimeout('等待 Mac mini 回传二维码截图超时（32 秒），已同步撤销本次请求，请点击「刷新二维码」重试')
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

  // 数据汇总
  const runs = Array.isArray(data.runs) ? data.runs : []
  const errorRunsCount = useMemo(() => runs.filter(r => r.hasError).length, [runs])
  const unresolvedRunCount = useMemo(() => runs.filter(r => r.hasError && !r.acknowledgedAt).length, [runs])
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
  const worker = data.worker || {}
  const metrics = worker.systemMetrics || null
  const serverStatus = data.serverStatus || null
  const storageStatus = data.storageStatus || null
  const controlCommands = Array.isArray(data.controlCommands) ? data.controlCommands : []
  const queue = data.queue || { paused: false, runningCount: 0, queuedCount: 0, finishedCount: 0, tasks: [] }
  const queueTasks = Array.isArray(queue.tasks) ? queue.tasks : []

  const xhsSlot1 = xhsSlots.find(s => s.slot === 'default') || xhsSlots[0] || {
    slot: 'default', shortLabel: '1号', accountName: '', status: 'idle', lamp: 'idle',
  }
  const xhsSlot2 = xhsSlots.find(s => s.slot === 'xhs-backup') || xhsSlots[1] || {
    slot: 'xhs-backup', shortLabel: '2号', accountName: '', status: 'idle', lamp: 'idle',
  }

  const buildXhsCard = (slotObj, id, slot, title) => {
    const isBlocked = slotObj.status === 'blocked'
    const isAutoRecovered = Boolean(slotObj.status === 'ok' && slotObj.autoRecovered)
    const lamp = isBlocked ? 'red' : isAutoRecovered ? 'yellow' : slotObj.status === 'ok' ? 'green' : 'idle'
    const hbTime = slotObj.lastCheckedAt || slotObj.lastSuccessAt
    const checkedSuffix = hbTime ? ` · 最近检测：${formatMonitorTime(hbTime)}` : ''
    const detail = isBlocked
      ? `${slotObj.keyword ? `在关键词「${slotObj.keyword}」触发验证` : '触发登录或安全验证'}，请扫码恢复${checkedSuffix}`
      : slotObj.pendingVerification
        ? `等待 Mac mini 实时核验会话${checkedSuffix}`
        : isAutoRecovered
          ? `曾异常·已恢复（自动恢复于 ${formatMonitorTime(slotObj.recoveredAt || hbTime)}）${checkedSuffix}`
          : (hbTime ? `最近检测：${formatMonitorTime(hbTime)}` : '等待节点首次检测')
    return {
      id,
      platform: 'xiaohongshu',
      slot,
      title,
      accountName: slotObj.accountName || '',
      lamp,
      statusText: isBlocked ? '需验证' : slotObj.pendingVerification ? '待核验' : isAutoRecovered ? '曾异常·已恢复' : slotObj.status === 'ok' ? '正常' : '待检测',
      detail,
      isBlocked,
      isAutoRecovered,
      pendingVerification: Boolean(slotObj.pendingVerification),
      lastCheckedAt: hbTime || null,
      recoveredAt: slotObj.recoveredAt || null,
      onRecover: () => manageQueue('resetXhsSlot', '', { slot }),
      onAckRecovered: () => manageQueue('ackRecoveredAccount', '', { platform: 'xiaohongshu', slot }),
    }
  }

  const buildSingleCard = (platform, title, alertObj) => {
    const isBlocked = alertObj?.status === 'blocked'
    const isAutoRecovered = Boolean(alertObj?.status === 'ok' && alertObj?.autoRecovered)
    const slot = alertObj?.slot || 'default'
    const lamp = isBlocked ? 'red' : isAutoRecovered ? 'yellow' : (alertObj?.lamp || 'idle')
    const hbTime = alertObj?.lastCheckedAt || null
    const checkedSuffix = hbTime ? ` · 最近检测：${formatMonitorTime(hbTime)}` : ''
    const detail = isBlocked
      ? `${alertObj.reason || '未检测到有效会话或触发验证，请扫码恢复'}${checkedSuffix}`
      : alertObj?.pendingVerification
        ? `等待 Mac mini 实时核验会话${checkedSuffix}`
        : isAutoRecovered
          ? `曾异常·已恢复（自动恢复于 ${formatMonitorTime(alertObj.recoveredAt || hbTime)}）${checkedSuffix}`
          : (hbTime ? `最近检测：${formatMonitorTime(hbTime)}` : '等待节点首次检测')
    return {
      id: `${platform}:${slot}`,
      platform,
      slot,
      title,
      accountName: alertObj?.accountName || '',
      accountNamesBySlot: alertObj?.accountNamesBySlot || {},
      lamp,
      statusText: isBlocked ? '掉线 / 需验证' : alertObj?.pendingVerification ? '待核验' : isAutoRecovered ? '曾异常·已恢复' : alertObj?.status === 'ok' ? '正常' : '待检测',
      detail,
      isBlocked,
      isAutoRecovered,
      pendingVerification: Boolean(alertObj?.pendingVerification),
      lastCheckedAt: hbTime,
      recoveredAt: alertObj?.recoveredAt || null,
      onRecover: () => manageQueue('resetPlatformAccount', '', { platform, slot }),
      onAckRecovered: () => manageQueue('ackRecoveredAccount', '', { platform, slot }),
    }
  }

  const accountMatrix = useMemo(() => {
    const raw = [
      buildXhsCard(xhsSlot1, 'xiaohongshu:default', 'default', '小红书 1号'),
      buildXhsCard(xhsSlot2, 'xiaohongshu:xhs-backup', 'xhs-backup', '小红书 2号'),
      buildSingleCard('douyin', '抖音', douyinAlert),
      buildSingleCard('bilibili', 'B站', bilibiliAlert),
      buildSingleCard('x', 'X', xAlert),
      buildSingleCard('tiktok', 'TikTok', tiktokAlert),
      buildSingleCard('instagram', 'Instagram', instagramAlert),
    ]
    const rank = lamp => (lamp === 'red' ? 0 : lamp === 'yellow' ? 1 : lamp === 'green' ? 2 : 3)
    return [...raw].sort((a, b) => rank(a.lamp) - rank(b.lamp))
  }, [xhsSlot1, xhsSlot2, douyinAlert, bilibiliAlert, xAlert, tiktokAlert, instagramAlert])

  const selectedAccount = useMemo(
    () => accountMatrix.find(a => a.id === selectedAccountId) || null,
    [accountMatrix, selectedAccountId]
  )

  const selectedAccountHistory = useMemo(
    () => (selectedAccount ? buildAccountHistory(selectedAccount, runs) : []),
    [selectedAccount, runs]
  )

  // 设备与云服务外层一行极简摘要
  const macDot = worker.status === 'offline' || metrics?.lamp === 'red'
    ? 'is-red'
    : worker.status === 'online_busy'
      ? 'is-blue'
      : metrics?.lamp === 'yellow'
        ? 'is-yellow'
        : worker.lastHeartbeatAt
          ? 'is-green'
          : 'is-idle'

  const macSummaryText = useMemo(() => {
    if (worker.status === 'offline') return '已掉线'
    if (!worker.lastHeartbeatAt) return '待心跳接入'
    const parts = []
    if (typeof metrics?.memPercent === 'number') parts.push(`内存 ${Math.round(metrics.memPercent)}%`)
    if (metrics?.nasStatus === 'timeout') parts.push('素材盘超时')
    else if (metrics?.nasStatus === 'access_error') parts.push('素材盘受限')
    else if (metrics?.nasMounted === true) parts.push('素材盘已挂载')
    else if (metrics?.nasMounted === false) parts.push('素材盘未挂载')
    return parts.join(' · ') || '在线'
  }, [worker.status, worker.lastHeartbeatAt, metrics])

  const volcDot = lampToDotClass(serverStatus?.lamp || 'green')
  const volcSummaryText = typeof serverStatus?.diskFreeGb === 'number'
    ? `系统盘剩 ${serverStatus.diskFreeGb} GB`
    : '运行中'

  const dbDot = lampToDotClass(storageStatus?.lamp || 'green')
  const dbSummaryText = useMemo(() => {
    if (!storageStatus) return '读取中'
    const parts = []
    if (storageStatus.backupState === 'unknown') parts.push('云端快照待校准')
    else if (storageStatus.backedUpToday) parts.push('今日已备份')
    else if (storageStatus.latestBackupDay) parts.push(`备份 ${storageStatus.latestBackupDay}`)
    else if (storageStatus.backupState === 'none') parts.push('暂无备份快照')
    else if (typeof storageStatus.sqliteSizeMb === 'number') parts.push(`本地库 ${storageStatus.sqliteSizeMb} MB`)
    const storagePrefixLabel = storageStatus.tosEnabled ? '云存储' : '本地媒体'
    if (storageStatus.mediaTotalBytes > 0) {
      parts.push(`${storagePrefixLabel} ${formatBytesCompact(storageStatus.mediaTotalBytes)}`)
    }
    return parts.join(' · ') || `本地库 ${storageStatus.sqliteSizeMb ?? 0} MB`
  }, [storageStatus])

  // 合并抓取队列与远程控制指令流：所有在途任务与在途远控完整保留并按队列顺位排序，仅已完成历史默认折叠
  const { activeQueueStream, finishedQueueStream } = useMemo(() => {
    const activeItems = []
    const finishedItems = []
    for (const task of queueTasks) {
      if (!task) continue
      const isRunning = task.status === 'running'
      const isQueued = task.status === 'queued'
      const isFailed = task.status === 'failed'
      const isCanceled = task.status === 'canceled'
      const dot = isRunning ? 'is-blue' : isFailed ? 'is-red' : isQueued ? 'is-idle' : isCanceled ? 'is-idle' : 'is-green'
      const qPos = Number(task.queuePosition) || 999999
      const rightText = isRunning
        ? `${Math.max(5, Number(task.progressPercent) || 5)}%`
        : isQueued
          ? `排第 ${Number(task.queuePosition) || 1} 位`
          : isFailed
            ? '失败'
            : isCanceled
              ? '已取消'
              : '已完成'
      const entry = {
        uid: `task:${task.id}`,
        kind: 'task',
        orderGroup: isRunning ? 0 : isQueued ? 1 : 3,
        queuePosition: qPos,
        createdTime: task.createdAt || '',
        sortTime: task.finishedAt || task.updatedAt || task.createdAt || '',
        dot,
        title: task.title || '抓取任务',
        rightText,
        progressPercent: isRunning ? Math.max(5, Number(task.progressPercent) || 5) : null,
        rawTask: task,
      }
      if (isRunning || isQueued) activeItems.push(entry)
      else finishedItems.push(entry)
    }

    for (const cmd of controlCommands) {
      if (!cmd) continue
      const activeCmd = cmd.status === 'pending' || cmd.status === 'executing'
      const finishedMs = Date.parse(cmd.finishedAt || cmd.createdAt || '')
      if (!activeCmd && cmd.command === 'refresh_metrics' && Number.isFinite(finishedMs) && (Date.now() - finishedMs > 60_000)) {
        continue
      }
      if (!activeCmd && Number.isFinite(finishedMs) && (Date.now() - finishedMs > 30 * 60_000)) {
        continue
      }
      const isFailed = cmd.status === 'failed' || cmd.status === 'expired'
      const dot = cmd.status === 'executing'
        ? 'is-blue'
        : cmd.status === 'pending'
          ? 'is-yellow'
          : isFailed
            ? 'is-red'
            : 'is-green'
      const rightText = cmd.status === 'executing'
        ? '执行中'
        : cmd.status === 'pending'
          ? '等待响应'
          : cmd.status === 'succeeded'
            ? (cmd.command === 'verify_login' && cmd.verified === false ? '未登录' : '已执行')
            : cmd.status === 'expired'
              ? '超时'
              : cmd.status === 'canceled'
                ? '已取消'
                : '失败'
      const entry = {
        uid: `cmd:${cmd.id}`,
        kind: 'cmd',
        orderGroup: cmd.status === 'executing' ? 0.3 : (activeCmd ? 0.5 : 3.5),
        queuePosition: 0,
        createdTime: cmd.createdAt || '',
        sortTime: cmd.finishedAt || cmd.createdAt || '',
        dot,
        title: cmd.title || '远程控制指令',
        rightText,
        progressPercent: null,
        rawCmd: cmd,
      }
      if (activeCmd) activeItems.push(entry)
      else finishedItems.push(entry)
    }

    activeItems.sort((a, b) => {
      if (a.orderGroup !== b.orderGroup) return a.orderGroup - b.orderGroup
      if (a.orderGroup === 1) {
        return (a.queuePosition - b.queuePosition) || (a.createdTime || '').localeCompare(b.createdTime || '')
      }
      return (a.createdTime || '').localeCompare(b.createdTime || '')
    })
    finishedItems.sort((a, b) => (b.sortTime || '').localeCompare(a.sortTime || ''))
    return { activeQueueStream: activeItems, finishedQueueStream: finishedItems }
  }, [queueTasks, controlCommands])

  const unifiedQueueStream = useMemo(
    () => (showFinishedQueueHistory ? [...activeQueueStream, ...finishedQueueStream] : activeQueueStream),
    [activeQueueStream, finishedQueueStream, showFinishedQueueHistory],
  )

  const activeQueueCount = (queue.runningCount || 0) + (queue.queuedCount || 0) +
    controlCommands.filter(c => c && (c.status === 'pending' || c.status === 'executing')).length

  return (
    <section className="ops-monitor-workspace">
      {/* 极简顶栏（不重复主标题） */}
      <div className="ops-clean-topbar">
        <div className="ops-clean-topbar-left">
          <span className="ops-clean-section-label">设备与服务</span>
          {overdue?.active && overdue.unresolved && (
            <span className="ops-inline-overdue">
              <i className="ops-lamp-dot is-red" aria-hidden="true"/>
              <span>定时抓取已超期</span>
              <button type="button" disabled={Boolean(ackingId)}
                onClick={() => acknowledge({ runId: overdue.runId }, overdue.runId)}>
                标为已处理
              </button>
            </span>
          )}
        </div>
        <button type="button" className="ops-monitor-refresh-btn" disabled={refreshing}
          onClick={() => load({ manual: true })} title="刷新全部状态">
          <RefreshCw size={13} className={refreshing ? 'spin' : ''}/>
          <span>刷新</span>
        </button>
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

      {/* 1. 设备与云服务折叠卡片（Mac mini + 火山云服务器 + 数据库与云存储，默认全部收起） */}
      <Card className="ops-fold-card">
        {/* Mac mini */}
        <div className={'ops-fold-row' + (openInfraKeys.has('mac') ? ' is-open' : '')}>
          <button type="button" className="ops-fold-trigger"
            aria-expanded={openInfraKeys.has('mac')}
            onClick={() => toggleInfra('mac')}>
            <span className="ops-fold-left">
              <i className={'ops-lamp-dot ' + macDot} aria-hidden="true"/>
              <strong>Mac mini</strong>
            </span>
            <span className="ops-fold-right numeric">
              <span>{macSummaryText}</span>
              <ChevronRight size={14} className="ops-fold-arrow"/>
            </span>
          </button>

          {openInfraKeys.has('mac') && (
            <div className="ops-fold-body">
              {workerOffline?.active && (
                <div className="ops-fold-inline-alert" role="alert">
                  <span>{workerOffline.message}</span>
                  {workerOffline.unresolved && (
                    <Button type="button" size="xs" variant="outline"
                      disabled={Boolean(ackingId)}
                      onClick={() => acknowledge({ runId: workerOffline.runId }, workerOffline.runId)}>
                      <Check size={12}/>标为已处理
                    </Button>
                  )}
                </div>
              )}

              <div className="ops-mini-stats-grid numeric">
                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>CPU</span>
                    <strong>{typeof metrics?.cpuPercent === 'number' ? `${metrics.cpuPercent}%` : '--'}</strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(metrics?.cpuPercent, 70, 85)}
                      style={{ width: `${typeof metrics?.cpuPercent === 'number' ? Math.max(4, Math.min(100, metrics.cpuPercent)) : 0}%` }}/>
                  </div>
                  <small>
                    {metrics?.loadAvg1m !== null && metrics?.loadAvg1m !== undefined
                      ? `均值 ${metrics.loadAvg1m}${metrics.cpuCores ? ` / ${metrics.cpuCores} 核` : ''}`
                      : '等待上报'}
                  </small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>内存</span>
                    <strong>
                      {typeof metrics?.memUsedGb === 'number' && metrics?.memTotalGb
                        ? `${metrics.memUsedGb} / ${metrics.memTotalGb} GB`
                        : (typeof metrics?.memPercent === 'number' ? `${metrics.memPercent}%` : '--')}
                    </strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(metrics?.memPercent, 78, 88)}
                      style={{ width: `${typeof metrics?.memPercent === 'number' ? Math.max(4, Math.min(100, metrics.memPercent)) : 0}%` }}/>
                  </div>
                  <small>
                    {metrics?.egoMemMb !== null && metrics?.egoMemMb !== undefined
                      ? `浏览器驻留 ${metrics.egoMemMb} MB`
                      : '内存与浏览器占用'}
                  </small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>本机磁盘</span>
                    <strong>{typeof metrics?.diskFreeGb === 'number' ? `剩 ${metrics.diskFreeGb} GB` : '--'}</strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(metrics?.diskUsedPercent, 80, 92)}
                      style={{ width: `${typeof metrics?.diskUsedPercent === 'number' ? Math.max(4, Math.min(100, metrics.diskUsedPercent)) : 0}%` }}/>
                  </div>
                  <small>{metrics?.diskTotalGb ? `总计 ${metrics.diskTotalGb} GB` : '系统磁盘'}</small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>外接素材盘</span>
                    <strong>
                      {metrics?.nasMounted === true
                        ? `剩 ${formatStorageGbOrTb(metrics.nasFreeGb)}`
                        : metrics?.nasStatus === 'timeout'
                          ? '访问超时'
                          : metrics?.nasMounted === false
                            ? '未挂载'
                            : '--'}
                    </strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + (metrics?.nasMounted === true ? 'is-green' : metrics?.nasMounted === false ? 'is-yellow' : 'is-idle')}
                      style={{
                        width: metrics?.nasMounted === true && metrics?.nasTotalGb && typeof metrics?.nasFreeGb === 'number'
                          ? `${Math.max(4, Math.min(100, Math.round(((metrics.nasTotalGb - metrics.nasFreeGb) / metrics.nasTotalGb) * 100)))}%`
                          : '0%',
                      }}/>
                  </div>
                  <small>{metrics?.nasName || 'SANDISK ELE'}</small>
                </div>
              </div>

              <div className="ops-fold-foot numeric">
                <span>
                  上次心跳 {formatMonitorTime(worker.lastHeartbeatAt, true)}
                  {metrics?.uptimeSeconds ? ` · 连续运行 ${formatUptime(metrics.uptimeSeconds)}` : ''}
                </span>
                <div className="ops-fold-foot-btns">
                  <Button type="button" size="xs" variant="outline"
                    disabled={Boolean(cmdBusyKey) || queue.runningCount > 0 || worker.status === 'online_busy'}
                    onClick={() => sendControlCommand({ command: 'recycle_browsers' }, 'recycle_browsers')}>
                    <Zap size={12}/>
                    {cmdBusyKey === 'recycle_browsers' ? '释放中…' : '释放浏览器内存'}
                  </Button>
                  <Button type="button" size="xs" variant="outline"
                    disabled={Boolean(cmdBusyKey)}
                    onClick={() => sendControlCommand({ command: 'refresh_metrics' }, 'refresh_metrics')}>
                    <RefreshCw size={12} className={cmdBusyKey === 'refresh_metrics' ? 'spin' : ''}/>
                    {cmdBusyKey === 'refresh_metrics' ? '采样中…' : '实时采样'}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 备用机节点（可选在线，离线时不触发主告警） */}
        {(Array.isArray(data.standbyWorkers) ? data.standbyWorkers : []).map(sb => {
          const foldKey = `standby:${sb.workerId}`
          const sbOpen = openInfraKeys.has(foldKey)
          const sbMetrics = sb.systemMetrics || null
          const sbDot = sb.online
            ? (sb.lamp === 'yellow' ? 'is-yellow' : 'is-green')
            : 'is-idle'
          const sbSummaryParts = []
          if (!sb.online) {
            sbSummaryParts.push(sb.lastHeartbeatAt ? '离线待命' : '离线待命 · 未接入')
          } else {
            sbSummaryParts.push('在线待命')
            if (typeof sbMetrics?.memPercent === 'number') sbSummaryParts.push(`内存 ${Math.round(sbMetrics.memPercent)}%`)
            if (typeof sbMetrics?.batteryPercent === 'number') sbSummaryParts.push(`电量 ${Math.round(sbMetrics.batteryPercent)}%`)
          }
          const sbServices = Array.isArray(sb.services) ? sb.services : []
          return (
            <div key={sb.workerId} className={'ops-fold-row' + (sbOpen ? ' is-open' : '')}>
              <button type="button" className="ops-fold-trigger"
                aria-expanded={sbOpen}
                onClick={() => toggleInfra(foldKey)}>
                <span className="ops-fold-left">
                  <i className={'ops-lamp-dot ' + sbDot} aria-hidden="true"/>
                  <strong>{sb.name || sb.workerId}</strong>
                  <span className="ops-standby-badge">备用</span>
                </span>
                <span className="ops-fold-right numeric">
                  <span>{sbSummaryParts.join(' · ')}</span>
                  <ChevronRight size={14} className="ops-fold-arrow"/>
                </span>
              </button>

              {sbOpen && (
                <div className="ops-fold-body">
                  <div className="ops-mini-stats-grid numeric">
                    <div className="ops-mini-stat">
                      <div className="ops-mini-stat-top">
                        <span>CPU</span>
                        <strong>{sb.online && typeof sbMetrics?.cpuPercent === 'number' ? `${sbMetrics.cpuPercent}%` : '--'}</strong>
                      </div>
                      <div className="ops-metric-bar-track">
                        <div className={'ops-metric-bar-fill ' + (sb.online ? metricBarTone(sbMetrics?.cpuPercent, 75, 90) : 'is-idle')}
                          style={{ width: `${sb.online && typeof sbMetrics?.cpuPercent === 'number' ? Math.max(4, Math.min(100, sbMetrics.cpuPercent)) : 0}%` }}/>
                      </div>
                      <small>
                        {sb.online && sbMetrics?.loadAvg1m !== null && sbMetrics?.loadAvg1m !== undefined
                          ? `均值 ${sbMetrics.loadAvg1m}${sbMetrics.cpuCores ? ` / ${sbMetrics.cpuCores} 核` : ''}`
                          : (sb.model || '备用节点 CPU')}
                      </small>
                    </div>

                    <div className="ops-mini-stat">
                      <div className="ops-mini-stat-top">
                        <span>内存</span>
                        <strong>
                          {sb.online && typeof sbMetrics?.memUsedGb === 'number' && sbMetrics?.memTotalGb
                            ? `${sbMetrics.memUsedGb} / ${sbMetrics.memTotalGb} GB`
                            : (sb.online && typeof sbMetrics?.memPercent === 'number' ? `${sbMetrics.memPercent}%` : '--')}
                        </strong>
                      </div>
                      <div className="ops-metric-bar-track">
                        <div className={'ops-metric-bar-fill ' + (sb.online ? metricBarTone(sbMetrics?.memPercent, 80, 90) : 'is-idle')}
                          style={{ width: `${sb.online && typeof sbMetrics?.memPercent === 'number' ? Math.max(4, Math.min(100, sbMetrics.memPercent)) : 0}%` }}/>
                      </div>
                      <small>{sb.online ? '备用机内存占用' : '节点当前离线'}</small>
                    </div>

                    <div className="ops-mini-stat">
                      <div className="ops-mini-stat-top">
                        <span>本机磁盘</span>
                        <strong>{sb.online && typeof sbMetrics?.diskFreeGb === 'number' ? `剩 ${sbMetrics.diskFreeGb} GB` : '--'}</strong>
                      </div>
                      <div className="ops-metric-bar-track">
                        <div className={'ops-metric-bar-fill ' + (sb.online ? metricBarTone(sbMetrics?.diskUsedPercent, 80, 92) : 'is-idle')}
                          style={{ width: `${sb.online && typeof sbMetrics?.diskUsedPercent === 'number' ? Math.max(4, Math.min(100, sbMetrics.diskUsedPercent)) : 0}%` }}/>
                      </div>
                      <small>{sbMetrics?.diskTotalGb ? `总计 ${sbMetrics.diskTotalGb} GB` : '系统磁盘'}</small>
                    </div>

                    <div className="ops-mini-stat">
                      <div className="ops-mini-stat-top">
                        <span>电池与锁电</span>
                        <strong>{sb.online && typeof sbMetrics?.batteryPercent === 'number' ? `${Math.round(sbMetrics.batteryPercent)}%` : '--'}</strong>
                      </div>
                      <div className="ops-metric-bar-track">
                        <div className={'ops-metric-bar-fill ' + (sb.online ? 'is-green' : 'is-idle')}
                          style={{ width: `${sb.online && typeof sbMetrics?.batteryPercent === 'number' ? Math.max(4, Math.min(100, sbMetrics.batteryPercent)) : 0}%` }}/>
                      </div>
                      <small>
                        {typeof sbMetrics?.chargeLimitPercent === 'number'
                          ? `锁电上限 ${Math.round(sbMetrics.chargeLimitPercent)}%${sbMetrics?.batteryCharging ? ' · 外接供电' : ''}`
                          : (sbMetrics?.batteryCharging ? '外接电源供电' : '笔记本电池护航')}
                      </small>
                    </div>
                  </div>

                  {sbServices.length > 0 && (
                    <div className="ops-standby-services">
                      {sbServices.map(svc => {
                        const svcDot = !sb.online
                          ? 'is-idle'
                          : svc.status === 'running'
                            ? 'is-green'
                            : svc.status === 'ready'
                              ? 'is-blue'
                              : svc.status === 'warning'
                                ? 'is-yellow'
                                : 'is-idle'
                        const svcStatusLabel = !sb.online
                          ? '待机'
                          : svc.status === 'running'
                            ? '运行中'
                            : svc.status === 'ready'
                              ? '已预备'
                              : svc.status === 'warning'
                                ? '需留意'
                                : '未运行'
                        return (
                          <div key={svc.id} className="ops-standby-svc" title={svc.detail || ''}>
                            <span className="ops-standby-svc-head">
                              <i className={'ops-lamp-dot ' + svcDot} aria-hidden="true"/>
                              <strong>{svc.label}</strong>
                              <span className="ops-standby-svc-state">{svcStatusLabel}</span>
                            </span>
                            {svc.detail && <small>{svc.detail}</small>}
                          </div>
                        )
                      })}
                    </div>
                  )}

                  <div className="ops-fold-foot numeric">
                    <span>
                      {sb.lastHeartbeatAt
                        ? `上次心跳 ${formatMonitorTime(sb.lastHeartbeatAt, true)}`
                        : '暂未收到心跳（离线不告警）'}
                      {sb.online && sbMetrics?.uptimeSeconds ? ` · 连续运行 ${formatUptime(sbMetrics.uptimeSeconds)}` : ''}
                      {sb.sshAlias ? ` · 入口 ${sb.sshAlias}` : ''}
                    </span>
                    <span className="ops-standby-hint">可选在线 · 不抢占主节点抓取队列</span>
                  </div>
                </div>
              )}
            </div>
          )
        })}

        {/* 火山云服务器 */}
        <div className={'ops-fold-row' + (openInfraKeys.has('volc') ? ' is-open' : '')}>
          <button type="button" className="ops-fold-trigger"
            aria-expanded={openInfraKeys.has('volc')}
            onClick={() => toggleInfra('volc')}>
            <span className="ops-fold-left">
              <i className={'ops-lamp-dot ' + volcDot} aria-hidden="true"/>
              <strong>火山云服务器</strong>
            </span>
            <span className="ops-fold-right numeric">
              <span>{volcSummaryText}</span>
              <ChevronRight size={14} className="ops-fold-arrow"/>
            </span>
          </button>

          {openInfraKeys.has('volc') && (
            <div className="ops-fold-body">
              {serverStatus?.warnings?.length > 0 && (
                <div className="ops-fold-inline-alert" role="status">
                  <span>{serverStatus.warnings.join('；')}</span>
                </div>
              )}

              <div className="ops-mini-stats-grid numeric">
                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>CPU</span>
                    <strong>{typeof serverStatus?.cpuPercent === 'number' ? `${serverStatus.cpuPercent}%` : '--'}</strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(serverStatus?.cpuPercent, 75, 90)}
                      style={{ width: `${typeof serverStatus?.cpuPercent === 'number' ? Math.max(4, Math.min(100, serverStatus.cpuPercent)) : 0}%` }}/>
                  </div>
                  <small>
                    {serverStatus?.loadAvg1m !== null && serverStatus?.loadAvg1m !== undefined
                      ? `均值 ${serverStatus.loadAvg1m}${serverStatus.cpuCores ? ` / ${serverStatus.cpuCores} 核` : ''}`
                      : '线上主机 CPU'}
                  </small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>内存</span>
                    <strong>
                      {typeof serverStatus?.memUsedGb === 'number' && serverStatus?.memTotalGb
                        ? `${serverStatus.memUsedGb} / ${serverStatus.memTotalGb} GB`
                        : '--'}
                    </strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(serverStatus?.memPercent, 82, 92)}
                      style={{ width: `${typeof serverStatus?.memPercent === 'number' ? Math.max(4, Math.min(100, serverStatus.memPercent)) : 0}%` }}/>
                  </div>
                  <small>{serverStatus?.processRssMb ? `工作台进程 ${serverStatus.processRssMb} MB` : '线上主机内存'}</small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>系统盘</span>
                    <strong>{typeof serverStatus?.diskFreeGb === 'number' ? `剩 ${serverStatus.diskFreeGb} GB` : '--'}</strong>
                  </div>
                  <div className="ops-metric-bar-track">
                    <div className={'ops-metric-bar-fill ' + metricBarTone(serverStatus?.diskUsedPercent, 82, 92)}
                      style={{ width: `${typeof serverStatus?.diskUsedPercent === 'number' ? Math.max(4, Math.min(100, serverStatus.diskUsedPercent)) : 0}%` }}/>
                  </div>
                  <small>{serverStatus?.diskTotalGb ? `总计 ${serverStatus.diskTotalGb} GB` : '服务器磁盘'}</small>
                </div>
              </div>

              <div className="ops-fold-foot numeric">
                <span>
                  {serverStatus?.host ? `${serverStatus.host} · ` : ''}
                  连续在线 {formatUptime(serverStatus?.uptimeSeconds)}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* 数据库与云存储 */}
        <div className={'ops-fold-row' + (openInfraKeys.has('db') ? ' is-open' : '')}>
          <button type="button" className="ops-fold-trigger"
            aria-expanded={openInfraKeys.has('db')}
            onClick={() => toggleInfra('db')}>
            <span className="ops-fold-left">
              <i className={'ops-lamp-dot ' + dbDot} aria-hidden="true"/>
              <strong>数据库与云存储</strong>
            </span>
            <span className="ops-fold-right numeric">
              <span>{dbSummaryText}</span>
              <ChevronRight size={14} className="ops-fold-arrow"/>
            </span>
          </button>

          {openInfraKeys.has('db') && (
            <div className="ops-fold-body">
              {storageStatus?.warnings?.length > 0 && (
                <div className="ops-fold-inline-alert" role="status">
                  <span>{storageStatus.warnings.join('；')}</span>
                </div>
              )}

              <div className="ops-mini-stats-grid numeric">
                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>本地数据库</span>
                    <strong>{storageStatus?.sqliteSizeMb ?? 0} MB</strong>
                  </div>
                  <small>
                    选题索引 {storageStatus?.topicsIndexedCount ?? 0} 条
                    {storageStatus?.latestBackupDay ? ` · 快照 ${storageStatus.latestBackupDay}` : ''}
                  </small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>审片视频存储</span>
                    <strong>{formatBytesCompact(storageStatus?.reviewBytes)}</strong>
                  </div>
                  <small>
                    {storageStatus?.expiredPendingFiles > 0
                      ? `待清理到期媒体 ${formatBytesCompact(storageStatus.expiredPendingBytes)}`
                      : '过审满 3 天自动清理'}
                  </small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>参考视频存储</span>
                    <strong>{formatBytesCompact(storageStatus?.topicMediaBytes)}</strong>
                  </div>
                  <small>{storageStatus?.tosEnabled ? '火山云对象存储桶已启用' : '当前使用服务器本地目录'}</small>
                </div>

                <div className="ops-mini-stat">
                  <div className="ops-mini-stat-top">
                    <span>封面与协作附件</span>
                    <strong>{formatBytesCompact((storageStatus?.coverBytes || 0) + (storageStatus?.studioBytes || 0))}</strong>
                  </div>
                  <small>
                    {storageStatus?.tosEnabled ? '云端媒体' : '本地媒体'} {storageStatus?.mediaTotalFiles ?? 0} 个
                    {(storageStatus?.backupBytes || 0) > 0 ? ` · 备份归档 ${formatBytesCompact(storageStatus.backupBytes)}` : ''}
                  </small>
                </div>
              </div>

              <div className="ops-fold-foot numeric">
                <span>
                  {storageStatus?.backupState === 'unknown'
                    ? `云端备份快照状态未知（待与存储桶校准${storageStatus?.cachedBackup?.latestBackupDay ? ` · 上次缓存 ${storageStatus.cachedBackup.latestBackupDay}` : ''}）`
                    : storageStatus?.backupCount > 0
                      ? `已保留 ${storageStatus.backupCount} 份${storageStatus?.tosEnabled ? '云端' : '本地'}快照`
                      : '暂未生成数据库快照（每日自动保留近 14 份）'}
                </span>
                {!storageStatus?.cloud && storageStatus?.canManage && (
                  <div className="ops-fold-foot-btns">
                    <Button type="button" size="xs" variant="outline"
                      disabled={Boolean(infraBusyKey)}
                      onClick={() => runStorageAction('ops.backupDatabase', '数据库备份')}>
                      <Database size={12}/>
                      {infraBusyKey === 'ops.backupDatabase' ? '备份中…' : '立即备份'}
                    </Button>
                    <Button type="button" size="xs" variant="outline"
                      disabled={Boolean(infraBusyKey)}
                      onClick={() => runStorageAction('ops.cleanupExpiredMedia', '清理到期媒体')}>
                      <Trash2 size={12}/>
                      {infraBusyKey === 'ops.cleanupExpiredMedia' ? '清理中…' : '清理到期媒体'}
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </Card>

      {/* 2. 平台账号矩阵：外层仅保留「颜色圆点 + 平台名」和「灰色账号名」，点击查看历史与操作 */}
      <Card className="panel ops-clean-accounts-card">
        <div className="ops-clean-section-head">
          <h3>平台账号</h3>
          <small className="ops-clean-hint">点击账号查看历史记录或扫码</small>
        </div>

        <div className="ops-clean-acc-grid">
          {accountMatrix.map(acc => {
            const dotCls = lampToDotClass(acc.lamp)
            return (
              <button
                key={acc.id}
                type="button"
                title={acc.detail}
                className={'ops-clean-acc-tile' + (acc.lamp === 'red' ? ' is-err' : acc.lamp === 'yellow' ? ' is-warn' : '')}
                onClick={e => {
                  lastFocusElRef.current = e.currentTarget
                  setSelectedAccountId(acc.id)
                }}>
                <span className="ops-clean-acc-title">
                  <i className={'ops-lamp-dot ' + dotCls} aria-hidden="true"/>
                  <strong>{acc.title}</strong>
                </span>
                <span className="ops-clean-acc-nick">
                  {acc.accountName || '待同步昵称'}
                </span>
              </button>
            )
          })}
        </div>
      </Card>

      {/* 3. 自动抓取规则：外层仅保留状态圆点 + 最核心时间 + 配置弹窗按钮 */}
      <Card className="ops-clean-rule-card">
        <WeeklyHotConfigPanel
          variant="ops-minimal"
          config={data.config}
          refreshAuth={refreshAuth}
          onSaved={nextConfig => {
            readVersion.current++
            abortInFlightMonitorLoad()
            const bestCfg = mergeMonotonicWeeklyConfig(latestConfigRef.current, nextConfig)
            latestConfigRef.current = bestCfg
            setSnapshot(cur => cur ? { ...cur, config: bestCfg } : cur)
            syncTopicsConfigStore(bestCfg)
          }}
          onEnqueued={nextMonitor => {
            applySnapshot(nextMonitor)
            setListTab('queue')
          }}
        />
      </Card>

      {/* 4. 排队中 & 运行记录：外层单行极简列表，点击某行展开详情 */}
      <Card className="ops-clean-stream-card">
        <div className="ops-clean-stream-head">
          <div className="ops-clean-subtabs" role="tablist" aria-label="队列与记录切换">
            <button type="button" role="tab"
              className={'ops-clean-subtab' + (listTab === 'queue' ? ' is-active' : '')}
              aria-selected={listTab === 'queue'}
              onClick={() => setListTab('queue')}>
              <span>排队中</span>
              <span className="ops-clean-count numeric">{activeQueueCount}</span>
            </button>
            <button type="button" role="tab"
              className={'ops-clean-subtab' + (listTab === 'runs' ? ' is-active' : '')}
              aria-selected={listTab === 'runs'}
              onClick={() => setListTab('runs')}>
              <span>运行记录</span>
              {unresolvedRunCount > 0 && (
                <span className="ops-clean-alert-count numeric">{unresolvedRunCount}</span>
              )}
            </button>
          </div>

          <div className="ops-clean-stream-actions">
            {listTab === 'queue' && queue.paused && (
              <Button type="button" size="xs" variant="outline"
                disabled={Boolean(queueBusyKey)}
                onClick={() => manageQueue('resume')}>
                <Play size={12}/>恢复接单
              </Button>
            )}
            {listTab === 'runs' && errorRunsCount > 0 && (
              <Button type="button" size="xs" variant={onlyErrors ? 'default' : 'ghost'}
                onClick={() => setOnlyErrors(v => !v)}>
                仅看异常 ({errorRunsCount})
              </Button>
            )}
            {listTab === 'runs' && unresolvedCount > 0 && (
              <Button type="button" size="xs" variant="outline"
                disabled={Boolean(ackingId)}
                onClick={() => acknowledge({ all: true }, 'all')}>
                <CheckCheck size={12}/>全部标为已处理
              </Button>
            )}
            <Button type="button" size="xs"
              onClick={() => setDispatchDialogOpen(true)}>
              <Plus size={13}/>派发抓取
            </Button>
          </div>
        </div>

        {listTab === 'queue' ? (
          <div className="ops-clean-lines">
            {unifiedQueueStream.length === 0 ? (
              <div className="ops-clean-empty">
                当前没有排队任务，节点将按自动抓取时间表运行
              </div>
            ) : unifiedQueueStream.map(item => {
              const isOpen = openQueueIds.has(item.uid)
              const task = item.rawTask
              const cmd = item.rawCmd
              const platLabels = task
                ? (task.platforms || []).map(p => PLATFORM_NAMES[p] || p).join(' / ')
                : (cmd?.platform ? (PLATFORM_NAMES[cmd.platform] || cmd.platform) : '')
              return (
                <div key={item.uid} className={'ops-line-row' + (isOpen ? ' is-open' : '')}>
                  <button type="button" className="ops-line-summary"
                    aria-expanded={isOpen}
                    onClick={() => toggleQueueRow(item.uid)}>
                    <span className="ops-line-left">
                      <i className={'ops-lamp-dot ' + item.dot} aria-hidden="true"/>
                      <span className="ops-line-title">{item.title}</span>
                    </span>
                    <span className="ops-line-right numeric">
                      {item.progressPercent !== null && (
                        <span className="ops-mini-progress">
                          <i style={{ width: `${item.progressPercent}%` }}/>
                        </span>
                      )}
                      <span>{item.rightText}</span>
                      <ChevronRight size={13} className="ops-fold-arrow"/>
                    </span>
                  </button>

                  {isOpen && (
                    <div className="ops-line-detail">
                      <div className="ops-line-detail-main">
                        <div className="ops-line-detail-text">
                          {platLabels && <strong>{platLabels} · </strong>}
                          <span>
                            {task
                              ? (task.error || task.resultSummary || task.progress || '等待执行')
                              : (cmd?.error || cmd?.resultSummary || '等待 Mac mini 响应')}
                          </span>
                          {task && Array.isArray(task.keywords) && task.keywords.length > 0 && (
                            <small>关键词：{task.keywords.slice(0, 6).join('、')}{task.keywords.length > 6 ? ` 等 ${task.keywords.length} 个` : ''}</small>
                          )}
                          <small className="numeric">
                            {(task?.createdBy?.name || cmd?.createdBy?.name || '系统')} · {formatMonitorTime(task?.startedAt || task?.createdAt || cmd?.finishedAt || cmd?.createdAt)}
                          </small>
                        </div>

                        {task && (
                          <div className="ops-line-detail-btns">
                            {task.status === 'queued' && (task.queuePosition || 1) > 1 && (
                              <Button type="button" size="xs" variant="outline"
                                disabled={Boolean(queueBusyKey)}
                                onClick={() => manageQueue('prioritize', task.id)}>
                                <ArrowUp size={12}/>插队
                              </Button>
                            )}
                            {(task.status === 'queued' || task.status === 'running') && (
                              <Button type="button" size="xs" variant="outline"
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
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
            {finishedQueueStream.length > 0 && (
              <div className="ops-queue-history-toggle-wrap">
                <button
                  type="button"
                  className="ops-queue-history-toggle"
                  onClick={() => setShowFinishedQueueHistory(v => !v)}>
                  {showFinishedQueueHistory
                    ? `收起已结束记录 (${finishedQueueStream.length})`
                    : `展开已结束记录 (${finishedQueueStream.length})`}
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="ops-clean-lines">
            {loading ? (
              <div className="ops-clean-empty">正在读取运行记录…</div>
            ) : visibleRuns.length === 0 ? (
              <div className="ops-clean-empty">{onlyErrors ? '当前没有异常记录' : '暂无抓取运行记录'}</div>
            ) : visibleRuns.map(run => {
              const isOpen = openRunIds.has(run.runId)
              const isUnresolved = Boolean(run.hasError && !run.acknowledgedAt)
              const isCanceled = !run.hasError && (run.status === 'canceled' || run.status === 'canceled_partial')
              const dot = isUnresolved ? 'is-red' : (run.hasError || isCanceled) ? 'is-idle' : 'is-green'
              const stats = run.stats || {}
              const addedNum = stats.cumulativeAdded > (stats.added ?? 0) ? stats.cumulativeAdded : (stats.added ?? 0)
              const pResults = Array.isArray(run.platformResults) ? run.platformResults : []
              const errPlatCount = pResults.filter(r => r.status !== 'ok' || Boolean(r.error)).length
              const reasons = Array.isArray(run.errorReasons) && run.errorReasons.length
                ? run.errorReasons
                : (run.errorSummary ? [run.errorSummary] : [])

              const rightSummary = isCanceled
                ? statusLabel(run.status)
                : isUnresolved
                  ? `入库 ${addedNum} · ${errPlatCount > 0 ? `${errPlatCount} 项异常` : statusLabel(run.status)}`
                  : `入库 ${addedNum}`

              return (
                <div key={run.runId} className={'ops-line-row' + (isOpen ? ' is-open' : '')}>
                  <button type="button" className="ops-line-summary"
                    aria-expanded={isOpen}
                    onClick={() => toggleRunRow(run.runId)}>
                    <span className="ops-line-left">
                      <i className={'ops-lamp-dot ' + dot} aria-hidden="true"/>
                      <span className="ops-line-title numeric">
                        {formatMonitorTime(run.finishedAt || run.startedAt, true)} · {triggerLabel(run.triggerSource)}
                      </span>
                    </span>
                    <span className={'ops-line-right numeric' + (isUnresolved ? ' is-err' : '')}>
                      <span>{rightSummary}</span>
                      <ChevronRight size={13} className="ops-fold-arrow"/>
                    </span>
                  </button>

                  {isOpen && (
                    <div className="ops-line-detail">
                      <div className="ops-run-detail-bar numeric">
                        <span>发现 <b>{stats.found ?? 0}</b> · 达标 <b>{stats.aboveThreshold ?? 0}</b> · 入库 <b>{addedNum}</b> · 去重 <b>{stats.duplicates ?? 0}</b></span>
                        {isUnresolved ? (
                          <Button type="button" size="xs" variant="outline"
                            disabled={Boolean(ackingId)}
                            onClick={() => acknowledge({ runId: run.runId }, run.runId)}>
                            <Check size={12}/>标为已处理
                          </Button>
                        ) : run.acknowledgedAt ? (
                          <small>{run.acknowledgedBy?.name || '管理员'} 已处理</small>
                        ) : null}
                      </div>

                      {reasons.length > 0 && pResults.length === 0 && (
                        <div className="ops-run-reason-list">
                          {reasons.map((r, i) => <p key={i}>{r}</p>)}
                        </div>
                      )}

                      {pResults.length > 0 && (
                        <div className="ops-plat-breakdown">
                          {pResults.map((row, idx) => {
                            const rowErr = row.status !== 'ok' || Boolean(row.error)
                            const runErrStr = String(run.errorSummary || (Array.isArray(run.errorReasons) ? run.errorReasons.join('；') : '') || '')
                            const slotTargets = resolvePlatformRowSlotTargets(row, accountMatrix, runErrStr)
                            const targetAcc = slotTargets.primary
                            const basePLabel = PLATFORM_NAMES[row.platform] || row.platform
                            const pLabel = row.platform === 'xiaohongshu'
                              ? (targetAcc ? targetAcc.title : `${basePLabel}（历史未标槽位）`)
                              : (targetAcc ? targetAcc.title : `${basePLabel}（历史未标槽位）`)
                            return (
                              <div key={idx} className={'ops-plat-breakdown-row' + (rowErr ? ' is-err' : '')}>
                                <div className="ops-plat-breakdown-left">
                                  <i className={'ops-lamp-dot ' + (rowErr ? 'is-red' : 'is-green')} aria-hidden="true"/>
                                  <strong>{pLabel}{targetAcc?.accountName ? `（${targetAcc.accountName}）` : ''}</strong>
                                  <span>
                                    {row.keyword ? `关键词「${row.keyword}」 · ` : ''}
                                    {rowErr ? (row.error || statusLabel(row.status)) : `抓取 ${row.found ?? 0} · 达标 ${row.aboveThreshold ?? 0}`}
                                  </span>
                                </div>
                                {rowErr && (
                                  <div className="ops-plat-breakdown-btns">
                                    {targetAcc ? (
                                      <Button type="button" size="xs"
                                        disabled={Boolean(cmdBusyKey)}
                                        onClick={e => requestQrCapture(targetAcc, e.currentTarget)}>
                                        扫码恢复
                                      </Button>
                                    ) : slotTargets.ambiguous && slotTargets.candidates.length > 0 ? (
                                      slotTargets.candidates.map(cand => (
                                        <Button key={cand.id} type="button" size="xs" variant="outline"
                                          disabled={Boolean(cmdBusyKey)}
                                          onClick={e => requestQrCapture(cand, e.currentTarget)}>
                                          {row.platform === 'xiaohongshu'
                                            ? `扫码 ${cand.slot === 'xhs-backup' ? '2号' : '1号'}`
                                            : `扫码 ${cand.slot === 'xhs-backup' ? '备用槽' : '默认槽'}`}
                                        </Button>
                                      ))
                                    ) : null}
                                    <Button type="button" size="xs" variant="outline"
                                      disabled={Boolean(queueBusyKey)}
                                      onClick={() => enqueueTask('single', [row.platform])}>
                                      重抓
                                    </Button>
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </Card>

      {/* 弹窗 A：点击账号卡片查看历史记录与扫码/开窗操作 */}
      <Dialog.Root open={Boolean(selectedAccount)} onOpenChange={open => { if (!open) setSelectedAccountId('') }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content ops-acc-detail-dialog">
            {selectedAccount && (
              <>
                <div className="ops-acc-dialog-head">
                  <div>
                    <Dialog.Title className="ops-acc-dialog-title">
                      <i className={'ops-lamp-dot ' + lampToDotClass(selectedAccount.lamp)} aria-hidden="true"/>
                      <span>{selectedAccount.title}</span>
                    </Dialog.Title>
                    <Dialog.Description className={'ops-acc-dialog-nick' + (selectedAccount.lamp === 'red' ? ' is-err' : selectedAccount.lamp === 'yellow' ? ' is-warn' : '')}>
                      {selectedAccount.accountName || '待节点自动同步昵称'} · {selectedAccount.detail}
                    </Dialog.Description>
                  </div>
                  <Dialog.Close asChild>
                    <button type="button" className="ops-dialog-close" aria-label="关闭"><X size={16}/></button>
                  </Dialog.Close>
                </div>

                <div className="ops-acc-dialog-actions">
                  <Button type="button" size="sm"
                    variant={selectedAccount.isBlocked ? 'default' : 'outline'}
                    disabled={Boolean(cmdBusyKey)}
                    onClick={() => requestQrCapture(selectedAccount, lastFocusElRef.current)}>
                    <QrCode size={13}/>
                    {cmdBusyKey === `qr:${selectedAccount.platform}:${selectedAccount.slot}` ? '截图中…' : '隔空扫码'}
                  </Button>

                  <Button type="button" size="sm" variant="outline"
                    disabled={Boolean(cmdBusyKey)}
                    onClick={() => handleOpenPlatformOnNode(selectedAccount, `open:${selectedAccount.platform}:${selectedAccount.slot}`)}>
                    <ExternalLink size={13}/>
                    {cmdBusyKey === `open:${selectedAccount.platform}:${selectedAccount.slot}` ? '唤醒中…' : '在 Mac mini 打开窗口'}
                  </Button>

                  <Button type="button" size="sm" variant="outline"
                    disabled={Boolean(queueBusyKey)}
                    onClick={() => {
                      void enqueueTask('single', [selectedAccount.platform])
                      setSelectedAccountId('')
                    }}>
                    <RefreshCw size={13}/>单独补抓
                  </Button>

                  {selectedAccount.isBlocked && selectedAccount.onRecover && (
                    <Button type="button" size="sm" variant="ghost"
                      disabled={Boolean(queueBusyKey)}
                      onClick={selectedAccount.onRecover}>
                      <Check size={13}/>已登录恢复
                    </Button>
                  )}

                  {selectedAccount.isAutoRecovered && selectedAccount.onAckRecovered && (
                    <Button type="button" size="sm" variant="outline"
                      disabled={Boolean(queueBusyKey)}
                      onClick={selectedAccount.onAckRecovered}>
                      <Check size={13}/>确认恢复绿灯
                    </Button>
                  )}
                </div>

                {cardCmdFeedback[selectedAccount.id]?.text && (
                  <p className={'ops-acc-feedback ' + (cardCmdFeedback[selectedAccount.id].tone || '')} role="status">
                    {cardCmdFeedback[selectedAccount.id].text}
                  </p>
                )}

                <div className="ops-acc-history-section">
                  <span className="ops-acc-history-label">近期记录</span>
                  {selectedAccountHistory.length === 0 ? (
                    <div className="ops-acc-history-empty">暂无该账号的抓取或报错记录</div>
                  ) : (
                    <div className="ops-acc-history-list">
                      {selectedAccountHistory.map(item => (
                        <div key={item.id} className={'ops-acc-history-row' + (item.err ? ' is-err' : '')}>
                          <span className="ops-acc-history-main">
                            <i className={'ops-lamp-dot ' + (item.err ? 'is-red' : 'is-green')} aria-hidden="true"/>
                            <span>{item.text}</span>
                          </span>
                          <time className="numeric">{item.time}</time>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 弹窗 B：派发抓取任务（外层只留 1 个按钮，点开按需选择） */}
      <Dialog.Root open={dispatchDialogOpen} onOpenChange={setDispatchDialogOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content ops-dispatch-dialog">
            <div className="ops-acc-dialog-head">
              <div>
                <Dialog.Title className="ops-acc-dialog-title">派发抓取任务</Dialog.Title>
                <Dialog.Description className="ops-acc-dialog-nick">
                  单机串行排队执行，避免多任务同时抢浏览器触发验证
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button type="button" className="ops-dialog-close" aria-label="关闭"><X size={16}/></button>
              </Dialog.Close>
            </div>

            <div className="ops-dispatch-presets">
              <button type="button" className="ops-dispatch-preset-btn"
                disabled={Boolean(queueBusyKey)}
                onClick={() => enqueueTask('default')}>
                <strong>国内三平台默认抓取</strong>
                <span>小红书 / 抖音 / B站（按当前规则关键词）</span>
              </button>

              <button type="button" className="ops-dispatch-preset-btn"
                disabled={Boolean(queueBusyKey)}
                onClick={() => enqueueTask('overseas')}>
                <strong>海外三平台慢速刷流</strong>
                <span>X 周高赞 + TikTok / Instagram 刷流收藏</span>
              </button>
            </div>

            <div className="ops-dispatch-custom-box">
              <span className="ops-acc-history-label">自选平台或临时关键词补抓</span>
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
                placeholder="可选：临时指定关键词（逗号分隔，留空则用当前规则）"
                value={dispatchKeywords}
                onChange={e => setDispatchKeywords(e.target.value)}/>
              <div className="ops-dispatch-custom-foot">
                <label className="ops-plat-check">
                  <input type="checkbox" checked={dispatchPrioritize}
                    onChange={e => setDispatchPrioritize(e.target.checked)}/>
                  <span>优先插队到第 1 位</span>
                </label>
                <Button type="button" size="sm"
                  disabled={Boolean(queueBusyKey) || dispatchPlats.length === 0}
                  onClick={() => enqueueTask('custom')}>
                  确认入队
                </Button>
              </div>
            </div>

            <div className="ops-dispatch-maint-foot">
              <Button type="button" size="xs" variant="ghost"
                disabled={Boolean(queueBusyKey)}
                onClick={() => manageQueue(queue.paused ? 'resume' : 'pause')}>
                {queue.paused ? <><Play size={12}/>恢复队列接单</> : <><Pause size={12}/>暂停队列接单</>}
              </Button>
              {queue.finishedCount > 0 && (
                <Button type="button" size="xs" variant="ghost"
                  disabled={Boolean(queueBusyKey)}
                  onClick={() => manageQueue('clearFinished')}>
                  <Trash2 size={12}/>清理已结束记录 ({queue.finishedCount})
                </Button>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 弹窗 C：纯内存用完即焚远程隔空扫码 */}
      {active && qrModal && (
        <div className="ops-qr-backdrop" role="dialog" aria-modal="true" aria-label={`隔空扫码 · ${qrModal.title}`}
          onClick={e => { if (e.target === e.currentTarget) void closeAndBurnQrModal() }}>
          <div className="ops-qr-dialog" ref={qrDialogRef}>
            <div className="ops-qr-head">
              <div className="ops-qr-head-main">
                <div className="ops-qr-title-row">
                  <QrCode size={16}/>
                  <strong>隔空扫码 · {qrModal.title}</strong>
                  {qrModal.accountName && <span className="ops-qr-acc-sub">{qrModal.accountName}</span>}
                </div>
                <small className="ops-qr-burn-tag">
                  纯内存截取 · 关闭弹窗或满 3 分钟立即销毁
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
                        qrCaptureErrorRef.current = '远程二维码截图尺寸异常，请点击「刷新二维码」重试'
                        setQrCaptureError(qrCaptureErrorRef.current)
                      }
                    }}
                    onError={() => {
                      setQrImageDecoded(false)
                      setQrSnapshot(null)
                      qrSnapshotRef.current = null
                      qrCaptureErrorRef.current = '远程二维码图片解码失败，请点击「刷新二维码」重试'
                      setQrCaptureError(qrCaptureErrorRef.current)
                    }}
                  />
                  <small className="ops-qr-time numeric">
                    截取于 {formatMonitorTime(qrSnapshot.capturedAt, true)} · 手机扫码确认登录后点击「我已扫码，立即核验」
                  </small>
                </div>
              ) : qrCaptureError ? (
                <div className="ops-qr-waiting is-error" role="alert">
                  <AlertTriangle size={22}/>
                  <strong>{qrCaptureError}</strong>
                  <small>点击左下角「刷新二维码」可重新向 Mac mini 请求实时画面。</small>
                </div>
              ) : qrFeedback ? null : (
                <div className="ops-qr-waiting">
                  <RefreshCw size={22} className="spin"/>
                  {qrWaitStage === 'queued_busy' ? (
                    <>
                      <strong>Mac mini 正在执行抓取任务，扫码请求已排队等待…</strong>
                      <small>当前抓取完成后节点将自动认领并回传二维码画面，也可随时关闭取消。</small>
                    </>
                  ) : qrWaitStage === 'queued_offline' ? (
                    <>
                      <strong>Mac mini 当前离线或未连接，等待节点响应中…</strong>
                      <small>若 32 秒内节点未上线认领将自动终止并撤销本次请求。</small>
                    </>
                  ) : (
                    <>
                      <strong>正在唤醒 Mac mini 对应小号窗口并纯内存截取画面…</strong>
                      <small>约 2～5 秒自动回传二维码（最长等待 32 秒）。</small>
                    </>
                  )}
                </div>
              )}

              {qrFeedback && (
                <div className={'ops-qr-feedback' + (qrFeedback.includes('核验通过') || qrFeedback.includes('恢复正常') ? ' is-ok' : '')} role="status">
                  {qrFeedback}
                </div>
              )}

              <label className="ops-qr-auto-catchup">
                <input type="checkbox" checked={qrAutoCatchup} onChange={e => setQrAutoCatchup(e.target.checked)}/>
                <span>核验通过后自动派发一次该平台补抓任务</span>
              </label>
            </div>

            <div className="ops-qr-foot">
              <Button type="button" size="sm" variant="outline"
                disabled={Boolean(cmdBusyKey) || qrVerifying}
                onClick={() => void requestQrCapture(qrModal)}>
                <RefreshCw size={13} className={cmdBusyKey === `qr:${qrModal.platform}:${qrModal.slot}` ? 'spin' : ''}/>
                刷新二维码
              </Button>

              <div className="ops-qr-foot-right">
                <Button type="button" size="sm" variant="ghost"
                  disabled={qrVerifying}
                  onClick={() => void closeAndBurnQrModal()}>
                  关闭
                </Button>
                <Button type="button" size="sm"
                  disabled={qrVerifying || !qrImageDecoded || !qrSnapshot?.available || qrSnapshot.commandId !== qrModal.commandId}
                  onClick={() => void verifyScannedQrLogin()}>
                  <Check size={13}/>
                  {qrVerifying ? '核验中…' : '我已扫码，立即核验'}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
