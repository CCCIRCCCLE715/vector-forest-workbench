import React, { useEffect, useMemo, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  Check, ChevronRight, Flame, Play, Plus, SlidersHorizontal, Sparkles, X,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import './topics.css'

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
  keywords: ['AI', 'AI教程', 'AI工具', 'Coding', '编程', 'Vibe Coding', 'AI 视频', 'AI 视频教程', 'AIGC', 'AI 设计'],
  thresholds: {
    minLikes: {
      xiaohongshu: 1000,
      douyin: 5000,
      bilibili: 2000,
      x: 500,
      tiktok: 5000,
      instagram: 2000,
    },
    publishWindowDays: 7,
    maxItemsPerKeyword: 10,
    maxItemsPerRun: 50,
    enforceMinLikes: true,
  },
  overseas: {
    autoBookmark: true,
    feedStepsPerPlatform: 16,
    xSearchKeywords: ['AI video', 'Vibe Coding', 'ComfyUI'],
  },
  updatedAt: null,
  updatedBy: null,
}

const CORE_FREQUENCY_OPTIONS = [
  { value: 'weekly', label: '每周一次' },
  { value: 'twice_weekly', label: '每周多次' },
  { value: 'daily', label: '每天' },
]

const ALL_FREQUENCY_VALUES = ['weekly', 'twice_weekly', 'every_3_days', 'daily']

const WEEKDAY_OPTIONS = [
  { value: 1, short: '一', full: '周一' },
  { value: 2, short: '二', full: '周二' },
  { value: 3, short: '三', full: '周三' },
  { value: 4, short: '四', full: '周四' },
  { value: 5, short: '五', full: '周五' },
  { value: 6, short: '六', full: '周六' },
  { value: 7, short: '日', full: '周日' },
]

const PLATFORM_OPTIONS = [
  { key: 'xiaohongshu', label: '小红书', placeholder: '1000', modeHint: '关键词周高赞' },
  { key: 'douyin', label: '抖音', placeholder: '5000', modeHint: '关键词周高赞' },
  { key: 'bilibili', label: 'B站', placeholder: '2000', modeHint: '关键词周高赞' },
  { key: 'x', label: 'X (Twitter)', placeholder: '500', modeHint: '周高赞检索 + 刷流自动书签', overseas: true },
  { key: 'tiktok', label: 'TikTok', placeholder: '5000', modeHint: 'For You 慢速刷流 + 自动收藏', overseas: true },
  { key: 'instagram', label: 'Instagram', placeholder: '2000', modeHint: 'Reels 慢速刷流 + 自动收藏', overseas: true },
]

const WINDOW_PRESETS = [7, 14, 30]

function mergeWithDefaults(raw) {
  const base = DEFAULT_WEEKLY_HOT_CONFIG
  if (!raw || typeof raw !== 'object') return base
  const thresh = raw.thresholds && typeof raw.thresholds === 'object' ? raw.thresholds : {}
  const minLikes = thresh.minLikes && typeof thresh.minLikes === 'object' ? thresh.minLikes : {}
  return {
    revision: Number(raw.revision) || 0,
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    frequency: ALL_FREQUENCY_VALUES.includes(raw.frequency) ? raw.frequency : base.frequency,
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
        x: Number.isFinite(Number(minLikes.x)) ? Number(minLikes.x) : base.thresholds.minLikes.x,
        tiktok: Number.isFinite(Number(minLikes.tiktok)) ? Number(minLikes.tiktok) : base.thresholds.minLikes.tiktok,
        instagram: Number.isFinite(Number(minLikes.instagram)) ? Number(minLikes.instagram) : base.thresholds.minLikes.instagram,
      },
      publishWindowDays: Number.isFinite(Number(thresh.publishWindowDays)) ? Number(thresh.publishWindowDays) : base.thresholds.publishWindowDays,
      maxItemsPerKeyword: Number.isFinite(Number(thresh.maxItemsPerKeyword)) ? Number(thresh.maxItemsPerKeyword) : base.thresholds.maxItemsPerKeyword,
      maxItemsPerRun: Number.isFinite(Number(thresh.maxItemsPerRun)) ? Number(thresh.maxItemsPerRun) : base.thresholds.maxItemsPerRun,
      enforceMinLikes: thresh.enforceMinLikes !== undefined ? Boolean(thresh.enforceMinLikes) : base.thresholds.enforceMinLikes,
    },
    overseas: {
      autoBookmark: raw.overseas?.autoBookmark !== undefined ? Boolean(raw.overseas.autoBookmark) : base.overseas.autoBookmark,
      feedStepsPerPlatform: Number.isFinite(Number(raw.overseas?.feedStepsPerPlatform)) ? Number(raw.overseas.feedStepsPerPlatform) : base.overseas.feedStepsPerPlatform,
      xSearchKeywords: Array.isArray(raw.overseas?.xSearchKeywords) ? raw.overseas.xSearchKeywords : base.overseas.xSearchKeywords,
    },
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || null,
  }
}

export function formatWeeklyHotSchedule(cfg) {
  const normalized = mergeWithDefaults(cfg)
  if (!normalized.enabled) return '已暂停自动抓取'
  const time = normalized.runTime || '09:00'
  if (normalized.frequency === 'daily') return `每天 ${time}`
  if (normalized.frequency === 'every_3_days') return `每 3 天 ${time}`
  const dayNames = (normalized.weekdays || [3])
    .map(d => WEEKDAY_OPTIONS.find(w => w.value === d)?.full)
    .filter(Boolean)
  if (normalized.frequency === 'weekly') {
    return `每${dayNames[0] || '周三'} ${time}`
  }
  return `每${dayNames.join('、') || '周三'} ${time}`
}

function formatCompactCount(num) {
  const n = Number(num) || 0
  if (n >= 10000 && n % 1000 === 0) return `${(n / 10000).toFixed(n % 10000 === 0 ? 0 : 1)}w`
  return n.toLocaleString('zh-CN')
}

function parseInputKeywords(raw) {
  return String(raw || '')
    .split(/[,，、;\n\r]+/)
    .map(s => s.trim().replace(/^#+/, '').trim().slice(0, 40))
    .filter(Boolean)
}

export default function WeeklyHotConfigPanel({ config, refreshAuth, onSaved, onEnqueued, variant = 'default' }) {
  const savedConfig = useMemo(() => mergeWithDefaults(config), [config])
  const [open, setOpen] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [draft, setDraft] = useState(savedConfig)
  const [keywordInput, setKeywordInput] = useState('')
  const [xKeywordInput, setXKeywordInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [enqueueing, setEnqueueing] = useState(false)
  const [queueFeedback, setQueueFeedback] = useState('')
  const [error, setError] = useState('')
  const [savedNotice, setSavedNotice] = useState('')

  useEffect(() => {
    if (!open) {
      setDraft(savedConfig)
      setKeywordInput('')
      setXKeywordInput('')
      setAdvancedOpen(false)
      setError('')
    }
  }, [savedConfig, open])

  const activePlatformSummaries = useMemo(() => {
    return PLATFORM_OPTIONS
      .filter(p => savedConfig.platforms.includes(p.key))
      .map(p => `${p.label} ≥${formatCompactCount(savedConfig.thresholds.minLikes[p.key])}赞`)
  }, [savedConfig])

  const savedHasDomestic = useMemo(() =>
    savedConfig.platforms.some(k => !['x', 'tiktok', 'instagram'].includes(k)),
  [savedConfig.platforms])

  const isDirty = useMemo(() => {
    const a = JSON.stringify({ ...draft, revision: 0, updatedAt: null, updatedBy: null })
    const b = JSON.stringify({ ...savedConfig, revision: 0, updatedAt: null, updatedBy: null })
    return a !== b || Boolean(keywordInput.trim()) || Boolean(xKeywordInput.trim())
  }, [draft, savedConfig, keywordInput, xKeywordInput])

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

  function sanitizeDigitDraft(rawVal) {
    if (rawVal === '' || rawVal === null || rawVal === undefined) return ''
    return String(rawVal).replace(/[^\d]/g, '')
  }

  function clampIntValue(rawVal, min, max, fallback) {
    if (rawVal === '' || rawVal === null || rawVal === undefined) return fallback
    const num = Number(rawVal)
    if (!Number.isFinite(num)) return fallback
    return Math.max(min, Math.min(max, Math.floor(num)))
  }

  function updateTopInt(field, rawVal) {
    setSavedNotice('')
    setDraft(cur => ({ ...cur, [field]: sanitizeDigitDraft(rawVal) }))
  }

  function blurTopInt(field, min, max, fallback) {
    setDraft(cur => ({ ...cur, [field]: clampIntValue(cur[field], min, max, fallback) }))
  }

  function updateMinLikes(key, rawVal) {
    setSavedNotice('')
    setDraft(cur => ({
      ...cur,
      thresholds: {
        ...cur.thresholds,
        minLikes: {
          ...cur.thresholds.minLikes,
          [key]: sanitizeDigitDraft(rawVal),
        },
      },
    }))
  }

  function blurMinLikes(key, fallback = 0) {
    setDraft(cur => ({
      ...cur,
      thresholds: {
        ...cur.thresholds,
        minLikes: {
          ...cur.thresholds.minLikes,
          [key]: clampIntValue(cur.thresholds.minLikes[key], 0, 10000000, fallback),
        },
      },
    }))
  }

  function updateThresholdField(field, rawVal) {
    setSavedNotice('')
    setDraft(cur => ({
      ...cur,
      thresholds: {
        ...cur.thresholds,
        [field]: typeof rawVal === 'number' ? rawVal : sanitizeDigitDraft(rawVal),
      },
    }))
  }

  function blurThresholdField(field, min, max, fallback) {
    setDraft(cur => ({
      ...cur,
      thresholds: {
        ...cur.thresholds,
        [field]: clampIntValue(cur.thresholds[field], min, max, fallback),
      },
    }))
  }

  function appendXKeywords(rawText) {
    const incoming = parseInputKeywords(rawText)
    if (!incoming.length) return
    setSavedNotice('')
    setDraft(cur => {
      const baseList = Array.isArray(cur.overseas?.xSearchKeywords) ? cur.overseas.xSearchKeywords : []
      const seen = new Set(baseList.map(k => k.toLowerCase()))
      const next = [...baseList]
      for (const kw of incoming) {
        if (seen.has(kw.toLowerCase())) continue
        seen.add(kw.toLowerCase())
        next.push(kw)
        if (next.length >= 20) break
      }
      return {
        ...cur,
        overseas: { ...(cur.overseas || DEFAULT_WEEKLY_HOT_CONFIG.overseas), xSearchKeywords: next },
      }
    })
    setXKeywordInput('')
  }

  function removeXKeyword(target) {
    setSavedNotice('')
    setDraft(cur => {
      const baseList = Array.isArray(cur.overseas?.xSearchKeywords) ? cur.overseas.xSearchKeywords : []
      return {
        ...cur,
        overseas: {
          ...(cur.overseas || DEFAULT_WEEKLY_HOT_CONFIG.overseas),
          xSearchKeywords: baseList.filter(k => k !== target),
        },
      }
    })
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
      if (json.monitor) onEnqueued?.(json.monitor)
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

    let mergedXKeywords = Array.isArray(draft.overseas?.xSearchKeywords)
      ? draft.overseas.xSearchKeywords
      : DEFAULT_WEEKLY_HOT_CONFIG.overseas.xSearchKeywords
    if (xKeywordInput.trim()) {
      const extraX = parseInputKeywords(xKeywordInput)
      const seenX = new Set(mergedXKeywords.map(k => k.toLowerCase()))
      mergedXKeywords = [...mergedXKeywords]
      for (const kw of extraX) {
        if (!seenX.has(kw.toLowerCase()) && mergedXKeywords.length < 20) {
          seenX.add(kw.toLowerCase())
          mergedXKeywords.push(kw)
        }
      }
    }

    const hasDomestic = draft.platforms.some(k => !['x', 'tiktok', 'instagram'].includes(k))
    if (draft.enabled && draft.platforms.length === 0) {
      setError('启用自动抓取时，请至少开启一个抓取平台')
      return
    }
    if (draft.enabled && hasDomestic && mergedKeywords.length === 0) {
      setError('开启国内搜索平台时，请至少添加一个搜索关键词')
      return
    }

    const rawSteps = draft.overseas?.feedStepsPerPlatform
    if (rawSteps !== undefined && rawSteps !== '' && (Number(rawSteps) < 3 || Number(rawSteps) > 60)) {
      setError('海外单平台滚动步数须在 3 ~ 60 步之间')
      return
    }
    const rawMaxRun = draft.thresholds.maxItemsPerRun
    if (rawMaxRun !== undefined && rawMaxRun !== '' && (Number(rawMaxRun) < 1 || Number(rawMaxRun) > 500)) {
      setError('单次最多入库条数须在 1 ~ 500 条之间')
      return
    }
    const rawJitter = draft.scheduleJitterMinutes
    if (rawJitter !== undefined && rawJitter !== '' && (Number(rawJitter) < 0 || Number(rawJitter) > 240)) {
      setError('时间随机浮动范围须在 0 ~ 240 分钟之间')
      return
    }

    setSaving(true)
    setError('')
    setSavedNotice('')
    try {
      const hbInterval = clampIntValue(draft.heartbeatIntervalMinutes, 5, 360, 60)
      const hbJitter = clampIntValue(draft.heartbeatJitterMinutes, 0, Math.floor(hbInterval / 2), 10)
      const payload = {
        enabled: draft.enabled,
        frequency: draft.frequency,
        weekdays: draft.weekdays,
        runTime: draft.runTime || '09:00',
        scheduleJitterMinutes: clampIntValue(draft.scheduleJitterMinutes, 0, 240, 30),
        heartbeatIntervalMinutes: hbInterval,
        heartbeatJitterMinutes: hbJitter,
        platforms: draft.platforms,
        keywords: mergedKeywords,
        thresholds: {
          minLikes: {
            xiaohongshu: clampIntValue(draft.thresholds.minLikes.xiaohongshu, 0, 10000000, 0),
            douyin: clampIntValue(draft.thresholds.minLikes.douyin, 0, 10000000, 0),
            bilibili: clampIntValue(draft.thresholds.minLikes.bilibili, 0, 10000000, 0),
            x: clampIntValue(draft.thresholds.minLikes.x, 0, 10000000, 0),
            tiktok: clampIntValue(draft.thresholds.minLikes.tiktok, 0, 10000000, 0),
            instagram: clampIntValue(draft.thresholds.minLikes.instagram, 0, 10000000, 0),
          },
          publishWindowDays: clampIntValue(draft.thresholds.publishWindowDays, 1, 365, 7),
          maxItemsPerKeyword: clampIntValue(draft.thresholds.maxItemsPerKeyword, 1, 100, 10),
          maxItemsPerRun: clampIntValue(draft.thresholds.maxItemsPerRun, 1, 500, 50),
          enforceMinLikes: Boolean(draft.thresholds.enforceMinLikes),
        },
        overseas: {
          autoBookmark: Boolean(draft.overseas?.autoBookmark ?? true),
          feedStepsPerPlatform: clampIntValue(draft.overseas?.feedStepsPerPlatform, 3, 60, 16),
          xSearchKeywords: mergedXKeywords,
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
      setXKeywordInput('')
      onSaved?.(next)
      setSavedNotice('抓取规则已保存')
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const showWeekdays = draft.frequency === 'weekly' || draft.frequency === 'twice_weekly'
  const freqChoices = draft.frequency === 'every_3_days'
    ? [...CORE_FREQUENCY_OPTIONS, { value: 'every_3_days', label: '每3天' }]
    : CORE_FREQUENCY_OPTIONS

  return (
    <>
      {variant === 'ops-minimal' ? (
        <div className="ops-minimal-rule-bar">
          <div className="ops-minimal-rule-left">
            <i className={'ops-lamp-dot ' + (savedConfig.enabled ? 'is-green' : 'is-yellow')} aria-hidden="true"/>
            <strong>自动抓取</strong>
            <span className="ops-minimal-rule-time numeric">{formatWeeklyHotSchedule(savedConfig)}</span>
            {savedNotice && !open && (
              <span className="ops-minimal-rule-saved" role="status">已保存</span>
            )}
          </div>
          <Button type="button" size="xs" variant="outline"
            onClick={() => {
              setDraft(savedConfig)
              setError('')
              setOpen(true)
            }}>
            配置
          </Button>
        </div>
      ) : (
        <div className="weekly-hot-compact-bar weekly-hot-config-bar">
          <div className="weekly-hot-config-summary">
            <span className="weekly-hot-config-badge">
              <Flame size={14}/>
              <strong>高赞自动抓取</strong>
            </span>
            <span className={'weekly-hot-status-pill' + (savedConfig.enabled ? ' is-on' : ' is-off')}>
              {savedConfig.enabled ? '已启用' : '已暂停'}
            </span>
            {queueFeedback && (
              <a href="#monitor" className="weekly-hot-saved-inline">
                <Check size={13}/>{queueFeedback} · 查看队列 →
              </a>
            )}
            {savedNotice && !open && !queueFeedback && (
              <span className="weekly-hot-saved-inline" role="status">
                <Check size={13}/>规则已更新
              </span>
            )}
          </div>

          <div className="weekly-hot-config-bar-actions">
            <Button type="button" size="sm" variant="ghost"
              disabled={enqueueing || savedConfig.platforms.length === 0 || (savedHasDomestic && savedConfig.keywords.length === 0)}
              title="向 Mac mini 任务队列派发一次高赞抓取任务"
              onClick={quickEnqueue}>
              <Play size={13}/>
              <span>{enqueueing ? '入队中…' : '派发到队列'}</span>
            </Button>
            <Button type="button" size="sm" variant="outline"
              onClick={() => {
                setDraft(savedConfig)
                setError('')
                setOpen(true)
              }}>
              <SlidersHorizontal size={13}/>
              <span>配置抓取规则</span>
            </Button>
          </div>
        </div>
      )}

      <Dialog.Root open={open} onOpenChange={nextOpen => { if (!saving) setOpen(nextOpen) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content weekly-hot-dialog">
            <div className="weekly-hot-dialog-top">
              <div className="dialog-head">
                <Dialog.Title>高赞自动抓取规则</Dialog.Title>
                <Dialog.Description>
                  {formatWeeklyHotSchedule(savedConfig)}
                  {activePlatformSummaries.length > 0 ? ` · ${activePlatformSummaries.join(' · ')}` : ''}
                </Dialog.Description>
              </div>
              <label className={'weekly-hot-switch' + (draft.enabled ? ' is-on' : '')}>
                <input type="checkbox" checked={draft.enabled}
                  onChange={e => { setSavedNotice(''); setDraft(cur => ({ ...cur, enabled: e.target.checked })) }}/>
                <span>{draft.enabled ? '自动抓取已开启' : '已暂停'}</span>
              </label>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭抓取规则弹窗"><X size={18}/></Dialog.Close>

            <form className="weekly-hot-config-form" onSubmit={saveConfig} aria-label="高赞自动抓取规则设置">
              {/* 1. 抓取时间（极简内联一行） */}
              <div className={'weekly-hot-clean-group' + (!draft.enabled ? ' is-muted' : '')}>
                <div className="weekly-hot-group-title">抓取时间</div>
                <div className="weekly-hot-inline-schedule">
                  <div className="weekly-hot-seg" role="radiogroup" aria-label="抓取频率">
                    {freqChoices.map(opt => (
                      <button key={opt.value} type="button"
                        className={'weekly-hot-freq-btn' + (draft.frequency === opt.value ? ' is-active' : '')}
                        aria-pressed={draft.frequency === opt.value}
                        onClick={() => handleFrequencyChange(opt.value)}>
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  {showWeekdays && (
                    <div className="weekly-hot-weekdays" role="group" aria-label="执行星期">
                      {WEEKDAY_OPTIONS.map(day => {
                        const active = draft.weekdays.includes(day.value)
                        return (
                          <button key={day.value} type="button"
                            className={'weekly-hot-day-chip' + (active ? ' is-active' : '')}
                            aria-pressed={active}
                            title={day.full}
                            onClick={() => toggleWeekday(day.value)}>
                            {day.short}
                          </button>
                        )
                      })}
                    </div>
                  )}
                  <input type="time" className="weekly-hot-time-input" aria-label="执行时间" value={draft.runTime}
                    onChange={e => { setSavedNotice(''); setDraft(cur => ({ ...cur, runTime: e.target.value || '09:00' })) }}/>
                </div>
              </div>

              {/* 2. 平台与点赞门槛（国内搜索 + 海外低频刷流自动收藏） */}
              <div className="weekly-hot-clean-group">
                <div className="weekly-hot-group-title">国内外平台与点赞门槛</div>
                <div className="weekly-hot-plat-rows">
                  {PLATFORM_OPTIONS.map(plat => {
                    const enabled = draft.platforms.includes(plat.key)
                    return (
                      <div key={plat.key} className={'weekly-hot-plat-row' + (enabled ? ' is-enabled' : '')}>
                        <label className="weekly-hot-plat-check">
                          <input type="checkbox" checked={enabled} onChange={() => togglePlatform(plat.key)}/>
                          <strong>{plat.label}</strong>
                          <small style={{ color: 'var(--muted-foreground)', fontWeight: 450, marginLeft: 4 }}>{plat.modeHint}</small>
                        </label>
                        {enabled ? (
                          <label className="weekly-hot-plat-threshold">
                            <span>最低</span>
                            <input type="number" min={0} max={10000000} step={100}
                              aria-label={`${plat.label}最低点赞门槛`}
                              placeholder={plat.placeholder}
                              value={draft.thresholds.minLikes[plat.key]}
                              onChange={e => updateMinLikes(plat.key, e.target.value)}
                              onBlur={() => blurMinLikes(plat.key, 0)}/>
                            <span>赞</span>
                          </label>
                        ) : (
                          <span className="weekly-hot-plat-off-hint">未启用</span>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* 3. 搜索关键词 */}
              <div className="weekly-hot-clean-group">
                <div className="weekly-hot-group-head">
                  <div className="weekly-hot-group-title">搜索关键词（{draft.keywords.length}）</div>
                  {draft.keywords.length === 0 && (
                    <button type="button" className="weekly-hot-text-btn"
                      onClick={() => setDraft(cur => ({ ...cur, keywords: DEFAULT_WEEKLY_HOT_CONFIG.keywords }))}>
                      <Sparkles size={12}/>恢复默认词
                    </button>
                  )}
                </div>
                <div className="weekly-hot-kw-list">
                  {draft.keywords.map(kw => (
                    <span key={kw} className="weekly-hot-kw-tag">
                      <span>{kw}</span>
                      <button type="button" aria-label={`移除关键词 ${kw}`} onClick={() => removeKeyword(kw)}>
                        <X size={11}/>
                      </button>
                    </span>
                  ))}
                  <div className="weekly-hot-kw-inline-add">
                    <input type="text" maxLength={300}
                      aria-label="新增搜索关键词"
                      placeholder="输入新词回车添加…"
                      value={keywordInput}
                      onChange={e => setKeywordInput(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                          e.preventDefault()
                          appendKeywords(keywordInput)
                        }
                      }}/>
                    {keywordInput.trim() && (
                      <button type="button" className="weekly-hot-kw-confirm" onClick={() => appendKeywords(keywordInput)}>
                        <Plus size={12}/>添加
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {draft.platforms.includes('x') && (
                <div className="weekly-hot-clean-group">
                  <div className="weekly-hot-group-head">
                    <div className="weekly-hot-group-title">
                      X 周高赞搜索词（{(draft.overseas?.xSearchKeywords || []).length}，单轮最多轮换 3 词防风控，留空仅刷推荐流）
                    </div>
                    {(draft.overseas?.xSearchKeywords || []).length === 0 && (
                      <button type="button" className="weekly-hot-text-btn"
                        onClick={() => setDraft(cur => ({
                          ...cur,
                          overseas: { ...(cur.overseas || DEFAULT_WEEKLY_HOT_CONFIG.overseas), xSearchKeywords: DEFAULT_WEEKLY_HOT_CONFIG.overseas.xSearchKeywords },
                        }))}>
                        <Sparkles size={12}/>恢复默认 X 搜索词
                      </button>
                    )}
                  </div>
                  <div className="weekly-hot-kw-list">
                    {(draft.overseas?.xSearchKeywords || []).map(kw => (
                      <span key={kw} className="weekly-hot-kw-tag">
                        <span>{kw}</span>
                        <button type="button" aria-label={`移除 X 关键词 ${kw}`} onClick={() => removeXKeyword(kw)}>
                          <X size={11}/>
                        </button>
                      </span>
                    ))}
                    <div className="weekly-hot-kw-inline-add">
                      <input type="text" maxLength={200}
                        aria-label="新增 X 搜索关键词"
                        placeholder="输入 X 英文/中文检索词回车添加（可全部清空）…"
                        value={xKeywordInput}
                        onChange={e => setXKeywordInput(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                            e.preventDefault()
                            appendXKeywords(xKeywordInput)
                          }
                        }}/>
                      {xKeywordInput.trim() && (
                        <button type="button" className="weekly-hot-kw-confirm" onClick={() => appendXKeywords(xKeywordInput)}>
                          <Plus size={12}/>添加
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* 4. 渐进式披露：次要低频参数默认折叠隐藏 */}
              <div className="weekly-hot-advanced-box">
                <button type="button" className="weekly-hot-advanced-toggle"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen(v => !v)}>
                  <ChevronRight size={14} className={'weekly-hot-adv-arrow' + (advancedOpen ? ' is-open' : '')}/>
                  <span>高级选项</span>
                  <small>
                    近 {draft.thresholds.publishWindowDays} 天新帖 · 单次最多 {draft.thresholds.maxItemsPerRun} 条
                    {Number(draft.scheduleJitterMinutes) > 0 ? ` · ±${draft.scheduleJitterMinutes}分防风控浮动` : ''}
                  </small>
                </button>

                {advancedOpen && (
                  <div className="weekly-hot-advanced-body">
                    <div className="weekly-hot-adv-row">
                      <span>原帖发布时间</span>
                      <div className="weekly-hot-seg">
                        {WINDOW_PRESETS.map(days => (
                          <button key={days} type="button"
                            className={'weekly-hot-freq-btn' + (Number(draft.thresholds.publishWindowDays) === days ? ' is-active' : '')}
                            onClick={() => updateThresholdField('publishWindowDays', days)}>
                            近 {days} 天
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="weekly-hot-adv-row">
                      <span>单次最多入库</span>
                      <label className="weekly-hot-plat-threshold">
                        <input type="number" min={1} max={500} aria-label="单次总入库上限"
                          value={draft.thresholds.maxItemsPerRun}
                          onChange={e => updateThresholdField('maxItemsPerRun', e.target.value)}
                          onBlur={() => blurThresholdField('maxItemsPerRun', 1, 500, 50)}/>
                        <span>条</span>
                      </label>
                    </div>
                    <div className="weekly-hot-adv-row">
                      <span>海外原站自动收藏</span>
                      <label className="weekly-hot-plat-check" style={{ fontSize: 12 }}>
                        <input type="checkbox"
                          checked={Boolean(draft.overseas?.autoBookmark ?? true)}
                          onChange={e => {
                            setSavedNotice('')
                            setDraft(cur => ({
                              ...cur,
                              overseas: { ...(cur.overseas || DEFAULT_WEEKLY_HOT_CONFIG.overseas), autoBookmark: e.target.checked },
                            }))
                          }}/>
                        <span>刷到高赞达标帖时顺手点原站收藏 / 书签（养号训算法）</span>
                      </label>
                    </div>
                    <div className="weekly-hot-adv-row">
                      <span>海外单平台滚动步数</span>
                      <label className="weekly-hot-plat-threshold">
                        <input type="number" min={3} max={60} aria-label="海外单平台滚动步数"
                          value={draft.overseas?.feedStepsPerPlatform ?? 16}
                          onChange={e => {
                            setSavedNotice('')
                            const v = sanitizeDigitDraft(e.target.value)
                            setDraft(cur => ({
                              ...cur,
                              overseas: { ...(cur.overseas || DEFAULT_WEEKLY_HOT_CONFIG.overseas), feedStepsPerPlatform: v },
                            }))
                          }}
                          onBlur={() => {
                            setDraft(cur => ({
                              ...cur,
                              overseas: {
                                ...(cur.overseas || DEFAULT_WEEKLY_HOT_CONFIG.overseas),
                                feedStepsPerPlatform: clampIntValue(cur.overseas?.feedStepsPerPlatform, 3, 60, 16),
                              },
                            }))
                          }}/>
                        <span>步 / 轮</span>
                      </label>
                      <small style={{ width: '100%', fontSize: 11.5, color: 'var(--muted-foreground)', lineHeight: 1.45 }}>
                        TikTok / IG 按该步数逐条下滑；X 单词检索约按 1/4 步（1~12 步）、推荐流约按 1/3 步（1~15 步）缩放；入库条数受上方总上限控制。
                      </small>
                    </div>
                    <div className="weekly-hot-adv-row">
                      <span>时间随机浮动</span>
                      <label className="weekly-hot-plat-threshold">
                        <span>±</span>
                        <input type="number" min={0} max={240} aria-label="定时随机浮动分钟数"
                          value={draft.scheduleJitterMinutes}
                          onChange={e => updateTopInt('scheduleJitterMinutes', e.target.value)}
                          onBlur={() => blurTopInt('scheduleJitterMinutes', 0, 240, 30)}/>
                        <span>分钟</span>
                      </label>
                    </div>
                  </div>
                )}
              </div>

              {error && <p className="form-error" role="alert">{error}</p>}

              <div className="weekly-hot-config-foot">
                <div className="weekly-hot-foot-meta">
                  {savedNotice ? (
                    <span className="weekly-hot-saved-inline" role="status"><Check size={14}/>{savedNotice}</span>
                  ) : variant === 'ops-minimal' ? (
                    <span className="muted" style={{ fontSize: 12 }}>Mac mini 下次心跳或领单时自动同步最新规则</span>
                  ) : (
                    <a href="#monitor" className="weekly-hot-monitor-link" onClick={() => setOpen(false)}>
                      查看抓取机状态与队列 →
                    </a>
                  )}
                </div>

                <div className="weekly-hot-foot-actions">
                  <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>
                    关闭
                  </Button>
                  <Button type="submit" size="sm" disabled={saving || !isDirty}>
                    <Check size={14}/>{saving ? '保存中…' : '保存抓取规则'}
                  </Button>
                </div>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  )
}
