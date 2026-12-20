import { hasFiles } from './FileDrop.jsx'
import { copyPlainText } from './clipboard.js'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { watchRefresh } from './background-refresh.js'
import { ArrowLeft, Bot, Check, ChevronDown, ChevronUp, CircleHelp, Clapperboard, Clock3, Copy, Download, Maximize, MessageSquare, Pause, Play, Upload, Volume2, VolumeX, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import { maxVideosPerStage, videoLimit, videoReplacementPrompt, videoReviewLink, videoTypes } from './model.js'
import { runVideoUpload } from './review-transfer.js'
import { reviewDate } from './review-list.js'
import ReviewWorkflow, { ReviewBadge } from './ReviewWorkflow.jsx'
import './video-review.css'
import { useAccount } from './Account.jsx'

const api = '/api/workbench'
function describeChange(change) {
  const action = change.previousText !== undefined
    ? '编辑了意见，原文「' + change.previousText + '」'
    : change.resolved ? '标为已修改' : '改回待修改'
  return reviewDate(change.at) + ' · ' + change.by + ' ' + action
}

const safeFileName = name => name.replace(/[\\/:*?"<>|]/g,'-')
const timecode = seconds => {
  const hundredths = Math.max(0,Math.floor((seconds || 0)*100))
  const remaining = Math.floor(hundredths/100)
  const hours = Math.floor(remaining/3600)
  const pair = value => String(value).padStart(2,'0')
  return (hours ? pair(hours)+':' : '') + pair(Math.floor(remaining/60)%60)+':'+pair(remaining%60)+'.'+pair(hundredths%100)
}

async function parse(response) {
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw Object.assign(new Error(result.error || '暂时无法完成，请重试'), {
    status: response.status, code: result.code, replaceVideoId: result.replaceVideoId, commentsRevision: result.commentsRevision,
  })
  return result
}

function post(action,input) {
  return fetch(api,{ method:'POST',headers:{'Content-Type':'application/json'}, body:JSON.stringify({ action,input }) }).then(parse)
}

let activeUploads = 0
const resumeLabel = pending => pending.ready ? '重试同步' : '继续上传'

export function useVideoUpload({ stage, ensureStage, onUploaded, onBusy }) {
  const [busy,setBusy] = useState(false)
  const {user} = useAccount()
  const controller = useRef(null)
  const pause = () => controller.current?.abort()
  const [progress,setProgress] = useState(null)
  const [estimate,setEstimate] = useState('')
  const [pendingUpload,setPending] = useState(null)
  const [failure,setFailure] = useState(null)
  const pending = pendingUpload?.descriptor.stageId === stage?.id ? pendingUpload : null
  const paused = pending && failure?.paused
  const problem = failure && failure.stageId === stage?.id ? failure.message : ''
  const setProblem = (message, stageId = stage?.id, paused = false) => setFailure(message ? { message, stageId, paused } : null)
  const [dragging,setDragging] = useState(false)

  async function store(file, retry = pending) {
    if ((!stage && !ensureStage) || busy) return
    const { name, size } = retry?.descriptor || file
    if (!name) return
    const extension = name.split('.').at(-1)?.toLowerCase()
    if (!Object.hasOwn(videoTypes,extension) || !size || size > videoLimit) {
      setProblem('请选择 1 GB 以内的 MP4、MOV、M4V、WebM、MKV 或 AVI 视频')
      return
    }
    let replaceVideoId = retry?.descriptor.replaceVideoId
    if (!retry && stage?.videos?.length >= maxVideosPerStage) {
      const oldest = stage.videos[0]
      if (!confirm(videoReplacementPrompt(oldest))) return
      replaceVideoId = oldest.id
    }
    const control = new AbortController()
    controller.current = control
    const bridge = window.webkit?.messageHandlers?.reviewUpload
    if (++activeUploads === 1) bridge?.postMessage(true)
    setBusy(true)
    onBusy?.(true)
    setProgress(retry?.ready ? 100 : Math.floor((retry?.transfer?.offset || 0) * 100 / size))
    setEstimate('')
    setProblem('')
    let targetStage = stage
    try {
      if (!targetStage) targetStage = await ensureStage(file)
      if (!targetStage) return
      const job = retry || { file, descriptor:{ stageId:targetStage.id, name, size, replaceVideoId, accountId:user.id } }
      setPending(job)
      const result = await runVideoUpload(job,control.signal,setProgress,setEstimate)
      setPending(null)
      onUploaded(result, targetStage, {id:job.descriptor.videoId, file:job.file})
    } catch (error) {
      if (control.signal.aborted) setProblem('上传已暂停，可从已保存的位置继续。', targetStage?.id, true)
      else setProblem(error.message || '上传失败，请重试', targetStage?.id)
    } finally {
      if (--activeUploads === 0) bridge?.postMessage(false)
      controller.current = null
      setBusy(false)
      onBusy?.(false)
      setProgress(null)
    }
  }

  const dropProps = (stage || ensureStage) ? {
    onDragEnter(event) {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      if (!busy) setDragging(true)
    },
    onDragOver(event) {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = busy ? 'none' : 'copy'
      if (!busy) setDragging(true)
    },
    onDragLeave(event) {
      if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false)
    },
    onDrop(event) {
      if (!hasFiles(event) && !event.dataTransfer?.files?.length) return
      event.preventDefault()
      event.stopPropagation()
      setDragging(false)
      if (busy) return
      if (event.dataTransfer.files.length > 1) return setProblem('每次只可上传一版视频')
      if (event.dataTransfer.files.length) store(event.dataTransfer.files[0], null)
    },
  } : {}

  return { busy, progress, estimate, pending, paused, problem, setProblem, dragging, store, pause, dropProps }
}

export function VideoDropButton({ stage, onUploaded, onClick, onBusy, disabled, version = false }) {
  const { dropProps, busy, dragging, progress, estimate, problem, pending, paused, store, pause } = useVideoUpload({ stage, onUploaded, onBusy })
  return <span>
    <Button type="button" size="sm" variant={version ? 'default' : 'ghost'} disabled={busy || disabled} onClick={onClick}
      className={'video-drop-trigger' + (dragging ? ' is-dragging' : '')} title="点击或拖入视频" {...(disabled ? {} : dropProps)}>
      {version && <Upload size={15}/>}{busy ? '上传中 ' + (progress || 0) + '%' : dragging ? '松开上传' : version ? '上传新版本' : '上传视频'}
    </Button>
    {busy && !pending?.ready && <Button type="button" size="sm" variant="ghost" onClick={pause}>暂停上传</Button>}
    {busy && estimate && <small className="video-transfer-rate" role="status">{estimate}</small>}
    {problem && <small role={paused ? 'status' : 'alert'} className={paused ? 'video-paused' : 'form-error'}>{problem} {pending && <button type="button" disabled={disabled} onClick={()=>store(null)}>{resumeLabel(pending)}</button>}</small>}
  </span>
}

export function VideoUpload({ stage, onUploaded, onBusy, dropzone = false, uploader }) {
  const picker = useRef(null)
  const local = useVideoUpload({ stage: uploader ? null : stage, onUploaded, onBusy })
  const { busy, progress, estimate, pending, paused, problem, dragging, store, pause, dropProps } = uploader || local
  const videos = stage.videos || []

  return <section className={'video-upload'+(dropzone ? ' video-upload-dropzone' : '')+(!uploader && dragging ? ' is-dragging' : '')} {...(uploader ? {} : dropProps)}>
    <div className="video-upload-head">
      <div>{!dropzone && <strong>审片视频</strong>}<small>点击或拖入 MP4、MOV、M4V、WebM、MKV、AVI · 最大 1 GB</small>
        <small>换网自动重连。中断后 24 小时内，可用原账号在此重选原片续传</small>
      </div>
      <input ref={picker} type="file" accept="video/*,.mp4,.mov,.m4v,.webm,.mkv,.avi" aria-label={stage.kind+'视频文件'} className="sr-only" tabIndex={-1} onChange={event=>{
        const file = event.target.files[0]
        event.target.value=''
        if (file) store(file,null)
      }}/>
      <div className="video-upload-actions">
        {busy && !pending?.ready && <Button type="button" variant="ghost" size="sm" onClick={pause}>暂停上传</Button>}
        {pending && !busy && <Button variant="ghost" size="sm" type="button" onClick={()=>picker.current?.click()}>重新选择</Button>}
        <Button variant="outline" size="sm" type="button" disabled={busy} onClick={()=>pending ? store(null) : picker.current?.click()}>
          <Upload size={15}/>{busy ? '正在上传' : pending ? resumeLabel(pending) : videos.length ? '上传新版本' : '上传视频'}
        </Button>
      </div>
    </div>
    {busy && <div className="video-progress"><progress max="100" value={progress ?? 0}/><span>{progress === 100 ? '正在同步到团队…' : progress+'%'}</span></div>}
    {busy && estimate && <small className="video-transfer-rate" role="status">{estimate}</small>}
    {problem && <p className={paused ? 'video-paused' : 'form-error'} role={paused ? 'status' : 'alert'}>{problem}</p>}
    {[...videos].reverse().map((video,index) => <div className="uploaded-video" key={video.id}>
      <Clapperboard size={16}/><span title={video.name}>第 {videos.length-index} 版 · {video.name}</span>
      <ReviewBadge review={video.review} hasComments={video.hasComments}/>
      <Button size="sm" variant="outline" type="button" asChild><a href={videoReviewLink(stage.id,video.id)}>打开审片</a></Button>
    </div>)}
  </section>
}

export default function VideoReview({ stage, project, video, localFile, reworkOwner, refreshAuth, onReviewUpdated, embedded = false, onVersionChange, onUploaded, onUploadBusy, uploading }) {
  const { user, openAccount } = useAccount()
  const player=useRef(null)
  const screen=useRef(null)
  const note=useRef(null)
  const editBox=useRef(null)
  const command=useRef(null)
  const draftId=useRef(null)
  const draftKey='workbench-review:'+user.id+':'+video.id
  const q=new URLSearchParams({ stage:stage.id,video:video.id })
  const [sourceVersion,setSourceVersion]=useState(0)
  const retryCount=useRef(0)
  const retryTimer=useRef(null)
  const resumeAt=useRef(null)
  const [preferred,setPreferred]=useState(localFile ? 'original' : 'smooth')
  const [localFailed,setLocalFailed]=useState(false)
  const [buffering,setBuffering]=useState(false)
  const processing = video.playbackState === 'processing'
  const ready = video.playbackState === 'ready'
  const quality = ready ? preferred : 'original'
  const file = quality === 'original' && !localFailed ? localFile : null
  const remoteSource = api+'?media=1&'+q+'&quality='+quality+'&retry='+sourceVersion
  const [current,setCurrent]=useState(0)
  const [duration,setDuration]=useState(0)
  const [playing,setPlaying]=useState(false)
  const [muted,setMuted]=useState(false)
  const [mediaError,setMediaError]=useState(false)
  const [pinned,setPinned]=useState(null)
  const [collapsed,setCollapsed]=useState(false)
  const [comments,setComments]=useState(null)
  const [proposals,setProposals]=useState([])
  const [proposalDrafts,setProposalDrafts]=useState({})
  const [orcaBundle,setOrcaBundle]=useState(null)
  const [orcaBusy,setOrcaBusy]=useState(false)
  const [filter,setFilter]=useState('all')
  const [text,setText]=useState(()=>localStorage.getItem(draftKey)||'')
  const author=user.name
  const [editing,setEditing]=useState(null)
  const [editText,setEditText]=useState('')
  const [busy,setBusy]=useState(false)
  const [problem,setProblem]=useState('')
  const [notice,setNotice]=useState('')
  const noticeTimer = useRef()
  useEffect(() => () => clearTimeout(noticeTimer.current), [])
  const reviewUrl = new URL(videoReviewLink(stage.id, video.id), location.href).href
  const linkInput = useRef(null)
  async function copyReviewLink() {
    clearTimeout(noticeTimer.current)
    try {
      await copyPlainText(reviewUrl)
      setNotice('已复制当前版本的审片链接')
      noticeTimer.current = setTimeout(() => setNotice(''), 2200)
    } catch {
      linkInput.current.select()
      setNotice('已选中链接，请手动复制')
    }
  }
  const uploader = useVideoUpload({
    stage,
    onBusy: onUploadBusy,
    onUploaded(next, targetStage, local) {
      if (onUploaded) onUploaded(next, targetStage, local)
      else {
        onReviewUpdated(next)
        const latest = next.stages.find(item => item.id === stage.id)?.videos?.at(-1)
        if (latest) {
          if (onVersionChange) onVersionChange(latest.id)
          else location.hash = videoReviewLink(stage.id, latest.id)
        }
      }
    },
  })
  const time=pinned??current

  async function refreshComments(signal) {
    try {
      const [result, propRes]=await Promise.all([
        fetch(api+'?comments=1&'+q,{ signal }).then(parse),
        fetch(api+'?proposals=1&'+q,{ signal }).then(parse).catch(()=>({ items: [] })),
      ])
      setComments(current=>current && current.revision >= result.revision ? current : result)
      setProposals(Array.isArray(propRes?.items) ? propRes.items : [])
      return result
    } catch (error) {
      if (error.name === 'AbortError') return
      if (error.status === 401) await refreshAuth()
      else setProblem(error.message)
    }
  }

  async function issueOrcaTask() {
    if (orcaBusy) return
    setOrcaBusy(true)
    setProblem('')
    try {
      const { bundle } = await post('orca.issueReviewToken', { stageId: stage.id, videoId: video.id })
      setOrcaBundle(bundle)
      const payload = JSON.stringify(bundle)
      await copyPlainText(payload).catch(() => {})
      clearTimeout(noticeTimer.current)
      setNotice(`已生成并复制当前版本（${project.name} · 第 ${version} 版）的任务口令，可在 ORCA 右侧面板粘贴绑定`)
      noticeTimer.current = setTimeout(() => setNotice(''), 4200)
    } catch (error) {
      if (error.status === 401) await refreshAuth()
      else setProblem(error.message)
    } finally {
      setOrcaBusy(false)
    }
  }

  async function handleProposalDecision(proposal, decision) {
    if (busy) return
    setBusy(true)
    setProblem('')
    const editedText = proposalDrafts[proposal.id] ?? proposal.text
    try {
      const res = await post('orca.decideProposal', {
        stageId: stage.id,
        videoId: video.id,
        proposalId: proposal.id,
        decision,
        ...(decision === 'confirm' ? {
          text: editedText,
          time: proposal.time,
          expectedRevision: comments?.revision ?? proposal.baseRevision,
        } : {}),
      })
      if (res.comments) setComments(res.comments)
      if (Array.isArray(res.proposals)) setProposals(res.proposals)
      setProposalDrafts(cur => { const { [proposal.id]: _, ...rest } = cur; return rest })
      clearTimeout(noticeTimer.current)
      setNotice(decision === 'confirm' ? `已确认写入批注（提交人：${user.name}）` : '已取消该条待确认意见，未写入团队记录')
      noticeTimer.current = setTimeout(() => setNotice(''), 3200)
    } catch (error) {
      if (error.status === 401) await refreshAuth()
      else if (error.code === 'PROPOSAL_REVISION_CHANGED') {
        await refreshComments()
        setProblem(error.message)
      } else {
        setProblem(error.message)
      }
    } finally {
      setBusy(false)
    }
  }

  useEffect(()=>{
    const controller=new AbortController()
    refreshComments(controller.signal)
    const stop=watchRefresh(()=>refreshComments(controller.signal),3000)
    return ()=>{
      controller.abort()
      stop()
    }
  },[video.id])

  // 切走时暂停，保留播放器、缓冲和当前帧，回到审片时无需重新装载视频。
  useLayoutEffect(() => {
    const media = player.current
    return () => {
      clearTimeout(retryTimer.current)
      media.pause()
      if (resumeAt.current) resumeAt.current.play = false
    }
  }, [])

  // Keep the element in place across quality changes, including in fullscreen.
  useLayoutEffect(() => {
    const media = player.current
    if (!file && media.getAttribute('src') === remoteSource) return
    clearTimeout(retryTimer.current)
    const source = file ? URL.createObjectURL(file) : remoteSource
    resumeAt.current ??= {time:media.currentTime, play:!media.paused && !media.ended}
    setMediaError(false)
    setBuffering(false)
    media.src = source
    if (resumeAt.current.play) play(media)
    if (file) return () => URL.revokeObjectURL(source)
  }, [file, remoteSource])

  function loaded(media) {
    const restore = resumeAt.current
    resumeAt.current = null
    if (restore?.time) media.currentTime = Math.min(restore.time,media.duration)
    setDuration(media.duration)
    setMediaError(false)
  }

  function handleMediaError() {
    const media = player.current
    if (!media?.error) return
    resumeAt.current ??= {time:media.currentTime || current, play:playing}
    setBuffering(false)
    if (file) setLocalFailed(true)
    if (quality === 'original' && (file || ready)) {
      setPreferred('smooth')
      return
    }
    if (processing) return
    if (retryCount.current < 2) {
      retryCount.current += 1
      retryTimer.current = setTimeout(() => setSourceVersion(v => v + 1), retryCount.current * 900)
      return
    }
    setPlaying(false)
    setMediaError(true)
  }

  useEffect(()=>{ localStorage.setItem(draftKey,text) },[draftKey,text])

  function seek(value) {
    const element=player.current
    if (!element || !Number.isFinite(element.duration)) return
    const next=Math.max(0,Math.min(element.duration,value))
    element.currentTime=next
    setCurrent(next)
    setPinned(null)
  }

  function play(media) {
    media.play().catch(error => {
      if (error.name === 'AbortError' || media.error) return
      setPlaying(false)
      setBuffering(false)
      if (error.name !== 'NotAllowedError') setMediaError(true)
    })
  }

  function toggle() {
    const element=player.current
    if (!element) return
    if (element.paused) play(element)
    else element.pause()
  }

  function pin(focus=false) {
    if (!duration) return
    const element=player.current
    element.pause()
    setPinned(element.currentTime)
    if (focus) { setCollapsed(false); requestAnimationFrame(()=>note.current?.focus()) }
  }

  async function update(input) {
    if (busy || !comments) return false
    setBusy(true)
    setProblem('')
    try {
      const result=await post('comments.update',{
        ...input, stageId:stage.id,videoId:video.id,revision:comments.revision,
      })
      setComments(current=>current && current.revision > result.revision ? current : result)
      if (embedded && Boolean(result.items.length) !== Boolean(comments.items.length)) {
        refreshAuth().catch(error => setProblem(error.message))
      }
      return true
    } catch (error) {
      if (error.status === 401) await refreshAuth()
      if (error.status === 409) await refreshComments()
      setProblem(error.message)
      return false
    } finally { setBusy(false) }
  }

  async function add() {
    if (!text.trim() || !duration || busy || !comments) return
    draftId.current ||= crypto.randomUUID()
    if (await update({ operation:'add',id:draftId.current,text,time })) {
      draftId.current=null
      setText('')
      setPinned(null)
    }
  }

  async function saveEdit() {
    if (!editing || !editText.trim() || busy || !comments) return
    if (await update({ operation:'edit',id:editing.id,text:editText,time:editing.time })) {
      setEditing(null)
      setEditText('')
    }
  }

  const isPlainEnter = event =>
    event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229

  async function updateReview(action, input) {
    try {
      const result = await post(action, { ...input, stageId: stage.id, videoId: video.id })
      onReviewUpdated(result)
    } catch (error) {
      if (error.status === 401 || error.status === 409) await refreshAuth().catch(() => {})
      throw error
    }
  }

  useLayoutEffect(() => {
    if (!editing) return
    const element = editBox.current
    element.focus()
    element.setSelectionRange(element.value.length, element.value.length)
  }, [editing])

  function edit(comment) {
    seek(comment.time)
    player.current?.pause()
    setEditing(comment)
    setEditText(comment.text)
  }

  command.current = event => {
    if (event.target.closest?.('.review-workflow')) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      if (event.target === editBox.current) saveEdit()
      else add()
      return
    }
    if (event.metaKey || event.ctrlKey || event.altKey || /INPUT|TEXTAREA|SELECT|BUTTON|VIDEO/.test(event.target.tagName) || event.target.isContentEditable) return
    if (event.code === 'Space') { event.preventDefault(); toggle() }
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault(); seek((player.current?.currentTime||0)+(event.key === 'ArrowLeft' ? -5 : 5))
    } else if (event.key.toLowerCase() === 'c') { event.preventDefault(); pin(true) }
  }
  useEffect(()=>{
    const keydown=event=>command.current?.(event)
    addEventListener('keydown',keydown)
    return ()=>removeEventListener('keydown',keydown)
  },[])

  const items=[...(comments?.items||[])].sort((a,b)=>a.time-b.time || a.createdAt.localeCompare(b.createdAt))
  const openItems=items.filter(item=>!item.resolved)
  const resolvedItems=items.filter(item=>item.resolved)
  const complete=resolvedItems.length
  const shown=filter==='all' ? items : filter==='open' ? openItems : resolvedItems
  const version=(stage.videos||[]).findIndex(item=>item.id===video.id)+1

  const renderComment = item => <article className={'footage-comment'+(item.resolved?' is-resolved':'')} key={item.id}>
    <div><span className="topic-avatar" title={item.author}>{item.author.slice(-2)}</span>{item.author.length > 2 && <strong>{item.author}</strong>}<div className="footage-comment-time"><button className="review-seek" aria-label={'跳转到 '+timecode(item.time)} onClick={()=>seek(item.time)}>跳转</button><span className="footage-time">{timecode(item.time)}</span></div></div>
    {editing?.id === item.id ? <div className="footage-inline-edit">
      <textarea ref={editBox} value={editText} maxLength={4000} rows={2} aria-label="编辑修改意见"
        onChange={event=>setEditText(event.target.value)}
        onKeyDown={event=>{
          if (isPlainEnter(event)) { event.preventDefault(); saveEdit() }
          else if (event.key === 'Escape') { event.preventDefault(); setEditing(null); setEditText('') }
        }}/>
      <div className="footage-inline-edit-actions">
        <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={()=>{setEditing(null);setEditText('')}}>取消</Button>
        <Button size="sm" type="button" disabled={busy||!editText.trim()||!comments} onClick={saveEdit}><Check size={14}/>{busy?'正在保存…':'保存'}</Button>
      </div>
    </div> : <p>{item.text}</p>}
    {item.history?.length > 0
      ? <details className="review-note-history">
          <summary>修改记录 · {item.history.length}</summary>
          <div>{reviewDate(item.createdAt)} · {item.author} 提出意见</div>
          {item.history.map((change, i) => <div key={i}>{describeChange(change)}</div>)}
        </details>
      : <div className="review-note-history">{reviewDate(item.createdAt)}</div>}
    <footer>
      <button disabled={busy} onClick={()=>edit(item)}>编辑</button>
      <button disabled={busy} onClick={()=>{ if(confirm('删除这条批注？')) { if (editing?.id === item.id) { setEditing(null); setEditText('') } update({ operation:'delete',id:item.id }) } }}>删除</button>
      <div className="review-comment-status" role="group" aria-label="修改状态"><button disabled={busy} aria-pressed={!item.resolved} onClick={()=>{if(item.resolved) update({ operation:'status',id:item.id,resolved:false })}}>待修改</button><button disabled={busy} aria-pressed={item.resolved} onClick={()=>{if(!item.resolved) update({ operation:'status',id:item.id,resolved:true })}}><Check size={12}/>已修改</button></div>
    </footer>
  </article>

  function download() {
    const csv=cell=>'"'+String(cell).replaceAll('"','""').replace(/^[=+@-]/,"'$&")+'"'
    const lines=[['时间','署名','状态','批注','评论时间','修改记录'],...items.map(c=>[timecode(c.time),c.author,c.resolved?'已修改':'未修改',c.text,reviewDate(c.createdAt),c.history?.map(describeChange).join('\n') || ''])]
    const url=URL.createObjectURL(new Blob(['\uFEFF'+lines.map(row=>row.map(csv).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}))
    const link=document.createElement('a')
    link.href=url
    link.download=safeFileName(project.name+'-'+stage.kind+'-第'+version+'版-批注.csv')
    link.click()
    setTimeout(()=>URL.revokeObjectURL(url),1000)
  }

  return <div className={'footage-review'+(embedded ? ' footage-embedded' : '')}>
    <header className="footage-header">
      {!embedded && <Button variant="outline" size="sm" asChild><a href="#review"><ArrowLeft size={15}/>审片中台</a></Button>}
      <div className="footage-title"><p>{project.name} / {stage.kind} / 第 {version} 版</p><h1>{video.name}</h1></div>
      {(stage.videos?.length || 0)>1 && <label className="footage-version">版本<select aria-label="审片版本" disabled={uploading || uploader.busy} value={video.id} onChange={event=>{if (onVersionChange) onVersionChange(event.target.value); else location.hash=videoReviewLink(stage.id,event.target.value)}}>
        {stage.videos.map((item,index)=><option key={item.id} value={item.id}>第 {index+1} 版</option>)}
      </select></label>}
      <div className="footage-link">
        <input ref={linkInput} aria-label="当前审片链接" readOnly value={reviewUrl} onFocus={event => event.target.select()}/>
        <Button type="button" size="sm" variant="ghost" onClick={copyReviewLink}><Copy size={14}/>复制审片链接</Button>
        <Button type="button" size="sm" variant="outline" disabled={orcaBusy} onClick={issueOrcaTask} title="签发仅限当前视频版本的短期任务凭证，交给 ORCA 右侧助手整理修改清单"><Bot size={14}/>{orcaBusy ? '连接中…' : '交给助手'}</Button>
      </div>
      {!embedded && user && <button type="button" className="mobile-account-pill" onClick={openAccount} aria-label={`账号：${user.name}`}>
        <span className="mobile-account-avatar">{user.name.slice(-2)}</span>
      </button>}
    </header>
    {orcaBundle && orcaBundle.video?.id === video.id && <div className="footage-notice" role="region" aria-label="ORCA 任务绑定凭证" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
      <span><strong>已绑定当前版本：</strong>{orcaBundle.project.name} / {orcaBundle.stage.kind} / 第 {orcaBundle.video.version} 版（短期单版本有效，切页或退出登录自动隔离）</span>
      <span style={{ display: 'inline-flex', gap: '6px' }}>
        <Button type="button" size="xs" variant="outline" onClick={() => copyPlainText(JSON.stringify(orcaBundle)).then(() => setNotice('已再次复制任务绑定口令'))}><Copy size={12}/>复制绑定口令</Button>
        <Button type="button" size="xs" variant="ghost" onClick={() => setOrcaBundle(null)} aria-label="关闭绑定提示"><X size={13}/></Button>
      </span>
    </div>}
    {notice && <p className="footage-notice" role="status">{notice}</p>}
    <div className="footage-layout">
      <section className="footage-left">
        <div className={'footage-player'+(uploader.dragging ? ' is-dragging' : '')} ref={screen} {...uploader.dropProps}>
          <div className="footage-screen">
            <video ref={player} preload={processing && !file ? 'none' : 'auto'} playsInline aria-label="待审阅视频"
              onLoadedMetadata={event=>loaded(event.currentTarget)} onTimeUpdate={event=>setCurrent(event.currentTarget.currentTime)}
              onWaiting={()=>setBuffering(true)} onPlaying={()=>{retryCount.current=0;setBuffering(false);setPlaying(true)}}
              onPlay={()=>setPlaying(true)} onPause={()=>{setPlaying(false);setBuffering(false)}} onEnded={()=>setPlaying(false)} onError={handleMediaError} onClick={toggle}/>
            {!playing && !mediaError && !uploader.dragging && !uploader.busy && <button className="footage-play" onClick={toggle} aria-label="播放视频"><Play size={25} fill="currentColor"/></button>}
            {playing && buffering && <span className="footage-buffering" role="status">正在缓冲…</span>}
            {mediaError && !uploader.dragging && !uploader.busy && <div className="footage-error"><p>视频加载遇到波动，可点击重新加载。</p><button onClick={()=>{retryCount.current=0;setMediaError(false);setSourceVersion(value=>value+1)}}>重新加载视频</button></div>}
            {(uploader.dragging || uploader.busy) && <div className="footage-drop-overlay" role="status">
              <Upload size={26}/>
              <strong>{uploader.busy ? (uploader.progress === 100 ? '正在同步到团队…' : '正在上传新版本 ' + (uploader.progress ?? 0) + '%') : '松开上传为新版本'}</strong>
              <small>{uploader.busy ? uploader.estimate : '点击或拖入 MP4、MOV、M4V、WebM、MKV、AVI · 最大 1 GB'}</small>
              {uploader.busy && !uploader.pending?.ready && <Button type="button" variant="outline" size="sm" onClick={uploader.pause}>暂停上传</Button>}
              {uploader.busy && <progress max="100" value={uploader.progress ?? 0}/>}
            </div>}
          </div>
        <div className="footage-controls">
            <input type="range" min="0" max={duration} step="0.01" value={Math.min(current,duration)} disabled={!duration} onChange={event=>seek(Number(event.target.value))} aria-label="视频进度"/>
            <div className="footage-markers">{duration>0&&items.map(item=><button key={item.id} style={{ left:Math.min(item.time/duration*100,100)+'%' }} title={item.text}
              aria-label={'跳到批注 '+timecode(item.time)} onClick={()=>seek(item.time)}/>)}</div>
            <div className="footage-control-row">
              <button onClick={toggle} aria-label={playing?'暂停':'播放'}>{playing?<Pause size={18}/>:<Play size={18}/>}</button>
              <button onClick={()=>seek(current-5)} aria-label="后退五秒">−5 秒</button>
              <button onClick={()=>seek(current+5)} aria-label="前进五秒">+5 秒</button>
              <span>{timecode(current)} <i>/</i> {timecode(duration)}</span>
              <div className="footage-settings">
                <label className="footage-speed"><select aria-label="播放速度" defaultValue="1" onChange={event=>{player.current.defaultPlaybackRate=player.current.playbackRate=Number(event.target.value)}}>
                  {[0.5,0.75,1,1.25,1.5,2].map(speed=><option value={speed} key={speed}>{speed} 倍</option>)}
                </select></label>
                {ready && <select className="footage-quality" aria-label="播放画质" value={quality} onChange={event=>{retryCount.current=0;setPreferred(event.target.value)}}>
                  <option value="smooth">流畅</option>
                  <option value="original">{localFile && !localFailed ? '本机原片' : '原片'}</option>
                </select>}
                {processing && <span className="footage-preparing">{file ? '本机原片' : '流畅版准备中'}</span>}
                <button onClick={()=>{ const value=!player.current.muted; player.current.muted=value;setMuted(value) }} aria-label={muted?'开启声音':'静音'}>{muted?<VolumeX size={17}/>:<Volume2 size={17}/>}</button>
                <button onClick={()=>{ if (document.fullscreenElement) document.exitFullscreen(); else if(screen.current.requestFullscreen) screen.current.requestFullscreen().catch(()=>{}); else player.current.webkitEnterFullscreen?.() }} aria-label="全屏"><Maximize size={17}/></button>
              </div>
            </div>
          </div>
        </div>
        {uploader.problem && <div className={'footage-upload-error'+(uploader.paused ? ' video-paused' : '')} role={uploader.paused ? 'status' : 'alert'}><span>{uploader.problem}</span>{uploader.pending && <Button size="sm" variant="outline" onClick={()=>uploader.store(null)}>{resumeLabel(uploader.pending)}</Button>}<button type="button" onClick={()=>uploader.setProblem('')}>关闭</button></div>}
        <div className="footage-hints"><span><CircleHelp size={15}/> <kbd>空格</kbd>播放 / 暂停 <kbd>←</kbd><kbd>→</kbd> 前后 5 秒 <kbd>C</kbd> 暂停并批注</span><Button size="sm" variant="ghost" onClick={download} disabled={!items.length}><Download size={15}/>导出批注</Button></div>
      </section>
      <Card className="footage-notes">
        <div className="review-notes-heading"><h2>修改意见</h2><div className="sr-only" role="status"><span>共 <b>{items.length}</b> 条</span><span>待修改 <b>{items.length-complete}</b> 条</span><span>已修改 <b>{complete}</b> 条</span></div></div>
        <div className="footage-filters" aria-label="批注状态">
          {[['all','全部',items.length],['open','待修改',items.length-complete],['resolved','已修改',complete]].map(([key,label,count])=><button key={key} aria-pressed={filter===key} onClick={()=>setFilter(key)}>{label} <span>{count}</span></button>)}
        </div>
        {proposals.length > 0 && <section className="footage-proposals" aria-label="待确认助手补充意见" style={{ padding: '10px 12px', borderBottom: '1px solid var(--border)', background: 'var(--muted)' }}>
          <div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '6px' }}>待确认新增意见（{proposals.length} 条 · 确认后才会写入当前第 {version} 版）</div>
          {proposals.map(prop => <article key={prop.id} style={{ background: 'var(--card)', border: '1px solid var(--border)', borderRadius: '8px', padding: '8px 10px', marginBottom: '6px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '4px' }}>
              <button type="button" className="review-seek" onClick={() => seek(prop.time)}><Clock3 size={12}/> {prop.timecode || timecode(prop.time)}（点此核对画面）</button>
              <span>来自：{prop.proposedBy?.name || '助手草稿'}</span>
            </div>
            <textarea rows={2} maxLength={4000} aria-label="编辑待确认补充意见" style={{ width: '100%', fontSize: '13px', marginBottom: '6px' }}
              value={proposalDrafts[prop.id] ?? prop.text}
              onChange={e => setProposalDrafts(cur => ({ ...cur, [prop.id]: e.target.value }))}/>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
              <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => handleProposalDecision(prop, 'cancel')}>取消</Button>
              <Button type="button" size="xs" disabled={busy || !(proposalDrafts[prop.id] ?? prop.text).trim()} onClick={() => handleProposalDecision(prop, 'confirm')}><Check size={12}/>确认写入批注</Button>
            </div>
          </article>)}
        </section>}
        <div className="footage-comment-list" aria-live="polite">
          {!comments ? <div className="footage-empty">{problem?'暂时无法读取批注':'正在读取批注…'}{problem&&<Button size="sm" variant="outline" onClick={()=>refreshComments()}>重试</Button>}</div>
            : shown.length===0 ? <div className="footage-empty"><MessageSquare size={25}/><strong>{items.length?'此状态暂无批注':'停在这里，说说怎么改'}</strong>{!items.length&&<span>播放到需要修改的位置，在下方写下意见。</span>}</div>
            : filter==='all' ? <>
              {openItems.map(renderComment)}
              {resolvedItems.length > 0 && <section className="footage-resolved-section" aria-label="已修改">
                <div className="footage-resolved-heading"><span><Check size={12}/>已修改</span><small>{resolvedItems.length} 条</small></div>
                {resolvedItems.map(renderComment)}
              </section>}
            </> : shown.map(renderComment)}
        </div>
        <form className="footage-composer" onSubmit={event=>{event.preventDefault();add()}}>
          <div className="footage-composer-head"><strong>写修改意见</strong>
            <button className="review-seek" type="button" onClick={()=>seek(time)} disabled={!duration}>跳转</button>
            <button className="footage-time" type="button" onClick={()=>pin()} disabled={!duration} title="取视频当前时间"><Clock3 size={13}/>{timecode(time)}</button>
            <button type="button" className="footage-collapse" aria-label={collapsed?'展开输入框':'收起输入框'} aria-expanded={!collapsed} onClick={()=>setCollapsed(value=>!value)}>{collapsed?<ChevronDown size={17}/>:<ChevronUp size={17}/>}</button>
          </div>
          {!collapsed && <>
            <textarea ref={note} value={text} maxLength={4000} onChange={event=>setText(event.target.value)} onFocus={()=>{if(pinned===null) pin()}} onKeyDown={event=>{if (isPlainEnter(event)) { event.preventDefault(); add() }}} aria-label="修改意见" placeholder="这里需要怎么改？回车发送，Shift + 回车换行"/>
            <div className="footage-composer-actions">
              <span className="account-composer-person" title={user.name}><span className="topic-avatar">{user.name.slice(-2)}</span>{user.name.length > 2 && user.name}</span>
              <Button size="sm" disabled={busy||!text.trim()||!duration||!comments}><Check size={15}/>{busy?'正在保存…':'发送'}</Button>
            </div>
          </>}
          {problem && <p role="alert" className="form-error">{problem}</p>}
        </form>
      </Card>
    </div>
    <ReviewWorkflow video={video} kind={stage.kind} latest={stage.videos?.at(-1)?.id === video.id} reworkOwner={reworkOwner}
      initialSubmitter={author} onAction={updateReview} onRefresh={refreshAuth}/>
  </div>
}
