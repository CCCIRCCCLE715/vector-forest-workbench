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
    { key: 'collect', label: '收集选题', help: '记录一句话选题、出处和参考视频。', hint: '选题｜来源链接｜值得参考的细节' },
    { key: 'topic', label: '整理选题', deps: ['collect'], ai: true, help: '确认受众、核心问题、内容角度、制作成本和优先级。' },
    { key: 'brief', label: '商单对接', help: '确认品牌卖点、交付物、截止、费用、限制和返修规则。自选内容可写明无商单。' },
    { key: 'demo', label: '跑 Demo', deps: ['topic'], ai: true, help: '记录可复现的小样、限制与替代方案，确认可行后再写大纲。' },
    { key: 'outline', label: '写大纲', deps: ['demo'], ai: true, help: '写清开头、核心观点、案例、演示、结尾和素材需求。' },
    { key: 'script', label: '写脚本', deps: ['outline'], sources: ['brief'], ai: true, help: '按阶段写口播与对应画面。缺失素材标明对应段落、所缺内容和用途。' },
  ] },
  { key: 'production', label: '制作', items: [
    { key: 'materials', label: '准备素材', deps: ['outline'], sources: ['script'], ai: true, help: '按段列出素材及来源，标出已齐、待补和缺项。可和写脚本并行。' },
    { key: 'record', label: '录制素材', deps: ['script'], sources: ['materials'], help: '逐段录制并保留关键备用镜头，标明录屏文件或素材位置。' },
    { key: 'aroll', label: roughKind, deps: ['script'], video: true, help: '从多遍口播中选出最佳版本，只整理口播并保留剪辑余量。审核通过后进入精剪。' },
    { key: 'fine', label: '精剪与审片', deps: ['aroll'], sources: ['record', 'materials'], video: true, help: '分段剪辑。每轮先完成三层自检，负责人再完整审核两遍。' },
    { key: 'share', label: '分享文档', deps: ['materials'], sources: ['script'], ai: true, help: '随素材同步整理工具、链接和步骤，成片稳定后校对。' },
    { key: 'copy', label: '标题与文案', deps: ['script'], sources: ['outline', 'fine'], ai: true, help: '按成片重点确定主标题、至少两个备选、正文和标签。' },
    { key: 'cover', label: '封面制作', deps: ['script'], sources: ['copy'], help: '从脚本和文案提炼一个视觉重点，检查缩略图、人物和平台尺寸。' },
  ] },
  { key: 'operations', label: '运营', items: [
    { key: 'publish', label: '上传发布', deps: ['fine', 'share', 'copy', 'cover'], help: '核对版本、链接、商单标识、画质和时间，登记平台及作品地址。' },
    { key: 'comments', label: '评论区维护', deps: ['publish'], help: '记录重要回复、风险评论和高频问题。' },
    { key: 'community', label: '社群维护', deps: ['publish'], help: '记录社群同步、共性问题和收到的案例。' },
    { key: 'retrospective', label: '数据复盘', deps: ['comments', 'community'], sources: ['publish'], ai: true, help: '基于数据和反馈写下保留、改进、停止的做法，记录下一条选题。' },
  ] },
]

export const workflowSteps = Object.fromEntries(workflowGroups.flatMap(group => group.items.map(item => [item.key, item])))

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

export function latestStageVideo(stages, key) {
  const types = stageTypesFor(key)
  return stages.filter(stage => types.includes(stage.kind)).flatMap(stage =>
    (stage.videos || []).map(video => ({ stage, video })))
    .sort((a, b) => (b.video.createdAt || '').localeCompare(a.video.createdAt || ''))[0]
}

export function workflowStatus(project, stages, key) {
  if (!workflowSteps[key]?.video) {
    return project.workflow?.steps?.[key]?.status || { 已完成: 'done', 进行中: 'draft' }[linkedStage(stages, key)?.status] || 'todo'
  }
  const video = latestStageVideo(stages, key)?.video
  return { approved: 'done', submitted: 'review', changes_requested: 'changes' }[video?.review?.status] || (video ? 'draft' : 'todo')
}

export function workflowBlockers(project, stages, key) {
  return (workflowSteps[key]?.deps || []).filter(dep => workflowStatus(project, stages, dep) !== 'done')
}
