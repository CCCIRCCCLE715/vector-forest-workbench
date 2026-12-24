import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle, Check, CheckCheck, Clock, RefreshCw, ShieldAlert, ShieldCheck,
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
]

const PLATFORM_NAMES = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  bilibili: 'B站',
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
  if (status === 'blocked') return '风控 / 需验证'
  if (status === 'filter_failed') return '筛选校验失败'
  if (status === 'empty_or_failed') return '空结果 / 校验异常'
  if (status === 'partial') return '部分平台报错'
  if (status === 'failed') return '执行报错'
  return '待首次运行'
}

function triggerLabel(triggerSource) {
  return triggerSource === 'manual' ? '手动触发' : '定时抓取'
}

export default function OpsMonitorWorkspace({ refreshAuth, onAlertCountChange }) {
  const [snapshot, setSnapshot, refreshOnShow] = usePageState('opsMonitor', null)
  const data = snapshot ?? {
    unresolvedErrorCount: 0,
    hasUnresolvedError: false,
    lastRunAt: null,
    lastSuccessAt: null,
    overdueAlert: null,
    platforms: DEFAULT_PLATFORMS,
    jobs: [],
    runs: [],
  }
  const [loading, setLoading] = useState(!snapshot)
  const [refreshing, setRefreshing] = useState(false)
  const [onlyErrors, setOnlyErrors] = useState(false)
  const [ackingId, setAckingId] = useState('')
  const [error, setError] = useState('')
  const readVersion = useRef(0)

  function applySnapshot(next) {
    const normalized = pageResult('opsMonitor', next)
    setSnapshot(normalized)
    onAlertCountChange?.(normalized.unresolvedErrorCount || 0)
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
    }
  }, [snapshot?.unresolvedErrorCount])

  useEffect(() => {
    refreshOnShow(() => load())
    const stop = watchRefresh(() => load(), 10000)
    return () => {
      readVersion.current++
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

  const platforms = data.platforms?.length ? data.platforms : DEFAULT_PLATFORMS
  const runs = Array.isArray(data.runs) ? data.runs : []
  const errorRunsCount = useMemo(() => runs.filter(r => r.hasError).length, [runs])
  const visibleRuns = useMemo(() => (onlyErrors ? runs.filter(r => r.hasError) : runs), [runs, onlyErrors])
  const unresolvedCount = Number(data.unresolvedErrorCount) || 0
  const overdue = data.overdueAlert

  return <section className="ops-monitor-workspace">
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
          {unresolvedCount > 0 ? '侧边栏红点提醒中，排查恢复后请标为已处理' : '当前所有抓取与同步任务均无未处理告警'}
        </small>
      </Card>

      <Card className="panel ops-monitor-platforms-card">
        <div className="ops-monitor-card-label">
          <span>三平台当前健康状态</span>
          <button type="button" className="ops-monitor-refresh-btn" disabled={refreshing}
            onClick={() => load({ manual: true })} title="刷新监控状态">
            <RefreshCw size={13} className={refreshing ? 'spin' : ''}/>
            <span>刷新</span>
          </button>
        </div>
        <div className="ops-monitor-lamps">
          {platforms.map(plat => {
            const lampClass = plat.lamp === 'red' ? 'is-red' : plat.lamp === 'green' ? 'is-green' : 'is-idle'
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
                    : `最近抓取 ${plat.found || 0} 条 · 达标 ${plat.aboveThreshold || 0} 条`}
              </small>
            </div>
          })}
        </div>
      </Card>
    </div>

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

    {error && <p className="ops-monitor-error" role="alert">{error}</p>}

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
              {(stats.skipped > 0) && <span>本人/无效过滤 <b>{stats.skipped}</b></span>}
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
  </section>
}
