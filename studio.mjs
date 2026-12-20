import { fail } from './storage.mjs'
import { linkedStage, workflowBlockers, workflowSteps } from './src/studio-model.js'

const clean = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : ''

export function findStudioProject(data, projectId) {
  const project = data.projects.find(item => item.id === projectId)
  if (!project) fail('找不到这个项目', 404)
  return project
}

export function saveStudioStep(data, project, input, checkedLink, progress, author) {
  const step = workflowSteps[input.key]
  if (!step || typeof input.key !== 'string' || !Object.hasOwn(workflowSteps, input.key) || step.video) fail('该节点请在对应的视频审核流程中处理')
  const stages = data.stages.filter(stage => stage.projectId === project.id)
  const steps = (project.workflow ??= { steps: {} }).steps
  const existing = steps[input.key] || {}
  const ownerId = input.ownerId || ''
  if (ownerId && !data.members.some(member => member.id === ownerId)) fail('请从团队成员中选择执行人')
  const entry = { ...existing, ownerId, text: clean(input.text, 36000), link: checkedLink(input.link) }
  if (['demo','topic'].includes(input.key)) {
    if (input.files) entry.files = input.files
    if (input.links) {
      if (!Array.isArray(input.links) || input.links.length > 30) fail('每个节点最多添加 30 条补充链接')
      entry.links = [...new Set(input.links.map(checkedLink).filter(link => link && link !== entry.link))]
    }
  }
  const hasContent = entry.text || entry.link || entry.files?.length || entry.links?.length ||
    (input.key === 'cover' && (project.workflow.artifacts?.coverImageUrl || progress?.cover?.latest)) ||
    (input.key === 'topic' && progress?.topics?.length) ||
    (input.key === 'publish' && progress?.metrics?.rows.length)
  if (input.key === 'topic') {
    if (hasContent) entry.author = author
    else delete entry.author
    if (!entry.text) delete entry.adopted
    else if (input.adopted) entry.adopted = true
  }
  if (input.confirm) {
    const blockers = workflowBlockers(project, stages, input.key, progress)
    if (blockers.length) fail('请先确认「' + blockers.map(key => workflowSteps[key].label).join('、') + '」', 422)
    if (!hasContent) fail('请填写交付内容或链接后再确认')
    entry.status = 'done'
    entry.confirmedAt = new Date().toISOString()
  } else if (entry.text !== existing.text || entry.link !== existing.link || !existing.status ||
    JSON.stringify([entry.files,entry.links]) !== JSON.stringify([existing.files,existing.links])) {
    entry.status = hasContent ? 'draft' : 'todo'
    delete entry.confirmedAt
  }
  entry.updatedAt = new Date().toISOString()
  steps[input.key] = entry
  const scheduleNode = linkedStage(stages, input.key)
  if (scheduleNode && (!step.sync || input.confirm)) {
    scheduleNode.status = { done: '已完成', draft: '进行中', todo: '未开始' }[entry.status]
    scheduleNode.ownerId = ownerId
  }
}

export function saveStudioCover(project, artifacts, draftOnly = false, author) {
  const coverImageUrl = clean(artifacts.coverImageUrl, 200)
  const coverTitle = clean(artifacts.coverTitle, 120)
  const copies = draftOnly && Array.isArray(artifacts.copies) ? artifacts.copies.slice(0, 2).map(copy => clean(copy, 6000)).filter(Boolean) : []
  const post = copies[0] || clean(artifacts.post, 6000)
  const titles = Array.isArray(artifacts.titles) ? artifacts.titles.map(title => clean(title, 160)).filter(Boolean).slice(0, 10) : []
  if (coverImageUrl && !/^\/api\/workbench\?coverImage=[a-f0-9-]{36}\.(png|jpeg|webp)$/.test(coverImageUrl)) fail('封面地址无效')
  if (!coverImageUrl && !post && !titles.length) fail('请先生成封面或文案')
  const workflow = project.workflow ??= { steps: {} }
  if (draftOnly) {
    workflow.copyDraft = { author, titles, post, copies, createdAt: new Date().toISOString() }
    return
  }
  const previousArtifacts = workflow.artifacts || {}
  workflow.artifacts = {
    ...previousArtifacts,
    ...(coverImageUrl ? { coverImageUrl, coverTitle } : {}),
    ...(post || titles.length ? { post, titles } : {}),
    author, savedAt: new Date().toISOString(),
  }
  if (coverImageUrl && coverImageUrl !== previousArtifacts.coverImageUrl) {
    const previous = workflow.steps.cover || {}
    const { confirmedAt, ...draft } = previous
    workflow.steps.cover = { ...draft, status: 'draft', updatedAt: workflow.artifacts.savedAt }
  }
}

export function studioSources(project, key, importedText) {
  const step = workflowSteps[key]
  if (!Object.hasOwn(workflowSteps, key) || !step.ai) fail('该节点暂不支持 AI 起草')
  const steps = project.workflow?.steps || {}
  return [
    { label: '项目备注', text: clean(project.note, 2000) },
    ...[...new Set([...(step.deps || []), ...(step.sources || []), key])].map(source => ({
      label: workflowSteps[source].label, text: clean(steps[source]?.text, 4500),
    })),
    { label: '本次选用的文档正文', text: clean(importedText, 10000) },
  ].filter(source => source.text)
}
