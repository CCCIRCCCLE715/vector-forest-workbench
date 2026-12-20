import { pageResult } from './page-data.js'
import React, { useEffect, useMemo, useState } from 'react'
import { usePageState } from './Account.jsx'
import { ArrowDown, ArrowDownUp, ArrowUp, ArrowUpRight, BarChart3, CalendarDays, ChevronRight, CircleHelp, Eye, FileVideo, Heart, Radio, RefreshCw, Search, Users } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import { accountValues, addSeparate, contentEngagement, dailyPoints, dateWithin, emptySnapshot, exactNumber, formatDay, makeRange, makeSample, metricNumber, metrics, metricSummary, platforms, sourceState } from './analytics-data.js'
import { projectWorks, workKey } from './studio-links.js'
import './analytics.css'

const tabs=[['overview','总览'],['accounts','账号数据'],['contents','内容数据']]
const periods=[7,30]
const metricIcons={ views:Eye, impressions:Radio, engagement:Heart, netFollowers:Users, published:FileVideo }
const chartMetrics=metrics.filter(item=>item.id!=='published')
const platformMap=Object.fromEntries(platforms.map(platform=>[platform.id,platform]))
const publishedLabel = item=>item.published + (item.time?' '+item.time:'')
const metricLabel = (value,approximate=false) => (approximate&&Number.isFinite(value)?'约 ':'')+metricNumber(value)

function PlatformName({ id }) {
  const platform=platformMap[id]
  return platform ? <span className="analytics-platform"><i style={{background:platform.color}}/>{platform.name}</span> : '—'
}

function Empty({ children }) {
  return <div className="analytics-empty"><BarChart3 size={21}/><p>{children}</p></div>
}

function Delta({ value }) {
  if (!Number.isFinite(value)) return <span className="analytics-muted">暂无上期对比</span>
  const Icon=value>=0?ArrowUp:ArrowDown
  return <span className={value>=0?'analytics-up':'analytics-down'}><Icon size={12}/>{Math.abs(value).toFixed(Math.abs(value)%1===0?0:1)}%</span>
}

function Metrics({ summary, totalAccounts }) {
  return <div className="analytics-kpis">
    {metrics.map(metric=>{
      const amount=summary[metric.id]
      const Icon=metricIcons[metric.id]
      return <Card key={metric.id} className="analytics-kpi">
        <div><span><Icon size={17}/>{metric.label}</span><span title={metric.description} aria-label={metric.description}><CircleHelp size={13}/></span></div>
        <strong>{metricLabel(amount.value,amount.approximate)}</strong>
        <small><Delta value={amount.comparison}/>{Number.isFinite(amount.comparison)&&' 较上期'}{amount.coverage<totalAccounts&&<span className="analytics-muted"> · {amount.coverage}/{totalAccounts} 个账号</span>}</small>
      </Card>
    })}
  </div>
}

function Trend({ points, metric, change }) {
  const [focused,setFocused]=useState(null)
  const known=points.filter(item=>Number.isFinite(item.value))
  const top=Math.max(1,...known.map(item=>item.value))
  const bottom=Math.min(0,...known.map(item=>item.value))
  const width=680, height=210, left=55, right=15, topPad=14, plotHeight=160
  const x=index=>left+(width-left-right)*index/Math.max(1,points.length-1)
  const y=value=>topPad+(top-value)*plotHeight/(top-bottom)
  const groups=points.reduce((segments,row,index)=>{
    if (!Number.isFinite(row.value)) {
      if (segments.at(-1)?.length) segments.push([])
    } else segments.at(-1).push({ ...row,index })
    return segments
  },[[]]).filter(segment=>segment.length)
  const axisDays=[...new Set([0,Math.floor((points.length-1)/3),Math.floor((points.length-1)*2/3),points.length-1])].filter(index=>index>=0)
  function focus(index) { setFocused(Number.isFinite(points[index]?.value)?index:null) }
  function pointer(event) {
    const bounds=event.currentTarget.getBoundingClientRect()
    const rx=(event.clientX-bounds.left)*width/bounds.width
    focus(Math.max(0,Math.min(points.length-1,Math.round((rx-left)/(width-left-right)*(points.length-1)))))
  }
  const point=focused===null?null:points[focused]
  const active=Number.isFinite(point?.value)?point:null
  const title=metrics.find(item=>item.id===metric).label
  return <Card className="panel analytics-panel">
    <div className="panel-head">
      <div><h2>数据趋势</h2><p>按日展示有记录的账号表现</p></div>
      <select className="analytics-select" aria-label="趋势指标" value={metric} onChange={event=>{setFocused(null);change(event.target.value)}}>
        {chartMetrics.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
    </div>
    {known.length ? <div className="analytics-trend">
      <div className="analytics-tooltip" aria-live="polite">{active?formatDay(active.day)+' · '+exactNumber(active.value)+(metric==='netFollowers'?' 人':' 次'):title}</div>
      <svg viewBox={'0 0 '+width+' '+height} role="img" aria-label={title+'每日趋势'} tabIndex="0" onPointerMove={pointer} onPointerDown={pointer} onPointerLeave={()=>setFocused(null)}
        onKeyDown={event=>{
          if (!['ArrowLeft','ArrowRight'].includes(event.key))return
          event.preventDefault()
          focus(Math.max(0,Math.min(points.length-1,(focused??0)+(event.key==='ArrowLeft'?-1:1))))
        }}>
        {[0,1,2,3,4].map(step=>{
          const value=top-(top-bottom)*step/4
          const position=y(value)
          return <g key={step}><text x={left-8} y={position+4} textAnchor="end">{metricNumber(Math.round(value))}</text><line x1={left} y1={position} x2={width-right} y2={position} className="analytics-gridline"/></g>
        })}
        {groups.map(group=>{
          const coordinates=group.map(row=>x(row.index)+','+y(row.value)).join(' ')
          return <g key={group[0].day}>
            <polygon className="analytics-area" points={x(group[0].index)+','+y(Math.max(bottom,0))+' '+coordinates+' '+x(group.at(-1).index)+','+y(Math.max(bottom,0))}/>
            <polyline className="analytics-trend-line" points={coordinates}/>
            {group.length===1&&<circle cx={x(group[0].index)} cy={y(group[0].value)} r="3" className="analytics-trend-dot"/>}
          </g>
        })}
        {axisDays.map(index=>points[index]&&<text key={points[index].day} x={x(index)} y={202} textAnchor="middle">{formatDay(points[index].day)}</text>)}
        {active&&<g><line x1={x(focused)} y1={topPad} x2={x(focused)} y2={topPad+plotHeight} className="analytics-crosshair"/>
          <circle cx={x(focused)} cy={y(active.value)} r="4.5" className="analytics-trend-dot"/>
        </g>}
      </svg>
    </div> : <Empty>当前范围没有逐日的{title}数据</Empty>}
  </Card>
}

function PlatformTotals({ snapshot, accounts, range, platform, onPlatform, sample }) {
  const rows=platforms.filter(item=>!platform||platform===item.id).map(item=>{
    const list=accounts.filter(account=>account.platform===item.id)
    return { ...item, count:list.length, views:addSeparate(list.map(account=>accountValues(snapshot,account.id,range).values.views)) }
  })
  const ceiling=Math.max(1,...rows.map(item=>item.views||0))
  return <Card className="panel analytics-panel">
    <div className="panel-head"><div><h2>平台表现</h2><p>按观看 / 阅读次数比较</p></div></div>
    <div className="analytics-platform-list">{rows.map(item=><button key={item.id} className="analytics-platform-row" onClick={()=>onPlatform(platform===item.id?'':item.id)}
      aria-label={item.name+' · '+(Number.isFinite(item.views)?exactNumber(item.views):'待接入')} aria-pressed={platform===item.id}>
      <PlatformName id={item.id}/><span className="analytics-platform-bar"><i style={{width:(100*(item.views||0)/ceiling)+'%',background:item.color}}/></span>
      <strong>{Number.isFinite(item.views)?metricNumber(item.views):item.count?'暂无统计':'待接入'}</strong>
    </button>)}</div>
    <div className="analytics-panel-foot">{sample?'以上为示例平台表现。':'点击平台可查看该平台的数据。'}</div>
  </Card>
}

function SourceCard({ snapshot, reload, refreshing }) {
  return <Card className="panel analytics-panel">
    <div className="panel-head"><div><h2>平台数据来源</h2></div>
      <Button size="sm" variant="outline" onClick={() => reload()} disabled={refreshing}><RefreshCw size={14}/>{refreshing?'读取中…':'重新读取快照'}</Button>
    </div>
    <div className="analytics-sources">
      {platforms.map(platform=>{
        const state=sourceState(snapshot,platform.id)
        return <div key={platform.id}><PlatformName id={platform.id}/><span className={'analytics-source-state'+(state==='已读取快照'?' ready':'')}>{state}</span>
          {platform.source?<a href={platform.source} target="_blank" rel="noopener noreferrer">打开后台 <ArrowUpRight size={13}/></a>:<span/>}</div>
      })}
    </div>
  </Card>
}

const contentColumns=[
  { id:'views',label:'观看 / 阅读' },
  { id:'impressions',label:'曝光' },
  { id:'engagement',label:'互动' },
  { id:'gained',label:'作品涨粉' },
]
const contentValue=(item,id)=>id==='engagement'?contentEngagement(item):item[id]

function WorkAssociation({ item, projects, owners, save }) {
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const owner=owners.get(workKey(item))
  const project=projects.find(row=>row.id===owner)
  const automatic=item.projectId || (project && !project.workflow?.workKeys?.includes(workKey(item)))
  async function change(next) {
    setBusy(true)
    setError('')
    try { await save('workflow.work',next || owner,{accountId:item.accountId,contentId:item.id,detach:!next}) }
    catch (error) { setError(error.message) }
    finally { setBusy(false) }
  }
  return <div className="studio-association">
    <span>关联项目</span>
    {automatic ? <span>{project?.name || '来源项目不可用'} · 自动关联</span> :
      <select aria-label="作品关联项目" value={owner || ''} disabled={busy} onChange={e=>change(e.target.value)}>
        <option value="">{owner ? '解除项目关联' : '选择项目'}</option>
        {projects.filter(row=>!owner || row.id===owner).map(row=><option key={row.id} value={row.id}>{row.name} · {row.month}</option>)}
      </select>}
    {project && <a href={'#studio/'+owner+'/retrospective'}>查看项目复盘 ↗</a>}
    {error && <span role="alert" className="form-error">{error}</span>}
  </div>
}

function Contents({ rows, accounts, compact=false, open, association }) {
  const [query,setQuery]=useState('')
  const [sort,setSort]=useState('views')
  const [direction,setDirection]=useState(-1)
  const [expanded,setExpanded]=useState(null)
  const accountMap=Object.fromEntries(accounts.map(row=>[row.id,row]))
  const list=rows.filter(item=>!query.trim()||item.title.toLowerCase().includes(query.trim().toLowerCase())).sort((a,b)=>{
    if (sort==='published') return direction*publishedLabel(a).localeCompare(publishedLabel(b))
    const one=contentValue(a,sort),two=contentValue(b,sort)
    if (!Number.isFinite(one)) return Number.isFinite(two)?1:0
    if (!Number.isFinite(two)) return -1
    return direction*(one-two)
  })
  function sortBy(id) {
    setDirection(id===sort?-direction:-1)
    setSort(id)
  }
  const detailFields=[['点赞','likes'],['评论','comments'],['收藏','saves'],['分享','shares'],['封面点击率','coverCtr','%'],['人均观看时长','averageWatch',' 秒'],['弹幕','danmaku']]
  return <Card className="panel analytics-panel">
    <div className="panel-head">
      <div><h2>{compact?'表现较好的作品':'内容表现'} <span className="count-tag">{list.length}</span></h2><p>筛选首发日期，指标显示作品累计表现</p></div>
      {compact ? <Button variant="outline" size="sm" onClick={open}>查看内容数据 <ChevronRight size={14}/></Button> :
        <label className="analytics-content-search"><Search size={15}/><input aria-label="搜索作品标题" value={query} onChange={event=>setQuery(event.target.value)} placeholder="搜索作品标题"/></label>}
    </div>
    {list.length ? <div className="table-scroll"><table className="analytics-content-table">
      <thead><tr><th>作品 / 账号</th><th><button onClick={()=>sortBy('published')}>首发日期 <ArrowDownUp size={12}/></button></th>
        {contentColumns.map(item=><th key={item.id} aria-sort={sort===item.id?(direction===-1?'descending':'ascending'):'none'}><button onClick={()=>sortBy(item.id)}>{item.label} {sort===item.id?(direction<0?<ArrowDown size={12}/>:<ArrowUp size={12}/>):<ArrowDownUp size={12}/>}</button></th>)}<th><span className="sr-only">操作</span></th></tr></thead>
      <tbody>{list.slice(0,compact?5:list.length).map(item=>{
        const account=accountMap[item.accountId]
        return <React.Fragment key={workKey(item)}>
          <tr><td><strong>{item.title}</strong><small><PlatformName id={account?.platform}/> {account?.name||''}{item.type?' · '+item.type:''}</small></td>
            <td className="analytics-numeric">{publishedLabel(item)}</td>
            {contentColumns.map(track=><td className="analytics-numeric" key={track.id}>{exactNumber(contentValue(item,track.id))}</td>)}
            <td><button className="text-button" aria-expanded={expanded===workKey(item)} onClick={()=>setExpanded(expanded===workKey(item)?null:workKey(item))}>{expanded===workKey(item)?'收起':'详情'}<ChevronRight size={13}/></button></td></tr>
          {expanded===workKey(item)&&<tr><td className="analytics-content-details" colSpan={7}><dl>{detailFields.map(([label,key,suffix])=><div key={key}><dt>{label}</dt><dd>{Number.isFinite(item[key])?exactNumber(item[key])+(suffix||''):'—'}</dd></div>)}</dl>
            {association && item.id && <WorkAssociation item={item} {...association}/>}
          </td></tr>}
        </React.Fragment>
      })}</tbody>
    </table></div> : <Empty>{query?'没有匹配的作品':'当前范围没有作品记录'}</Empty>}
  </Card>
}

function Accounts({ snapshot, accounts, range, filter }) {
  return <Card className="panel analytics-panel">
    <div className="panel-head"><div><h2>账号表现 <span className="count-tag">{accounts.length}</span></h2><p>粉丝总数按最近快照显示，其他指标跟随日期筛选</p></div></div>
    {accounts.length ? <div className="table-scroll"><table className="analytics-account-table">
      <thead><tr><th>账号</th><th>平台</th><th>粉丝总数</th>{metrics.map(item=><th key={item.id}>{item.short}</th>)}</tr></thead>
      <tbody>{accounts.map(account=>{
        const {values,approximate}=accountValues(snapshot,account.id,range)
        return <tr key={account.id}><td><button className="project-link" onClick={()=>filter(account.id)}>{account.name}<ChevronRight size={15}/></button></td>
          <td><PlatformName id={account.platform}/></td><td className="analytics-numeric">{metricLabel(account.followers,account.followersApproximate)}</td>
          {metrics.map(item=><td className="analytics-numeric" key={item.id}>{metricLabel(values[item.id],approximate.includes(item.id))}</td>)}
        </tr>
      })}</tbody>
    </table></div>:<Empty>当前范围暂无账号</Empty>}
  </Card>
}

const accountDetails=[['封面点击率','coverCtr','%'],['平均观看时长','averageWatch',' 秒'],['视频完播率','completion','%'],['主页访客','profileVisitors',''],['新增关注','newFollowers',''],['取消关注','lostFollowers','']]
function AccountInsights({ data, account, range }) {
  const summary=accountValues(data,account.id,range)
  const details=summary.details||account.details||{}
  return <Card className="panel analytics-panel">
    <div className="panel-head"><div><h2>{account.name} · 平台指标</h2><p>按{platformMap[account.platform]?.name}后台原有口径展示</p></div></div>
    <dl className="analytics-account-details">{accountDetails.map(([label,key,unit])=><div key={key}><dt>{label}</dt><dd>{Number.isFinite(details[key])?metricNumber(details[key])+unit:'—'}</dd></div>)}</dl>
  </Card>
}

export default function Analytics({ projects = [], stages, save }) {
  const [snapshot,setSnapshot, refreshOnShow]=usePageState('analytics',null)
  const [mode,setMode]=usePageState('analytics.mode',null)
  const [loading,setLoading]=useState(false)
  const [loadProblem,setLoadProblem]=useState('')
  const [tab,setTab]=useState('overview')
  const [period,setPeriod]=useState(7)
  const [platform,setPlatform]=useState('')
  const [account,setAccount]=useState('')
  const [metric,setMetric]=useState('views')
  const demo=useMemo(()=>makeSample(snapshot?.end||undefined),[snapshot?.end])

  async function refresh(silent = false) {
    if (!silent) setLoading(true)
    setLoadProblem('')
    try {
      const response=await fetch('/api/workbench?analytics=1')
      if (!response.ok) throw new Error('暂时无法读取本地快照')
      const data=await response.json()
      const value=pageResult('analytics', data)
      setSnapshot(value)
      setMode(previous=>previous||(value.kind==='backend'?'backend':'sample'))
    } catch (error) {
      setLoadProblem(error.message)
      setSnapshot(previous=>previous||emptySnapshot)
      setMode(previous=>previous||'sample')
    } finally { setLoading(false) }
  }

  useEffect(()=>{refreshOnShow(()=>refresh(true))},[])
  if (!mode) return <Card className="panel analytics-panel"><Empty>正在读取数据来源…</Empty></Card>
  const sample=mode==='sample'
  const data=sample?demo:snapshot||emptySnapshot
  const association=data.kind==='backend' && projects.length ? {
    projects, save, owners:new Map(projectWorks({projects,stages},data).map(row=>[workKey(row.item),row.owner])),
  } : null
  const range=makeRange(period,data.end||demo.end)
  const platformAccounts=data.accounts.filter(item=>!platform||item.platform===platform)
  const accounts=platformAccounts.filter(item=>!account||item.id===account)
  const activeAccount=account&&accounts[0]
  const ids=new Set(accounts.map(item=>item.id))
  const contents=data.contents.filter(item=>ids.has(item.accountId)&&dateWithin(item.published,range))
  const amount=metricSummary(data,accounts,range)
  const platformCoverage=new Set(data.accounts.map(item=>item.platform)).size
  function switchPlatform(id) { setPlatform(id);setAccount('') }
  function switchMode(next) { setMode(next);setPlatform('');setAccount('') }
  return <div className="analytics">
    <div className="analytics-toolbar">
      <div className="tabs analytics-page-tabs" aria-label="数据视图">
        {tabs.map(([id,label])=><button key={id} className={id===tab?'active':''} aria-pressed={id===tab} onClick={()=>setTab(id)}>{label}</button>)}
      </div>
      <div className="analytics-toolbar-tail">
        <span className={'analytics-mode-label'+(sample?' sample':'')}>{sample?'示例数据':snapshot?.kind==='backend'?'后台快照 · '+platformCoverage+'/'+platforms.length+' 平台有数据':'暂无后台快照'}</span>
        <Button size="sm" variant="outline" onClick={()=>switchMode(sample?'backend':'sample')}>{sample?'查看后台快照':'查看示例数据'}</Button>
      </div>
    </div>
    <div className="analytics-filters">
      <div className="tabs analytics-periods" aria-label="统计周期">{periods.map(days=><button key={days} className={days===period?'active':''} aria-pressed={days===period} onClick={()=>setPeriod(days)}>近 {days} 日</button>)}</div>
      <span className="analytics-dates"><CalendarDays size={15}/>{data.end?formatDay(range.from)+' – '+formatDay(range.to):'暂无统计周期'}</span>
      <select className="analytics-select" aria-label="平台筛选" value={platform} onChange={event=>switchPlatform(event.target.value)}>
        <option value="">全部平台</option>{platforms.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      <select className="analytics-select" aria-label="账号筛选" value={account} onChange={event=>setAccount(event.target.value)}>
        <option value="">全部账号</option>{platformAccounts.map(item=><option key={item.id} value={item.id}>{item.name} · {platformMap[item.platform]?.name}</option>)}
      </select>
      {!sample&&snapshot?.date&&<small className="analytics-date-source">采集于 {snapshot.date}</small>}
    </div>
    {loadProblem&&<p className="form-error" role="alert">{loadProblem}</p>}
    {!sample&&!data.accounts.length&&<Card className="panel analytics-panel"><Empty>暂无已读取的后台快照。可切换示例查看看板结构。</Empty></Card>}
    {tab==='overview'&&<>
      <Metrics summary={amount} totalAccounts={accounts.length}/>
      <div className="analytics-charts">
        <Trend points={dailyPoints(data,accounts,range,metric)} metric={metric} change={setMetric}/>
        <PlatformTotals snapshot={data} accounts={accounts} range={range} platform={platform} onPlatform={switchPlatform} sample={sample}/>
      </div>
      <Contents association={association} rows={contents} accounts={accounts} compact open={()=>setTab('contents')}/>
      <SourceCard snapshot={snapshot||emptySnapshot} reload={refresh} refreshing={loading}/>
    </>}
    {tab==='accounts'&&<>
      <Accounts snapshot={data} accounts={accounts} range={range} filter={setAccount}/>
      {activeAccount&&<AccountInsights data={data} account={activeAccount} range={range}/>}
      <SourceCard snapshot={snapshot||emptySnapshot} reload={refresh} refreshing={loading}/>
    </>}
    {tab==='contents'&&<Contents association={association} rows={contents} accounts={accounts}/>}
  </div>
}
