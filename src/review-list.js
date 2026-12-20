import { reviewKinds } from './model.js'

export function teamReviewVideos(projects, stages) {
  const byId = new Map(projects.map(project => [project.id, project]))
  return stages.flatMap(stage => {
    const project = byId.get(stage.projectId)
    if (!project) return []
    return (stage.videos || []).map((video, index) => ({ project, stage, video, version: index + 1 }))
  }).sort((a, b) => (b.video.createdAt || '').localeCompare(a.video.createdAt || '') || b.version - a.version)
}

export function reviewSelection(projects, stages, videos, target) {
  const project = projects.find(p => p.id === target?.projectId) || videos[0]?.project || projects[0]
  const reviewStages = stages.filter(s => s.projectId === project?.id && (reviewKinds.includes(s.kind) || s.videos?.length))
  const stage = reviewStages.find(s => s.id === target?.stageId)
    || videos.find(row => row.project === project)?.stage || reviewStages[0]
  const versions = stage?.videos || []
  const video = versions.find(v => v.id === target?.videoId) || versions.at(-1)
  return { project, reviewStages, stage, versions, video }
}

export const reviewDate = value => value && new Date(value).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})

export function reviewVideoLabel({ video, project, stage, version }, currentProjectId) {
  const name = project.name + (project.id === currentProjectId ? '（当前项目）' : '')
  const status = video.hasComments ? '已提审' : '未提审'
  return [`【${status}】${video.name}`, video.uploadedBy?.name, name, stage.kind + ' V' + version, reviewDate(video.createdAt)]
    .filter(Boolean).join(' · ')
}
