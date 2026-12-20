import React, { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  ArrowUpRight, Bookmark, CalendarDays, Check, ChevronDown, Film, Heart, Lightbulb,
  Link2, MessageSquare, Pencil, Play, Plus, RefreshCw, RotateCcw, Search, Send, Star, Trash2, Users, X,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import './topics.css'
import TopicPlayer, { OriginalTopicLink } from './TopicPlayer.jsx'
import FavoriteSync from './FavoriteSync.jsx'
import { instagramCode } from './favorite-rules.js'
import { useAccount, usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import { topicReferenced, topicReferences } from './studio-links.js'
import { TopicPlan } from './ProjectPlans.jsx'
import { categories, topicDecisions } from './model.js'
import { CategoryChecks, OwnerChecks, OwnerOptions, options } from './editors.jsx'
import {
  extractVideoShare, formatLikes, isTopicOwner, itemCollectedDate, itemMonth, itemWeekStart,
  matchesTopicMember, matchesTopicScope, normalizeTopicTags, orderedMemberNames, sourceLabel,
  topicCategoryLabel, topicEditChanges, topicEditDraft,
  topicWeekLabel, topicWeekStart, topicReasonIssue,
} from './topic-week.js'

const endpoint = '/api/workbench?topics=1'
const externalLibrary = import.meta.env.VITE_WORKBENCH_TOPICS_URL?.trim()
const isPlainEnter = event =>
  event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229

const primaryOwner = item => item.owner?.name || item.recommendations?.[0]?.author || '未知成员'

export default function TopicLibrary({ onPanel, members = [], refreshAuth, project, projects = [], onProjectChange, onWorkspaceUpdated }) {
  const { user } = useAccount()
  const currentWeek = topicWeekStart()
  const [library, setLibrary, refreshOnShow] = usePageState('topics', null)
  const [selectedMember, setSelectedMember] = usePageState('topics.member', 'all')
  const [periodMode, setPeriodMode] = usePageState('topics.period', 'week')
  const [selectedWeek, setSelectedWeek] = usePageState('topics.week', currentWeek)
  const [selectedMonth, setSelectedMonth] = usePageState('topics.month', 'all')
  const [platformFilter, setPlatformFilter] = usePageState('topics.platform', '')
  const [kindFilter, setKindFilter] = usePageState('topics.kind', '')
  const [query, setQuery] = usePageState('topics.query', '')
  const [selectedId, setSelectedId] = useState(null)
  const [playingId, setPlayingId] = useState(null)
  const mediaCache = React.useRef(new Map())
  const [enrichingId, setEnrichingId] = useState('')

  const [collectOpen, setCollectOpen] = useState(false)
  const urlInput = React.useRef(null)
  const reasonInput = React.useRef(null)
  const [url, setUrl] = useState('')
  const [title, setTitle] = useState('')
  const [tagsInput, setTagsInput] = useState('')
  const [angleInput, setAngleInput] = useState('')
  const [reason, setReason] = useState('')
  const reasonIssue = topicReasonIssue(reason, url, title)
  const [draftCategory, setDraftCategory] = useState('参考')
  const [promoteDraft, setPromoteDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')

  const [commentText, setCommentText] = useState('')
  const [commentBusy, setCommentBusy] = useState(false)
  const [editItem, setEditItem] = useState(null)
  const [editBusy, setEditBusy] = useState(false)
  const editReasonIssue = editItem && editItem.recommendation !== editItem.original.recommendation
    ? topicReasonIssue(editItem.recommendation, '', editItem.title) : ''
  const [mobilePeriodOpen, setMobilePeriodOpen] = useState(false)
  const [agentResult, setAgentResult] = useState(null)
  const resultHeader = React.useRef(null)

  async function refresh(signal) {
    try {
      const response = await fetch(endpoint, { signal })
      if (response.status === 401) { await refreshAuth(); return }
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || '暂时无法读取选题')
      setLibrary(current => current && current.revision >= result.revision ? current : result)
      setProblem('')
    } catch (error) { if (error.name !== 'AbortError') setProblem(error.message) }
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
    const timer = setInterval(() => { if (!document.hidden) refresh() }, 2500)
    return () => clearInterval(timer)
  }, [hasParsing])

  useLayoutEffect(() => () => setPlayingId(null), [])

  const playingItem = (library?.items || []).find(item => item.id === playingId) || null

  async function enrichItem(item) {
    const { id } = item
    if (enrichingId === id) return
    setEnrichingId(id)
    setProblem('')
    try {
      const code = instagramCode(item.url)
      const reader = window.webkit?.messageHandlers?.instagramPost
      if (code && reader && isTopicOwner(item, user)) {
        const instagram = await reader.postMessage(code)
        await postAction('topics.update', { id, instagram })
      } else {
        await postAction('topics.enrich', { id })
      }
      mediaCache.current.delete(id)
    } catch (error) { setProblem(error.message) }
    finally { setEnrichingId('') }
  }

  async function postAction(action, input) {
    const response = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, input }),
    })
    const result = await response.json()
    if (response.status === 401) await refreshAuth()
    if (!response.ok) throw new Error(result.error || '操作失败，请稍后重试')
    setLibrary(current => current && current.revision > result.revision ? current : result)
    return result
  }

  function focusReason(event) {
    if (!isPlainEnter(event)) return
    event.preventDefault()
    reasonInput.current?.focus()
  }

  const [linkError, setLinkError] = useState('')
  async function linkTopic() {
    setBusy(true)
    setLinkError('')
    try { await postAction('topics.update', { id: selected.id, projectId: project.id, detach: linked }) }
    catch (error) { setLinkError(error.message) }
    finally { setBusy(false) }
  }

  const canSubmitCollect = Boolean(url.trim() || (draftCategory === '选题' && title.trim()))
  async function collect(event) {
    event.preventDefault()
    if (busy || !collectOpen || !canSubmitCollect || reasonIssue) return
    setBusy(true)
    setProblem('')
    setNotice('')
    try {
      const result = await postAction('topics.add', {
        url,
        title,
        tags: normalizeTopicTags(tagsInput),
        angle: angleInput,
        recommendation: reason.trim(),
        category: draftCategory,
        projectId: project?.id,
      })
      setCollectOpen(false)
      setUrl('')
      setTitle('')
      setTagsInput('')
      setAngleInput('')
      setReason('')
      setQuery('')
      setKindFilter('')
      setPlatformFilter('')
      setAgentResult(null)
      const collected = result.items.find(item => item.id === result.collectedId)
      if (!collected || !matchesTopicMember(collected, selectedMember)) setSelectedMember('all')
      if (collected && instagramCode(collected.url) && window.webkit?.messageHandlers?.instagramPost &&
          isTopicOwner(collected, user) && (!collected.publishedAt || !collected.hasThumb)) {
        void enrichItem(collected)
      }
      const week = collected ? itemWeekStart(collected) : topicWeekStart()
      if (periodMode === 'month') {
        if (selectedMonth !== 'all') setSelectedMonth(collected ? itemMonth(collected) : 'all')
      } else {
        setPeriodMode('week')
        if (selectedWeek !== 'all') setSelectedWeek(week)
      }
      setNotice(result.duplicate ? `已追加推荐理由，保留原收录周（${topicWeekLabel(week)}）` : `已加入本周（${topicWeekLabel(week)}）`)
    } catch (error) { setProblem(error.message) }
    finally { setBusy(false) }
  }

  async function toggleFavorite(item, event) {
    event?.stopPropagation()
    try {
      await postAction('topics.favorite', { id: item.id })
    } catch (error) { setProblem(error.message) }
  }

  async function submitComment(event) {
    event?.preventDefault()
    if (!selected || !commentText.trim() || commentBusy) return
    setCommentBusy(true)
    try {
      await postAction('topics.comment', { id: selected.id, text: commentText })
      setCommentText('')
    } catch (error) { setProblem(error.message) }
    finally { setCommentBusy(false) }
  }

  async function submitEdit(event) {
    event.preventDefault()
    if (!editItem || editBusy || editReasonIssue) return
    setEditBusy(true)
    try {
      const input = topicEditChanges(editItem)
      if (Object.keys(input).length > 1) await postAction('topics.update', input)
      setEditItem(null)
    } catch (error) { setProblem(error.message) }
    finally { setEditBusy(false) }
  }

  async function toggleDelete(item, restore = false, event) {
    event?.stopPropagation()
    if (!restore && !confirm('确定隐藏这条选题记录？可在左侧「已删除」中恢复。')) return
    try {
      await postAction('topics.delete', { id: item.id, restore })
      if (!restore && selectedId === item.id) setSelectedId(null)
    } catch (error) { setProblem(error.message) }
  }

  const allItems = library?.items || []
  const activeItems = useMemo(() => allItems.filter(item => !item.deletedAt), [allItems])
  useEffect(() => {
    if (!library || !onPanel) return
    onPanel({ items: activeItems, show: setAgentResult })
    return () => onPanel(null)
  }, [activeItems, library, onPanel])
  useEffect(() => {
    if (!agentResult) return
    const header = resultHeader.current
    const { top, bottom } = header.getBoundingClientRect()
    if (top < 70 || bottom > window.innerHeight - 240) header.scrollIntoView({ block: 'start' })
  }, [agentResult])

  const deletedItems = useMemo(() => allItems.filter(item => Boolean(item.deletedAt)), [allItems])
  const memberNames = useMemo(() => orderedMemberNames(members, activeItems), [members, activeItems])

  const matchesMember = item => matchesTopicMember(item, selectedMember)
  const period = useMemo(() => ({
    mode: periodMode, week: selectedWeek, month: selectedMonth,
  }), [periodMode, selectedWeek, selectedMonth])
  const memberScoped = useMemo(() => allItems.filter(item =>
    matchesTopicScope(item, period, selectedMember, user.name)
  ), [allItems, period, selectedMember, user.name])

  const weeksList = useMemo(() => {
    const set = new Set([currentWeek])
    for (const item of activeItems) set.add(itemWeekStart(item))
    return [...set].sort((a, b) => b.localeCompare(a))
  }, [activeItems, currentWeek])

  const monthsList = useMemo(() => {
    const set = new Set()
    for (const item of activeItems) set.add(itemMonth(item))
    return [...set].sort((a, b) => b.localeCompare(a))
  }, [activeItems])

  const platformsList = useMemo(() => [...new Set(memberScoped.map(item => sourceLabel(item.url)))], [memberScoped])
  useEffect(() => {
    if (platformFilter && !platformsList.includes(platformFilter)) setPlatformFilter('')
  }, [platformsList, platformFilter])

  const shown = useMemo(() => {
    // Agent 的结果跨周、跨平台展示，关闭后保留原来的筛选条件。
    if (agentResult) {
      const byId = new Map(activeItems.map(item => [item.id, item]))
      return agentResult.ids.map(id => byId.get(id)).filter(Boolean)
    }
    const q = query.trim().toLowerCase()
    return memberScoped.filter(item => {
      if (kindFilter && item.category !== kindFilter) return false
      if (platformFilter && sourceLabel(item.url) !== platformFilter) return false
      if (!q) return true
      return [
        item.title || '',
        item.sourceAuthor,
        item.sourceDescription,
        item.url,
        item.angle || '',
        item.meetingDecision || '',
        item.meetingNote || '',
        ...(item.tags || []),
        sourceLabel(item.url),
        primaryOwner(item),
        ...(item.recommendations || []).flatMap(entry => [entry.text, entry.author]),
        ...(item.comments || []).map(c => c.text),
      ].join(' ').toLowerCase().includes(q)
    })
  }, [agentResult, activeItems, memberScoped, kindFilter, platformFilter, query])

  const selected = allItems.find(item => item.id === selectedId)
  const linked = selected?.projectIds?.includes(project?.id)
  const favTargetName = selectedMember === 'all' ? user.name : selectedMember

  function memberCount(name) {
    return allItems.filter(item => matchesTopicScope(item, period, name, user.name))
  }

  const memberOptions = useMemo(() => ['all', ...memberNames].map(name => {
    const list = memberCount(name)
    const topics = list.filter(item => item.category === '选题').length
    const label = name === 'all' ? (periodMode === 'favorites' ? '我的收藏' : '全部成员') : name + (name === user.name ? '（我）' : '')
    return { name, label, topics, references: list.length - topics, total: list.length }
  }), [allItems, memberNames, period, user.name])
  const currentMember = memberOptions.find(option => option.name === selectedMember) || memberOptions[0]
  const currentPeriodSummary = periodMode === 'favorites'
    ? `${favTargetName} 的收藏库`
    : periodMode === 'deleted'
      ? '已删除归档'
      : periodMode === 'month'
        ? (selectedMonth === 'all' ? '全部月份' : selectedMonth)
        : (selectedWeek === 'all' ? '全部周表' : topicWeekLabel(selectedWeek))

  return <section className="topic-workspace">
    {projects.length > 0 && <div className="studio-association">
      <label htmlFor="topic-project">关联项目</label>
      <select id="topic-project" value={project?.id || ''} disabled={busy} onChange={e => onProjectChange(e.target.value)}>
        <option value="">仅收录到选题中台</option>
        {projects.map(item => <option key={item.id} value={item.id}>{item.name} · {item.month}</option>)}
      </select>
      {project && <><span>新收录的选题将同步到项目</span><a href={'#studio/' + project.id + '/topic'}>查看项目 ↗</a></>}
    </div>}
    {project && <TopicPlan project={project} items={allItems} open={setSelectedId}/>}
    <Card className="topic-collector panel">
      <form onSubmit={collect} className="topic-collect-form" aria-label="收集一个好想法">
        <div className="topic-quick-add">
          <label className="topic-url-field"><Link2 size={16}/><input ref={urlInput} type="text" aria-label="视频链接或分享口令" placeholder={draftCategory === '选题' ? '粘贴参考链接，或留空并在下方填写原创选题标题' : '粘贴视频链接或分享口令'} maxLength={4000} required={draftCategory !== '选题'} disabled={busy} value={url}
            onFocus={() => setCollectOpen(true)} onKeyDown={focusReason} onChange={event => {
              const val = event.target.value
              if (!title || title === extractVideoShare(url).title) setTitle(extractVideoShare(val).title || '')
              setNotice('')
              setUrl(val)
              setCollectOpen(true)
              if (event.nativeEvent?.inputType === 'insertFromPaste' && extractVideoShare(val).url) {
                requestAnimationFrame(() => reasonInput.current?.focus())
              }
            }}/></label>
          <Button type="button" variant={collectOpen ? 'ghost' : 'default'} disabled={busy} aria-expanded={collectOpen} aria-controls="topic-entry" onClick={() => {
            setCollectOpen(!collectOpen)
            if (!collectOpen) urlInput.current?.focus()
          }}>
            {collectOpen ? '收起' : <><Pencil size={15}/>{url || title || reason ? '继续填写' : '写推荐理由'}</>}
          </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setDraftCategory('选题'); setCollectOpen(true) }}>＋原创选题</Button>
          <FavoriteSync user={user} library={library} refresh={refresh} showWeek={() => {
            setAgentResult(null)
            setPeriodMode('week')
            setSelectedWeek(currentWeek)
            setSelectedMember('all')
            setKindFilter('参考')
            setQuery('')
            setPlatformFilter('')
          }}/>
        </div>
        <fieldset id="topic-entry" className="topic-entry" hidden={!collectOpen} disabled={!collectOpen || busy}>
          <div className="topic-input-top">
            <input className="topic-title-input" aria-label="视频标题（可选）" placeholder={draftCategory === '选题' && !url.trim() ? '原创选题标题（必填）' : '标题（可选）'} required={draftCategory === '选题' && !url.trim()} maxLength={300} value={title} onKeyDown={focusReason} onChange={event => setTitle(event.target.value)}/>
            <input className="topic-title-input" aria-label="标签（可选）" placeholder="标签（用顿号或逗号分隔，如：实测、对比）" maxLength={200} value={tagsInput} onChange={event => setTagsInput(event.target.value)}/>
            <label className="topic-category-select">
              <select aria-label="选题分类" value={draftCategory} onChange={event => setDraftCategory(event.target.value)}>
                <option value="参考">参考视频</option>
                <option value="选题">选题</option>
              </select>
              <ChevronDown size={14}/>
            </label>
          </div>
          {draftCategory === '选题' && <div className="topic-input-top">
            <input className="topic-title-input" aria-label="切入角度（可选）" placeholder="切入角度（可选，例如：直接拿真实工作流对比踩坑）" maxLength={300} value={angleInput} onChange={event => setAngleInput(event.target.value)}/>
          </div>}
          <div className="topic-reason-row">
            <label className="topic-reason-field">
              <span>推荐理由 / 内容描述<small>必填</small></span>
              <textarea ref={reasonInput} aria-label="推荐理由" rows={2} maxLength={2000} required
                aria-describedby={reason && reasonIssue ? 'topic-reason-issue' : undefined}
                placeholder={draftCategory === '选题' ? '为什么适合我们的账号？准备拍哪些核心内容？' : '这个视频哪一点值得借鉴？怎么用到我们的内容里？'}
                value={reason} onChange={event => setReason(event.target.value)}/>
              {reason && reasonIssue && <small id="topic-reason-issue" role="status">{reasonIssue}</small>}
            </label>
            <Button type="submit" disabled={busy || Boolean(reasonIssue) || !canSubmitCollect}><Plus size={16}/>{busy ? '正在收集…' : '添加到团队'}</Button>
          </div>
        </fieldset>
        {(notice || externalLibrary?.startsWith('https://')) && <div className="topic-collect-foot">
          {notice && <span className="topic-notice-inline" role="status"><Check size={14}/>{notice}</span>}
          {externalLibrary?.startsWith('https://') && <a href={externalLibrary} target="_blank" rel="noopener noreferrer">原团队选题库<ArrowUpRight size={14}/></a>}
        </div>}
      </form>
    </Card>

    {problem && <div className="topic-error" role="alert">{problem}<Button size="sm" variant="outline" onClick={() => refresh()}>重新读取</Button></div>}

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
            <span>全部周表</span><small>{activeItems.filter(i => matchesMember(i)).length}</small>
          </button>
          {weeksList.map(week => <button key={week} type="button" className="topic-period-item" aria-pressed={selectedWeek === week} onClick={() => setSelectedWeek(week)}>
            <span><CalendarDays size={13}/>{topicWeekLabel(week)}{week === currentWeek && <em>本周</em>}</span>
            <small>{activeItems.filter(i => matchesMember(i) && itemWeekStart(i) === week).length}</small>
          </button>)}
        </div> : periodMode === 'month' ? <div className="topic-period-list">
          <button type="button" className="topic-period-item" aria-pressed={selectedMonth === 'all'} onClick={() => setSelectedMonth('all')}>
            <span>全部月份</span><small>{activeItems.filter(i => matchesMember(i)).length}</small>
          </button>
          {monthsList.map(m => <button key={m} type="button" className="topic-period-item" aria-pressed={selectedMonth === m} onClick={() => setSelectedMonth(m)}>
            <span>{m}</span><small>{activeItems.filter(i => matchesMember(i) && itemMonth(i) === m).length}</small>
          </button>)}
        </div> : null}

        <div className="topic-period-extra">
          <button type="button" className="topic-period-item" aria-pressed={periodMode === 'favorites'} onClick={() => setPeriodMode('favorites')}>
            <span><Star size={13}/>{favTargetName} 的收藏库</span>
            <small>{activeItems.filter(i => (i.favorites || []).includes(favTargetName)).length}</small>
          </button>
          <button type="button" className="topic-period-item" aria-pressed={periodMode === 'deleted'} onClick={() => setPeriodMode('deleted')}>
            <span><Trash2 size={13}/>已删除</span>
            <small>{deletedItems.filter(i => matchesMember(i)).length}</small>
          </button>
        </div>
        </div>
      </Card>}

      <div className="topic-board-main">
        {agentResult ? <div className="topic-agent-results" ref={resultHeader}>
          <div role="status"><strong><Search size={14}/> {agentResult.related ? '相关选题' : 'Agent 搜索结果'} · {shown.length} 条</strong>
            <span title={agentResult.prompt}>{agentResult.prompt}</span>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => setAgentResult(null)}><RotateCcw size={13}/>恢复原筛选</Button>
        </div> : <div className="topic-toolbar">
          <div className="topic-filter-pills">
            {[['', '全部'], ['选题', '选题'], ['参考', '参考视频']].map(([value, label]) => (
              <button key={value} type="button" aria-pressed={kindFilter === value} onClick={() => setKindFilter(value)}>{label}</button>
            ))}
            <label className="topic-member-select">
              <Users size={14}/><span>{currentMember.label} · {currentMember.total}</span><ChevronDown size={13}/>
              <select value={selectedMember} onChange={event => setSelectedMember(event.target.value)} aria-label="按成员分类">
                {memberOptions.map(option => <option key={option.name} value={option.name}>
                  {option.label} · 选题 {option.topics} · 参考 {option.references}
                </option>)}
              </select>
            </label>
            {platformsList.length > 0 && <select aria-label="平台筛选" className="topic-platform-select" value={platformFilter} onChange={event => setPlatformFilter(event.target.value)}>
              <option value="">全部平台</option>
              {platformsList.map(p => <option key={p} value={p}>{p}</option>)}
            </select>}
          </div>
          <label className="search topic-search"><Search size={15}/><input aria-label="搜索灵感" placeholder="搜索标题、理由、链接或成员…" value={query} onChange={event => setQuery(event.target.value)}/></label>
        </div>}

        <div className="topic-feed">
          {shown.map(item => {
            const isTopic = item.category === '选题'
            const isFav = (item.favorites || []).includes(user.name)
            const owner = primaryOwner(item)
            const isOwn = isTopicOwner(item, user)
            const firstRec = item.recommendations?.find(entry => entry.author === selectedMember) || item.recommendations?.[0]
            const likesText = item.likesLabel || formatLikes(item.likes)
            const hasPreview = Boolean(item.hasThumb || item.thumbnail)
            const durationText = item.duration ? `${Math.floor(item.duration / 60)}:${String(item.duration % 60).padStart(2, '0')}` : ''
            return <Card key={item.id} id={'topic-' + item.id} className="topic-row panel" onClick={() => item.url ? setPlayingId(item.id) : setSelectedId(item.id)}>
              <button type="button" className="topic-row-thumb" aria-label={`查看「${item.title || sourceLabel(item.url)}」`}>
                {hasPreview
                  ? <img src={'/api/workbench?topicThumb=1&id=' + encodeURIComponent(item.id) + '&r=' + (library?.revision || 0)} alt={item.title || '视频封面'} loading="lazy"/>
                  : <span className="topic-thumb-placeholder">{item.parseStatus === 'parsing' ? <RefreshCw size={18} className="spin"/> : isTopic && !item.url ? <Lightbulb size={22}/> : <Film size={22}/>}</span>}
                {item.url && <span className="topic-thumb-play"><Play size={14} fill="currentColor"/></span>}
                {durationText && <span className="topic-thumb-duration">{durationText}</span>}
              </button>
              <div className="topic-row-main">
                <div className="topic-row-meta">
                  <span className="topic-owner-chip" title={owner}><span className="topic-avatar">{owner.slice(-2)}</span>{owner.length > 2 && owner}</span>
                  <span className="topic-platform-chip">{sourceLabel(item.url)}</span>
                  {item.meetingDecision && <span className="topic-multi-chip">会议：{item.meetingDecision}</span>}
                  {item.sourceAuthor && <span className="topic-author-chip">@{item.sourceAuthor}</span>}
                  {likesText && <span className="topic-stat-chip"><Heart size={12}/>{likesText}</span>}
                  {item.publishedAt && <span className="topic-stat-chip">发布 {item.publishedAt}</span>}
                  {item.parseStatus === 'parsing' || enrichingId === item.id
                    ? <span className="topic-parsing-chip"><RefreshCw size={11} className="spin"/>读取原帖中…</span>
                    : instagramCode(item.url) && !item.publishedAt && !item.sourceAuthor && <span className="topic-stat-chip">
                      {window.webkit?.messageHandlers?.instagramPost ? '未读到原帖，请检查 ego lite 登录后重新读取' : '请在新版 Mac 工作台重新读取原帖'}
                    </span>}
                  {(item.recommendations?.length || 0) > 1 && <span className="topic-multi-chip">{item.recommendations.length} 条推荐</span>}
                </div>
                {item.title && <h3 className="topic-row-title">{item.title}</h3>}
                {item.angle && <p style={{ fontSize: '12px', color: 'var(--muted-foreground)', margin: '2px 0' }}>角度：{item.angle}</p>}
                <p className="topic-row-reason">{firstRec?.text || '暂无推荐理由'}</p>
                {(item.tags?.length > 0) && <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', margin: '4px 0' }} onClick={e => e.stopPropagation()}>
                  {item.tags.map(tag => <button key={tag} type="button" className="topic-platform-chip" style={{ cursor: 'pointer', border: 'none' }} onClick={() => setQuery(tag)}>#{tag}</button>)}
                </div>}
                <div className="topic-row-foot">
                  <OriginalTopicLink className="topic-row-link" item={item}>
                    <Link2 size={13}/><span>{(item.url || '').split('?xsec_token=')[0]}</span><ArrowUpRight size={13}/>
                  </OriginalTopicLink>
                  <div className="topic-row-actions" onClick={e => e.stopPropagation()}>
                    {!item.deletedAt && <>
                      <button type="button" className="topic-icon-btn" aria-label="详情与评论" onClick={() => setSelectedId(item.id)}>
                        <MessageSquare size={13}/><span>{item.comments?.length || 0}</span>
                      </button>
                      {item.url && <button type="button" className="topic-icon-btn" title="重新读取封面、点赞与发布时间" disabled={enrichingId === item.id} onClick={() => enrichItem(item)}>
                        <RefreshCw size={12} className={enrichingId === item.id ? 'spin' : ''}/>
                      </button>}
                      <button type="button" className="topic-icon-btn" onClick={() => setEditItem(topicEditDraft(item, user))}>
                        <Pencil size={13}/><span>编辑</span>
                      </button>
                    </>}
                  </div>
                </div>
              </div>
              <div className="topic-row-side" onClick={e => e.stopPropagation()}>
                <span className={'topic-kind-badge ' + (isTopic ? 'is-topic' : 'is-reference')}>
                  {isTopic ? <Lightbulb size={13}/> : <Film size={13}/>}
                  {topicCategoryLabel(item.category)}
                </span>
                {!item.deletedAt && <button type="button" title={isFav ? '从我的收藏中移除' : '加入我的收藏'} className={'topic-side-btn' + (isFav ? ' is-fav' : '')} onClick={e => toggleFavorite(item, e)}>
                  <Star size={13} fill={isFav ? 'currentColor' : 'none'}/>{isFav ? '已收藏' : '收藏'}
                </button>}
                {isOwn && (item.deletedAt
                  ? <button type="button" className="topic-side-btn" onClick={e => toggleDelete(item, true, e)}><RotateCcw size={13}/>恢复</button>
                  : <button type="button" className="topic-side-btn danger" onClick={e => toggleDelete(item, false, e)}><Trash2 size={13}/>删除</button>
                )}
              </div>
            </Card>
          })}

          {!shown.length && <div className="topic-empty">
            <span className="topic-empty-icon"><Bookmark size={28} strokeWidth={1.3}/></span>
            <h2>{agentResult ? '选题库里没有匹配的记录' : !library ? '正在读取选题…' : '当前筛选下暂无记录'}</h2>
            <p>{agentResult ? '可以换个关键词，或补充作者、平台和画面细节。' : periodMode === 'week' && selectedWeek !== 'all' ? `${topicWeekLabel(selectedWeek)} 没有符合条件的内容，试试切换周次或清除筛选。` : '换个成员、日期或关键词试试。'}</p>
          </div>}
        </div>
      </div>
    </div>

    <Dialog.Root open={Boolean(playingItem)} onOpenChange={open => { if (!open) setPlayingId(null) }}>
      <Dialog.Portal><Dialog.Overlay className="dialog-overlay topic-player-overlay"/><Dialog.Content className="topic-player-dialog" aria-describedby={undefined}>
        {playingItem && <>
          <div className="topic-player-stage">
            <Dialog.Close className="topic-player-close" aria-label="关闭播放框"><X size={18}/></Dialog.Close>
            <TopicPlayer key={playingItem.id} item={playingItem} cache={mediaCache}/>
          </div>
          <div className="topic-player-bar">
            <div className="topic-player-info">
              <Dialog.Title>{playingItem.title || playingItem.recommendations?.[0]?.text || '视频播放'}</Dialog.Title>
              <div className="topic-player-stats">
                <span>{sourceLabel(playingItem.url)}</span>
                {playingItem.sourceAuthor && <span>@{playingItem.sourceAuthor}</span>}
                {(playingItem.likesLabel || formatLikes(playingItem.likes)) && <span><Heart size={12}/>{playingItem.likesLabel || formatLikes(playingItem.likes)}</span>}
                {playingItem.publishedAt && <span>发布 {playingItem.publishedAt}</span>}
              </div>
            </div>
            <div className="topic-player-actions">
              <button type="button" onClick={() => { setPlayingId(null); setSelectedId(playingItem.id) }}><MessageSquare size={14}/>详情与评论（{playingItem.comments?.length || 0}）</button>
              <OriginalTopicLink item={playingItem}>原帖<ArrowUpRight size={14}/></OriginalTopicLink>
            </div>
          </div>
        </>}
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={Boolean(selected)} onOpenChange={open => { if (!open) { setSelectedId(null); setCommentText(''); setLinkError('') } }}>
      <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content topic-detail">
        {selected && <>
          <div className="dialog-head">
            <Dialog.Title>{selected.title || '选题详情'}</Dialog.Title>
            <Dialog.Description>{primaryOwner(selected)} · {topicCategoryLabel(selected.category)} · {sourceLabel(selected.url)} · {itemCollectedDate(selected)}</Dialog.Description>
          </div>
          <Dialog.Close className="icon-button dialog-close" aria-label="关闭选题详情"><X size={18}/></Dialog.Close>
          <OriginalTopicLink className="topic-detail-source" item={selected}><Link2 size={16}/><span>{(selected.url || '原创无外链选题').split('?xsec_token=')[0]}</span>{selected.url && <ArrowUpRight size={16}/>}</OriginalTopicLink>
          {(selected.tags?.length > 0 || selected.angle || selected.meetingDecision || selected.meetingNote) && <div className="studio-association" style={{ flexWrap: 'wrap', gap: '8px' }}>
            {selected.meetingDecision && <strong>选题会结论：{selected.meetingDecision}</strong>}
            {selected.angle && <span>切入角度：{selected.angle}</span>}
            {selected.tags?.map(t => <span key={t} className="topic-platform-chip">#{t}</span>)}
            {selected.meetingNote && <p style={{ width: '100%', margin: 0, fontSize: '13px' }}>会议备注：{selected.meetingNote}</p>}
          </div>}
          {!selected.deletedAt && (() => {
            const promotedProj = projects.find(p => p.sourceTopicId === selected.id || p.id === selected.promotedProjectId)
            return <div className="studio-association" style={{ flexWrap: 'wrap', gap: '8px' }}>
              {promotedProj ? <>
                <span>已定题立项：<strong>{promotedProj.name}</strong></span>
                <a href={'#studio/' + promotedProj.id} onClick={() => setSelectedId(null)}>打开立项项目 ↗</a>
              </> : <Button type="button" size="sm" disabled={busy} onClick={() => setPromoteDraft({
                topicId: selected.id,
                existingProjectId: '',
                name: selected.title || selected.recommendations?.[0]?.text?.slice(0, 32) || '新定题项目',
                category: categories[0],
                categories: [categories[0]],
                ownerId: user?.id || '',
                ownerIds: user?.id ? [user.id] : [],
                reviewerId: '',
                end: '',
                endPeriod: 'pm',
                meetingNote: selected.meetingNote || '',
              })}>定题立项进入排期</Button>}
              {project && (topicReferenced(topicReferences(project), selected) ? <span>项目选题已引用此链接</span> :
                <Button type="button" size="sm" disabled={busy} variant="outline" onClick={linkTopic}>{linked ? '解除当前项目关联' : `加入「${project.name}」`}</Button>)}
              {linkError && <p role="alert" className="form-error">{linkError}</p>}
            </div>
          })()}
          <h3>推荐理由 / 选题建议</h3>
          {(selected.recommendations || []).map(entry => <article className="topic-recommendation" key={entry.id}>
            <div><span className="topic-avatar" title={entry.author}>{entry.author.slice(-2)}</span>{entry.author.length > 2 && <strong>{entry.author}</strong>}<time>{itemCollectedDate({ createdAt: entry.createdAt })}</time></div>
            <p>{entry.text}</p>
          </article>)}
          <h3>团队评论（{selected.comments?.length || 0}）</h3>
          <div className="topic-comments-box">
            {(selected.comments || []).length === 0 ? <p className="topic-comments-empty">还没有团队评论，在下方说说你的想法。</p>
              : selected.comments.map(c => <article className="topic-recommendation" key={c.id}>
                <div><span className="topic-avatar" title={c.author}>{c.author.slice(-2)}</span>{c.author.length > 2 && <strong>{c.author}</strong>}<time>{itemCollectedDate({ createdAt: c.createdAt })}</time></div>
                <p>{c.text}</p>
              </article>)}
          </div>
          {!selected.deletedAt && <form className="topic-comment-form" onSubmit={submitComment}>
            <textarea rows={2} value={commentText} maxLength={2000} placeholder="写下评论… 回车发送，Shift + 回车换行"
              onChange={e => setCommentText(e.target.value)}
              onKeyDown={e => { if (isPlainEnter(e)) { e.preventDefault(); submitComment() } }}/>
            <Button size="sm" disabled={commentBusy || !commentText.trim()}><Send size={13}/>发送</Button>
          </form>}
        </>}
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={Boolean(editItem)} onOpenChange={open => { if (!open) setEditItem(null) }}>
      <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content">
        {editItem && <form className="topic-edit-form" onSubmit={submitEdit}>
          <div className="dialog-head"><Dialog.Title>编辑分类与建议</Dialog.Title><Dialog.Description>在「选题」与「参考视频」之间自由切换</Dialog.Description></div>
          <Dialog.Close className="icon-button dialog-close" aria-label="关闭编辑窗口"><X size={18}/></Dialog.Close>
          <label>内容类型
            <select value={editItem.category} onChange={e => setEditItem(prev => ({ ...prev, category: e.target.value }))}>
              <option value="参考">参考视频</option>
              <option value="选题">选题</option>
            </select>
          </label>
          <label>标题（可选）
            <input value={editItem.title} maxLength={300} onChange={e => setEditItem(prev => ({ ...prev, title: e.target.value }))}/>
          </label>
          <label>标签（顿号或逗号分隔）
            <input value={editItem.tagsText || ''} maxLength={200} placeholder="例如：实测、对比、AI编程" onChange={e => setEditItem(prev => ({ ...prev, tagsText: e.target.value }))}/>
          </label>
          <label>切入角度（可选）
            <input value={editItem.angle || ''} maxLength={300} onChange={e => setEditItem(prev => ({ ...prev, angle: e.target.value }))}/>
          </label>
          <label>选题会决定
            <select value={editItem.meetingDecision || ''} onChange={e => setEditItem(prev => ({ ...prev, meetingDecision: e.target.value }))}>
              <option value="">待上会</option>
              {options(topicDecisions)}
            </select>
          </label>
          <label>会议结论与决定理由（可选）
            <textarea rows={2} maxLength={2000} value={editItem.meetingNote || ''} onChange={e => setEditItem(prev => ({ ...prev, meetingNote: e.target.value }))} placeholder="记录为什么定题、暂缓或放弃"/>
          </label>
          {editItem.recommendation !== undefined && <label>我的推荐理由（必填）
            <textarea rows={3} required maxLength={2000} value={editItem.recommendation} onChange={e => setEditItem(prev => ({ ...prev, recommendation: e.target.value }))}/>
          </label>}
          {editReasonIssue && <p className="form-error" role="status">{editReasonIssue}</p>}
          <div className="topic-edit-actions">
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditItem(null)}>取消</Button>
            <Button type="submit" size="sm" disabled={editBusy || Boolean(editReasonIssue)}><Check size={14}/>{editBusy ? '保存中…' : '保存'}</Button>
          </div>
        </form>}
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={Boolean(promoteDraft)} onOpenChange={open => { if (!open && !busy) setPromoteDraft(null) }}>
      <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content">
        {promoteDraft && <form className="edit-form" onSubmit={async event => {
          event.preventDefault()
          if (busy) return
          setBusy(true); setProblem('')
          try {
            const response = await fetch('/api/workbench', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'topic.promote', input: promoteDraft }),
            })
            const res = await response.json()
            if (!response.ok) throw new Error(res.error || '定题立项失败')
            if (res.topics) setLibrary(res.topics)
            if (res.workspace) onWorkspaceUpdated?.(res.workspace)
            setPromoteDraft(null)
            setSelectedId(null)
            setNotice(res.created ? `已定题立项「${res.project.name}」并同步排期` : `已关联现有项目「${res.project.name}」`)
          } catch (err) { setProblem(err.message) }
          finally { setBusy(false) }
        }}>
          <div className="dialog-head"><Dialog.Title>选题会定题立项</Dialog.Title><Dialog.Description>带入定题理由、负责人、审核人和发布日。重复点击只会返回同一个项目。</Dialog.Description></div>
          <Dialog.Close className="icon-button dialog-close" aria-label="关闭"><X size={18}/></Dialog.Close>
          <label className="span-2">立项方式
            <select value={promoteDraft.existingProjectId} onChange={e => setPromoteDraft(cur => ({ ...cur, existingProjectId: e.target.value }))}>
              <option value="">＋ 新建立项并生成排期阶段</option>
              {projects.map(p => <option key={p.id} value={p.id}>关联已有项目：{p.name}（{p.month}）</option>)}
            </select>
          </label>
          {!promoteDraft.existingProjectId && <>
            <label className="span-2">项目名称<input required value={promoteDraft.name} onChange={e => setPromoteDraft(cur => ({ ...cur, name: e.target.value }))}/></label>
            <CategoryChecks value={promoteDraft.categories || (promoteDraft.category ? [promoteDraft.category] : [])} onChange={next => setPromoteDraft(cur => ({ ...cur, categories: next, category: next[0] || '' }))}/>
            <OwnerChecks legend="项目负责人" members={members} value={promoteDraft.ownerIds || (promoteDraft.ownerId ? [promoteDraft.ownerId] : [])} onChange={next => setPromoteDraft(cur => ({ ...cur, ownerIds: next, ownerId: next[0] || '' }))}/>
            <label>审核人<select value={promoteDraft.reviewerId} onChange={e => setPromoteDraft(cur => ({ ...cur, reviewerId: e.target.value }))}><OwnerOptions members={members} empty="项目负责人兼任"/></select></label>
            <div className="date-field">
              <label htmlFor="promote-topic-end">计划发布日</label>
              <div>
                <input id="promote-topic-end" type="date" value={promoteDraft.end} onChange={e => setPromoteDraft(cur => ({ ...cur, end: e.target.value }))}/>
                <select value={promoteDraft.endPeriod} onChange={e => setPromoteDraft(cur => ({ ...cur, endPeriod: e.target.value }))}>
                  <option value="am">上午</option><option value="pm">下午</option>
                </select>
              </div>
            </div>
          </>}
          <label className="span-2">定题理由 / 会议结论<textarea rows={2} value={promoteDraft.meetingNote} onChange={e => setPromoteDraft(cur => ({ ...cur, meetingNote: e.target.value }))} placeholder="记录会上拍板的核心方向和注意事项"/></label>
          <div className="form-actions span-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => setPromoteDraft(null)}>取消</Button>
            <Button disabled={busy}>{busy ? '处理中…' : '确认定题立项'}</Button>
          </div>
        </form>}
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
  </section>
}
