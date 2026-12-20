import { FileDrop, fileDrop } from './FileDrop.jsx'
import React, { useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, Download, FileText, Play, Plus, Search, Sparkles, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { hasNativeCliBridge, runLocalCliChat } from './local-cli-bridge.js'
import { groupedRows, writingRows } from './studio-writing.js'
import { coverDocumentUrl } from './cover-draft.js'
import { extractVideoShare } from './topic-week.js'

async function reply(result) {
  if (!result.prompt) return result.text
  const { reply } = await runLocalCliChat({ system: result.system, prompt: result.prompt })
  if (!reply?.trim()) throw new Error('本机 CLI 未返回正文')
  return reply.trim()
}

function ReferenceVideo({ projectId, file, remove, active }) {
  const player = useRef(null)
  const [status, setStatus] = useState('ready')
  const url = '/api/workbench?' + new URLSearchParams({ projectId, studioFile: file.id })

  useLayoutEffect(() => {
    const media = player.current
    return () => media.pause()
  }, [])

  function select(video) {
    if (active.current !== video) active.current?.pause()
    active.current = video
  }

  async function play() {
    const video = player.current
    select(video)
    setStatus('loading')
    video.src = url + '&preview=video'
    try {
      await video.play()
    } catch (error) {
      setStatus(error.name === 'AbortError' ? 'ready' : 'error')
    }
  }

  return <figure className="studio-reference">
    <div className="studio-reference-screen">
      <video ref={player} aria-label={file.name} poster={url + '&preview=poster'} playsInline preload="none"
        controls={status === 'started'} onPlay={e => select(e.currentTarget)}
        onPlaying={() => setStatus('started')} onError={() => setStatus('error')}/>
      {status !== 'started' && <button type="button" onClick={play} disabled={status === 'loading'}
        aria-label={(status === 'error' ? '重试播放 ' : '播放 ') + file.name}>
        {status === 'ready' ? <Play size={22} fill="currentColor"/> :
          <span role="status">{status === 'loading' ? '正在准备预览…' : '预览失败，点击重试或下载原片'}</span>}
      </button>}
    </div>
    <figcaption>
      <span title={file.name}>{file.name}</span>
      <a download={file.name} href={url} title="下载原片" aria-label={'下载原片 ' + file.name}><Download size={16}/></a>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={'移除 ' + file.name} title="移除" onClick={remove}><X/></Button>
    </figcaption>
  </figure>
}

export function StudioInputs({ compact, project, step, current, draft, update, act, work, save, request }) {
  const topic = step.key === 'topic'
  const [result, setResult] = useState()
  const activeVideo = useRef(null)
  const files = draft.files || []
  const links = draft.links || []
  const projectId = project.id

  function record(fields) {
    return act('record', () => save('workflow.step', projectId, { ...draft, ...fields, key: step.key }))
  }

  function adopt(text) {
    const next = [draft.text, text].filter(Boolean).join('\n')
    if (next.length > 36000) return act('record', () => { throw new Error('选题内容已超过 36000 字') })
    return record({ text: next, adopted: true })
  }

  function changeLink(value, index) {
    const changes = {}
    if (topic) {
      const share = extractVideoShare(value)
      if (share.url) {
        if (!draft.text && share.title) changes.text = share.title
        value = share.url
      }
    } else if (/^(localhost|127\.0\.0\.1|\[::1\])[:/]/i.test(value)) value = 'http://' + value
    if (index < 0) changes.link = value
    else changes.links = links.map((link, i) => i === index ? value : link)
    setResult(null)
    update(changes)
  }

  async function attach(list) {
    if (files.length + list.length > 30) throw new Error('每个节点最多添加 30 个文件')
    const next = [...files]
    for (const file of list) {
      const query = new URLSearchParams({ studioFile: '', projectId, key: step.key, name: file.name })
      const response = await fetch('/api/workbench?' + query, { method: 'PUT', body: file })
      const uploaded = await response.json()
      if (!response.ok) throw new Error(uploaded.error || '上传失败')
      next.push(uploaded)
      update({ files: [...next] })
    }
    await save('workflow.step', projectId, { ...draft, files: next, key: step.key })
  }

  async function search(ai) {
    setResult(null)
    const found = await request('studio.search', {
      projectId, link: draft.link, text: draft.text, local: hasNativeCliBridge(), ai, videoId: files.at(-1)?.id,
    })
    setResult(found)
    if (ai) setResult({ ...found, text: await reply(found) })
  }

  const pickFiles = files => act('upload', () => attach(files))
  const inputs = <>
    {[draft.link || '', ...links].map((link, i) => {
      const valid = /^https?:\/\//i.test(link)
      const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/?#]|$)/i.test(link)
      return <div key={i} className="studio-resource">
        <input type="text" inputMode="url" aria-label={(topic ? '视频链接' : 'Demo 链接') + (i + 1)} value={link} onChange={e => changeLink(e.target.value, i - 1)}
          placeholder={topic ? '粘贴视频链接或整段分享内容' : '本地或线上网址，如 localhost:3000'}/>
        {topic && i === 0 && link !== (current.link || '') && <Button type="button" size="sm" onClick={() => record({link})}>{link ? '添加链接' : '移除链接'}</Button>}
        {valid && <a href={link} target="_blank" rel="noreferrer">{local ? '本机打开' : '打开'}<ArrowUpRight size={14}/></a>}
        {i > 0 && <Button type="button" variant="ghost" size="icon-sm" aria-label="移除链接" onClick={() => update({ links: links.filter((_, n) => n !== i - 1) })}><X/></Button>}
        {local && <small>本机地址仅在运行该网站的设备上可用。</small>}
      </div>
    })}
    {topic && current.files?.length > 0 && <div className="studio-references">
      {current.files.map(file => <ReferenceVideo key={file.id} projectId={projectId} file={file} active={activeVideo}
        remove={() => record({ files: files.filter(item => item.id !== file.id) })}/>)}
    </div>}
    {!topic && files.map(file => <div className="studio-resource studio-file" key={file.id}>
      <a download={file.name} href={'/api/workbench?' + new URLSearchParams({ projectId, studioFile: file.id })}>
        <Download size={14}/>{file.name}</a>
      <span>{file.size < 1048576 ? Math.ceil(file.size / 1024) + ' KB' : (file.size / 1048576).toFixed(2) + ' MB'}</span>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={'移除 ' + file.name} onClick={() => update({ files: files.filter(item => item.id !== file.id) })}><X/></Button>
    </div>)}
    {!topic && <div className="studio-AI-tools">
      <Button type="button" size="sm" variant="outline" onClick={() => update({ links: [...links, ''] })}><Plus/>添加网址</Button>
    </div>}
    <FileDrop label={topic ? '上传参考视频' : '上传 Demo 文件'} multiple accept={topic ? 'video/*' : undefined}
      hint={work === 'upload' ? '正在上传…' : (topic ? '点击或拖入视频' : '点击或拖入视频、图片、文档等文件') + ' · 单个 ≤ 500 MB'}
      disabled={Boolean(work)} onFiles={pickFiles}/>
    {topic && <>
      <div className="studio-AI-tools">
        <Button type="button" size="sm" variant="outline" onClick={() => act('find', () => search(false))}><Search/>{work === 'find' ? '正在搜索…' : '一键搜相似选题'}</Button>
        <Button type="button" size="sm" variant="outline" onClick={() => act('idea', () => search(true))}><Sparkles/>{work === 'idea' ? '正在找选题…' : 'AI 找选题'}</Button>
        <a className="studio-source" href={'#topics/' + projectId}>选题中台<ArrowUpRight size={14}/></a>
      </div>
      {files.length > 0 && <small>{hasNativeCliBridge() ? '本机 CLI 按文件名和项目资料找选题。' : 'AI 找选题时会发送最新视频的抽样画面给团队模型。'}</small>}
      {result && <div className="studio-assist" aria-live="polite">
        {result.problem && <small role="alert">{result.problem}</small>}
        {result.title && <small>参考视频 · {result.title}</small>}
        {result.missingTitle && <small>暂未读到视频标题，已按项目资料检索。</small>}
        {result.text && <div className="studio-suggestion"><p>{result.text}</p><Button type="button" size="xs" variant="outline" onClick={() => adopt(result.text)}>采用建议</Button></div>}
        <strong>选题中台 · {result.matches.length ? '相似参考' : '暂无匹配，试试补充选题方向'}</strong>
        {result.matches.map(item => <div key={item.id} className="studio-suggestion">
          <a href={item.url} target="_blank" rel="noreferrer">{item.title} <ArrowUpRight size={12}/><small>{item.reason}</small></a>
          <Button type="button" size="xs" variant="outline" onClick={() => adopt([item.title,item.url].filter(Boolean).join('\n'))}>加入项目</Button>
        </div>)}
      </div>}
    </>}
  </>
  return compact ? <details className="studio-extra" {...fileDrop(pickFiles, Boolean(work))}>
    <summary>拖入视频或查找相似选题</summary>
    <div className="studio-extra-body">{inputs}</div>
  </details> : inputs
}

export function WritingTable({ text }) {
  const rows = text && writingRows(text)
  if (!rows) return null
  return <div className="studio-table"><table><thead><tr><th>阶段</th><th>内容（口播文案）</th><th>画面说明参考</th></tr></thead>
    <tbody>{groupedRows(rows).map(({ stage, lines }, i) => lines.map(([line, shot], j) => <tr key={i+'-'+j}>
      {!j && <th rowSpan={lines.length}>{stage}</th>}<td>{line}</td><td>{shot}</td>
    </tr>))}</tbody></table></div>
}

export function WritingTools({ step, project, draft, current, work, act, request, save, update, blockers }) {
  const [instruction, setInstruction] = useState('')
  const [notice, setNotice] = useState('')
  const [proposal, setProposal] = useState('')
  const key = step.key
  const script = key === 'script'
  const name = script ? '脚本' : '大纲'
  const doc = coverDocumentUrl(project.link)
  const args = { projectId: project.id, key }

  async function persist(text, sync) {
    if (text.length > 36000) throw new Error('工作稿超过 36000 字，请先精简')
    update({ text })
    const saved = await save('workflow.step', project.id, { ...draft, key, text, fromWriting: true })
    setProposal('')
    setNotice('工作稿已保存')
    if (sync && doc) {
      const entry = saved.projects.find(p => p.id === project.id).workflow.steps[key]
      setNotice('工作稿已保存，正在同步飞书…')
      try {
        await request('studio.sync', { ...args, projectLink: project.link, updatedAt: entry.updatedAt })
        setNotice('工作稿已保存，飞书已回读核对')
      } catch (error) {
        setNotice('工作稿已保存，飞书同步未确认')
        throw error
      }
    }
  }
  async function generate() {
    setNotice('')
    const result = await request('studio.draft', { ...args, instruction, text: draft.text, local: hasNativeCliBridge() })
    const text = (await reply(result)).trim()
    setNotice('已参考' + result.source)
    if (draft.text?.trim() || !writingRows(text)) return setProposal(text)
    await persist(text, true)
  }

  return <>
    <div className="studio-writing">
      <div className="studio-AI-tools">
        <Button type="button" size="sm" disabled={script && blockers.length > 0} onClick={() => act('draft', generate)}>
          <Sparkles/>{work === 'draft' ? '正在起草…' : script ? '根据大纲写脚本' : '起草大纲'}
        </Button>
        {(doc || coverDocumentUrl(draft.link)) && <Button type="button" size="sm" variant="outline" onClick={() => act('read', async () => {
          const result = await request('studio.import', args)
          if (draft.text?.trim() && draft.text !== result.text && !confirm('用飞书中的' + name + '替换当前编辑内容？保存前不会修改已存工作稿。')) return
          update({ text: result.text })
          setNotice('已从「' + result.title + '」读入' + name + '，请核对后保存或确认')
        })}><FileText/>{work === 'read' ? '正在读取…' : '读入飞书' + name}</Button>}
        {doc && draft.text?.trim() && <Button type="button" size="sm" variant="outline" onClick={() => act('sync', () => persist(draft.text, true))}>{work === 'sync' ? '同步中…' : '保存并同步飞书'}</Button>}
      </div>
      <input value={instruction} aria-label="给黄白写稿的补充要求" placeholder="补充写作要求（可选）" maxLength={800} onChange={event => setInstruction(event.target.value)}/>
      <small>{doc ? '起草时自动读取项目文档，新稿追加到飞书，保留原文。' : '当前仅保存到项目。在编辑项目中填写飞书链接即可同步。'}</small>
      {notice && <small role="status">{notice}</small>}
    </div>
    {proposal && <div className="studio-assist">
      <label>新稿预览<textarea rows={7} value={proposal} onChange={e => setProposal(e.target.value)}/></label>
      <WritingTable text={proposal}/>
      <Button type="button" size="sm" onClick={() => act('sync', () => persist(proposal, true))}>{current.text || draft.text ? '替换工作稿' : '保存工作稿'}{doc && '并同步飞书'}</Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setProposal('')}>保留原稿</Button>
    </div>}
  </>
}
