import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  ArrowRight, ArrowUpRight, Bookmark, CalendarDays, Check, ChevronDown, EyeOff, Film, Flame,
  FolderPlus, Heart, Image as ImageIcon, Layers, Lightbulb, Link2, MessageSquare,
  Pencil, Play, Plus, RefreshCw, RotateCcw, Search, Send, Sparkles, Star, Trash2, Users, X,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import './topics.css'
import TopicPlayer, { OriginalTopicLink } from './TopicPlayer.jsx'
import FavoriteSync from './FavoriteSync.jsx'
import WeeklyHotConfigPanel from './WeeklyHotConfigPanel.jsx'
import { instagramCode } from './favorite-rules.js'
import { useAccount, usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import { topicReferenced, topicReferences } from './studio-links.js'
import { TopicPlan } from './ProjectPlans.jsx'
import { categories, platforms as allPlatforms, todayDate, topicDecisions } from './model.js'
import { CategoryChecks, OwnerChecks, OwnerOptions, options } from './editors.jsx'
import {
  extractVideoShare, formatLikes, isAutoSyncedTopic, isPlayableTopicMedia, isSystemTopicSourceType,
  isTopicFavorited, isWeeklyHotTopic, itemActiveMonths, itemActiveWeeks, itemCollectedDate, itemMonth,
  itemWeekStart, matchesAccount, matchesTopicMember, matchesTopicScope, matchesTopicSourceChannel,
  normalizeTopicTags, orderedMemberNames, ownManualRecommendation, sourceLabel, topicCategoryLabel,
  topicDescriptionIssue, topicEditChanges, topicEditDraft, topicReasonIssue, topicWeekLabel,
  topicWeekStart, topicWeeklyKeywords,
} from './topic-week.js'

const endpoint = '/api/workbench?topics=1'
const externalLibrary = import.meta.env.VITE_WORKBENCH_TOPICS_URL?.trim()
const PAGE_BATCH_SIZE = 40
const isPlainEnter = event =>
  event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229

const primaryOwner = item => item.owner?.name || item.recommendations?.[0]?.author || '未知成员'

function hasActiveTextSelection() {
  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0)
}

function linkedPromotedProjects(item, projects = []) {
  if (!item || !projects.length) return []
  const ids = new Set([
    ...(Array.isArray(item.promotedProjectIds) ? item.promotedProjectIds : []),
    ...(item.promotedProjectId ? [item.promotedProjectId] : []),
  ].filter(Boolean))
  return projects.filter(p =>
    ids.has(p.id) ||
    p.sourceTopicId === item.id ||
    (Array.isArray(p.sourceTopicIds) && p.sourceTopicIds.includes(item.id))
  )
}

function TopicThumbImage({ item }) {
  const [failed, setFailed] = useState(false)
  const src = '/api/workbench?topicThumb=1&id=' + encodeURIComponent(item.id) + (item.thumbUpdatedAt ? '&t=' + item.thumbUpdatedAt : '')
  useEffect(() => { setFailed(false) }, [src])
  if (failed) {
    return <span className="topic-thumb-placeholder">
      {item.mediaType === 'image' ? <ImageIcon size={22}/> : item.category === '选题' && !item.url ? <Lightbulb size={22}/> : <Film size={22}/>}
    </span>
  }
  return <img src={src} alt={item.title || '封面'} loading="lazy" onError={() => setFailed(true)}/>
}

function TopicRecommendationsPanel({ item, user, postAction, dark = false }) {
  const ownManual = ownManualRecommendation(item, user)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    setEditing(false)
    setText(ownManual?.text || '')
    setErr('')
  }, [item.id, ownManual?.text])

  const issue = text.trim() ? topicReasonIssue(text, item.url || '', item.title || '') : '请填写你的推荐理由'

  async function saveOwnReason(event) {
    event.preventDefault()
    if (busy || issue) return
    setBusy(true)
    setErr('')
    try {
      await postAction('topics.update', { id: item.id, recommendation: text.trim() })
      setEditing(false)
    } catch (e) {
      setErr(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function removeOwnReason() {
    if (busy || !confirm('删除你在这条卡片上的个人推荐理由？')) return
    setBusy(true)
    setErr('')
    try {
      await postAction('topics.update', { id: item.id, removeRecommendation: true })
      setEditing(false)
      setText('')
    } catch (e) {
      setErr(e.message)
    } finally {
      setBusy(false)
    }
  }

  const recs = item.recommendations || []

  return <div className={'topic-collab-block' + (dark ? ' is-dark' : '')}>
    <div className="topic-collab-head">
      <h3>推荐理由（{recs.length}）</h3>
      {!item.deletedAt && !editing && (
        <button type="button" className="topic-inline-action" onClick={() => { setText(ownManual?.text || ''); setErr(''); setEditing(true) }}>
          <Pencil size={12}/>{ownManual ? '修改我的理由' : '＋写我的推荐理由'}
        </button>
      )}
    </div>
    {editing && !item.deletedAt && (
      <form className="topic-own-reason-form" onSubmit={saveOwnReason}>
        <textarea rows={2} maxLength={2000} value={text} disabled={busy}
          placeholder="用自己的话说说为什么值得参考或适合我们的账号…"
          onChange={e => setText(e.target.value)}/>
        {text.trim() && issue && <p className="form-error" role="status">{issue}</p>}
        {err && <p className="form-error" role="alert">{err}</p>}
        <div className="topic-own-reason-actions">
          {ownManual && <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={removeOwnReason}><Trash2 size={12}/>删除我的理由</Button>}
          <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => { setEditing(false); setErr('') }}>取消</Button>
          <Button type="submit" size="xs" disabled={busy || Boolean(issue)}><Check size={12}/>{busy ? '保存中…' : '保存理由'}</Button>
        </div>
      </form>
    )}
    {!editing && err && <p className="form-error" role="alert">{err}</p>}
    <div className="topic-recs-list">
      {recs.length === 0 ? <p className="topic-comments-empty">暂无推荐理由，点击右上角补充你的看法。</p>
        : recs.map(entry => {
          const isMine = !isSystemTopicSourceType(entry.sourceType) && matchesAccount(entry.accountId, entry.author, user)
          return <article className="topic-recommendation" key={entry.id}>
            <div>
              <span className="topic-avatar" title={entry.author}>{entry.author.slice(-2)}</span>
              <strong>{entry.author}</strong>
              {entry.sourceType === 'browser-favorite' && <em className="topic-sync-tag">自动同步</em>}
              {entry.sourceType === 'weekly-hot' && <em className="topic-sync-tag is-weekly">每周高赞</em>}
              <time>{itemCollectedDate({ createdAt: entry.createdAt })}</time>
              {isMine && !item.deletedAt && !editing && (
                <span className="topic-entry-inline-btns">
                  <button type="button" onClick={() => { setText(entry.text); setEditing(true) }}>编辑</button>
                  <button type="button" onClick={removeOwnReason}>删除</button>
                </span>
              )}
            </div>
            <p>{entry.text}</p>
          </article>
        })}
    </div>
  </div>
}

function TopicCommentsPanel({ item, user, postAction, dark = false }) {
  const [commentText, setCommentText] = useState('')
  const [commentBusy, setCommentBusy] = useState(false)
  const [commentErr, setCommentErr] = useState('')

  useEffect(() => {
    setCommentText('')
    setCommentErr('')
  }, [item.id])

  async function submitComment(event) {
    event?.preventDefault()
    const snapshot = commentText.trim()
    if (!snapshot || commentBusy) return
    setCommentBusy(true)
    setCommentErr('')
    try {
      await postAction('topics.comment', { id: item.id, text: snapshot })
      // 仅移除刚成功发出的快照文字，不误清发送期间继续输入的新字
      setCommentText(cur => cur.trim() === snapshot ? '' : cur)
    } catch (e) {
      setCommentErr(e.message)
    } finally {
      setCommentBusy(false)
    }
  }

  async function removeComment(commentId) {
    if (commentBusy) return
    setCommentBusy(true)
    setCommentErr('')
    try {
      await postAction('topics.update', { id: item.id, deleteCommentId: commentId })
    } catch (e) {
      setCommentErr(e.message)
    } finally {
      setCommentBusy(false)
    }
  }

  const comments = item.comments || []
  return <div className={'topic-collab-block' + (dark ? ' is-dark' : '')}>
    <h3>团队评论（{comments.length}）</h3>
    <div className="topic-comments-box">
      {comments.length === 0
        ? <p className="topic-comments-empty">还没有团队评论，在下方说说你的想法。</p>
        : comments.map(c => {
          const isMine = matchesAccount(c.accountId, c.author, user)
          return <article className="topic-recommendation" key={c.id}>
            <div>
              <span className="topic-avatar" title={c.author}>{c.author.slice(-2)}</span>
              <strong>{c.author}</strong>
              <time>{itemCollectedDate({ createdAt: c.createdAt })}</time>
              {isMine && !item.deletedAt && (
                <span className="topic-entry-inline-btns">
                  <button type="button" disabled={commentBusy} onClick={() => removeComment(c.id)}>删除</button>
                </span>
              )}
            </div>
            <p>{c.text}</p>
          </article>
        })}
    </div>
    {commentErr && <p className="form-error" role="alert">{commentErr}</p>}
    {!item.deletedAt && <form className="topic-comment-form" onSubmit={submitComment}>
      <textarea rows={2} value={commentText} maxLength={2000}
        placeholder="写下评论… 回车发送，Shift + 回车换行"
        onChange={e => setCommentText(e.target.value)}
        onKeyDown={e => { if (isPlainEnter(e)) { e.preventDefault(); void submitComment() } }}/>
      <Button size="sm" disabled={commentBusy || !commentText.trim()}><Send size={13}/>{commentBusy ? '发送中' : '发送'}</Button>
    </form>}
  </div>
}

export default function TopicLibrary({ onPanel, members = [], refreshAuth, project, projects = [], onProjectChange, onWorkspaceUpdated }) {
  const { user } = useAccount()
  const [nowTick, setNowTick] = useState(() => Date.now())
  const currentWeek = useMemo(() => topicWeekStart(new Date(nowTick)), [nowTick])
  const lastKnownWeekRef = useRef(currentWeek)

  const [library, setLibrary, refreshOnShow] = usePageState('topics', null)
  // D5：明确拆分「选题库（选题）」与「参考视频库（参考）」两个独立主分区；未手工点击前按库内已有内容自动落到有效主库，不再默认混成“全部”
  const [partitionPref, setPartitionPref] = usePageState('topics.partition', 'auto')
  const [selectedMember, setSelectedMember] = usePageState('topics.member', 'all')
  const [periodMode, setPeriodMode] = usePageState('topics.period', 'week')
  const [selectedWeek, setSelectedWeek] = usePageState('topics.week', currentWeek)
  const [selectedMonth, setSelectedMonth] = usePageState('topics.month', 'all')
  const [platformFilter, setPlatformFilter] = usePageState('topics.platform', '')
  const [sourceChannel, setSourceChannel] = usePageState('topics.sourceChannel', '')
  const [decisionFilter, setDecisionFilter] = usePageState('topics.decision', '')
  const [hideAutoSynced, setHideAutoSynced] = usePageState('topics.hideAuto', false)
  const [sortBy, setSortBy] = usePageState('topics.sort', 'recent')
  const [query, setQuery] = usePageState('topics.query', '')

  const [visibleLimit, setVisibleLimit] = useState(PAGE_BATCH_SIZE)
  const [selectedId, setSelectedId] = useState(null)
  const [playingId, setPlayingId] = useState(null)
  const mediaCache = useRef(new Map())
  const [enrichingId, setEnrichingId] = useState('')
  const pendingOwnWatchRef = useRef(new Set())

  const [collectOpen, setCollectOpen] = useState(false)
  const urlInput = useRef(null)
  const titleInput = useRef(null)
  const reasonInput = useRef(null)
  const descInput = useRef(null)
  const [url, setUrl] = useState('')
  const [title, setTitle] = useState('')
  const [tagsInput, setTagsInput] = useState('')
  const [angleInput, setAngleInput] = useState('')
  const [topicDesc, setTopicDesc] = useState('')
  const [reason, setReason] = useState('')
  const [draftCategory, setDraftCategory] = useState('参考')

  const [convertDraft, setConvertDraft] = useState(null)
  const [convertBusy, setConvertBusy] = useState(false)
  const [convertError, setConvertError] = useState('')

  const [promoteDraft, setPromoteDraft] = useState(null)
  const [promoteError, setPromoteError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loadProblem, setLoadProblem] = useState('')
  const [collectProblem, setCollectProblem] = useState('')
  const [notice, setNotice] = useState('')

  const [editItem, setEditItem] = useState(null)
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState('')

  const [mobilePeriodOpen, setMobilePeriodOpen] = useState(false)
  const [agentResult, setAgentResult] = useState(null)
  const resultHeader = useRef(null)

  // D2：工作台跨过周四零点时自动切入新的一周
  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 60000)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    const prevWeek = lastKnownWeekRef.current
    if (prevWeek !== currentWeek) {
      lastKnownWeekRef.current = currentWeek
      if (selectedWeek === prevWeek) setSelectedWeek(currentWeek)
    }
  }, [currentWeek, selectedWeek])

  // G3：检测 URL 中指向的关联项目是否已失效或被删除
  const routeProjectId = (() => {
    const raw = typeof window !== 'undefined' ? window.location.hash.slice(1) : ''
    const parts = raw.split('/')
    if (parts[0] === 'topics' && parts[1] && parts[1] !== 'sync') return parts[1]
    return ''
  })()
  const missingRouteProject = Boolean(routeProjectId && !project)

  async function refresh(signal) {
    try {
      const response = await fetch(endpoint, { signal })
      if (response.status === 401) { await refreshAuth(); return }
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || '暂时无法读取选题')
      // D1：短链异步解析后若发现是黄白本人作品被自动剔除，向用户发出明确友好提示
      if (pendingOwnWatchRef.current.size > 0 && Array.isArray(result.items)) {
        for (const watchedId of [...pendingOwnWatchRef.current]) {
          const found = result.items.find(i => i.id === watchedId)
          if (!found) {
            pendingOwnWatchRef.current.delete(watchedId)
            setNotice('检测到刚提交的链接是黄白本人发布的作品，已自动从选题库剔除')
          } else if (found.parseStatus !== 'parsing') {
            pendingOwnWatchRef.current.delete(watchedId)
          }
        }
      }
      setLibrary(current => {
        if (!current) return result
        if (current.revision < result.revision) return result
        if (result.weeklyHotConfig && result.weeklyHotConfig.revision !== current.weeklyHotConfig?.revision) {
          return { ...current, weeklyHotConfig: result.weeklyHotConfig }
        }
        return current
      })
      setLoadProblem('')
    } catch (error) {
      if (error.name !== 'AbortError') setLoadProblem(error.message)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    const update = () => refresh(controller.signal)
    refreshOnShow(update)
    const stop = watchRefresh(update, 12000)
    return () => {
      controller.abort()
      stop()
    }
  }, [])

  const hasParsing = Boolean(library?.items?.some(item => item.parseStatus === 'parsing'))
  useEffect(() => {
    if (!hasParsing) return
    const started = Date.now()
    const timer = setInterval(() => {
      if (Date.now() - started > 50000) { clearInterval(timer); return }
      if (!document.hidden) void refresh()
    }, 2500)
    return () => clearInterval(timer)
  }, [hasParsing])

  useLayoutEffect(() => () => setPlayingId(null), [])

  async function postAction(action, input) {
    const response = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, input }),
    })
    const result = await response.json()
    if (response.status === 401) await refreshAuth()
    if (!response.ok) throw Object.assign(new Error(result.error || '操作失败，请稍后重试'), { status: response.status })
    if (result.items && Number.isFinite(result.revision)) {
      setLibrary(current => current && current.revision > result.revision
        ? current
        : {
          revision: result.revision,
          items: result.items,
          weeklyHotConfig: result.weeklyHotConfig || current?.weeklyHotConfig,
        })
    }
    return result
  }

  async function enrichItem(item, { force = true, silent = false } = {}) {
    const { id } = item
    if (enrichingId === id) return null
    setEnrichingId(id)
    if (!silent) setLoadProblem('')
    try {
      const code = instagramCode(item.url)
      const reader = window.webkit?.messageHandlers?.instagramPost
      let res
      if (code && reader) {
        const instagram = await reader.postMessage(code)
        res = await postAction('topics.update', { id, instagram })
      } else {
        res = await postAction('topics.enrich', { id, force })
      }
      mediaCache.current.delete(id)
      if (res?.excludedOwn) {
        if (playingId === id) setPlayingId(null)
        if (selectedId === id) setSelectedId(null)
        setNotice('检测到是黄白本人发布的作品，已自动从选题库剔除')
        return null
      }
      if (res?.mergedIntoId) {
        setNotice('短链接解析后与库内已有同源视频自动合并')
        return res.items?.find(i => i.id === res.mergedIntoId) || null
      }
      return res?.items?.find(i => i.id === id) || null
    } catch (error) {
      if (!silent) setLoadProblem(error.message)
      throw error
    } finally {
      setEnrichingId('')
    }
  }

  const allItems = library?.items || []
  const activeItems = useMemo(() => allItems.filter(item => !item.deletedAt), [allItems])
  const deletedItems = useMemo(() => allItems.filter(item => Boolean(item.deletedAt)), [allItems])

  const totalTopicsCount = useMemo(() => activeItems.filter(i => i.category === '选题').length, [activeItems])
  const totalRefsCount = activeItems.length - totalTopicsCount
  const activePartition = partitionPref === 'auto'
    ? (totalTopicsCount > 0 || totalRefsCount === 0 ? '选题' : '参考')
    : partitionPref

  // 默认收集类型与当前所在的主库保持同步（未展开填写时自动跟随）
  useEffect(() => {
    if (!collectOpen && !url && !title && !topicDesc && !reason) {
      setDraftCategory(activePartition === '选题' ? '选题' : '参考')
    }
  }, [activePartition, collectOpen, url, title, topicDesc, reason])

  useEffect(() => {
    if (!library || !onPanel) return
    onPanel({ items: activeItems, show: setAgentResult })
    return () => onPanel(null)
  }, [activeItems, library, onPanel])

  useEffect(() => {
    if (!agentResult) return
    const header = resultHeader.current
    if (!header) return
    const { top, bottom } = header.getBoundingClientRect()
    if (top < 70 || bottom > window.innerHeight - 240) header.scrollIntoView({ block: 'start' })
  }, [agentResult])

  const memberNames = useMemo(() => orderedMemberNames(members, periodMode === 'deleted' ? allItems : activeItems), [members, activeItems, allItems, periodMode])

  const period = useMemo(() => ({
    mode: periodMode, week: selectedWeek, month: selectedMonth,
  }), [periodMode, selectedWeek, selectedMonth])

  const memberOptions = useMemo(() => {
    if (periodMode === 'favorites') {
      const myList = activeItems.filter(item => matchesTopicScope(item, period, 'all', user.name, user.id, members))
      const teamList = activeItems.filter(item => matchesTopicScope(item, period, 'team', user.name, user.id, members))
      const others = memberNames.filter(name => name !== user.name).map(name => {
        const list = activeItems.filter(item => matchesTopicScope(item, period, name, user.name, user.id, members))
        const topics = list.filter(i => i.category === '选题').length
        return { name, label: `${name} 的收藏`, topics, references: list.length - topics, total: list.length }
      })
      const myTopics = myList.filter(i => i.category === '选题').length
      const teamTopics = teamList.filter(i => i.category === '选题').length
      return [
        { name: 'all', label: '我的收藏', topics: myTopics, references: myList.length - myTopics, total: myList.length },
        { name: 'team', label: '全队标星收藏', topics: teamTopics, references: teamList.length - teamTopics, total: teamList.length },
        ...others,
      ]
    }
    return ['all', ...memberNames].map(name => {
      const list = allItems.filter(item => matchesTopicScope(item, period, name, user.name, user.id, members))
      const topics = list.filter(item => item.category === '选题').length
      const label = name === 'all' ? '全部成员' : name + (name === user.name ? '（我）' : '')
      return { name, label, topics, references: list.length - topics, total: list.length }
    })
  }, [allItems, activeItems, memberNames, period, periodMode, user.name, user.id, members])

  // 若旧成员已无有效记录，自动回退为 'all'，避免界面显示“全部成员”后台却仍在过滤旧名字
  useEffect(() => {
    if (selectedMember !== 'all' && !memberOptions.some(opt => opt.name === selectedMember)) {
      setSelectedMember('all')
    }
  }, [memberOptions, selectedMember])

  const currentMember = memberOptions.find(option => option.name === selectedMember) || memberOptions[0]

  const memberScoped = useMemo(() => allItems.filter(item =>
    matchesTopicScope(item, period, selectedMember, user.name, user.id, members)
  ), [allItems, period, selectedMember, user.name, user.id, members])

  const partitionScoped = useMemo(() => {
    if (!activePartition) return memberScoped
    return memberScoped.filter(item => item.category === activePartition)
  }, [memberScoped, activePartition])

  const autoSyncedInScopeCount = useMemo(() =>
    partitionScoped.filter(item => isAutoSyncedTopic(item)).length,
  [partitionScoped])

  const weeklyHotInScopeCount = useMemo(() =>
    partitionScoped.filter(item => isWeeklyHotTopic(item)).length,
  [partitionScoped])

  const activeSourceChannel = activePartition === '选题' ? '' : sourceChannel

  // 预聚合各周与各月条数，避免左侧栏每个周按钮重复遍历全库
  const { weeksList, weekCounts } = useMemo(() => {
    const counts = new Map([[currentWeek, 0]])
    const pool = activeItems.filter(item =>
      (!activePartition || item.category === activePartition) &&
      matchesTopicMember(item, selectedMember, members) &&
      matchesTopicSourceChannel(item, activeSourceChannel) &&
      (!hideAutoSynced || !isAutoSyncedTopic(item))
    )
    for (const item of pool) {
      for (const wk of itemActiveWeeks(item)) {
        counts.set(wk, (counts.get(wk) || 0) + 1)
      }
    }
    return {
      weeksList: [...counts.keys()].sort((a, b) => b.localeCompare(a)),
      weekCounts: counts,
    }
  }, [activeItems, activePartition, selectedMember, members, activeSourceChannel, hideAutoSynced, currentWeek])

  const { monthsList, monthCounts } = useMemo(() => {
    const counts = new Map()
    const pool = activeItems.filter(item =>
      (!activePartition || item.category === activePartition) &&
      matchesTopicMember(item, selectedMember, members) &&
      matchesTopicSourceChannel(item, activeSourceChannel) &&
      (!hideAutoSynced || !isAutoSyncedTopic(item))
    )
    for (const item of pool) {
      for (const m of itemActiveMonths(item)) {
        counts.set(m, (counts.get(m) || 0) + 1)
      }
    }
    return {
      monthsList: [...counts.keys()].sort((a, b) => b.localeCompare(a)),
      monthCounts: counts,
    }
  }, [activeItems, activePartition, selectedMember, members, activeSourceChannel, hideAutoSynced])

  const sidebarTotalActiveCount = useMemo(() =>
    activeItems.filter(item =>
      (!activePartition || item.category === activePartition) &&
      matchesTopicMember(item, selectedMember, members) &&
      matchesTopicSourceChannel(item, activeSourceChannel) &&
      (!hideAutoSynced || !isAutoSyncedTopic(item))
    ).length,
  [activeItems, activePartition, selectedMember, members, activeSourceChannel, hideAutoSynced])

  const platformsList = useMemo(() =>
    [...new Set(partitionScoped.map(item => sourceLabel(item.url, item)))],
  [partitionScoped])

  useEffect(() => {
    if (platformFilter && !platformsList.includes(platformFilter)) setPlatformFilter('')
  }, [platformsList, platformFilter])

  const shown = useMemo(() => {
    if (agentResult) {
      const byId = new Map(activeItems.map(item => [item.id, item]))
      return agentResult.ids.map(id => byId.get(id)).filter(Boolean)
    }
    const q = query.trim().toLowerCase()
    const filtered = partitionScoped.filter(item => {
      if (!matchesTopicSourceChannel(item, activeSourceChannel)) return false
      if (hideAutoSynced && isAutoSyncedTopic(item)) return false
      if (platformFilter && sourceLabel(item.url, item) !== platformFilter) return false
      if (decisionFilter && activePartition !== '参考') {
        if (decisionFilter === 'pending') {
          if (item.meetingDecision) return false
        } else if (item.meetingDecision !== decisionFilter) {
          return false
        }
      }
      if (!q) return true
      return [
        item.title || '',
        item.description || '',
        item.sourceAuthor || '',
        item.sourceDescription || '',
        item.url || '',
        item.angle || '',
        item.meetingDecision || '',
        item.meetingNote || '',
        item.publishedLabel || '',
        isWeeklyHotTopic(item) ? '每周高赞' : '',
        ...topicWeeklyKeywords(item),
        ...(item.tags || []),
        sourceLabel(item.url, item),
        primaryOwner(item),
        ...(item.recommendations || []).flatMap(entry => [entry.text, entry.author]),
        ...(item.comments || []).map(c => c.text),
      ].join(' ').toLowerCase().includes(q)
    })

    if (sortBy === 'likes') {
      return [...filtered].sort((a, b) => (Number(b.likes) || -1) - (Number(a.likes) || -1))
    }
    if (sortBy === 'published') {
      return [...filtered].sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''))
    }
    if (sortBy === 'recs') {
      return [...filtered].sort((a, b) => (b.recommendations?.length || 0) - (a.recommendations?.length || 0))
    }
    return filtered
  }, [agentResult, activeItems, partitionScoped, hideAutoSynced, platformFilter, decisionFilter, activePartition, query, sortBy])

  useEffect(() => {
    setVisibleLimit(PAGE_BATCH_SIZE)
  }, [activePartition, periodMode, selectedWeek, selectedMonth, selectedMember, platformFilter, activeSourceChannel, decisionFilter, hideAutoSynced, sortBy, query, agentResult])

  const visibleItems = shown.slice(0, visibleLimit)
  const playingItem = allItems.find(item => item.id === playingId) || null
  const selected = allItems.find(item => item.id === selectedId) || null

  // 收集表单校验
  const extractedUrlInfo = useMemo(() => extractVideoShare(url), [url])
  const hasTypedUnrecognizedLink = Boolean(url.trim() && !extractedUrlInfo.url)
  const descIssue = draftCategory === '选题' ? topicDescriptionIssue(topicDesc, url, title) : ''
  const reasonIssue = draftCategory === '参考'
    ? topicReasonIssue(reason, url, title)
    : (reason.trim() ? topicReasonIssue(reason, url, title) : '')
  const canSubmitCollect = draftCategory === '选题'
    ? Boolean((extractedUrlInfo.url || (!url.trim() && title.trim())) && !descIssue && !reasonIssue)
    : Boolean(extractedUrlInfo.url && !reasonIssue)

  function focusNextField(event) {
    if (!isPlainEnter(event)) return
    event.preventDefault()
    if (draftCategory === '选题') descInput.current?.focus()
    else reasonInput.current?.focus()
  }

  function startNewTopicForm() {
    setDraftCategory('选题')
    setCollectOpen(true)
    setCollectProblem('')
    requestAnimationFrame(() => (url.trim() ? descInput.current : titleInput.current)?.focus())
  }

  function startNewReferenceForm() {
    setDraftCategory('参考')
    setCollectOpen(true)
    setCollectProblem('')
    requestAnimationFrame(() => urlInput.current?.focus())
  }

  async function collect(event) {
    event.preventDefault()
    if (busy || !collectOpen || !canSubmitCollect || hasTypedUnrecognizedLink) return
    setBusy(true)
    setCollectProblem('')
    setNotice('')
    try {
      const payload = {
        url: extractedUrlInfo.url ? url : '',
        title,
        tags: normalizeTopicTags(tagsInput),
        ...(draftCategory === '选题' ? {
          description: topicDesc.trim(),
          angle: angleInput,
          ...(reason.trim() ? { recommendation: reason.trim() } : {}),
        } : {
          recommendation: reason.trim(),
        }),
        category: draftCategory,
        projectId: project?.id,
        upsertOwnRecommendation: true,
      }
      const result = await postAction('topics.add', payload)
      setCollectOpen(false)
      setUrl('')
      setTitle('')
      setTagsInput('')
      setAngleInput('')
      setTopicDesc('')
      setReason('')
      setAgentResult(null)

      const collected = result.items.find(item => item.id === result.collectedId)
      if (collected?.parseStatus === 'parsing') {
        pendingOwnWatchRef.current.add(collected.id)
      }
      if (collected && instagramCode(collected.url) && window.webkit?.messageHandlers?.instagramPost &&
          (!collected.publishedAt || !collected.hasThumb)) {
        void enrichItem(collected, { silent: true }).catch(() => {})
      }

      if (result.keptReferenceCategory) {
        setPartitionPref('参考')
        setNotice('该链接已在「参考视频库」中，已更新你的推荐理由；如需立为正式选题，请点击卡片上的「转为选题」并填写选题描述')
      } else {
        if (collected) setPartitionPref(collected.category)
        if (periodMode === 'deleted') setPeriodMode('week')
        setNotice(
          result.restored
            ? '已从回收站恢复该记录并更新理由'
            : result.duplicate
              ? `已更新推荐理由，本周周表（${topicWeekLabel(currentWeek)}）可直接查看`
              : `已加入${draftCategory === '选题' ? '选题库' : '参考视频库'} · 本周（${topicWeekLabel(currentWeek)}）`
        )
      }
    } catch (error) {
      setCollectProblem(error.message)
    } finally {
      setBusy(false)
    }
  }

  async function toggleFavorite(item, event) {
    event?.stopPropagation()
    try {
      await postAction('topics.favorite', { id: item.id })
    } catch (error) {
      setLoadProblem(error.message)
    }
  }

  async function toggleDelete(item, restore = false, event) {
    event?.stopPropagation()
    if (!restore && !confirm('确定将这条记录移入「已删除」回收站？团队成员随时可在左侧恢复。')) return
    try {
      await postAction('topics.delete', { id: item.id, restore })
      if (!restore) {
        if (selectedId === item.id) setSelectedId(null)
        if (playingId === item.id) setPlayingId(null)
      }
    } catch (error) {
      setLoadProblem(error.message)
    }
  }

  // 打开「从参考视频转为正式选题」弹窗（D5 必填选题描述）
  function openConvertModal(item, event) {
    event?.stopPropagation()
    const manualRec = (item.recommendations || []).find(r => !isSystemTopicSourceType(r.sourceType))?.text || ''
    setConvertError('')
    setConvertDraft({
      id: item.id,
      url: item.url || '',
      itemRevision: item.itemRevision || 1,
      title: item.title || '',
      description: item.description || '',
      angle: item.angle || '',
      tagsText: (item.tags || []).join('、'),
      hintReason: manualRec,
    })
  }

  const convertDescIssue = convertDraft
    ? topicDescriptionIssue(convertDraft.description, convertDraft.url, convertDraft.title)
    : ''

  async function submitConvert(event) {
    event.preventDefault()
    if (!convertDraft || convertBusy || convertDescIssue) return
    setConvertBusy(true)
    setConvertError('')
    try {
      await postAction('topics.update', {
        id: convertDraft.id,
        expectedItemRevision: convertDraft.itemRevision,
        category: '选题',
        title: convertDraft.title,
        description: convertDraft.description.trim(),
        angle: convertDraft.angle,
        tags: normalizeTopicTags(convertDraft.tagsText),
      })
      setConvertDraft(null)
      setPartitionPref('选题')
      setNotice(`已转为正式选题「${convertDraft.title || '新选题'}」，可在「选题库」推进上会与立项`)
    } catch (error) {
      if (error.status === 409) void refresh()
      setConvertError(error.message)
    } finally {
      setConvertBusy(false)
    }
  }

  // 编辑弹窗校验与保存
  const editReasonIssue = editItem && editItem.recommendation !== undefined && editItem.recommendation !== editItem.original.recommendation
    ? topicReasonIssue(editItem.recommendation, editItem.url || '', editItem.title)
    : ''
  const editDescIssue = editItem && editItem.category === '选题'
    ? topicDescriptionIssue(editItem.description, editItem.url || '', editItem.title)
    : ''
  const editTitleIssue = editItem && !editItem.url && !editItem.title.trim()
    ? '无外链的原创选题必须填写标题'
    : ''

  async function submitEdit(event) {
    event.preventDefault()
    if (!editItem || editBusy || editReasonIssue || editDescIssue || editTitleIssue) return
    setEditBusy(true)
    setEditError('')
    try {
      const input = topicEditChanges(editItem)
      if (editItem.category === '选题' && input.category === '选题' && input.description === undefined) {
        input.description = editItem.description.trim()
      }
      if (Object.keys(input).length > 1) {
        await postAction('topics.update', { ...input, expectedItemRevision: editItem.itemRevision })
      }
      setEditItem(null)
    } catch (error) {
      if (error.status === 409) {
        await refresh()
      }
      setEditError(error.message)
    } finally {
      setEditBusy(false)
    }
  }

  // 打开「定题立项」弹窗（D6 支持关联多个项目）
  function openPromoteModal(item, event) {
    event?.stopPropagation()
    const alreadyPromoted = linkedPromotedProjects(item, projects)
    const suffix = alreadyPromoted.length > 0 ? `（第 ${alreadyPromoted.length + 1} 期）` : ''
    const baseName = (item.title || item.description?.slice(0, 28) || item.recommendations?.[0]?.text?.slice(0, 28) || '新定题项目') + suffix
    setPromoteError('')
    setPromoteDraft({
      topicId: item.id,
      topicTitle: item.title || '当前选题',
      allowMultiple: alreadyPromoted.length > 0,
      promoteKey: typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `pk-${Date.now()}-${Math.random()}`,
      existingProjectId: '',
      name: baseName,
      month: todayDate().slice(0, 7),
      category: categories[0],
      categories: [categories[0]],
      platforms: ['全平台'],
      ownerId: user?.id || '',
      ownerIds: user?.id ? [user.id] : [],
      reviewerId: '',
      end: '',
      endPeriod: 'pm',
      meetingNote: item.meetingNote || '',
    })
  }

  async function submitPromote(event) {
    event.preventDefault()
    if (!promoteDraft || busy) return
    if (!promoteDraft.existingProjectId && (!promoteDraft.categories || !promoteDraft.categories.length)) {
      setPromoteError('请至少选择一个项目类型')
      return
    }
    setBusy(true)
    setPromoteError('')
    try {
      const response = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'topic.promote',
          input: { ...promoteDraft, requireCategories: !promoteDraft.existingProjectId },
        }),
      })
      const res = await response.json()
      if (response.status === 401) {
        await refreshAuth()
        throw new Error('登录状态已过期，请重新登录后再试')
      }
      if (!response.ok) throw new Error(res.error || '定题立项失败')
      if (res.topics) {
        setLibrary(cur => cur && cur.revision > res.topics.revision
          ? cur
          : {
            revision: res.topics.revision,
            items: res.topics.items,
            weeklyHotConfig: res.topics.weeklyHotConfig || cur?.weeklyHotConfig,
          })
      }
      if (res.workspace) onWorkspaceUpdated?.(res.workspace)
      setPromoteDraft(null)
      setPartitionPref('选题')
      setNotice(
        res.created
          ? (res.project.end ? `已定题立项「${res.project.name}」并同步排期` : `已定题立项「${res.project.name}」（待定具体发布日）`)
          : `已关联项目「${res.project.name}」并同步选题资料`
      )
    } catch (err) {
      setPromoteError(err.message)
    } finally {
      setBusy(false)
    }
  }

  const [linkError, setLinkError] = useState('')
  async function toggleProjectReference(targetItem) {
    if (!project || !targetItem) return
    const isLinked = targetItem.projectIds?.includes(project.id)
    setBusy(true)
    setLinkError('')
    try {
      await postAction('topics.update', { id: targetItem.id, projectId: project.id, detach: isLinked })
    } catch (error) {
      setLinkError(error.message)
    } finally {
      setBusy(false)
    }
  }

  const favTargetLabel = selectedMember === 'team' ? '全队标星收藏' : selectedMember === 'all' ? '我的收藏' : `${selectedMember} 的收藏`
  const currentPeriodSummary = periodMode === 'favorites'
    ? favTargetLabel
    : periodMode === 'deleted'
      ? '已删除回收站'
      : periodMode === 'month'
        ? (selectedMonth === 'all' ? '全部月份' : selectedMonth)
        : (selectedWeek === 'all' ? '全部周表' : topicWeekLabel(selectedWeek))

  function handleTagClick(tag) {
    if (agentResult) setAgentResult(null)
    setQuery(tag)
  }

  function renderPromotedProjectsBox(targetItem, dark = false) {
    if (targetItem.deletedAt) return null
    const promotedList = linkedPromotedProjects(targetItem, projects)
    const isRefLinked = project && targetItem.projectIds?.includes(project.id)
    return <div className={'topic-promoted-box' + (dark ? ' is-dark' : '')}>
      <div className="topic-promoted-head">
        <strong>{promotedList.length > 0 ? `已关联立项项目（${promotedList.length}）` : '尚未立项'}</strong>
        <div className="topic-promoted-btns">
          {targetItem.category === '参考' ? (
            <Button type="button" size="xs" variant="outline" onClick={e => openConvertModal(targetItem, e)}>
              <Lightbulb size={12}/>先转为正式选题
            </Button>
          ) : (
            <Button type="button" size="xs" disabled={busy} onClick={e => openPromoteModal(targetItem, e)}>
              <FolderPlus size={12}/>{promotedList.length > 0 ? '＋再立项一期 / 关联项目' : '定题立项进入排期'}
            </Button>
          )}
          {project && !promotedList.some(p => p.id === project.id) && (
            topicReferenced(topicReferences(project), targetItem)
              ? <span className="topic-ref-hint">当前项目已引用链接</span>
              : <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => toggleProjectReference(targetItem)}>
                {isRefLinked ? '移出当前项目参考' : `加入「${project.name}」参考`}
              </Button>
          )}
        </div>
      </div>
      {promotedList.length > 0 && (
        <div className="topic-promoted-links">
          {promotedList.map(proj => (
            <a key={proj.id} href={'#studio/' + proj.id} className="topic-promoted-pill"
              onClick={() => { setSelectedId(null); setPlayingId(null) }}>
              <span>{proj.name}</span>
              <small>{proj.month} · {proj.status}</small>
              <ArrowUpRight size={12}/>
            </a>
          ))}
        </div>
      )}
      {linkError && <p role="alert" className="form-error">{linkError}</p>}
    </div>
  }

  return <section className="topic-workspace">
    {missingRouteProject && (
      <div className="topic-error" role="alert">
        <span>找不到链接指定的项目（可能已被删除），当前操作仅保存在选题中台。</span>
        <Button size="sm" variant="outline" onClick={() => onProjectChange?.('')}>清除失效项目参数</Button>
      </div>
    )}

    {projects.length > 0 && <div className="studio-association">
      <label htmlFor="topic-project">关联项目</label>
      <select id="topic-project" value={project?.id || ''} disabled={busy} onChange={e => onProjectChange(e.target.value)}>
        <option value="">仅收录到选题中台</option>
        {projects.map(item => <option key={item.id} value={item.id}>{item.name} · {item.month}</option>)}
      </select>
      {project && <><span>新收录的内容将自动关联到该项目参考</span><a href={'#studio/' + project.id + '/topic'}>查看项目 ↗</a></>}
    </div>}

    {project && <TopicPlan project={project} items={allItems} open={setSelectedId}/>}

    {/* D5：清晰拆分的「选题库」与「参考视频库」一级主分区 */}
    <div className="topic-library-tabs" role="tablist" aria-label="选题中台分区">
      <button type="button" role="tab" className="topic-library-tab"
        aria-selected={activePartition === '选题'}
        onClick={() => { setAgentResult(null); setPartitionPref('选题'); if (!url && !title) setDraftCategory('选题') }}>
        <span className="topic-library-tab-icon is-topic"><Lightbulb size={17}/></span>
        <span className="topic-library-tab-body">
          <strong>选题库 <em>{totalTopicsCount}</em></strong>
          <small>手动提交 · 必填选题描述 · 选题会与多项目立项</small>
        </span>
      </button>
      <button type="button" role="tab" className="topic-library-tab"
        aria-selected={activePartition === '参考'}
        onClick={() => { setAgentResult(null); setPartitionPref('参考'); if (!url && !title) setDraftCategory('参考') }}>
        <span className="topic-library-tab-icon is-ref"><Film size={17}/></span>
        <span className="topic-library-tab-body">
          <strong>参考视频库 <em>{totalRefsCount}</em></strong>
          <small>日常视频与图文灵感 · 每周高赞与收藏夹默认归入</small>
        </span>
      </button>
      <button type="button" role="tab" className="topic-library-tab is-global"
        aria-selected={activePartition === ''}
        onClick={() => { setAgentResult(null); setPartitionPref('') }}>
        <Layers size={15}/>
        <span>跨库全部 <em>{activeItems.length}</em></span>
      </button>
    </div>

    <Card className="topic-collector panel">
      <form onSubmit={collect} className="topic-collect-form" aria-label="收集灵感或提交选题">
        <div className="topic-quick-add">
          <label className="topic-url-field">
            <Link2 size={16}/>
            <input ref={urlInput} type="text" aria-label="视频链接或分享口令"
              placeholder={draftCategory === '选题' ? '粘贴参考链接（可选），或留空直接新建原创选题' : '粘贴视频 / 图文链接或带网址的分享文案'}
              maxLength={4000} disabled={busy} value={url}
              onFocus={() => setCollectOpen(true)} onKeyDown={focusNextField}
              onChange={event => {
                const val = event.target.value
                const prevExtracted = extractVideoShare(url).title
                const nextExtracted = extractVideoShare(val)
                if (!title || title === prevExtracted) setTitle(nextExtracted.title || '')
                setNotice('')
                setCollectProblem('')
                setUrl(val)
                setCollectOpen(true)
                if (event.nativeEvent?.inputType === 'insertFromPaste' && nextExtracted.url) {
                  requestAnimationFrame(() => (draftCategory === '选题' ? descInput.current : reasonInput.current)?.focus())
                }
              }}/>
          </label>
          <Button type="button" variant={collectOpen ? 'ghost' : 'default'} disabled={busy}
            aria-expanded={collectOpen} aria-controls="topic-entry"
            onClick={() => {
              const nextOpen = !collectOpen
              setCollectOpen(nextOpen)
              if (nextOpen) requestAnimationFrame(() => (draftCategory === '选题' && !url ? titleInput.current : urlInput.current)?.focus())
            }}>
            {collectOpen ? '收起' : <><Pencil size={15}/>{url || title || topicDesc || reason ? '继续填写' : (draftCategory === '选题' ? '填写选题描述' : '写推荐理由')}</>}
          </Button>
          {draftCategory === '选题'
            ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={startNewReferenceForm}><Film size={14}/>收参考视频</Button>
            : <Button type="button" size="sm" variant="outline" disabled={busy} onClick={startNewTopicForm}><Lightbulb size={14}/>＋提交选题</Button>}
          <FavoriteSync user={user} library={library} refresh={refresh} showWeek={() => {
            setAgentResult(null)
            setPartitionPref('参考')
            setSourceChannel('')
            setHideAutoSynced(false)
            setPeriodMode('week')
            setSelectedWeek(currentWeek)
            setSelectedMember('all')
            setQuery('')
            setPlatformFilter('')
          }}/>
        </div>

        {hasTypedUnrecognizedLink && (
          <p className="topic-inline-warn" role="status">
            未识别到 http/https 网址：不含链接的纯口令无法解析，请粘贴带网址的分享文案（若为无外链原创选题，请清空链接框并点「＋提交选题」）。
          </p>
        )}

        <fieldset id="topic-entry" className="topic-entry" hidden={!collectOpen} disabled={!collectOpen || busy}>
          <div className="topic-input-top">
            <input ref={titleInput} className="topic-title-input" aria-label="标题"
              placeholder={draftCategory === '选题' && !url.trim() ? '原创选题标题（必填）' : '标题（可选，留空自动抓取原帖标题）'}
              required={draftCategory === '选题' && !url.trim()} maxLength={300}
              value={title} onKeyDown={focusNextField} onChange={event => setTitle(event.target.value)}/>
            <input className="topic-title-input" aria-label="标签（可选）"
              placeholder="标签（用顿号或逗号分隔，如：实测、对比）" maxLength={200}
              value={tagsInput} onChange={event => setTagsInput(event.target.value)}/>
            <label className="topic-category-select">
              <select aria-label="入库目标" value={draftCategory} onChange={event => setDraftCategory(event.target.value)}>
                <option value="参考">存入：参考视频库</option>
                <option value="选题">存入：选题库（需填描述）</option>
              </select>
              <ChevronDown size={14}/>
            </label>
          </div>

          {draftCategory === '选题' ? <>
            <div className="topic-angle-row">
              <input className="topic-title-input" aria-label="切入角度（可选）"
                placeholder="切入角度（可选，例如：直接拿真实工作流对比踩坑）" maxLength={300}
                value={angleInput} onChange={event => setAngleInput(event.target.value)}/>
            </div>
            <div className="topic-reason-row">
              <label className="topic-reason-field">
                <span>选题描述<small>必填 · 说明这期准备拍什么、核心看点与切入方向</small></span>
                <textarea ref={descInput} aria-label="选题描述" rows={3} maxLength={3000} required
                  aria-describedby={topicDesc && descIssue ? 'topic-desc-issue' : undefined}
                  placeholder="必填：这期视频准备讲什么？开头怎么抓人、核心实测或演示哪些内容？"
                  value={topicDesc} onChange={event => setTopicDesc(event.target.value)}/>
                {topicDesc && descIssue && <small id="topic-desc-issue" className="is-issue" role="status">{descIssue}</small>}
              </label>
              <Button type="submit" disabled={busy || !canSubmitCollect || hasTypedUnrecognizedLink}>
                <Plus size={16}/>{busy ? '正在提交…' : '提交到选题库'}
              </Button>
            </div>
            {extractedUrlInfo.url && (
              <label className="topic-reason-field">
                <span>参考视频借鉴点<small>可选 · 单独记录这条参考链接哪点值得借鉴</small></span>
                <textarea aria-label="参考借鉴点" rows={2} maxLength={2000}
                  placeholder="可选：原视频的节奏、视觉或案例有什么可借鉴之处？（不填则默认同步选题描述）"
                  value={reason} onChange={event => setReason(event.target.value)}/>
                {reason && reasonIssue && <small className="is-issue" role="status">{reasonIssue}</small>}
              </label>
            )}
          </> : (
            <div className="topic-reason-row">
              <label className="topic-reason-field">
                <span>推荐理由<small>必填</small></span>
                <textarea ref={reasonInput} aria-label="推荐理由" rows={2} maxLength={2000} required
                  aria-describedby={reason && reasonIssue ? 'topic-reason-issue' : undefined}
                  placeholder="这条视频或图文哪一点值得借鉴？怎么用到我们的内容里？"
                  value={reason} onChange={event => setReason(event.target.value)}/>
                {reason && reasonIssue && <small id="topic-reason-issue" className="is-issue" role="status">{reasonIssue}</small>}
              </label>
              <Button type="submit" disabled={busy || !canSubmitCollect || hasTypedUnrecognizedLink}>
                <Plus size={16}/>{busy ? '正在收集…' : '添加到参考视频库'}
              </Button>
            </div>
          )}
          {collectProblem && <p className="form-error" role="alert">{collectProblem}</p>}
        </fieldset>

        {(notice || externalLibrary?.startsWith('https://')) && <div className="topic-collect-foot">
          {notice && <span className="topic-notice-inline" role="status"><Check size={14}/>{notice}</span>}
          {externalLibrary?.startsWith('https://') && <a href={externalLibrary} target="_blank" rel="noopener noreferrer">原团队选题库<ArrowUpRight size={14}/></a>}
        </div>}
      </form>
    </Card>

    <WeeklyHotConfigPanel
      config={library?.weeklyHotConfig}
      refreshAuth={refreshAuth}
      onSaved={nextConfig => {
        setLibrary(cur => cur ? { ...cur, weeklyHotConfig: nextConfig } : { revision: 0, items: [], weeklyHotConfig: nextConfig })
      }}
    />

    {loadProblem && <div className="topic-error" role="alert">{loadProblem}<Button size="sm" variant="outline" onClick={() => void refresh()}>重新读取</Button></div>}

    <div className={agentResult ? 'topic-agent-board' : 'topic-board-layout'}>
      {!agentResult && <Card className={'topic-period-nav panel' + (mobilePeriodOpen ? ' is-mobile-open' : '')}>
        <button type="button" className="topic-period-mobile-toggle" aria-expanded={mobilePeriodOpen} onClick={() => setMobilePeriodOpen(v => !v)}>
          <span><CalendarDays size={14}/>时间与收藏筛选：<strong>{currentPeriodSummary}</strong></span>
          <ChevronDown size={15}/>
        </button>
        <div className="topic-period-body">
          <div className="topic-period-modes" role="tablist" aria-label="时间归档方式">
            <button type="button" role="tab" aria-selected={periodMode === 'week'} onClick={() => setPeriodMode('week')}>按周表</button>
            <button type="button" role="tab" aria-selected={periodMode === 'month'} onClick={() => setPeriodMode('month')}>按月份</button>
          </div>

          {periodMode === 'week' ? <div className="topic-period-list">
            <button type="button" className="topic-period-item" aria-pressed={selectedWeek === 'all'} onClick={() => setSelectedWeek('all')}>
              <span>全部周表</span><small>{sidebarTotalActiveCount}</small>
            </button>
            {weeksList.map(week => <button key={week} type="button" className="topic-period-item" aria-pressed={selectedWeek === week} onClick={() => setSelectedWeek(week)}>
              <span><CalendarDays size={13}/>{topicWeekLabel(week)}{week === currentWeek && <em>本周</em>}</span>
              <small>{weekCounts.get(week) || 0}</small>
            </button>)}
          </div> : periodMode === 'month' ? <div className="topic-period-list">
            <button type="button" className="topic-period-item" aria-pressed={selectedMonth === 'all'} onClick={() => setSelectedMonth('all')}>
              <span>全部月份</span><small>{sidebarTotalActiveCount}</small>
            </button>
            {monthsList.map(m => <button key={m} type="button" className="topic-period-item" aria-pressed={selectedMonth === m} onClick={() => setSelectedMonth(m)}>
              <span>{m}</span><small>{monthCounts.get(m) || 0}</small>
            </button>)}
          </div> : null}

          <div className="topic-period-extra">
            <button type="button" className="topic-period-item" aria-pressed={periodMode === 'favorites'} onClick={() => setPeriodMode('favorites')}>
              <span><Star size={13}/>{periodMode === 'favorites' ? favTargetLabel : '我的收藏库'}</span>
              <small>{activeItems.filter(i => (!activePartition || i.category === activePartition) && isTopicFavorited(i, user)).length}</small>
            </button>
            <button type="button" className="topic-period-item" aria-pressed={periodMode === 'deleted'} onClick={() => setPeriodMode('deleted')}>
              <span><Trash2 size={13}/>已删除</span>
              <small>{deletedItems.filter(i => (!activePartition || i.category === activePartition) && matchesTopicMember(i, selectedMember, members)).length}</small>
            </button>
          </div>
        </div>
      </Card>}

      <div className="topic-board-main">
        {agentResult ? <div className="topic-agent-results" ref={resultHeader}>
          <div role="status">
            <strong><Search size={14}/> {agentResult.related ? '相关选题与参考' : 'Agent 搜索结果'} · {shown.length} 条</strong>
            <span title={agentResult.prompt}>{agentResult.prompt}</span>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => setAgentResult(null)}><RotateCcw size={13}/>恢复原筛选</Button>
        </div> : <div className="topic-toolbar">
          <div className="topic-filter-pills">
            <label className="topic-member-select">
              <Users size={14}/><span>{currentMember.label} · {activePartition === '选题' ? currentMember.topics : activePartition === '参考' ? currentMember.references : currentMember.total}</span><ChevronDown size={13}/>
              <select value={selectedMember} onChange={event => setSelectedMember(event.target.value)} aria-label="按成员筛选">
                {memberOptions.map(option => <option key={option.name} value={option.name}>
                  {option.label} · 选题 {option.topics} · 参考 {option.references}
                </option>)}
              </select>
            </label>

            {activePartition !== '参考' && (
              <select aria-label="选题会结论筛选" className="topic-platform-select" value={decisionFilter} onChange={e => setDecisionFilter(e.target.value)}>
                <option value="">全部会议结论</option>
                <option value="pending">待上会</option>
                {topicDecisions.map(d => <option key={d} value={d}>会议：{d}</option>)}
              </select>
            )}

            {platformsList.length > 0 && (
              <select aria-label="平台筛选" className="topic-platform-select" value={platformFilter} onChange={event => setPlatformFilter(event.target.value)}>
                <option value="">全部平台</option>
                {platformsList.map(p => <option key={p} value={p}>{p}</option>)}
              </select>
            )}

            {activePartition !== '选题' && (
              <select aria-label="入库来源筛选" className="topic-platform-select" value={sourceChannel} onChange={event => setSourceChannel(event.target.value)}>
                <option value="">全部来源</option>
                <option value="weekly_hot">每周高赞{weeklyHotInScopeCount > 0 ? `（${weeklyHotInScopeCount}）` : ''}</option>
                <option value="favorite_sync">收藏夹同步</option>
                <option value="manual">人工收录</option>
              </select>
            )}

            {activePartition !== '选题' && (
              <button type="button" className="topic-weekly-filter-btn" aria-pressed={sourceChannel === 'weekly_hot'}
                title="只查看外部定时任务抓取的每周高赞参考视频，与收藏夹同步筛选互不干扰"
                onClick={() => setSourceChannel(sourceChannel === 'weekly_hot' ? '' : 'weekly_hot')}>
                <Flame size={13}/>
                每周高赞{weeklyHotInScopeCount > 0 ? `（${weeklyHotInScopeCount}）` : ''}
              </button>
            )}

            {activePartition !== '选题' && (autoSyncedInScopeCount > 0 || hideAutoSynced) && (
              <button type="button" className="topic-sync-filter-btn" aria-pressed={hideAutoSynced}
                title="一键隐藏收藏夹自动同步进来的历史收藏，聚焦人工挑选与每周高赞参考"
                onClick={() => setHideAutoSynced(!hideAutoSynced)}>
                <EyeOff size={13}/>
                {hideAutoSynced ? `已隐藏同步收藏（${autoSyncedInScopeCount}）` : `隐藏收藏夹同步（${autoSyncedInScopeCount}）`}
              </button>
            )}

            <select aria-label="排序方式" className="topic-platform-select" value={sortBy} onChange={e => setSortBy(e.target.value)}>
              <option value="recent">按最新活跃</option>
              <option value="published">按原帖发布日</option>
              <option value="likes">按点赞从高到低</option>
              <option value="recs">按推荐人数</option>
            </select>
          </div>
          <label className="search topic-search">
            <Search size={15}/>
            <input aria-label="搜索灵感" placeholder={activePartition === '选题' ? '搜选题标题、选题描述、角度或成员…' : '搜标题、推荐理由、标签、作者或链接…'}
              value={query} onChange={event => setQuery(event.target.value)}/>
          </label>
        </div>}

        <div className="topic-feed">
          {visibleItems.map(item => {
            const isTopic = item.category === '选题'
            const isImageNote = item.mediaType === 'image'
            const isWeeklyHot = isWeeklyHotTopic(item)
            const weeklyKeywords = topicWeeklyKeywords(item)
            const canPlay = isPlayableTopicMedia(item)
            const isFav = isTopicFavorited(item, user)
            const owner = primaryOwner(item)
            const manualRecEntry = (selectedMember !== 'all' && selectedMember !== 'team' && item.recommendations?.find(entry => !isSystemTopicSourceType(entry.sourceType) && entry.author === selectedMember))
              || item.recommendations?.find(entry => !isSystemTopicSourceType(entry.sourceType))
            const matchedRec = manualRecEntry || item.recommendations?.[0]
            const likesText = item.likesLabel || formatLikes(item.likes)
            const publishedText = item.publishedAt || item.publishedLabel || ''
            const manualRecCount = (item.recommendations || []).filter(r => !isSystemTopicSourceType(r.sourceType)).length
            const hasPreview = Boolean(item.hasThumb || item.thumbnail)
            const durationText = item.duration ? `${Math.floor(item.duration / 60)}:${String(item.duration % 60).padStart(2, '0')}` : ''
            const promotedList = linkedPromotedProjects(item, projects)

            return <Card key={item.id} id={'topic-' + item.id} className="topic-row panel"
              onClick={() => {
                if (hasActiveTextSelection()) return
                setSelectedId(item.id)
              }}>
              <button type="button" className="topic-row-thumb"
                aria-label={canPlay ? `播放「${item.title || sourceLabel(item.url, item)}」` : `查看「${item.title || sourceLabel(item.url, item)}」详情`}
                title={canPlay ? '点击播放视频（同屏查看理由与评论）' : '点击查看选题详情'}
                onClick={event => {
                  event.stopPropagation()
                  if (canPlay) setPlayingId(item.id)
                  else setSelectedId(item.id)
                }}>
                {hasPreview
                  ? <TopicThumbImage item={item}/>
                  : <span className="topic-thumb-placeholder">
                    {item.parseStatus === 'parsing' ? <RefreshCw size={18} className="spin"/>
                      : isImageNote ? <ImageIcon size={22}/>
                      : isTopic && !item.url ? <Lightbulb size={22}/>
                      : <Film size={22}/>}
                  </span>}
                {canPlay && <span className="topic-thumb-play"><Play size={14} fill="currentColor"/></span>}
                {isImageNote && <span className="topic-thumb-kind">图文</span>}
                {durationText && !isImageNote && <span className="topic-thumb-duration">{durationText}</span>}
              </button>

              <div className="topic-row-main">
                <div className="topic-row-meta">
                  {isWeeklyHot
                    ? <span className="topic-weekly-hot-chip"><Flame size={11}/>每周高赞</span>
                    : <span className="topic-owner-chip" title={owner}><span className="topic-avatar">{owner.slice(-2)}</span>{owner.length > 2 && owner}</span>}
                  <span className="topic-platform-chip">{sourceLabel(item.url, item)}</span>
                  {weeklyKeywords.map(kw => <span key={kw} className="topic-keyword-chip">关键词：{kw}</span>)}
                  {item.favoriteTheme && <span className="topic-sync-chip">收藏同步 · {item.favoriteTheme}</span>}
                  {item.meetingDecision && <span className={'topic-decision-chip' + (item.meetingDecision === '已定题' ? ' is-approved' : '')}>会议：{item.meetingDecision}</span>}
                  {item.sourceAuthor && <span className="topic-author-chip">@{item.sourceAuthor}</span>}
                  {likesText && <span className={'topic-stat-chip' + (isWeeklyHot ? ' is-hot-likes' : '')}><Heart size={12}/>{likesText}</span>}
                  {publishedText && <span className="topic-stat-chip">发布 {publishedText}</span>}
                  {item.parseStatus === 'parsing' || enrichingId === item.id
                    ? <span className="topic-parsing-chip"><RefreshCw size={11} className="spin"/>读取原帖中…</span>
                    : instagramCode(item.url) && !item.publishedAt && !item.sourceAuthor && <span className="topic-stat-chip">
                      {window.webkit?.messageHandlers?.instagramPost ? '未读到原帖，请检查 ego lite 登录后点刷新' : '可在 Mac 工作台读取 IG 原帖'}
                    </span>}
                  {manualRecCount > 1 && <span className="topic-multi-chip">{manualRecCount} 人推荐</span>}
                </div>

                {item.title && <h3 className="topic-row-title">{item.title}</h3>}

                {isTopic && item.description && (
                  <p className="topic-row-description"><strong>选题描述：</strong>{item.description}</p>
                )}
                {item.angle && <p className="topic-row-angle">切入角度：{item.angle}</p>}
                {isWeeklyHot
                  ? (manualRecEntry?.text && (!isTopic || manualRecEntry.text !== item.description) && <p className="topic-row-reason">{manualRecEntry.text}</p>)
                  : ((!isTopic || (matchedRec?.text && !isSystemTopicSourceType(matchedRec.sourceType) && matchedRec.text !== item.description)) && (
                    <p className="topic-row-reason">{matchedRec?.text || (isTopic ? '' : '暂无推荐理由')}</p>
                  ))}

                {promotedList.length > 0 && (
                  <div className="topic-card-projects" onClick={e => e.stopPropagation()}>
                    <span>已立项：</span>
                    {promotedList.map(proj => (
                      <a key={proj.id} href={'#studio/' + proj.id} className="topic-card-project-link">
                        {proj.name}<ArrowUpRight size={11}/>
                      </a>
                    ))}
                  </div>
                )}

                {(item.tags?.length > 0) && <div className="topic-tags-row" onClick={e => e.stopPropagation()}>
                  {item.tags.map(tag => (
                    <button key={tag} type="button" className="topic-tag-btn" onClick={() => handleTagClick(tag)}>#{tag}</button>
                  ))}
                </div>}

                <div className="topic-row-foot">
                  <OriginalTopicLink className="topic-row-link" item={item}>
                    <Link2 size={13}/><span>{(item.url || '').split('?xsec_token=')[0]}</span><ArrowUpRight size={13}/>
                  </OriginalTopicLink>
                  <div className="topic-row-actions" onClick={e => e.stopPropagation()}>
                    {!item.deletedAt && <>
                      <button type="button" className="topic-icon-btn" aria-label="详情、推荐理由与评论" onClick={() => setSelectedId(item.id)}>
                        <MessageSquare size={13}/><span>详情 · {item.comments?.length || 0}</span>
                      </button>
                      {item.url && <button type="button" className="topic-icon-btn" title="重新读取封面、点赞、视频地址与发布时间"
                        disabled={enrichingId === item.id} onClick={() => void enrichItem(item)}>
                        <RefreshCw size={12} className={enrichingId === item.id ? 'spin' : ''}/>
                      </button>}
                      <button type="button" className="topic-icon-btn" onClick={() => { setEditError(''); setEditItem(topicEditDraft(item, user)) }}>
                        <Pencil size={13}/><span>编辑</span>
                      </button>
                    </>}
                  </div>
                </div>
              </div>

              <div className="topic-row-side" onClick={e => e.stopPropagation()}>
                <span className={'topic-kind-badge ' + (isTopic ? 'is-topic' : 'is-reference')}>
                  {isTopic ? <Lightbulb size={13}/> : isImageNote ? <ImageIcon size={13}/> : <Film size={13}/>}
                  {isTopic ? '选题' : isImageNote ? '参考图文' : '参考视频'}
                </span>
                {!item.deletedAt && (
                  isTopic ? (
                    <button type="button" className="topic-side-btn is-promote" onClick={e => openPromoteModal(item, e)}>
                      <FolderPlus size={13}/>{promotedList.length > 0 ? `＋再立项 (${promotedList.length})` : '定题立项'}
                    </button>
                  ) : (
                    <button type="button" className="topic-side-btn is-convert" title="填写选题描述并转入正式选题库" onClick={e => openConvertModal(item, e)}>
                      <Sparkles size={13}/>转为选题
                    </button>
                  )
                )}
                {!item.deletedAt && <button type="button" title={isFav ? '从我的收藏中移除' : '加入我的收藏'}
                  className={'topic-side-btn' + (isFav ? ' is-fav' : '')} onClick={e => toggleFavorite(item, e)}>
                  <Star size={13} fill={isFav ? 'currentColor' : 'none'}/>{isFav ? '已收藏' : '收藏'}
                </button>}
                {item.deletedAt
                  ? <button type="button" className="topic-side-btn" onClick={e => toggleDelete(item, true, e)}><RotateCcw size={13}/>恢复</button>
                  : <button type="button" className="topic-side-btn danger" onClick={e => toggleDelete(item, false, e)}><Trash2 size={13}/>删除</button>}
              </div>
            </Card>
          })}

          {shown.length > visibleLimit && (
            <div className="topic-load-more">
              <Button type="button" variant="outline" onClick={() => setVisibleLimit(n => n + PAGE_BATCH_SIZE)}>
                加载更多（已显示 {visibleItems.length} / {shown.length} 条）
              </Button>
            </div>
          )}

          {!shown.length && <div className="topic-empty">
            <span className="topic-empty-icon"><Bookmark size={28} strokeWidth={1.3}/></span>
            <h2>{agentResult ? '选题中台没有匹配的记录' : !library ? '正在读取选题…' : `当前${activePartition === '选题' ? '「选题库」' : activePartition === '参考' ? '「参考视频库」' : '筛选'}下暂无记录`}</h2>
            <p>{agentResult
              ? '可以换个关键词，或补充作者、平台和画面细节。'
              : activePartition === '选题' && totalRefsCount > 0
                ? `「参考视频库」中有 ${totalRefsCount} 条素材，可切过去挑好内容点击「转为选题」并填写选题描述，或直接点击上方「＋提交选题」。`
                : hideAutoSynced && autoSyncedInScopeCount > 0
                  ? `当前隐藏了 ${autoSyncedInScopeCount} 条收藏夹自动同步的内容，点击上方按钮即可恢复显示。`
                  : periodMode === 'week' && selectedWeek !== 'all'
                    ? `${topicWeekLabel(selectedWeek)} 暂无符合条件的内容，试试切换左侧周表或调整筛选。`
                    : '换个成员、日期或关键词试试。'}</p>
            {!agentResult && activePartition === '选题' && totalRefsCount > 0 && (
              <div className="topic-empty-actions">
                <Button type="button" size="sm" onClick={startNewTopicForm}><Plus size={14}/>新建正式选题</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setPartitionPref('参考')}>浏览参考视频库（{totalRefsCount}）<ArrowRight size={14}/></Button>
              </div>
            )}
          </div>}
        </div>
      </div>
    </div>

    {/* D4：同屏视频播放 + 右侧并排展示选题描述、推荐理由与团队评论（边看边写不断播） */}
    <Dialog.Root open={Boolean(playingItem)} onOpenChange={open => { if (!open) setPlayingId(null) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay topic-player-overlay"/>
        <Dialog.Content className="topic-player-dialog" aria-describedby={undefined}>
          {playingItem && <>
            <div className="topic-player-layout">
              <div className="topic-player-stage">
                <TopicPlayer
                  key={playingItem.id}
                  item={playingItem}
                  cache={mediaCache}
                  onRefreshMedia={target => enrichItem(target, { force: true, silent: true })}/>
              </div>
              <aside className="topic-player-sidebar">
                <div className="topic-player-side-head">
                  <div>
                    <Dialog.Title>{playingItem.title || playingItem.description?.slice(0, 36) || playingItem.recommendations?.[0]?.text?.slice(0, 36) || '视频预览'}</Dialog.Title>
                    <div className="topic-player-stats">
                      {isWeeklyHotTopic(playingItem) && <span>每周高赞</span>}
                      <span>{sourceLabel(playingItem.url, playingItem)}</span>
                      {topicWeeklyKeywords(playingItem).map(kw => <span key={kw}>关键词：{kw}</span>)}
                      {playingItem.sourceAuthor && <span>@{playingItem.sourceAuthor}</span>}
                      {(playingItem.likesLabel || formatLikes(playingItem.likes)) && <span><Heart size={12}/>{playingItem.likesLabel || formatLikes(playingItem.likes)}</span>}
                      {(playingItem.publishedAt || playingItem.publishedLabel) && <span>发布 {playingItem.publishedAt || playingItem.publishedLabel}</span>}
                    </div>
                  </div>
                  <Dialog.Close className="topic-player-side-close" aria-label="关闭播放窗"><X size={17}/></Dialog.Close>
                </div>

                <div className="topic-player-side-toolbar">
                  <OriginalTopicLink item={playingItem} className="topic-player-tool-btn">原帖<ArrowUpRight size={13}/></OriginalTopicLink>
                  {!playingItem.deletedAt && (
                    <button type="button" className="topic-player-tool-btn" onClick={() => { setEditError(''); setEditItem(topicEditDraft(playingItem, user)) }}>
                      <Pencil size={13}/>编辑
                    </button>
                  )}
                  {!playingItem.deletedAt && (
                    playingItem.category === '参考'
                      ? <button type="button" className="topic-player-tool-btn is-accent" onClick={e => openConvertModal(playingItem, e)}><Sparkles size={13}/>转为选题</button>
                      : <button type="button" className="topic-player-tool-btn is-accent" onClick={e => openPromoteModal(playingItem, e)}><FolderPlus size={13}/>定题立项</button>
                  )}
                </div>

                <div className="topic-player-side-scroll">
                  {playingItem.description && (
                    <div className="topic-player-desc-card">
                      <strong>选题描述</strong>
                      <p>{playingItem.description}</p>
                      {playingItem.angle && <small>切入角度：{playingItem.angle}</small>}
                    </div>
                  )}
                  {playingItem.meetingDecision && (
                    <div className="topic-player-desc-card">
                      <strong>选题会结论：{playingItem.meetingDecision}</strong>
                      {playingItem.meetingNote && <p>{playingItem.meetingNote}</p>}
                    </div>
                  )}
                  {renderPromotedProjectsBox(playingItem, true)}
                  <TopicRecommendationsPanel item={playingItem} user={user} postAction={postAction} dark/>
                  <TopicCommentsPanel item={playingItem} user={user} postAction={postAction} dark/>
                </div>
              </aside>
            </div>
          </>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    {/* 选题详情弹窗 */}
    <Dialog.Root open={Boolean(selected)} onOpenChange={open => { if (!open) { setSelectedId(null); setLinkError('') } }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content topic-detail">
          {selected && <>
            <div className="dialog-head">
              <Dialog.Title>{selected.title || (selected.category === '选题' ? '正式选题详情' : '参考素材详情')}</Dialog.Title>
              <Dialog.Description>
                {primaryOwner(selected)} · {selected.category === '选题' ? '选题库' : selected.mediaType === 'image' ? '参考图文' : '参考视频库'} · {sourceLabel(selected.url, selected)} · {itemCollectedDate(selected)}
              </Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭选题详情"><X size={18}/></Dialog.Close>

            <div className="topic-detail-top-actions">
              <OriginalTopicLink className="topic-detail-source" item={selected}>
                <Link2 size={15}/><span>{(selected.url || '无外链原创选题').split('?xsec_token=')[0]}</span>{selected.url && <ArrowUpRight size={15}/>}
              </OriginalTopicLink>
              {isPlayableTopicMedia(selected) && (
                <Button type="button" size="sm" variant="outline" onClick={() => { const id = selected.id; setSelectedId(null); setPlayingId(id) }}>
                  <Play size={13}/>播放视频
                </Button>
              )}
              {!selected.deletedAt && (
                <Button type="button" size="sm" variant="outline" onClick={() => { setEditError(''); setEditItem(topicEditDraft(selected, user)) }}>
                  <Pencil size={13}/>编辑信息
                </Button>
              )}
            </div>

            {isWeeklyHotTopic(selected) && (
              <div className="studio-association" style={{ flexWrap: 'wrap', gap: '8px' }}>
                <span className="topic-weekly-hot-chip"><Flame size={11}/>每周高赞</span>
                {topicWeeklyKeywords(selected).map(kw => <span key={kw} className="topic-keyword-chip">关键词：{kw}</span>)}
                {(selected.likesLabel || formatLikes(selected.likes)) && <span className="topic-stat-chip is-hot-likes"><Heart size={12}/>{selected.likesLabel || formatLikes(selected.likes)}</span>}
                {(selected.publishedAt || selected.publishedLabel) && <span className="topic-stat-chip">发布 {selected.publishedAt || selected.publishedLabel}</span>}
                {selected.capturedAt && <span className="topic-stat-chip">抓取于 {itemCollectedDate({ createdAt: selected.capturedAt })}</span>}
              </div>
            )}

            {selected.description && (
              <div className="topic-detail-box">
                <strong>选题描述</strong>
                <p>{selected.description}</p>
              </div>
            )}

            {(selected.tags?.length > 0 || selected.angle || selected.meetingDecision || selected.meetingNote) && (
              <div className="studio-association" style={{ flexWrap: 'wrap', gap: '8px' }}>
                {selected.meetingDecision && <strong>选题会结论：{selected.meetingDecision}</strong>}
                {selected.angle && <span>切入角度：{selected.angle}</span>}
                {selected.tags?.map(t => <span key={t} className="topic-platform-chip">#{t}</span>)}
                {selected.meetingNote && <p style={{ width: '100%', margin: 0, fontSize: '13px' }}>会议备注：{selected.meetingNote}</p>}
              </div>
            )}

            {renderPromotedProjectsBox(selected, false)}
            <TopicRecommendationsPanel item={selected} user={user} postAction={postAction}/>
            <TopicCommentsPanel item={selected} user={user} postAction={postAction}/>
          </>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    {/* D5：从「参考视频库」手动转为正式「选题」专用弹窗（强制填写选题描述） */}
    <Dialog.Root open={Boolean(convertDraft)} onOpenChange={open => { if (!open && !convertBusy) setConvertDraft(null) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content">
          {convertDraft && <form className="topic-edit-form" onSubmit={submitConvert}>
            <div className="dialog-head">
              <Dialog.Title>提炼为正式选题</Dialog.Title>
              <Dialog.Description>将参考素材手动转入「选题库」，请写明我们准备拍什么与切入方向。</Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭"><X size={18}/></Dialog.Close>

            {convertDraft.hintReason && (
              <div className="topic-convert-ref">
                <small>原参考推荐理由：</small>
                <p>{convertDraft.hintReason}</p>
              </div>
            )}

            <label>选题标题
              <input value={convertDraft.title} maxLength={300} placeholder="拟定选题标题或保留参考标题"
                onChange={e => setConvertDraft(prev => ({ ...prev, title: e.target.value }))}/>
            </label>
            <label>选题描述（必填）
              <textarea rows={4} required maxLength={3000} value={convertDraft.description}
                placeholder="必填：这期视频我们准备拍什么？核心实测、案例或叙事结构怎么安排？"
                onChange={e => setConvertDraft(prev => ({ ...prev, description: e.target.value }))}/>
            </label>
            {convertDraft.description && convertDescIssue && <p className="form-error" role="status">{convertDescIssue}</p>}
            <label>切入角度（可选）
              <input value={convertDraft.angle} maxLength={300} placeholder="例如：用日常真实踩坑做前后对比"
                onChange={e => setConvertDraft(prev => ({ ...prev, angle: e.target.value }))}/>
            </label>
            <label>标签（顿号或逗号分隔）
              <input value={convertDraft.tagsText} maxLength={200} placeholder="例如：实测、对比、AI工作流"
                onChange={e => setConvertDraft(prev => ({ ...prev, tagsText: e.target.value }))}/>
            </label>
            {convertError && <p className="form-error" role="alert">{convertError}</p>}
            <div className="topic-edit-actions">
              <Button type="button" variant="ghost" size="sm" disabled={convertBusy} onClick={() => setConvertDraft(null)}>取消</Button>
              <Button type="submit" size="sm" disabled={convertBusy || Boolean(convertDescIssue)}>
                <Check size={14}/>{convertBusy ? '提交中…' : '确认转入选题库'}
              </Button>
            </div>
          </form>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    {/* 编辑弹窗（带并发版本核对与弹窗内报错） */}
    <Dialog.Root open={Boolean(editItem)} onOpenChange={open => { if (!open && !editBusy) setEditItem(null) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content">
          {editItem && <form className="topic-edit-form" onSubmit={submitEdit}>
            <div className="dialog-head">
              <Dialog.Title>编辑{editItem.category === '选题' ? '选题' : '参考素材'}信息</Dialog.Title>
              <Dialog.Description>转为正式选题时须填写选题描述；多人同时编辑会自动检测冲突。</Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭编辑窗口"><X size={18}/></Dialog.Close>

            <label>所属分区
              <select value={editItem.category} disabled={!editItem.url}
                onChange={e => setEditItem(prev => ({ ...prev, category: e.target.value }))}>
                {editItem.url && <option value="参考">参考视频库</option>}
                <option value="选题">选题库（正式选题）</option>
              </select>
            </label>
            <label>标题{!editItem.url ? '（必填）' : '（可选）'}
              <input value={editItem.title} required={!editItem.url} maxLength={300}
                onChange={e => setEditItem(prev => ({ ...prev, title: e.target.value }))}/>
            </label>
            {editTitleIssue && <p className="form-error" role="status">{editTitleIssue}</p>}

            {editItem.category === '选题' && (
              <label>选题描述（必填）
                <textarea rows={3} required maxLength={3000} value={editItem.description || ''}
                  placeholder="写明这期准备拍什么、核心看点与切入方向"
                  onChange={e => setEditItem(prev => ({ ...prev, description: e.target.value }))}/>
              </label>
            )}
            {editDescIssue && <p className="form-error" role="status">{editDescIssue}</p>}

            <label>标签（顿号或逗号分隔）
              <input value={editItem.tagsText || ''} maxLength={200} placeholder="例如：实测、对比、AI编程"
                onChange={e => setEditItem(prev => ({ ...prev, tagsText: e.target.value }))}/>
            </label>
            {editItem.category === '选题' && (
              <label>切入角度（可选）
                <input value={editItem.angle || ''} maxLength={300}
                  onChange={e => setEditItem(prev => ({ ...prev, angle: e.target.value }))}/>
              </label>
            )}
            <label>选题会决定
              <select value={editItem.meetingDecision || ''} onChange={e => setEditItem(prev => ({ ...prev, meetingDecision: e.target.value }))}>
                <option value="">待上会</option>
                {options(topicDecisions)}
              </select>
            </label>
            <label>会议结论与决定理由（可选）
              <textarea rows={2} maxLength={2000} value={editItem.meetingNote || ''}
                onChange={e => setEditItem(prev => ({ ...prev, meetingNote: e.target.value }))}
                placeholder="记录为什么定题、暂缓或放弃"/>
            </label>
            {editItem.recommendation !== undefined && (
              <label>我的推荐理由
                <textarea rows={2} required maxLength={2000} value={editItem.recommendation}
                  onChange={e => setEditItem(prev => ({ ...prev, recommendation: e.target.value }))}/>
              </label>
            )}
            {editReasonIssue && <p className="form-error" role="status">{editReasonIssue}</p>}
            {editError && <p className="form-error" role="alert">{editError}</p>}
            <div className="topic-edit-actions">
              <Button type="button" variant="ghost" size="sm" disabled={editBusy} onClick={() => setEditItem(null)}>取消</Button>
              <Button type="submit" size="sm" disabled={editBusy || Boolean(editReasonIssue || editDescIssue || editTitleIssue)}>
                <Check size={14}/>{editBusy ? '保存中…' : '保存'}
              </Button>
            </div>
          </form>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    {/* D6：定题立项弹窗（支持一条选题关联/新建多个项目、补齐月份与分发平台、负责人未选即为待分配） */}
    <Dialog.Root open={Boolean(promoteDraft)} onOpenChange={open => { if (!open && !busy) setPromoteDraft(null) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content">
          {promoteDraft && (() => {
            const topicObj = allItems.find(i => i.id === promoteDraft.topicId)
            const alreadyLinked = linkedPromotedProjects(topicObj, projects)
            const linkableProjects = projects.filter(p => !alreadyLinked.some(al => al.id === p.id))
            return <form className="edit-form" onSubmit={submitPromote}>
              <div className="dialog-head">
                <Dialog.Title>{alreadyLinked.length > 0 ? '新增关联立项项目' : '选题会定题立项'}</Dialog.Title>
                <Dialog.Description>
                  支持一条选题拆成多期项目或关联多个已有项目；单次重复点击不会误建重复项目。
                </Dialog.Description>
              </div>
              <Dialog.Close className="icon-button dialog-close" aria-label="关闭"><X size={18}/></Dialog.Close>

              {alreadyLinked.length > 0 && (
                <div className="span-2 topic-already-promoted-note">
                  <span>已关联 {alreadyLinked.length} 个项目：</span>
                  {alreadyLinked.map(p => <strong key={p.id}>{p.name}（{p.month}）</strong>)}
                </div>
              )}

              <label className="span-2">立项方式
                <select value={promoteDraft.existingProjectId}
                  onChange={e => setPromoteDraft(cur => ({ ...cur, existingProjectId: e.target.value }))}>
                  <option value="">＋ 新建立项并生成排期阶段</option>
                  {linkableProjects.map(p => <option key={p.id} value={p.id}>关联已有项目：{p.name}（{p.month}）</option>)}
                </select>
              </label>

              {!promoteDraft.existingProjectId && <>
                <label className="span-2">项目名称
                  <input required value={promoteDraft.name}
                    onChange={e => setPromoteDraft(cur => ({ ...cur, name: e.target.value }))}/>
                </label>

                <CategoryChecks
                  value={promoteDraft.categories || []}
                  onChange={next => setPromoteDraft(cur => ({ ...cur, categories: next, category: next[0] || '' }))}/>

                <fieldset className="span-2">
                  <legend>分发平台</legend>
                  <div className="checks">
                    {allPlatforms.map(plat => {
                      const checked = (promoteDraft.platforms || []).includes(plat)
                      return <label key={plat} className={checked ? 'checked' : ''}>
                        <input type="checkbox" checked={checked}
                          onChange={e => setPromoteDraft(cur => ({
                            ...cur,
                            platforms: e.target.checked
                              ? [...(cur.platforms || []), plat]
                              : (cur.platforms || []).filter(v => v !== plat),
                          }))}/>
                        {checked && <Check size={13}/>} {plat}
                      </label>
                    })}
                  </div>
                </fieldset>

                <OwnerChecks
                  legend="项目负责人"
                  members={members}
                  value={promoteDraft.ownerIds || []}
                  onChange={next => setPromoteDraft(cur => ({ ...cur, ownerIds: next, ownerId: next[0] || '' }))}/>

                <label>审核人
                  <select value={promoteDraft.reviewerId}
                    onChange={e => setPromoteDraft(cur => ({ ...cur, reviewerId: e.target.value }))}>
                    <OwnerOptions members={members} empty="项目负责人兼任"/>
                  </select>
                </label>

                <label>归属月份
                  <input type="month" required value={promoteDraft.month}
                    onChange={e => setPromoteDraft(cur => ({ ...cur, month: e.target.value }))}/>
                </label>

                <div className="date-field span-2">
                  <label htmlFor="promote-topic-end">计划发布日（选填）</label>
                  <div>
                    <input id="promote-topic-end" type="date" value={promoteDraft.end}
                      onChange={e => {
                        const nextEnd = e.target.value
                        setPromoteDraft(cur => ({
                          ...cur,
                          end: nextEnd,
                          ...(nextEnd ? { month: nextEnd.slice(0, 7) } : {}),
                        }))
                      }}/>
                    <select value={promoteDraft.endPeriod}
                      onChange={e => setPromoteDraft(cur => ({ ...cur, endPeriod: e.target.value }))}>
                      <option value="am">上午</option><option value="pm">下午</option>
                    </select>
                  </div>
                </div>
              </>}

              <label className="span-2">定题理由 / 会议结论
                <textarea rows={2} value={promoteDraft.meetingNote}
                  onChange={e => setPromoteDraft(cur => ({ ...cur, meetingNote: e.target.value }))}
                  placeholder="记录会上拍板的核心方向和注意事项（留空可清除旧备注）"/>
              </label>

              {promoteError && <p className="form-error span-2" role="alert">{promoteError}</p>}

              <div className="form-actions span-2">
                <Button type="button" variant="outline" disabled={busy} onClick={() => setPromoteDraft(null)}>取消</Button>
                <Button disabled={busy}>{busy ? '处理中…' : '确认定题立项'}</Button>
              </div>
            </form>
          })()}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </section>
}
