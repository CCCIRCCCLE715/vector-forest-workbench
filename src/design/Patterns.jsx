import React, { useState } from 'react'
import { CalendarDays, Check, ChevronLeft, ChevronRight, Circle, Film, ListFilter, Pencil, Plus, RotateCcw, Search, Send } from 'lucide-react'
import { Button } from '../components/ui/button.jsx'
import { Badge } from '../components/ui/badge.jsx'
import { Input, Modal, Select, Textarea } from '../components/ui/controls.jsx'
import './patterns.css'

const projects = [
  { id: 1, name: '森林影像计划', owner: '小林', stage: '审片', date: '2026-12-24', start: 0 },
  { id: 2, name: '一镜到底拍摄指南', owner: '黄白', stage: '剪辑', date: '2026-12-25', start: 1 },
  { id: 3, name: '冬日光影实验', owner: '小陈', stage: '脚本', date: '2026-12-27', start: 4 },
  { id: 4, name: '创作者的桌面', owner: '小林', stage: '已发布', date: '2026-12-22', start: 0 },
]
const stages = ['脚本','剪辑','审片','已发布']
const stageOptions = stages.map(stage => <option key={stage}>{stage}</option>)

export function Projects() {
  const [rows, setRows] = useState(projects)
  const [query, setQuery] = useState('')
  const [stage, setStage] = useState('')
  const [draft, setDraft] = useState(null)
  const filtered = rows.filter(row => (!stage || stage === row.stage) &&
    [row.name,row.owner].some(value => value.toLowerCase().includes(query.trim().toLowerCase())))
  const change = key => e => setDraft({...draft,[key]:e.target.value})
  const reset = () => { setQuery(''); setStage('') }
  function save(e) {
    e.preventDefault()
    const item = { ...draft, name: draft.name.trim(), owner: draft.owner.trim() }
    if (!item.name || !item.owner) return
    if (draft.id) setRows(rows.map(row => row.id === draft.id ? item : row))
    else {
      setRows([{...item,id:rows.length+1}, ...rows])
      reset()
    }
    setDraft(null)
  }
  return <section className="vf-demo" aria-label="项目表格">
    <div className="vfd-tools">
      <label className="vfd-search"><Search/><Input type="search" placeholder="搜索项目或负责人" aria-label="搜索项目或负责人" value={query} onChange={e=>setQuery(e.target.value)}/></label>
      <div className="vfd-filter"><Select aria-label="筛选阶段" value={stage} onChange={e=>setStage(e.target.value)}><option value="">全部阶段</option>{stageOptions}</Select></div>
      <Button size="sm" onClick={()=>setDraft({name:'',owner:'',stage:stage||'脚本',date:'2026-12-26'})}><Plus/>新建项目</Button>
    </div>
    <div className="vfd-scroll">
      <table aria-label="项目列表"><thead><tr><th>项目</th><th>负责人</th><th>阶段</th><th>发布日期</th><th aria-label="操作"/></tr></thead>
        <tbody>{filtered.map(row=><tr key={row.id}>
          <td><button className="vfd-link" onClick={()=>setDraft(row)}>{row.name}</button></td>
          <td>{row.owner}</td>
          <td><Badge variant="secondary"><span className="vfd-dot" data-stage={row.stage}/>{row.stage}</Badge></td>
          <td><time dateTime={row.date}>{row.date.replaceAll('-','/')}</time></td>
          <td><Button variant="ghost" size="icon-xs" aria-label={'编辑'+row.name} onClick={()=>setDraft(row)}><Pencil/></Button></td>
        </tr>)}</tbody></table>
    </div>
    {!filtered.length && <div className="vfd-tools"><ListFilter/>没有匹配的项目<Button size="xs" variant="outline" onClick={reset}>清空筛选</Button></div>}
    <div className="vfd-foot" role="status">显示 {filtered.length} / {rows.length} 个项目</div>
    <Modal open={!!draft} onOpenChange={open=>{if(!open)setDraft(null)}} title={draft?.id?'编辑项目':'新建项目'} description="修改仅在这个示例中生效。">
      {draft && <form className="vfd-form" onSubmit={save}>
        <label>项目名称<Input required autoFocus maxLength={32} value={draft.name} onChange={change('name')} placeholder="填写项目名称"/></label>
        <label>负责人<Input required maxLength={12} value={draft.owner} onChange={change('owner')} placeholder="填写姓名"/></label>
        <label>阶段<Select value={draft.stage} onChange={change('stage')}>{stageOptions}</Select></label>
        <label>发布日期<Input required type="date" min="2026-01-01" max="2099-12-31" value={draft.date} onChange={change('date')}/></label>
        <div><Button type="button" variant="outline" size="sm" onClick={()=>setDraft(null)}>取消</Button>
        <Button type="submit" size="sm" disabled={!draft.name.trim()||!draft.owner.trim()}>保存</Button></div>
      </form>}
    </Modal>
  </section>
}

const week = ['一','二','三','四','五','六','日']
const plan = projects.map(p=>({...p,end:Number(p.date.slice(-2))-21}))
export function Schedule() {
  const [rows,setRows] = useState(plan)
  const [active,setActive] = useState(1)
  const current=rows.find(row=>row.id===active)
  function shift(by) {
    setRows(rows.map(row=>row.id===active?{...row,start:row.start+by,end:row.end+by}:row))
  }
  return <section className="vf-demo" aria-label="排期调整">
    <div className="vfd-tools"><CalendarDays/><strong>2026 年 12 月</strong><span className="vfd-spacer"/>
      <Button variant="ghost" size="xs" onClick={()=>{setRows(plan);setActive(1)}}><RotateCcw/>还原排期</Button></div>
    <div className="vfd-scroll">
      <div className="vfd-grid vfd-head"><span>项目</span>{week.map((d,i)=><span key={d}>{21+i} {d}</span>)}</div>
      {rows.map(row=><div key={row.id} className="vfd-grid">
        <button className="vfd-name" aria-pressed={active===row.id} onClick={()=>setActive(row.id)}>{row.name}</button>
        {week.map((day,i)=><span key={day} style={{gridColumn:i+2}}/>)}
        <button className="vfd-bar" style={{gridColumn:(row.start+2)+' / '+(row.end+3)}} aria-pressed={active===row.id}
          aria-label={row.name+'，12 月'+(21+row.start)+'日至'+(21+row.end)+'日'} onClick={()=>setActive(row.id)}>{row.owner}</button>
      </div>)}
    </div>
    <div className="vfd-tools">
      <span role="status">{current.name} · 12/{21+current.start} – 12/{21+current.end}</span><span className="vfd-spacer"/>
      <Button size="xs" variant="outline" disabled={!current.start} onClick={()=>shift(-1)}><ChevronLeft/>提前一天</Button>
      <Button size="xs" variant="outline" disabled={current.end===6} onClick={()=>shift(1)}>推迟一天<ChevronRight/></Button>
    </div>
  </section>
}

const notes = [
  {id:1,time:8,body:'开头的全景多留半秒，让观众看清树影。',done:false},
  {id:2,time:34,body:'旁白开始时，把背景音乐调低一点。',done:false},
  {id:3,time:68,body:'片尾字幕改成两行。',done:true},
]
const duration=90
const clock = seconds=>[Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,'0')).join(':')
export function Review(){
  const [items,setItems]=useState(notes)
  const [time,setTime]=useState(8)
  const [body,setBody]=useState('')
  const [pending,setPending]=useState(false)
  const count=items.filter(n=>!n.done).length
  const visible=items.filter(n=>!pending||!n.done)
  function add(e) {
    e.preventDefault()
    if(!body.trim())return
    setItems([...items,{id:items.length+1,time,body:body.trim(),done:false}].sort((a,b)=>a.time-b.time))
    setBody('')
  }
  return <section className="vf-demo" aria-label="审片意见">
    <div className="vfd-tools"><Film/><strong>{projects[0].name}</strong><Badge variant="outline">粗剪 · 第 2 版</Badge>
      <span className="vfd-spacer"/><Button aria-pressed={pending} size="xs" variant={pending?'default':'outline'} onClick={()=>setPending(!pending)}><ListFilter/>仅待改 ({count})</Button></div>
    <div className="vfd-ruler">
      <div><strong>{clock(time)}</strong><span>00:30</span><span>01:00</span><span>01:30</span></div>
      <input type="range" aria-label="当前时间码" aria-valuetext={clock(time)} min={0} max={duration} value={time} onChange={e=>setTime(Number(e.target.value))}/>
      <div aria-hidden="true">{visible.map(n=><i key={n.id} className="vfd-dot" data-stage={n.done?'已发布':'审片'} style={{left:n.time/duration*100+'%'}}/>)}</div>
    </div>
    <div className="vfd-notes">{visible.map(n=><div key={n.id} className="vfd-note" data-current={time===n.time}>
      <button className="vfd-link" onClick={()=>setTime(n.time)} aria-label={'跳转到 '+clock(n.time)}>{clock(n.time)}</button>
      <span data-done={n.done}>{n.body}</span>
      <Button size="xs" variant="ghost" aria-pressed={n.done} onClick={()=>setItems(items.map(i=>i.id===n.id?{...i,done:!i.done}:i))}>
        {n.done?<><Check/>已修改</>:<><Circle/>待修改</>}</Button>
    </div>)}</div>
    {!visible.length&&<div className="vfd-tools" role="status"><Check/>本版意见已全部处理</div>}
    <form className="vfd-tools" onSubmit={add}>
      <Textarea maxLength={300} rows={2} aria-label="补充意见" placeholder={'在 '+clock(time)+' 添加意见…'} value={body} onChange={e=>setBody(e.target.value)}/>
      <Button size="sm" disabled={!body.trim()} type="submit"><Send/>添加意见</Button>
    </form>
  </section>
}
