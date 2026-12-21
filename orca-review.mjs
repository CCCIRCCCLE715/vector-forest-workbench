import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { del } from '@vercel/blob'
import { cloud, directory, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { lookupVideo, readComments, videoVersion } from './review.mjs'
import { onSessionRevoked, verifyActiveSession } from './accounts.mjs'

const tokensPath = storagePrefix + 'orca-tokens.json'
const proposalPath = videoId => storagePrefix + 'review-proposals/' + videoId + '.json'
const emptyTokens = () => ({ items: [] })
const emptyProposals = () => ({ revision: 0, items: [] })
const defaultTtlMinutes = 15

let tokenWrites = Promise.resolve()
const proposalQueues = new Map()

const digest = value => createHash('sha256').update(value).digest('hex')
const clean = (value, max = 4000) => typeof value === 'string' ? value.trim().slice(0, max) : ''

function serializeProposalOp(videoId, task) {
  const prev = proposalQueues.get(videoId) || Promise.resolve()
  const next = prev.then(task)
  const settled = next.catch(() => {}).finally(() => {
    if (proposalQueues.get(videoId) === settled) proposalQueues.delete(videoId)
  })
  proposalQueues.set(videoId, settled)
  return next
}

function deterministicCommentId(proposalId) {
  const hex = digest('vf-proposal:' + proposalId).slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function formatTimecode(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (hours > 0) return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

function runTokenWrite(operation) {
  const update = async () => {
    const { data, etag } = await readJson(tokensPath, emptyTokens, true)
    const now = Date.now()
    data.items = (data.items || []).filter(item => Date.parse(item.expiresAt) > now && !item.revokedAt)
    const result = await operation(data)
    await writeJson(tokensPath, data, etag)
    return result
  }
  if (cloud) return update()
  const next = tokenWrites.then(update)
  tokenWrites = next.catch(() => {})
  return next
}

function runProposalWrite(videoId, operation) {
  const path = proposalPath(videoId)
  const update = async () => {
    const { data, etag } = await readJson(path, emptyProposals, true)
    data.items ??= []
    const result = await operation(data)
    data.revision = (data.revision || 0) + 1
    await writeJson(path, data, etag)
    return result
  }
  if (cloud) return update()
  return serializeProposalOp(videoId, update)
}

onSessionRevoked(({ accountId, sessionTokenHash }) => {
  void runTokenWrite(data => {
    for (const item of data.items) {
      if ((sessionTokenHash && item.sessionTokenHash === sessionTokenHash) || (!sessionTokenHash && accountId && item.actorId === accountId)) {
        item.revokedAt = new Date().toISOString()
      }
    }
    data.items = data.items.filter(item => !item.revokedAt)
  }).catch(() => {})
})

export async function removeVideoProposalsAndTokens(videoId) {
  if (!videoId) return
  const path = proposalPath(videoId)
  if (cloud) {
    await del([path]).catch(() => {})
  } else {
    await unlink(join(directory, path)).catch(() => {})
  }
  await runTokenWrite(store => {
    store.items = (store.items || []).filter(item => item.videoId !== videoId)
  }).catch(() => {})
}

export async function issueReviewTaskToken({ data, actor, sessionTokenHash, input, origin }) {
  const stageId = clean(input?.stageId, 80)
  const videoId = clean(input?.videoId, 80)
  const { stage, video } = lookupVideo(data, stageId, videoId)
  const project = data.projects.find(item => item.id === stage.projectId)
  if (!project) fail('找不到这版视频所属的项目', 404)
  const version = videoVersion(stage, video)
  const ttlMinutes = Math.min(60, Math.max(1, Number(input?.ttlMinutes) || defaultTtlMinutes))
  const now = Date.now()
  const issuedAt = new Date(now).toISOString()
  const expiresAt = new Date(now + ttlMinutes * 60 * 1000).toISOString()
  const rawToken = 'vft_' + randomBytes(24).toString('base64url')
  const tokenHash = digest(rawToken)
  const tokenId = randomUUID()
  const permissions = ['review:read', 'review:propose']

  await runTokenWrite(store => {
    store.items.push({
      id: tokenId,
      tokenHash,
      actorId: actor.id,
      actorName: actor.name,
      actorUsername: actor.username,
      sessionTokenHash: sessionTokenHash || '',
      projectId: project.id,
      stageId: stage.id,
      videoId: video.id,
      version,
      permissions,
      issuedAt,
      expiresAt,
    })
  })

  return {
    bundle: {
      kind: 'vf-orca-review-task',
      tokenId,
      workbenchUrl: origin.replace(/\/$/, ''),
      taskToken: rawToken,
      issuedAt,
      expiresAt,
      project: { id: project.id, name: project.name, month: project.month, status: project.status },
      stage: { id: stage.id, kind: stage.kind, name: stage.name || stage.kind },
      video: { id: video.id, name: video.name, version },
      actor: { id: actor.id, name: actor.name, username: actor.username },
      permissions,
    },
  }
}

export async function revokeReviewTaskToken({ actor, input }) {
  const tokenId = clean(input?.tokenId, 80)
  const rawToken = clean(input?.taskToken, 160)
  const videoId = clean(input?.videoId, 80)
  const tokenHash = rawToken ? digest(rawToken) : ''
  let revoked = 0
  await runTokenWrite(store => {
    const before = store.items.length
    store.items = store.items.filter(item => {
      if (tokenId && item.id === tokenId) return false
      if (tokenHash && item.tokenHash === tokenHash) return false
      if (!tokenId && !tokenHash && videoId && item.videoId === videoId && item.actorId === actor?.id) return false
      return true
    })
    revoked = before - store.items.length
  })
  return { ok: true, revoked }
}

export async function verifyReviewTaskToken(request) {
  const auth = request.headers.authorization || ''
  if (!auth.startsWith('Bearer ')) fail('缺少审片任务凭证', 401)
  const raw = auth.slice(7).trim()
  if (!raw.startsWith('vft_') || raw.length < 20) fail('审片任务凭证格式无效', 401)
  const tokenHash = digest(raw)
  const { data } = await readJson(tokensPath, emptyTokens)
  const entry = (data.items || []).find(item => item.tokenHash === tokenHash && !item.revokedAt)
  if (!entry) throw Object.assign(new Error('审片任务凭证无效或已失效，请在工作台审片页重新发起'), { status: 401, code: 'TASK_TOKEN_INVALID' })
  if (Date.parse(entry.expiresAt) <= Date.now()) {
    throw Object.assign(new Error('审片任务凭证已过期，请在工作台审片页重新点击「交给助手」'), { status: 401, code: 'TASK_TOKEN_EXPIRED' })
  }
  const actor = await verifyActiveSession(entry.actorId, entry.sessionTokenHash)
  return { ...entry, actor }
}

function assertTokenScope(tokenEntry, input = {}, requiredScope = 'review:read') {
  if (!tokenEntry.permissions?.includes(requiredScope)) {
    fail('当前任务凭证未包含此操作权限', 403)
  }
  if (input.projectId && input.projectId !== tokenEntry.projectId) {
    throw Object.assign(new Error('任务凭证仅限当前绑定的项目，禁止跨项目访问'), { status: 403, code: 'CROSS_PROJECT_DENIED' })
  }
  if (input.stageId && input.stageId !== tokenEntry.stageId) {
    throw Object.assign(new Error('任务凭证仅限当前绑定的制作阶段，禁止跨阶段访问'), { status: 403, code: 'CROSS_STAGE_DENIED' })
  }
  if (input.videoId && input.videoId !== tokenEntry.videoId) {
    throw Object.assign(new Error('任务凭证仅限签发时的视频版本，禁止跨版本读写'), { status: 403, code: 'CROSS_VERSION_DENIED' })
  }
}

export function annotateCommentConflicts(items, windowSeconds = 3) {
  const sorted = [...items].sort((a, b) => (a.time - b.time) || (a.createdAt || '').localeCompare(b.createdAt || ''))
  return sorted.map(item => {
    const neighbors = sorted.filter(other =>
      other.id !== item.id &&
      Math.abs((Number(other.time) || 0) - (Number(item.time) || 0)) <= windowSeconds &&
      other.text.trim() !== item.text.trim()
    )
    const conflictWith = neighbors.map(other => `${other.author} (${formatTimecode(other.time)})`)
    return {
      id: item.id,
      time: item.time,
      timecode: formatTimecode(item.time),
      text: item.text,
      author: item.author,
      resolved: Boolean(item.resolved),
      createdAt: item.createdAt,
      ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
      conflict: conflictWith.length > 0,
      conflictWith,
      ...(conflictWith.length > 0 ? { nearbyNote: '相近时间点存在多条不同意见，请结合画面确认互补或取舍' } : {}),
    }
  })
}

export async function readScopedReview({ data, tokenEntry, input = {} }) {
  assertTokenScope(tokenEntry, input, 'review:read')
  const { stage, video } = lookupVideo(data, tokenEntry.stageId, tokenEntry.videoId)
  const project = data.projects.find(item => item.id === stage.projectId)
  if (!project || project.id !== tokenEntry.projectId) fail('当前绑定项目不存在或已归档', 404)
  const version = videoVersion(stage, video)
  const comments = await readComments(data, stage.id, video.id)
  const allItems = comments.items || []
  const openRaw = allItems.filter(item => !item.resolved)
  const onlyOpen = input.onlyOpen !== false
  const targetList = onlyOpen ? openRaw : allItems
  const items = annotateCommentConflicts(targetList)
  const ownerName = data.members.find(member => member.id === (stage.ownerId || project.ownerId))?.name || '待分配'

  return {
    project: { id: project.id, name: project.name, month: project.month, status: project.status, ownerName },
    stage: { id: stage.id, kind: stage.kind, name: stage.name || stage.kind, status: stage.status },
    video: {
      id: video.id,
      name: video.name,
      version,
      ...(Number.isFinite(video.duration) && video.duration > 0 ? { duration: video.duration } : {}),
      reviewStatus: video.review?.status || 'unsubmitted',
    },
    actor: tokenEntry.actor,
    permissions: tokenEntry.permissions,
    expiresAt: tokenEntry.expiresAt,
    commentsRevision: comments.revision || 0,
    totalCount: allItems.length,
    openCount: openRaw.length,
    items,
  }
}

function normalizeCommentText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim()
}

function validateProposalTime(rawTime, video, explicitMaxDuration) {
  const numeric = Number(rawTime)
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 86400) fail('批注时间点无效')
  const maxDuration = Number(explicitMaxDuration) > 0 ? Number(explicitMaxDuration) : (Number(video?.duration) > 0 ? Number(video.duration) : 0)
  if (maxDuration > 0 && numeric > Math.ceil(maxDuration * 100) / 100 + 0.25) {
    fail(`批注时间点（${formatTimecode(numeric)}）超出视频总时长（${formatTimecode(maxDuration)}）`)
  }
  return Math.round(numeric * 100) / 100
}

async function createCommentProposal({ data, stage, video, project, actor, proposedByLabel, input = {}, origin = '' }) {
  const text = normalizeCommentText(input.text)
  if (!text || text.length > 4000) fail('请填写 4000 字以内的补充意见')
  const time = validateProposalTime(input.time, video, input.duration)
  const clientRequestId = clean(input.clientRequestId, 120) || digest(`${actor.id}:${video.id}:${time}:${text}`).slice(0, 32)

  const comments = await readComments(data, stage.id, video.id)
  const alreadyInComments = (comments.items || []).some(item =>
    normalizeCommentText(item.text) === text && Math.abs((Number(item.time) || 0) - time) <= 1.5
  )
  if (alreadyInComments) {
    fail('当前视频版本中已存在相同时间点与内容的批注，整理已有意见不会重复提交', 409)
  }

  const version = videoVersion(stage, video)
  const baseRevision = Number.isInteger(input.baseRevision) ? input.baseRevision : (comments.revision || 0)
  const confirmUrl = origin ? `${origin.replace(/\/$/, '')}/#review/${stage.id}/${video.id}` : `#review/${stage.id}/${video.id}`

  return runProposalWrite(video.id, async store => {
    const existing = store.items.find(item => item.clientRequestId === clientRequestId && item.status !== 'cancelled')
    if (existing) {
      return { ok: true, duplicate: true, proposal: existing, confirmUrl, pendingItems: store.items.filter(i => i.status === 'pending') }
    }
    if (store.items.filter(item => item.status === 'pending').length >= 50) {
      fail('当前版本待确认的补充意见已达上限，请先在网页端处理现有草稿', 429)
    }
    const proposal = {
      id: 'prop_' + randomUUID(),
      clientRequestId,
      projectId: project.id,
      projectName: project.name,
      stageId: stage.id,
      stageKind: stage.kind,
      videoId: video.id,
      videoName: video.name,
      version,
      time,
      timecode: formatTimecode(time),
      text,
      baseRevision,
      proposedBy: {
        id: actor.id,
        name: proposedByLabel || actor.name,
        username: actor.username,
      },
      status: 'pending',
      createdAt: new Date().toISOString(),
    }
    store.items.push(proposal)
    return { ok: true, duplicate: false, proposal, confirmUrl, pendingItems: store.items.filter(i => i.status === 'pending') }
  })
}

export async function proposeScopedComment({ data, tokenEntry, input = {}, origin = '' }) {
  assertTokenScope(tokenEntry, input, 'review:propose')
  const { stage, video } = lookupVideo(data, tokenEntry.stageId, tokenEntry.videoId)
  const project = data.projects.find(item => item.id === stage.projectId)
  if (!project || project.id !== tokenEntry.projectId) fail('当前绑定项目不存在或已归档', 404)
  const res = await createCommentProposal({
    data,
    stage,
    video,
    project,
    actor: tokenEntry.actor,
    proposedByLabel: tokenEntry.actor.name,
    input,
    origin,
  })
  return { ok: res.ok, duplicate: res.duplicate, proposal: res.proposal, confirmUrl: res.confirmUrl }
}

export async function proposeAgentComment({ data, actor, input = {}, origin = '' }) {
  const stageId = clean(input.stageId, 80)
  const videoId = clean(input.videoId, 80)
  const { stage, video } = lookupVideo(data, stageId, videoId)
  const project = data.projects.find(item => item.id === stage.projectId)
  if (!project) fail('找不到这版视频所属的项目', 404)
  const baseName = String(actor?.name || '助手').replace(/（Agent）$/, '')
  return createCommentProposal({
    data,
    stage,
    video,
    project,
    actor: { id: actor?.id || 'local-agent', name: baseName, username: actor?.username || '' },
    proposedByLabel: `${baseName}（助手草稿）`,
    input: { ...input, time: Number.isFinite(Number(input.time)) ? Math.max(0, Number(input.time)) : 0 },
    origin,
  })
}

export async function listReviewProposals(data, stageId, videoId, preloadedComments = null) {
  lookupVideo(data, stageId, videoId)
  const [{ data: store }, comments] = await Promise.all([
    readJson(proposalPath(videoId), emptyProposals),
    preloadedComments ? Promise.resolve(preloadedComments) : readComments(data, stageId, videoId),
  ])
  const items = (store.items || []).filter(item => item.status === 'pending')
  return {
    revision: store.revision || 0,
    commentsRevision: comments.revision || 0,
    items,
  }
}

export async function decideReviewProposal({ data, actor, input = {}, saveReviewComments }) {
  const stageId = clean(input.stageId, 80)
  const videoId = clean(input.videoId, 80)
  const proposalId = clean(input.proposalId, 120)
  const decision = input.decision
  if (!proposalId) fail('缺少待确认意见编号')
  if (!['confirm', 'cancel'].includes(decision)) fail('请选择确认写入或取消')
  const { video } = lookupVideo(data, stageId, videoId)

  // Serialize decisions per videoId so concurrent confirm & cancel cannot race.
  return serializeProposalOp(videoId, async () => {
    const path = proposalPath(videoId)
    const { data: store, etag } = await readJson(path, emptyProposals, true)
    store.items ??= []
    const target = store.items.find(item => item.id === proposalId)
    if (!target) fail('找不到这条待确认意见', 404)
    if (target.videoId !== videoId || target.stageId !== stageId) {
      fail('目标视频版本已切换，请回到对应版本后再确认', 409)
    }

    if (decision === 'cancel') {
      if (target.status === 'confirmed') fail('这条意见已经确认写入，无法取消', 409)
      if (target.status === 'pending') {
        target.status = 'cancelled'
        target.decidedAt = new Date().toISOString()
        target.decidedBy = { id: actor.id, name: actor.name, username: actor.username }
        store.revision = (store.revision || 0) + 1
        await writeJson(path, store, etag)
      }
      const latestComments = await readComments(data, stageId, videoId)
      return {
        ok: true,
        cancelled: true,
        proposalsRevision: store.revision || 0,
        comments: latestComments,
        proposals: store.items.filter(item => item.status === 'pending'),
      }
    }

    // decision === 'confirm'
    if (target.status === 'confirmed') {
      const latestComments = await readComments(data, stageId, videoId)
      return {
        ok: true,
        duplicate: true,
        proposal: target,
        proposalsRevision: store.revision || 0,
        comments: latestComments,
        proposals: store.items.filter(item => item.status === 'pending'),
      }
    }
    if (target.status === 'cancelled') fail('这条待确认意见已取消', 409)

    const currentComments = await readComments(data, stageId, videoId)
    const expectedRevision = Number.isInteger(input.expectedRevision) ? input.expectedRevision : target.baseRevision
    if (Number.isInteger(expectedRevision) && expectedRevision !== (currentComments.revision || 0)) {
      throw Object.assign(
        new Error('当前版本批注已有更新，已刷新最新记录，请重新核对后再点击确认写入'),
        { status: 409, code: 'PROPOSAL_REVISION_CHANGED', commentsRevision: currentComments.revision || 0 }
      )
    }

    const finalText = input.text !== undefined ? normalizeCommentText(input.text) : target.text
    if (!finalText || finalText.length > 4000) fail('请填写 4000 字以内的修改意见')
    const finalTime = input.time !== undefined
      ? validateProposalTime(input.time, video, input.duration)
      : validateProposalTime(target.time, video, input.duration)

    const commentId = deterministicCommentId(proposalId)
    const savedComments = await saveReviewComments({
      stageId,
      videoId,
      revision: currentComments.revision || 0,
      operation: 'add',
      id: commentId,
      time: finalTime,
      text: finalText,
    }, actor)

    // Re-read in cloud mode if needed, or persist directly with the held lock in local mode.
    const latestStoreLoad = cloud ? await readJson(path, emptyProposals, true) : { data: store, etag }
    const row = (latestStoreLoad.data.items || []).find(item => item.id === proposalId)
    let confirmedProposal = target
    if (row) {
      row.status = 'confirmed'
      row.text = finalText
      row.time = finalTime
      row.timecode = formatTimecode(finalTime)
      row.commentId = commentId
      row.decidedAt = new Date().toISOString()
      row.decidedBy = { id: actor.id, name: actor.name, username: actor.username }
      confirmedProposal = { ...row }
    }
    latestStoreLoad.data.revision = (latestStoreLoad.data.revision || 0) + 1
    await writeJson(path, latestStoreLoad.data, latestStoreLoad.etag)

    return {
      ok: true,
      duplicate: false,
      proposal: confirmedProposal,
      proposalsRevision: latestStoreLoad.data.revision,
      comments: savedComments,
      proposals: (latestStoreLoad.data.items || []).filter(item => item.status === 'pending'),
    }
  })
}
