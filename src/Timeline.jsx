import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CalendarDays, CalendarRange, CircleHelp, Diamond, GripVertical, Layers3, Plus } from 'lucide-react'
import { addDays, halfDate, halfLabel, halfNumber, halfPeriod, monthLabel, projectFirst, projectLast, projectOwnerIds, release, stageColors, kinds, stageEnd, stagePoint, todayDate } from './model.js'

const columns = { '半天': 34, '天': 20, '周': 12 }
const weekday = ['日', '一', '二', '三', '四', '五', '六']
const slotStyle = (slot, base, width, edge = false) => ({ left: (slot - base) * width + (edge ? 0 : width / 2) })
const rangeFields = (start, end) => ({ start: halfDate(start), startPeriod: halfPeriod(start), end: halfDate(end), endPeriod: halfPeriod(end) })

function makeAxis(month, projects, stages) {
  const first = month + '-01'
  const monthEnd = new Date(Date.UTC(Number(month.slice(0,4)), Number(month.slice(5)), 0)).toISOString().slice(0,10)
  const byProject = new Map(projects.map(project => [project.id, project]))
  const dates = [first, monthEnd, ...projects.flatMap(project => [project.start, project.end]), ...stages.map(stage => stageEnd(stage, byProject.get(stage.projectId)))].filter(Boolean).sort()
  return [addDays(dates[0], -2), addDays(dates.at(-1), 2)]
}

export default function Timeline({ data, projects, month, owner, editProject, editStage, save, notify }) {
  const [zoom, setZoom] = useState('半天')
  const [show, setShow] = useState('')
  const [choosing, setChoosing] = useState(false)
  const [picked, setPicked] = useState('')
  const [preview, setPreview] = useState(null)
  const [dragging, setDragging] = useState(false)
  const scroll = useRef(null)
  const active = useRef(null)
  const width = columns[zoom]
  const preferredMonth = month || projects.map(project => project.month).sort().at(-1) || todayDate().slice(0,7)
  const stageByProject = useMemo(() => {
    const groups = new Map(projects.map(project => [project.id, []]))
    for (const stage of data.stages) groups.get(stage.projectId)?.push(stage)
    return groups
  }, [data.stages, projects])
  const [start, end] = makeAxis(preferredMonth, projects, [...stageByProject.values()].flat())
  const base = halfNumber(start,'am')
  const length = (halfNumber(end,'am') - base)/2 + 1
  const visibleLength = Math.min(length, 3700)
  const days = useMemo(() => Array.from({ length: visibleLength }, (_, index) => addDays(start,index)), [start, visibleLength])
  const months = days.reduce((runs, day) => {
    const key = day.slice(0,7)
    if (runs.at(-1)?.month === key) runs.at(-1).days++
    else runs.push({ month: key, days: 1 })
    return runs
  }, [])
  const today = todayDate()
  const fit = visibleLength * width * 2

  const axis = month + '/' + zoom
  const previousAxis = useRef(axis)
  useLayoutEffect(() => {
    if (previousAxis.current !== axis && scroll.current) scroll.current.scrollLeft = 0
    previousAxis.current = axis
  }, [axis])

  function begin(event, details) {
    if (event.button !== 0) return
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    active.current = { ...details, x: event.clientX, delta: 0, moved: false }
  }

  function move(event) {
    if (!active.current) return
    const shift = event.clientX - active.current.x
    if (Math.abs(shift) > 5) active.current.moved = true
    if (!active.current.moved) return
    active.current.delta = Math.round(shift / width)
    setDragging(true)
    setPreview({ ...active.current })
  }

  function cancel() {
    setPreview(null)
    setDragging(false)
    active.current = null
  }

  function projectRange(project, details) {
    const first = projectFirst(project)
    const last = projectLast(project)
    if (details?.project.id !== project.id) return [first,last]
    const { mode, delta, stage, origin } = details
    if (mode === 'new') return [Math.min(origin, origin+delta), Math.max(origin, origin+delta)]
    if (mode === 'end' || stage?.kind === release) return [first, Math.max(first,last+delta)]
    if (mode === 'start') return [Math.min(last,first+delta),last]
    if (!stage) return [first+delta,last+delta]
    return [first,last]
  }

  async function finish(event) {
    event.stopPropagation()
    const details = active.current
    if (!details) return
    cancel()
    const { project, stage, mode, delta, moved } = details
    if (!moved) {
      if (stage) editStage(project, stage)
      return
    }
    if (!delta && mode !== 'new') return
    try {
      if (stage && stage.kind !== release) {
        const first = halfNumber(stage.start, stage.startPeriod || 'am')
        const last = halfNumber(stage.end, stage.endPeriod || 'pm')
        await save('stage.save', stage.id, {
          ...stage,
          ...(first === null ? {} : { start: halfDate(first+delta), startPeriod: halfPeriod(first+delta) }),
          ...(last === null ? {} : { end: halfDate(last+delta), endPeriod: halfPeriod(last+delta) }),
        })
      } else {
        const [first,last] = projectRange(project, details)
        const fields = rangeFields(first,last)
        if (mode === 'end' || stage?.kind === release) {
          fields.start = project.start
          fields.startPeriod = project.startPeriod
        }
        const payload = {
          ...project, ...fields,
          status: mode === 'new' && project.status === '未排期' ? '已排期' : project.status,
          checkScheduleImpact: true,
        }
        try {
          await save('project.save', project.id, payload)
        } catch (err) {
          if (err.scheduleImpact) {
            const imp = err.scheduleImpact
            const lines = [
              `将发布日期从 ${imp.previousRelease} 改为 ${imp.nextRelease}：`,
              imp.outOfRangeStages?.length ? `• 越界阶段：${imp.outOfRangeStages.map(s => `${s.name}（${s.ownerName} · ${s.date}）`).join('、')}` : '',
              imp.ownerConflicts?.length ? `• 人员时间冲突：${imp.ownerConflicts.map(c => `${c.ownerName} 同时段有「${c.projectName} · ${c.stageKind}」`).join('；')}` : '',
              imp.affectedStages?.length ? `• 受影响待办：${imp.affectedStages.map(s => `${s.name}（${s.ownerName}）`).join('、')}` : '',
              '确认继续调整发布日期吗？',
            ].filter(Boolean).join('\n')
            if (confirm(lines)) {
              await save('project.save', project.id, { ...payload, confirmScheduleImpact: true })
            }
          } else {
            throw err
          }
        }
      }
    } catch (error) {
      notify(error.message, true)
    }
  }

  const gesture = details => ({ onPointerDown: event => begin(event,details), onPointerMove: move, onPointerUp: finish, onPointerCancel: cancel })
  const pointerSlot = event => base + Math.max(0, Math.min(visibleLength*2-1, Math.floor((event.clientX - event.currentTarget.getBoundingClientRect().left) / width)))
  function calendarGesture(event,project) {
    if (project.start || project.end) return
    begin(event,{ project, origin: pointerSlot(event), mode: 'new' })
  }

  function addNode() {
    const project = projects.find(item => item.id === show) || (projects.length === 1 ? projects[0] : null)
    if (project) editStage(project)
    else setChoosing(current => !current)
  }

  return <>
    <Card className="panel timeline-panel">
      <div className="panel-head timeline-head">
        <div><h2>项目时间线</h2><p>{month ? monthLabel(month) : '全部月度'} · {projects.length} 个项目</p></div>
        <div className="panel-actions">
          <div className="tabs" aria-label="时间线缩放">{Object.keys(columns).map(item => <button key={item} aria-pressed={item === zoom} className={item === zoom ? 'active' : ''} onClick={() => setZoom(item)}>{item}</button>)}</div>
          <Button variant="outline" onClick={() => { if(scroll.current) scroll.current.scrollLeft = Math.max(0,(halfNumber(today,'am')-base)*width - scroll.current.clientWidth/3) }}><CalendarDays size={15}/> 今天</Button>
          <Button onClick={addNode} disabled={!projects.length} aria-expanded={choosing}><Plus size={16}/> 添加节点</Button>
        </div>
      </div>
      {choosing && projects.length > 0 && <form className="timeline-picker" onSubmit={event => {
        event.preventDefault()
        const project = projects.find(item => item.id === picked)
        if (!project) return
        setChoosing(false)
        editStage(project)
      }}>
        <label>选择项目<select required value={projects.some(project => project.id === picked) ? picked : ''} onChange={event => setPicked(event.target.value)}>
          <option value="">请选择项目</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label><Button size="sm" type="submit">继续</Button>
      </form>}
      <div className="timeline-key"><span><i className="key-band"/>项目总排期</span><span><Diamond size={12}/> 阶段节点</span><span className="timeline-help"><CircleHelp size={14}/> 每格半天，双击空白格可添加节点</span></div>
      {projects.length ? <div className={'timeline-scroll' + (dragging ? ' dragging' : '')} ref={scroll}>
        <div className="timeline-grid" style={{ '--half-width': width + 'px', '--date-width': width*2 + 'px', '--axis-width': fit + 'px' }}>
          <div className="timeline-row axis">
            <div className="timeline-fixed">项目 / 负责人</div>
            <div className="timeline-track">
              <div className="months">{months.map(item => <span key={item.month} style={{width: item.days*width*2}}>{monthLabel(item.month)}</span>)}</div>
              <div className="days">{days.map(date => {
                const week = new Date(date + 'T00:00:00Z').getUTCDay()
                return <span key={date} className={(week % 6 === 0 ? 'weekend' : '') + (date === today ? ' today' : '')}><b>{Number(date.slice(-2))}{zoom === '半天' && ' 周'+weekday[week]}</b>{zoom === '半天' && <span className="day-halves"><small>上午</small><small>下午</small></span>}</span>
              })}</div>
            </div>
          </div>
          {projects.map(project => {
            const stages = stageByProject.get(project.id)
            const [first,last] = projectRange(project,preview)
            const points = new Map()
            const markers = stages.flatMap(stage => {
              const isRelease = stage.kind === release
              const original = stagePoint(stage,project)
              if (original === null) return []
              const date = isRelease ? last : preview?.stage?.id === stage.id ? original+preview.delta : original
              const stack = isRelease ? 0 : points.get(date) || 0
              if (!isRelease) points.set(date, stack+1)
              return [{ stage, isRelease, date, stack }]
            })
            const bandWidth = first !== null && last !== null ? (last-first+1)*width : 0
            const extra = Math.max(0, ...points.values()) - 1
            const offset = Math.max(0,extra)*13
            return <div className="timeline-row" key={project.id} style={{ minHeight: 66+offset, '--offset': offset + 'px' }}>
              <div className="timeline-fixed">
                <button className={'timeline-project' + (show === project.id ? ' selected' : '')} onClick={() => setShow(show === project.id ? '' : project.id)} aria-expanded={show === project.id}>
                  <span>{project.name}</span><small>{projectOwnerIds(project).map(id => owner(id)?.name).filter(Boolean).join('、') || '待分配'} · {stages.length} 个阶段</small>
                </button>
                <Button variant="ghost" size="icon-sm" className="icon-button" title="添加节点" aria-label={'为 ' + project.name + ' 添加节点'} onClick={() => editStage(project)}><Plus size={15}/></Button>
              </div>
              <div className={'timeline-track track-body'+ (first === null ? ' unscheduled' : '')} onPointerDown={event => calendarGesture(event,project)} onPointerMove={move} onPointerUp={finish} onPointerCancel={cancel} onDoubleClick={event => {
                if (event.target !== event.currentTarget) return
                const slot = pointerSlot(event)
                editStage(project, undefined, halfDate(slot), halfPeriod(slot))
              }}>
                <div className="day-stripes" aria-hidden>{days.map(date => {
                  const week = new Date(date + 'T00:00:00Z').getUTCDay()
                  return week % 6 === 0 || date === today ? <i key={date} style={slotStyle(halfNumber(date,'am'),base,width,true)} className={date === today ? 'current-day' : 'weekend'}/> : null
                })}</div>
                {first !== null && last !== null ? <div role="group" aria-label={project.name + ' 总排期'} className="schedule-bar" title={halfLabel(first) + ' 至 ' + halfLabel(last)} style={{ ...slotStyle(first,base,width,true), width: bandWidth }} {...gesture({ project, mode: 'shift' })}>
                  <button className="resize-handle start" aria-label="拖动项目开始日期" {...gesture({project,mode:'start'})}/>
                  {bandWidth >= 210 && <><GripVertical size={13}/><span>{halfLabel(first,true)} – {halfLabel(last,true)}</span></>}
                  <button className="resize-handle end" aria-label="拖动项目结束日期" {...gesture({project,mode:'end'})}/>
                </div> : <span className="no-date">拖动创建排期</span>}
                {markers.map(({stage, isRelease, date, stack}) => {
                  return <button key={stage.id} className={'milestone' + (isRelease ? ' release' : '')} style={{ ...slotStyle(date,base,width), '--dot': stageColors[kinds.indexOf(stage.kind)] || 'var(--muted-foreground)', '--stack': stack, zIndex: 3 + stack }}
                    title={stage.kind + ' · ' + halfLabel(date)} aria-label={project.name + ' ' + stage.kind + ' ' + halfLabel(date)}
                    onClick={event => { if (event.detail === 0) editStage(project,stage) }}
                    {...gesture({ project, stage, mode: 'point' })}><i/></button>
                })}
              </div>
            </div>
          })}
        </div>
      </div> : <div className="empty"><CalendarRange size={24}/><p>当前筛选下没有项目</p></div>}
    </Card>
    {show && projects.find(project => project.id === show) && (() => {
      const project = projects.find(item => item.id === show)
      return <Card className="panel detail-panel">
        <div className="panel-head"><div><h2>{project.name}</h2><p>有日期的阶段会显示在项目排期上。</p></div><div className="panel-actions"><Button variant="outline" onClick={() => editProject(project)}>编辑项目</Button><Button onClick={() => editStage(project)}><Plus size={15}/>添加节点</Button></div></div>
        <div className="stage-chips">{stageByProject.get(project.id).map(stage => <button key={stage.id} className="stage-chip" onClick={() => editStage(project,stage)}><Layers3 size={16}/><span>{stage.kind}<small>{stageEnd(stage,project) ? halfLabel(stagePoint(stage,project)) : '待排期'}</small></span></button>)}</div>
      </Card>
    })()}
  </>
}
