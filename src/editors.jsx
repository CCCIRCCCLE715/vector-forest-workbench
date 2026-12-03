import { Button } from './components/ui/button.jsx'
import React, { useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, Check, X } from 'lucide-react'
import { VideoUpload } from './VideoReview.jsx'
import { linkedStepKey } from './studio-model.js'
import { categories, kinds, platforms, projectStates, release, stageStates, reviewKinds } from './model.js'

export const options = values => values.map(value => <option key={value} value={value}>{value}</option>)

export function OwnerOptions({ members, empty = '待分配' }) {
  return <><option value="">{empty}</option>{members.map(member => <option value={member.id} key={member.id}>{member.name}</option>)}</>
}

export function ExternalLink({ href, children }) {
  if (!/^https?:\/\//i.test(href || '')) return null
  return <a className="external-link" href={href} target="_blank" rel="noopener noreferrer">{children}<ArrowUpRight size={14}/></a>
}

export const projectFieldLabels = {
  name:'项目名称', category:'项目类型', ownerId:'负责人', date:'项目排期',
  platforms:'分发平台', status:'排期状态', link:'项目文档链接', note:'备注',
}

export function Editor({ editor, data, close, save, onUploaded }) {
  const editingProject = editor.type === 'project'
  const project = editor.project
  const field = editingProject ? editor.field : null
  const showField = key => !field || field === key
  const formRef = useRef(null)
  const [form, setForm] = useState(() => editingProject ? {
    name: '', month: editor.month, ownerId: '', category: 'AIGC 类', status: '未排期',
    start: '', end: '', startPeriod: 'am', endPeriod: 'pm', link: '', note: '', platforms: [],
    ...editor.record,
  } : {
    kind: editor.kind || kinds[0], name: '', start: editor.date || '', end: editor.date || '', startPeriod: editor.period || 'am', endPeriod: editor.period || 'pm',
    projectId: project.id, status: '未开始', ownerId: '', link: '', reviewUrl: '',
    ...editor.record,
    ...(editor.record?.kind === release ? { start: '', end: project.end, endPeriod: project.endPeriod || 'pm' } : {}),
  })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [uploading,setUploading] = useState(false)
  const videoStage = !editingProject && editor.record && data.stages.find(stage=>stage.id===editor.record.id)
  const managedStatus = !editingProject && (project.workflow?.steps?.[linkedStepKey(form.kind)] || videoStage?.videos?.some(video => video.review))
  const set = (key, value) => setForm(current => ({ ...current, [key]: value }))
  const input = (key, props) => <input {...props} name={key} value={form[key]} onChange={event => set(key, event.target.value)}/>
  const select = (key, children) => <select value={form[key]} onChange={event => set(key, event.target.value)}>{children}</select>
  const dateField = (key, label, props = {}) => <div className="date-field">
    <label htmlFor={'editor-'+key}>{label}</label>
    <div><input type="date" id={'editor-'+key} name={key} defaultValue={form[key]}
        onInput={event => set(key,event.currentTarget.value)} {...props}/>
      <select name={key+'Period'} value={form[key+'Period'] || (key === 'start' ? 'am' : 'pm')} aria-label={label+'时段'} onChange={event => set(key+'Period',event.target.value)}>
        <option value="am">上午</option><option value="pm">下午</option>
      </select>
    </div>
  </div>
  const isRelease = !editingProject && form.kind === release
  const title = editingProject ? (editor.record ? (field ? '编辑' + projectFieldLabels[field] : '编辑项目') : '新建项目') : (editor.record ? '编辑节点' : '添加节点')
  const projectPlatforms = [...new Set([...platforms, ...form.platforms || []])]
  const availableKinds = kinds.slice(0, -1)
  const effectiveStart = project?.start || ''
  const effectiveEnd = project?.end || ''
  const submit = async event => {
    event.preventDefault()
    if (uploading) return
    const fields = Object.fromEntries(new FormData(event.currentTarget))
    setBusy(true)
    setError('')
    try {
      const edited = { ...form, ...fields }
      let payload = edited
      if (field) {
        const latest = data.projects.find(item => item.id === editor.record.id)
        if (!latest) throw new Error('项目已找不到')
        const keys = field === 'date' ? ['start','end','startPeriod','endPeriod'] : [field]
        payload = { ...latest, ...Object.fromEntries(keys.map(key => [key,edited[key]])) }
      }
      await save(editingProject ? 'project.save' : 'stage.save', editor.record?.id, payload)
      close()
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusy(false)
    }
  }
  return <Dialog.Root open onOpenChange={open => { if (!open && !busy && !uploading) close() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="dialog-content" onOpenAutoFocus={event=>{
        const input = formRef.current?.querySelector('input, select, textarea')
        if (input) { event.preventDefault(); input.focus() }
      }}>
        <div className="dialog-head">
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.Description>{editingProject ? editor.record?.name || '填写项目基本信息和排期。' : project.name}</Dialog.Description>
        </div>
        <Dialog.Close disabled={uploading} className="icon-button dialog-close" aria-label="关闭"><X size={18}/></Dialog.Close>
        <form ref={formRef} onSubmit={submit} className="edit-form">
          {editingProject ? <>
            {showField('name') && <label className="span-2">项目名称{input('name', { required: true, placeholder: '填写项目名称' })}</label>}
            {!field && <label>归属月份{input('month', {type: 'month', required: true})}</label>}
            {showField('category') && <label className={field?'span-2':undefined}>项目类型{select('category', options(categories))}</label>}
            {showField('ownerId') && <label className={field?'span-2':undefined}>负责人{select('ownerId', <OwnerOptions members={data.members}/>)}</label>}
            {showField('status') && <label className={field?'span-2':undefined}>排期状态{select('status', options(projectStates))}</label>}
            {showField('date') && <>{dateField('start','项目开始')}{dateField('end','项目结束')}</>}
            {showField('platforms') && <fieldset className="span-2"><legend>分发平台</legend><div className="checks">
              {projectPlatforms.map(platform => <label key={platform} className={form.platforms.includes(platform) ? 'checked' : ''}>
                <input type="checkbox" checked={form.platforms.includes(platform)} onChange={event => set('platforms', event.target.checked ? [...form.platforms, platform] : form.platforms.filter(p => p !== platform))}/>
                {form.platforms.includes(platform) && <Check size={13}/>} {platform}
              </label>)}
            </div></fieldset>}
            {showField('link') && <label className="span-2">项目文档链接{input('link', {type:'url', placeholder:'https://'})}</label>}
            {showField('note') && <label className="span-2">备注<textarea rows="3" value={form.note} onChange={event => set('note', event.target.value)} placeholder="补充项目要求或待确认事项"/></label>}
          </> : <>
            <label className="span-2">阶段名称{input('name', {placeholder: form.kind})}</label>
            {isRelease ? <div className="release-hint span-2">发布日期与项目结束日期联动。</div> : <label>阶段类型
              <select value={availableKinds.includes(form.kind) ? form.kind : '自定义'} onChange={event => set('kind', event.target.value)}>
                {options([...availableKinds, '自定义'])}
              </select>
            </label>}
            {!isRelease && !availableKinds.includes(form.kind) && <label>自定义类型{input('kind', {required:true})}</label>}
            <label>阶段状态{managedStatus ? <input value={form.status} readOnly title="由项目协作或视频审核更新"/> : select('status', options(stageStates))}</label>
            <label>执行人{select('ownerId', <OwnerOptions members={data.members} empty="沿用项目负责人"/>)}</label>
            {isRelease ? dateField('end','发布日期', { min:effectiveStart || undefined }) : <>
              {dateField('start','开始日期')}
              {dateField('end','节点日期')}
            </>}
            {!isRelease && effectiveStart && effectiveEnd && (form.end || form.start) && ((form.end || form.start) < effectiveStart || (form.end || form.start) > effectiveEnd) ?
              <div className="release-hint span-2">此节点在项目总排期之外，保存后会显示在对应日期。</div> : null}
            <label className="span-2">阶段资料{input('link', {type:'url', placeholder:'https://'})}</label>
            <label className="span-2">审片链接{input('reviewUrl', {type:'url', placeholder:'https://'})}</label>
          </>}
          {error && <p role="alert" className="form-error span-2">{error}</p>}
          <div className="form-actions span-2">
            <Button type="button" variant="outline" onClick={close} disabled={busy||uploading}>取消</Button>
            <Button disabled={busy||uploading}>{busy ? '保存中…' : '保存'}</Button>
          </div>
        </form>
        {videoStage && (reviewKinds.includes(videoStage.kind) || videoStage.videos?.length>0) &&
          <div className="stage-upload-area"><VideoUpload stage={videoStage} onUploaded={onUploaded} onBusy={setUploading}/></div>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
