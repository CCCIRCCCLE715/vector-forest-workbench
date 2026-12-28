import React, { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  Check, ChevronRight, Flame, Play, Plus, SlidersHorizontal, Sparkles, Trash2, X,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { useAccount } from './Account.jsx'
import { canUserViewModule } from './modules.js'
import './topics.css'

export const RULE_MODE_OPTIONS = [
  { value: 'search', label: '关键词检索', hint: '按搜索词抓高赞内容' },
  { value: 'feed', label: '慢速刷流', hint: '刷推荐流（含 YouTube 首页）+ 自动收藏' },
  { value: 'favorites', label: '点赞 / 收藏', hint: '同步 YouTube 点赞与稍后观看' },
  { value: 'trending', label: '开源榜单', hint: 'GitHub 周星标榜与 HelloGitHub 精选' },
  { value: 'target', label: '特定博主 / 网站', hint: '定点追更指定主页或网页' },
  { value: 'summary', label: '选题分析总结', hint: '汇总本周参考并组合生成候选选题简报' },
]

export const SUMMARY_SCOPE_OPTIONS = [
  { value: 'current_week', label: '本周新增参考（周四～周三）' },
  { value: 'recent_7d', label: '近 7 天参考' },
  { value: 'recent_14d', label: '近 14 天参考' },
]

export const DEFAULT_SUMMARY_CONFIG = {
  scope: 'current_week',
  includeHistoryRecall: true,
  proposalCount: 5,
}

export const SEARCH_PLATFORM_OPTIONS = [
  { key: 'xiaohongshu', label: '小红书', placeholder: '2000', modeHint: '关键词周高赞' },
  { key: 'douyin', label: '抖音', placeholder: '2000', modeHint: '关键词周高赞' },
  { key: 'bilibili', label: 'B站', placeholder: '2000', modeHint: '关键词周高赞' },
  { key: 'x', label: 'X (Twitter)', placeholder: '500', modeHint: '关键词高赞检索', overseas: true },
  { key: 'youtube', label: 'YouTube', placeholder: '500', modeHint: '关键词高赞视频（未登录也可抓）', overseas: true },
]

export const TRENDING_PLATFORM_OPTIONS = [
  { key: 'github', label: 'GitHub 周榜', placeholder: '200', modeHint: '每周新增 Star 最多项目（免扫码）', unit: '新增星' },
  { key: 'hellogithub', label: 'HelloGitHub', placeholder: '50', modeHint: '中文精选与我们相关的开源项目（免扫码）', unit: '星标' },
]

export const FEED_PLATFORM_OPTIONS = [
  { key: 'x', label: 'X (Twitter)', placeholder: '500', modeHint: 'For You 推荐流 + 自动书签', overseas: true },
  { key: 'tiktok', label: 'TikTok', placeholder: '5000', modeHint: 'For You 慢速刷流 + 自动收藏', overseas: true },
  { key: 'instagram', label: 'Instagram', placeholder: '2000', modeHint: 'Reels 慢速刷流 + 自动收藏', overseas: true },
  { key: 'youtube', label: 'YouTube', placeholder: '500', modeHint: '首页个性化推荐流 + 自动稍后观看（需登录）', overseas: true },
]

export const FAVORITES_PLATFORM_OPTIONS = [
  { key: 'youtube', label: 'YouTube 点赞与稍后观看', placeholder: '500', modeHint: '读取已登录账号「赞过的视频」与「稍后观看」（需登录）', overseas: true },
]

export const TARGET_PLATFORM_CHOICES = [
  { key: 'auto', label: '自动识别链接' },
  { key: 'x', label: 'X 博主账号' },
  { key: 'youtube', label: 'YouTube 频道' },
  { key: 'website', label: '公开网站 / RSS' },
]

const ALL_PLATFORM_LABELS = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  bilibili: 'B站',
  x: 'X',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  youtube: 'YouTube',
  github: 'GitHub 周榜',
  hellogithub: 'HelloGitHub',
  website: '网站',
}

const DEFAULT_THRESHOLDS = {
  minLikes: {
    xiaohongshu: 2000,
    douyin: 2000,
    bilibili: 2000,
    x: 500,
    tiktok: 5000,
    instagram: 2000,
    youtube: 500,
    github: 200,
    hellogithub: 50,
  },
  publishWindowDays: 7,
  maxItemsPerKeyword: 10,
  maxItemsPerRun: 50,
  enforceMinLikes: true,
}

const DEFAULT_OVERSEAS = {
  autoBookmark: true,
  feedStepsPerPlatform: 25,
  xSearchKeywords: ['AI video', 'Vibe Coding', 'ComfyUI'],
}

export const DEFAULT_HUANGBAI_PROFILE_PROMPT = [
  '【账号定位】',
  '我是黄白，一个很会玩 AI 的设计师。面向对 AI 工具、设计与视觉创作、效率玩法感兴趣的普通创作者、设计师和 AI 玩家，做“前 3 秒一眼看懂惊艳成果、看完就能照做”的实操教程与高完成度案例。',
  '注意：我们最终产出以教程为主，但参考视频本身不一定非得是教程——只要它是一个非常出色的作品案例（case），适合拿来做我们视频的开头钩子、惊艳效果演示或创意改编参考，同样高度适合入选。',
  '',
  '【6 大类内容范围与默认偏好（具体生效权重、比例与门槛以结构化配置为准）】',
  '- 默认高权重（核心主菜）：AIGC教程、VibeCoding教程。包括 AI 视频/生图/3D/配音音效/角色一致/实拍转电影感与超现实/短剧与定格动画等新模型实战与惊艳案例，以及用 AI 写互动网页、小游戏、3D 视差网站、实用桌面或手机自动化小工具等直观可见的成品与交互。',
  '- 默认中权重：设计教程、AI办公教程、AI内容。包括普通照片变高级海报、配色与印刷质感、高点击封面、动效包装、Blender 与 AI 3D 结合；把真实工作或生活痛点变成自动化工作流或可复用技能；以及有强视觉反差、强情绪张力的 AI 创意短片和重磅新品实测。',
  '- 其他灵感（默认严格控量、仅选最优秀的）：挑最顶尖、视觉冲击力极强或创意巧思拉满的作品，用来作为我们教程的开头钩子或改编案例。',
  '',
  '【优先入选标准】',
  '- 教程与案例转化度高：既欢迎可直接拆成 3 步左右实操的教程，也欢迎本身不是教程、但效果极其炸裂、可直接拿来当黄白视频开头或示范 case 的好作品。',
  '- 结果可视化强：前 3 秒一眼看懂亮点，画面干净有审美、前后对比明显、有巧思或“邪修”捷径。',
  '- 有新意与时效：优先新工具、新玩法、反直觉创意与高完成度作品。',
].join('\n')

export const CURATION_CATEGORY_KEYS = ['AIGC教程', 'VibeCoding教程', '设计教程', 'AI办公教程', 'AI内容', '其他灵感']

export const DEFAULT_CATEGORY_WEIGHTS = {
  AIGC教程: 'high',
  VibeCoding教程: 'high',
  设计教程: 'medium',
  AI办公教程: 'medium',
  AI内容: 'medium',
  其他灵感: 'low',
}

const WEIGHT_LEVEL_OPTIONS = [
  { value: 'high', label: '高权重', short: '高' },
  { value: 'medium', label: '中权重', short: '中' },
  { value: 'low', label: '低权重', short: '低' },
]

export const DEFAULT_AI_CURATION = {
  enabled: true,
  model: 'gemini-3.1-pro-preview',
  profilePrompt: DEFAULT_HUANGBAI_PROFILE_PROMPT,
  keepPerRun: 10,
  hotSlots: 7,
  darkHorseSlots: 3,
  maxOtherInspiration: 2,
  otherInspirationMaxPercent: 20,
  otherInspirationMinScore: 4,
  minMatchScore: 3,
  categoryWeights: { ...DEFAULT_CATEGORY_WEIGHTS },
  skipFeedKeywordFilter: true,
  linkActiveDeals: true,
  dealWindowDays: 30,
}

const AI_MODEL_PRESETS = [
  { value: 'gemini-3.1-pro-preview', label: 'Neon / Gemini 3.1 Pro', hint: '推荐深度精筛，综合看片与案例转化判断更稳' },
  { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', hint: '高速均衡，适合高频大批量筛选' },
  { value: 'gemini-3.1-flash-lite-preview', label: 'Gemini 3.1 Flash Lite', hint: '极速轻量，成本最低' },
]

function formatAiModelLabel(model) {
  const m = String(model || '').trim()
  if (!m) return 'Neon / Gemini 3.1 Pro'
  const lower = m.toLowerCase()
  if (lower === 'gemini-3.1-pro-preview' || lower.includes('neon')) return 'Neon / Gemini 3.1 Pro'
  if (lower === 'gemini-2.5-flash') return 'Gemini 2.5 Flash'
  if (lower === 'gemini-3.1-flash-lite-preview') return 'Gemini 3.1 Flash Lite'
  return m
}

function normalizeAiCurationObj(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const num = (v, min, max, fb) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fb
  }
  const inWeights = src.categoryWeights && typeof src.categoryWeights === 'object' ? src.categoryWeights : {}
  const categoryWeights = {}
  for (const key of CURATION_CATEGORY_KEYS) {
    const lv = typeof inWeights[key] === 'string' ? inWeights[key].trim().toLowerCase() : ''
    categoryWeights[key] = ['high', 'medium', 'low'].includes(lv) ? lv : DEFAULT_CATEGORY_WEIGHTS[key]
  }
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_AI_CURATION.enabled,
    model: typeof src.model === 'string' && src.model.trim() ? src.model.trim().slice(0, 80) : DEFAULT_AI_CURATION.model,
    profilePrompt: typeof src.profilePrompt === 'string' && src.profilePrompt.trim()
      ? src.profilePrompt.replace(/\r\n/g, '\n').trim().slice(0, 6000)
      : DEFAULT_HUANGBAI_PROFILE_PROMPT,
    keepPerRun: num(src.keepPerRun, 1, 50, DEFAULT_AI_CURATION.keepPerRun),
    hotSlots: num(src.hotSlots, 0, 50, DEFAULT_AI_CURATION.hotSlots),
    darkHorseSlots: num(src.darkHorseSlots, 0, 50, DEFAULT_AI_CURATION.darkHorseSlots),
    maxOtherInspiration: num(src.maxOtherInspiration, 0, 50, DEFAULT_AI_CURATION.maxOtherInspiration),
    otherInspirationMaxPercent: num(src.otherInspirationMaxPercent, 0, 100, DEFAULT_AI_CURATION.otherInspirationMaxPercent),
    otherInspirationMinScore: num(src.otherInspirationMinScore, 1, 5, DEFAULT_AI_CURATION.otherInspirationMinScore),
    minMatchScore: num(src.minMatchScore, 1, 5, DEFAULT_AI_CURATION.minMatchScore),
    categoryWeights,
    skipFeedKeywordFilter: src.skipFeedKeywordFilter !== undefined ? Boolean(src.skipFeedKeywordFilter) : DEFAULT_AI_CURATION.skipFeedKeywordFilter,
    linkActiveDeals: src.linkActiveDeals !== undefined ? Boolean(src.linkActiveDeals) : DEFAULT_AI_CURATION.linkActiveDeals,
    dealWindowDays: num(src.dealWindowDays, 7, 90, DEFAULT_AI_CURATION.dealWindowDays),
  }
}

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
  thresholds: DEFAULT_THRESHOLDS,
  overseas: DEFAULT_OVERSEAS,
  aiCuration: DEFAULT_AI_CURATION,
  rules: [],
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

const WINDOW_PRESETS = [7, 14, 30]

function defaultRuleName(mode) {
  if (mode === 'feed') return '海外慢速刷流'
  if (mode === 'favorites') return 'YouTube 点赞与稍后观看同步'
  if (mode === 'trending') return '开源榜单周精选'
  if (mode === 'target') return '特定博主与网站追更'
  if (mode === 'summary') return '本周选题分析总结'
  return '关键词高赞检索'
}

function normalizeSummaryConfigObj(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const scope = ['current_week', 'recent_7d', 'recent_14d'].includes(src.scope)
    ? src.scope
    : DEFAULT_SUMMARY_CONFIG.scope
  const includeHistoryRecall = src.includeHistoryRecall !== undefined
    ? Boolean(src.includeHistoryRecall)
    : DEFAULT_SUMMARY_CONFIG.includeHistoryRecall
  const n = Number(src.proposalCount)
  const proposalCount = Number.isFinite(n) && n >= 2 && n <= 12
    ? Math.floor(n)
    : DEFAULT_SUMMARY_CONFIG.proposalCount
  return { scope, includeHistoryRecall, proposalCount }
}

function normalizeThresholdsObj(raw) {
  const thresh = raw && typeof raw === 'object' ? raw : {}
  const minLikes = thresh.minLikes && typeof thresh.minLikes === 'object' ? thresh.minLikes : {}
  return {
    minLikes: {
      xiaohongshu: Number.isFinite(Number(minLikes.xiaohongshu)) ? Number(minLikes.xiaohongshu) : DEFAULT_THRESHOLDS.minLikes.xiaohongshu,
      douyin: Number.isFinite(Number(minLikes.douyin)) ? Number(minLikes.douyin) : DEFAULT_THRESHOLDS.minLikes.douyin,
      bilibili: Number.isFinite(Number(minLikes.bilibili)) ? Number(minLikes.bilibili) : DEFAULT_THRESHOLDS.minLikes.bilibili,
      x: Number.isFinite(Number(minLikes.x)) ? Number(minLikes.x) : DEFAULT_THRESHOLDS.minLikes.x,
      tiktok: Number.isFinite(Number(minLikes.tiktok)) ? Number(minLikes.tiktok) : DEFAULT_THRESHOLDS.minLikes.tiktok,
      instagram: Number.isFinite(Number(minLikes.instagram)) ? Number(minLikes.instagram) : DEFAULT_THRESHOLDS.minLikes.instagram,
      youtube: Number.isFinite(Number(minLikes.youtube)) ? Number(minLikes.youtube) : DEFAULT_THRESHOLDS.minLikes.youtube,
      github: Number.isFinite(Number(minLikes.github)) ? Number(minLikes.github) : DEFAULT_THRESHOLDS.minLikes.github,
      hellogithub: Number.isFinite(Number(minLikes.hellogithub)) ? Number(minLikes.hellogithub) : DEFAULT_THRESHOLDS.minLikes.hellogithub,
    },
    publishWindowDays: Number.isFinite(Number(thresh.publishWindowDays)) ? Number(thresh.publishWindowDays) : DEFAULT_THRESHOLDS.publishWindowDays,
    maxItemsPerKeyword: Number.isFinite(Number(thresh.maxItemsPerKeyword)) ? Number(thresh.maxItemsPerKeyword) : DEFAULT_THRESHOLDS.maxItemsPerKeyword,
    maxItemsPerRun: Number.isFinite(Number(thresh.maxItemsPerRun)) ? Number(thresh.maxItemsPerRun) : DEFAULT_THRESHOLDS.maxItemsPerRun,
    enforceMinLikes: thresh.enforceMinLikes !== undefined ? Boolean(thresh.enforceMinLikes) : DEFAULT_THRESHOLDS.enforceMinLikes,
  }
}

function inferTargetMeta(rawVal, explicitPlatform = 'auto') {
  const val = String(rawVal || '').trim()
  if (/^https?:\/\//i.test(val)) {
    try {
      const host = new URL(val).hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
      const matchesDom = dom => host === dom || host.endsWith('.' + dom)
      if (matchesDom('xiaohongshu.com') || host === 'xhslink.com') return { platform: 'xiaohongshu', type: 'creator' }
      if (matchesDom('douyin.com') || matchesDom('iesdouyin.com')) return { platform: 'douyin', type: 'creator' }
      if (matchesDom('bilibili.com') || host === 'b23.tv') return { platform: 'bilibili', type: 'creator' }
      if (host === 'x.com' || host === 'twitter.com') return { platform: 'x', type: 'creator' }
      if (matchesDom('tiktok.com')) return { platform: 'tiktok', type: 'creator' }
      if (matchesDom('instagram.com')) return { platform: 'instagram', type: 'creator' }
      if (matchesDom('youtube.com') || host === 'youtu.be') return { platform: 'youtube', type: 'creator' }
      if (matchesDom('hellogithub.com')) return { platform: 'hellogithub', type: 'website' }
      if (matchesDom('github.com')) return { platform: 'github', type: 'website' }
    } catch {}
    if (explicitPlatform && explicitPlatform !== 'auto' && explicitPlatform !== 'website') {
      return { platform: explicitPlatform, type: 'creator' }
    }
    return { platform: 'website', type: 'website' }
  }
  const plat = explicitPlatform && explicitPlatform !== 'auto' ? explicitPlatform : 'x'
  return { platform: plat, type: plat === 'website' ? 'website' : 'creator' }
}

function normalizeSingleRule(raw, idx = 0) {
  const mode = ['search', 'feed', 'favorites', 'trending', 'target', 'summary'].includes(raw?.mode) ? raw.mode : 'search'
  const weekdays = Array.isArray(raw?.weekdays) && raw.weekdays.length > 0
    ? [...new Set(raw.weekdays.map(Number).filter(n => n >= 1 && n <= 7))].sort((a, b) => a - b)
    : [3]
  const defaultPlats = mode === 'feed'
    ? ['x', 'tiktok', 'instagram']
    : mode === 'favorites'
      ? ['youtube']
      : mode === 'trending'
        ? ['github', 'hellogithub']
        : mode === 'search'
          ? ['xiaohongshu', 'douyin', 'bilibili']
          : []
  const allowedKeys = mode === 'feed'
    ? ['x', 'tiktok', 'instagram', 'youtube']
    : mode === 'favorites'
      ? ['youtube']
      : mode === 'trending'
        ? ['github', 'hellogithub']
        : mode === 'search'
          ? ['xiaohongshu', 'douyin', 'bilibili', 'x', 'youtube']
          : mode === 'summary'
            ? []
            : ['xiaohongshu', 'douyin', 'bilibili', 'x', 'tiktok', 'instagram', 'youtube', 'github', 'hellogithub']
  const rawPlats = Array.isArray(raw?.platforms) ? raw.platforms.filter(p => allowedKeys.includes(p)) : defaultPlats
  const targets = mode === 'target' && Array.isArray(raw?.targets)
    ? raw.targets
      .map((t, tIdx) => {
        if (!t) return null
        const val = typeof t === 'string' ? t.trim() : String(t.value || t.url || '').trim()
        if (!val) return null
        const meta = inferTargetMeta(val, typeof t === 'object' ? (t.platform || 'auto') : 'auto')
        return {
          id: (typeof t === 'object' && t.id) || `tgt-${tIdx + 1}`,
          type: (typeof t === 'object' && t.type) || meta.type,
          platform: meta.platform,
          value: val,
          label: (typeof t === 'object' && t.label) || val,
        }
      })
      .filter(Boolean)
    : []

  const defaultRunTime = mode === 'summary' ? '20:30' : '09:00'
  const defaultJitter = mode === 'summary' ? 0 : 30

  return {
    id: (typeof raw?.id === 'string' && raw.id.trim()) || `rule-${mode}-${idx + 1}`,
    name: (typeof raw?.name === 'string' && raw.name.trim()) || defaultRuleName(mode),
    mode,
    enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : true,
    frequency: ALL_FREQUENCY_VALUES.includes(raw?.frequency) ? raw.frequency : 'weekly',
    weekdays,
    runTime: typeof raw?.runTime === 'string' && /^\d{2}:\d{2}$/.test(raw.runTime) ? raw.runTime : defaultRunTime,
    scheduleJitterMinutes: Number.isFinite(Number(raw?.scheduleJitterMinutes)) ? Number(raw.scheduleJitterMinutes) : defaultJitter,
    platforms: mode === 'summary'
      ? []
      : mode === 'target'
        ? [...new Set(targets.map(t => t.platform).filter(p => p !== 'website'))]
        : rawPlats,
    keywords: mode === 'search'
      ? (Array.isArray(raw?.keywords) ? raw.keywords : DEFAULT_WEEKLY_HOT_CONFIG.keywords)
      : [],
    targets,
    summaryConfig: normalizeSummaryConfigObj(raw?.summaryConfig),
    thresholds: normalizeThresholdsObj(raw?.thresholds),
    overseas: {
      autoBookmark: raw?.overseas?.autoBookmark !== undefined ? Boolean(raw.overseas.autoBookmark) : true,
      skipThemeFilter: raw?.overseas?.skipThemeFilter !== undefined ? Boolean(raw.overseas.skipThemeFilter) : false,
      feedStepsPerPlatform: Number.isFinite(Number(raw?.overseas?.feedStepsPerPlatform)) ? Number(raw.overseas.feedStepsPerPlatform) : 25,
      xSearchKeywords: mode === 'search'
        ? (Array.isArray(raw?.overseas?.xSearchKeywords) ? raw.overseas.xSearchKeywords : DEFAULT_OVERSEAS.xSearchKeywords)
        : [],
    },
  }
}

function deriveFallbackRules(flat) {
  const plats = Array.isArray(flat.platforms) ? flat.platforms : ['xiaohongshu', 'douyin', 'bilibili']
  const xKws = Array.isArray(flat.overseas?.xSearchKeywords) ? flat.overseas.xSearchKeywords : DEFAULT_OVERSEAS.xSearchKeywords
  const hasDomestic = plats.some(p => ['xiaohongshu', 'douyin', 'bilibili', 'youtube'].includes(p))
  const hasXSearch = plats.includes('x') && xKws.length > 0
  const searchPlats = plats.filter(p => ['xiaohongshu', 'douyin', 'bilibili', 'x', 'youtube'].includes(p) && (p !== 'x' || hasXSearch))
  const feedPlats = plats.filter(p => ['x', 'tiktok', 'instagram'].includes(p))
  const trendingPlats = plats.filter(p => ['github', 'hellogithub'].includes(p))
  const hasFeed = plats.some(p => p === 'tiktok' || p === 'instagram') || (plats.includes('x') && (!hasXSearch || !hasDomestic))

  const sched = {
    frequency: flat.frequency || 'weekly',
    weekdays: flat.weekdays || [3],
    runTime: flat.runTime || '09:00',
    scheduleJitterMinutes: flat.scheduleJitterMinutes ?? 30,
  }

  return [
    normalizeSingleRule({
      id: 'rule-search-default',
      name: '关键词高赞检索',
      mode: 'search',
      enabled: Boolean(flat.enabled && searchPlats.length > 0),
      ...sched,
      platforms: searchPlats.length > 0 ? searchPlats : ['xiaohongshu', 'douyin', 'bilibili'],
      keywords: flat.keywords || DEFAULT_WEEKLY_HOT_CONFIG.keywords,
      thresholds: flat.thresholds,
      overseas: flat.overseas,
    }, 0),
    normalizeSingleRule({
      id: 'rule-feed-default',
      name: '海外慢速刷流',
      mode: 'feed',
      enabled: Boolean(flat.enabled && hasFeed && feedPlats.length > 0),
      ...sched,
      platforms: feedPlats.length > 0 ? feedPlats : ['x', 'tiktok', 'instagram'],
      keywords: [],
      thresholds: flat.thresholds,
      overseas: { ...(flat.overseas || DEFAULT_OVERSEAS), xSearchKeywords: [] },
    }, 1),
    normalizeSingleRule({
      id: 'rule-trending-default',
      name: '开源榜单周精选',
      mode: 'trending',
      enabled: Boolean(flat.enabled && trendingPlats.length > 0),
      ...sched,
      runTime: '10:30',
      platforms: trendingPlats.length > 0 ? trendingPlats : ['github', 'hellogithub'],
      keywords: [],
      thresholds: flat.thresholds,
      overseas: { ...(flat.overseas || DEFAULT_OVERSEAS), autoBookmark: false, xSearchKeywords: [] },
    }, 2),
  ]
}

export function mergeWithDefaults(raw) {
  const base = DEFAULT_WEEKLY_HOT_CONFIG
  if (!raw || typeof raw !== 'object') {
    const derived = deriveFallbackRules(base)
    return { ...base, rules: derived }
  }
  const flat = {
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
    thresholds: normalizeThresholdsObj(raw.thresholds),
    overseas: {
      autoBookmark: raw.overseas?.autoBookmark !== undefined ? Boolean(raw.overseas.autoBookmark) : base.overseas.autoBookmark,
      feedStepsPerPlatform: Number.isFinite(Number(raw.overseas?.feedStepsPerPlatform)) ? Number(raw.overseas.feedStepsPerPlatform) : base.overseas.feedStepsPerPlatform,
      xSearchKeywords: Array.isArray(raw.overseas?.xSearchKeywords) ? raw.overseas.xSearchKeywords : base.overseas.xSearchKeywords,
    },
    aiCuration: normalizeAiCurationObj(raw.aiCuration),
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || null,
  }
  const rules = Array.isArray(raw.rules) && raw.rules.length > 0
    ? raw.rules.map((r, i) => normalizeSingleRule(r, i))
    : deriveFallbackRules(flat)
  return { ...flat, rules }
}

export function normalizeFrontendRules(cfg) {
  return mergeWithDefaults(cfg).rules
}

export function formatRuleScheduleText(rule) {
  if (!rule) return '每周三 09:00'
  const time = rule.runTime || '09:00'
  if (rule.frequency === 'daily') return `每天 ${time}`
  if (rule.frequency === 'every_3_days') return `每 3 天 ${time}`
  const dayNames = (rule.weekdays || [3])
    .map(d => WEEKDAY_OPTIONS.find(w => w.value === d)?.full)
    .filter(Boolean)
  if (rule.frequency === 'weekly') {
    return `每${dayNames[0] || '周三'} ${time}`
  }
  return `每${dayNames.join('、') || '周三'} ${time}`
}

export function formatRuleSchedule(rule) {
  if (!rule || !rule.enabled) return '已暂停'
  return formatRuleScheduleText(rule)
}

function getRuleModeLabel(mode) {
  return RULE_MODE_OPTIONS.find(opt => opt.value === mode)?.label || '关键词检索'
}

function getPlatformThresholdUnit(platformKey) {
  if (platformKey === 'github') return '新增星'
  if (platformKey === 'hellogithub') return '星标'
  return '赞'
}

function buildRuleScopeDisplay(rule) {
  if (!rule) return { primaryItems: [], secondary: '', wrapPrimary: false }
  if (rule.mode === 'summary') {
    const sc = normalizeSummaryConfigObj(rule.summaryConfig)
    const scopeTxt = sc.scope === 'recent_14d' ? '近 14 天参考' : sc.scope === 'recent_7d' ? '近 7 天参考' : '本周参考'
    return {
      primaryItems: [sc.includeHistoryRecall ? `${scopeTxt}，含历史补充` : scopeTxt],
      secondary: `每次 ${sc.proposalCount} 个选题提案`,
      wrapPrimary: true,
    }
  }
  if (rule.mode === 'target') {
    const targets = Array.isArray(rule.targets) ? rule.targets : []
    if (targets.length === 0) return { primaryItems: ['待添加监控目标'], secondary: '', wrapPrimary: true }
    const firstVal = targets[0]?.value || targets[0]?.label || ''
    const uniquePlats = [...new Set(targets.map(t => ALL_PLATFORM_LABELS[t.platform] || '网站'))]
    return {
      primaryItems: [firstVal ? `${targets.length} 个目标：${firstVal}` : `${targets.length} 个博主 / 网站目标`],
      secondary: uniquePlats.length > 0 ? `含 ${uniquePlats.join('、')}` : '',
      wrapPrimary: true,
    }
  }
  const plats = Array.isArray(rule.platforms) ? rule.platforms : []
  const primaryItems = plats.map(k => {
    const label = ALL_PLATFORM_LABELS[k] || k
    const unit = getPlatformThresholdUnit(k)
    const minLikes = rule.thresholds?.minLikes?.[k] ?? 0
    return `${label} ≥${formatCompactCount(minLikes)}${unit}`
  })
  if (rule.mode === 'favorites') {
    const skipTxt = rule.overseas?.skipThemeFilter ? '不限六大主题词' : '按 6 大分类过滤'
    return {
      primaryItems: primaryItems.length > 0 ? primaryItems : ['YouTube'],
      secondary: `点赞与稍后观看，${skipTxt}`,
      wrapPrimary: false,
    }
  }
  if (rule.mode === 'trending') {
    return {
      primaryItems: primaryItems.length > 0 ? primaryItems : ['未选榜单'],
      secondary: '免登录公开抓取',
      wrapPrimary: false,
    }
  }
  if (rule.mode === 'feed') {
    const itemsPerPlat = Number(rule.overseas?.feedStepsPerPlatform) || 25
    const bmText = rule.overseas?.autoBookmark ? '原站收藏开' : '原站收藏关'
    return {
      primaryItems: primaryItems.length > 0 ? primaryItems : ['未选平台'],
      secondary: `每平台 ${itemsPerPlat} 条，${bmText}`,
      wrapPrimary: false,
    }
  }
  const hasGeneral = plats.some(p => ['xiaohongshu', 'douyin', 'bilibili', 'youtube'].includes(p))
  const hasX = plats.includes('x')
  const parts = []
  if (hasGeneral) parts.push(`通用 ${(rule.keywords || []).length} 词`)
  if (hasX) parts.push(`X ${(rule.overseas?.xSearchKeywords || []).length} 词`)
  return {
    primaryItems: primaryItems.length > 0 ? primaryItems : ['未选平台'],
    secondary: parts.join('，'),
    wrapPrimary: false,
  }
}

export function formatWeeklyHotSchedule(cfg) {
  const normalized = mergeWithDefaults(cfg)
  const enabledRules = normalized.rules.filter(r => r.enabled)
  if (!normalized.enabled || enabledRules.length === 0) return '已暂停定时规则'
  if (enabledRules.length === 1) {
    return formatRuleSchedule(enabledRules[0])
  }
  return `已启用 ${enabledRules.length} 条并行规则 · ${formatRuleSchedule(enabledRules[0])}`
}

export function formatRuleScopeBrief(rule) {
  if (!rule) return ''
  if (rule.mode === 'summary') {
    const sc = normalizeSummaryConfigObj(rule.summaryConfig)
    const scopeTxt = sc.scope === 'recent_14d' ? '近 14 天参考' : sc.scope === 'recent_7d' ? '近 7 天参考' : '本周参考库'
    return `${scopeTxt}${sc.includeHistoryRecall ? ' + 历史补充' : ''} · 每次 ${sc.proposalCount} 个选题提案`
  }
  if (rule.mode === 'target') {
    const count = Array.isArray(rule.targets) ? rule.targets.length : 0
    return count > 0 ? `${count} 个博主/网站目标` : '待添加监控目标'
  }
  const platLabels = (rule.platforms || []).map(k => ALL_PLATFORM_LABELS[k] || k).join(' / ')
  if (rule.mode === 'favorites') {
    const skipTxt = rule.overseas?.skipThemeFilter ? '不限主题词' : '6 大分类过滤'
    return `${platLabels || 'YouTube'} · 点赞与稍后观看 · ${skipTxt}`
  }
  if (rule.mode === 'trending') {
    return `${platLabels || '未选榜单'} · 免扫码公开抓取`
  }
  if (rule.mode === 'feed') {
    const itemsPerPlat = Number(rule.overseas?.feedStepsPerPlatform) || 25
    const bmText = rule.overseas?.autoBookmark ? '原站收藏开' : '仅收不藏'
    return `${platLabels || '未选平台'} · 每次 ${itemsPerPlat} 条 · ${bmText}`
  }
  const domesticCount = (rule.platforms || []).some(p => ['xiaohongshu', 'douyin', 'bilibili', 'youtube'].includes(p))
    ? (rule.keywords || []).length
    : 0
  const xCount = (rule.platforms || []).includes('x') ? (rule.overseas?.xSearchKeywords || []).length : 0
  const kwTotal = domesticCount + xCount
  return `${platLabels || '未选平台'}${kwTotal > 0 ? ` · ${kwTotal} 个词` : ''}`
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

function createFreshRuleDraft(mode = 'search', seedConfig = null) {
  const base = seedConfig || DEFAULT_WEEKLY_HOT_CONFIG
  const uid = `rule-${mode}-${Date.now().toString(36).slice(-5)}`
  return normalizeSingleRule({
    id: uid,
    name: defaultRuleName(mode),
    mode,
    enabled: true,
    frequency: 'weekly',
    weekdays: [3],
    runTime: mode === 'summary' ? '20:30' : mode === 'feed' ? '14:00' : mode === 'favorites' ? '11:30' : mode === 'trending' ? '10:30' : '09:00',
    scheduleJitterMinutes: mode === 'summary' ? 0 : 30,
    platforms: mode === 'feed'
      ? ['x', 'tiktok', 'instagram', 'youtube']
      : mode === 'favorites'
        ? ['youtube']
        : mode === 'trending'
          ? ['github', 'hellogithub']
          : mode === 'search'
            ? ['xiaohongshu', 'douyin', 'bilibili']
            : [],
    keywords: mode === 'search' ? (base.keywords?.length ? [...base.keywords] : [...DEFAULT_WEEKLY_HOT_CONFIG.keywords]) : [],
    targets: [],
    summaryConfig: DEFAULT_SUMMARY_CONFIG,
    thresholds: base.thresholds || DEFAULT_THRESHOLDS,
    overseas: {
      autoBookmark: mode === 'feed' || mode === 'favorites' || mode === 'trending' ? false : true,
      skipThemeFilter: false,
      feedStepsPerPlatform: base.overseas?.feedStepsPerPlatform ?? 25,
      xSearchKeywords: mode === 'search' ? [...(base.overseas?.xSearchKeywords || DEFAULT_OVERSEAS.xSearchKeywords)] : [],
    },
  })
}

function ConfigDialogFrame({
  open,
  onOpenChange,
  dialogClassName = '',
  formAriaLabel,
  onSubmit,
  title,
  description,
  switchChecked,
  switchLabel,
  onSwitchChange,
  closeAriaLabel,
  error,
  statusNotice,
  footerLeft,
  footerActions,
  children,
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className={`dialog-content weekly-hot-dialog vf-config${dialogClassName ? ` ${dialogClassName}` : ''}`}>
          <form className="weekly-hot-config-form" onSubmit={onSubmit} aria-label={formAriaLabel}>
            <div className="cfg-head">
              <div className="dialog-head">
                <Dialog.Title>{title}</Dialog.Title>
                {description && <Dialog.Description>{description}</Dialog.Description>}
              </div>
              <label className={'weekly-hot-switch' + (switchChecked ? ' is-on' : '')}>
                <input
                  type="checkbox"
                  checked={Boolean(switchChecked)}
                  onChange={e => onSwitchChange(e.target.checked)}
                />
                <span>{switchLabel}</span>
              </label>
              <Dialog.Close className="icon-button dialog-close" aria-label={closeAriaLabel}>
                <X size={18}/>
              </Dialog.Close>
            </div>

            <div className="cfg-body">
              {children}
            </div>

            <div className="cfg-foot-wrap">
              {error && <p className="form-error cfg-form-error" role="alert">{error}</p>}
              {statusNotice && (
                <div className="cfg-foot-status" role="status">
                  <Check size={14}/>
                  <span>{statusNotice}</span>
                </div>
              )}
              <div className="cfg-foot">
                <div className="cfg-foot-meta">{footerLeft}</div>
                <div className="weekly-hot-foot-actions">{footerActions}</div>
              </div>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function FieldRow({ label, stackNarrow = false, children }) {
  return (
    <div className={'cfg-field' + (stackNarrow ? ' is-stack-narrow' : '')}>
      <span className="cfg-field-label">{label}</span>
      <div style={{ minWidth: 0 }}>{children}</div>
    </div>
  )
}

function NumberField({
  label,
  symbol = '',
  value,
  min,
  max,
  step,
  unit,
  ariaLabel,
  placeholder,
  onChange,
  onBlur,
}) {
  return (
    <div className="cfg-field">
      <span className="cfg-field-label">{label}</span>
      <div className="cfg-number">
        <span className="cfg-number-sym" aria-hidden="true">{symbol}</span>
        <input
          type="number"
          min={min}
          max={max}
          step={step}
          aria-label={ariaLabel || label}
          placeholder={placeholder}
          value={value}
          onChange={e => onChange(e.target.value)}
          onBlur={onBlur}
        />
        <span className="cfg-number-unit">{unit}</span>
      </div>
    </div>
  )
}

function SegmentGroup({
  options,
  value,
  onChange,
  ariaLabel,
  className = '',
  buttonClassName = '',
}) {
  return (
    <div
      className={`cfg-seg${className ? ` ${className}` : ''}`}
      data-cols={options.length > 3 ? options.length : undefined}
      role="group"
      aria-label={ariaLabel}
    >
      {options.map(opt => {
        const active = value === opt.value
        return (
          <button
            key={opt.value}
            type="button"
            className={`${buttonClassName ? `${buttonClassName} ` : ''}${active ? 'is-active' : ''}`.trim()}
            aria-label={opt.label}
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
          >
            {opt.short ? (
              <>
                <span className="cfg-seg-full" aria-hidden="true">{opt.label}</span>
                <span className="cfg-seg-short" aria-hidden="true">{opt.short}</span>
              </>
            ) : opt.label}
          </button>
        )
      })}
    </div>
  )
}

function CheckRow({ checked, onChange, label, hint = '' }) {
  return (
    <label className="cfg-check-row">
      <input type="checkbox" checked={Boolean(checked)} onChange={e => onChange(e.target.checked)}/>
      <span>
        <span>{label}</span>
        {hint && <small>{hint}</small>}
      </span>
    </label>
  )
}

function RuleRow({ rule, toggling, onToggle, onEdit }) {
  const modeLabel = getRuleModeLabel(rule.mode)
  const scheduleText = formatRuleScheduleText(rule)
  const scope = buildRuleScopeDisplay(rule)
  return (
    <div className={'ops-parallel-rule-row' + (!rule.enabled ? ' is-paused' : '')}>
      <div className="ops-rule-col-name">
        <div className="ops-rule-title-line">
          <i className={'ops-lamp-dot ' + (rule.enabled ? 'is-green' : 'is-idle')} aria-hidden="true"/>
          <strong>{rule.name}</strong>
        </div>
        <span className="ops-rule-kind">{modeLabel}</span>
      </div>

      <div className="ops-rule-col-schedule">
        <span className="ops-rule-mobile-label">计划</span>
        <span>{scheduleText}</span>
      </div>

      <div className="ops-rule-col-scope">
        <span className="ops-rule-mobile-label">范围</span>
        <div className="ops-rule-scope-lines">
          {scope.primaryItems.length > 0 && (
            <div className="ops-rule-scope-primary">
              {scope.primaryItems.map((item, idx) => (
                <span key={`${rule.id}-sc-${idx}`} className={'ops-scope-item' + (scope.wrapPrimary ? ' is-wrap' : '')}>
                  {item}{idx < scope.primaryItems.length - 1 ? '、' : ''}
                </span>
              ))}
            </div>
          )}
          {scope.secondary && (
            <div className="ops-rule-scope-secondary">{scope.secondary}</div>
          )}
        </div>
      </div>

      <div className="ops-parallel-rule-btns">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className={'ops-rule-state-btn ' + (rule.enabled ? 'is-on' : 'is-paused')}
          aria-label={`${rule.enabled ? '暂停' : '启用'}规则 ${rule.name}`}
          aria-pressed={Boolean(rule.enabled)}
          disabled={toggling}
          onClick={() => onToggle(rule)}
        >
          {rule.enabled ? '已启用' : '已暂停'}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => onEdit(rule)}
        >
          配置
        </Button>
      </div>
    </div>
  )
}

function RuleList({ rules, togglingRuleId, onToggle, onEdit }) {
  return (
    <div className="ops-parallel-rules-list">
      <div className="ops-rules-head" aria-hidden="true">
        <span>规则名称 / 类型</span>
        <span>执行计划</span>
        <span>范围与门槛</span>
        <span>状态与操作</span>
      </div>
      {rules.map(rule => (
        <RuleRow
          key={rule.id}
          rule={rule}
          toggling={togglingRuleId === rule.id}
          onToggle={onToggle}
          onEdit={onEdit}
        />
      ))}
    </div>
  )
}

function RuleModePicker({ mode, onSelect }) {
  function handleKeyDown(e) {
    const idx = RULE_MODE_OPTIONS.findIndex(opt => opt.value === mode)
    if (idx < 0) return
    let nextIdx = -1
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % RULE_MODE_OPTIONS.length
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + RULE_MODE_OPTIONS.length) % RULE_MODE_OPTIONS.length
    } else if (e.key === 'Home') {
      nextIdx = 0
    } else if (e.key === 'End') {
      nextIdx = RULE_MODE_OPTIONS.length - 1
    }
    if (nextIdx >= 0) {
      e.preventDefault()
      onSelect(RULE_MODE_OPTIONS[nextIdx].value)
      const btns = e.currentTarget.querySelectorAll('[role="tab"]')
      btns[nextIdx]?.focus()
    }
  }
  return (
    <div
      className="weekly-hot-mode-tabs cfg-modes"
      data-count={RULE_MODE_OPTIONS.length}
      role="tablist"
      aria-label="抓取类型切换"
      onKeyDown={handleKeyDown}
    >
      {RULE_MODE_OPTIONS.map(tab => {
        const active = mode === tab.value
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            className={'weekly-hot-mode-tab cfg-mode-tab' + (active ? ' is-active' : '')}
            onClick={() => onSelect(tab.value)}
          >
            <strong>{tab.label}</strong>
          </button>
        )
      })}
    </div>
  )
}

function RuleSchedule({
  title = '抓取时间',
  enabled,
  frequency,
  freqChoices,
  showWeekdays,
  weekdays,
  runTime,
  onFrequencyChange,
  onToggleWeekday,
  onRunTimeChange,
}) {
  return (
    <div className={'cfg-section' + (!enabled ? ' is-muted' : '')}>
      <div className="cfg-section-head">
        <span className="cfg-section-title">{title}</span>
      </div>

      <FieldRow label="频率" stackNarrow>
        <SegmentGroup
          options={freqChoices}
          value={frequency}
          onChange={onFrequencyChange}
          ariaLabel="抓取频率"
          className="cfg-freq-seg"
          buttonClassName="weekly-hot-freq-btn"
        />
      </FieldRow>

      {showWeekdays && (
        <FieldRow label="执行星期" stackNarrow>
          <div className="cfg-weekdays" role="group" aria-label="执行星期">
            {WEEKDAY_OPTIONS.map(day => {
              const active = weekdays.includes(day.value)
              return (
                <button
                  key={day.value}
                  type="button"
                  className={'weekly-hot-day-chip' + (active ? ' is-active' : '')}
                  aria-label={day.full}
                  aria-pressed={active}
                  title={day.full}
                  onClick={() => onToggleWeekday(day.value)}
                >
                  {day.short}
                </button>
              )
            })}
          </div>
        </FieldRow>
      )}

      <FieldRow label="执行时间">
        <input
          type="time"
          className="cfg-time-input"
          aria-label="执行时间"
          value={runTime}
          onChange={e => onRunTimeChange(e.target.value || '09:00')}
        />
      </FieldRow>
    </div>
  )
}

function PlatformRows({
  title,
  options,
  selectedKeys,
  minLikes,
  step = 100,
  thresholdAriaSuffix = '最低点赞门槛',
  helperText = '',
  onToggle,
  onChangeMinLikes,
  onBlurMinLikes,
}) {
  return (
    <div className="cfg-section">
      <div className="cfg-section-head">
        <span className="cfg-section-title">{title}</span>
      </div>
      <div className="cfg-plat-table">
        <div className="cfg-plat-head" aria-hidden="true">
          <span>平台</span>
          <span>采集方式</span>
          <span>最低</span>
        </div>
        {options.map(plat => {
          const enabled = selectedKeys.includes(plat.key)
          const unit = plat.unit || '赞'
          return (
            <div key={plat.key} className={'cfg-plat-row' + (enabled ? ' is-enabled' : '')}>
              <label className="cfg-plat-check">
                <input type="checkbox" checked={enabled} onChange={() => onToggle(plat.key)}/>
                <strong>{plat.label}</strong>
              </label>
              <span className="cfg-plat-hint">{plat.modeHint}</span>
              {enabled ? (
                <div className="cfg-plat-threshold">
                  <span className="cfg-plat-threshold-label">最低</span>
                  <input
                    type="number"
                    min={0}
                    max={10000000}
                    step={step}
                    aria-label={`${plat.label}${thresholdAriaSuffix}`}
                    placeholder={plat.placeholder}
                    value={minLikes[plat.key]}
                    onChange={e => onChangeMinLikes(plat.key, e.target.value)}
                    onBlur={() => onBlurMinLikes(plat.key, 0)}
                  />
                  <span className="cfg-plat-unit">{unit}</span>
                </div>
              ) : (
                <span className="cfg-plat-off">未启用</span>
              )}
            </div>
          )
        })}
      </div>
      {helperText && <p className="cfg-helper">{helperText}</p>}
    </div>
  )
}

function EntryList({
  title,
  hint = '',
  items,
  inputValue,
  inputMaxLength = 300,
  inputAriaLabel,
  inputPlaceholder,
  restoreLabel = '',
  onRestore,
  onInputChange,
  onAdd,
  onRemove,
  emptyHint = '',
  targetMode = false,
  targetPlatformChoice = 'auto',
  onTargetPlatformChange,
}) {
  function handleKeyDown(e) {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault()
      onAdd()
    }
  }
  return (
    <div className="cfg-entry-col">
      <div className="cfg-section-head">
        <div className="cfg-section-title-wrap">
          <span className="cfg-section-title">{title}</span>
          {hint && <span className="cfg-section-hint">{hint}</span>}
        </div>
        {restoreLabel && items.length === 0 && (
          <button type="button" className="weekly-hot-text-btn" onClick={onRestore}>
            <Sparkles size={12}/>{restoreLabel}
          </button>
        )}
      </div>

      {targetMode ? (
        <div className="cfg-target-add">
          <select
            className="cfg-select"
            aria-label="目标类型或平台"
            value={targetPlatformChoice}
            onChange={e => onTargetPlatformChange(e.target.value)}
          >
            {TARGET_PLATFORM_CHOICES.map(ch => (
              <option key={ch.key} value={ch.key}>{ch.label}</option>
            ))}
          </select>
          <input
            type="text"
            className="cfg-input"
            aria-label={inputAriaLabel}
            placeholder={inputPlaceholder}
            value={inputValue}
            onChange={e => onInputChange(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <Button type="button" size="sm" variant="outline" disabled={!inputValue.trim()} onClick={onAdd}>
            <Plus size={13}/>添加
          </Button>
        </div>
      ) : (
        <div className="cfg-entry-add">
          <input
            type="text"
            className="cfg-input"
            maxLength={inputMaxLength}
            aria-label={inputAriaLabel}
            placeholder={inputPlaceholder}
            value={inputValue}
            onChange={e => onInputChange(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <Button type="button" size="sm" variant="outline" disabled={!inputValue.trim()} onClick={onAdd}>
            <Plus size={13}/>添加
          </Button>
        </div>
      )}

      {items.length > 0 ? (
        <div className="cfg-entry-list">
          {items.map(item => (
            <div key={item.key} className={'cfg-entry-row' + (targetMode ? ' is-target' : '')}>
              {targetMode && <span className="cfg-entry-plat">{item.platformLabel}</span>}
              <span className="cfg-entry-val">{item.text}</span>
              <button
                type="button"
                className="cfg-entry-remove"
                aria-label={item.removeAriaLabel}
                onClick={() => onRemove(item.removeKey)}
              >
                移除
              </button>
            </div>
          ))}
        </div>
      ) : emptyHint ? (
        <p className="cfg-helper">{emptyHint}</p>
      ) : null}
    </div>
  )
}

function RuleAdvanced({
  ruleDraft,
  advancedOpen,
  onToggleOpen,
  onUpdateThreshold,
  onBlurThreshold,
  onUpdateFeedSteps,
  onBlurFeedSteps,
  onUpdateJitter,
  onBlurJitter,
}) {
  const showPublishWindow = ['search', 'feed', 'target'].includes(ruleDraft.mode)
  const currentWindowDays = Number(ruleDraft.thresholds.publishWindowDays)
  const windowChoices = WINDOW_PRESETS.includes(currentWindowDays)
    ? WINDOW_PRESETS.map(d => ({ value: d, label: `近 ${d} 天` }))
    : [
      ...WINDOW_PRESETS.map(d => ({ value: d, label: `近 ${d} 天` })),
      ...(Number.isFinite(currentWindowDays) && currentWindowDays >= 1 && currentWindowDays <= 365
        ? [{ value: currentWindowDays, label: `近 ${currentWindowDays} 天` }]
        : []),
    ]
  const summaryParts = []
  if (showPublishWindow) summaryParts.push(`近 ${ruleDraft.thresholds.publishWindowDays} 天`)
  summaryParts.push(`单次最多 ${ruleDraft.thresholds.maxItemsPerRun} 条`)
  if (Number(ruleDraft.scheduleJitterMinutes) > 0) {
    summaryParts.push(`浮动 ±${ruleDraft.scheduleJitterMinutes} 分钟`)
  }

  return (
    <div className="weekly-hot-advanced-box">
      <button
        type="button"
        className="weekly-hot-advanced-toggle"
        aria-expanded={advancedOpen}
        onClick={onToggleOpen}
      >
        <ChevronRight size={14} className={'weekly-hot-adv-arrow' + (advancedOpen ? ' is-open' : '')}/>
        <span>高级选项</span>
        <small>{summaryParts.join('，')}</small>
      </button>

      {advancedOpen && (
        <div className="weekly-hot-advanced-body">
          {showPublishWindow && (
            <FieldRow label="原帖发布时间" stackNarrow>
              <SegmentGroup
                options={windowChoices}
                value={currentWindowDays}
                onChange={days => onUpdateThreshold('publishWindowDays', days)}
                ariaLabel="原帖发布时间范围"
                className="cfg-freq-seg"
                buttonClassName="weekly-hot-freq-btn"
              />
            </FieldRow>
          )}

          <NumberField
            label="单次最多入库"
            value={ruleDraft.thresholds.maxItemsPerRun}
            min={1}
            max={500}
            unit="条"
            ariaLabel="单次总入库上限"
            onChange={v => onUpdateThreshold('maxItemsPerRun', v)}
            onBlur={() => onBlurThreshold('maxItemsPerRun', 1, 500, 50)}
          />

          {ruleDraft.mode === 'search' && (
            <NumberField
              label="海外单平台刷流条数"
              value={ruleDraft.overseas?.feedStepsPerPlatform ?? 25}
              min={3}
              max={60}
              unit="条"
              ariaLabel="海外单平台刷流条数"
              onChange={onUpdateFeedSteps}
              onBlur={onBlurFeedSteps}
            />
          )}

          <NumberField
            label="时间随机浮动"
            symbol="±"
            value={ruleDraft.scheduleJitterMinutes}
            min={0}
            max={240}
            unit="分钟"
            ariaLabel="定时随机浮动分钟数"
            onChange={onUpdateJitter}
            onBlur={onBlurJitter}
          />
        </div>
      )}
    </div>
  )
}

function DealPreview({ activeDealsSummary, savedWindowDays, draftWindowDays }) {
  if (!activeDealsSummary) {
    return (
      <div className="ops-curation-deals-note">
        <p className="cfg-helper">尚未获取到商单数据，保存后将按当前窗口同步。</p>
      </div>
    )
  }
  const serverWindowDays = Number(activeDealsSummary.windowDays || savedWindowDays || 30)
  const draftDaysNum = Number(draftWindowDays)
  const isStaleWindow = Number.isFinite(draftDaysNum) && draftDaysNum > 0 && draftDaysNum !== serverWindowDays
  return (
    <div className="ops-curation-deals-note">
      {isStaleWindow && (
        <p className="cfg-deals-stale">当前为已保存的 {serverWindowDays} 天结果，保存后更新</p>
      )}
      {activeDealsSummary.count > 0 ? (
        <>
          <div className="cfg-deals-head">
            <span>当前已保存范围内的商单（{activeDealsSummary.count} 单）</span>
            <span>交付日期</span>
          </div>
          <div className="cfg-deals-list">
            {(activeDealsSummary.items || []).map((d, idx) => (
              <div key={d.id || `${d.client || d.title}-${idx}`} className="cfg-deals-row">
                <span className="cfg-deals-name">
                  {d.client && d.title && d.client !== d.title
                    ? `${d.client} · ${d.title}`
                    : (d.client || d.title)}
                </span>
                <span className="cfg-deals-date numeric">{d.deliveryDate || '—'}</span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <p className="cfg-helper">
          当前未来 {serverWindowDays} 天窗口内暂无已排期待拍商单；在商单看板填好交付日期与简报后会自动参与匹配。
        </p>
      )}
    </div>
  )
}

function WeightRows({ categoryWeights, onChange, onRestore }) {
  return (
    <div className="cfg-section">
      <div className="cfg-section-head">
        <span className="cfg-section-title">6 大类选品权重</span>
        <button type="button" className="weekly-hot-text-btn" onClick={onRestore}>
          恢复默认权重
        </button>
      </div>
      <div className="cfg-weights-list">
        {CURATION_CATEGORY_KEYS.map(catKey => {
          const level = categoryWeights?.[catKey] || DEFAULT_CATEGORY_WEIGHTS[catKey]
          return (
            <div key={catKey} className="cfg-weight">
              <span className="cfg-weight-cat">{catKey}</span>
              <SegmentGroup
                options={WEIGHT_LEVEL_OPTIONS}
                value={level}
                ariaLabel={`${catKey}权重`}
                onChange={nextLevel => onChange(catKey, nextLevel)}
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}

function QuotaFields({ draft, onChangeField, onBlurField }) {
  return (
    <>
      <div className="cfg-section">
        <div className="cfg-section-head">
          <span className="cfg-section-title">每轮配额与匹配</span>
          <span className="cfg-section-hint">评分满分 5 分</span>
        </div>
        <div className="cfg-pair">
          <NumberField
            label="单轮最终保留"
            value={draft.keepPerRun}
            min={1}
            max={50}
            unit="条"
            ariaLabel="单轮最终保留条数"
            onChange={v => onChangeField('keepPerRun', v)}
            onBlur={() => onBlurField('keepPerRun', 1, 50, 10)}
          />
          <NumberField
            label="最低账号匹配分"
            symbol="≥"
            value={draft.minMatchScore}
            min={1}
            max={5}
            unit="分"
            ariaLabel="最低账号匹配分"
            onChange={v => onChangeField('minMatchScore', v)}
            onBlur={() => onBlurField('minMatchScore', 1, 5, 3)}
          />
          <NumberField
            label="高热稳妥位"
            value={draft.hotSlots}
            min={0}
            max={50}
            unit="条"
            ariaLabel="高热稳妥位名额"
            onChange={v => onChangeField('hotSlots', v)}
            onBlur={() => onBlurField('hotSlots', 0, 50, 7)}
          />
          <NumberField
            label="高匹配黑马位"
            value={draft.darkHorseSlots}
            min={0}
            max={50}
            unit="条"
            ariaLabel="高匹配黑马位名额"
            onChange={v => onChangeField('darkHorseSlots', v)}
            onBlur={() => onBlurField('darkHorseSlots', 0, 50, 3)}
          />
        </div>
      </div>

      <div className="cfg-section">
        <div className="cfg-section-head">
          <span className="cfg-section-title">其他灵感</span>
          <span className="cfg-section-hint">仅保留最优内容</span>
        </div>
        <div className="cfg-pair">
          <NumberField
            label="占比上限"
            symbol="≤"
            value={draft.otherInspirationMaxPercent}
            min={0}
            max={100}
            unit="%"
            ariaLabel="其他灵感占比上限"
            onChange={v => onChangeField('otherInspirationMaxPercent', v)}
            onBlur={() => onBlurField('otherInspirationMaxPercent', 0, 100, 20)}
          />
          <NumberField
            label="最多条数"
            symbol="≤"
            value={draft.maxOtherInspiration}
            min={0}
            max={50}
            unit="条"
            ariaLabel="其他灵感最多保留条数"
            onChange={v => onChangeField('maxOtherInspiration', v)}
            onBlur={() => onBlurField('maxOtherInspiration', 0, 50, 2)}
          />
          <NumberField
            label="最低精选分"
            symbol="≥"
            value={draft.otherInspirationMinScore}
            min={1}
            max={5}
            unit="分"
            ariaLabel="其他灵感最低精选分"
            onChange={v => onChangeField('otherInspirationMinScore', v)}
            onBlur={() => onBlurField('otherInspirationMinScore', 1, 5, 4)}
          />
        </div>
      </div>
    </>
  )
}

function CurationOverview({
  savedAiCuration,
  activeDealsSummary,
  highCats,
  medCats,
  lowCats,
  savedNotice,
  onOpenModal,
}) {
  let dealsText = '已关闭'
  if (savedAiCuration.linkActiveDeals) {
    if (!activeDealsSummary) {
      dealsText = `未来 ${savedAiCuration.dealWindowDays} 天（尚未获取）`
    } else if (activeDealsSummary.count > 0) {
      const previewNames = (activeDealsSummary.items || [])
        .slice(0, 3)
        .map(d => d.client || d.title)
        .join('、')
      const suffix = activeDealsSummary.count > 3 ? ` 等 ${activeDealsSummary.count} 单` : ''
      dealsText = `未来 ${savedAiCuration.dealWindowDays} 天 ${activeDealsSummary.count} 单（${previewNames}${suffix}）`
    } else {
      dealsText = `未来 ${savedAiCuration.dealWindowDays} 天暂无待拍商单`
    }
  }

  return (
    <>
      <div className="ops-curation-module-head">
        <div className="ops-curation-module-title">
          <i className={'ops-lamp-dot ' + (savedAiCuration.enabled ? 'is-green' : 'is-idle')} aria-hidden="true"/>
          <strong>AI 选品与排序策略</strong>
          <span className={'ops-curation-module-status' + (!savedAiCuration.enabled ? ' is-off' : '')}>
            {savedAiCuration.enabled ? '已开启' : '已关闭'}
          </span>
          {savedNotice && (
            <span className="ops-minimal-rule-saved" role="status">{savedNotice}</span>
          )}
        </div>
        <Button type="button" size="xs" variant="outline" onClick={onOpenModal}>
          <SlidersHorizontal size={12}/>AI 选品标准
        </Button>
      </div>

      <div className="ops-curation-body">
        {!savedAiCuration.enabled && (
          <p className="ops-curation-off-note">AI 精筛已关闭，以下为已保存设置</p>
        )}

        <div className="ops-curation-grid is-top">
          <div className="ops-curation-col">
            <p className="ops-curation-lead" data-curation-key="quota">
              每轮留 {savedAiCuration.keepPerRun} 条（{savedAiCuration.hotSlots} 高热 + {savedAiCuration.darkHorseSlots} 黑马）
            </p>
            <dl className="ops-curation-dl">
              <div className="ops-curation-kv" data-curation-key="match">
                <dt>账号匹配</dt>
                <dd>≥{savedAiCuration.minMatchScore} 分</dd>
              </div>
              <div className="ops-curation-kv" data-curation-key="other">
                <dt>其他灵感</dt>
                <dd>
                  ≤{savedAiCuration.otherInspirationMaxPercent}% · 最多 {savedAiCuration.maxOtherInspiration} 条 · 精选 ≥{savedAiCuration.otherInspirationMinScore} 分
                </dd>
              </div>
            </dl>
          </div>

          <dl className="ops-curation-dl" aria-label="6 大类选品权重总览">
            <div className="ops-curation-kv" data-curation-key="weight-high">
              <dt>高权重</dt>
              <dd>{highCats.length > 0 ? highCats.join(' · ') : '无'}</dd>
            </div>
            <div className="ops-curation-kv" data-curation-key="weight-medium">
              <dt>中权重</dt>
              <dd>{medCats.length > 0 ? medCats.join(' · ') : '无'}</dd>
            </div>
            <div className="ops-curation-kv" data-curation-key="weight-low">
              <dt>低权重</dt>
              <dd>{lowCats.length > 0 ? lowCats.join(' · ') : '无'}</dd>
            </div>
          </dl>
        </div>

        <div className="ops-curation-grid is-bottom">
          <dl className="ops-curation-dl">
            <div className="ops-curation-kv" data-curation-key="model">
              <dt>精筛模型</dt>
              <dd>{formatAiModelLabel(savedAiCuration.model)}</dd>
            </div>
            <div className="ops-curation-kv" data-curation-key="deals">
              <dt>商单联动</dt>
              <dd>{dealsText}</dd>
            </div>
          </dl>

          <dl className="ops-curation-dl">
            <div className="ops-curation-kv" data-curation-key="feed-filter">
              <dt>刷流初筛</dt>
              <dd>{savedAiCuration.skipFeedKeywordFilter ? '仅按赞初筛' : '按关键词初筛'}</dd>
            </div>
            <div className="ops-curation-kv" data-curation-key="prompt">
              <dt>选品手册</dt>
              <dd>{savedAiCuration.profilePrompt.length} / 6000 字</dd>
            </div>
          </dl>
        </div>
      </div>
    </>
  )
}

export default function WeeklyHotConfigPanel({
  config,
  refreshAuth,
  onSaved,
  onEnqueued,
  variant = 'default',
}) {
  const { user } = useAccount()
  const canViewMonitor = canUserViewModule(user, 'monitor')
  const savedConfig = useMemo(() => mergeWithDefaults(config), [config])
  const rulesList = savedConfig.rules
  const savedAiCuration = savedConfig.aiCuration || DEFAULT_AI_CURATION

  const [rulesExpanded, setRulesExpanded] = useState(false)
  const [open, setOpen] = useState(false)
  const [editingIsNew, setEditingIsNew] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [ruleDraft, setRuleDraft] = useState(() => rulesList[0] || createFreshRuleDraft('search'))
  const [baselineRuleJson, setBaselineRuleJson] = useState('')
  const [keywordInput, setKeywordInput] = useState('')
  const [xKeywordInput, setXKeywordInput] = useState('')
  const [targetPlatformChoice, setTargetPlatformChoice] = useState('auto')
  const [targetInput, setTargetInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [togglingRuleId, setTogglingRuleId] = useState('')
  const [enqueueing, setEnqueueing] = useState(false)
  const [queueFeedback, setQueueFeedback] = useState('')
  const [error, setError] = useState('')
  const [savedNotice, setSavedNotice] = useState('')

  useEffect(() => {
    if (!open) {
      setKeywordInput('')
      setXKeywordInput('')
      setTargetInput('')
      setAdvancedOpen(false)
      setError('')
    }
  }, [open])

  function openEditRuleModal(targetRule) {
    const clean = normalizeSingleRule(targetRule)
    setEditingIsNew(false)
    setRuleDraft(clean)
    setBaselineRuleJson(JSON.stringify(clean))
    setKeywordInput('')
    setXKeywordInput('')
    setTargetInput('')
    setAdvancedOpen(false)
    setError('')
    setSavedNotice('')
    setOpen(true)
  }

  function openCreateRuleModal(initialMode = 'search') {
    const fresh = createFreshRuleDraft(initialMode, savedConfig)
    setEditingIsNew(true)
    setRuleDraft(fresh)
    setBaselineRuleJson('')
    setKeywordInput('')
    setXKeywordInput('')
    setTargetInput('')
    setAdvancedOpen(false)
    setError('')
    setSavedNotice('')
    setOpen(true)
  }

  const currentModePlatformOptions = ruleDraft.mode === 'feed'
    ? FEED_PLATFORM_OPTIONS
    : ruleDraft.mode === 'favorites'
      ? FAVORITES_PLATFORM_OPTIONS
      : ruleDraft.mode === 'trending'
        ? TRENDING_PLATFORM_OPTIONS
        : SEARCH_PLATFORM_OPTIONS

  const activePlatformSummaries = useMemo(() => {
    if (ruleDraft.mode === 'summary') {
      return []
    }
    if (ruleDraft.mode === 'target') {
      return ruleDraft.targets.length > 0 ? [`已配置 ${ruleDraft.targets.length} 个监控目标`] : []
    }
    return currentModePlatformOptions
      .filter(p => ruleDraft.platforms.includes(p.key))
      .map(p => `${p.label} ≥${formatCompactCount(ruleDraft.thresholds.minLikes[p.key])}${p.unit || '赞'}`)
  }, [ruleDraft, currentModePlatformOptions])

  const isDirty = useMemo(() => {
    if (editingIsNew) return true
    return JSON.stringify(ruleDraft) !== baselineRuleJson ||
      Boolean(keywordInput.trim()) ||
      Boolean(xKeywordInput.trim()) ||
      Boolean(targetInput.trim())
  }, [editingIsNew, ruleDraft, baselineRuleJson, keywordInput, xKeywordInput, targetInput])

  function switchRuleMode(nextMode) {
    if (nextMode === ruleDraft.mode) return
    setSavedNotice('')
    setError('')
    setRuleDraft(cur => {
      const isDefaultName = ['关键词高赞检索', '海外慢速刷流', 'YouTube 点赞与稍后观看同步', '开源榜单周精选', '特定博主与网站追更', '本周选题分析总结'].includes(cur.name.trim())
      const allowedKeys = nextMode === 'feed'
        ? ['x', 'tiktok', 'instagram', 'youtube']
        : nextMode === 'favorites'
          ? ['youtube']
          : nextMode === 'trending'
            ? ['github', 'hellogithub']
            : nextMode === 'search'
              ? ['xiaohongshu', 'douyin', 'bilibili', 'x', 'youtube']
              : []
      let nextPlats = cur.platforms.filter(k => allowedKeys.includes(k))
      if (nextPlats.length === 0 && nextMode !== 'target' && nextMode !== 'summary') {
        nextPlats = nextMode === 'feed'
          ? ['x', 'tiktok', 'instagram', 'youtube']
          : nextMode === 'favorites'
            ? ['youtube']
            : nextMode === 'trending'
              ? ['github', 'hellogithub']
              : ['xiaohongshu', 'douyin', 'bilibili']
      }
      const nextRunTime = nextMode === 'summary' && cur.runTime === '09:00'
        ? '20:30'
        : (cur.mode === 'summary' && cur.runTime === '20:30' ? '09:00' : cur.runTime)
      const nextJitter = nextMode === 'summary'
        ? 0
        : (cur.mode === 'summary' && Number(cur.scheduleJitterMinutes) === 0 ? 30 : cur.scheduleJitterMinutes)
      return {
        ...cur,
        mode: nextMode,
        name: isDefaultName ? defaultRuleName(nextMode) : cur.name,
        runTime: nextRunTime,
        scheduleJitterMinutes: nextJitter,
        platforms: nextMode === 'summary' ? [] : nextPlats,
        keywords: nextMode === 'search'
          ? (cur.keywords?.length ? cur.keywords : [...DEFAULT_WEEKLY_HOT_CONFIG.keywords])
          : [],
        summaryConfig: normalizeSummaryConfigObj(cur.summaryConfig),
        overseas: {
          ...cur.overseas,
          xSearchKeywords: nextMode === 'search'
            ? (cur.overseas?.xSearchKeywords?.length ? cur.overseas.xSearchKeywords : [...DEFAULT_OVERSEAS.xSearchKeywords])
            : [],
        },
      }
    })
  }

  function handleFrequencyChange(nextFreq) {
    setSavedNotice('')
    setRuleDraft(cur => {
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
    setRuleDraft(cur => {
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
    setRuleDraft(cur => {
      const exists = cur.platforms.includes(key)
      const order = currentModePlatformOptions.map(p => p.key)
      const next = exists
        ? cur.platforms.filter(k => k !== key)
        : order.filter(k => k === key || cur.platforms.includes(k))
      return { ...cur, platforms: next }
    })
  }

  function updateTopInt(field, rawVal) {
    setSavedNotice('')
    setRuleDraft(cur => ({ ...cur, [field]: sanitizeDigitDraft(rawVal) }))
  }

  function blurTopInt(field, min, max, fallback) {
    setRuleDraft(cur => ({ ...cur, [field]: clampIntValue(cur[field], min, max, fallback) }))
  }

  function updateMinLikes(key, rawVal) {
    setSavedNotice('')
    setRuleDraft(cur => ({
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
    setRuleDraft(cur => ({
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
    setRuleDraft(cur => ({
      ...cur,
      thresholds: {
        ...cur.thresholds,
        [field]: typeof rawVal === 'number' ? rawVal : sanitizeDigitDraft(rawVal),
      },
    }))
  }

  function blurThresholdField(field, min, max, fallback) {
    setRuleDraft(cur => ({
      ...cur,
      thresholds: {
        ...cur.thresholds,
        [field]: clampIntValue(cur.thresholds[field], min, max, fallback),
      },
    }))
  }

  function appendKeywords(rawText) {
    const incoming = parseInputKeywords(rawText)
    if (!incoming.length) return
    setSavedNotice('')
    setRuleDraft(cur => {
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
    setRuleDraft(cur => ({
      ...cur,
      keywords: cur.keywords.filter(k => k !== target),
    }))
  }

  function appendXKeywords(rawText) {
    const incoming = parseInputKeywords(rawText)
    if (!incoming.length) return
    setSavedNotice('')
    setRuleDraft(cur => {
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
        overseas: { ...(cur.overseas || DEFAULT_OVERSEAS), xSearchKeywords: next },
      }
    })
    setXKeywordInput('')
  }

  function removeXKeyword(target) {
    setSavedNotice('')
    setRuleDraft(cur => {
      const baseList = Array.isArray(cur.overseas?.xSearchKeywords) ? cur.overseas.xSearchKeywords : []
      return {
        ...cur,
        overseas: {
          ...(cur.overseas || DEFAULT_OVERSEAS),
          xSearchKeywords: baseList.filter(k => k !== target),
        },
      }
    })
  }

  function appendTargets(rawText) {
    const parts = String(rawText || '').split(/[\n\r,，;]+/).map(s => s.trim()).filter(Boolean)
    if (!parts.length) return
    for (const val of parts) {
      const meta = inferTargetMeta(val, targetPlatformChoice)
      if (['xiaohongshu', 'douyin', 'bilibili', 'tiktok', 'instagram'].includes(meta.platform)) {
        setError('特定目标目前支持 X 博主、YouTube 频道与公开网站 / RSS 地址；其余平台请配置关键词检索或慢速刷流规则')
        return
      }
    }
    setError('')
    setSavedNotice('')
    setRuleDraft(cur => {
      const existing = Array.isArray(cur.targets) ? [...cur.targets] : []
      const seen = new Set(existing.map(t => `${t.platform}::${t.value.toLowerCase()}`))
      for (const val of parts) {
        const meta = inferTargetMeta(val, targetPlatformChoice)
        const key = `${meta.platform}::${val.toLowerCase()}`
        if (seen.has(key)) continue
        seen.add(key)
        existing.push({
          id: `tgt-${Date.now().toString(36)}-${existing.length + 1}`,
          type: meta.type,
          platform: meta.platform,
          value: val,
          label: val,
        })
        if (existing.length >= 40) break
      }
      return {
        ...cur,
        targets: existing,
        platforms: [...new Set(existing.map(t => t.platform).filter(p => p !== 'website'))],
      }
    })
    setTargetInput('')
  }

  function removeTarget(targetId) {
    setSavedNotice('')
    setRuleDraft(cur => {
      const nextTargets = (cur.targets || []).filter(t => t.id !== targetId)
      return {
        ...cur,
        targets: nextTargets,
        platforms: [...new Set(nextTargets.map(t => t.platform).filter(p => p !== 'website'))],
      }
    })
  }

  async function persistRulesArray(nextRulesArray, { closeAfterSave = false, updatedRuleId = '', nextAiCuration = null } = {}) {
    const hbInterval = clampIntValue(savedConfig.heartbeatIntervalMinutes, 5, 360, 60)
    const hbJitter = clampIntValue(savedConfig.heartbeatJitterMinutes, 0, Math.floor(hbInterval / 2), 10)
    const res = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'topics.saveWeeklyHotConfig',
        input: {
          heartbeatIntervalMinutes: hbInterval,
          heartbeatJitterMinutes: hbJitter,
          rules: nextRulesArray,
          aiCuration: nextAiCuration || savedAiCuration,
        },
      }),
    })
    const json = await res.json().catch(() => ({}))
    if (res.status === 401) {
      await refreshAuth?.()
      throw new Error('登录状态已过期，请重新登录后再试')
    }
    if (!res.ok) throw new Error(json.error || '保存任务规则失败')
    const nextCfg = mergeWithDefaults(json.config)
    onSaved?.(nextCfg)
    if (updatedRuleId) {
      const syncedRule = nextCfg.rules.find(r => r.id === updatedRuleId)
      if (syncedRule) {
        setRuleDraft(syncedRule)
        setBaselineRuleJson(JSON.stringify(syncedRule))
        setEditingIsNew(false)
      }
    }
    if (closeAfterSave) setOpen(false)
    return nextCfg
  }

  async function quickToggleRuleEnabled(rule) {
    if (togglingRuleId || saving) return
    setTogglingRuleId(rule.id)
    setError('')
    try {
      const nextRules = rulesList.map(r => (r.id === rule.id ? { ...r, enabled: !r.enabled } : r))
      await persistRulesArray(nextRules)
      setSavedNotice(`已${!rule.enabled ? '启用' : '暂停'}「${rule.name}」`)
    } catch (err) {
      setError(err.message)
    } finally {
      setTogglingRuleId('')
    }
  }

  async function handleDeleteCurrentRule() {
    if (saving || editingIsNew || rulesList.length <= 1) return
    setSaving(true)
    setError('')
    try {
      const nextRules = rulesList.filter(r => r.id !== ruleDraft.id)
      await persistRulesArray(nextRules, { closeAfterSave: true })
      setSavedNotice(`已删除规则「${ruleDraft.name}」`)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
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

    let mergedKeywords = ruleDraft.keywords || []
    if (ruleDraft.mode === 'search' && keywordInput.trim()) {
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

    let mergedXKeywords = Array.isArray(ruleDraft.overseas?.xSearchKeywords)
      ? ruleDraft.overseas.xSearchKeywords
      : []
    if (ruleDraft.mode === 'search' && xKeywordInput.trim()) {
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

    let mergedTargets = Array.isArray(ruleDraft.targets) ? [...ruleDraft.targets] : []
    if (ruleDraft.mode === 'target' && targetInput.trim()) {
      const parts = targetInput.split(/[\n\r,，;]+/).map(s => s.trim()).filter(Boolean)
      const seen = new Set(mergedTargets.map(t => `${t.platform}::${t.value.toLowerCase()}`))
      for (const val of parts) {
        const meta = inferTargetMeta(val, targetPlatformChoice)
        const key = `${meta.platform}::${val.toLowerCase()}`
        if (!seen.has(key) && mergedTargets.length < 40) {
          seen.add(key)
          mergedTargets.push({
            id: `tgt-${Date.now().toString(36)}-${mergedTargets.length + 1}`,
            type: meta.type,
            platform: meta.platform,
            value: val,
            label: val,
          })
        }
      }
    }

    if (ruleDraft.mode === 'summary') {
      const rawPropCnt = ruleDraft.summaryConfig?.proposalCount
      if (rawPropCnt !== undefined && rawPropCnt !== '' && (Number(rawPropCnt) < 2 || Number(rawPropCnt) > 12)) {
        setError('每次生成选题提案数须在 2 ~ 12 个之间')
        return
      }
    } else if (ruleDraft.mode === 'target') {
      if (ruleDraft.enabled && mergedTargets.length === 0) {
        setError('启用特定博主/网站规则时，请至少添加一个博主或网站地址')
        return
      }
    } else {
      if (ruleDraft.enabled && ruleDraft.platforms.length === 0) {
        const modeVerb = ruleDraft.mode === 'feed' ? '刷流' : ruleDraft.mode === 'trending' ? '榜单' : '检索'
        setError(`启用规则时，请至少开启一个${modeVerb}平台`)
        return
      }
      if (ruleDraft.mode === 'search' && ruleDraft.enabled) {
        const hasGeneralKwPlat = ruleDraft.platforms.some(k => ['xiaohongshu', 'douyin', 'bilibili', 'youtube'].includes(k))
        if (hasGeneralKwPlat && mergedKeywords.length === 0) {
          setError('开启检索平台时，请至少添加一个搜索关键词')
          return
        }
        if (!hasGeneralKwPlat && ruleDraft.platforms.includes('x') && mergedXKeywords.length === 0) {
          setError('仅开启 X 关键词检索时，请至少添加一个 X 搜索词')
          return
        }
      }
    }

    const rawSteps = ruleDraft.overseas?.feedStepsPerPlatform
    if (rawSteps !== undefined && rawSteps !== '' && (Number(rawSteps) < 3 || Number(rawSteps) > 60)) {
      setError('海外单平台滚动步数须在 3 ~ 60 步之间')
      return
    }
    const rawMaxRun = ruleDraft.thresholds.maxItemsPerRun
    if (rawMaxRun !== undefined && rawMaxRun !== '' && (Number(rawMaxRun) < 1 || Number(rawMaxRun) > 500)) {
      setError('单次最多入库条数须在 1 ~ 500 条之间')
      return
    }
    const rawJitter = ruleDraft.scheduleJitterMinutes
    if (rawJitter !== undefined && rawJitter !== '' && (Number(rawJitter) < 0 || Number(rawJitter) > 240)) {
      setError('时间随机浮动范围须在 0 ~ 240 分钟之间')
      return
    }

    const hasDomesticSelected = ruleDraft.mode === 'search' && ruleDraft.platforms.some(k => ['xiaohongshu', 'douyin', 'bilibili', 'youtube'].includes(k))
    const preparedRule = {
      id: ruleDraft.id,
      name: (ruleDraft.name || '').trim() || defaultRuleName(ruleDraft.mode),
      mode: ruleDraft.mode,
      enabled: Boolean(ruleDraft.enabled),
      frequency: ruleDraft.frequency,
      weekdays: ruleDraft.weekdays,
      runTime: ruleDraft.runTime || '09:00',
      scheduleJitterMinutes: ruleDraft.mode === 'summary' ? 0 : clampIntValue(ruleDraft.scheduleJitterMinutes, 0, 240, 30),
      platforms: ruleDraft.mode === 'summary'
        ? []
        : ruleDraft.mode === 'target'
          ? [...new Set(mergedTargets.map(t => t.platform).filter(p => p !== 'website'))]
          : ruleDraft.platforms,
      keywords: hasDomesticSelected ? mergedKeywords : [],
      targets: ruleDraft.mode === 'target' ? mergedTargets : [],
      summaryConfig: {
        scope: ['current_week', 'recent_7d', 'recent_14d'].includes(ruleDraft.summaryConfig?.scope)
          ? ruleDraft.summaryConfig.scope
          : 'current_week',
        includeHistoryRecall: Boolean(ruleDraft.summaryConfig?.includeHistoryRecall ?? true),
        proposalCount: clampIntValue(ruleDraft.summaryConfig?.proposalCount, 2, 12, 5),
      },
      thresholds: {
        minLikes: {
          xiaohongshu: clampIntValue(ruleDraft.thresholds.minLikes.xiaohongshu, 0, 10000000, 0),
          douyin: clampIntValue(ruleDraft.thresholds.minLikes.douyin, 0, 10000000, 0),
          bilibili: clampIntValue(ruleDraft.thresholds.minLikes.bilibili, 0, 10000000, 0),
          x: clampIntValue(ruleDraft.thresholds.minLikes.x, 0, 10000000, 0),
          tiktok: clampIntValue(ruleDraft.thresholds.minLikes.tiktok, 0, 10000000, 0),
          instagram: clampIntValue(ruleDraft.thresholds.minLikes.instagram, 0, 10000000, 0),
          youtube: clampIntValue(ruleDraft.thresholds.minLikes.youtube, 0, 10000000, 0),
          github: clampIntValue(ruleDraft.thresholds.minLikes.github, 0, 10000000, 0),
          hellogithub: clampIntValue(ruleDraft.thresholds.minLikes.hellogithub, 0, 10000000, 0),
        },
        publishWindowDays: clampIntValue(ruleDraft.thresholds.publishWindowDays, 1, 365, 7),
        maxItemsPerKeyword: clampIntValue(ruleDraft.thresholds.maxItemsPerKeyword, 1, 100, 10),
        maxItemsPerRun: clampIntValue(ruleDraft.thresholds.maxItemsPerRun, 1, 500, 50),
        enforceMinLikes: Boolean(ruleDraft.thresholds.enforceMinLikes),
      },
      overseas: {
        autoBookmark: Boolean(ruleDraft.overseas?.autoBookmark ?? true),
        skipThemeFilter: Boolean(ruleDraft.overseas?.skipThemeFilter ?? false),
        feedStepsPerPlatform: clampIntValue(ruleDraft.overseas?.feedStepsPerPlatform, 3, 60, 25),
        xSearchKeywords: (ruleDraft.mode === 'search' && ruleDraft.platforms.includes('x')) ? mergedXKeywords : [],
      },
    }

    const existsIdx = rulesList.findIndex(r => r.id === preparedRule.id)
    const nextRules = existsIdx >= 0
      ? rulesList.map((r, i) => (i === existsIdx ? preparedRule : r))
      : [...rulesList, preparedRule]

    setSaving(true)
    setError('')
    setSavedNotice('')
    try {
      await persistRulesArray(nextRules, { updatedRuleId: preparedRule.id })
      setKeywordInput('')
      setXKeywordInput('')
      setTargetInput('')
      setSavedNotice(preparedRule.mode === 'summary' ? '任务规则已保存' : '抓取规则已保存')
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const showWeekdays = ruleDraft.frequency === 'weekly' || ruleDraft.frequency === 'twice_weekly'
  const freqChoices = ruleDraft.frequency === 'every_3_days'
    ? [...CORE_FREQUENCY_OPTIONS, { value: 'every_3_days', label: '每3天' }]
    : CORE_FREQUENCY_OPTIONS
  const enabledRules = rulesList.filter(r => r.enabled)
  const enabledRulesCount = enabledRules.length
  const opsRulesSummary = enabledRulesCount === 0
    ? '已暂停'
    : enabledRulesCount === 1
      ? `已启用 1 / ${rulesList.length} 条 · ${formatRuleScheduleText(enabledRules[0])}`
      : `已启用 ${enabledRulesCount} / ${rulesList.length} 条`
  const hasDomesticInDraft = ruleDraft.platforms.some(k => ['xiaohongshu', 'douyin', 'bilibili', 'youtube'].includes(k))
  const showGeneralKeywords = hasDomesticInDraft || !ruleDraft.platforms.includes('x')
  const showXKeywords = ruleDraft.platforms.includes('x')

  return (
    <>
      {variant === 'ops-minimal' ? (
        <div className={'ops-task-rules-wrap' + (rulesExpanded ? ' is-open' : '')}>
          <div className="ops-minimal-rule-bar">
            <button
              type="button"
              className="ops-minimal-rule-toggle"
              aria-expanded={rulesExpanded}
              onClick={() => setRulesExpanded(v => !v)}
            >
              <ChevronRight size={14} className="ops-fold-arrow" aria-hidden="true"/>
              <span className="ops-minimal-rule-left">
                <i className={'ops-lamp-dot ' + (enabledRulesCount > 0 ? 'is-green' : 'is-yellow')} aria-hidden="true"/>
                <strong>采集规则与定时任务</strong>
                <span className="ops-minimal-rule-time">{opsRulesSummary}</span>
                {savedNotice && !open && (
                  <span className="ops-minimal-rule-saved" role="status">{savedNotice}</span>
                )}
              </span>
            </button>

            <div className="ops-minimal-rule-actions">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => openCreateRuleModal('search')}
              >
                <Plus size={12}/>新建规则
              </Button>
            </div>
          </div>

          {!open && error && (
            <p className="ops-monitor-error" role="alert" style={{ margin: '0 16px 10px' }}>{error}</p>
          )}

          {rulesExpanded && (
            <RuleList
              rules={rulesList}
              togglingRuleId={togglingRuleId}
              onToggle={rule => void quickToggleRuleEnabled(rule)}
              onEdit={openEditRuleModal}
            />
          )}
        </div>
      ) : (
        <div className="weekly-hot-compact-bar weekly-hot-config-bar">
          <div className="weekly-hot-config-summary">
            <span className="weekly-hot-config-badge">
              <Flame size={14}/>
              <strong>任务配置</strong>
            </span>
            <span className={'weekly-hot-status-pill' + (enabledRulesCount > 0 ? ' is-on' : ' is-off')}>
              {enabledRulesCount > 0 ? `已启用 ${enabledRulesCount} 条` : '已暂停'}
            </span>
            {queueFeedback && (
              canViewMonitor ? (
                <a href="#monitor" className="weekly-hot-saved-inline">
                  <Check size={13}/>{queueFeedback} · 查看队列 →
                </a>
              ) : (
                <span className="weekly-hot-saved-inline" role="status">
                  <Check size={13}/>{queueFeedback}
                </span>
              )
            )}
            {savedNotice && !open && !queueFeedback && (
              <span className="weekly-hot-saved-inline" role="status">
                <Check size={13}/>规则已更新
              </span>
            )}
          </div>

          <div className="weekly-hot-config-bar-actions">
            <Button type="button" size="sm" variant="ghost"
              disabled={enqueueing || savedConfig.platforms.length === 0}
              onClick={quickEnqueue}>
              <Play size={13}/>
              <span>{enqueueing ? '入队中…' : '派发到队列'}</span>
            </Button>
            <Button type="button" size="sm" variant="outline"
              onClick={() => openEditRuleModal(rulesList[0] || createFreshRuleDraft('search'))}>
              <SlidersHorizontal size={13}/>
              <span>配置规则</span>
            </Button>
          </div>
        </div>
      )}

      <ConfigDialogFrame
        open={open}
        onOpenChange={nextOpen => { if (!saving) setOpen(nextOpen) }}
        formAriaLabel={ruleDraft.mode === 'summary' ? '任务规则设置' : '抓取任务规则设置'}
        onSubmit={saveConfig}
        title={editingIsNew
          ? (ruleDraft.mode === 'summary' ? '新建任务规则' : '新建抓取任务规则')
          : `配置规则 · ${ruleDraft.name || defaultRuleName(ruleDraft.mode)}`}
        description={ruleDraft.mode === 'summary' ? (
          <span className="cfg-head-meta">
            <span className="cfg-head-meta-item">{formatRuleSchedule(ruleDraft)}</span>
            <span className="cfg-head-meta-item">{formatRuleScopeBrief(ruleDraft)}</span>
          </span>
        ) : (
          <span className="cfg-head-meta">
            <span className="cfg-head-meta-item">{formatRuleSchedule(ruleDraft)}</span>
            {activePlatformSummaries.map((item, idx) => (
              <span key={`head-plat-${idx}`} className="cfg-head-meta-item">
                {item}{idx < activePlatformSummaries.length - 1 ? '、' : ''}
              </span>
            ))}
          </span>
        )}
        switchChecked={ruleDraft.enabled}
        switchLabel={ruleDraft.enabled ? '启用规则' : '已暂停'}
        onSwitchChange={checked => {
          setSavedNotice('')
          setRuleDraft(cur => ({ ...cur, enabled: checked }))
        }}
        closeAriaLabel={ruleDraft.mode === 'summary' ? '关闭任务规则弹窗' : '关闭抓取规则弹窗'}
        error={error}
        statusNotice={savedNotice}
        footerLeft={(
          <>
            {!editingIsNew && rulesList.length > 1 && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={saving}
                className="weekly-hot-delete-rule-btn"
                onClick={() => void handleDeleteCurrentRule()}
              >
                <Trash2 size={13}/>删除规则
              </Button>
            )}
            {variant !== 'ops-minimal' && canViewMonitor && (
              <a href="#monitor" className="weekly-hot-monitor-link" onClick={() => setOpen(false)}>
                查看抓取机状态与队列 →
              </a>
            )}
          </>
        )}
        footerActions={(
          <>
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>
              关闭
            </Button>
            <Button type="submit" size="sm" disabled={saving || !isDirty}>
              <Check size={14}/>{saving ? '保存中…' : (ruleDraft.mode === 'summary' ? '保存规则' : '保存抓取规则')}
            </Button>
          </>
        )}
      >
        <div className="cfg-section">
          <div className="cfg-section-head">
            <span className="cfg-section-title">任务类型</span>
          </div>
          <RuleModePicker mode={ruleDraft.mode} onSelect={switchRuleMode}/>
          <FieldRow label="规则名称">
            <input
              type="text"
              className="cfg-input"
              maxLength={60}
              aria-label="规则名称"
              placeholder={defaultRuleName(ruleDraft.mode)}
              value={ruleDraft.name}
              onChange={e => {
                setSavedNotice('')
                setRuleDraft(cur => ({ ...cur, name: e.target.value }))
              }}
            />
          </FieldRow>
        </div>

        <RuleSchedule
          title={ruleDraft.mode === 'summary' ? '运行时间' : '抓取时间'}
          enabled={ruleDraft.enabled}
          frequency={ruleDraft.frequency}
          freqChoices={freqChoices}
          showWeekdays={showWeekdays}
          weekdays={ruleDraft.weekdays}
          runTime={ruleDraft.runTime}
          onFrequencyChange={handleFrequencyChange}
          onToggleWeekday={toggleWeekday}
          onRunTimeChange={val => {
            setSavedNotice('')
            setRuleDraft(cur => ({ ...cur, runTime: val }))
          }}
        />

        {ruleDraft.mode === 'search' && (
          <>
            <PlatformRows
              title="检索平台"
              options={SEARCH_PLATFORM_OPTIONS}
              selectedKeys={ruleDraft.platforms}
              minLikes={ruleDraft.thresholds.minLikes}
              step={100}
              thresholdAriaSuffix="最低点赞门槛"
              onToggle={togglePlatform}
              onChangeMinLikes={updateMinLikes}
              onBlurMinLikes={blurMinLikes}
            />

            <div className="cfg-section">
              <div className={showGeneralKeywords && showXKeywords ? 'cfg-pair' : ''}>
                {showGeneralKeywords && (
                  <EntryList
                    title={`搜索关键词（${ruleDraft.keywords.length}）`}
                    items={ruleDraft.keywords.map(kw => ({
                      key: kw,
                      text: kw,
                      removeKey: kw,
                      removeAriaLabel: `移除关键词 ${kw}`,
                    }))}
                    inputValue={keywordInput}
                    inputMaxLength={300}
                    inputAriaLabel="新增搜索关键词"
                    inputPlaceholder="输入新词，回车或点添加"
                    restoreLabel="恢复默认词"
                    onRestore={() => {
                      setSavedNotice('')
                      setRuleDraft(cur => ({ ...cur, keywords: [...DEFAULT_WEEKLY_HOT_CONFIG.keywords] }))
                    }}
                    onInputChange={setKeywordInput}
                    onAdd={() => appendKeywords(keywordInput)}
                    onRemove={removeKeyword}
                  />
                )}

                {showXKeywords && (
                  <EntryList
                    title={`X 高赞搜索词（${(ruleDraft.overseas?.xSearchKeywords || []).length}）`}
                    hint="单轮最多轮换 3 词"
                    items={(ruleDraft.overseas?.xSearchKeywords || []).map(kw => ({
                      key: kw,
                      text: kw,
                      removeKey: kw,
                      removeAriaLabel: `移除 X 关键词 ${kw}`,
                    }))}
                    inputValue={xKeywordInput}
                    inputMaxLength={200}
                    inputAriaLabel="新增 X 搜索关键词"
                    inputPlaceholder="输入 X 英文/中文检索词"
                    restoreLabel="恢复默认 X 搜索词"
                    onRestore={() => {
                      setSavedNotice('')
                      setRuleDraft(cur => ({
                        ...cur,
                        overseas: { ...(cur.overseas || DEFAULT_OVERSEAS), xSearchKeywords: [...DEFAULT_OVERSEAS.xSearchKeywords] },
                      }))
                    }}
                    onInputChange={setXKeywordInput}
                    onAdd={() => appendXKeywords(xKeywordInput)}
                    onRemove={removeXKeyword}
                  />
                )}
              </div>
            </div>
          </>
        )}

        {ruleDraft.mode === 'feed' && (
          <>
            <PlatformRows
              title="刷流平台"
              options={FEED_PLATFORM_OPTIONS}
              selectedKeys={ruleDraft.platforms}
              minLikes={ruleDraft.thresholds.minLikes}
              step={100}
              thresholdAriaSuffix="最低点赞门槛"
              onToggle={togglePlatform}
              onChangeMinLikes={updateMinLikes}
              onBlurMinLikes={blurMinLikes}
            />

            <div className="cfg-section">
              <div className="cfg-section-head">
                <span className="cfg-section-title">刷流与养号动作</span>
              </div>
              <CheckRow
                checked={Boolean(ruleDraft.overseas?.autoBookmark ?? true)}
                onChange={checked => {
                  setSavedNotice('')
                  setRuleDraft(cur => ({
                    ...cur,
                    overseas: { ...(cur.overseas || DEFAULT_OVERSEAS), autoBookmark: checked },
                  }))
                }}
                label="高赞达标内容顺手在原站收藏 / 书签（YouTube 为稍后观看）"
                hint="若已开启 AI 精筛，可先关闭原站收藏以免干扰推荐流。"
              />
              <NumberField
                label="每平台每次刷流"
                value={ruleDraft.overseas?.feedStepsPerPlatform ?? 25}
                min={3}
                max={60}
                unit="条"
                ariaLabel="单平台每次刷流条数"
                onChange={v => {
                  setSavedNotice('')
                  setRuleDraft(cur => ({
                    ...cur,
                    overseas: { ...(cur.overseas || DEFAULT_OVERSEAS), feedStepsPerPlatform: sanitizeDigitDraft(v) },
                  }))
                }}
                onBlur={() => {
                  setRuleDraft(cur => ({
                    ...cur,
                    overseas: {
                      ...(cur.overseas || DEFAULT_OVERSEAS),
                      feedStepsPerPlatform: clampIntValue(cur.overseas?.feedStepsPerPlatform, 3, 60, 25),
                    },
                  }))
                }}
              />
              <p className="cfg-helper">
                按不重复作品计数。建议每天建 2 条错峰刷流规则各刷 25 条；YouTube 首页推荐流需在抓取机登录对应账号。
              </p>
            </div>
          </>
        )}

        {ruleDraft.mode === 'favorites' && (
          <>
            <PlatformRows
              title="点赞与收藏来源"
              options={FAVORITES_PLATFORM_OPTIONS}
              selectedKeys={ruleDraft.platforms}
              minLikes={ruleDraft.thresholds.minLikes}
              step={100}
              thresholdAriaSuffix="最低点赞门槛"
              onToggle={togglePlatform}
              onChangeMinLikes={updateMinLikes}
              onBlurMinLikes={blurMinLikes}
            />

            <div className="cfg-section">
              <div className="cfg-section-head">
                <span className="cfg-section-title">同步筛选范围</span>
              </div>
              <CheckRow
                checked={Boolean(ruleDraft.overseas?.skipThemeFilter ?? false)}
                onChange={checked => {
                  setSavedNotice('')
                  setRuleDraft(cur => ({
                    ...cur,
                    overseas: { ...(cur.overseas || DEFAULT_OVERSEAS), skipThemeFilter: checked },
                  }))
                }}
                label="不限六大主题词（同步赞过视频与稍后观看中全部达标视频）"
              />
              <p className="cfg-helper">
                入库后标记为「YouTube 点赞与收藏」来源，与桌面端「一键读取收藏夹」自动跨通道去重。
              </p>
            </div>
          </>
        )}

        {ruleDraft.mode === 'trending' && (
          <PlatformRows
            title="开源与技术趋势榜单（免登录公开抓取）"
            options={TRENDING_PLATFORM_OPTIONS}
            selectedKeys={ruleDraft.platforms}
            minLikes={ruleDraft.thresholds.minLikes}
            step={50}
            thresholdAriaSuffix="最低星标门槛"
            helperText="自动过滤底层纯代码库，结合「AI 选品与排序策略」仅入库与 AIGC、Vibe Coding、设计视觉、办公效率相关的开源项目。"
            onToggle={togglePlatform}
            onChangeMinLikes={updateMinLikes}
            onBlurMinLikes={blurMinLikes}
          />
        )}

        {ruleDraft.mode === 'target' && (
          <div className="cfg-section">
            <EntryList
              targetMode
              title={`监控博主主页或特定网站（${ruleDraft.targets.length}）`}
              items={ruleDraft.targets.map(tgt => ({
                key: tgt.id,
                platformLabel: ALL_PLATFORM_LABELS[tgt.platform] || tgt.platform,
                text: tgt.value,
                removeKey: tgt.id,
                removeAriaLabel: `移除目标 ${tgt.value}`,
              }))}
              targetPlatformChoice={targetPlatformChoice}
              onTargetPlatformChange={setTargetPlatformChoice}
              inputValue={targetInput}
              inputAriaLabel="新增博主或网站地址"
              inputPlaceholder="粘贴博主主页链接、@账号名或网站 URL"
              onInputChange={setTargetInput}
              onAdd={() => appendTargets(targetInput)}
              onRemove={removeTarget}
              emptyHint="支持 X 博主、YouTube 频道和公开网站 / RSS 地址，按此规则独立排期巡检收录。"
            />
          </div>
        )}

        {ruleDraft.mode === 'summary' && (
          <div className="cfg-section">
            <div className="cfg-section-head">
              <span className="cfg-section-title">选题总结范围与产出</span>
            </div>
            <FieldRow label="分析范围" stackNarrow>
              <SegmentGroup
                options={[
                  { value: 'current_week', label: '本周' },
                  { value: 'recent_7d', label: '近 7 天' },
                  { value: 'recent_14d', label: '近 14 天' },
                ]}
                value={ruleDraft.summaryConfig?.scope || 'current_week'}
                ariaLabel="选题总结分析范围"
                className="cfg-freq-seg"
                buttonClassName="weekly-hot-freq-btn"
                onChange={nextScope => {
                  setSavedNotice('')
                  setRuleDraft(cur => ({
                    ...cur,
                    summaryConfig: {
                      ...normalizeSummaryConfigObj(cur.summaryConfig),
                      scope: nextScope,
                    },
                  }))
                }}
              />
            </FieldRow>
            <p className="cfg-helper">本周按周四至周三计算。</p>
            <NumberField
              label="每次生成提案"
              value={ruleDraft.summaryConfig?.proposalCount ?? 5}
              min={2}
              max={12}
              unit="个"
              ariaLabel="每次生成选题提案数"
              onChange={v => {
                setSavedNotice('')
                setRuleDraft(cur => ({
                  ...cur,
                  summaryConfig: {
                    ...(cur.summaryConfig || DEFAULT_SUMMARY_CONFIG),
                    proposalCount: sanitizeDigitDraft(v),
                  },
                }))
              }}
              onBlur={() => {
                setRuleDraft(cur => ({
                  ...cur,
                  summaryConfig: {
                    ...normalizeSummaryConfigObj(cur.summaryConfig),
                    proposalCount: clampIntValue(cur.summaryConfig?.proposalCount, 2, 12, 5),
                  },
                }))
              }}
            />
            <CheckRow
              checked={Boolean(ruleDraft.summaryConfig?.includeHistoryRecall ?? true)}
              onChange={checked => {
                setSavedNotice('')
                setRuleDraft(cur => ({
                  ...cur,
                  summaryConfig: {
                    ...normalizeSummaryConfigObj(cur.summaryConfig),
                    includeHistoryRecall: checked,
                  },
                }))
              }}
              label="补充半年内高表现老参考做互补组合"
              hint="自动与正式选题库排重并联动近期商单。"
            />
          </div>
        )}

        {ruleDraft.mode !== 'summary' && (
        <RuleAdvanced
          ruleDraft={ruleDraft}
          advancedOpen={advancedOpen}
          onToggleOpen={() => setAdvancedOpen(v => !v)}
          onUpdateThreshold={updateThresholdField}
          onBlurThreshold={blurThresholdField}
          onUpdateFeedSteps={v => {
            setSavedNotice('')
            setRuleDraft(cur => ({
              ...cur,
              overseas: { ...(cur.overseas || DEFAULT_OVERSEAS), feedStepsPerPlatform: sanitizeDigitDraft(v) },
            }))
          }}
          onBlurFeedSteps={() => {
            setRuleDraft(cur => ({
              ...cur,
              overseas: {
                ...(cur.overseas || DEFAULT_OVERSEAS),
                feedStepsPerPlatform: clampIntValue(cur.overseas?.feedStepsPerPlatform, 3, 60, 25),
              },
            }))
          }}
          onUpdateJitter={v => updateTopInt('scheduleJitterMinutes', v)}
          onBlurJitter={() => blurTopInt('scheduleJitterMinutes', 0, 240, 30)}
        />
        )}

        {variant === 'ops-minimal' && ruleDraft.mode !== 'summary' && (
          <p className="cfg-helper">保存后，Mac mini 下次心跳或领单时自动同步最新规则。</p>
        )}
      </ConfigDialogFrame>
    </>
  )
}

export function AiCurationMonitorModule({ config, activeDealsSummary = null, refreshAuth, onSaved }) {
  const savedConfig = useMemo(() => mergeWithDefaults(config), [config])
  const rulesList = savedConfig.rules
  const savedAiCuration = savedConfig.aiCuration || DEFAULT_AI_CURATION

  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(() => normalizeAiCurationObj(savedAiCuration))
  const [baselineJson, setBaselineJson] = useState('')
  const [customModelMode, setCustomModelMode] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [savedNotice, setSavedNotice] = useState('')
  const modelInputRef = useRef(null)

  function openModal() {
    const clean = normalizeAiCurationObj(savedAiCuration)
    setDraft(clean)
    setBaselineJson(JSON.stringify(clean))
    setCustomModelMode(!AI_MODEL_PRESETS.some(p => p.value === clean.model))
    setError('')
    setSavedNotice('')
    setOpen(true)
  }

  const isDirty = useMemo(() => JSON.stringify(draft) !== baselineJson, [draft, baselineJson])

  const highCats = useMemo(
    () => CURATION_CATEGORY_KEYS.filter(k => (savedAiCuration.categoryWeights?.[k] || DEFAULT_CATEGORY_WEIGHTS[k]) === 'high'),
    [savedAiCuration],
  )
  const medCats = useMemo(
    () => CURATION_CATEGORY_KEYS.filter(k => (savedAiCuration.categoryWeights?.[k] || DEFAULT_CATEGORY_WEIGHTS[k]) === 'medium'),
    [savedAiCuration],
  )
  const lowCats = useMemo(
    () => CURATION_CATEGORY_KEYS.filter(k => (savedAiCuration.categoryWeights?.[k] || DEFAULT_CATEGORY_WEIGHTS[k]) === 'low'),
    [savedAiCuration],
  )

  const activePreset = !customModelMode ? AI_MODEL_PRESETS.find(p => p.value === draft.model) : null
  const selectModelValue = activePreset ? activePreset.value : '__custom__'

  async function handleSave(event) {
    event.preventDefault()
    if (saving) return
    const normalizedPrompt = String(draft.profilePrompt || '').replace(/\r\n/g, '\n').trim()
    if (normalizedPrompt.length > 6000) {
      setError(`黄白账号选品手册不能超过 6000 字（当前 ${normalizedPrompt.length} 字）`)
      return
    }
    const prepared = {
      enabled: Boolean(draft.enabled),
      model: String(draft.model || '').trim().slice(0, 80) || DEFAULT_AI_CURATION.model,
      profilePrompt: normalizedPrompt || DEFAULT_HUANGBAI_PROFILE_PROMPT,
      keepPerRun: clampIntValue(draft.keepPerRun, 1, 50, 10),
      hotSlots: clampIntValue(draft.hotSlots, 0, 50, 7),
      darkHorseSlots: clampIntValue(draft.darkHorseSlots, 0, 50, 3),
      maxOtherInspiration: clampIntValue(draft.maxOtherInspiration, 0, 50, 2),
      otherInspirationMaxPercent: clampIntValue(draft.otherInspirationMaxPercent, 0, 100, 20),
      otherInspirationMinScore: clampIntValue(draft.otherInspirationMinScore, 1, 5, 4),
      minMatchScore: clampIntValue(draft.minMatchScore, 1, 5, 3),
      categoryWeights: Object.fromEntries(
        CURATION_CATEGORY_KEYS.map(k => [
          k,
          ['high', 'medium', 'low'].includes(draft.categoryWeights?.[k])
            ? draft.categoryWeights[k]
            : DEFAULT_CATEGORY_WEIGHTS[k],
        ])
      ),
      skipFeedKeywordFilter: Boolean(draft.skipFeedKeywordFilter),
      linkActiveDeals: Boolean(draft.linkActiveDeals),
      dealWindowDays: clampIntValue(draft.dealWindowDays, 7, 90, 30),
    }

    const hbInterval = clampIntValue(savedConfig.heartbeatIntervalMinutes, 5, 360, 60)
    const hbJitter = clampIntValue(savedConfig.heartbeatJitterMinutes, 0, Math.floor(hbInterval / 2), 10)
    setSaving(true)
    setError('')
    setSavedNotice('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'topics.saveWeeklyHotConfig',
          input: {
            heartbeatIntervalMinutes: hbInterval,
            heartbeatJitterMinutes: hbJitter,
            rules: rulesList,
            aiCuration: prepared,
          },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) {
        await refreshAuth?.()
        throw new Error('登录状态已过期，请重新登录后再试')
      }
      if (!res.ok) throw new Error(json.error || '保存 AI 选品策略失败')
      const nextCfg = mergeWithDefaults(json.config)
      onSaved?.(nextCfg)
      const synced = normalizeAiCurationObj(nextCfg.aiCuration)
      setDraft(synced)
      setBaselineJson(JSON.stringify(synced))
      setCustomModelMode(!AI_MODEL_PRESETS.some(p => p.value === synced.model))
      setSavedNotice('已保存')
      setOpen(false)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="ops-curation-module" aria-label="AI 选品与排序策略模块">
      <CurationOverview
        savedAiCuration={savedAiCuration}
        activeDealsSummary={activeDealsSummary}
        highCats={highCats}
        medCats={medCats}
        lowCats={lowCats}
        savedNotice={!open ? savedNotice : ''}
        onOpenModal={openModal}
      />

      <ConfigDialogFrame
        open={open}
        onOpenChange={nextOpen => { if (!saving) setOpen(nextOpen) }}
        dialogClassName="ops-curation-dialog"
        formAriaLabel="AI 选品标准设置"
        onSubmit={handleSave}
        title="AI 选品标准与排序策略"
        description="保存后下次刷流或定时任务自动同步至 Mac mini。"
        switchChecked={draft.enabled}
        switchLabel="启用 AI 精筛"
        onSwitchChange={checked => setDraft(cur => ({ ...cur, enabled: checked }))}
        closeAriaLabel="关闭 AI 选品配置弹窗"
        error={error}
        footerLeft={null}
        footerActions={(
          <>
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>
              关闭
            </Button>
            <Button type="submit" size="sm" disabled={saving || !isDirty}>
              <Check size={14}/>{saving ? '保存中…' : '保存选品策略'}
            </Button>
          </>
        )}
      >
        <div className="cfg-section">
          <div className="cfg-section-head">
            <span className="cfg-section-title">初筛与商单</span>
          </div>
          <div className="cfg-checks-inline">
            <CheckRow
              checked={Boolean(draft.skipFeedKeywordFilter)}
              onChange={checked => setDraft(cur => ({ ...cur, skipFeedKeywordFilter: checked }))}
              label="刷流仅按最低赞初筛"
              hint="取消勾选则按关键词初筛"
            />
            <CheckRow
              checked={Boolean(draft.linkActiveDeals)}
              onChange={checked => setDraft(cur => ({ ...cur, linkActiveDeals: checked }))}
              label="联动待拍商单"
              hint="匹配客户需求的案例走绿色通道保留"
            />
          </div>

          {draft.linkActiveDeals && (
            <>
              <NumberField
                label="提前匹配"
                value={draft.dealWindowDays}
                min={7}
                max={90}
                unit="天"
                ariaLabel="提前匹配未来商单天数"
                onChange={v => setDraft(cur => ({ ...cur, dealWindowDays: sanitizeDigitDraft(v) }))}
                onBlur={() => setDraft(cur => ({ ...cur, dealWindowDays: clampIntValue(cur.dealWindowDays, 7, 90, 30) }))}
              />
              <DealPreview
                activeDealsSummary={activeDealsSummary}
                savedWindowDays={savedAiCuration.dealWindowDays}
                draftWindowDays={draft.dealWindowDays}
              />
            </>
          )}
        </div>

        <WeightRows
          categoryWeights={draft.categoryWeights}
          onChange={(catKey, nextLevel) => setDraft(cur => ({
            ...cur,
            categoryWeights: {
              ...DEFAULT_CATEGORY_WEIGHTS,
              ...(cur.categoryWeights || {}),
              [catKey]: nextLevel,
            },
          }))}
          onRestore={() => setDraft(cur => ({ ...cur, categoryWeights: { ...DEFAULT_CATEGORY_WEIGHTS } }))}
        />

        <div className="cfg-section">
          <div className="cfg-section-head">
            <span className="cfg-section-title">精筛模型</span>
          </div>
          <FieldRow label="模型预设" stackNarrow>
            <select
              className="cfg-select"
              aria-label="选择精筛模型"
              value={selectModelValue}
              onChange={e => {
                const val = e.target.value
                if (val === '__custom__') {
                  setCustomModelMode(true)
                  setTimeout(() => {
                    modelInputRef.current?.focus()
                    modelInputRef.current?.select?.()
                  }, 0)
                } else {
                  setCustomModelMode(false)
                  setDraft(cur => ({ ...cur, model: val }))
                }
              }}
            >
              {AI_MODEL_PRESETS.map(p => (
                <option key={p.value} value={p.value}>{p.label}</option>
              ))}
              <option value="__custom__">自定义模型名</option>
            </select>
          </FieldRow>
          <FieldRow label="模型名称" stackNarrow>
            <input
              ref={modelInputRef}
              type="text"
              className="cfg-input"
              maxLength={80}
              aria-label="精筛模型名称"
              placeholder="输入模型名（如 gemini-3.1-pro-preview）"
              value={draft.model}
              onChange={e => {
                const v = e.target.value
                setDraft(cur => ({ ...cur, model: v }))
                setCustomModelMode(!AI_MODEL_PRESETS.some(p => p.value === v))
              }}
            />
          </FieldRow>
          <p className="cfg-helper">
            {activePreset ? activePreset.hint : '可填写任意已配置的模型标识，最长 80 字。'}
          </p>
        </div>

        <QuotaFields
          draft={draft}
          onChangeField={(field, val) => setDraft(cur => ({ ...cur, [field]: sanitizeDigitDraft(val) }))}
          onBlurField={(field, min, max, fb) => setDraft(cur => ({ ...cur, [field]: clampIntValue(cur[field], min, max, fb) }))}
        />

        <div className="cfg-section">
          <div className="cfg-section-head">
            <div className="cfg-section-title-wrap">
              <span className="cfg-section-title">黄白账号选品手册</span>
              <span className="cfg-char-count numeric">
                {String(draft.profilePrompt || '').length} / 6000 字
              </span>
            </div>
            <button
              type="button"
              className="weekly-hot-text-btn"
              onClick={() => setDraft(cur => ({ ...cur, profilePrompt: DEFAULT_HUANGBAI_PROFILE_PROMPT }))}
            >
              <Sparkles size={12}/>恢复黄白默认画像
            </button>
          </div>
          <textarea
            className="ops-curation-prompt-textarea"
            rows={10}
            maxLength={6000}
            aria-label="黄白账号选品手册提示词"
            value={draft.profilePrompt}
            onChange={e => setDraft(cur => ({ ...cur, profilePrompt: e.target.value }))}
            placeholder="描述黄白账号定位、6 大类偏好、允许优秀非教程案例等…"
          />
        </div>
      </ConfigDialogFrame>
    </div>
  )
}
