import { usePreventWindowFileDrop } from './FileDrop.jsx'
import './theme.css'
import './components/ui/orca.css'
import './style.css'
import { Badge as UIBadge } from './components/ui/badge.jsx'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { BrandMark, BrandWordmark } from './components/BrandMark.jsx'
import React, { Activity, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { coldResource, preparePage } from './page-data.js'
import { watchRefresh } from './background-refresh.js'
import { createRoot } from 'react-dom/client'
import * as Dialog from '@radix-ui/react-dialog'
import { BarChart3, Bell, Blocks, BookOpen, Bot, Briefcase, CalendarDays, Check, ChevronDown, ChevronRight, CircleCheck, Clapperboard, Clock, Download, FolderKanban, GitBranch, Layers3, LayoutGrid, List, ListFilter, PanelLeftClose, PanelLeftOpen, Pencil, Plus, Receipt, RefreshCw, Search, Smartphone, Sparkles, UserRound, Users, WandSparkles, X } from 'lucide-react'
import { categories, colors, dateRange, kinds, monthLabel, projectCategories, projectOwnerIds, projectStates, shortDate, stageEnd, stagePeriod, stageStart, stageStates, todayDate, reviewKinds, videoReviewLink } from './model.js'
import { Editor, ExternalLink, options, OwnerOptions, projectFieldLabels } from './editors.jsx'
import Timeline from './Timeline.jsx'
import VideoReview, { VideoDropButton } from './VideoReview.jsx'
import { CoverWorkspace } from './Creation.jsx'
import TopicLibrary from './TopicLibrary.jsx'
import ReviewWorkspace from './ReviewWorkspace.jsx'
import { AccountControl, AccountProvider, ThemeQuickToggle, useAccount } from './Account.jsx'
import Analytics from './Analytics.jsx'
import ProjectStudio from './ProjectStudio.jsx'
import { isStudioStepChange } from './studio-navigation.js'
import { latestStageVideo, stageTypesFor } from './studio-model.js'
import { runLocalPlan } from './ProjectPlans.jsx'
import { hasNativeCliBridge, setPreferredLocalCli } from './local-cli-bridge.js'
import AgentDock from './AgentDock.jsx'
import { AttendanceWorkspace, ExpensesWorkspace } from './TeamOps.jsx'
import SkillLibrary from './SkillLibrary.jsx'
import DealsBoard from './DealsBoard.jsx'
import {
  MobileNotificationButton,
  NotificationCenter,
  PersistentToastStack,
  SidebarNotificationButton,
} from './Notifications.jsx'
import {
  countUnreadNotifications,
  deriveNotifications,
  dismissAllToastNotifications,
  dismissToastNotification,
  emptyNotificationState,
  loadNotificationState,
  markAllNotificationsRead,
  markNotificationRead,
  reconcileNotificationState,
  saveNotificationState,
} from './notifications.js'

const pages = [
  ['overview', '项目总览', LayoutGrid, '按月查看项目分布、排期状态与负责人。'],
  ['studio', '项目协作', FolderKanban, '按项目交接选题、脚本、视频、封面和发布资料。'],
  ['deals', '商务排期', Briefcase, '记录客户需求、交付日期、提案与反馈，定题后关联项目。'],
  ['timeline', '排期甘特图', GitBranch, '一条时间条看总排期，菱形标出已安排的阶段。'],
  ['tasks', '任务进展', Layers3, '查看各项目阶段、执行人和完成情况。'],
  ['review', '审片中台', Clapperboard, '在线逐帧批注视频版本、核对修改清单与审核状态。'],
  ['topics', '选题中台', BookOpen, '查看团队收集的选题灵感与对标参考视频。'],
  ['cover', '封面与文案', WandSparkles, '用脚本生成封面和文案，或上传底图快速排版。'],
  ['skills', 'Skill 库', Blocks, '查找、上传和更新团队共享 Skill。'],
  ['analytics', '数据看板', BarChart3, '查看各平台的整体表现、账号增长和作品数据。'],
  ['expenses', '报销', Receipt, '提交有发票或无发票报销，随时查看报销进度。'],
  ['attendance', '请假加班', Clock, '填报加班工时与休假申请，汇总团队考勤记录。'],
]
const statusStyle = { '已排期': 'secondary', '已完成': 'secondary', '进行中': 'secondary' }
const statusTone = {
  '已完成': 'success',
  '进行中': 'info',
  '已排期': 'info',
  '暂定': 'warning',
  '已停滞': 'warning',
  '已取消': 'cancelled',
}
const emptyFilters = { owner: '', type: '', status: '', query: '' }
const projectScopedPages = new Set(['studio', 'review', 'cover', 'topics', 'analytics'])

const currentRoute = () => {
  const route = location.hash.slice(1)
  return pages.some(page => page[0] === route.split('/')[0]) ? route : 'overview'
}

function Badge({ value }) {
  return <UIBadge variant={statusStyle[value] || 'outline'} className={'status-badge ' + (statusTone[value] || '')}><i/>{value}</UIBadge>
}

function Avatar({ member }) {
  const name = member?.name || ''
  if (!name || name === '待分配') return <span className="owner"><span aria-hidden className="avatar">—</span>待分配</span>
  return <span className="owner" title={name}><span className="avatar">{name.slice(-2)}</span>{name.length > 2 && name}</span>
}

function Owners({ members }) {
  const list = (members || []).filter(Boolean)
  if (!list.length) return <Avatar member={null}/>
  if (list.length === 1) return <Avatar member={list[0]}/>
  return <span className="owners-list" title={list.map(member => member.name).join('、')}>
    {list.map(member => <Avatar key={member.id} member={member}/>)}
  </span>
}

function Stat({ icon: Icon, title, number, detail }) {
  return <Card className="stat panel"><div className="stat-label"><span className="stat-icon"><Icon size={16}/></span>{title}</div><strong>{number}</strong><small>{detail}</small></Card>
}

function TypeChart({ projects, onFilter, selection }) {
  const counts = categories.map(category => projects.filter(project => projectCategories(project).includes(category)).length)
  const total = counts.reduce((sum, count) => sum + count, 0) || 1
  let offset = 0
  return <Card className="panel chart-panel">
    <div className="panel-head"><div><h2>项目类型分布</h2><p>按归属月份统计</p></div><span className="panel-icon"><LayoutGrid size={16}/></span></div>
    <div className="type-chart">
      <div className="chart-ring" aria-label={projects.length + ' 个项目'}>
        <svg viewBox="0 0 140 140" aria-hidden>
          <circle cx="70" cy="70" r="54" stroke="var(--muted)" fill="none" strokeWidth="14"/>
          {counts.map((count, index) => {
            if (!count) return null
            const percent = count / total * 100
            const before = offset
            offset += percent
            return <circle key={index} cx="70" cy="70" r="54" pathLength="100" stroke={colors[index]} fill="none" strokeWidth="14" transform="rotate(-90 70 70)" strokeDashoffset={-before} strokeDasharray={(percent === 100 ? 100 : percent - 0.9) + ' 100'}/>
          })}
        </svg>
        <div><strong>{projects.length}</strong><small>项目总数</small></div>
      </div>
      <div className="type-legend">{categories.map((category, index) => <button key={category} className={selection === category ? 'highlight' : ''} onClick={() => onFilter(selection === category ? '' : category)}><i style={{ background: colors[index] }}/><span>{category}</span><strong>{counts[index]}</strong></button>)}</div>
    </div>
  </Card>
}

function OwnerChart({ projects, members, onFilter, selection }) {
  const owners = [...members, { id: '', name: '待分配' }].map(member => ({
    ...member,
    count: projects.filter(project => {
      const ids = projectOwnerIds(project)
      return member.id ? ids.includes(member.id) : ids.length === 0
    }).length,
  })).filter(member => member.count).sort((a, b) => b.count - a.count)
  return <Card className="panel chart-panel">
    <div className="panel-head"><div><h2>负责人分布</h2><p>按项目负责人统计</p></div><span className="panel-icon"><Users size={16}/></span></div>
    {owners.length ? <div className="owner-chart">{owners.map((member) => <button key={member.id} className={'owner-row' + (selection === (member.id || 'unassigned') ? ' highlight' : '')} onClick={() => { const id = member.id || 'unassigned'; onFilter(selection === id ? '' : id) }}>
      <Avatar member={member}/><span className="bar-track"><i style={{ width: member.count / owners[0].count * 100 + '%' }}/></span><strong>{member.count}</strong>
    </button>)}</div> : <div className="empty">当前暂无项目</div>}
  </Card>
}

function Empty({ children }) {
  return <div className="empty"><FolderKanban size={24}/><p>{children}</p></div>
}

function ProjectTable({ projects, owner, edit }) {
  const ownersOf = project => projectOwnerIds(project).map(owner).filter(Boolean)
  return <Card className="panel">
    <div className="panel-head"><div><h2>项目信息 <span className="count-tag">{projects.length}</span></h2><p>点击字段可修改，也可点名称旁的编辑图标修改整条项目信息。</p></div></div>
    {projects.length ? <>
      <div className="table-scroll desktop-only-table"><table className="project-table">
        <thead><tr>{['项目名称', '类型', '负责人', '排期', '分发平台', '状态', '文档', '备注'].map(item => <th key={item}>{item}</th>)}</tr></thead>
        <tbody>{projects.map(project => {
          const cats = projectCategories(project)
          const projectOwners = ownersOf(project)
          const cell = (field, children, title = '') => <button type="button" className="project-cell" aria-label={'编辑「' + project.name + '」的' + projectFieldLabels[field]} title={title || '编辑' + projectFieldLabels[field]} onClick={() => edit(project, field)}>{children}</button>
          return <tr key={project.id}>
            <td><div className="project-name-cell">
              <a className="project-link" href={'#studio/' + project.id}>{project.name}</a>
              <Button type="button" variant="ghost" size="icon-xs" className="icon-button project-edit-icon" onClick={() => edit(project)} aria-label={'编辑项目「' + project.name + '」'} title="编辑"><Pencil size={13}/></Button>
            </div></td>
            <td>{cell('category', <span className="project-tags">{cats.map(cat => <Badge key={cat} value={cat}/>)}</span>, cats.join('、'))}</td>
            <td>{cell('ownerId', <Owners members={projectOwners}/>, projectOwners.map(m => m.name).join('、') || '待分配')}</td>
            <td className="numeric">{cell('date', dateRange(project.start, project.end, project.startPeriod, project.endPeriod), [project.start, project.end].filter(Boolean).join(' 至 '))}</td>
            <td>{cell('platforms', <span className="platforms">{project.platforms.length ? project.platforms.map(platform => <span key={platform}>{platform}</span>) : '添加'}</span>)}</td>
            <td>{cell('status', <Badge value={project.status}/>)}</td>
            <td>{project.link ? <div className="project-document-cell"><ExternalLink href={project.link}>打开</ExternalLink>{cell('link', <Pencil size={13}/>)}</div> : cell('link', '添加')}</td>
            <td className="note">{cell('note', <span className="project-note-value">{project.note || '添加'}</span>, project.note)}</td>
          </tr>
        })}</tbody>
      </table></div>
      <div className="mobile-card-list">
        {projects.map(project => {
          const cats = projectCategories(project)
          const projectOwners = ownersOf(project)
          return <div className="mobile-data-card" key={project.id}>
            <div className="mobile-data-card-top">
              <a className="mobile-data-card-title" href={'#studio/' + project.id}>{project.name}<ChevronRight size={15}/></a>
              <Badge value={project.status}/>
            </div>
            <div className="mobile-data-card-meta">
              <span className="project-tags">{cats.map(cat => <Badge key={cat} value={cat}/>)}</span>
              <Owners members={projectOwners}/>
              <span className="numeric">{dateRange(project.start, project.end, project.startPeriod, project.endPeriod)}</span>
            </div>
            {project.platforms.length > 0 && <div className="platforms">{project.platforms.map(p => <span key={p}>{p}</span>)}</div>}
            {project.note && <p className="mobile-data-card-note">{project.note}</p>}
            <div className="mobile-data-card-foot">
              {project.link ? <ExternalLink href={project.link}>项目文档</ExternalLink> : <span/>}
              <Button type="button" variant="ghost" size="icon-xs" className="icon-button project-edit-icon" onClick={() => edit(project)} aria-label={'编辑项目「' + project.name + '」'} title="编辑"><Pencil size={14}/></Button>
            </div>
          </div>
        })}
      </div>
    </> : <Empty>当前筛选下没有项目</Empty>}
  </Card>
}

function Tasks({ projects, data, owner, edit, startNew, onUploaded }) {
  const [mode, setMode] = useState('table')
  const [status, setStatus] = useState('')
  const projectById = new Map(projects.map(project => [project.id, project]))
  const pairs = data.stages.filter(stage => projectById.has(stage.projectId)).map(stage => [stage, projectById.get(stage.projectId)])
  pairs.sort(([a, pa], [b, pb]) => projects.indexOf(pa) - projects.indexOf(pb) || kinds.indexOf(a.kind) - kinds.indexOf(b.kind))
  const visible = pairs.filter(([stage]) => !status || stage.status === status)
  return <Card className="panel task-panel">
    <div className="panel-head"><div><h2>项目阶段 <span className="count-tag">{visible.length}</span></h2><p>{pairs.filter(([stage]) => stage.status === '已完成').length} 个阶段已完成</p></div>
      <div className="panel-actions">
        <div className="select-box"><ListFilter size={15}/><select aria-label="阶段状态" value={status} onChange={event => setStatus(event.target.value)}><option value="">所有阶段状态</option>{options(stageStates)}</select><ChevronDown size={14}/></div>
        <div className="tabs"><button className={mode === 'table' ? 'active' : ''} aria-label="表格" onClick={() => setMode('table')}><List size={16}/></button><button className={mode === 'board' ? 'active' : ''} aria-label="看板" onClick={() => setMode('board')}><LayoutGrid size={16}/></button></div>
      </div>
    </div>
    {!visible.length ? <Empty>当前筛选下没有阶段</Empty> : mode === 'table' ? <>
      <div className="table-scroll desktop-only-table"><table>
        <thead><tr>{['项目', '阶段', '状态', '执行人', '排期', '资料'].map(item => <th key={item}>{item}</th>)}</tr></thead>
        <tbody>{visible.map(([stage, project], index) => <tr key={stage.id}>
          <td>{index === 0 || visible[index - 1][1].id !== project.id ? <div className="task-project">{project.name}<Button variant="ghost" size="icon-sm" className="icon-button small" aria-label={'为 ' + project.name + ' 添加阶段'} title="添加阶段" onClick={() => startNew(project)}><Plus size={14}/></Button></div> : null}</td>
          <td><button className="project-link" title={stage.name} onClick={() => edit(project, stage)}>{stage.kind}<ChevronRight size={14}/></button></td>
          <td><Badge value={stage.status}/></td>
          <td><Owners members={stage.ownerId ? [owner(stage.ownerId)] : projectOwnerIds(project).map(owner)}/></td>
          <td className="numeric">{dateRange(stageStart(stage, project), stageEnd(stage, project), stagePeriod(stage, project, true), stagePeriod(stage, project, false))}</td>
          <td>{stage.link && <ExternalLink href={stage.link}>阶段资料</ExternalLink>}
            {stage.videos?.length ? <a className="text-button" href={videoReviewLink(stage.id, stage.videos.at(-1).id)}>打开审片</a>
              : reviewKinds.includes(stage.kind) ? <VideoDropButton stage={stage} onUploaded={onUploaded} onClick={() => edit(project, stage)}/> : !stage.link && '—'}</td>
        </tr>)}</tbody>
      </table></div>
      <div className="mobile-card-list">
        {visible.map(([stage, project]) => (
          <div className="mobile-data-card" key={stage.id} onClick={() => edit(project, stage)}>
            <div className="mobile-data-card-top">
              <strong className="mobile-data-card-title">{stage.kind}</strong>
              <Badge value={stage.status}/>
            </div>
            <small className="mobile-data-card-sub">{project.name}</small>
            <div className="mobile-data-card-meta">
              <Owners members={stage.ownerId ? [owner(stage.ownerId)] : projectOwnerIds(project).map(owner)}/>
              <span className="numeric">{dateRange(stageStart(stage, project), stageEnd(stage, project), stagePeriod(stage, project, true), stagePeriod(stage, project, false))}</span>
            </div>
            {(stage.link || stage.videos?.length || reviewKinds.includes(stage.kind)) && (
              <div className="mobile-data-card-foot" onClick={e => e.stopPropagation()}>
                {stage.link ? <ExternalLink href={stage.link}>阶段资料</ExternalLink> : <span/>}
                {stage.videos?.length ? <a className="text-button" href={videoReviewLink(stage.id, stage.videos.at(-1).id)}>打开审片 →</a>
                  : reviewKinds.includes(stage.kind) ? <VideoDropButton stage={stage} onUploaded={onUploaded} onClick={() => edit(project, stage)}/> : null}
              </div>
            )}
          </div>
        ))}
      </div>
    </> : <div className="board">
      {stageStates.filter(label => !status || label === status).map(label => <div className="board-column" key={label}>
        <div className="board-heading"><Badge value={label}/><span>{visible.filter(([stage]) => stage.status === label).length}</span></div>
        {visible.filter(([stage]) => stage.status === label).map(([stage, project]) => <button key={stage.id} className="board-card" onClick={() => edit(project, stage)}><strong>{stage.kind}</strong><small>{project.name}</small><span>{shortDate(stageEnd(stage, project))}　{(stage.ownerId ? owner(stage.ownerId)?.name : projectOwnerIds(project).map(id => owner(id)?.name).filter(Boolean).join('、')) || '待分配'}</span></button>)}
      </div>)}
    </div>}
  </Card>
}

const mobilePrimaryTabs = [
  ['overview', '总览', LayoutGrid],
  ['studio', '协作', FolderKanban],
  ['review', '审片', Clapperboard],
  ['topics', '选题', BookOpen],
]
const mobileSecondaryLabels = {
  deals: '商务',
  timeline: '甘特图',
  tasks: '任务',
  cover: '封面',
  skills: 'Skill',
  analytics: '看板',
  expenses: '报销',
  attendance: '请假加班',
}

const INSTALLERS = [
  {
    key: 'android',
    title: '安卓手机独立安装包（Android APK）',
    desc: '原生壳独立应用，支持相册上传视频与报销凭证、持久保持登录与全屏手势。',
    url: '/downloads/workbench-android.apk',
    downloadName: '向量森林工作台-安卓版.apk',
    btnLabel: '下载安卓安装包 (.apk)',
  },
  {
    key: 'ios',
    title: '苹果手机独立安装包（iPhone / iPad）',
    desc: '使用 Safari 点击下载描述文件后，打开系统「设置 → 已下载描述文件 → 安装」即可生成全屏独立桌面应用。',
    url: '/downloads/workbench-ios.mobileconfig',
    downloadName: undefined,
    btnLabel: '下载苹果安装包 (.mobileconfig)',
  },
  {
    key: 'mac',
    title: 'macOS 桌面客户端（Apple / Intel 通用）',
    desc: '内置本机 ChatGPT / 反重力 / LibTV 命令行零费用桥接。',
    url: '/downloads/workbench-macos.dmg',
    downloadName: '向量森林工作台-线上团队版.dmg',
    btnLabel: '下载 Mac 客户端 (.dmg)',
  },
]

function detectDevicePlatform() {
  if (typeof navigator === 'undefined') return { target: '', isWeChat: false }
  const ua = navigator.userAgent || ''
  const isWeChat = /MicroMessenger/i.test(ua)
  const target = /Android/i.test(ua)
    ? 'android'
    : /iPhone|iPad|iPod/i.test(ua)
      ? 'ios'
      : /Macintosh|Mac OS X/i.test(ua)
        ? 'mac'
        : ''
  return { target, isWeChat }
}

function isRunningStandalone() {
  if (typeof window === 'undefined') return false
  return Boolean(
    window.WorkbenchMobileApp ||
    window.navigator?.standalone ||
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.webkit?.messageHandlers?.localCli
  )
}

function WorkspacePage({ active, children }) {
  const [content, setContent] = useState(null)
  if (active && content !== children) setContent(children)
  return content && <Activity mode={active ? 'visible' : 'hidden'}>{content}</Activity>
}

function App() {
  usePreventWindowFileDrop()
  const { user, setUser, openAccount, pages: store } = useAccount()
  const [data, setData] = useState(null)
  const [problem, setProblem] = useState('')
  const [route, setRoute] = useState(currentRoute)
  const [page, reviewStageId, reviewVideoId] = route.split('/')
  const [studioProjectId, setStudioProjectId] = useState('')
  const [month, setMonth] = useState(null)
  const [filters, setFilters] = useState(emptyFilters)
  const [editor, setEditor] = useState(null)
  const [toast, setToast] = useState(null)
  const [agentOpen, setAgentOpen] = useState(false)
  const [topicPanel, setTopicPanel] = useState(null)
  const [compactNav, setCompactNav] = useState(() => localStorage.getItem('workbench-compact-nav') === '1')
  function toggleNavigation() {
    setCompactNav(!compactNav)
    localStorage.setItem('workbench-compact-nav', compactNav ? '0' : '1')
  }
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const sheetHistoryPushed = useRef(false)
  const sheetDragY = useRef(null)
  const [installOpen, setInstallOpen] = useState(false)
  const [installPrompt, setInstallPrompt] = useState(null)
  const [installerReady, setInstallerReady] = useState({ android: null, ios: true, mac: null })
  const [standalone, setStandalone] = useState(isRunningStandalone)
  const [quickJumpOpen, setQuickJumpOpen] = useState(false)
  const [quickQuery, setQuickQuery] = useState('')
  const [agentWidth, setAgentWidth] = useState(() => {
    const saved = Number(localStorage.getItem('workbench-agent-width'))
    return Number.isFinite(saved) && saved >= 300 && saved <= 760 ? saved : 370
  })
  const [reviewContext, setReviewContext] = useState(null)
  const [reviewTarget, setReviewTarget] = useState(null)
  const [notifyOpen, setNotifyOpen] = useState(false)
  const [notifyState, setNotifyState] = useState(emptyNotificationState)
  const notifyStateRef = useRef({ userId: '', state: emptyNotificationState() })
  const writing = useRef(false)
  const lastUserIdRef = useRef(undefined)
  const search = useRef()
  const monthOnce = useRef(null)

  function getActiveNotifyState(userId) {
    if (!userId) return emptyNotificationState()
    if (notifyStateRef.current.userId !== userId) {
      const loaded = loadNotificationState(userId)
      notifyStateRef.current = { userId, state: loaded }
    }
    return notifyStateRef.current.state
  }

  function commitNotifyState(userId, nextState) {
    if (!userId) return
    notifyStateRef.current = { userId, state: nextState }
    saveNotificationState(userId, nextState)
    setNotifyState(nextState)
  }

  function updateData(next) {
    setData(current => current && current.revision > next.revision ? current : next)
  }

  async function refresh(signal, forceReplace = false) {
    const response = await fetch('/api/workbench', { signal })
    if (response.status === 401 || response.status === 403) {
      setEditor(null)
      setData(null)
      setUser(null)
      return null
    }
    if (!response.ok) throw new Error('暂时无法读取工作台')
    const next = await response.json()
    const account = next.currentAccount
    setUser(current => current?.id === account.id && current.name === account.name && current.username === account.username && current.role === account.role ? current : account)
    setData(current => {
      if (forceReplace || !current) return next
      // 若另一标签页切换了登录账号，即使 revision 未变也必须替换以刷新 canDelete 权限标记
      if (lastUserIdRef.current && account?.id && lastUserIdRef.current !== account.id) return next
      return current.revision >= next.revision ? current : next
    })
    lastUserIdRef.current = account?.id || null
    if (!monthOnce.current) {
      const current = todayDate().slice(0, 7)
      const months = [...new Set(next.projects.map(project => project.month))].sort()
      monthOnce.current = months.includes(current) ? current : months.at(-1) || current
      setMonth(monthOnce.current)
    }
    setProblem('')
    return next
  }

  const previousRoute = useRef(route)
  const positions = useMemo(() => new Map(), [store])
  const pending = useRef(null)
  const [opening, setOpening] = useState('')

  function cancelOpen() {
    pending.current?.abort()
    pending.current = null
    setOpening('')
  }

  function closeMobileSheet(fromPopState = false) {
    setMobileNavOpen(false)
    if (!fromPopState && sheetHistoryPushed.current) {
      sheetHistoryPushed.current = false
      try { history.back() } catch {}
    } else {
      sheetHistoryPushed.current = false
    }
  }

  function openMobileSheet() {
    setMobileNavOpen(true)
    if (!sheetHistoryPushed.current && typeof history !== 'undefined') {
      try {
        history.pushState({ vfMobileSheet: true }, '')
        sheetHistoryPushed.current = true
      } catch {}
    }
  }

  function showRoute(next) {
    setRoute(next)
    setEditor(null)
    if (mobileNavOpen) {
      sheetHistoryPushed.current = false
      setMobileNavOpen(false)
    }
  }

  async function navigate(next) {
    cancelOpen()
    const destination = next.split('/')[0]
    const key = user && data && coldResource(store, destination)
    if (key) {
      const controller = new AbortController()
      pending.current = controller
      setOpening(destination)
      try {
        const status = await preparePage(store, key, controller.signal)
        if (controller.signal.aborted) return
        if (status === 401) {
          setEditor(null)
          setUser(null)
          return
        }
        if (status) throw new Error('读取失败')
      } catch {
        if (!controller.signal.aborted) notify('暂时无法打开该栏目，请重新点击', true)
        return
      } finally {
        if (pending.current === controller) {
          pending.current = null
          setOpening('')
        }
      }
    }
    showRoute(next)
  }

  function followLink(event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const link = event.target.closest('a[href^="#"]')
    if (!link || link.target || link.hasAttribute('download')) return
    const next = link.hash.slice(1)
    const key = next.split('/')[0]
    if (!pages.some(item => item[0] === key)) return
    event.preventDefault()
    if (link.matches('.navitem, .mobile-app-tile, .mobile-tab')) selectNav(key)
    navigate(next)
  }

  useLayoutEffect(() => {
    const before = previousRoute.current
    previousRoute.current = route
    if (currentRoute() !== route) history.pushState(null, '', '#' + route)
    if (before !== route && !isStudioStepChange(before, route)) {
      window.scrollTo(0, positions.get(route) || 0)
    }
    const remember = () => positions.set(route, window.scrollY)
    window.addEventListener('scroll', remember, { passive: true })
    return () => window.removeEventListener('scroll', remember)
  }, [route, positions])

  useLayoutEffect(() => {
    cancelOpen()
    return () => pending.current?.abort()
  }, [store])

  useEffect(() => {
    const restoration = history.scrollRestoration
    history.scrollRestoration = 'manual'
    const changePage = () => {
      cancelOpen()
      showRoute(currentRoute())
    }
    const onPopState = () => {
      if (sheetHistoryPushed.current) {
        closeMobileSheet(true)
      }
    }
    addEventListener('hashchange', changePage)
    addEventListener('popstate', onPopState)
    return () => {
      removeEventListener('hashchange', changePage)
      removeEventListener('popstate', onPopState)
      history.scrollRestoration = restoration
    }
  }, [])

  // 手机功能抽屉打开时锁定底层页面滚动
  useEffect(() => {
    if (!mobileNavOpen || typeof document === 'undefined') return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev }
  }, [mobileNavOpen])

  useEffect(() => {
    const onKeyDown = event => {
      if (event.key === 'Escape' && mobileNavOpen) {
        closeMobileSheet()
        return
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        if (user) setAgentOpen(value => !value)
        return
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        if (['overview', 'timeline', 'tasks'].includes(page) && search.current) {
          search.current.focus()
          search.current.select?.()
        } else if (user) {
          setQuickQuery('')
          setQuickJumpOpen(open => !open)
        }
      }
    }
    const onBeforeInstall = event => {
      event.preventDefault()
      setInstallPrompt(event)
    }
    const onInstalled = () => {
      setInstallPrompt(null)
      setStandalone(true)
      setInstallOpen(false)
    }
    addEventListener('keydown', onKeyDown)
    addEventListener('beforeinstallprompt', onBeforeInstall)
    addEventListener('appinstalled', onInstalled)
    return () => {
      removeEventListener('keydown', onKeyDown)
      removeEventListener('beforeinstallprompt', onBeforeInstall)
      removeEventListener('appinstalled', onInstalled)
    }
  }, [mobileNavOpen, page, user])

  // 打开下载弹窗时自动探测各平台安装包是否已部署上架，未发布的自动置灰防止进入 404
  useEffect(() => {
    if (!installOpen) return
    const controller = new AbortController()
    for (const item of INSTALLERS) {
      fetch(item.url, { method: 'HEAD', signal: controller.signal })
        .then(res => {
          const ct = (res.headers.get('content-type') || '').toLowerCase()
          const ok = res.ok && !ct.includes('text/html') && !ct.includes('text/plain')
          setInstallerReady(prev => ({ ...prev, [item.key]: ok }))
        })
        .catch(() => {
          if (!controller.signal.aborted) setInstallerReady(prev => ({ ...prev, [item.key]: false }))
        })
    }
    return () => controller.abort()
  }, [installOpen])

  // 账号退出或切换时完整重置筛选、月份、选中项目与旧账号数据缓存，并加载当前账号通知已读/关闭状态
  useEffect(() => {
    setEditor(null)
    setNotifyOpen(false)
    if (!user) {
      notifyStateRef.current = { userId: '', state: emptyNotificationState() }
      setNotifyState(emptyNotificationState())
      lastUserIdRef.current = null
      monthOnce.current = null
      setData(null)
      setMonth(null)
      setFilters(emptyFilters)
      setStudioProjectId('')
      setAgentOpen(false)
      setReviewContext(null)
      setReviewTarget(null)
      setProblem('')
    } else if (user?.id) {
      setNotifyState(getActiveNotifyState(user.id))
      if (lastUserIdRef.current && lastUserIdRef.current !== user.id) {
        monthOnce.current = null
        setFilters(emptyFilters)
        setStudioProjectId('')
        setData(null)
      }
      if (hasNativeCliBridge()) {
        fetch('/api/workbench?agents=1')
          .then(r => r.ok ? r.json() : null)
          .then(res => {
            const def = (res?.agents || []).find(item => item.id === res?.defaultId)
            if (def) setPreferredLocalCli(def)
          })
          .catch(() => {})
      }
    }
  }, [user?.id ?? user])

  const reviewing = page === 'review'
  useEffect(() => {
    if (!user) return
    const controller = new AbortController()
    const sync = () => {
      if (writing.current) return
      refresh(controller.signal).catch(error => {
        if (error.name !== 'AbortError') setProblem(error.message)
      })
    }
    if (!data) sync()
    const stop = watchRefresh(sync, reviewing ? 3000 : 8000)
    return () => { controller.abort(); stop() }
  }, [user?.id, reviewing])

  const notifications = useMemo(
    () => (user && data ? deriveNotifications(data) : []),
    [data, user?.id]
  )
  const effectiveNotifyState = user?.id
    ? (notifyStateRef.current.userId === user.id ? notifyState : getActiveNotifyState(user.id))
    : emptyNotificationState()
  const activeToasts = useMemo(() => {
    if (!notifications.length || !effectiveNotifyState.activeToastKeys?.length) return []
    const byKey = new Map(notifications.map(item => [item.key, item]))
    return effectiveNotifyState.activeToastKeys
      .map(key => byKey.get(key))
      .filter(item => item && item.isToastValid && !item.superseded)
  }, [notifications, effectiveNotifyState.activeToastKeys])
  const unreadNotifyCount = useMemo(
    () => countUnreadNotifications(notifications, effectiveNotifyState.readKeys, user),
    [notifications, effectiveNotifyState.readKeys, user]
  )

  // 站内常驻 Toast 与通知中心对账：支持提审/退回修改/审核通过多条并行队列，已处理或撤回自动移除
  useEffect(() => {
    if (!data || !user?.id) return
    const current = getActiveNotifyState(user.id)
    const reconciled = reconcileNotificationState(current, notifications, user)
    if (reconciled.changed) {
      commitNotifyState(user.id, reconciled.state)
    }
    if (reconciled.newlyArrived.length > 0) {
      const primary = reconciled.newlyArrived[0]
      const total = reconciled.newlyArrived.length
      const title = total > 1 ? `有 ${total} 条新审片动态` : primary.title
      const body = `${primary.actorName ? primary.actorName + ' ' : ''}${primary.actionVerb}「${primary.projectName} · ${primary.stageKind}」${total > 1 ? ` 等 ${total} 条` : ''}`
      try {
        window.webkit?.messageHandlers?.notify?.postMessage({ title, body })
      } catch {}
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try { new Notification(title, { body }) } catch {}
      }
    }
  }, [data?.revision, user?.id, notifications])

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), 4500)
    return () => clearTimeout(timer)
  }, [toast])

  function notify(message, danger = false) {
    setToast({ message, danger })
  }

  async function save(action, id, input) {
    if (writing.current) throw new Error('上一项修改正在保存，请稍后重试')
    writing.current = true
    try {
      let currentRevision = data.revision
      const localPlan = hasNativeCliBridge()
      let response = await fetch('/api/workbench', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, id, input, revision: currentRevision, localPlan }),
      })
      let next = await response.json()
      if (response.status === 409 && next.code !== 'SCHEDULE_IMPACT_CONFIRM_REQUIRED') {
        const latest = await refresh()
        if (!id && latest && Number.isFinite(latest.revision)) {
          response = await fetch('/api/workbench', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, id, input, revision: latest.revision, localPlan }),
          })
          next = await response.json()
        }
      } else if (response.status === 401) {
        await refresh()
      }
      if (!response.ok) throw Object.assign(new Error(next.error || '暂时无法保存'), { code: next.code, scheduleImpact: next.scheduleImpact })
      if (next.localPlan) {
        const task = next.localPlan
        delete next.localPlan
        void runLocalPlan(task, request).catch(error => notify(error.message, true))
      }
      updateData(next)
      if (action === 'project.save' && !id && month && month !== input.month) setMonth(input.month)
      if (action === 'project.save' && !id) {
        const created = next.projects.at(-1)
        setStudioProjectId(created.id)
        if (page === 'studio') {
          const first = created.workflow?.steps?.script ? '/script' : created.workflow?.steps?.brief ? '/brief' : ''
          navigate('studio/' + created.id + first)
        }
      }
      if (action === 'project.delete') {
        if (studioProjectId === id) setStudioProjectId('')
        if (page === 'studio') navigate('studio')
      }
      const material = action === 'workflow.step' && ['topic', 'brief', 'share'].includes(input.key)
      notify({ 'project.save': '项目已保存', 'project.delete': '项目已删除', 'stage.save': '阶段已保存', 'workflow.cover': '已保存到项目', 'workflow.copyDraft': '标题和文案已同步到项目', 'workflow.work': input.detach ? '已解除作品关联' : '作品已关联项目', 'workflow.sync': '正在同步项目资料' }[action] || (material ? '已更新项目资料' : input.confirm ? '节点已确认交付' : '草稿已保存'))
      return next
    } finally {
      writing.current = false
    }
  }

  async function request(action, input) {
    const response = await fetch('/api/workbench', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, input }) })
    const result = await response.json()
    if (response.status === 401) await refresh()
    if (!response.ok) throw new Error(result.error || '操作失败，请稍后重试')
    return result
  }

  const months = useMemo(() => [...new Set([month, ...(data?.projects || []).map(project => project.month)].filter(Boolean))].sort().reverse(), [data, month])
  const projectsForMonth = useMemo(() => (data?.projects || []).filter(project => !month || project.month === month), [data, month])
  const filtered = useMemo(() => projectsForMonth.filter(project =>
    (!filters.type || projectCategories(project).includes(filters.type)) && (!filters.status || project.status === filters.status) &&
    (!filters.owner || (filters.owner === 'unassigned' ? projectOwnerIds(project).length === 0 : projectOwnerIds(project).includes(filters.owner))) &&
    (!filters.query.trim() || [project.name, project.note, ...project.platforms, ...projectCategories(project)].join(' ').toLowerCase().includes(filters.query.trim().toLowerCase()))
  ).sort((first, second) => (first.end || '9999').localeCompare(second.end || '9999')), [projectsForMonth, filters])
  const owner = id => {
    const index = data?.members.findIndex(member => member.id === id)
    return index >= 0 ? data.members[index] : null
  }
  const filter = (key, value) => setFilters(current => ({ ...current, [key]: value }))
  const editProject = (record, field) => setEditor({ type: 'project', record, field, month: month || todayDate().slice(0, 7) })
  const editStage = (project, record, date, period) => setEditor({ type: 'stage', project, record, date, period })
  const activePage = pages.find(item => item[0] === page) || pages[0]
  const planned = filtered.filter(project => project.status === '已排期').length
  const needsPlan = filtered.filter(project => ['未排期', '暂定'].includes(project.status)).length
  const finished = filtered.filter(project => project.status === '已完成').length
  const filteredBy = Object.values(filters).some(Boolean)

  // 若网址明确带了某个项目编号但该项目已删除/不存在，明确提示不存在，不再静默落到第一个项目防改错
  const explicitStudioMissing = Boolean(page === 'studio' && reviewStageId && data && !data.projects.some(p => p.id === reviewStageId))
  const selectedStudio = explicitStudioMissing
    ? null
    : (data?.projects.find(project => project.id === (reviewStageId || studioProjectId)) || projectsForMonth[0] || data?.projects[0])
  const selectedCoverId = reviewStageId === '~' ? '' : reviewStageId || studioProjectId
  const pendingReviewCount = useMemo(() => (data?.stages || []).reduce((sum, st) =>
    sum + (st.videos || []).filter(v => v.review?.status === 'submitted').length, 0), [data?.stages])
  const isSecondaryMobilePage = !mobilePrimaryTabs.some(([key]) => key === page)
  const sections = [['协作', ['overview', 'studio', 'deals', 'timeline', 'tasks']], ['内容工具', ['review', 'topics', 'cover', 'skills']], ['复盘', ['analytics']], ['行政', ['expenses', 'attendance']]]

  function selectProject(id, tab) {
    setStudioProjectId(id)
    navigate(tab + (id ? '/' + id : tab === 'cover' ? '/~' : ''))
  }

  function selectStudioStep(key) {
    if (!selectedStudio) return
    navigate('studio/' + selectedStudio.id + '/' + key)
  }

  function triggerInstall() {
    closeMobileSheet()
    setInstallOpen(true)
  }

  function openNotificationTarget(item) {
    if (!item || !user?.id) return
    commitNotifyState(user.id, markNotificationRead(getActiveNotifyState(user.id), item.key))
    setNotifyOpen(false)
    closeMobileSheet()
    const liveStage = data?.stages?.find(entry => entry.id === item.stageId)
    const hasLiveVideo = Boolean(liveStage?.videos?.some(entry => entry.id === item.videoId))
    if (hasLiveVideo) {
      setStudioProjectId(item.projectId)
      setReviewTarget({ projectId: item.projectId, stageId: item.stageId, videoId: item.videoId })
      navigate('review')
      return
    }
    if (data?.projects?.some(entry => entry.id === item.projectId)) {
      setStudioProjectId(item.projectId)
      const step = stageTypesFor('aroll').includes(item.stageKind)
        ? '/aroll'
        : stageTypesFor('fine').includes(item.stageKind)
          ? '/fine'
          : ''
      navigate('studio/' + item.projectId + step)
      return
    }
    navigate('review')
  }

  function openNotificationStudio(item) {
    if (!item || !user?.id) return
    commitNotifyState(user.id, markNotificationRead(getActiveNotifyState(user.id), item.key))
    setNotifyOpen(false)
    closeMobileSheet()
    if (data?.projects?.some(entry => entry.id === item.projectId)) {
      setStudioProjectId(item.projectId)
      const step = stageTypesFor('aroll').includes(item.stageKind)
        ? '/aroll'
        : stageTypesFor('fine').includes(item.stageKind)
          ? '/fine'
          : ''
      navigate('studio/' + item.projectId + step)
    }
  }

  async function confirmNativeInstall() {
    if (!installPrompt) return
    installPrompt.prompt()
    const choice = await installPrompt.userChoice.catch(() => null)
    if (choice?.outcome === 'accepted') {
      setInstallPrompt(null)
      setInstallOpen(false)
    }
  }

  const contextId = {
    studio: selectedStudio?.id,
    review: reviewContext?.projectId,
    cover: selectedCoverId,
    topics: reviewStageId,
    analytics: reviewStageId,
  }[page]

  function navHref(key) {
    if (page === key) return '#' + route
    if (contextId && key === 'studio' && page !== 'studio') {
      const step = page === 'review'
        ? ['aroll', 'fine'].find(id => stageTypesFor(id).includes(reviewContext?.stageKind))
        : { cover: 'cover', topics: 'topic', analytics: 'retrospective' }[page]
      return '#studio/' + contextId + (step ? '/' + step : '')
    }
    if (contextId && ['cover', 'topics', 'analytics'].includes(key)) return '#' + key + '/' + contextId
    return '#' + key
  }

  function selectNav(key) {
    if (page === 'review' || !contextId || key !== 'review') return
    if (page !== 'studio' || !['aroll', 'fine'].includes(reviewVideoId)) {
      setReviewTarget({ projectId: contextId })
      return
    }
    const stages = data.stages.filter(item => item.projectId === contextId)
    const step = reviewVideoId
    const latest = latestStageVideo(stages, step)
    const stage = latest?.stage || stages.find(item => stageTypesFor(step).includes(item.kind))
    setReviewTarget({ projectId: contextId, stageId: stage?.id, videoId: latest?.video.id })
  }

  let standaloneReview = null
  let standaloneReviewInfo = null
  if (page === 'review' && reviewStageId && data && user) {
    const stage = data.stages.find(item => item.id === reviewStageId)
    const video = stage?.videos?.find(item => item.id === reviewVideoId)
    const project = stage && data.projects.find(item => item.id === stage.projectId)
    if (stage && video && project) {
      standaloneReviewInfo = {
        projectId: project.id,
        projectName: project.name,
        stageId: stage.id,
        stageKind: stage.kind,
        videoId: video.id,
        videoName: video.name,
      }
    }
    standaloneReview = stage && video && project
      ? <><VideoReview key={video.id} stage={stage} project={project} video={video}
          reworkOwner={owner(video.review?.rework?.ownerId)?.name} refreshAuth={refresh} onReviewUpdated={updateData}/><AccountControl floating/></>
      : <div className="standalone-missing"><Card className="standalone-missing-card"><h1>找不到这版视频</h1><Button asChild><a href="#review">返回审片中台</a></Button></Card></div>
  }

  const activeReviewCtx = standaloneReviewInfo || reviewContext
  const activeContextProject = page === 'review'
    ? (activeReviewCtx?.projectId ? { id: activeReviewCtx.projectId, name: activeReviewCtx.projectName } : null)
    : page === 'studio'
      ? (selectedStudio ? { id: selectedStudio.id, name: selectedStudio.name } : null)
      : projectScopedPages.has(page) && contextId
        ? data?.projects.find(p => p.id === contextId) || null
        : null

  // 仅在真正与单项目关联的栏目传递 projectId，报销/请假/Skill 库等无关页面不再误传默认项目
  const agentContext = {
    page,
    pageTitle: activePage[1],
    projectId: activeContextProject?.id || '',
    projectName: activeContextProject?.name || '',
    ...(page === 'review' && activeReviewCtx ? {
      stageId: activeReviewCtx.stageId,
      stageKind: activeReviewCtx.stageKind,
      videoId: activeReviewCtx.videoId,
      videoName: activeReviewCtx.videoName,
    } : {}),
    summary: [
      activePage[1],
      activeContextProject?.name ? `项目「${activeContextProject.name}」` : '',
      page === 'review' && activeReviewCtx?.videoName ? `视频「${activeReviewCtx.videoName}」` : '',
      month && ['overview', 'timeline', 'tasks'].includes(page) ? `月份 ${month}` : '',
    ].filter(Boolean).join(' · '),
  }

  function changeAgentWidth(nextWidth) {
    const max = Math.max(360, Math.min(760, Math.floor(window.innerWidth * 0.5)))
    const clamped = Math.max(300, Math.min(max, Math.round(nextWidth)))
    setAgentWidth(clamped)
    localStorage.setItem('workbench-agent-width', String(clamped))
  }

  const showNewProject = ['studio', 'overview', 'timeline', 'tasks'].includes(page) && (page !== 'studio' || selectedStudio || explicitStudioMissing)
  const navAction = compactNav ? '展开导航' : '收起导航'
  const deviceInfo = useMemo(detectDevicePlatform, [])
  const orderedInstallers = useMemo(() => {
    if (!deviceInfo.target) return INSTALLERS
    return [...INSTALLERS].sort((a, b) => (a.key === deviceInfo.target ? -1 : b.key === deviceInfo.target ? 1 : 0))
  }, [deviceInfo.target])

  const breadcrumbExtra = page === 'studio' && selectedStudio?.name
    ? selectedStudio.name
    : page === 'review' && activeReviewCtx?.projectName
      ? `${activeReviewCtx.projectName}${activeReviewCtx.stageKind ? ' · ' + activeReviewCtx.stageKind : ''}`
      : ''

  const quickPages = useMemo(() => {
    const q = quickQuery.trim().toLowerCase()
    return pages.filter(([, label, , desc]) => !q || `${label} ${desc}`.toLowerCase().includes(q))
  }, [quickQuery])

  const quickProjects = useMemo(() => {
    const q = quickQuery.trim().toLowerCase()
    return (data?.projects || [])
      .filter(p => !q || `${p.name} ${p.month} ${p.status}`.toLowerCase().includes(q))
      .slice(0, 8)
  }, [data?.projects, quickQuery])

  const workspace = <div onClick={followLink} className={'workspace' + (compactNav ? ' is-compact' : '') + (agentOpen && user ? ' has-agent-dock' : '') + (mobileNavOpen ? ' is-mobile-nav-open' : '')}
    style={standaloneReview ? { display: 'none' } : agentOpen && user ? { '--agent-dock-width': agentWidth + 'px' } : undefined} key={user?.id || 'guest'}>
    <aside className="sidebar" id="workspace-navigation">
      <div className="sidebar-head">
        <a className="brand" href="#overview" aria-label="向量森林 · 返回总览" title={compactNav ? '向量森林 · 返回总览' : undefined}>
          <span className="brand-mark"><BrandMark size={28}/></span>
          <BrandWordmark height={17}/>
        </a>
        <button type="button" className="nav-toggle" aria-expanded={!compactNav} aria-controls="workspace-navigation" aria-label={navAction} title={navAction} onClick={toggleNavigation}>
          {compactNav ? <PanelLeftOpen size={17}/> : <PanelLeftClose size={17}/>}
        </button>
      </div>
      <nav aria-label="工作台">
        {sections.map(([section, keys]) => <React.Fragment key={section}>
          <span className="studio-nav-group">{section}</span>
          {pages.filter(([key]) => keys.includes(key)).map(([key, label, Icon]) => <a key={key}
            href={navHref(key)} aria-busy={opening === key || undefined} title={compactNav ? label : undefined} aria-label={label}
            aria-current={page === key ? 'page' : undefined} className={'navitem' + (page === key ? ' active' : '')}>
            <Icon size={17}/><span>{label}</span>
            {key === 'review' && pendingReviewCount > 0 && <em className="nav-badge">{pendingReviewCount}</em>}
          </a>)}
        </React.Fragment>)}
      </nav>
      {user && (
        <SidebarNotificationButton
          unreadCount={unreadNotifyCount}
          open={notifyOpen}
          compact={compactNav}
          onClick={() => setNotifyOpen(value => !value)}
        />
      )}
      {!standalone && <button type="button" className="sidebar-download-entry" aria-label="下载客户端" title="下载客户端" onClick={triggerInstall}>
        <Smartphone size={16}/><span>下载客户端</span>
      </button>}
      <AccountControl compact={compactNav}/>
    </aside>
    <div className="main">
      <div className="topbar">
        <div className="topbar-lead">
          <a href="#overview" className="mobile-app-brand" aria-label="返回项目总览"><BrandMark size={26}/></a>
          <div className="breadcrumbs">
            <h1 title={activePage[3] || undefined}>{activePage[1]}</h1>
            {breadcrumbExtra
              ? <span className="breadcrumb-trail"><ChevronRight size={14}/><span>{breadcrumbExtra}</span></span>
              : activePage[3] && <span className="breadcrumb-subtitle">· {activePage[3]}</span>}
          </div>
        </div>
        <div className="topbar-actions">
          {user && data && problem && (
            <button type="button" className="topbar-sync-warn" onClick={() => refresh().catch(err => setProblem(err.message))} title={problem}>
              <RefreshCw size={12}/><span>同步异常 · 重试</span>
            </button>
          )}
          <ThemeQuickToggle/>
          {user && (
            <MobileNotificationButton
              unreadCount={unreadNotifyCount}
              open={notifyOpen}
              onClick={() => setNotifyOpen(value => !value)}
            />
          )}
          {user && (
            <Button aria-pressed={agentOpen} variant={agentOpen ? 'secondary' : 'ghost'} size="sm" className="topbar-agent-btn"
              onClick={() => setAgentOpen(value => !value)} aria-label="AI 助手" title="打开 AI 助手 (⌘⇧K)">
              <Bot size={16}/><span>AI 助手</span>
            </Button>
          )}
          {showNewProject && <Button size="sm" className="topbar-new-btn" onClick={() => editProject()} disabled={!data || !user}><Plus size={15}/><span className="hide-text-xs">新建项目</span><span className="show-text-xs">新建</span></Button>}
          <button type="button" className="mobile-account-pill" onClick={openAccount} aria-label={user ? `账号：${user.name}` : '登录账号'}>
            {user ? <span className="mobile-account-avatar">{user.name.slice(-2)}</span> : <UserRound size={16}/>}
          </button>
        </div>
        {opening && <div className="topbar-loading-bar" role="progressbar" aria-label="正在加载栏目数据"/>}
      </div>
      <main className={'content' + (page === 'review' ? ' is-review-page' : '')}>
        {user === undefined ? <Card className="panel empty">正在确认登录状态…</Card>
        : user === null ? <Card className="panel account-welcome"><h2>登录后开始协作</h2><p>你的选题、修改意见和操作记录会自动保留姓名与账号，手机与电脑端同时在线同步。</p><div className="account-welcome-actions"><Button onClick={openAccount}>登录账号</Button>{!standalone && <Button variant="outline" onClick={triggerInstall}><Download size={15}/>下载客户端</Button>}</div></Card>
        : data ? <>
          <WorkspacePage active={page === 'review' && !standaloneReview}>
            <ReviewWorkspace projects={data.projects} stages={data.stages} members={data.members} refreshAuth={refresh} onUpdated={updateData} save={save} request={request} newProject={() => editProject()} editStage={editStage} onContextChange={setReviewContext} initialTarget={reviewTarget} onTargetConsumed={() => setReviewTarget(null)} refreshProblem={problem}/>
          </WorkspacePage>
          <WorkspacePage active={page === 'studio'}>
            {explicitStudioMissing ? (
              <Card className="panel empty">
                <FolderKanban size={28}/>
                <strong>找不到这个项目</strong>
                <p>该链接对应的项目可能已被删除，或项目编号有误。为避免误改其他项目，未自动跳转。</p>
                <div className="account-welcome-actions">
                  <Button size="sm" variant="outline" onClick={() => navigate('overview')}>返回项目总览</Button>
                  {data.projects[0] && <Button size="sm" onClick={() => selectProject(data.projects[0].id, 'studio')}>打开现有项目</Button>}
                </div>
              </Card>
            ) : (
              <ProjectStudio project={selectedStudio} projects={data.projects} stages={data.stages} members={data.members}
                stepKey={reviewVideoId} onProject={id => selectProject(id, 'studio')} onStep={selectStudioStep}
                editProject={editProject} request={request} save={save} newProject={() => editProject()}/>
            )}
          </WorkspacePage>
          <WorkspacePage active={page === 'deals'}>
            <DealsBoard projects={data.projects} members={data.members} onWorkspaceUpdated={updateData} refreshAuth={refresh}/>
          </WorkspacePage>
          <WorkspacePage active={page === 'topics'}>
            <TopicLibrary onPanel={setTopicPanel} projects={data.projects} onProjectChange={id => selectProject(id, 'topics')} project={data.projects.find(item => item.id === reviewStageId)} members={data.members} refreshAuth={refresh} onWorkspaceUpdated={updateData}/>
          </WorkspacePage>
          <WorkspacePage active={page === 'cover'}>
            <CoverWorkspace projects={data.projects} refreshAuth={refresh}
              workspaceProjectId={selectedCoverId} workflow={data.projects.find(project => project.id === selectedCoverId)?.workflow}
              onProjectChange={id => selectProject(id, 'cover')} onCopyDraft={(id, output) => save('workflow.copyDraft', id, output)}
              onSaveOutput={(id, artifacts) => save('workflow.cover', id, artifacts)}/>
          </WorkspacePage>
          <WorkspacePage active={page === 'skills'}>
            <SkillLibrary refreshAuth={refresh}/>
          </WorkspacePage>
          <WorkspacePage active={page === 'analytics'}>
            <Analytics projectId={reviewStageId || ''} projects={data.projects} stages={data.stages} save={save}/>
          </WorkspacePage>
          <WorkspacePage active={page === 'expenses'}>
            <ExpensesWorkspace members={data.members} refreshAuth={refresh}/>
          </WorkspacePage>
          <WorkspacePage active={page === 'attendance'}>
            <AttendanceWorkspace members={data.members} refreshAuth={refresh}/>
          </WorkspacePage>
          {['overview', 'timeline', 'tasks'].includes(page) &&
            <div className="toolbar">
              <div className="select-box month-select"><CalendarDays size={15}/><select aria-label="月度筛选" value={month || ''} onChange={event => setMonth(event.target.value)}><option value="">全部月度</option>{months.map(item => <option key={item} value={item}>{monthLabel(item)}</option>)}</select><ChevronDown size={14}/></div>
              <div className="filter-divider"/>
              <label className="select-box"><Users size={15}/><select aria-label="负责人筛选" value={filters.owner} onChange={event => filter('owner', event.target.value)}><OwnerOptions members={data.members} empty="全部负责人"/><option value="unassigned">待分配</option></select><ChevronDown size={14}/></label>
              <label className="select-box hide-icon-mobile"><LayoutGrid size={15}/><select aria-label="类型筛选" value={filters.type} onChange={event => filter('type', event.target.value)}><option value="">全部类型</option>{options(categories)}</select><ChevronDown size={14}/></label>
              <label className="select-box hide-icon-mobile"><ListFilter size={15}/><select aria-label="项目状态筛选" value={filters.status} onChange={event => filter('status', event.target.value)}><option value="">全部状态</option>{options(projectStates)}</select><ChevronDown size={14}/></label>
              {filteredBy && <Button variant="ghost" size="icon-sm" className="icon-button clear-button" aria-label="清空筛选" onClick={() => setFilters(emptyFilters)}><X size={15}/></Button>}
              <label className="search"><Search size={15}/><input ref={search} aria-label="搜索项目" placeholder="搜索项目…" value={filters.query} onChange={event => filter('query', event.target.value)}/><kbd>⌘ K</kbd></label>
            </div>}
          <WorkspacePage active={page === 'overview'}>
            <>
              <div className="stats">
                <Stat title="项目总数" icon={FolderKanban} number={filtered.length} detail={month ? monthLabel(month) : '全部月度'}/>
                <Stat title="已排期" icon={CalendarDays} number={planned} detail="排期已确认"/>
                <Stat title="待确认排期" icon={ListFilter} number={needsPlan} detail="未排期及暂定"/>
                <Stat title="已完成" icon={CircleCheck} number={finished} detail="项目已完成"/>
              </div>
              <div className="charts">
                <TypeChart projects={filtered} selection={filters.type} onFilter={value => filter('type', value)}/>
                <OwnerChart projects={filtered} members={data.members} selection={filters.owner} onFilter={value => filter('owner', value)}/>
              </div>
              <ProjectTable projects={filtered} owner={owner} edit={editProject}/>
            </>
          </WorkspacePage>
          <WorkspacePage active={page === 'timeline'}>
            <Timeline data={data} projects={filtered} month={month} owner={owner} editProject={editProject} editStage={editStage} save={save} notify={notify}/>
          </WorkspacePage>
          <WorkspacePage active={page === 'tasks'}>
            <Tasks onUploaded={updateData} data={data} projects={filtered} owner={owner} edit={editStage} startNew={editStage}/>
          </WorkspacePage>
        </> : <Card className="panel empty">{problem ? <><p>{problem}</p><Button variant="outline" onClick={() => refresh().catch(error => setProblem(error.message))}>重新读取</Button></> : '正在读取项目…'}</Card>}
      </main>
    </div>

    <div className={'mobile-sheet-backdrop' + (mobileNavOpen ? ' is-open' : '')} aria-hidden={!mobileNavOpen} onClick={() => closeMobileSheet()}/>
    <section
      className={'mobile-app-sheet' + (mobileNavOpen ? ' is-open' : '')}
      aria-label="全部功能面板"
      aria-hidden={!mobileNavOpen}
      inert={!mobileNavOpen ? '' : undefined}
    >
      <div
        className="mobile-sheet-drag-zone"
        onTouchStart={e => { sheetDragY.current = e.touches?.[0]?.clientY ?? null }}
        onTouchEnd={e => {
          const startY = sheetDragY.current
          sheetDragY.current = null
          const endY = e.changedTouches?.[0]?.clientY ?? null
          if (startY != null && endY != null && endY - startY > 52) closeMobileSheet()
        }}
      >
        <div className="mobile-sheet-grabber" aria-hidden="true"/>
        <div className="mobile-sheet-head">
          <strong>工作台全部功能</strong>
          <button type="button" className="icon-button" aria-label="收起面板" onClick={() => closeMobileSheet()}><X size={18}/></button>
        </div>
      </div>
      <div className="mobile-sheet-sections">
        {sections.map(([sectionName, keys]) => (
          <div className="mobile-sheet-section" key={sectionName}>
            <span className="mobile-sheet-section-title">{sectionName}</span>
            <div className="mobile-sheet-grid">
              {pages.filter(([key]) => keys.includes(key)).map(([key, label, Icon]) => (
                <a key={key} href={navHref(key)} aria-busy={opening === key || undefined}
                  className={'mobile-app-tile' + (page === key ? ' active' : '')}>
                  <span className="mobile-app-tile-icon">
                    <Icon size={20}/>
                    {key === 'review' && pendingReviewCount > 0 && <em>{pendingReviewCount}</em>}
                  </span>
                  <span>{label}</span>
                </a>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="mobile-sheet-foot">
        <button type="button" className="mobile-sheet-action" onClick={() => { closeMobileSheet(); openAccount() }}>
          <span className="mobile-account-avatar">{user ? user.name.slice(-2) : <UserRound size={15}/>}</span>
          <span>{user ? `${user.name} · 账号与记录` : '登录账号'}</span>
        </button>
        {user && (
          <button type="button" className="mobile-sheet-action" onClick={() => { closeMobileSheet(); setNotifyOpen(true) }}>
            <Bell size={15}/>
            <span>通知中心{unreadNotifyCount > 0 ? ` (${unreadNotifyCount})` : ''}</span>
          </button>
        )}
        {user && (
          <button type="button" className="mobile-sheet-action" onClick={() => { closeMobileSheet(); setAgentOpen(true) }}>
            <Bot size={15}/><span>AI 助手</span>
          </button>
        )}
        {!standalone && <button type="button" className="mobile-sheet-action is-outline" onClick={triggerInstall}>
          <Download size={15}/><span>下载独立客户端</span>
        </button>}
      </div>
    </section>

    <nav className="mobile-bottom-nav" aria-label="手机快捷导航">
      {mobilePrimaryTabs.map(([key, label, Icon]) => (
        <a key={key} href={navHref(key)} aria-current={page === key ? 'page' : undefined}
          className={'mobile-tab' + (page === key ? ' active' : '')}
          aria-busy={opening === key || undefined}>
          <span className="mobile-tab-icon">
            <Icon size={20}/>
            {key === 'review' && pendingReviewCount > 0 && <em className="mobile-tab-badge">{pendingReviewCount}</em>}
          </span>
          <span>{label}</span>
        </a>
      ))}
      <button type="button" className={'mobile-tab' + (mobileNavOpen || isSecondaryMobilePage ? ' active' : '')}
        aria-expanded={mobileNavOpen} onClick={() => mobileNavOpen ? closeMobileSheet() : openMobileSheet()}>
        <span className="mobile-tab-icon"><Layers3 size={20}/></span>
        <span>{isSecondaryMobilePage ? (mobileSecondaryLabels[page] || '工作台') : '工作台'}</span>
      </button>
    </nav>

    {editor && data && user && <Editor editor={editor} data={data} close={() => setEditor(null)} save={save} onUploaded={setData}/>}
    {user && <AgentDock topicPanel={page === 'topics' ? topicPanel : null} open={agentOpen} width={agentWidth} onResize={changeAgentWidth} onClose={() => setAgentOpen(false)} context={agentContext} request={request} onDataChanged={refresh}/>}

    <Dialog.Root open={quickJumpOpen} onOpenChange={setQuickJumpOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content quick-jump-dialog" aria-describedby={undefined}>
          <Dialog.Title className="sr-only">快速跳转栏目或项目</Dialog.Title>
          <div className="quick-jump-search">
            <Search size={15}/>
            <input autoFocus value={quickQuery} onChange={e => setQuickQuery(e.target.value)} placeholder="搜索工作台栏目或项目名称…"/>
            <kbd>Esc</kbd>
          </div>
          <div className="quick-jump-list">
            {quickPages.length > 0 && <>
              <span className="quick-jump-group">工作台栏目</span>
              {quickPages.map(([key, label, Icon]) => (
                <button key={key} type="button" className="quick-jump-item" onClick={() => { setQuickJumpOpen(false); navigate(navHref(key).slice(1)) }}>
                  <Icon size={15}/><span>{label}</span>{page === key && <small>当前</small>}
                </button>
              ))}
            </>}
            {quickProjects.length > 0 && <>
              <span className="quick-jump-group">直接进入项目协作</span>
              {quickProjects.map(proj => (
                <button key={proj.id} type="button" className="quick-jump-item" onClick={() => { setQuickJumpOpen(false); selectProject(proj.id, 'studio') }}>
                  <FolderKanban size={15}/><span>{proj.name}</span><small>{proj.month} · {proj.status}</small>
                </button>
              ))}
            </>}
            {!quickPages.length && !quickProjects.length && <p className="account-log-empty">没有匹配的栏目或项目</p>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={installOpen} onOpenChange={setInstallOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content install-guide-dialog">
          <div className="dialog-head">
            <Dialog.Title>下载「向量森林」独立客户端</Dialog.Title>
            <Dialog.Description>支持手机端与电脑端独立安装，数据实时同步，同一账号可多设备同时在线。</Dialog.Description>
          </div>
          <Dialog.Close className="icon-button dialog-close" aria-label="关闭安装窗口"><X size={16}/></Dialog.Close>
          {deviceInfo.isWeChat && (
            <div className="install-wechat-tip">
              检测到当前在微信内置浏览器中打开：请点击右上角 <strong>「··· → 在默认浏览器中打开」</strong> 以直接下载安装独立客户端。
            </div>
          )}
          <div className="install-guide-steps">
            {installPrompt && (
              <div className="install-guide-card is-recommended">
                <div className="install-card-head">
                  <strong>直接安装到当前设备桌面</strong>
                  <span className="install-rec-pill">一键安装</span>
                </div>
                <p className="install-card-desc">无需下载安装包，直接通过当前浏览器生成独立全屏应用图标。</p>
                <Button size="sm" onClick={confirmNativeInstall}><Sparkles size={15}/>立即安装桌面应用</Button>
              </div>
            )}
            {orderedInstallers.map(item => {
              const isRec = deviceInfo.target === item.key
              const available = installerReady[item.key] !== false
              const checking = installerReady[item.key] === null
              return (
                <div key={item.key} className={'install-guide-card' + (isRec && available ? ' is-recommended' : '')}>
                  <div className="install-card-head">
                    <strong>{item.title}</strong>
                    {!available ? <span className="install-unavail-pill">暂未上架</span>
                      : isRec ? <span className="install-rec-pill">推荐当前设备</span> : null}
                  </div>
                  <p className="install-card-desc">{item.desc}</p>
                  {available ? (
                    <Button asChild size="sm" variant={isRec ? 'default' : 'outline'}>
                      <a href={item.url} download={item.downloadName}><Download size={15}/>{checking ? '正在检查安装包…' : item.btnLabel}</a>
                    </Button>
                  ) : (
                    <Button size="sm" variant="outline" disabled><Download size={15}/>当前服务器暂未发布该安装包</Button>
                  )}
                </div>
              )
            })}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    {user && (
      <NotificationCenter
        open={notifyOpen}
        onOpenChange={setNotifyOpen}
        compact={compactNav}
        notifications={notifications}
        readKeys={effectiveNotifyState.readKeys}
        currentUser={user}
        onOpenItem={openNotificationTarget}
        onOpenStudio={openNotificationStudio}
        onMarkRead={key => commitNotifyState(user.id, markNotificationRead(getActiveNotifyState(user.id), key))}
        onMarkAllRead={() => commitNotifyState(user.id, markAllNotificationsRead(getActiveNotifyState(user.id), notifications))}
      />
    )}

    {user && !standaloneReview && (
      <PersistentToastStack
        items={activeToasts}
        onOpenItem={openNotificationTarget}
        onDismiss={key => commitNotifyState(user.id, dismissToastNotification(getActiveNotifyState(user.id), key))}
        onDismissAll={keys => commitNotifyState(user.id, dismissAllToastNotifications(getActiveNotifyState(user.id), keys))}
      />
    )}

    {toast && <div className={'toast' + (toast.danger ? ' alert' : '')} role="status">{toast.danger ? <X size={16}/> : <Check size={16}/>} {toast.message}</div>}
  </div>
  return <>{workspace}{standaloneReview}</>
}

createRoot(document.querySelector('#root')).render(<AccountProvider><App/></AccountProvider>)
