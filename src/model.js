import { roughKind, fineKinds } from './studio-model.js'

export const categories = ['AIGC 类', '设计类', 'Coding 类', '办公类', '其他']

export function projectCategories(project) {
  if (!project) return []
  const list = Array.isArray(project.categories) && project.categories.length
    ? project.categories
    : (project.category ? [project.category] : [])
  const valid = [...new Set(list.filter(item => categories.includes(item)))]
  return valid.length ? valid : (project.category ? [project.category] : [])
}

export function projectOwnerIds(project) {
  if (!project) return []
  const list = Array.isArray(project.ownerIds)
    ? project.ownerIds
    : (project.ownerId ? [project.ownerId] : [])
  return [...new Set(list.filter(Boolean))]
}
export const projectStates = ['未排期', '暂定', '已排期', '已完成', '已取消']
export const stageStates = ['未开始', '进行中', '已完成', '已停滞']
export const dealStates = ['待提案', '已发提案', '客户反馈中', '已定题', '已交付', '已终止']
export const topicDecisions = ['候选', '已定题', '暂缓', '放弃']
export const platforms = ['抖音', '小红书', 'B 站', '视频号', '全平台', '其他']
export const kinds = ['选题', '大纲审核', '脚本审核', roughKind, ...fineKinds, '发布／发稿']
export const release = kinds.at(-1)
export const colors = categories.map((_, index) => 'var(--chart-' + (index + 1) + ')')
export const stageColors = [...colors, 'var(--primary)']
export const msPerDay = 86400000
export const dayNumber = date => Date.parse(date + 'T00:00:00Z') / msPerDay
export const dayFromNumber = number => new Date(number * msPerDay).toISOString().slice(0, 10)
export const addDays = (date, days) => dayFromNumber(dayNumber(date) + days)
export const monthLabel = month => {
  const [year, number] = month.split('-')
  return year + ' 年 ' + Number(number) + ' 月'
}
export const shortDate = date => date ? date.slice(5).replace('-', '/') : '—'
export const dateRange = (start, end, startPeriod, endPeriod) => {
  if (!start && !end) return '待排期'
  const format = (date, period) => shortDate(date) + (period ? ' ' + periodName(period) : '')
  return start && end && (start !== end || startPeriod !== endPeriod)
    ? format(start, startPeriod) + ' – ' + format(end, endPeriod)
    : format(end || start, end ? endPeriod : startPeriod)
}
export const stageEnd = (stage, project) => stage.kind === release ? project.end : stage.end || stage.start
export const stageStart = (stage, project) => stage.kind === release ? project.end : stage.start || stage.end
export const todayDate = () => new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit'}).format(new Date())

export const periodName = period => period === 'am' ? '上午' : '下午'
export const halfNumber = (date, period) => date ? dayNumber(date)*2 + (period === 'pm' ? 1 : 0) : null
export const halfDate = slot => dayFromNumber(Math.floor(slot/2))
export const halfPeriod = slot => slot % 2 === 0 ? 'am' : 'pm'
export const halfLabel = (slot, short = false) => (short ? shortDate(halfDate(slot)) : halfDate(slot)) + ' ' + periodName(halfPeriod(slot))
export const projectFirst = project => project.start ? halfNumber(project.start, project.startPeriod || 'am') : projectLast(project)
export const projectLast = project => project.end ? halfNumber(project.end, project.endPeriod || 'pm') : halfNumber(project.start, project.startPeriod || 'am')
export const stagePoint = (stage, project) => stage.kind === release ? halfNumber(project.end,project.endPeriod || 'pm') : stage.end ? halfNumber(stage.end,stage.endPeriod || 'pm') : halfNumber(stage.start,stage.startPeriod || 'am')
export const stagePeriod = (stage, project, atStart) => {
  if (stage.kind === release) return project.endPeriod
  if (atStart) return stage.start ? stage.startPeriod : stage.endPeriod
  return stage.end ? stage.endPeriod : stage.startPeriod
}

export function analyzeScheduleImpact(data, projectId, nextEnd, nextEndPeriod = 'pm', nextOwnerIds) {
  const project = (data?.projects || []).find(item => item.id === projectId)
  if (!project || !nextEnd) {
    return { releaseChanged: false, requiresConfirm: false, affectedStages: [], outOfRangeStages: [], ownerConflicts: [] }
  }
  const prevEnd = project.end || ''
  const prevPeriod = project.endPeriod || 'pm'
  const releaseChanged = Boolean(prevEnd) && (prevEnd !== nextEnd || prevPeriod !== nextEndPeriod)
  if (!releaseChanged) {
    return { releaseChanged: false, requiresConfirm: false, affectedStages: [], outOfRangeStages: [], ownerConflicts: [] }
  }
  const memberName = id => (data?.members || []).find(m => m.id === id)?.name || '待分配'
  const memberNames = ids => ids.length ? ids.map(memberName).join('、') : '待分配'
  const effectiveProjectOwners = nextOwnerIds !== undefined
    ? (Array.isArray(nextOwnerIds) ? [...new Set(nextOwnerIds.filter(Boolean))] : (nextOwnerIds ? [nextOwnerIds] : []))
    : projectOwnerIds(project)
  const effectiveProjectOwner = effectiveProjectOwners[0] || ''
  const nextEndSlot = halfNumber(nextEnd, nextEndPeriod)
  const projectStages = (data?.stages || []).filter(stage => stage.projectId === projectId)

  const affectedStages = projectStages
    .filter(stage => stage.status !== '已完成')
    .map(stage => {
      const assignedIds = stage.ownerId ? [stage.ownerId] : effectiveProjectOwners
      const assignedId = assignedIds[0] || ''
      return {
        id: stage.id,
        kind: stage.kind,
        name: stage.name || stage.kind,
        status: stage.status,
        ownerId: assignedId,
        ownerIds: assignedIds,
        ownerName: memberNames(assignedIds),
        end: stage.kind === release ? nextEnd : (stage.end || stage.start || ''),
        endPeriod: stage.kind === release ? nextEndPeriod : (stage.end ? (stage.endPeriod || 'pm') : (stage.startPeriod || 'am')),
      }
    })

  const outOfRangeStages = projectStages
    .filter(stage => stage.kind !== release && (stage.end || stage.start))
    .map(stage => {
      const slot = stagePoint(stage, project)
      return { stage, slot }
    })
    .filter(({ slot }) => slot !== null && nextEndSlot !== null && slot > nextEndSlot)
    .map(({ stage }) => ({
      id: stage.id,
      kind: stage.kind,
      name: stage.name || stage.kind,
      date: stage.end || stage.start,
      period: stage.end ? (stage.endPeriod || 'pm') : (stage.startPeriod || 'am'),
      ownerName: memberNames(stage.ownerId ? [stage.ownerId] : effectiveProjectOwners),
    }))

  const involvedOwnerIds = new Set(affectedStages.flatMap(item => item.ownerIds || (item.ownerId ? [item.ownerId] : [])).filter(Boolean))
  for (const id of effectiveProjectOwners) involvedOwnerIds.add(id)

  const ownerConflicts = []
  for (const otherProject of (data?.projects || [])) {
    if (otherProject.id === projectId || ['已完成', '已取消'].includes(otherProject.status)) continue
    const otherStages = (data?.stages || []).filter(s => s.projectId === otherProject.id && s.status !== '已完成')
    const otherProjectOwners = projectOwnerIds(otherProject)
    for (const st of otherStages) {
      const stOwners = st.ownerId ? [st.ownerId] : otherProjectOwners
      const slot = stagePoint(st, otherProject)
      if (slot === null || slot !== nextEndSlot) continue
      for (const stOwner of stOwners) {
        if (!stOwner || !involvedOwnerIds.has(stOwner)) continue
        ownerConflicts.push({
          projectId: otherProject.id,
          projectName: otherProject.name,
          stageKind: st.kind,
          ownerId: stOwner,
          ownerName: memberName(stOwner),
          date: nextEnd,
          period: nextEndPeriod,
        })
      }
    }
  }

  return {
    releaseChanged: true,
    previousRelease: `${prevEnd} ${periodName(prevPeriod)}`,
    nextRelease: `${nextEnd} ${periodName(nextEndPeriod)}`,
    affectedStages,
    outOfRangeStages,
    ownerConflicts,
    requiresConfirm: outOfRangeStages.length > 0 || ownerConflicts.length > 0 || affectedStages.some(s => s.kind !== release && s.end),
  }
}

export const reviewKinds = [roughKind, ...fineKinds]
export const videoTypes = {
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
}
export const maxVideosPerStage = 3
export function videoReplacementPrompt(oldest) {
  const warning = oldest.review?.status === 'submitted' || oldest.review?.rework?.state === 'open'
    ? '这版仍有未完成的审核或改稿。' : ''
  return `此阶段最多保留 ${maxVideosPerStage} 版。上传成功后会删除最早的「${oldest.name}」和对应批注，只保留归档记录。${warning}确定继续上传吗？`
}
export const videoLimit = 1024 ** 3
export const videoReviewLink = (stageId, videoId) => '#review/' + stageId + '/' + videoId
