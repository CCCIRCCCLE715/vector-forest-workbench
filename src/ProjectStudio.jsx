import { FileDrop, fileDrop, singleFile } from './FileDrop.jsx'
import React, { useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, CalendarDays, Check, ChevronRight, Clapperboard, FileText, FolderKanban, Link2, Sparkles, UserRound } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { dateRange, monthLabel, periodName, projectOwnerIds, videoReviewLink } from './model.js'
import { extras, mergedSteps, latestStageVideo, linkedStage, nextHandoverActions, releaseDeliverables, syncedOwner, stageTypesFor, workflowBlockers, workflowGroups, workflowStatus, workflowSteps } from './studio-model.js'
import { ReviewBadge } from './ReviewWorkflow.jsx'
import { acceptMaterials, readMaterial } from './project-material.js'
import { ProjectLinks } from './ProjectPlans.jsx'
import { StudioInputs, WritingTools, WritingTable } from './StudioTools.jsx'
import { StudioSources, useStudioProgress } from './StudioProgress.jsx'
import './studio.css'

const editingSopUrl = import.meta.env.VITE_WORKBENCH_EDITING_SOP_URL?.trim()
const labels = { todo: '未开始', draft: '进行中', done: '已完成', review: '待审核', changes: '待修改', paused: '已停滞' }

function Status({ value, step }) {
  return <span className="studio-state" data-state={value}>{value === 'done' ? <Check size={13}/> : <i/>}{step === 'retrospective' && value === 'done' ? '已同步' : labels[value]}</span>
}

function RelatedLinks({ project, stages, step }) {
  const originals = [...new Set(stages.filter(stage => stageTypesFor(step.key).includes(stage.kind)).map(stage => stage.link).filter(link => link && link !== project.link))]
  return originals.length > 0 && <div className="studio-related">
    {originals.map((link, index) => <a key={link} href={link} target="_blank" rel="noreferrer"><Link2 size={14}/>{'阶段资料 ' + (index + 1)}<ArrowUpRight size={12}/></a>)}
  </div>
}

function VideoLane({ stages, step, progress }) {
  const active = latestStageVideo(stages, step.key)
  const review = active?.video.review
  const comments = progress?.reviews?.[step.key]
  const rounds = stages.filter(stage => stageTypesFor(step.key).includes(stage.kind))
    .flatMap(stage => stage.videos || []).filter(video => video.review?.status === 'changes_requested').length
  return <div className="studio-video-lane">
    {!active && <p className="studio-step-help">在审片中台为本项目上传{step.key === 'aroll' ? '口播粗剪' : '视频初稿或修改版'}后，进度会自动更新。</p>}
    {active?.video.archivedAt ? <div className="studio-video-card">
      <Clapperboard size={20}/><span><strong>{active.video.name}</strong><small>{active.stage.kind} · 视频已自动清理，审核结果已保留</small></span><ReviewBadge review={active.video.review}/>
    </div> : active && <a className="studio-video-card" href={videoReviewLink(active.stage.id, active.video.id)}>
      <Clapperboard size={20}/><span><strong>{active.video.name}</strong><small>{active.stage.kind} · 当前版本{active.video.uploadedBy?.name && ' · ' + active.video.uploadedBy.name}</small></span><ReviewBadge review={active.video.review}/><ArrowUpRight size={15}/>
    </a>}
    {rounds >= 3 && <p className="studio-notice">已退回 {rounds} 轮。请先汇总剩余意见，再确定返修与最终验收安排。</p>}
    {comments && comments.id === active?.video.id && <small>共 {comments.total} 条批注 · {comments.open} 条待处理 · {comments.total - comments.open} 条已解决</small>}
    {review?.status === 'changes_requested' && <p className="studio-notice">退回原因　{review.reason}
      {review.rework?.dueDate && <small>　请于 {review.rework.dueDate} {periodName(review.rework.duePeriod)} 前修改</small>}</p>}
  </div>
}

function StepEditor({ step, project, members, current, draft, onDraft, blockers, request, save, expanded, linkedTopics }) {
  const [work, setWork] = useState('')
  const [derived, setDerived] = useState('')
  const [problem, setProblem] = useState('')
  const [source, setSource] = useState(null)
  const [showAssist, setShowAssist] = useState(false)
  const [instruction, setInstruction] = useState('')
  const writing = ['outline', 'script'].includes(step.key)
  const assets = step.key === 'demo'
  const extra = extras[step.key]
  const projectLink = current.link || project.link
  const documentLink = draft.link || projectLink
  const canRead = /\/\b(?:docx|wiki)\//.test(documentLink || '')
  const isMobileNoAi = typeof window !== 'undefined' && !window.webkit?.messageHandlers?.localCli && window.matchMedia?.('(max-width: 860px)').matches

  async function act(kind, task) {
    setWork(kind)
    setProblem('')
    try { await task() } catch (error) { setProblem(error.message || '操作失败，请稍后重试') }
    finally { setWork('') }
  }

  function update(value) { onDraft({ ...draft, ...value }) }

  const tools = { step, project, current, draft, update, act, work, save, request, blockers }
  if (step.key === 'topic') return <fieldset className="studio-form studio-topic-inputs" disabled={Boolean(work)} aria-busy={Boolean(work)}>
    <StudioInputs {...tools} compact={linkedTopics && !current.link && !current.files?.length}/>
    {problem && <p role="alert" className="form-error">{problem}</p>}
  </fieldset>
  const pickBrief = singleFile(file => act('import', async () => {
    const text = await readMaterial(file)
    if (draft.text && draft.text !== text && !confirm('用文件正文替换现有品牌资料？')) return
    await save('workflow.step', project.id, { ...draft, key: step.key, text })
  }), setProblem)
  const form = <fieldset className="studio-form" disabled={Boolean(work)} aria-busy={Boolean(work)}>
    <div className={extra ? '' : 'studio-fields'}>
      {!extra && <label>执行人<select value={draft.ownerId || ''} onChange={event => update({ ownerId: event.target.value })}>
        <option value="">沿用项目负责人</option>{members.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
      </select></label>}
      {!assets && (!writing || draft.link || !project.link) && <label>{extra ? extra.label + '链接' : '节点资料链接'}<input type="url" placeholder="粘贴文档或素材链接" value={draft.link || ''} onChange={event => update({ link: event.target.value })}/></label>}
    </div>
    {assets && <StudioInputs {...tools}/>}
    {writing && <WritingTools {...tools}/>}
    {step.key === 'brief' && <FileDrop label="上传 brief 文件" hint={work === 'import' ? '正在读取…' : '点击或拖入 DOCX、TXT、MD、SRT，自动推荐选题'}
      accept={acceptMaterials} disabled={Boolean(work)} onFiles={pickBrief}/>}
    {step.ai && (!isMobileNoAi || canRead || source) && <div className="studio-AI-tools">
      {!isMobileNoAi && <Button size="sm" type="button" variant="outline" disabled={Boolean(work)} onClick={() => setShowAssist(value => !value)}><Sparkles size={15}/>AI 起草</Button>}
      {canRead && <Button size="sm" type="button" variant="ghost" disabled={Boolean(work)} onClick={() => act('read', async () => {
        setSource(await request('content.read', { projectId: project.id, url: documentLink }))
      })}><FileText size={15}/>{work === 'read' ? '正在读取飞书…' : source ? '重新读取飞书' : '读取飞书资料'}</Button>}
      {source && <a href={source.sourceUrl} target="_blank" rel="noreferrer" className="studio-source"><Check size={14}/>{source.title || '已读取飞书正文'}<ArrowUpRight size={12}/></a>}
    </div>}
    {showAssist && <div className="studio-assist">
      <label>给 AI 的重点<input value={instruction} placeholder="可选，例如保留原脚本中的产品名和已实测结论" maxLength={800} onChange={event => setInstruction(event.target.value)}/></label>
      <Button size="sm" type="button" disabled={Boolean(work)} onClick={() => act('ai', async () => {
        const result = await request('content.assist', { projectId: project.id, key: step.key, instruction, text: source?.text || draft.text || '' })
        setDerived(result.text)
      })}><Sparkles size={14}/>{work === 'ai' ? '正在起草…' : '生成草稿'}</Button>
      {source?.truncated && <small>文档较长。本次使用读取到的前段正文。</small>}
      {derived && <div className="studio-ai-result"><label>AI 草稿<textarea value={derived} onChange={event => setDerived(event.target.value)} rows={8}/></label>
        <Button size="sm" variant="outline" type="button" onClick={() => { update({ text: [draft.text, derived].filter(Boolean).join('\n\n').slice(0, 36000) }); setDerived(''); setShowAssist(false) }}>{extra ? '追加到分享资料' : '追加到工作稿'}</Button>
      </div>}
    </div>}
    <label>{extra ? extra.label + '正文' : '工作稿'}<textarea value={draft.text || ''} onChange={event => update({ text: event.target.value })} maxLength={36000} rows={assets || extra ? 4 : 8} placeholder={step.hint || step.help}/></label>
    {writing && <WritingTable text={draft.text}/>}
    {blockers.length > 0 && <p className="studio-notice">确认交付前，请先确认 {blockers.map(key => workflowSteps[key].label).join('、')}。</p>}
    {problem && <p role="alert" className="form-error">{problem}</p>}
    <div className="studio-save">
      {extra ? <Button size="sm" type="button" onClick={() => act('save', () => save('workflow.step',project.id,{...draft,key:step.key}))}>更新资料</Button> : <>
      {current.confirmedAt && <small>已确认版本 · 修改后请重新确认</small>}
      <Button size="sm" type="button" variant="outline" disabled={Boolean(work)} onClick={() => act('save', () => save('workflow.step', project.id, { ...draft, key: step.key }))}>{work === 'save' ? '保存中…' : '保存草稿'}</Button>
      <Button size="sm" type="button" disabled={Boolean(work) || blockers.length > 0} onClick={() => act('confirm', () => save('workflow.step', project.id, { ...draft, key: step.key, confirm: true }))}>{work === 'confirm' ? '确认中…' : '确认交付'}</Button>
      </>}
    </div>
  </fieldset>
  if (!extra) return form
  const brief = step.key === 'brief'
  return <details className="studio-extra" open={expanded} {...(brief ? fileDrop(pickBrief, Boolean(work)) : {})}>
    <summary>{extra.label}{brief ? '（可拖入文件）' : '（可选）'}</summary>
    {form}
  </details>
}

export default function ProjectStudio({ project, projects, stages, members, stepKey, onProject, onStep: selectStep, editProject, request, save, newProject }) {
  const detail = useRef(null)
  const previousTop = useRef(null)
  useLayoutEffect(() => {
    if (previousTop.current === null) return
    // WebKit can shift the pane during layout. Restore its position before paint.
    const offset = detail.current.getBoundingClientRect().top - previousTop.current
    if (offset) window.scrollBy(0, offset)
    previousTop.current = null
  }, [stepKey])
  const [drafts, setDrafts] = useState({})
  const progress = useStudioProgress(project)
  if (!project) return <div className="panel studio-blank"><FolderKanban size={28}/><h2>开始一个内容项目</h2><Button onClick={newProject}>新建项目</Button></div>

  const projectStages = stages.filter(stage => stage.projectId === project.id)
  const selected = mergedSteps[stepKey] || stepKey || 'topic'
  const group = workflowGroups.find(entry => entry.items.some(item => item.key === selected)) || workflowGroups[0]
  const step = group.items.find(item => item.key === selected) || group.items[0]
  const status = key => workflowStatus(project, projectStages, key, progress)
  const count = items => items.filter(item => status(item.key) === 'done').length
  const scheduleNode = linkedStage(projectStages, step.key)
  const current = project.workflow?.steps?.[step.key] || { ownerId: scheduleNode?.ownerId || '', link: scheduleNode?.link || '' }
  const draftKey = project.id + '/' + step.key
  const draft = drafts[draftKey] || current
  const blockers = workflowBlockers(project, projectStages, step.key, progress)
  const artifacts = project.workflow?.artifacts
  const extra = step.key === 'topic' ? extras.brief : step.key === 'publish' ? extras.share : null
  const projectOwners = projectOwnerIds(project).map(id => members.find(member => member.id === id)).filter(Boolean)
  const owner = projectOwners[0] || null
  const ownerNames = projectOwners.map(member => member.name).join('、')
  const stepOwner = step.sync && syncedOwner(project, projectStages, members, step.key, progress)

  function onStep(key) {
    if (key === step.key) return
    // Keep the visible space when a shorter pane would clamp the page scroll.
    const top = detail.current.getBoundingClientRect().top
    detail.current.style.minHeight = window.scrollY ? Math.ceil(window.innerHeight - top) + 'px' : ''
    previousTop.current = top
    selectStep(key)
  }

  function discardDraft(key) {
    setDrafts(previous => { const { [project.id + '/' + key]: removed, ...remaining } = previous; return remaining })
  }
  const inputs = {}
  for (const key of ['script','brief']) {
    const input = drafts[project.id+'/'+key]
    if (input?.text?.trim() || input?.link?.trim()) inputs[key] = input
  }
  async function syncSource(key) {
    const input = inputs[key]
    if (!input) return save('workflow.sync', project.id, { key })
    await save('workflow.step', project.id, { ...input, key })
    discardDraft(key)
  }

  function editor(item, entry, value, blocked) {
    const id = project.id + '/' + item.key
    return <StepEditor key={id} expanded={stepKey === item.key} linkedTopics={Boolean(progress?.topics?.length)} step={item} project={project} members={members} current={entry} draft={value}
      onDraft={next => setDrafts(previous => ({ ...previous, [id]: next }))} blockers={blocked} request={request} save={async (...args) => {
        const saved = await save(...args)
        discardDraft(item.key)
        return saved
      }}/>
  }

  return <section className="studio">
    <header className="studio-project">
      <div className="studio-project-context">
        <label className="studio-project-picker"><FolderKanban size={16}/><select aria-label="当前协作项目" value={project.id} onChange={event => onProject(event.target.value)}>
          {projects.map(row => <option key={row.id} value={row.id}>{row.name} · {monthLabel(row.month)}</option>)}
        </select></label>
        <Button variant="outline" size="sm" onClick={() => editProject(project)}>编辑项目</Button>
      </div>
      <h2>{project.name}</h2>
      <div className="studio-project-meta"><span><UserRound size={14}/>{ownerNames || '负责人待分配'}</span>
        {project.reviewerId && <span>审核：{members.find(m => m.id === project.reviewerId)?.name || '已指定'}</span>}
        <span><CalendarDays size={14}/>{dateRange(project.start, project.end, project.startPeriod, project.endPeriod)}</span>
        {project.platforms?.length > 0 && <span>{project.platforms.join(' · ')}</span>}
        {project.sourceTopicId && <a href={'#topics/' + project.id}><Link2 size={14}/>来源选题<ArrowUpRight size={12}/></a>}
        {project.dealId && <a href="#deals"><Link2 size={14}/>关联商单<ArrowUpRight size={12}/></a>}
        {project.link && <a href={project.link} target="_blank" rel="noreferrer"><Link2 size={14}/>飞书或项目文档<ArrowUpRight size={12}/></a>}
      </div>
      {(() => {
        const handovers = nextHandoverActions(project, projectStages, members, progress)
        return handovers.length > 0 && <div className="studio-sources" aria-label="当前接棒任务" style={{ marginTop: '8px' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', fontSize: '13px' }}>
            <strong>当前轮到：</strong>
            {handovers.map(h => <button key={h.stepKey} type="button" className="text-button" onClick={() => onStep(h.stepKey)} style={{ padding: '2px 8px', borderRadius: '6px', border: '1px solid var(--border)', background: 'var(--card)' }}>
              <strong>{h.who}</strong> · {h.what}（{h.when}）
            </button>)}
          </div>
        </div>
      })()}
      <ProjectLinks key={project.id} project={project} drafts={inputs} syncSource={syncSource} progress={progress}/>
      <div className="studio-track" aria-label="项目进度">
        {['aroll','fine','retrospective'].map(key => <button key={key} type="button" onClick={() => onStep(key)}>
          {workflowSteps[key].label}<Status value={status(key)} step={key}/>
          {key === 'retrospective' && progress?.metrics?.rows.length > 0 && <small>{progress.metrics.rows.length} 条作品</small>}
          {progress?.reviews?.[key]?.open > 0 && <small>{progress.reviews[key].open} 条待处理</small>}
        </button>)}
      </div>
      {progress?.problem && <small role="alert">{progress.problem}</small>}
    </header>
    <div className="studio-phases" aria-label="制作阶段">{workflowGroups.map(item => <button key={item.key} type="button" aria-pressed={item.key === group.key} onClick={() => onStep((item.items.find(candidate => status(candidate.key) !== 'done') || item.items[0]).key)}>
      <strong>{item.label}</strong><span>{count(item.items)}/{item.items.length}</span><progress value={count(item.items)} max={item.items.length} aria-label={item.label + '完成进度'}/>
    </button>)}</div>
    <div className="studio-detail" key={project.id} ref={detail}>
      <div className="studio-steps" aria-label={group.label + '节点'}>{group.items.map(item => <button type="button" key={item.key} aria-pressed={item.key === step.key} onClick={() => onStep(item.key)}>
        <span>{item.label}</span><Status value={status(item.key)} step={item.key}/><ChevronRight size={14}/>
      </button>)}</div>
      <article className="studio-step-card">
        <div className="studio-step-title"><h3>{step.label}</h3><Status value={status(step.key)} step={step.key}/></div>
        {step.sync ? <div className="studio-sync-meta">
          <span><UserRound size={14}/>负责人　{stepOwner}</span>
          <span>{step.sync} · 自动同步</span>
        </div> : <p className="studio-step-help">{step.help}</p>}
        {(step.deps?.length || step.sources?.length) > 0 && <div className="studio-deps" aria-label="上游节点">{[...new Set([...(step.deps || []), ...(step.sources || [])])].map(key =>
          <button key={key} type="button" onClick={() => onStep(key)}>{status(key) === 'done' && <Check size={13}/>} {workflowSteps[key].label}</button>)}</div>}
        <RelatedLinks project={project} stages={projectStages} step={step}/>
        {step.video && editingSopUrl?.startsWith("https://") && <div className="studio-related"><a href={editingSopUrl} target="_blank" rel="noreferrer">剪辑与审核标准<ArrowUpRight size={12}/></a></div>}
        {step.sync && <StudioSources step={step.key} progress={progress} artifacts={artifacts}/>}
        {step.sync && !step.video && (current.text || (current.link && current.link !== scheduleNode?.link && step.key !== 'topic')) &&
          <div className="studio-sources"><div>
            {current.text && <p>{current.text}</p>}
            {current.link && current.link !== scheduleNode?.link && step.key !== 'topic' && <a href={current.link} target="_blank" rel="noreferrer">{current.link}<ArrowUpRight size={13}/></a>}
          </div></div>}
        {step.key === 'cover' && <div className="studio-related">
          <a href={'#cover/' + project.id}>打开封面与文案<ArrowUpRight size={14}/></a>
          {progress && !progress.cover && !artifacts && <small>生成后在这里查看封面、标题与文案。</small>}
        </div>}
        {step.key === 'publish' && <div className="studio-sources" aria-label="发布前四项定稿清单">
          <div style={{ fontSize: '13px' }}>
            <strong>发布前四项定稿检查：</strong>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '6px' }}>
              {releaseDeliverables(project, projectStages, progress).map(d => <span key={d.key} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: d.ready ? 'var(--foreground)' : 'var(--muted-foreground)' }}>
                {d.ready ? <Check size={14}/> : '○'} {d.label}
              </span>)}
            </div>
          </div>
        </div>}
        {Object.keys(mergedSteps).filter(key => !extras[key] && mergedSteps[key] === step.key && project.workflow?.steps?.[key]).map(key => {
          const old = project.workflow.steps[key]
          return <details key={key} className="studio-extra"><summary>原{{ collect:'收集选题', record:'录制素材', copy:'标题与文案', community:'社群维护' }[key]}记录 · {members.find(m => m.id === old.ownerId)?.name || owner?.name}</summary>
            <p>{old.text}</p>{old.link && <a href={old.link} target="_blank" rel="noreferrer">{old.link}</a>}
            {!step.sync && <Button type="button" variant="outline" size="sm" onClick={() => setDrafts(previous => ({ ...previous, [draftKey]: { ...draft,
              text: [draft.text, old.text].filter(Boolean).join('\n'), link: draft.link || old.link, ownerId: draft.ownerId || old.ownerId } }))}>并入工作稿</Button>}
          </details>
        })}
        {step.video && <VideoLane stages={projectStages} step={step} progress={progress}/>}
        {(!step.sync || step.key === 'topic') && editor(step, current, draft, blockers)}
        {extra && editor(extra, project.workflow?.steps?.[extra.key] || {}, drafts[project.id + '/' + extra.key] || project.workflow?.steps?.[extra.key] || {}, [])}
      </article>
    </div>
  </section>
}
