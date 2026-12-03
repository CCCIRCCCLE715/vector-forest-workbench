import React, { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Check, ChevronDown, ChevronUp, CircleHelp, Clapperboard, Clock3, Copy, Download, Maximize, MessageSquare, Pause, Play, Upload, Volume2, VolumeX } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import { videoLimit, videoReviewLink, videoTypes } from './model.js'
import ReviewWorkflow, { ReviewBadge } from './ReviewWorkflow.jsx'
import './video-review.css'

const api = '/api/workbench'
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
  if (!response.ok) throw Object.assign(new Error(result.error || '暂时无法完成，请重试'), { status:response.status })
  return result
}

function post(action,input) {
  return fetch(api,{ method:'POST',headers:{'Content-Type':'application/json'}, body:JSON.stringify({ action,input }) }).then(parse)
}

export function VideoUpload({ stage, onUploaded, onBusy }) {
  const picker = useRef(null)
  const [busy,setBusy] = useState(false)
  const [progress,setProgress] = useState(null)
  const [pending,setPending] = useState(null)
  const [problem,setProblem] = useState('')
  const videos = stage.videos || []

  async function store(file, retry = pending) {
    const descriptor = retry || (file && { stageId:stage.id, name:file.name, size:file.size })
    if (!descriptor) return
    const extension = descriptor.name.split('.').at(-1)?.toLowerCase()
    if (!Object.hasOwn(videoTypes,extension) || !descriptor.size || descriptor.size > videoLimit) {
      setProblem('请选择 1 GB 以内的 MP4、MOV 或 WebM 视频')
      return
    }
    setBusy(true)
    onBusy?.(true)
    setProgress(retry ? 100 : 0)
    setProblem('')
    try {
      let uploaded = retry
      if (!uploaded) {
        const target = await post('video.begin',descriptor)
        if (target.local) {
          const query = new URLSearchParams({ upload:'1',stage:stage.id,video:target.id,ext:extension })
          await fetch(api+'?'+query,{ method:'PUT',headers:{'Content-Type':target.type},body:file }).then(parse)
        } else {
          const { put } = await import('@vercel/blob/client')
          await put(target.pathname,file,{
            access:'private', token:target.token, contentType:target.type, multipart:file.size > 8*1024*1024,
            onUploadProgress:({percentage})=>setProgress(Math.round(percentage)),
          })
        }
        uploaded = { ...descriptor, videoId:target.id }
        setPending(uploaded)
      }
      setProgress(100)
      let result
      for (let attempt=0; attempt<3; attempt++) {
        try {
          result = await post('video.commit',uploaded)
          break
        } catch (error) {
          if (error.status !== 409 || attempt === 2) throw error
          await new Promise(resolve => setTimeout(resolve,250*(attempt+1)))
        }
      }
      setPending(null)
      onUploaded(result)
    } catch (error) {
      setProblem(error.message || '上传失败，请重试')
    } finally {
      setBusy(false)
      onBusy?.(false)
      setProgress(null)
    }
  }

  return <section className="video-upload">
    <div className="video-upload-head">
      <div><strong>审片视频</strong><small>支持 MP4、MOV、WebM，单个文件上限 1 GB</small></div>
      <input ref={picker} type="file" accept=".mp4,.mov,.webm" aria-label={stage.kind+'视频文件'} className="sr-only" tabIndex={-1} onChange={event=>{
        const file = event.target.files[0]
        event.target.value=''
        if (file) store(file,null)
      }}/>
      <Button variant="outline" size="sm" type="button" disabled={busy} onClick={()=>pending ? store(null) : picker.current?.click()}>
        <Upload size={15}/>{busy ? '正在上传' : pending ? '重试生成链接' : videos.length ? '上传新版本' : '上传视频'}
      </Button>
    </div>
    {busy && <div className="video-progress"><progress max="100" value={progress ?? 0}/><span>{progress === 100 ? '正在生成链接…' : progress+'%'}</span></div>}
    {problem && <p className="form-error" role="alert">{problem}</p>}
    {[...videos].reverse().map((video,index) => <div className="uploaded-video" key={video.id}>
      <Clapperboard size={16}/><span title={video.name}>第 {videos.length-index} 版 · {video.name}</span>
      <ReviewBadge review={video.review}/>
      <Button size="sm" variant="outline" type="button" asChild><a href={videoReviewLink(stage.id,video.id)}>打开审片</a></Button>
    </div>)}
  </section>
}

export default function VideoReview({ stage, project, video, reworkOwner, refreshAuth, onReviewUpdated }) {
  const player=useRef(null)
  const screen=useRef(null)
  const note=useRef(null)
  const command=useRef(null)
  const draftId=useRef(null)
  const draftKey='workbench-review:'+video.id
  const q=new URLSearchParams({ stage:stage.id,video:video.id })
  const [sourceVersion,setSourceVersion]=useState(0)
  const [current,setCurrent]=useState(0)
  const [duration,setDuration]=useState(0)
  const [playing,setPlaying]=useState(false)
  const [muted,setMuted]=useState(false)
  const [mediaError,setMediaError]=useState(false)
  const [pinned,setPinned]=useState(null)
  const [collapsed,setCollapsed]=useState(false)
  const [comments,setComments]=useState(null)
  const [filter,setFilter]=useState('all')
  const [text,setText]=useState(()=>localStorage.getItem(draftKey)||'')
  const [author,setAuthor]=useState(()=>localStorage.getItem('workbench-review-author')||'')
  const [editing,setEditing]=useState(null)
  const [busy,setBusy]=useState(false)
  const [problem,setProblem]=useState('')
  const [notice,setNotice]=useState('')
  const time=pinned??current

  async function refreshComments(signal) {
    try {
      const result=await fetch(api+'?comments=1&'+q,{ signal }).then(parse)
      setComments(current=>current && current.revision > result.revision ? current : result)
      return result
    } catch (error) {
      if (error.name === 'AbortError') return
      if (error.status === 401) await refreshAuth()
      else setProblem(error.message)
    }
  }

  useEffect(()=>{
    const controller=new AbortController()
    refreshComments(controller.signal)
    const refresh=()=>{ if (!document.hidden) refreshComments(controller.signal) }
    const timer=setInterval(refresh,12000)
    addEventListener('focus',refresh)
    return ()=>{ controller.abort(); clearInterval(timer); removeEventListener('focus',refresh) }
  },[video.id])

  useEffect(()=>{ if (!editing) localStorage.setItem(draftKey,text) },[draftKey,text,editing])
  useEffect(()=>{ localStorage.setItem('workbench-review-author',author) },[author])

  function seek(value) {
    const element=player.current
    if (!element || !Number.isFinite(element.duration)) return
    const next=Math.max(0,Math.min(element.duration,value))
    element.currentTime=next
    setCurrent(next)
    if (!editing) setPinned(null)
  }

  function toggle() {
    const element=player.current
    if (!element) return
    if (element.paused) element.play().catch(()=>setMediaError(true))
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
      return true
    } catch (error) {
      if (error.status === 401) await refreshAuth()
      if (error.status === 409) await refreshComments()
      setProblem(error.message)
      return false
    } finally { setBusy(false) }
  }

  async function add() {
    if ((!author.trim() && !editing) || !text.trim() || !duration || busy || !comments) return
    draftId.current ||= crypto.randomUUID()
    if (await update({ operation:editing ? 'edit' : 'add',id:editing?.id || draftId.current,text,author:editing?.author || author,time })) {
      draftId.current=null
      setText(editing ? localStorage.getItem(draftKey)||'' : '')
      setEditing(null)
      setPinned(null)
    }
  }

  async function updateReview(action, input) {
    try {
      const result = await post(action, { ...input, stageId: stage.id, videoId: video.id })
      onReviewUpdated(result)
    } catch (error) {
      if (error.status === 401 || error.status === 409) await refreshAuth().catch(() => {})
      throw error
    }
  }

  function edit(comment) {
    seek(comment.time)
    player.current?.pause()
    setEditing(comment)
    setPinned(comment.time)
    setText(comment.text)
    setCollapsed(false)
    requestAnimationFrame(()=>note.current?.focus())
  }

  command.current = event => {
    if (event.target.closest?.('.review-workflow')) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault(); add(); return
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
  const complete=items.filter(item=>item.resolved).length
  const shown=items.filter(item=>filter==='all' || (filter==='resolved')===item.resolved)
  const version=(stage.videos||[]).findIndex(item=>item.id===video.id)+1

  function download() {
    const csv=cell=>'"'+String(cell).replaceAll('"','""').replace(/^[=+@-]/,"'$&")+'"'
    const lines=[['时间','署名','状态','批注'],...items.map(c=>[timecode(c.time),c.author,c.resolved?'已修改':'未修改',c.text])]
    const url=URL.createObjectURL(new Blob(['\uFEFF'+lines.map(row=>row.map(csv).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}))
    const link=document.createElement('a')
    link.href=url
    link.download=safeFileName(project.name+'-'+stage.kind+'-第'+version+'版-批注.csv')
    link.click()
    setTimeout(()=>URL.revokeObjectURL(url),1000)
  }

  return <main className="footage-review">
    <header className="footage-header">
      <Button variant="outline" size="sm" asChild><a href={'#studio/' + project.id + '/' + (stage.kind === '口播粗剪' ? 'aroll' : 'fine')}><ArrowLeft size={15}/>项目协作</a></Button>
      <div className="footage-title"><p>{project.name} / {stage.kind} / 第 {version} 版</p><h1>{video.name}</h1></div>
      {(stage.videos?.length || 0)>1 && <label className="footage-version">版本<select value={video.id} onChange={event=>{location.hash=videoReviewLink(stage.id,event.target.value)}}>
        {stage.videos.map((item,index)=><option key={item.id} value={item.id}>第 {index+1} 版</option>)}
      </select></label>}
      <Button variant="outline" size="sm" onClick={async()=>{
        try { await navigator.clipboard.writeText(location.href); setNotice('审片链接已复制') }
        catch { setNotice('请从地址栏复制审片链接') }
      }}><Copy size={15}/>复制审片链接</Button>
    </header>
    {notice && <p className="footage-notice" role="status">{notice}</p>}
    <ReviewWorkflow video={video} kind={stage.kind} latest={stage.videos?.at(-1)?.id === video.id} reworkOwner={reworkOwner}
      initialSubmitter={author} onAction={updateReview} onRefresh={refreshAuth}/>
    <div className="footage-layout">
      <section className="footage-left">
        <div className="footage-player" ref={screen}>
          <div className="footage-screen">
            <video key={sourceVersion} ref={player} src={api+'?media=1&'+q+'&retry='+sourceVersion} preload="metadata" playsInline aria-label="待审阅视频"
              onLoadedMetadata={event=>{setDuration(event.currentTarget.duration);setMediaError(false)}} onTimeUpdate={event=>setCurrent(event.currentTarget.currentTime)}
              onPlay={()=>setPlaying(true)} onPause={()=>setPlaying(false)} onEnded={()=>setPlaying(false)} onError={()=>setMediaError(true)} onClick={toggle}/>
            {!playing && !mediaError && <button className="footage-play" onClick={toggle} aria-label="播放视频"><Play size={25} fill="currentColor"/></button>}
            {mediaError && <div className="footage-error"><p>视频暂时无法播放。若重试后仍失败，请使用 H.264 编码的 MP4。</p><button onClick={()=>{setMediaError(false);setSourceVersion(value=>value+1)}}>重新加载视频</button></div>}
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
              <label className="footage-speed"><select aria-label="播放速度" defaultValue="1" onChange={event=>{player.current.playbackRate=Number(event.target.value)}}>
                {[0.5,0.75,1,1.25,1.5,2].map(speed=><option value={speed} key={speed}>{speed} 倍</option>)}
              </select></label>
              <button onClick={()=>{ const value=!player.current.muted; player.current.muted=value;setMuted(value) }} aria-label={muted?'开启声音':'静音'}>{muted?<VolumeX size={17}/>:<Volume2 size={17}/>}</button>
              <button onClick={()=>{ if (document.fullscreenElement) document.exitFullscreen(); else if(screen.current.requestFullscreen) screen.current.requestFullscreen().catch(()=>{}); else player.current.webkitEnterFullscreen?.() }} aria-label="全屏"><Maximize size={17}/></button>
            </div>
          </div>
        </div>
        <div className="footage-hints"><span><CircleHelp size={15}/> <kbd>空格</kbd>播放 / 暂停 <kbd>←</kbd><kbd>→</kbd> 前后 5 秒 <kbd>C</kbd> 暂停并批注</span><Button size="sm" variant="ghost" onClick={download} disabled={!items.length}><Download size={15}/>导出批注</Button></div>
      </section>
      <Card className="footage-notes">
        <div className="footage-filters" aria-label="批注状态">
          {[['all','全部批注',items.length],['open','未修改',items.length-complete],['resolved','已修改',complete]].map(([key,label,count])=><button key={key} aria-pressed={filter===key} onClick={()=>setFilter(key)}>{label} <span>{count}</span></button>)}
        </div>
        <div className="footage-comment-list" aria-live="polite">
          {!comments ? <div className="footage-empty">{problem?'暂时无法读取批注':'正在读取批注…'}{problem&&<Button size="sm" variant="outline" onClick={()=>refreshComments()}>重试</Button>}</div>
            : shown.length===0 ? <div className="footage-empty"><MessageSquare size={25}/><strong>{items.length?'此状态暂无批注':'停在这里，说说怎么改'}</strong>{!items.length&&<span>播放到需要修改的位置，在下方写下意见。</span>}</div>
            : shown.map(item=><article className="footage-comment" key={item.id}>
              <div><button className="footage-time" onClick={()=>seek(item.time)}>{timecode(item.time)}</button><strong>{item.author}</strong><span className={'footage-review-state'+(item.resolved?' resolved':'')}>{item.resolved?'已修改':'未修改'}</span></div>
              <p>{item.text}</p>
              <footer>
                <button disabled={busy} onClick={()=>update({ operation:'status',id:item.id,resolved:!item.resolved })}>{item.resolved?'标为未修改':'标为已修改'}</button>
                <button disabled={busy} onClick={()=>edit(item)}>编辑</button>
                <button disabled={busy} onClick={()=>{ if(confirm('删除这条批注？')) update({ operation:'delete',id:item.id }) }}>删除</button>
              </footer>
            </article>)}
        </div>
        <form className="footage-composer" onSubmit={event=>{event.preventDefault();add()}}>
          <div className="footage-composer-head"><strong>{editing?'编辑批注':'添加批注'}</strong>
            <button className="footage-time" type="button" onClick={()=>pin()} disabled={!duration||!!editing} title="取视频当前时间"><Clock3 size={13}/>{timecode(time)}</button>
            <button type="button" className="footage-collapse" aria-label={collapsed?'展开输入框':'收起输入框'} aria-expanded={!collapsed} onClick={()=>setCollapsed(value=>!value)}>{collapsed?<ChevronDown size={17}/>:<ChevronUp size={17}/>}</button>
          </div>
          {!collapsed && <>
            <textarea ref={note} value={text} maxLength={4000} onChange={event=>setText(event.target.value)} onFocus={()=>{if(pinned===null&&!editing) pin()}} aria-label="修改意见" placeholder="这里需要怎么改？"/>
            <div className="footage-composer-actions">
              {editing?<Button size="sm" type="button" variant="ghost" onClick={()=>{setText(localStorage.getItem(draftKey)||'');setPinned(null);setEditing(null)}}>取消编辑</Button>
                : <input value={author} maxLength={40} placeholder="你的署名" aria-label="署名" onChange={event=>setAuthor(event.target.value)}/>}
              <Button size="sm" disabled={busy||!author.trim()&&!editing||!text.trim()||!duration||!comments}><Check size={15}/>{busy?'正在保存…':editing?'保存修改':'提交批注'}</Button>
            </div>
          </>}
          {problem && <p role="alert" className="form-error">{problem}</p>}
        </form>
      </Card>
    </div>
  </main>
}
