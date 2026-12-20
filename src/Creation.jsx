import { fileDrop, singleFile } from './FileDrop.jsx'
import { copyPlainText } from './clipboard.js'
import { flushCoverReports, hasCoverCodex, runCover } from './cover-agent.js'
import { useAccount, usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, CircleOff, Copy, Download, FileText, ImagePlus, Image as ImageIcon, LoaderCircle, RefreshCw, WandSparkles } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import CoverLayout from './CoverLayout.jsx'
import { coverDocumentUrl, coverDraftKey, coverOutput } from './cover-draft.js'
import { hasNativeCliBridge, runLocalCliChat } from './local-cli-bridge.js'
import { coverCreative, directionOptions } from '../cover-creative.mjs'
import { PlanSource, useProjectPlans } from './ProjectPlans.jsx'
import './creation.css'

const coverKey='workbench-cover-projects-v1'
const generalKey='general'
const sourceLimit=10000
const sourceTabs=[
  ['script', '脚本'],
  ['title', '标题'],
  ['copy', '文案'],
]
const presetFaces=[
  { id:'portrait', label:'真人半身', src:'/cover-faces/portrait.jpg', contain:false },
  { id:'cutout', label:'真人头像', src:'/cover-faces/cutout.png', contain:true },
  { id:'cartoon', label:'3D 卡通', src:'/cover-faces/cartoon.jpg', contain:true },
]
const initialDraft={
  script:null, focus:'', highlight:'', creativeIdea:'', directions:[], faceMode:'default', facePreset:'portrait',
  titles:[], selectedTitleIndex:-1, copies:[], selectedCopyIndex:-1,
}
function loadDrafts() {
  try { return JSON.parse(localStorage.getItem(coverKey)||'{}') || {} }
  catch { return {} }
}

function saveDraft(key,value) {
  try { localStorage.setItem(coverKey,JSON.stringify({ ...loadDrafts(),[key]:value })) }
  catch {}
}

function readFile(file) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>resolve(reader.result)
    reader.onerror=()=>reject(new Error('无法读取本次参考图'))
    reader.readAsDataURL(file)
  })
}

async function readCoverReference(url) {
  const response=await fetch(url, {signal:AbortSignal.timeout(15000)})
  if (!response.ok) throw new Error('reference')
  return readFile(await response.blob())
}

function readDraft(key, legacyKey) {
  const saved = loadDrafts()
  const legacy = legacyKey && saved[legacyKey]
  const entry = saved[key] || (Array.isArray(legacy?.results) ? legacy : null)
  if (!entry?.draft) return initialDraft
  const draft = { ...initialDraft, ...entry.draft }
  if (!draft.script && !draft.scriptEdited) draft.script = null
  return draft
}

export function CoverWorkspace({ projects, refreshAuth, workspaceProjectId, onProjectChange, workflow, onSaveOutput, onCopyDraft }) {
  const [mode,setMode]=useState('ai')
  const [standaloneProject,setStandaloneProject]=useState('')
  const documentCache=useRef(new Map())
  const projectId=(workspaceProjectId ?? standaloneProject) || generalKey
  const project=projects.find(item=>item.id===projectId)
  function switchProject(id) {
    const next=id===generalKey ? '' : id
    if (onProjectChange) onProjectChange(next)
    else setStandaloneProject(next)
  }
  return <div className="cover-modes">
    <div className="tabs cover-mode-tabs" role="group" aria-label="封面制作方式">
      <button className={mode==='ai'?'active':''} aria-pressed={mode==='ai'} onClick={()=>setMode('ai')}>AI 生成</button>
      <button className={mode==='layout'?'active':''} aria-pressed={mode==='layout'} onClick={()=>setMode('layout')}>图片排版</button>
    </div>
    <div hidden={mode!=='ai'}><AICoverWorkspace key={coverDraftKey(projectId,workflow?.steps?.script?.link || project?.link)} projectId={projectId} projects={projects} project={project}
      workflow={workflow} refreshAuth={refreshAuth} switchProject={switchProject} documentCache={documentCache.current} onSaveOutput={onSaveOutput} onCopyDraft={onCopyDraft}/></div>
    <div hidden={mode!=='layout'}><CoverLayout/></div>
  </div>
}

function planDraft(plan, concept, script) {
  return {
    planId: plan.id, planEdited: false, script, scriptEdited: false,
    focus: concept.firstSight, highlight: concept.highlight, creativeIdea: concept.idea, directions: concept.directions,
    titles: plan.titles.map(text => ({ text })), selectedTitleIndex: -1,
    copies: [{ text: plan.post }], selectedCopyIndex: -1,
  }
}

function AICoverWorkspace({ projectId, projects, project, workflow, refreshAuth, switchProject, documentCache, onSaveOutput, onCopyDraft }) {
  const projectUrl=coverDocumentUrl(workflow?.steps?.script?.link || project?.link)
  const { cover:plan, loading:planLoading, error:planError }=useProjectPlans(project)
  const [shownLink,setDocumentLink]=useState(projectUrl)
  const docUrl=coverDocumentUrl(shownLink)
  const draftKey=coverDraftKey(projectId, shownLink)
  const [draft,setDraft]=useState(()=>readDraft(draftKey, projectId))
  const [results,setResults]=usePageState('covers.'+draftKey,[])
  const [historyFailed,setHistoryFailed]=useState(false)
  const [selected,setSelected]=usePageState('coverSelection.'+draftKey,'')
  const [face,setFace]=useState(null)
  const [facePreview,setFacePreview]=useState('')
  const [busy,setBusy]=useState(false)
  const [saving,setSaving]=useState(false)
  const [finalizing,setFinalizing]=useState(false)
  const {user}=useAccount()
  const [stage,setStage]=useState('')
  const [unsaved,setUnsaved]=usePageState('coverRetry.'+draftKey,null)
  useEffect(()=>{
    const flush=()=>flushCoverReports(user.id)
    flush()
    window.addEventListener('online',flush)
    return ()=>window.removeEventListener('online',flush)
  },[user.id])
  const [problem,setProblem]=useState('')
  const [feedback,setFeedback]=useState('')
  const [copyStatus,setCopyStatus]=useState('')
  const copyTimer=useRef()
  useEffect(()=>()=>clearTimeout(copyTimer.current),[])
  const [view,setView]=useState('image')
  const [contentTab,setContentTab]=useState('script')
  const [packaging,setPackaging]=useState(false)
  const [packageError,setPackageError]=useState('')
  const [documentData,setDocumentData]=useState(null)
  const [documentStatus,setDocumentStatus]=useState('')
  const [documentError,setDocumentError]=useState('')
  const input=useRef(null)
  const lastRead=useRef(null)
  const syncCopy=useRef(onCopyDraft)
  syncCopy.current=onCopyDraft
  const authRefresh=useRef(refreshAuth)
  authRefresh.current=refreshAuth
  const result=results.find(item=>item.id===selected) || results[0]
  const hasImage=Boolean(result?.imageUrl)
  const hasCopy=Boolean(result?.titles?.length || result?.post)
  const showImage=hasImage && (!hasCopy || view==='image')
  const planScript=(plan?.script || workflow?.steps?.script?.text || '').slice(0,sourceLimit)
  const projectScript=project && docUrl===projectUrl ? planScript : ''
  const scriptText=(documentData?.text ?? draft.script ?? projectScript).slice(0,sourceLimit)
  const { creative, directions, direction, issue: creativeIssue } = coverCreative({
    firstSight: draft.focus, highlight: draft.highlight, idea: draft.creativeIdea,
  }, draft.directions)
  const pending=busy || saving || finalizing || packaging
  const titles=Array.isArray(draft.titles) ? draft.titles : []
  const copies=Array.isArray(draft.copies) ? draft.copies : []
  const activeTitleIndex=Number.isInteger(draft.selectedTitleIndex) && draft.selectedTitleIndex>=0 && draft.selectedTitleIndex<titles.length ? draft.selectedTitleIndex : -1
  const activeCopyIndex=Number.isInteger(draft.selectedCopyIndex) && draft.selectedCopyIndex>=0 && draft.selectedCopyIndex<copies.length ? draft.selectedCopyIndex : -1
  const confirmedTitle=activeTitleIndex>=0 ? titles[activeTitleIndex]?.text || '' : ''
  const confirmedCopy=activeCopyIndex>=0 ? copies[activeCopyIndex]?.text || '' : ''
  const sourceText=scriptText || confirmedCopy || confirmedTitle || copies[0]?.text || titles[0]?.text || ''
  const remaining = Math.max(0, 20 - sourceText.trim().length)
  const needsFace = draft.faceMode === 'custom' && !face
  const hasCandidates = Boolean(titles.length || copies.length)
  const visibleTabs = sourceTabs.filter(([key]) => key === 'script' || (key === 'title' ? titles.length : copies.length))
  const isMobileNoAi=typeof window !== 'undefined' && !hasNativeCliBridge() && window.matchMedia?.('(max-width: 860px)').matches

  useEffect(()=>{
    if (!face) { setFacePreview(''); return }
    const url=URL.createObjectURL(face)
    setFacePreview(url)
    return ()=>URL.revokeObjectURL(url)
  },[face])

  // Keep the editable draft independent of the 15-second history refresh.
  useEffect(()=>{
    if (draft!==initialDraft) saveDraft(draftKey, { draft })
  }, [draftKey, draft])

  const patchDraft=useCallback(partial=>{
    setDraft(prev=>({ ...prev, ...(prev.planId ? {planEdited:true} : {}), ...partial }))
  },[])

  useEffect(()=>{
    if (!plan && !planLoading && !planError && docUrl===projectUrl && draft.planId && !draft.planEdited) {
      setDraft({ ...initialDraft, faceMode:draft.faceMode, facePreset:draft.facePreset })
      setContentTab('script')
      return
    }
    if (plan?.pending || !plan?.concepts?.length || docUrl!==projectUrl || pending) return
    setDraft(prev => {
      if (prev.planId === plan.id || prev.planEdited) return prev
      if (!prev.planId && (prev.scriptEdited || prev.focus || prev.highlight || prev.creativeIdea ||
        prev.directions.length || prev.titles.length || prev.copies.length)) return prev
      return { ...prev, ...planDraft(plan, plan.concepts[0], planScript) }
    })
  },[plan,planLoading,planError,planScript,docUrl,projectUrl,pending,draft.planId,draft.planEdited])

  function useConcept(concept) {
    if (draft.planId === plan.id) {
      patchDraft({ focus: concept.firstSight, highlight: concept.highlight, creativeIdea: concept.idea, directions: concept.directions })
    } else {
      if ((draft.scriptEdited || draft.focus || draft.highlight || draft.creativeIdea || hasCandidates) &&
        !confirm('将当前编辑区换成本次脚本和推荐方案？已保存到项目的内容会保留。')) return
      lastRead.current?.abort()
      setDocumentData(null)
      setDocumentStatus('')
      setDocumentError('')
      patchDraft(planDraft(plan,concept,planScript))
    }
    setContentTab('title')
  }

  function changeDocument(link) {
    setDocumentLink(link)
    setDocumentError('')
    const nextKey=coverDraftKey(projectId,link)
    if (nextKey===draftKey) return
    lastRead.current?.abort()
    setDocumentData(null)
    setDocumentStatus('')
    setPackageError('')
    setFeedback('')
    setProblem('')
    setDraft(readDraft(nextKey))
    setHistoryFailed(false)
    setView('image')
    setContentTab('script')
  }

  const analyzeScript=useCallback(async (rawScript)=>{
    const clean=(rawScript || '').trim()
    if (clean.length < 10) {
      setPackageError('脚本内容不足 10 字，请先同步飞书脚本或输入内容')
      return
    }
    setPackaging(true)
    setPackageError('')
    try {
      let data = null
      if (hasNativeCliBridge()) {
        const stripEmoji = s => String(s || '').replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '').replace(/\s{2,}/g, ' ').trim()
        const sys = [
          '你是“设计师黄白”的视频标题与小红书文案助手。只返回一个 JSON 对象，不要 markdown 代码块或额外解释：',
          '- titles：长度 6 的数组，每项 {"text":"16-26字纯文字标题，严禁任何emoji或图形符号"}，覆盖：极速看懂型、拆解步数型、对比盘点型、轻悬念反差型、结果冲击型、第一人称实测型。',
          '- copies：长度 2 的数组，每项 {"label":"干货拆解版/轻口播分享版","text":"150-240字小红书发布文案，末尾带3-5个#标签"}。',
        ].join('\n')
        try {
          const res = await runLocalCliChat({ system: sys, prompt: clean.slice(0, 12000) })
          const parsed = JSON.parse((res.reply || '').match(/\{[\s\S]*\}/)?.[0] || '{}')
          const titles = (Array.isArray(parsed.titles) ? parsed.titles : []).map(t => ({ text: stripEmoji(typeof t === 'string' ? t : t?.text) })).filter(t => t.text).slice(0, 6)
          const copies = (Array.isArray(parsed.copies) ? parsed.copies : []).map((c, i) => ({ label: (typeof c === 'object' && c?.label) || (i === 0 ? '干货拆解版' : '轻口播分享版'), text: String(typeof c === 'string' ? c : c?.text || '').trim() })).filter(c => c.text).slice(0, 2)
          if (titles.length && copies.length) data = { titles, copies }
        } catch {}
      }
      if (!data) {
        const response=await fetch('/api/workbench',{
          method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({ action:'content.package', input:{ script:clean } }),
        })
        data=await response.json().catch(()=>({}))
        if (response.status===401) await authRefresh.current?.()
        if (!response.ok) throw new Error(data.error || 'AI 分析脚本失败，请重试')
      }
      patchDraft({
        titles: data.titles || [],
        selectedTitleIndex: -1,
        copies: data.copies || [],
        selectedCopyIndex: -1,
      })
      setContentTab(data.titles?.length ? 'title' : data.copies?.length ? 'copy' : 'script')
      if (projectId !== generalKey && (data.titles?.length || data.copies?.length)) {
        await syncCopy.current?.(projectId, { titles: (data.titles || []).map(t => t.text), copies: (data.copies || []).map(c => c.text) })
      }
    } catch (error) {
      setPackageError(error.message || 'AI 分析脚本失败，请重试')
    } finally {
      setPackaging(false)
    }
  },[patchDraft,projectId])

  const syncDocument=useCallback(async (rawLink, useCache, autoAnalyze)=>{
    const url=rawLink.trim()
    if (!coverDocumentUrl(url)) {
      setDocumentError('请填写飞书文档或知识库文档链接')
      return
    }
    lastRead.current?.abort()
    const cacheKey=coverDraftKey(projectId,url)
    const existing=useCache && documentCache.get(cacheKey)
    setDocumentError('')
    if (existing) {
      setDocumentData(existing)
      setDocumentStatus('ready')
      patchDraft({ script: existing.text, scriptEdited: false })
      if (autoAnalyze) await analyzeScript(existing.text)
      return
    }
    const controller=new AbortController()
    lastRead.current=controller
    setDocumentStatus('loading')
    try {
      const response=await fetch('/api/workbench',{
        method:'POST',headers:{'Content-Type':'application/json'},signal:controller.signal,
        body:JSON.stringify({ action:'content.read',input:{ projectId:projectId===generalKey ? '' : projectId,url } }),
      })
      const data=await response.json().catch(()=>({}))
      if (controller.signal.aborted) return
      if (response.status===401) await authRefresh.current?.()
      if (controller.signal.aborted) return
      if (!response.ok) throw new Error(data.error || '飞书正文暂时无法读取')
      if (typeof data.text!=='string' || !data.text.trim()) throw new Error('这份飞书文档没有可用于生成的正文')
      documentCache.set(cacheKey,data)
      setDocumentData(data)
      setDocumentStatus('ready')
      patchDraft({ script: data.text, scriptEdited: false })
      if (autoAnalyze) await analyzeScript(data.text)
    } catch (error) {
      if (controller.signal.aborted) return
      setDocumentStatus('failed')
      setDocumentError(error.message || '同步失败，请检查飞书文档权限后再试')
    }
  },[documentCache,projectId,analyzeScript,patchDraft])

  useEffect(()=>{
    if (docUrl && docUrl===projectUrl && !draft.scriptEdited && !projectScript && !workflow?.plans) syncDocument(docUrl,true,false)
    return ()=>lastRead.current?.abort()
  },[projectUrl,docUrl,draft.scriptEdited,projectScript,workflow?.plans,syncDocument])

  useEffect(()=>{
    if (busy || finalizing) return
    let requestId=0
    const loadHistory=()=>{
      if (document.hidden) return
      const params=new URLSearchParams({ coverHistory:'1', projectId })
      if (docUrl) params.set('docUrl', docUrl)
      const current=++requestId
      fetch('/api/workbench?'+params.toString())
        .then(r=>r.ok ? r.json() : null)
        .then(data=>{
          if (current!==requestId) return
          if (!Array.isArray(data?.items)) { setHistoryFailed(true); return }
          setHistoryFailed(false)
          setResults(data.items)
          const finalItem=data.items.find(i=>i.isFinal)
          setSelected(prev=>data.items.some(i=>i.id===prev) ? prev : (finalItem?.id || data.items[0]?.id || ''))
        })
        .catch(()=>{ if (current===requestId) setHistoryFailed(true) })
    }
    loadHistory()
    const stop=watchRefresh(loadHistory, 15000)
    return ()=>{
      requestId++
      stop()
    }
  },[projectId, docUrl, busy, finalizing])

  function updateDraft(key,value) {
    patchDraft({ [key]: value })
  }

  async function coverTask(options) {
    setProblem('')
    setFeedback('')
    setBusy(true)
    try {
      const {item,notice,cancelled}=await runCover({ ...options, actorId:user.id, status:setStage })
      if (cancelled) return
      setUnsaved(null)
      setResults(prev=>[item,...prev.filter(r=>r.id!==item.id)])
      setSelected(item.id)
      setView('image')
      setFeedback(notice || '封面已保存 · Codex CLI')
    } catch (error) {
      if (error.unsaved) setUnsaved(error.unsaved)
      setProblem(error.message)
    } finally {
      setBusy(false)
      setStage('')
    }
  }

  useEffect(()=>{
    if (!unsaved?.reconnect || pending) return
    const resume=()=>coverTask({retry:unsaved})
    window.addEventListener('online',resume,{once:true})
    return ()=>window.removeEventListener('online',resume)
  },[unsaved,pending])

  async function downloadCover(event, url) {
    if (!hasCoverCodex() || url.endsWith('.webp')) return
    event.preventDefault()
    try {
      const face=url.startsWith('data:') ? url : await readCoverReference(url)
      const response=await window.webkit.messageHandlers.coverCodex.postMessage({op:'export', prompt:'保存原图', face})
      if (!response.ok && response.code!=='cancel') setProblem('无法写入所选位置，请重新下载')
    } catch { setProblem('原图下载失败，请检查网络或文件权限') }
  }

  function generate(event) {
    event.preventDefault()
    if (pending || documentStatus==='loading' || isMobileNoAi || unsaved) return
    if (sourceText.trim().length < 20) { setProblem('请至少输入 20 字脚本或文案'); return }
    if (creativeIssue) return
    if (needsFace) { setProblem('请先上传本次使用的人脸参考图'); return }
    const prompt=[
      '请用内置生图生成一张 3:4 竖版中文短视频封面，遵循黄白封面规范。先用一条简短 JSON 消息给出 {"coverTitle":"画面主标题","titles":["三个发布标题"],"post":"小红书正文"}，再立即调用一次生图。JSON 不入画。',
      '从素材提炼一个真实、具体的看点。主标题用 2 到 6 个汉字或产品名，高而厚实的大字，与主体形成强层次，缩略图清晰可读。不要水印、陌生人脸、假 logo、乱码或金属字。不拉伸人物或画面。',
      draft.faceMode==='none' ? '不使用人物参考，以事件和核心道具为主。' : '严格保留输入参考的人物身份、五官比例、发型与气质，重新设计自然动作、服装和场景。',
      JSON.stringify({脚本:sourceText,视觉主体:creative.firstSight,视频看点:creative.highlight,画面创意:creative.idea,构图:direction,选中标题:confirmedTitle}),
    ].join('\n')
    return coverTask({
      ratio:'3:4', prompt,
      reference:async()=>{
        if (draft.faceMode==='none') return ''
        if (draft.faceMode==='custom') return readFile(face)
        return readCoverReference(presetFaces.find(p=>p.id===draft.facePreset).src)
      },
      metadata:{
        docUrl, docTitle:documentData?.title || project?.name || '',
        projectId:projectId===generalKey ? '' : projectId,
        coverTitle:confirmedTitle, titles:titles.map(t=>t.text), post:confirmedCopy || copies[0]?.text || '',
      },
    })
  }

  function generateHorizontal(item,ratio) {
    if (pending || unsaved) return
    return coverTask({
      ratio, metadata:{id:item.id,sourceUrl:item.imageUrl},
      reference:()=>readCoverReference(item.imageUrl),
      prompt:'基于定稿原图重新构图，生成一张同系列 ' + ratio + ' 横版封面。横向扩展场景，保留原人物身份、表情、主标题文字和画面质感，不得拉伸、压扁、简单裁切或新增文字。',
    })
  }

  async function selectFinalCover(item) {
    if (!item || finalizing) return
    setFinalizing(true)
    setFeedback('')
    try {
      const response=await fetch('/api/workbench',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ action:'cover.finalize', input:{ id:item.id, docKey:item.docKey || '' } }),
      })
      const data=await response.json().catch(()=>({}))
      if (response.status===401) await refreshAuth?.()
      if (!response.ok) throw new Error(data.error || '设置最终封面失败')
      if (Array.isArray(data.items) && data.items.length) {
        setResults(data.items)
      }
      setFeedback('已定稿，未采用的旧版到期后自动清理。')
    } catch (error) { setFeedback(error.message) }
    finally { setFinalizing(false) }
  }

  async function saveOutput(copyOnly = false) {
    if (!project || (!result && !copyOnly) || !onSaveOutput || saving) return
    setSaving(true)
    setFeedback('')
    try {
      const output=copyOnly ? { titles: titles.map(item=>item.text), post: copies[0]?.text } : result
      await onSaveOutput(project.id,coverOutput(output,confirmedTitle,confirmedCopy))
      setFeedback('已保存到「'+project.name+'」')
    } catch (error) { setFeedback(error.message || '无法保存，请稍后重试') }
    finally { setSaving(false) }
  }

  async function copy(text) {
    try {
      await copyPlainText(text)
      setCopyStatus('已复制')
    } catch { setCopyStatus('无法访问剪贴板，可选择文字后复制') }
    clearTimeout(copyTimer.current)
    copyTimer.current=setTimeout(()=>setCopyStatus(''),2500)
  }

  function showVersion(id) {
    setSelected(id)
    setFeedback('')
    setView(results.find(item=>item.id===id)?.imageUrl ? 'image' : 'copy')
  }

  const pickFace = singleFile(file => {
    if (changeFile(file)) updateDraft('faceMode', 'custom')
  }, setProblem)

  function changeFile(file) {
    if (file && (!['image/jpeg','image/png','image/webp'].includes(file.type) || file.size>2*1024*1024)) {
      setProblem('参考图需为 2 MB 以内的 JPG、PNG 或 WebP')
      return false
    }
    setProblem('')
    setFace(file)
    return true
  }

  return <div className={'cover-workspace' + (isMobileNoAi ? ' is-mobile-no-ai' : '')}>
    {copyStatus && <div className="toast" role="status">{copyStatus}</div>}
    <Card className="panel cover-panel cover-form-card">
      <div className="panel-head cover-settings-head">
        <h2>{isMobileNoAi ? '项目脚本' : '创作设置'}</h2>
        <select className="cover-project" aria-label="关联项目" value={projectId}
          onChange={event=>switchProject(event.target.value)} disabled={pending}>
          <option value={generalKey}>不关联项目</option>
          {projects.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </div>
      <form className="cover-form" onSubmit={generate}>
        <div className="cover-source">
          <div className="cover-source-head">
            {hasCandidates ? (
              <div className="tabs cover-source-tabs" role="group" aria-label="脚本和候选内容">
                {visibleTabs.map(([key,label]) => (
                  <button key={key} type="button" className={contentTab===key?'active':''}
                    aria-pressed={contentTab===key} disabled={busy} onClick={()=>setContentTab(key)}>
                    {label}
                    {key!=='script' && <em>{key==='title' ? titles.length : copies.length}</em>}
                  </button>
                ))}
              </div>
            ) : <label htmlFor="cover-source-content">脚本或文案</label>}
            {!isMobileNoAi && <Button type="button" size="xs" variant="ghost" className="cover-analyze"
              disabled={pending || documentStatus==='loading' || scriptText.trim().length < 10}
              aria-label={hasCandidates ? '重新生成标题和文案' : '生成标题和文案'}
              title="根据至少 10 字的脚本生成标题和文案" onClick={()=>analyzeScript(scriptText)}>
              {packaging ? <LoaderCircle size={13} className="cover-spinning"/> : <WandSparkles size={13}/>}
              {packaging ? '生成中…' : hasCandidates ? '重新生成' : '生成标题和文案'}
            </Button>}
          </div>
          {packageError && <p className="form-error" role="alert">{packageError}</p>}
          {project && hasCandidates && <div className="plan-actions">
            <Button type="button" size="xs" variant="outline" onClick={()=>saveOutput(true)} disabled={pending}>
              {saving ? '保存中…' : '仅保存标题和文案到项目'}
            </Button>
            <small>{confirmedTitle || confirmedCopy ? '优先保存已选内容' : '保存候选标题和首篇正文'}</small>
          </div>}
          {!result && feedback && <p role="status">{feedback}</p>}
          {contentTab !== 'script' && hasCandidates && <small>可直接编辑，点 ✓ 选用。</small>}

          {contentTab==='title' && titles.length > 0 && <div className="cover-title-grid">
            {titles.map((item, idx) => {
              const confirmed = idx === activeTitleIndex
              const dimmed = activeTitleIndex >= 0 && !confirmed
              return <div key={idx} className={'cover-title-option' + (confirmed ? ' is-confirmed' : '') + (dimmed ? ' is-dimmed' : '')}>
                <textarea rows={2} value={item.text} maxLength={120} aria-label={'视频标题 ' + (idx + 1)}
                  onChange={e => {
                    const next = titles.map((t, i) => i === idx ? { ...t, text: e.target.value.replace(/[\r\n]+/g, '') } : t)
                    patchDraft({ titles: next })
                  }}/>
                <div className="cover-option-actions">
                  <button type="button" className="cover-option-copy" onClick={() => copy(item.text)} title="复制标题" aria-label="复制标题"><Copy size={13}/></button>
                  <button type="button" className={'cover-option-check' + (confirmed ? ' is-checked' : '')}
                    aria-pressed={confirmed}
                    title={confirmed ? '已确认此标题（点击取消）' : '确认使用此标题'}
                    aria-label={confirmed ? '已确认此标题' : '确认使用此标题'}
                    onClick={() => patchDraft({ selectedTitleIndex: confirmed ? -1 : idx })}>
                    <Check size={14}/>
                  </button>
                </div>
              </div>
            })}
          </div>}

          {contentTab==='copy' && copies.length > 0 && <div className="cover-copy-list">
            {copies.map((item, idx) => {
              const confirmed = idx === activeCopyIndex
              const dimmed = activeCopyIndex >= 0 && !confirmed
              return <div key={idx} className={'cover-copy-option' + (confirmed ? ' is-confirmed' : '') + (dimmed ? ' is-dimmed' : '')}>
                <textarea rows={6} maxLength={4000} aria-label={'视频文案 ' + (idx + 1)}
                  value={item.text || ''}
                  onChange={e => {
                    const next = copies.map((c, i) => i === idx ? { ...c, text: e.target.value } : c)
                    patchDraft({ copies: next })
                  }}/>
                <div className="cover-option-actions cover-option-actions-col">
                  <button type="button" className={'cover-option-check' + (confirmed ? ' is-checked' : '')}
                    aria-pressed={confirmed}
                    title={confirmed ? '已确认此文案（点击取消）' : '确认使用此文案'}
                    aria-label={confirmed ? '已确认此文案' : '确认使用此文案'}
                    onClick={() => patchDraft({ selectedCopyIndex: confirmed ? -1 : idx })}>
                    <Check size={14}/>
                  </button>
                  <button type="button" className="cover-option-copy" onClick={() => copy(item.text || '')} title="复制文案" aria-label="复制文案"><Copy size={13}/></button>
                </div>
              </div>
            })}
          </div>}

          {contentTab==='script' && <>
            <div className="cover-document">
              <div className="cover-document-row">
                <input id="cover-document-link" aria-label="飞书文档链接" inputMode="url" value={shownLink} maxLength={3000} placeholder="粘贴飞书文档链接"
                  onChange={event=>changeDocument(event.target.value)} disabled={pending}
                  onKeyDown={event=>{
                    if (event.key!=='Enter' || event.nativeEvent.isComposing) return
                    event.preventDefault()
                    if (shownLink.trim() && documentStatus!=='loading') syncDocument(shownLink,false,!isMobileNoAi)
                  }}/>
                <Button type="button" size="sm" variant="outline" disabled={pending||documentStatus==='loading'||!shownLink.trim()}
                  title={isMobileNoAi ? '读取飞书脚本' : '同步脚本并生成标题和文案'} onClick={()=>syncDocument(shownLink,false,!isMobileNoAi)}>
                  {documentStatus==='loading'?<LoaderCircle size={14} className="cover-spinning"/>:<RefreshCw size={14}/>}
                  {documentStatus==='loading'?'同步中…':!isMobileNoAi?'同步并生成文案':documentData?'重新同步':'同步正文'}
                </Button>
              </div>
              {documentData && <div className="cover-document-source" role="status">
                <FileText size={14}/><span>{documentData.title || '已读取飞书正文'}</span>
                {coverDocumentUrl(documentData.sourceUrl) && <a href={documentData.sourceUrl} target="_blank" rel="noreferrer">查看原文<ArrowUpRight size={13}/></a>}
              </div>}
              {documentError && <p className="form-error" role="alert">{documentError}</p>}
            </div>
            <textarea id="cover-source-content" aria-label="脚本或文案" value={scriptText} maxLength={sourceLimit} rows={4}
              placeholder={isMobileNoAi ? '同步飞书文档或直接粘贴脚本' : '或粘贴脚本、文案（封面至少 20 字）'}
              onChange={event => {
                lastRead.current?.abort()
                setDocumentData(null)
                setDocumentStatus('')
                patchDraft({ script: event.target.value, scriptEdited: true })
              }} disabled={busy||packaging}/>
            {(documentData?.truncated || scriptText.length >= sourceLimit) &&
              <small>长文仅使用开头 {sourceLimit.toLocaleString('zh-CN')} 字。</small>}
          </>}
        </div>
        {!isMobileNoAi && <>
        <section className="cover-options" aria-labelledby="creative-title">
          <h3 id="creative-title">创意与构图<small>必填</small></h3>
          <div className="cover-creative">
            <label>视觉主体
              <input required aria-label="视觉主体" value={draft.focus || ''} maxLength={240} onChange={event=>updateDraft('focus',event.target.value)} placeholder="例如，手机里的 3D 角色" disabled={busy}/>
            </label>
            <label>视频看点
              <input required aria-label="视频看点" value={draft.highlight || ''} maxLength={240} onChange={event=>updateDraft('highlight',event.target.value)} placeholder="例如，3 分钟做出一个小游戏" disabled={busy}/>
            </label>
            <label>画面创意
              <input required aria-label="画面创意" value={draft.creativeIdea || ''} maxLength={240} onChange={event=>updateDraft('creativeIdea',event.target.value)} placeholder="例如，角色跳出屏幕，手伸向镜头" disabled={busy}/>
            </label>
          </div>
          <fieldset className="cover-directions">
            <legend>构图方向 <small>至少选一项</small></legend>
            <div className="cover-direction-grid" role="group" aria-label="构图方向（可多选）">
              {directionOptions.map(opt => {
                const active = directions.includes(opt.id)
                return <button key={opt.id} type="button" className={'cover-direction-chip' + (active ? ' is-active' : '')}
                  aria-pressed={active} disabled={busy}
                  onClick={() => updateDraft('directions', active ? directions.filter(id => id !== opt.id) : [...directions, opt.id])}>
                  {opt.label}
                </button>
              })}
            </div>
          </fieldset>
        </section>
        <fieldset className="cover-face" {...fileDrop(pickFace,busy)}>
          <legend>人物参考　<small>可拖入 JPG、PNG、WebP · 最大 2 MB</small></legend>
          <div className="cover-face-presets" role="group" aria-label="人物参考方式">
            {presetFaces.map(preset => {
              const active = draft.faceMode === 'default' && (draft.facePreset || 'portrait') === preset.id
              return <button key={preset.id} type="button" className={'cover-preset-card' + (active ? ' is-active' : '')}
                aria-pressed={active} disabled={busy}
                onClick={() => {
                  changeFile(null)
                  patchDraft({ faceMode: 'default', facePreset: preset.id })
                }}>
                <span className={'cover-preset-thumb' + (preset.contain ? ' is-contain' : '')}>
                  <img src={preset.src} alt=""/>
                </span>
                <strong>{preset.label}</strong>
              </button>
            })}
            <button type="button" disabled={busy} aria-pressed={draft.faceMode==='custom'}
              className={'cover-preset-card' + (draft.faceMode==='custom'?' is-active':'')}
              onClick={() => input.current?.click()} title="上传 2 MB 以内的 JPG、PNG 或 WebP">
              <span className="cover-preset-thumb">
                {draft.faceMode==='custom' && facePreview ? <img src={facePreview} alt=""/> : <ImagePlus size={18}/>}
              </span>
              <strong>{draft.faceMode==='custom' && face ? '更换' : '上传'}</strong>
            </button>
            <button type="button" disabled={busy} aria-pressed={draft.faceMode==='none'}
              className={'cover-preset-card' + (draft.faceMode==='none'?' is-active':'')}
              onClick={() => { changeFile(null); updateDraft('faceMode','none') }}>
              <span className="cover-preset-thumb"><CircleOff size={18}/></span>
              <strong>不使用</strong>
            </button>
          </div>
          <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" hidden disabled={busy} aria-label="人脸参考图文件" onChange={event => {
            pickFace(Array.from(event.target.files))
            event.target.value = ''
          }}/>
        </fieldset>
        {problem && <p className="form-error" role="alert">{problem}</p>}
        {unsaved && <div className="plan-actions">
          <a download={'封面-'+unsaved.jobId.slice(0,8)+(unsaved.image.startsWith('data:image/png')?'.png':'.jpg')} href={unsaved.image} onClick={event=>downloadCover(event,unsaved.image)}>下载未保存原图</a>
          <Button type="button" size="sm" disabled={pending} onClick={()=>coverTask({retry:unsaved})}>只补存这张图</Button>
          <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={()=>{if (confirm('放弃这张未同步的图片？')) {setUnsaved(null);setProblem('')}}}>放弃</Button>
        </div>}
        {!hasCoverCodex() && <small>本机 Codex 生图需要 <a href="/downloads/workbench-macos.dmg" target="_blank" rel="noreferrer">Mac 工作台 0.4.7 或更高版本</a>。已安装请在应用中检查更新。</small>}
        <div className="cover-submit">
          <Button type="submit" disabled={pending || Boolean(unsaved) || !hasCoverCodex() || documentStatus==='loading' || remaining > 0 || Boolean(creativeIssue) || needsFace}>
            {busy?<LoaderCircle className="cover-spinning" size={16}/>:<WandSparkles size={16}/>}
            {busy?'处理中…':results.length?'再生成一版':'生成封面'}
          </Button>
          {busy ? <small role="status">{stage}</small> :
            !problem && needsFace ? <small role="status">请重新上传参考图，或选择其他人物</small> :
            !problem && remaining > 0 && remaining < 20 ? <small role="status">脚本或文案还差 {remaining} 字</small> :
            !problem && !remaining && creativeIssue ? <small role="status">{creativeIssue}</small> : null}
        </div>
        </>}
      </form>
    </Card>
    <div className="cover-plans-results">
    {planError && <p className="form-error" role="alert">{planError}</p>}
    {(planLoading || plan) && docUrl===projectUrl && <section className="plan-panel panel">
      <div className="plan-head">
        <h3>本期封面方案</h3>
        <a href={'#studio/'+projectId+'/script'}>查看项目脚本 <ArrowUpRight size={14}/></a>
      </div>
      {plan ? <PlanSource plan={plan}/> : <p>正在同步脚本…</p>}
      {plan?.summary && <p>{plan.summary}</p>}
      {plan?.concepts?.map((concept,index) => <article className="plan-choice" key={index}>
        <strong>{concept.title || '推荐方向'} · {concept.firstSight}</strong>
        <p>{concept.idea}</p>
        <Button type="button" size="xs" variant="outline" disabled={pending || plan.pending} onClick={()=>useConcept(concept)}>
          {draft.planId===plan.id ? '使用这个构图' : '用此方案填入编辑区'}
        </Button>
      </article>)}
      {plan?.titles && <details><summary>标题与发布文案</summary>
        {plan.titles.map((title,index)=><p key={index}>{title}</p>)}<p>{plan.post}</p>
      </details>}
      {plan?.concepts && !plan.pending && <small>{draft.planId===plan.id ? '可在编辑区调整，点击生成封面后才会生图。' : '保留了你正在编辑的草稿，可选择使用新方案。'}</small>}
    </section>}
    <Card className={'panel cover-panel cover-result-card' + (!result ? ' is-empty' : '')}>
      <div className="panel-head"><h2>{isMobileNoAi ? '封面历史' : '生成结果'}</h2>
        {hasImage && hasCopy && <div className="tabs"><button type="button" className={view==='image'?'active':''} aria-pressed={view==='image'} onClick={()=>setView('image')}>封面</button><button type="button" className={view==='copy'?'active':''} aria-pressed={view==='copy'} onClick={()=>setView('copy')}>文案</button></div>}
      </div>
      {historyFailed && <p className="form-error" role="alert">封面历史同步失败，稍后将自动重试。</p>}
      {results.length>1 && <div className="cover-versions">
        {results.length>3 ? (
          <select className="cover-project" aria-label="切换封面版本" value={result.id} disabled={pending} onChange={e=>showVersion(e.target.value)}>
            {results.map((item,index)=><option key={item.id} value={item.id}>
              第 {results.length-index} 版{item.isFinal ? ' · 已定稿' : item.expiresAt ? ' · 待清理' : ''}
            </option>)}
          </select>
        ) : results.map((item,index)=><Button key={item.id} size="sm" disabled={pending} aria-pressed={result.id===item.id}
          variant={result.id===item.id?'secondary':'ghost'} onClick={()=>showVersion(item.id)}>
          {item.isFinal && <Check size={12}/>}
          第 {results.length-index} 版{item.isFinal ? ' · 已定稿' : item.expiresAt ? ' · 待清理' : ''}
        </Button>)}
      </div>}
      {!result ? <div className="cover-empty">
        <span className="cover-empty-frame" aria-hidden="true"><ImageIcon size={24}/></span>
        <p>{isMobileNoAi ? '暂无封面，可在电脑端生成' : busy ? stage : '生成后在这里预览和定稿'}</p>
      </div> : <div className="cover-result">
        {result.warning && <p className="cover-warning" role="status">{result.warning}</p>}
        {showImage ? <>
          <div className="cover-preview"><img src={result.imageUrl} alt="生成的封面" referrerPolicy="no-referrer"/></div>
          <div className="cover-result-actions">
            <Button type="button" size="sm" variant={result.isFinal ? 'default' : 'outline'} disabled={pending || result.isFinal}
              onClick={() => selectFinalCover(result)}>
              <Check size={14}/>{result.isFinal ? '已定稿' : finalizing ? '确认中…' : '设为定稿'}
            </Button>
            {result.isFinal && hasCoverCodex() && ['16:9','4:3'].map(ratio=>
              <Button key={ratio} type="button" size="sm" variant="outline" disabled={pending || Boolean(unsaved)}
                onClick={()=>generateHorizontal(result,ratio)}>
                <WandSparkles size={14}/>{result.variants?.[ratio] ? '重做' : '生成'} {ratio} 横版
              </Button>)}
            <Button asChild size="sm" variant="outline">{result.imageUrl.startsWith('/')?
              <a href={result.imageUrl} onClick={event=>downloadCover(event,result.imageUrl)} download={(project?.name||'短视频')+'-封面-3x4.'+result.imageUrl.split('.').at(-1)}><Download size={15}/> 下载 3:4 原图</a>:
              <a href={result.imageUrl} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={15}/> 打开原图</a>}
            </Button>
            {result.canvasUrl && <Button asChild size="sm" variant="outline">
              <a href={result.canvasUrl} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={15}/> 打开 LibTV 画布</a>
            </Button>}
          </div>
          {result.expiresAt && !result.isFinal && <p className="cover-cleanup-note">此版本在 {new Date(result.expiresAt).toLocaleString('zh-CN')} 后自动清理，项目正在使用的图片会保留。</p>}
          {(result.variants?.['16:9']?.imageUrl || result.variants?.['4:3']?.imageUrl) && <div className="cover-variants-grid">
            {['16:9', '4:3'].map(ratio => {
              const v = result.variants?.[ratio]
              if (!v?.imageUrl) return null
              return <div key={ratio} className="cover-variant-card">
                <div className="cover-variant-head">
                  <strong>{ratio} 横版</strong>
                  <a href={v.imageUrl} onClick={event=>downloadCover(event,v.imageUrl)} download={(project?.name||'短视频')+'-封面-'+ratio.replace(':','x')+'.'+v.imageUrl.split('.').at(-1)}><Download size={13}/>下载</a>
                </div>
                <img src={v.imageUrl} alt={ratio + ' 横版封面'} referrerPolicy="no-referrer"/>
              </div>
            })}
          </div>}
        </> : !hasCopy ? <div className="cover-empty"><ImageIcon size={24}/><p>本次没有返回封面图。</p></div> : <>
          {result.titles?.length>0 && <section className="cover-copy"><h3>标题候选</h3>
            {result.titles.map((title,index)=><div key={index}><p>{title}</p><Button size="xs" variant="ghost" onClick={()=>copy(title)} aria-label={'复制标题 '+(index+1)}><Copy size={13}/>复制</Button></div>)}
          </section>}
          {result.post && <section className="cover-copy"><div><h3>发布正文</h3><Button size="xs" variant="ghost" onClick={()=>copy(result.post)}><Copy size={13}/>复制</Button></div><p className="cover-post">{result.post}</p></section>}
        </>}
        {project && onSaveOutput && <div className="cover-save">
          <Button type="button" size="sm" variant="outline" onClick={()=>saveOutput()} disabled={pending}>
            {saving?'正在保存…':result.imageUrl?'保存到项目':'保存文案到项目'}
          </Button>
        </div>}
        {feedback && <p role="status">{feedback}</p>}
      </div>}
    </Card>
    </div>
  </div>
}
