import React, { useEffect, useMemo, useState } from 'react'
import {
  CalendarClock, Check, ChevronDown, Flame, Heart, Play, Plus, RotateCcw, SlidersHorizontal, Sparkles, X,
} from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'

export const DEFAULT_WEEKLY_HOT_CONFIG = {
  revision: 0,
  enabled: true,
  frequency: 'weekly',
  weekdays: [3],
  runTime: '09:00',
  scheduleJitterMinutes: 30,
  heartbeatIntervalMinutes: 60,
  heartbeatJitterMinutes: 10,
  platforms: ['xiaohongshu', 'douyin', 'bilibili'],
  keywords: ['AI短片', 'Seedance', 'ComfyUI工作流', 'AIGC教程', 'Vibe Coding', 'AI分镜'],
  thresholds: {
    minLikes: {
      xiaohongshu: 1000,
      douyin: 5000,
      bilibili: 2000,
    },
    publishWindowDays: 7,
    maxItemsPerKeyword: 10,
    maxItemsPerRun: 50,
    enforceMinLikes: true,
  },
  updatedAt: null,
  updatedBy: null,
}

const FREQUENCY_OPTIONS = [
  { value: 'weekly', label: '每周一次' },
  { value: 'twice_weekly', label: '每周多次' },
  { value: 'every_3_days', label: '每 3 天一次' },
  { value: 'daily', label: '每天一次' },
]

const WEEKDAY_OPTIONS = [
  { value: 1, short: '周一' },
  { value: 2, short: '周二' },
  { value: 3, short: '周三' },
  { value: 4, short: '周四' },
  { value: 5, short: '周五' },
  { value: 6, short: '周六' },
  { value: 7, short: '周日' },
]

const PLATFORM_OPTIONS = [
  { key: 'xiaohongshu', label: '小红书', hint: '图文 / 短视频高赞笔记', placeholder: '1000' },
  { key: 'douyin', label: '抖音', hint: '高赞短视频参考', placeholder: '5000' },
  { key: 'bilibili', label: 'B站', hint: '中长视频 / 深度评测', placeholder: '2000' },
]

const WINDOW_PRESETS = [7, 14, 30, 90]
const JITTER_PRESETS = [0, 15, 30, 60]

function mergeWithDefaults(raw) {
  const base = DEFAULT_WEEKLY_HOT_CONFIG
  if (!raw || typeof raw !== 'object') return base
  const thresh = raw.thresholds && typeof raw.thresholds === 'object' ? raw.thresholds : {}
  const minLikes = thresh.minLikes && typeof thresh.minLikes === 'object' ? thresh.minLikes : {}
  return {
    revision: Number(raw.revision) || 0,
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    frequency: FREQUENCY_OPTIONS.some(o => o.value === raw.frequency) ? raw.frequency : base.frequency,
    weekdays: Array.isArray(raw.weekdays) && raw.weekdays.length > 0
      ? [...new Set(raw.weekdays.map(Number).filter(n => n >= 1 && n <= 7))].sort((a, b) => a - b)
      : base.weekdays,
    runTime: typeof raw.runTime === 'string' && /^\d{2}:\d{2}$/.test(raw.runTime) ? raw.runTime : base.runTime,
    scheduleJitterMinutes: Number.isFinite(Number(raw.scheduleJitterMinutes)) ? Number(raw.scheduleJitterMinutes) : base.scheduleJitterMinutes,
    heartbeatIntervalMinutes: Number.isFinite(Number(raw.heartbeatIntervalMinutes)) ? Number(raw.heartbeatIntervalMinutes) : base.heartbeatIntervalMinutes,
    heartbeatJitterMinutes: Number.isFinite(Number(raw.heartbeatJitterMinutes)) ? Number(raw.heartbeatJitterMinutes) : base.heartbeatJitterMinutes,
    platforms: Array.isArray(raw.platforms) ? raw.platforms : base.platforms,
    keywords: Array.isArray(raw.keywords) ? raw.keywords : base.keywords,
    thresholds: {
      minLikes: {
        xiaohongshu: Number.isFinite(Number(minLikes.xiaohongshu)) ? Number(minLikes.xiaohongshu) : base.thresholds.minLikes.xiaohongshu,
        douyin: Number.isFinite(Number(minLikes.douyin)) ? Number(minLikes.douyin) : base.thresholds.minLikes.douyin,
        bilibili: Number.isFinite(Number(minLikes.bilibili)) ? Number(minLikes.bilibili) : base.thresholds.minLikes.bilibili,
      },
      publishWindowDays: Number.isFinite(Number(thresh.publishWindowDays)) ? Number(thresh.publishWindowDays) : base.thresholds.publishWindowDays,
      maxItemsPerKeyword: Number.isFinite(Number(thresh.maxItemsPerKeyword)) ? Number(thresh.maxItemsPerKeyword) : base.thresholds.maxItemsPerKeyword,
      maxItemsPerRun: Number.isFinite(Number(thresh.maxItemsPerRun)) ? Number(thresh.maxItemsPerRun) : base.thresholds.maxItemsPerRun,
      enforceMinLikes: thresh.enforceMinLikes !== undefined ? Boolean(thresh.enforceMinLikes) : base.thresholds.enforceMinLikes,
    },
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || null,
  }
}

export function formatWeeklyHotSchedule(cfg) {
  const normalized = mergeWithDefaults(cfg)
  if (!normalized.enabled) return '已暂停自动抓取'
  const time = normalized.runTime || '09:00'
  const jitter = Number(normalized.scheduleJitterMinutes) || 0
  const jitterSuffix = jitter > 0 ? ` (±${jitter}分浮动)` : ''
  if (normalized.frequency === 'daily') return `每天 ${time}${jitterSuffix}`
  if (normalized.frequency === 'every_3_days') return `每 3 天 ${time}${jitterSuffix}`
  const dayNames = (normalized.weekdays || [3])
    .map(d => WEEKDAY_OPTIONS.find(w => w.value === d)?.short)
    .filter(Boolean)
  if (normalized.frequency === 'weekly') {
    return `每${dayNames[0] || '周三'} ${time}${jitterSuffix}`
  }
  return `每${dayNames.join('、') || '周三'} ${time}${jitterSuffix}`
}

function formatCompactCount(num) {
  const n = Number(num) || 0
  if (n >= 10000 && n % 1000 === 0) return `${(n / 10000).toFixed(n % 10000 === 0 ? 0 : 1)}w`
  return n.toLocaleString('zh-CN')
}

function formatUpdatedTime(iso) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms))
}

function parseInputKeywords(raw) {
  return String(raw || '')
    .split(/[,，、;\n\r]+/)
    .map(s => s.trim().replace(/^#+/, '').trim().slice(0, 40))
    .filter(Boolean)
}

export default function WeeklyHotConfigPanel({ config, refreshAuth, onSaved }) {
  const savedConfig = useMemo(() => mergeWithDefaults(config), [config])
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(savedConfig)
  const [keywordInput, setKeywordInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [enqueueing, setEnqueueing] = useState(false)
  const [queueFeedback, setQueueFeedback] = useState('')
  const [error, setError] = useState('')
  const [savedNotice, setSavedNotice] = useState('')

  useEffect(() => {
    if (!open) {
      setDraft(savedConfig)
      setError('')
    }
  }, [savedConfig, open])

  const activePlatformSummaries = useMemo(() => {
    return PLATFORM_OPTIONS
      .filter(p => savedConfig.platforms.includes(p.key))
      .map(p => `${p.label} ≥${formatCompactCount(savedConfig.thresholds.minLikes[p.key])}赞`)
  }, [savedConfig])

  const isDirty = useMemo(() => {
    const a = JSON.stringify({ ...draft, revision: 0, updatedAt: null, updatedBy: null })
    const b = JSON.stringify({ ...savedConfig, revision: 0, updatedAt: null, updatedBy: null })
    return a !== b || Boolean(keywordInput.trim())
  }, [draft, savedConfig, keywordInput])

  function handleFrequencyChange(nextFreq) {
    setSavedNotice('')
    setDraft(cur => {
      let nextDays = cur.weekdays
      if (nextFreq === 'weekly' && nextDays.length > 1) {
        nextDays = [nextDays[0]]
      } else if (nextFreq === 'twice_weekly' && nextDays.length < 2) {
        nextDays = nextDays.includes(3) ? [3, 6] : [...new Set([...nextDays, 3])].sort((a, b) => a - b)
      }
      return { ...cur, frequency: nextFreq, weekdays: nextDays }
    })
  }

  function toggleWeekday(day) {
    setSavedNotice('')
    setDraft(cur => {
      if (cur.frequency === 'weekly') {
        return { ...cur, weekdays: [day] }
      }
      const exists = cur.weekdays.includes(day)
      if (exists && cur.weekdays.length <= 1) return cur
      const nextDays = exists
        ? cur.weekdays.filter(d => d !== day)
        : [...cur.weekdays, day].sort((a, b) => a - b)
      return { ...cur, weekdays: nextDays }
    })
  }

  function togglePlatform(key) {
    setSavedNotice('')
    setDraft(cur => {
      const exists = cur.platforms.includes(key)
      const next = exists
        ? cur.platforms.filter(k => k !== key)
        : PLATFORM_OPTIONS.map(p => p.key).filter(k => k === key || cur.platforms.includes(k))
      return { ...cur, platforms: next }
    })
  }

  function updateTopInt(field, rawVal, min, max) {
    setSavedNotice('')
    const clean = rawVal === '' ? '' : Math.max(min, Math.min(max, Math.floor(Number(rawVal) || 0)))
    setDraft(cur => ({ ...cur, [field]: clean }))
  }

  function updateMinLikes(key, rawVal) {
    setSavedNotice('')
    const clean = rawVal === '' ? '' : Math.max(0, Math.min(10000000, Math.floor(Number(rawVal) || 0)))
    setDraft(cur => ({
      ...cur,
      thresholds: {
        ...cur.thresholds,
        minLikes: {
          ...cur.thresholds.minLikes,
          [key]: clean,
        },
      },
    }))
  }

  function updateThresholdField(field, rawVal, max) {
    setSavedNotice('')
    const clean = rawVal === '' ? '' : Math.max(1, Math.min(max, Math.floor(Number(rawVal) || 1)))
    setDraft(cur => ({
      ...cur,
      thresholds: {
        ...cur.thresholds,
        [field]: clean,
      },
    }))
  }

  function appendKeywords(rawText) {
    const incoming = parseInputKeywords(rawText)
    if (!incoming.length) return
    setSavedNotice('')
    setDraft(cur => {
      const seen = new Set(cur.keywords.map(k => k.toLowerCase()))
      const next = [...cur.keywords]
      for (const kw of incoming) {
        if (seen.has(kw.toLowerCase())) continue
        seen.add(kw.toLowerCase())
        next.push(kw)
        if (next.length >= 40) break
      }
      return { ...cur, keywords: next }
    })
    setKeywordInput('')
  }

  function removeKeyword(target) {
    setSavedNotice('')
    setDraft(cur => ({
      ...cur,
      keywords: cur.keywords.filter(k => k !== target),
    }))
  }

  function resetDraft() {
    setDraft(savedConfig)
    setKeywordInput('')
    setError('')
    setSavedNotice('')
  }

  async function quickEnqueue() {
    if (enqueueing) return
    setEnqueueing(true)
    setError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ops.enqueueTask', input: { kind: 'weekly_hot' } }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await refreshAuth?.()
        return
      }
      if (!res.ok) throw new Error(json.error || '加入队列失败')
      const pos = json.task?.queuePosition || 1
      setQueueFeedback(`已加入 Mac mini 队列（第 #${pos} 位）`)
    } catch (err) {
      setError(err.message)
    } finally {
      setEnqueueing(false)
    }
  }

  async function saveConfig(event) {
    event.preventDefault()
    if (saving) return

    let mergedKeywords = draft.keywords
    if (keywordInput.trim()) {
      const extra = parseInputKeywords(keywordInput)
      const seen = new Set(mergedKeywords.map(k => k.toLowerCase()))
      mergedKeywords = [...mergedKeywords]
      for (const kw of extra) {
        if (!seen.has(kw.toLowerCase()) && mergedKeywords.length < 40) {
          seen.add(kw.toLowerCase())
          mergedKeywords.push(kw)
        }
      }
    }

    if (draft.enabled && draft.platforms.length === 0) {
      setError('启用自动抓取时，请至少开启一个抓取平台')
      return
    }
    if (draft.enabled && mergedKeywords.length === 0) {
      setError('启用自动抓取时，请至少添加一个搜索关键词')
      return
    }

    setSaving(true)
    setError('')
    setSavedNotice('')
    try {
      const hbInterval = Math.max(5, Math.min(360, Number(draft.heartbeatIntervalMinutes) || 60))
      const hbJitter = Math.max(0, Math.min(Math.floor(hbInterval / 2), Number(draft.heartbeatJitterMinutes ?? 10)))
      const payload = {
        enabled: draft.enabled,
        frequency: draft.frequency,
        weekdays: draft.weekdays,
        runTime: draft.runTime || '09:00',
        scheduleJitterMinutes: Math.max(0, Math.min(240, Number(draft.scheduleJitterMinutes ?? 30))),
        heartbeatIntervalMinutes: hbInterval,
        heartbeatJitterMinutes: hbJitter,
        platforms: draft.platforms,
        keywords: mergedKeywords,
        thresholds: {
          minLikes: {
            xiaohongshu: Number(draft.thresholds.minLikes.xiaohongshu) || 0,
            douyin: Number(draft.thresholds.minLikes.douyin) || 0,
            bilibili: Number(draft.thresholds.minLikes.bilibili) || 0,
          },
          publishWindowDays: Number(draft.thresholds.publishWindowDays) || 7,
          maxItemsPerKeyword: Number(draft.thresholds.maxItemsPerKeyword) || 10,
          maxItemsPerRun: Number(draft.thresholds.maxItemsPerRun) || 50,
          enforceMinLikes: Boolean(draft.thresholds.enforceMinLikes),
        },
      }
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'topics.saveWeeklyHotConfig', input: payload }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await refreshAuth?.()
        throw new Error('登录状态已过期，请重新登录后再试')
      }
      if (!res.ok) throw new Error(json.error || '保存抓取规则失败')
      const next = mergeWithDefaults(json.config)
      setDraft(next)
      setKeywordInput('')
      onSaved?.(next)
      setSavedNotice('抓取规则已保存，Mac mini 下次心跳领单时自动更新')
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const showWeekdays = draft.frequency === 'weekly' || draft.frequency === 'twice_weekly'

  return (
    <Card className={'panel weekly-hot-config-card' + (open ? ' is-open' : '')}>
      <div className="weekly-hot-config-bar">
        <div className="weekly-hot-config-summary">
          <span className="weekly-hot-config-badge">
            <Flame size={14}/>
            <strong>高赞自动抓取</strong>
          </span>
          <span className={'weekly-hot-status-pill' + (savedConfig.enabled ? ' is-on' : ' is-off')}>
            {savedConfig.enabled ? '已启用' : '已暂停'}
          </span>
          <span className="weekly-hot-meta-chip">
            <CalendarClock size={12}/>
            {formatWeeklyHotSchedule(savedConfig)}
          </span>
          {activePlatformSummaries.length > 0 && (
            <span className="weekly-hot-meta-chip">
              <Heart size={12}/>
              {activePlatformSummaries.join(' · ')}
            </span>
          )}
          <span className="weekly-hot-meta-chip">
            近 {savedConfig.thresholds.publishWindowDays} 天内 · {savedConfig.keywords.length} 个关键词
            {savedConfig.keywords.length > 0 && (
              <small>（{savedConfig.keywords.slice(0, 3).join('、')}{savedConfig.keywords.length > 3 ? '…' : ''}）</small>
            )}
          </span>
          {queueFeedback && (
            <a href="#monitor" className="weekly-hot-saved-inline">
              <Check size={13}/>{queueFeedback} · 查看队列 →
            </a>
          )}
          {savedNotice && !open && !queueFeedback && (
            <span className="weekly-hot-saved-inline" role="status">
              <Check size={13}/>已保存
            </span>
          )}
        </div>

        <div className="weekly-hot-config-bar-actions">
          <Button type="button" size="sm" variant="ghost"
            disabled={enqueueing || savedConfig.platforms.length === 0 || savedConfig.keywords.length === 0}
            title="向 Mac mini 任务队列派发一次高赞抓取任务（按序排队不撞车）"
            onClick={quickEnqueue}>
            <Play size={13}/>
            <span>{enqueueing ? '入队中…' : '派发到队列'}</span>
          </Button>
          <Button type="button" size="sm" variant={open ? 'ghost' : 'outline'}
            aria-expanded={open}
            onClick={() => {
              if (!open) setDraft(savedConfig)
              setOpen(v => !v)
              setError('')
            }}>
            <SlidersHorizontal size={13}/>
            <span>{open ? '收起配置' : '配置抓取规则'}</span>
            <ChevronDown size={13} className={'weekly-hot-chevron' + (open ? ' is-open' : '')}/>
          </Button>
        </div>
      </div>

      {open && (
        <form className="weekly-hot-config-form" onSubmit={saveConfig} aria-label="高赞自动抓取规则设置">
          <div className="weekly-hot-grid-two">
            <div className="weekly-hot-section">
              <div className="weekly-hot-section-head">
                <div>
                  <h3>抓取频率、随机浮动与心跳</h3>
                  <p>定时触发与心跳均带随机时间浮动，避免整点机械请求触发平台风控。</p>
                </div>
                <label className="weekly-hot-enable-toggle">
                  <input type="checkbox" checked={draft.enabled}
                    onChange={e => { setSavedNotice(''); setDraft(cur => ({ ...cur, enabled: e.target.checked })) }}/>
                  <span>{draft.enabled ? '定时抓取开启中' : '已暂停定时抓取'}</span>
                </label>
              </div>

              <div className="weekly-hot-freq-tabs" role="radiogroup" aria-label="抓取频率">
                {FREQUENCY_OPTIONS.map(opt => (
                  <button key={opt.value} type="button"
                    className={'weekly-hot-freq-btn' + (draft.frequency === opt.value ? ' is-active' : '')}
                    aria-pressed={draft.frequency === opt.value}
                    onClick={() => handleFrequencyChange(opt.value)}>
                    {opt.label}
                  </button>
                ))}
              </div>

              <div className="weekly-hot-schedule-row">
                {showWeekdays && (
                  <div className="weekly-hot-weekdays" role="group" aria-label="执行星期">
                    {WEEKDAY_OPTIONS.map(day => {
                      const active = draft.weekdays.includes(day.value)
                      return (
                        <button key={day.value} type="button"
                          className={'weekly-hot-day-pill' + (active ? ' is-active' : '')}
                          aria-pressed={active}
                          onClick={() => toggleWeekday(day.value)}>
                          {day.short}
                        </button>
                      )
                    })}
                  </div>
                )}
                <label className="weekly-hot-time-field">
                  <span>基准时间</span>
                  <input type="time" aria-label="执行时间" value={draft.runTime}
                    onChange={e => { setSavedNotice(''); setDraft(cur => ({ ...cur, runTime: e.target.value || '09:00' })) }}/>
                </label>
              </div>

              <div className="weekly-hot-field">
                <span>定时随机浮动范围（在基准时间前后随机偏移触发）</span>
                <div className="weekly-hot-window-row">
                  {JITTER_PRESETS.map(mins => (
                    <button key={mins} type="button"
                      className={'weekly-hot-preset-btn' + (Number(draft.scheduleJitterMinutes) === mins ? ' is-active' : '')}
                      onClick={() => updateTopInt('scheduleJitterMinutes', mins, 0, 240)}>
                      {mins === 0 ? '不浮动' : `±${mins} 分钟`}
                    </button>
                  ))}
                  <label className="weekly-hot-num-inline">
                    <small>±</small>
                    <input type="number" min={0} max={240} aria-label="定时随机浮动分钟数"
                      value={draft.scheduleJitterMinutes}
                      onChange={e => updateTopInt('scheduleJitterMinutes', e.target.value, 0, 240)}/>
                    <small>分钟</small>
                  </label>
                </div>
              </div>

              <div className="weekly-hot-limits-pair">
                <label className="weekly-hot-field">
                  <span>Mac mini 心跳间隔</span>
                  <div className="weekly-hot-num-box">
                    <input type="number" min={5} max={360} aria-label="心跳间隔分钟数"
                      value={draft.heartbeatIntervalMinutes}
                      onChange={e => updateTopInt('heartbeatIntervalMinutes', e.target.value, 5, 360)}/>
                    <small>分钟 / 次</small>
                  </div>
                </label>
                <label className="weekly-hot-field">
                  <span>心跳随机浮动</span>
                  <div className="weekly-hot-num-box">
                    <input type="number" min={0} max={60} aria-label="心跳浮动分钟数"
                      value={draft.heartbeatJitterMinutes}
                      onChange={e => updateTopInt('heartbeatJitterMinutes', e.target.value, 0, 60)}/>
                    <small>± 分钟</small>
                  </div>
                </label>
              </div>
            </div>

            <div className="weekly-hot-section">
              <div className="weekly-hot-section-head">
                <div>
                  <h3>选入范围与数量上限</h3>
                  <p>控制只收录近期发布的高热作品，并限制单次入库体量避免刷屏。</p>
                </div>
              </div>

              <div className="weekly-hot-limits-grid">
                <div className="weekly-hot-field">
                  <span>原帖发布时间范围</span>
                  <div className="weekly-hot-window-row">
                    {WINDOW_PRESETS.map(days => (
                      <button key={days} type="button"
                        className={'weekly-hot-preset-btn' + (Number(draft.thresholds.publishWindowDays) === days ? ' is-active' : '')}
                        onClick={() => updateThresholdField('publishWindowDays', days, 365)}>
                        近 {days} 天
                      </button>
                    ))}
                    <label className="weekly-hot-num-inline">
                      <input type="number" min={1} max={365} aria-label="发布时间范围天数"
                        value={draft.thresholds.publishWindowDays}
                        onChange={e => updateThresholdField('publishWindowDays', e.target.value, 365)}/>
                      <small>天内</small>
                    </label>
                  </div>
                </div>

                <div className="weekly-hot-limits-pair">
                  <label className="weekly-hot-field">
                    <span>每词单平台上限</span>
                    <div className="weekly-hot-num-box">
                      <input type="number" min={1} max={100} aria-label="单关键词抓取上限"
                        value={draft.thresholds.maxItemsPerKeyword}
                        onChange={e => updateThresholdField('maxItemsPerKeyword', e.target.value, 100)}/>
                      <small>条 / 词</small>
                    </div>
                  </label>
                  <label className="weekly-hot-field">
                    <span>单次总入库上限</span>
                    <div className="weekly-hot-num-box">
                      <input type="number" min={1} max={500} aria-label="单次总入库上限"
                        value={draft.thresholds.maxItemsPerRun}
                        onChange={e => updateThresholdField('maxItemsPerRun', e.target.value, 500)}/>
                      <small>条 / 次</small>
                    </div>
                  </label>
                </div>

                <label className="weekly-hot-check-row">
                  <input type="checkbox" checked={draft.thresholds.enforceMinLikes}
                    onChange={e => {
                      setSavedNotice('')
                      setDraft(cur => ({
                        ...cur,
                        thresholds: { ...cur.thresholds, enforceMinLikes: e.target.checked },
                      }))
                    }}/>
                  <span>服务端入库二次校验：自动跳过低于下方对应平台点赞门槛的内容</span>
                </label>
              </div>
            </div>
          </div>

          <div className="weekly-hot-section">
            <div className="weekly-hot-section-head">
              <div>
                <h3>抓取平台与最低点赞门槛</h3>
                <p>按各平台日常互动体量分别设定选入门槛，取消勾选即可暂停对应平台。</p>
              </div>
            </div>
            <div className="weekly-hot-platforms-grid">
              {PLATFORM_OPTIONS.map(plat => {
                const enabled = draft.platforms.includes(plat.key)
                return (
                  <div key={plat.key} className={'weekly-hot-plat-card' + (enabled ? ' is-enabled' : ' is-disabled')}>
                    <label className="weekly-hot-plat-toggle">
                      <input type="checkbox" checked={enabled} onChange={() => togglePlatform(plat.key)}/>
                      <strong>{plat.label}</strong>
                      <small>{plat.hint}</small>
                    </label>
                    <label className="weekly-hot-plat-likes">
                      <span>最低点赞</span>
                      <div className="weekly-hot-num-box">
                        <input type="number" min={0} max={10000000} step={100}
                          aria-label={`${plat.label}最低点赞门槛`}
                          disabled={!enabled}
                          placeholder={plat.placeholder}
                          value={draft.thresholds.minLikes[plat.key]}
                          onChange={e => updateMinLikes(plat.key, e.target.value)}/>
                        <small>赞</small>
                      </div>
                    </label>
                  </div>
                )
              })}
            </div>
          </div>

          <div className="weekly-hot-section">
            <div className="weekly-hot-section-head">
              <div>
                <h3>搜索关键词（{draft.keywords.length} / 40）</h3>
                <p>抓取任务会依次在已启用平台按关键词搜索并校验高赞筛选条件。</p>
              </div>
              {draft.keywords.length === 0 && (
                <button type="button" className="weekly-hot-text-btn"
                  onClick={() => setDraft(cur => ({ ...cur, keywords: DEFAULT_WEEKLY_HOT_CONFIG.keywords }))}>
                  <Sparkles size={12}/>填入默认关键词
                </button>
              )}
            </div>

            <div className="weekly-hot-kw-list">
              {draft.keywords.length === 0 ? (
                <span className="weekly-hot-kw-empty">暂未添加关键词，请在下方输入并回车添加</span>
              ) : draft.keywords.map(kw => (
                <span key={kw} className="weekly-hot-kw-tag">
                  <span>#{kw}</span>
                  <button type="button" aria-label={`移除关键词 ${kw}`} onClick={() => removeKeyword(kw)}>
                    <X size={12}/>
                  </button>
                </span>
              ))}
            </div>

            <div className="weekly-hot-kw-add">
              <input type="text" maxLength={300}
                aria-label="新增搜索关键词"
                placeholder="输入关键词，回车添加（支持用逗号、顿号一次粘贴多个词）"
                value={keywordInput}
                onChange={e => setKeywordInput(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault()
                    appendKeywords(keywordInput)
                  }
                }}/>
              <Button type="button" size="sm" variant="outline"
                disabled={!keywordInput.trim() || draft.keywords.length >= 40}
                onClick={() => appendKeywords(keywordInput)}>
                <Plus size={14}/>添加关键词
              </Button>
            </div>
          </div>

          {error && <p className="form-error" role="alert">{error}</p>}

          <div className="weekly-hot-config-foot">
            <div className="weekly-hot-foot-meta">
              {savedNotice ? (
                <span className="weekly-hot-saved-inline" role="status"><Check size={14}/>{savedNotice}</span>
              ) : savedConfig.updatedAt ? (
                <span>
                  上次更新：{savedConfig.updatedBy?.name || '团队成员'} · {formatUpdatedTime(savedConfig.updatedAt)}
                </span>
              ) : (
                <span>当前使用默认抓取配置 · Mac mini 每 {savedConfig.heartbeatIntervalMinutes} 分钟（±{savedConfig.heartbeatJitterMinutes}分浮动）同步一次</span>
              )}
              <a href="#monitor" className="weekly-hot-monitor-link">查看 Mac mini 状态与任务队列 →</a>
            </div>

            <div className="weekly-hot-foot-actions">
              {isDirty && (
                <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={resetDraft}>
                  <RotateCcw size={13}/>放弃未保存修改
                </Button>
              )}
              <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>
                收起
              </Button>
              <Button type="submit" size="sm" disabled={saving || !isDirty}>
                <Check size={14}/>{saving ? '保存中…' : '保存抓取规则'}
              </Button>
            </div>
          </div>
        </form>
      )}
    </Card>
  )
}
