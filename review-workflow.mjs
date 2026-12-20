import { fail } from './storage.mjs'
import { lookupVideo, reopenLinkedRework } from './review.mjs'
import { fineKinds, reviewChecks, roughKind, workflowStatus } from './src/studio-model.js'

const pending = () => ({ state: 'pending' })
const dueTimestamp = (date, period) => Date.parse(date + (period === 'am' ? 'T12:00:00+08:00' : 'T18:00:00+08:00'))

function verifiedChecks(keys, expected, message) {
  const ids = expected.map(([key]) => key)
  if (!Array.isArray(keys) || !ids.every(key => keys.includes(key))) fail(message, 422)
  return ids
}

function reworkDeadline(input, stage, project, validDate, now) {
  const date = validDate(input.dueDate)
  if (input.duePeriod && !['am', 'pm'].includes(input.duePeriod)) fail('请选择上午或下午')
  if (date) return { dueDate: date, duePeriod: input.duePeriod || 'pm' }

  const candidates = [
    [stage.end, stage.endPeriod || 'pm'],
    [stage.start, stage.startPeriod || 'am'],
    [project.end, project.endPeriod || 'pm'],
  ]
  const next = candidates.find(([day, period]) => day && dueTimestamp(day, period) >= +now)
  return { dueDate: next?.[0] || '', duePeriod: next?.[1] || 'pm' }
}

function canActorDecideReview(project, stage, actor) {
  if (!actor) return true
  const designatedReviewer = stage.reviewerId || project.reviewerId || ''
  if (!designatedReviewer) {
    if (process.env.WORKBENCH_STRICT_REVIEW_ROLE === '1') {
      return actor.role === 'admin' || actor.role === 'reviewer' || actor.id === project.ownerId
    }
    return true
  }
  return actor.id === designatedReviewer || actor.role === 'admin' || actor.id === project.ownerId
}

export function updateReview(data, action, input, validDate, now = new Date(), actor = null) {
  const { stage, video } = lookupVideo(data, input.stageId, input.videoId)
  const project = data.projects.find(item => item.id === stage.projectId)
  if (!project) fail('找不到这版视频所属的项目', 404)
  const current = video.review
  const strictChecks = Boolean(input.requireChecks || process.env.WORKBENCH_STRICT_REVIEW_CHECKS === '1')

  if (action === 'review.sync') {
    if (!current) fail('请先提交审核', 409)
    return { changed: false }
  }

  if (action === 'review.withdraw') {
    if (!current) return { changed: false }
    if (current.status !== 'submitted') fail('只能撤回待审核状态的提交', 409)
    if (actor && current.submittedBy?.id && current.submittedBy.id !== actor.id && !canActorDecideReview(project, stage, actor)) {
      fail('只有提审人本人或审核负责人可以撤回审核', 403)
    }
    reopenLinkedRework(data, stage, video)
    delete video.review
    return { changed: true }
  }

  if (action === 'review.submit') {
    if (current?.status === 'submitted') return { changed: false }
    if (current) fail('此版本已经审核，请上传新版本后重新提审', 409)
    if (stage.videos.at(-1)?.id !== video.id) fail('请提交此节点中最新上传的视频', 409)

    if (strictChecks && fineKinds.includes(stage.kind)) {
      const roughStages = data.stages.filter(item => item.projectId === project.id && item.kind === roughKind)
      const hasPendingRough = roughStages.some(item => (item.videos?.length || 0) > 0) &&
        workflowStatus(project, data.stages.filter(item => item.projectId === project.id), 'aroll') !== 'done'
      if (hasPendingRough) {
        fail('该项目已有口播粗剪视频尚未通过审核，请先通过「口播粗剪」后再提审精剪', 422)
      }
    }

    const expectedSelf = stage.kind === roughKind ? reviewChecks.rough : reviewChecks.fine
    const selfChecks = (strictChecks || input.selfChecks !== undefined)
      ? verifiedChecks(input.selfChecks, expectedSelf, '请先逐项勾选提审自检清单后再提交审核')
      : undefined

    const submitter = typeof input.submitter === 'string' ? input.submitter.trim().slice(0, 50) : ''
    video.review = {
      status: 'submitted', submittedAt: now.toISOString(), submitter,
      notifications: { submitted: pending() },
      ...(selfChecks ? { selfChecks } : {}),
    }
    stage.status = '进行中'
    const eligibleStages = data.stages.filter(item => item.projectId === project.id &&
      (item.id === stage.id || (stage.kind === '视频修改' && item.kind === '视频初稿')))
    const earlierVideos = eligibleStages.flatMap(item => item.videos || [])
    const returned = earlierVideos.filter(item => item.review?.rework?.state === 'open')
      .sort((a, b) => b.review.decidedAt.localeCompare(a.review.decidedAt))[0]
    if (returned) {
      returned.review.rework.state = 'resubmitted'
      returned.review.rework.resubmittedVideoId = video.id
    }
    return { changed: true }
  }

  const { decision } = input
  if (!['approved', 'changes_requested'].includes(decision)) fail('请选择通过或退回修改')
  if (current?.status === decision) return { changed: false }
  if (current?.status !== 'submitted') fail('只能审核待审核的视频版本', 409)
  if (!canActorDecideReview(project, stage, actor)) {
    fail('当前项目或节点已指定审核负责人，你没有终审权限', 403)
  }

  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (reason.length > 500) fail('审核意见不能超过 500 字')

  if (decision === 'approved' && (strictChecks || input.reviewerChecks !== undefined)) {
    const expectedDecision = stage.kind === roughKind ? reviewChecks.roughDecision : reviewChecks.fineDecision
    current.reviewerChecks = verifiedChecks(input.reviewerChecks, expectedDecision, '请先完成审核核对清单后再点击通过')
  } else if (Array.isArray(input.reviewerChecks) && input.reviewerChecks.length) {
    current.reviewerChecks = input.reviewerChecks
  }

  if (decision === 'changes_requested') {
    if (!reason) fail('请填写退回原因')
    const owner = [stage.ownerId, project.ownerId].map(id => data.members.find(member => member.id === id)).find(Boolean)
    if (!owner) fail('请先为节点或项目选择团队负责人', 422)
    current.rework = { state: 'open', ownerId: owner.id, ...reworkDeadline(input, stage, project, validDate, now) }
    current.notifications.task = pending()
  }
  Object.assign(current, { status: decision, decidedAt: now.toISOString(), reason })
  if (stage.videos.at(-1)?.id === video.id) stage.status = decision === 'approved' ? '已完成' : '进行中'
  current.notifications.decision = pending()
  return { changed: true }
}

export function reviewDueTimestamp({ dueDate, duePeriod }) {
  return dueDate && String(dueTimestamp(dueDate, duePeriod))
}
