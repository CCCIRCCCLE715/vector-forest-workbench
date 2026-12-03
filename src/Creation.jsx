import React, { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Copy, Download, ImagePlus, Image as ImageIcon, LoaderCircle, WandSparkles, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'
import CoverLayout from './CoverLayout.jsx'
import './creation.css'

const topicUrl = import.meta.env.VITE_WORKBENCH_TOPICS_URL?.trim()
const coverKey='workbench-cover-projects-v1'
const generalKey='general'
const initialDraft={ script:'', focus:'', direction:'', faceMode:'default' }
const directions=[
  ['', '由系统匹配'],
  ['前景道具更强，放大一个与脚本卖点直接相关的视觉结果。','突出主体'],
  ['让改进前和改进后的差异一眼可见，构图两侧平衡。','对比结果'],
  ['把核心卖点带入一个相关的真实场景或主题世界。','强调场景'],
]

function loadDrafts() {
  try { return JSON.parse(localStorage.getItem(coverKey)||'{}') || {} }
  catch { return {} }
}

function saveDraft(key,value) {
  try { localStorage.setItem(coverKey,JSON.stringify({ ...loadDrafts(),[key]:value })) }
  catch {}
}

export function TopicLibrary() {
  if (!topicUrl?.startsWith('https://')) return <Card className="panel empty"><p>配置团队选题库地址后即可在这里打开。</p></Card>
  return <Card className="panel topic-library">
    <div className="panel-head">
      <div><h2>团队选题库</h2><p>使用选题中台的团队账号登录。</p></div>
      <Button variant="outline" size="sm" asChild><a href={topicUrl} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={15}/> 在新窗口打开</a></Button>
    </div>
    <iframe title="团队选题中台" src={topicUrl} referrerPolicy="strict-origin-when-cross-origin" allow="clipboard-write; fullscreen"/>
  </Card>
}

function readFile(file) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader()
    reader.onload=()=>resolve(reader.result)
    reader.onerror=()=>reject(new Error('无法读取本次参考图'))
    reader.readAsDataURL(file)
  })
}

export function CoverWorkspace({ projects, refreshAuth }) {
  const [mode,setMode]=useState('layout')
  return <div className="cover-modes">
    <div className="tabs cover-mode-tabs">
      <button className={mode==='ai'?'active':''} aria-pressed={mode==='ai'} onClick={()=>setMode('ai')}>AI 生成</button>
      <button className={mode==='layout'?'active':''} aria-pressed={mode==='layout'} onClick={()=>setMode('layout')}>上传图片排版</button>
    </div>
    <div hidden={mode!=='ai'}><AICoverWorkspace projects={projects} refreshAuth={refreshAuth}/></div>
    <div hidden={mode!=='layout'}><CoverLayout/></div>
  </div>
}

function AICoverWorkspace({ projects, refreshAuth }) {
  const [projectId,setProjectId]=useState(generalKey)
  const [draft,setDraft]=useState(()=>({ ...initialDraft,...loadDrafts()[generalKey]?.draft }))
  const [results,setResults]=useState(()=>loadDrafts()[generalKey]?.results || [])
  const [selected,setSelected]=useState('')
  const [face,setFace]=useState(null)
  const [facePreview,setFacePreview]=useState('')
  const [busy,setBusy]=useState(false)
  const [problem,setProblem]=useState('')
  const [feedback,setFeedback]=useState('')
  const [view,setView]=useState('image')
  const input=useRef(null)
  const result=results.find(item=>item.id===selected) || results[0]
  const project=projects.find(item=>item.id===projectId)

  useEffect(()=>{
    if (!face) { setFacePreview(''); return }
    const url=URL.createObjectURL(face)
    setFacePreview(url)
    return ()=>URL.revokeObjectURL(url)
  },[face])

  function updateDraft(key,value) {
    const next={ ...draft,[key]:value }
    setDraft(next)
    saveDraft(projectId,{draft:next,results})
  }

  function switchProject(id) {
    const saved=loadDrafts()[id]
    setProjectId(id)
    setDraft({ ...initialDraft,...saved?.draft })
    setResults(saved?.results || [])
    setSelected('')
    setView('image')
    setFace(null)
    setProblem('')
    setFeedback('')
  }

  async function generate(event) {
    event.preventDefault()
    if (busy) return
    setProblem('')
    setFeedback('')
    if (draft.script.trim().length < 20) { setProblem('请至少输入 20 字脚本或文案'); return }
    if (draft.faceMode==='custom' && !face) { setProblem('请先上传本次使用的人脸参考图'); return }
    setBusy(true)
    try {
      const body={ ...draft, ...(draft.faceMode==='custom' ? { face:await readFile(face) } : {}) }
      const response=await fetch('/api/workbench?cover=1',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
      })
      const item=await response.json().catch(()=>({}))
      if (response.status===401) await refreshAuth()
      if (!response.ok) throw new Error(item.error||'生成暂时失败，请稍后重试')
      const updated=[item,...results].slice(0,6)
      saveDraft(projectId,{ draft,results:updated })
      setResults(updated)
      setSelected(item.id)
      setView(item.imageUrl?'image':'copy')
    } catch (error) { setProblem(error.message) }
    finally { setBusy(false) }
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text)
      setFeedback('已复制')
    } catch { setFeedback('无法访问剪贴板，可选择文字后复制') }
  }

  function changeFile(file) {
    if (file && (!['image/jpeg','image/png','image/webp'].includes(file.type) || file.size>2*1024*1024)) {
      setProblem('参考图需为 2 MB 以内的 JPG、PNG 或 WebP')
      return
    }
    setProblem('')
    setFace(file)
  }

  return <div className="cover-workspace">
    <Card className="panel cover-panel">
      <div className="panel-head"><div><h2>封面素材</h2></div></div>
      <form className="cover-form" onSubmit={generate}>
        <label>关联项目<select value={projectId} onChange={event=>switchProject(event.target.value)} disabled={busy}>
          <option value={generalKey}>暂不关联</option>{projects.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <label>脚本或文案<textarea value={draft.script} maxLength={10000} rows={8} placeholder="粘贴视频脚本、选题梗概或发布文案…" onChange={event=>updateDraft('script',event.target.value)} disabled={busy} required/></label>
        <label>封面重点 <small>可选</small><input value={draft.focus} maxLength={240} onChange={event=>updateDraft('focus',event.target.value)} placeholder="希望观众第一眼看到什么？" disabled={busy}/></label>
        <label>构图方向<select value={draft.direction} onChange={event=>updateDraft('direction',event.target.value)} disabled={busy}>
          {directions.map(([value,label])=><option key={label} value={value}>{label}</option>)}
        </select></label>
        <fieldset className="cover-face">
          <legend>人物参考</legend>
          {[[ 'default','团队默认人脸' ],['custom','上传参考图'],['none','不用人脸参考']].map(([value,label])=><label key={value}>
            <input name="face-mode" type="radio" value={value} checked={draft.faceMode===value} onChange={()=>updateDraft('faceMode',value)} disabled={busy}/>{label}
          </label>)}
          {draft.faceMode==='custom' && <div className="cover-reference">
            <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" tabIndex={-1} className="sr-only" aria-label="人脸参考图文件" onChange={event=>{changeFile(event.target.files[0]||null);event.target.value=''}}/>
            {facePreview && <img src={facePreview} alt="本次人脸参考"/>}
            <Button type="button" size="sm" variant="outline" onClick={()=>input.current?.click()} disabled={busy}><ImagePlus size={15}/>{face?'换一张图':'选择参考图'}</Button>
            {face && <Button type="button" variant="ghost" size="icon-sm" aria-label="清除参考图" onClick={()=>changeFile(null)} disabled={busy}><X size={15}/></Button>}
            {!face && <small>JPG、PNG 或 WebP，2 MB 以内</small>}
          </div>}
        </fieldset>
        {problem && <p className="form-error" role="alert">{problem}</p>}
        <div className="cover-submit">
          <Button type="submit" disabled={busy || draft.script.trim().length<20}>
            {busy?<LoaderCircle className="cover-spinning" size={16}/>:<WandSparkles size={16}/>}
            {busy?'生成中…':results.length?'再生成一版':'生成封面与文案'}
          </Button>
          {busy && <small role="status">正在生成，请保持此页面打开。</small>}
        </div>
      </form>
    </Card>
    <Card className="panel cover-panel">
      <div className="panel-head"><div><h2>生成结果</h2>{result?.style && <p>{result.style}</p>}</div>
        {result && <div className="tabs"><button type="button" className={view==='image'?'active':''} aria-pressed={view==='image'} onClick={()=>setView('image')}>封面</button><button type="button" className={view==='copy'?'active':''} aria-pressed={view==='copy'} onClick={()=>setView('copy')}>文案</button></div>}
      </div>
      {results.length>1 && <div className="cover-versions">{results.map((item,index)=><Button key={item.id} size="sm" variant={result.id===item.id?'secondary':'ghost'} onClick={()=>{setSelected(item.id);setFeedback('')}}>第 {results.length-index} 个结果</Button>)}</div>}
      {!result ? <div className="cover-empty"><ImageIcon size={29}/><p>生成后的封面和文案会显示在这里。</p></div> : <div className="cover-result">
        {result.warning && <p className="cover-warning" role="status">{result.warning}</p>}
        {view==='image' ? result.imageUrl ? <>
          <div className="cover-preview"><img src={result.imageUrl} alt="生成的封面" referrerPolicy="no-referrer"/></div>
          <Button asChild size="sm" variant="outline">{result.imageUrl.startsWith('/')?
            <a href={result.imageUrl} download={(project?.name||'短视频')+'-封面.'+result.imageUrl.split('.').at(-1)}><Download size={15}/> 下载原图</a>:
            <a href={result.imageUrl} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={15}/> 打开原图</a>}
          </Button>
        </> : <div className="cover-empty"><ImageIcon size={24}/><p>本次没有返回封面图。</p></div> : <>
          {result.titles.length>0 && <section className="cover-copy"><h3>标题候选</h3>
            {result.titles.map((title,index)=><div key={index}><p>{title}</p><Button size="xs" variant="ghost" onClick={()=>copy(title)} aria-label={'复制标题 '+(index+1)}><Copy size={13}/>复制</Button></div>)}
          </section>}
          {result.post && <section className="cover-copy"><div><h3>发布正文</h3><Button size="xs" variant="ghost" onClick={()=>copy(result.post)}><Copy size={13}/>复制</Button></div><p className="cover-post">{result.post}</p></section>}
          {feedback && <p role="status">{feedback}</p>}
        </>}
      </div>}
    </Card>
  </div>
}
