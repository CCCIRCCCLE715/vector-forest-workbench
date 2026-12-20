export const roughKind = '口播粗剪'
export const fineKinds = ['视频初稿', '视频修改']
export const reviewChecks = {
  rough: [
    ['take', '比对了多遍录制，选取最佳口播，录音与表现可用'],
    ['roughCut', '语句完整、人物居中、句后留约 1–2 秒，未加美颜'],
    ['roughExport', '确认粗剪审核版可播放，色彩和声音正常'],
  ],
  fine: [
    ['clips', '逐个复合片段检查字幕、接缝、声音、美颜、录屏和动画'],
    ['timeline', '完整检查整体轨道的衔接、节奏、闪屏、黑帧和跳帧'],
    ['export', '60 帧工程，2K 30 帧导出并打开优化，文件名带版本号'],
    ['selfReview', '使用 Video Check 自审导出文件，返修后复查'],
    ['archive', '同一版本已放入剪映小组对应项目，并确认可播放'],
  ],
  roughDecision: [['roughPlayback', '完整查看口播粗剪并核对验收要求']],
  fineDecision: [
    ['overall', '第一遍完整检查内容、结构、开头与整体节奏'],
    ['technical', '第二遍逐秒核对字幕、声画、黑帧、安全区和录屏'],
  ],
}

export const workflowGroups = [
  { key: 'planning', label: '策划', items: [
    { key: 'topic', sync: '选题中台', label: '选题', help: '收集参考，确定这一期拍什么、给谁看。', hint: '写下选题方向，或贴一段视频分享文案' },
    { key: 'demo', label: '跑 Demo', sources: ['topic'], ai: true, help: '留下可查看的成果和实测结论。', hint: '做出了什么？哪些效果值得放进大纲？' },
    { key: 'outline', label: '写大纲', deps: ['demo'], help: '黄白写稿会结合项目文档、选题和 Demo 起草大纲。' },
    { key: 'script', label: '写脚本', deps: ['outline'], help: '黄白写稿会把已确认的大纲细化成逐句口播和对应画面。' },
  ] },
  { key: 'production', label: '制作', items: [
    { key: 'materials', label: '素材与录制', deps: ['outline'], sources: ['script'], ai: true, help: '按段准备素材，记录录屏、拍摄和备用镜头的位置。' },
    { key: 'aroll', sync: '审片中台', label: roughKind, deps: ['script'], video: true, help: '选出最佳口播并保留剪辑余量。审核通过后进入精剪。' },
    { key: 'fine', sync: '审片中台', label: '精剪与审片', deps: ['aroll'], sources: ['materials'], video: true, help: '分段剪辑。每轮先完成三层自检，负责人再完整审核两遍。' },
    { key: 'cover', sync: '封面与文案', label: '封面与文案', deps: ['script'], sources: ['fine'], ai: true, help: '从脚本提炼封面看点，核对成图、标题和发布文案。' },
  ] },
  { key: 'operations', label: '运营', items: [
    { key: 'publish', sync: '发布排期与数据看板', label: '发布与分享', deps: ['fine', 'cover'], help: '核对版本、商单标识和分享资料，登记平台及作品地址。' },
    { key: 'comments', label: '互动维护', sources: ['publish'], help: '汇总评论区和社群里的重要反馈、高频问题与回复。' },
    { key: 'retrospective', sync: '数据看板', label: '数据复盘', deps: ['comments'], sources: ['publish'], ai: true, help: '根据数据和反馈，记录下一条的改进方向。' },
  ] },
]

export const workflowSteps = Object.fromEntries(workflowGroups.flatMap(group => group.items.map(item => [item.key, item])))
export const mergedSteps = { collect: 'topic', record: 'materials', community: 'comments', copy: 'cover', brief: 'topic', share: 'publish' }
export const extras = {
  brief: { key: 'brief', label: '品牌 brief', help: '品牌要求、限制和交付物' },
  share: { key: 'share', label: '分享文档', sources: ['script', 'materials'], ai: true, help: '整理工具、素材和操作步骤' },
}
Object.assign(workflowSteps, extras)

export function stageTypesFor(key) {
  if (key === 'aroll') return [roughKind]
  if (key === 'fine') return fineKinds
  return { collect: ['选题'], topic: ['选题'], outline: ['大纲审核'], script: ['脚本审核'], publish: ['发布／发稿'] }[key] || []
}

export function linkedStage(stages, key) {
  const kind = ['topic', 'outline', 'script', 'publish'].includes(key) ? stageTypesFor(key)[0] : undefined
  return kind && stages.find(stage => stage.kind === kind)
}

export function linkedStepKey(kind) {
  return ['topic', 'outline', 'script', 'publish'].find(key => stageTypesFor(key)[0] === kind)
}

const isArchivedApproval = video => video.reason === 'auto_cleanup_3d' && video.review?.status === 'approved'

export function stageReviewLocks(stage) {
  const videos = stage?.videos || []
  const retainedApproval = (stage?.archivedVideos || []).some(isArchivedApproval)
  return {
    kindLocked: retainedApproval || videos.length > 0,
    statusLocked: retainedApproval || videos.some(video => video.review),
  }
}

export function latestStageVideo(stages, key) {
  const types = stageTypesFor(key)
  return stages.filter(stage => types.includes(stage.kind)).flatMap(stage => {
    const approvals = (stage.archivedVideos || []).filter(isArchivedApproval)
    return [...(stage.videos || []), ...approvals].map(video => ({ stage, video }))
  })
    .sort((a, b) => (b.video.createdAt || '').localeCompare(a.video.createdAt || ''))[0]
}

export function workflowStatus(project, stages, key, progress) {
  if (!workflowSteps[key]?.video) {
    const steps = project.workflow?.steps
    const stage = linkedStage(stages, key)
    const scheduled = { 已完成: 'done', 进行中: 'draft', 已停滞: 'paused' }[stage?.status]
    const status = workflowSteps[key].sync ? scheduled || steps?.[key]?.status : steps?.[key]?.status || scheduled
    if (status === 'done') return status
    if (key === 'cover') {
      if (progress?.cover) return progress.cover.finalWithCopy ? 'done' : 'draft'
      if (project.workflow?.artifacts || project.workflow?.copyDraft) return 'draft'
    }
    if (key === 'topic') {
      if (progress?.topics?.some(item => item.category === '选题') || steps?.topic?.adopted) return 'done'
      if (progress?.topics?.length || stage?.link) return 'draft'
    }
    const rows = progress?.metrics?.rows
    if (key === 'publish') {
      if (rows?.some(row => row.published)) return 'done'
      if (rows?.length || stage?.link) return 'draft'
    }
    if (key === 'retrospective' && rows?.length) {
      return rows.some(row => ['views','likes','comments','saves','shares','gained','impressions'].some(field => Number.isFinite(row[field]))) ? 'done' : 'draft'
    }
    if (status) return status
    return Object.keys(mergedSteps).some(old => !extras[old] && mergedSteps[old] === key && steps?.[old]) ? 'draft' : 'todo'
  }
  const video = latestStageVideo(stages, key)?.video
  if (!video) return 'todo'
  const decision = { approved: 'done', submitted: 'review', changes_requested: 'changes' }[video.review?.status]
  if (decision) return decision
  const comments = progress?.reviews?.[key]
  return comments?.id === video.id && comments.open ? 'changes' : 'draft'
}

// Show assigned owners first. Source authors are fallbacks, never new assignments.
export function syncedOwner(project, stages, members, key, progress) {
  const member = id => members.find(item => item.id === id)?.name
  const active = workflowSteps[key].video && latestStageVideo(stages, key)
  const stage = active?.stage || (workflowSteps[key].video
    ? stages.find(item => stageTypesFor(key).includes(item.kind) && item.ownerId)
    : linkedStage(stages, key === 'retrospective' ? 'publish' : key))
  const assigned = member(active?.video.review?.rework?.ownerId) || member(stage?.ownerId) || member(project.workflow?.steps?.[key]?.ownerId)
  if (assigned) return assigned
  const names = list => [...new Set(list?.map(item => item.owner).filter(Boolean))].join('、')
  const cover = progress?.cover
  const source = key === 'topic' ? names(progress?.topics) || project.workflow?.steps?.topic?.author
    : key === 'cover' ? cover?.final?.author || cover?.latest?.author || cover?.copy?.author || project.workflow?.artifacts?.author
    : active ? active.video.uploadedBy?.name
    : ['publish','retrospective'].includes(key) ? names(progress?.metrics?.rows) : ''
  const fallbackOwners = (Array.isArray(project.ownerIds) && project.ownerIds.length ? project.ownerIds : (project.ownerId ? [project.ownerId] : [])).map(member).filter(Boolean).join('、')
  return source || fallbackOwners || '未分配'
}

export function workflowBlockers(project, stages, key, progress) {
  return (workflowSteps[key]?.deps || []).filter(dep => workflowStatus(project, stages, dep, progress) !== 'done')
}

export function releaseDeliverables(project, stages, progress) {
  const fineDone = workflowStatus(project, stages, 'fine', progress) === 'done'
  const shareStep = project?.workflow?.steps?.share
  const shareDone = Boolean(shareStep?.status === 'done' || shareStep?.text?.trim() || shareStep?.link?.trim())
  const coverDone = Boolean(progress?.cover?.final || project?.workflow?.artifacts?.coverImageUrl)
  const copyDone = Boolean(progress?.cover?.finalWithCopy || project?.workflow?.artifacts?.post || project?.workflow?.artifacts?.titles?.length)
  return [
    { key: 'fine', label: '已通过精剪成片', ready: fineDone },
    { key: 'share', label: '分享文档', ready: shareDone },
    { key: 'copy', label: '标题与发布文案', ready: copyDone },
    { key: 'cover', label: '定稿封面', ready: coverDone },
  ]
}

export function nextHandoverActions(project, stages, members, progress) {
  if (!project) return []
  const memberName = id => members.find(item => item.id === id)?.name
  const actions = []
  const allItems = workflowGroups.flatMap(group => group.items)

  for (const item of allItems) {
    const state = workflowStatus(project, stages, item.key, progress)
    if (state === 'done') continue
    const blockers = workflowBlockers(project, stages, item.key, progress)
    if (blockers.length > 0) continue
    if (item.key === 'demo' && workflowStatus(project, stages, 'topic', progress) !== 'done') continue
    if (item.key === 'comments' && workflowStatus(project, stages, 'publish', progress) !== 'done') continue

    const activeVideo = item.video ? latestStageVideo(stages, item.key) : null
    const matchedStage = activeVideo?.stage || linkedStage(stages, item.key) || stages.find(s => stageTypesFor(item.key).includes(s.kind))
    const dueDate = item.key === 'publish' ? project.end : (matchedStage?.end || matchedStage?.start || '')
    const duePeriod = item.key === 'publish' ? (project.endPeriod || 'pm') : (matchedStage?.end ? (matchedStage.endPeriod || 'pm') : (matchedStage?.startPeriod || 'am'))

    if (item.video && activeVideo?.video?.review?.status === 'submitted') {
      const reviewer = memberName(matchedStage?.reviewerId || project.reviewerId || project.ownerId) || '审核负责人'
      actions.push({
        stepKey: item.key,
        kind: 'review',
        who: reviewer,
        what: `审核「${item.label}」最新视频`,
        when: dueDate ? `${dueDate} ${duePeriod === 'am' ? '上午' : '下午'}` : '待排期',
      })
      continue
    }
    if (item.video && activeVideo?.video?.review?.status === 'changes_requested') {
      const rework = activeVideo.video.review.rework
      const reworkWho = memberName(rework?.ownerId) || syncedOwner(project, stages, members, item.key, progress)
      actions.push({
        stepKey: item.key,
        kind: 'rework',
        who: reworkWho,
        what: `按退回意见修改「${item.label}」并重传`,
        when: rework?.dueDate ? `${rework.dueDate} ${rework.duePeriod === 'am' ? '上午' : '下午'}` : (dueDate ? `${dueDate} ${duePeriod === 'am' ? '上午' : '下午'}` : '尽快'),
      })
      continue
    }
    actions.push({
      stepKey: item.key,
      kind: 'work',
      who: syncedOwner(project, stages, members, item.key, progress),
      what: `交付「${item.label}」`,
      when: dueDate ? `${dueDate} ${duePeriod === 'am' ? '上午' : '下午'}` : '待排期',
    })
  }
  return actions
}
