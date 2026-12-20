import React, { useEffect, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Bell, Check, ChevronDown, Clapperboard, FileText, Trash2, Upload, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import VideoReview, { VideoDropButton, useVideoUpload, VideoUpload } from './VideoReview.jsx'
import { categories, maxVideosPerStage, projectOwnerIds, projectStates, reviewKinds, todayDate } from './model.js'
import { reviewSelection, reviewVideoLabel, teamReviewVideos } from './review-list.js'

export default function ReviewWorkspace({ projects, stages, members, refreshAuth, onUpdated, save, request, newProject, editStage, onContextChange, initialTarget, onTargetConsumed, refreshProblem }) {
  const [selection, setSelection] = useState(null)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [recentUpload, setRecentUpload] = useState(null)
  const [uploading, setUploading] = useState(false)
  const [deletingId, setDeletingId] = useState('')
  const [syncError, setSyncError] = useState('')

  const teamVideos = teamReviewVideos(projects, stages)
  const latest = teamVideos[0]
  const pendingReviews = teamVideos.filter(row => row.video.review?.status === 'submitted')
    .sort((a, b) => (b.video.review.submittedAt || '').localeCompare(a.video.review.submittedAt || ''))
  const { project, reviewStages, stage, versions, video } = reviewSelection(projects, stages, teamVideos, initialTarget || selection)
  const owners = projectOwnerIds(project).map(id => members.find(item => item.id === id)).filter(Boolean)

  useEffect(() => {
    if (recentUpload && recentUpload.id !== video?.id) setRecentUpload(null)
  }, [video?.id, recentUpload])

  function selectVideo(videoId, target = stage) {
    setSelection({ projectId: target.projectId, stageId: target.id, videoId })
  }

  // 自动打开后固定版本，其他人上传新片不会打断当前播放或批注。
  useEffect(() => {
    if (initialTarget) onTargetConsumed()
    if (video && (initialTarget || video.id !== selection?.videoId)) selectVideo(video.id)
    else if (initialTarget) setSelection(initialTarget)
  }, [initialTarget, video?.id])

  useEffect(() => {
    onContextChange?.(project ? {
      projectId: project.id,
      projectName: project.name,
      stageId: stage?.id || '',
      stageKind: stage?.kind || '',
      videoId: video?.id || '',
      videoName: video?.name || '',
    } : null)
  }, [project?.id, stage?.id, video?.id])


  function upload() {
    if (!project) newProject()
    else if (!stage) editStage(project)
    else setUploadOpen(true)
  }

  async function ensureStage(file) {
    if (stage) return stage
    if (!save) return null
    if (!project) {
      const name = (file?.name || '未命名视频').replace(/\.[^.]+$/, '').slice(0, 60) || '未命名视频'
      const next = await save('project.save', undefined, {
        name, month: todayDate().slice(0, 7), category: categories[0], status: projectStates[0],
        ownerId: '', start: '', end: '', platforms: [], link: '', note: '',
      })
      const createdProject = next.projects.at(-1)
      const createdStage = next.stages.find(item => item.projectId === createdProject.id && reviewKinds.includes(item.kind))
      setSelection({ projectId: createdProject.id, stageId: createdStage?.id })
      return createdStage
    }
    const next = await save('stage.save', undefined, {
      projectId: project.id, kind: reviewKinds[0], name: reviewKinds[0], status: '进行中',
      start: '', end: '', ownerId: project.ownerId || '', link: '', reviewUrl: '',
    })
    const createdStage = next.stages.at(-1)
    selectVideo('', createdStage)
    return createdStage
  }

  function uploaded(next, targetStage = stage, local) {
    setRecentUpload(local)
    onUpdated(next)
    const updatedStage = next.stages.find(item => item.id === targetStage?.id)
    const latest = updatedStage?.videos?.at(-1)
    if (latest) selectVideo(latest.id, updatedStage)
    setUploadOpen(false)
  }

  async function removeVersion(item) {
    if (!stage || !request || deletingId) return
    if (!confirm(`删除「${item.name}」及对应的修改意见？删除后会移入归档记录。`)) return
    setDeletingId(item.id)
    setSyncError('')
    try {
      const next = await request('video.delete', { stageId: stage.id, videoId: item.id })
      onUpdated(next)
      const updatedStage = next.stages.find(entry => entry.id === stage.id)
      const remaining = updatedStage?.videos || []
      if (video?.id === item.id) selectVideo(remaining.at(-1)?.id || '')
    } catch (error) {
      setSyncError(error.message)
    } finally {
      setDeletingId('')
    }
  }

  const emptyUploader = useVideoUpload({ stage, ensureStage, onUploaded: uploaded, onBusy: setUploading })

  return <section className="review-workspace">
    {(syncError || refreshProblem) && <p className="form-error" role="alert">{syncError || refreshProblem}</p>}
    <div className="review-team-list">
      <label className="review-team-select">
        <Clapperboard size={16}/><strong>团队视频</strong><span>{teamVideos.length}</span>
        <select aria-label="团队视频" disabled={uploading || !latest} value={video?.id || ''} onChange={event => {
          const row = teamVideos.find(item => item.video.id === event.target.value)
          selectVideo(row.video.id, row.stage)
        }}>
          {!video && <option value="" disabled>{latest ? '选择已上传的视频' : '上传成功后全员可见'}</option>}
          {teamVideos.map(row => <option key={row.video.id} value={row.video.id}>{reviewVideoLabel(row, project.id)}</option>)}
        </select><ChevronDown size={14}/>
      </label>
      {latest && <div className="review-latest" role="status">
        {latest.video.id === video?.id
          ? <><Check size={14}/>已同步到团队</>
          : <button type="button" disabled={uploading} onClick={() => selectVideo(latest.video.id, latest.stage)}>
              最新上传 · {latest.video.name}
            </button>}
      </div>}
    </div>
    {project && <div className="review-workspace-toolbar">
      <label className="review-project-select"><select disabled={uploading} aria-label="选择审片项目" value={project.id} onChange={event => setSelection({ projectId: event.target.value })}>
        {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select><ChevronDown size={14}/></label>
      {reviewStages.length > 0 && <label className="review-stage-select"><select disabled={uploading} aria-label="选择审片阶段" value={stage.id} onChange={event => setSelection({ projectId: project.id, stageId: event.target.value })}>{reviewStages.map(item => <option key={item.id} value={item.id}>{item.kind}</option>)}</select><ChevronDown size={14}/></label>}
      <span className="review-workspace-owner">{owners.map(person => <span key={person.id} className="owner" title={person.name}><span className="topic-avatar">{person.name.slice(-2)}</span>{person.name.length > 2 && person.name}</span>)}</span>
      {project?.link && <Button variant="outline" size="sm" asChild><a href={project.link} target="_blank" rel="noopener noreferrer"><FileText size={15}/>项目文档</a></Button>}
      {stage?.link && <Button variant="outline" size="sm" asChild><a href={stage.link} target="_blank" rel="noopener noreferrer">阶段资料</a></Button>}
      {stage?.reviewUrl && <Button variant="outline" size="sm" asChild><a href={stage.reviewUrl} target="_blank" rel="noopener noreferrer">外部审片</a></Button>}
      {video && <VideoDropButton key={stage.id} version stage={stage} onClick={upload} disabled={uploading} onBusy={setUploading} onUploaded={uploaded}/>}
    </div>}
    {pendingReviews.length > 0 && <div className="review-pending-bar" aria-label="待审片列表">
      <div className="review-pending-title"><Bell size={14}/><strong>待审片</strong><span>{pendingReviews.length}</span></div>
      <div className="review-pending-list">
        {pendingReviews.map(({ project: p, stage: s, video: v }) => {
          const active = p.id === project?.id && s.id === stage?.id && v.id === video?.id
          return <button key={v.id} disabled={uploading} type="button" className={'review-pending-chip' + (active ? ' is-active' : '')}
            onClick={() => selectVideo(v.id, s)}>
            <strong>{p.name}</strong>
            <span>{s.kind} · {v.review?.submitter || '待审'}</span>
          </button>
        })}
      </div>
    </div>}
    {video ? <VideoReview key={video.id} localFile={recentUpload?.id === video.id ? recentUpload.file : null} embedded stage={stage} project={project} video={video}
      reworkOwner={members.find(item => item.id === video.review?.rework?.ownerId)?.name} refreshAuth={refreshAuth} onReviewUpdated={onUpdated} onVersionChange={selectVideo} onUploaded={uploaded} onUploadBusy={setUploading} uploading={uploading}/>
      : <section className={'review-drop-area'+(emptyUploader.dragging ? ' is-dragging' : '')} {...emptyUploader.dropProps}>
          <span className="review-empty-film"><Clapperboard size={32} strokeWidth={1.2}/></span><h2>{emptyUploader.busy ? '正在上传视频…' : emptyUploader.dragging ? '松开立即上传视频' : stage ? '拖入视频，开始审片' : project ? '添加审片阶段' : '新建项目，开始审片'}</h2>
          {stage ? <VideoUpload stage={stage} dropzone uploader={emptyUploader} onUploaded={uploaded} onBusy={setUploading}/>
            : <>
              <p className="review-drop-hint">{project ? '也可以直接拖入视频，自动添加审片阶段。' : '也可以直接拖入视频，用文件名创建项目并上传第一版。'}</p>
              {emptyUploader.busy && <div className="video-progress review-drop-progress"><progress max="100" value={emptyUploader.progress ?? 0}/><span>{emptyUploader.progress === 100 ? '正在生成链接…' : (emptyUploader.progress ?? 0)+'%'}</span></div>}
              {emptyUploader.problem && <p className="form-error" role="alert">{emptyUploader.problem}</p>}
              <Button disabled={emptyUploader.busy} onClick={upload}><Upload size={16}/>{project ? '添加审片阶段' : '新建项目'}</Button>
            </>}
        </section>}
    {versions.length > 0 && <details className="review-version-history">
      <summary>历史版本 <span>{versions.length} / {maxVideosPerStage} 版 · 超出后删除最早视频及批注</span></summary>
      <div>
        {[...versions].reverse().map((item, index) => <div className={'review-version-row' + (item.id === video?.id ? ' is-active' : '')} key={item.id}>
          <button type="button" className="review-version-select" disabled={uploading} aria-pressed={item.id === video?.id} onClick={() => selectVideo(item.id)}>
            <span>V{versions.length - index}</span>
            <strong>{item.name}</strong>
            {item.id === video?.id && <Check size={15}/>}
          </button>
          <button type="button" className="review-version-delete" disabled={uploading || Boolean(deletingId)} aria-label={'删除版本 ' + item.name} onClick={() => removeVersion(item)}>
            <Trash2 size={14}/>{deletingId === item.id ? '删除中…' : '删除'}
          </button>
        </div>)}
        {(stage?.archivedVideos?.length || 0) > 0 && <p className="review-archive-note">已自动归档 / 清理旧版本：{stage.archivedVideos.length} 版</p>}
      </div>
    </details>}
    <Dialog.Root open={uploadOpen} onOpenChange={open => { if (!uploading) setUploadOpen(open) }}><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content">
      <div className="dialog-head"><Dialog.Title>上传审片视频</Dialog.Title><Dialog.Description>{project?.name} · {stage?.kind}</Dialog.Description></div>
      <Dialog.Close disabled={uploading} className="icon-button dialog-close" aria-label="关闭上传窗口"><X size={18}/></Dialog.Close>
      {stage && <VideoUpload stage={stage} onUploaded={uploaded} onBusy={setUploading}/>}
    </Dialog.Content></Dialog.Portal></Dialog.Root>
  </section>
}
