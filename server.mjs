import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  saveCodexCover, cleanupExpiredCoverHistory, finalizeCover,
  listCoverHistory, normalizeDocKey, sendCoverFace, sendCoverImage,
} from './cover.mjs'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import {
  acceptLocalVideo, beginVideo, cleanupExpiredReviewVideos, commitVideo, deleteVideo,
  prepareLocalPlayback, readComments, removeVideoFiles, sendVideo, syncVideoCompletion, updateComments,
} from './review.mjs'
import { updateReview } from './review-workflow.mjs'
import { deliverReviewEvents } from './feishu-review.mjs'
import { assistProjectStep, generateVideoPackaging, readProjectDocument } from './content-sources.mjs'
import { findStudioProject, saveStudioCover, saveStudioStep, studioSources } from './studio.mjs'
import { finishLocalPlan, planForChange, readPlans, runPlan } from './project-plans.mjs'
import { importWriting, syncWriting, writePrompt } from './studio-writing.mjs'
import { checkedFiles, downloadStudioFile, uploadStudioFile } from './studio-files.mjs'
import { linkWork, readSnapshot, studioProgress, studioMetrics, studioTopics } from './studio-progress.mjs'
import { topicSearch } from './studio-topics.mjs'
import { materialKind } from './src/project-material.js'
import { analyzeScheduleImpact, categories, projectStates, stageStates, kinds, release, halfNumber, todayDate } from './src/model.js'
import { linkedStepKey, stageReviewLocks } from './src/studio-model.js'
import { cleanupTopicMedia, importFavorites, importWeeklyHot, addTopic, addTopicComment, enrichTopic, findTopicById, markTopicPromoted, readTopics, setTopicDeleted, toggleTopicFavorite, updateTopic } from './topics.mjs'
import {
  acknowledgeOpsErrors, enqueueWorkerTask, hasAutomationHeader, manageWorkerQueue,
  readOpsAlertSummary, readOpsMonitor, readWeeklyHotConfig, reportJobRun,
  saveWeeklyHotConfig, updateWorkerTask, verifyAutomationKey, workerHeartbeat,
} from './ops-monitor.mjs'
import { proxyTopicMedia, sendCachedTopicThumbById, sendTopicThumb } from './topic-parser.mjs'
import { createInviteCode, currentAccount, getAccountPolicy, isTeamAccount, listTeamAccess, setMemberAccess, signInAccount, signOutAccount, tokenHashFromRequest } from './accounts.mjs'
import { deleteDeal, findDealById, linkDealToProject, readDeals, saveDeal } from './deals.mjs'
import { decideReviewProposal, issueReviewTaskToken, listReviewProposals, proposeScopedComment, readScopedReview, verifyReviewTaskToken } from './orca-review.mjs'
import { readActivity, recordActivity, visitTarget } from './activity.mjs'
import {
  addAttendance, addExpense, deleteAttendance, deleteExpense,
  readTeamOps, sendOpsFile, updateAttendanceStatus, updateExpenseStatus,
} from './team-ops.mjs'
import {
  acceptSkillPackage, deleteSkill, readSkills, saveSkill, sendSkillPackage,
} from './skills.mjs'
import {
  chatWithAgent, clearAgentRuns, deleteAgentConfig, executeWorkbenchTool,
  getAgentState, recordLocalAgentRun, resolveScopedToken, saveAgentConfig, setDefaultAgent,
  testAgentConnection, workbenchToolSpecs,
} from './agents.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
let writes = Promise.resolve()

const blobPath = storagePrefix + 'workbench.json'
const emptyData = () => ({ revision: 0, members: [], projects: [], stages: [] })
const loadData = (forWrite = false) => readJson(blobPath,emptyData,forWrite)
const persist = (data, etag) => writeJson(blobPath,data,etag)

// Serialize comments with video deletion and retention for both the UI and Agent.
function saveReviewComments(input, actor) {
  const op = writes.then(async () => {
    const { data, etag } = await loadData(true)
    const stage = data.stages.find(item => item.id === input.stageId)
    const comments = await updateComments(data, input, actor)
    const video = stage.videos.find(item => item.id === input.videoId)
    const hasComments = comments.items.length > 0
    const completed = hasComments && comments.items.every(item => item.resolved)
    if (syncVideoCompletion(stage, input.videoId, completed) || video.hasComments !== hasComments) {
      video.hasComments = hasComments
      data.revision++
      await persist(data, etag)
    }
    return comments
  })
  writes = op.catch(() => {})
  return op
}

function equal(value, expected) {
  if (typeof value !== 'string' || typeof expected !== 'string' || !expected) return false
  const left = Buffer.from(value)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

async function bodyJson(request, maximum = 65536) {
  if (!request.headers['content-type']?.startsWith('application/json')) fail('请求格式无效', 415)
  if (Number(request.headers['content-length']) > maximum) fail('内容太长', 413)
  try {
    if (request.body !== undefined) {
      return typeof request.body === 'string' ? JSON.parse(request.body) : request.body
    }
    const chunks = []
    let bytes = 0
    for await (const chunk of request) {
      bytes += chunk.length
      if (bytes > maximum) fail('内容太长', 413)
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    if (error.status) throw error
    fail('请求格式无效')
  }
}

function string(value, limit = 200) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

function validDate(value) {
  if (!value) return ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) fail('请输入有效日期')
  const parsed = new Date(value + 'T00:00:00Z')
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== value) fail('请输入有效日期')
  return value
}

function checkedLink(value) {
  const link = string(value, 3000)
  if (!link) return ''
  try { if (['https:', 'http:'].includes(new URL(link).protocol)) return link } catch {}
  return fail('请填写以 https:// 或 http:// 开头的链接')
}

function checkedPeriod(value, fallback) {
  if (value && value !== 'am' && value !== 'pm') fail('请选择上午或下午')
  return value || fallback
}

function dateFields(input) {
  const start = validDate(input.start)
  const end = validDate(input.end)
  const startPeriod = checkedPeriod(input.startPeriod, 'am')
  const endPeriod = checkedPeriod(input.endPeriod, 'pm')
  if (start && end && halfNumber(start,startPeriod) > halfNumber(end,endPeriod)) fail('结束时间应在开始时间之后')
  return { start, end, startPeriod, endPeriod }
}

function ownerId(data, value) {
  if (value && !data.members.some(member => member.id === value)) fail('请从团队成员中选择负责人')
  return value || ''
}

function ownerIds(data, input) {
  if (Array.isArray(input.ownerIds)) {
    return [...new Set(input.ownerIds.map(id => ownerId(data, id)).filter(Boolean))]
  }
  const single = ownerId(data, input.ownerId)
  return single ? [single] : []
}

function normalizedCategories(input) {
  const raw = Array.isArray(input.categories)
    ? input.categories
    : (input.category !== undefined ? [input.category] : [])
  const list = [...new Set(raw.filter(item => categories.includes(item)))]
  if (!list.length) fail('请选择类型和排期状态')
  return list
}

function normalizeProject(input, data) {
  const name = string(input.name)
  if (!name) fail('请填写项目名称')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month)) fail('请选择归属月份')
  if (!projectStates.includes(input.status)) fail('请选择类型和排期状态')
  const projectCats = normalizedCategories(input)
  const projectOwners = ownerIds(data, input)
  if (!Array.isArray(input.platforms)) fail('请选择分发平台')
  return {
    name, month: input.month, category: projectCats[0], categories: projectCats, status: input.status,
    ownerId: projectOwners[0] || '', ownerIds: projectOwners,
    ...(input.reviewerId !== undefined ? { reviewerId: ownerId(data, input.reviewerId) } : {}),
    ...(input.sourceTopicId !== undefined ? { sourceTopicId: string(input.sourceTopicId, 80) } : {}),
    ...(input.dealId !== undefined ? { dealId: string(input.dealId, 80) } : {}),
    ...dateFields(input),
    platforms: [...new Set(input.platforms.map(platform => string(platform, 45)).filter(Boolean))],
    link: checkedLink(input.link), note: string(input.note, 6000),
  }
}

function canDeleteProject(project, actor) {
  return project.createdById ? project.createdById === actor.id : isTeamAccount(actor)
}

function workspaceView({ deletedProjects, projects, ...active }, actor) {
  return { ...active, projects: projects.map(project => ({ ...project, canDelete: canDeleteProject(project, actor) })) }
}

function changeData(data, { action, id, input, revision }, actor, source) {
  if (revision !== data.revision) fail('数据已更新，已刷新，请确认后再保存', 409)
  if (action === 'workflow.step') {
    saveStudioStep(data, findStudioProject(data, id), input, checkedLink, source, actor.name)
  } else if (action === 'workflow.sync') {
    if (!['brief', 'script', 'start'].includes(input.key)) fail('请指定要同步的项目资料')
    findStudioProject(data, id)
  } else if (action === 'workflow.cover' || action === 'workflow.copyDraft') {
    saveStudioCover(findStudioProject(data, id), input, action === 'workflow.copyDraft', actor.name)
  } else if (action === 'workflow.work') {
    linkWork(data, findStudioProject(data, id), source, input)
  } else if (action === 'project.delete') {
    const project = findStudioProject(data, id)
    if (!canDeleteProject(project, actor)) fail('你没有权限删除这个项目', 403)
    if (input.name !== project.name) fail('项目名称已变更，请重新打开项目后确认', 409)
    const stages = data.stages.filter(stage => stage.projectId === id)
    data.deletedProjects ??= []
    data.deletedProjects.push({ project, stages, deletedById: actor.id, deletedAt: new Date().toISOString() })
    data.projects = data.projects.filter(item => item.id !== id)
    data.stages = data.stages.filter(stage => stage.projectId !== id)
  } else if (action === 'project.save') {
    const project = normalizeProject(input, data)
    const existing = data.projects.find(record => record.id === id)
    if (id && !existing) fail('项目已找不到', 404)
    if (existing) {
      if (input.checkScheduleImpact && !input.confirmScheduleImpact) {
        const impact = analyzeScheduleImpact(data, existing.id, project.end, project.endPeriod, project.ownerIds)
        if (impact.requiresConfirm) {
          throw Object.assign(new Error('修改发布日期会影响现有阶段或产生负责人时间冲突，请核对后再确认保存'), {
            status: 409,
            code: 'SCHEDULE_IMPACT_CONFIRM_REQUIRED',
            scheduleImpact: impact,
          })
        }
      }
      Object.assign(existing, project)
    } else {
      const projectId = randomUUID()
      data.projects.push({ id: projectId, createdById: actor.id, ...project })
      data.stages.push(...kinds.map(kind => ({
        id: randomUUID(), projectId, kind, name: kind, status: '未开始',
        start: '', end: '', ownerId: '', link: '', reviewUrl: '',
      })))
      if (input.materialText || (project.link && ['brief', 'script'].includes(input.materialType))) {
        const key = ['brief', 'script'].includes(input.materialType) ? input.materialType : materialKind(input.materialName, input.materialText)
        saveStudioStep(data, data.projects.at(-1), { key, text: input.materialText, link: input.materialText ? '' : project.link }, checkedLink)
      }
    }
  } else if (action === 'stage.save') {
    const existing = data.stages.find(record => record.id === id)
    if (id && !existing) fail('阶段已找不到', 404)
    const projectId = existing?.projectId || input.projectId
    const project = data.projects.find(record => record.id === projectId)
    if (!project) fail('请先选择一个项目')
    const kind = existing?.kind === release ? release : string(input.kind, 45)
    const { kindLocked, statusLocked } = stageReviewLocks(existing)
    if (kindLocked && kind !== existing.kind) fail('已有审片视频或保留审核结果的节点不能更换类型')
    const name = string(input.name || kind)
    if (!kind || !name || !stageStates.includes(input.status)) fail('请填写阶段名称和状态')
    const dates = dateFields(input)
    if (kind === release && data.stages.some(stage => stage.projectId === projectId && stage.kind === release && stage.id !== id)) fail('此项目已有发布节点')
    if (kind === release) {
      const end = dates.end || dates.start
      const endPeriod = dates.end ? dates.endPeriod : dates.startPeriod
      if (project.start && end && halfNumber(project.start,project.startPeriod || 'am') > halfNumber(end,endPeriod)) fail('发布时间应在项目开始时间之后')
      if (input.checkScheduleImpact && !input.confirmScheduleImpact) {
        const impact = analyzeScheduleImpact(data, project.id, end || '', endPeriod)
        if (impact.requiresConfirm) {
          throw Object.assign(new Error('修改发布节点日期会影响现有阶段或产生负责人时间冲突，请核对后再确认保存'), {
            status: 409,
            code: 'SCHEDULE_IMPACT_CONFIRM_REQUIRED',
            scheduleImpact: impact,
          })
        }
      }
      project.end = end || ''
      project.endPeriod = endPeriod
      dates.start = ''
      dates.end = ''
    }
    const managed = project.workflow?.steps?.[linkedStepKey(kind)]
    const statusManaged = (managed && !['topic','publish'].includes(linkedStepKey(kind))) || statusLocked
    const stage = {
      projectId, kind, name, ...dates, status: statusManaged && existing ? existing.status : input.status,
      ownerId: ownerId(data, input.ownerId),
      ...(input.reviewerId !== undefined ? { reviewerId: ownerId(data, input.reviewerId) } : {}),
      link: checkedLink(input.link), reviewUrl: checkedLink(input.reviewUrl),
    }
    if (managed) managed.ownerId = stage.ownerId
    if (existing) Object.assign(existing, stage)
    else data.stages.push({ id: randomUUID(), ...stage })
  } else fail('找不到该操作', 404)
  data.revision++
  return data
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(value))
}

export async function api(request, response) {
  try {
    const url = new URL(request.url,'http://localhost')
    if (request.method === 'GET' && url.pathname === '/api/app-release') {
      return json(response, 200, {
        version: process.env.WORKBENCH_APP_VERSION?.trim() || '0.3.0',
        downloadUrl: process.env.WORKBENCH_APP_DOWNLOAD_URL?.trim() || '',
        notes: process.env.WORKBENCH_APP_NOTES?.trim() || '优化审片、选题与封面生成体验',
      })
    }
    if (url.pathname !== '/api/workbench') return json(response, 404, { error: '找不到该地址' })
    const query = url.searchParams
    if (['POST', 'PUT'].includes(request.method) && request.headers.origin && new URL(request.headers.origin).host !== request.headers.host) fail('请求来源无效', 403)
    let actor
    let activityAction = ''
    let activityTarget = ''
    async function success(value, status = 200) {
      await recordActivity(actor, activityAction, activityTarget)
      return json(response, status, value)
    }
    if (request.method === 'GET' || (request.method === 'HEAD' && (query.has('media') || query.has('topicMedia') || query.has('topicThumb') || query.has('coverImage') || query.has('coverFace') || query.has('opsFile') || query.has('skillDownload') || query.has('studioFile')))) {
      if (query.has('account')) {
        const user = await currentAccount(request, false)
        return json(response, 200, query.has('policy') ? { user, policy: getAccountPolicy() } : { user })
      }
      if (query.has('agent_tools')) {
        const scoped = resolveScopedToken(request)
        if (!scoped) await currentAccount(request)
        return json(response, 200, { tools: workbenchToolSpecs })
      }
      if (query.has('weeklyHotConfig')) {
        if (hasAutomationHeader(request)) verifyAutomationKey(request)
        else await currentAccount(request)
        return json(response, 200, { ok: true, config: await readWeeklyHotConfig() })
      }
      actor = await currentAccount(request)
      if (query.has('teamAccess')) return json(response, 200, await listTeamAccess(actor))
      if (query.has('deals')) return json(response, 200, await readDeals())
      if (query.has('agents')) return json(response, 200, await getAgentState(actor))
      if (query.has('activity')) return json(response, 200, await readActivity(query, actor))
      if (query.has('skills')) return json(response, 200, await readSkills())
      if (query.has('skillDownload')) return await sendSkillPackage(response, query.get('skillDownload'), request.method)
      if (query.has('ops')) return json(response, 200, await readTeamOps())
      if (query.has('opsMonitor')) return json(response, 200, await readOpsMonitor())
      if (query.has('opsAlert')) return json(response, 200, await readOpsAlertSummary())
      if (query.has('opsFile')) return await sendOpsFile(response, query.get('opsFile'), request.method)
      if (query.has('topics')) {
        const [topics, weeklyHotConfig] = await Promise.all([readTopics(), readWeeklyHotConfig()])
        return json(response, 200, { ...topics, weeklyHotConfig })
      }
      if (query.has('topicMedia')) {
        const topics = await readTopics()
        const item = topics.items.find(row => row.id === query.get('id') && !row.deletedAt)
        if (!item?.videoUrl) fail('该视频暂未获取到直链，请刷新后重试', 404)
        return await proxyTopicMedia(item.videoUrl, request, response)
      }
      if (query.has('topicThumb')) {
        const thumbId = query.get('id') || ''
        if (await sendCachedTopicThumbById(thumbId, response, request.method)) return
        const topics = await readTopics()
        const item = topics.items.find(row => row.id === thumbId && !row.deletedAt)
        if (!item) fail('找不到这条选题', 404)
        return await sendTopicThumb(item, response)
      }
      if (query.has('coverHistory')) {
        const docKey = query.get('docKey') || normalizeDocKey(query.get('docUrl') || '', query.get('projectId') || '')
        return json(response, 200, { docKey, items: await listCoverHistory(docKey) })
      }
      if (query.has('coverFace')) return await sendCoverFace(response, request.method)
      if (query.has('coverImage')) return await sendCoverImage(response,query.get('coverImage'),request.method)
      if (query.has('analytics')) {
        return json(response,200,await readSnapshot())
      }
      const { data } = await loadData()
      if (query.has('studioFile')) return await downloadStudioFile(response, findStudioProject(data, query.get('projectId')), query.get('studioFile'), request, query.get('preview'))
      if (query.has('studioProgress')) return json(response, 200, await studioProgress(data, findStudioProject(data, query.get('studioProgress'))))
      if (query.has('projectPlans')) return json(response, 200, await readPlans(findStudioProject(data, query.get('projectPlans'))))
      if (query.has('media')) return await sendVideo(data,request,response,query)
      if (query.has('proposals')) return json(response, 200, await listReviewProposals(data, query.get('stage'), query.get('video')))
      if (query.has('comments')) return json(response,200,await readComments(data,query.get('stage'),query.get('video')))
      // 旧版上传的审片没有评论标记。只读回填，不修改历史记录。
      for (const stage of data.stages) {
        for (const video of stage.videos || []) {
          if (video.hasComments === undefined) video.hasComments = (await readComments(data, stage.id, video.id)).items.length > 0
        }
      }
      return json(response, 200, { ...workspaceView(data, actor), currentAccount: actor, opsAlert: await readOpsAlertSummary() })
    }
    if (request.method === 'PUT' && query.has('studioFile')) {
      actor = await currentAccount(request)
      const project = findStudioProject((await loadData()).data, query.get('projectId'))
      activityAction = 'studio.upload'
      activityTarget = project.name
      return await success(await uploadStudioFile(request, project, query, actor), 201)
    }
    if (request.method === 'PUT' && query.has('skillPackage')) {
      actor = await currentAccount(request)
      activityAction = 'skills.package'
      activityTarget = query.get('name') || ''
      return await success(await acceptSkillPackage(request, query.get('name') || ''), 201)
    }
    if (!cloud && request.method === 'PUT' && query.has('upload')) {
      actor = await currentAccount(request)
      activityAction = 'video.upload'
      const { data } = await loadData()
      const stage = data.stages.find(item => item.id === query.get('stage'))
      activityTarget = [data.projects.find(item => item.id === stage?.projectId)?.name, stage?.kind].filter(Boolean).join(' / ')
      const complete = await acceptLocalVideo(data,request,query,actor)
      if (!complete) return json(response, 200, { complete: false })
      return await success({ ok:true }, 201)
    }
    if (request.method !== 'POST') return json(response, 405, { error: '请求方式不支持' })
    if (query.has('cover')) {
      actor = await currentAccount(request)
      if (query.get('cover') !== 'codex') fail('请更新至 Mac 工作台 0.4.7 或以上并刷新，使用本机 Codex 生图', 409)
      const input = await bodyJson(request, 17*1024*1024)
      activityAction = input.ratio === '3:4' ? 'cover.generate' : 'cover.adaptHorizontal'
      return await success(await saveCodexCover(input, actor))
    }
    if (query.has('opsExpense')) {
      actor = await currentAccount(request)
      activityAction = 'ops.expense.add'
      return await success(await addExpense(await bodyJson(request, 15 * 1024 * 1024), actor))
    }
    const body = await bodyJson(request, hasAutomationHeader(request) ? 2 * 1024 * 1024 : 256 * 1024)
    if (cloud && body?.action === 'workspace.initialize') {
      if (!equal(request.headers['x-workbench-import-key'],process.env.WORKBENCH_IMPORT_KEY)) fail('导入凭据无效',401)
      if (!body.data || !Array.isArray(body.data.projects) || !Array.isArray(body.data.stages) || !Array.isArray(body.data.members)) fail('导入数据格式无效')
      if ((await loadData()).exists) fail('工作台已有数据',409)
      await persist({ revision: 0, projects: body.data.projects, stages: body.data.stages, members: body.data.members })
      return json(response, 201, { projects:body.data.projects.length, stages:body.data.stages.length, members:body.data.members.length })
    }
    if (body?.action === 'topics.getWeeklyHotConfig') {
      if (hasAutomationHeader(request)) verifyAutomationKey(request)
      else await currentAccount(request)
      return json(response, 200, { ok: true, config: await readWeeklyHotConfig() })
    }
    if (body?.action === 'ops.workerHeartbeat' || body?.action === 'ops.updateWorkerTask') {
      actor = verifyAutomationKey(request)
      const payload = body.input && typeof body.input === 'object' ? body.input : body
      if (body.action === 'ops.workerHeartbeat') {
        const result = await workerHeartbeat(payload)
        if (result.claimedTask) {
          activityAction = 'ops.workerClaim'
          activityTarget = result.claimedTask.title
          return await success(result)
        }
        return json(response, 200, result)
      }
      const result = await updateWorkerTask(payload)
      if (result.task?.status === 'succeeded' || result.task?.status === 'failed') {
        activityAction = 'ops.workerTaskDone'
        activityTarget = `${result.task.title} (${result.task.status})`
        return await success(result)
      }
      return json(response, 200, result)
    }
    if (body?.action === 'topics.importWeeklyHot' || body?.action === 'ops.reportJobRun') {
      actor = verifyAutomationKey(request)
      const payload = body.input && typeof body.input === 'object' ? body.input : body
      activityAction = body.action
      if (body.action === 'topics.importWeeklyHot') {
        const result = await importWeeklyHot(payload)
        activityTarget = `新增 ${result.added} 条 · 去重 ${result.duplicates} 条`
        return await success(result)
      }
      const result = await reportJobRun(payload)
      activityTarget = `${result.runId} (${result.status})`
      return await success(result)
    }
    if (!body || typeof body.input !== 'object' || !body.input) fail('缺少需保存的数据')
    if (body.action === 'account.register' || body.action === 'account.signIn') {
      actor = await signInAccount(body.input, response, body.action === 'account.register', request)
      const registration = writes.then(async () => {
        const { data, etag } = await loadData(true)
        if (!data.members.some(member => member.id === actor.id)) {
          data.members.push({ id: actor.id, username: actor.username, name: actor.name, accountId: actor.id })
          data.revision++
          await persist(data, etag)
        }
      })
      writes = registration.catch(() => {})
      await registration
      activityAction = body.action
      return await success({ user: actor })
    }
    const requestOrigin = () => process.env.WORKBENCH_ORIGIN?.trim() || `${request.headers['x-forwarded-proto'] || 'http'}://${request.headers.host || '127.0.0.1:4173'}`
    if (body.action === 'orca.readReview' || body.action === 'orca.proposeComment') {
      const tokenEntry = await verifyReviewTaskToken(request)
      actor = tokenEntry.actor
      activityAction = body.action
      const { data } = await loadData()
      const result = body.action === 'orca.readReview'
        ? await readScopedReview({ data, tokenEntry, input: body.input })
        : await proposeScopedComment({ data, tokenEntry, input: body.input, origin: requestOrigin() })
      activityTarget = [result.project?.name || result.proposal?.projectName, result.stage?.kind || result.proposal?.stageKind].filter(Boolean).join(' / ')
      return await success(result)
    }
    const mutateData = async change => {
      const op = writes.then(async () => {
        const { data, etag } = await loadData(true)
        const updated = changeData(data, { ...change, revision: data.revision }, actor)
        await persist(updated, etag)
        return updated
      })
      writes = op.catch(() => {})
      return op
    }
    if (body.action === 'agent.tool') {
      const scoped = resolveScopedToken(request)
      actor = scoped?.actor || await currentAccount(request)
      activityAction = 'agent.tool'
      activityTarget = typeof body.input.name === 'string' ? body.input.name : ''
      return await success(await executeWorkbenchTool(body.input.name, body.input.args || {}, { actor, loadData, mutateData, saveReviewComments }))
    }
    actor = await currentAccount(request)
    activityAction = body.action
    activityTarget = [body.input.name, body.input.projectId, body.input.stageId, body.id, body.input.url, body.input.key].find(value => typeof value === 'string') || ''
    if (body.action === 'agent.save') return await success(await saveAgentConfig(actor, body.input))
    if (body.action === 'agent.delete') return await success(await deleteAgentConfig(actor, body.input.id))
    if (body.action === 'agent.setDefault') return await success(await setDefaultAgent(actor, body.input.id))
    if (body.action === 'agent.clear') return await success(await clearAgentRuns(actor))
    if (body.action === 'agent.test') return await success(await testAgentConnection(actor, body.input.id))
    if (body.action === 'agent.chat') {
      const origin = process.env.WORKBENCH_ORIGIN?.trim() || `${request.headers['x-forwarded-proto'] || 'http'}://${request.headers.host || '127.0.0.1:4173'}`
      return await success(await chatWithAgent({ actor, input: body.input, origin, loadData, mutateData, saveReviewComments }))
    }
    if (body.action === 'agent.recordRun') {
      if (body.input.actorId && body.input.actorId !== actor.id) fail('登录账号已变更', 409)
      return await success(await recordLocalAgentRun(actor, body.input))
    }
    if (body.action === 'account.signOut') {
      await signOutAccount(request, response)
      return await success({ ok: true })
    }
    if (body.action === 'account.createInvite') {
      return await success(await createInviteCode(actor, body.input))
    }
    if (body.action === 'account.setAccess') {
      activityTarget = body.input.email || body.input.accountId || ''
      return await success(await setMemberAccess(actor, body.input))
    }
    if (body.action === 'orca.issueReviewToken') {
      const { data } = await loadData()
      const issued = await issueReviewTaskToken({
        data,
        actor,
        sessionTokenHash: tokenHashFromRequest(request),
        input: body.input,
        origin: requestOrigin(),
      })
      activityTarget = `${issued.bundle.project.name} / ${issued.bundle.stage.kind} / 第${issued.bundle.video.version}版`
      return await success(issued)
    }
    if (body.action === 'orca.decideProposal') {
      const { data } = await loadData()
      const decided = await decideReviewProposal({ data, actor, input: body.input, saveReviewComments })
      const st = data.stages.find(item => item.id === body.input.stageId)
      const proj = data.projects.find(item => item.id === st?.projectId)
      activityTarget = [proj?.name, st?.kind].filter(Boolean).join(' / ')
      return await success(decided)
    }
    if (body.action === 'deals.save') {
      const { data } = await loadData()
      const result = await saveDeal(body.input, actor, data.members)
      activityTarget = result.deal?.client || ''
      return await success(result)
    }
    if (body.action === 'deals.delete') {
      const result = await deleteDeal(body.input, actor)
      return await success(result)
    }
    if (body.action === 'topic.promote') {
      const topic = await findTopicById(body.input.topicId)
      if (!topic) fail('找不到这条选题', 404)
      let created = false
      let targetProject = null
      let updatedTopics = null
      const hasMeetingNote = typeof body.input.meetingNote === 'string'
      const resolvedNote = hasMeetingNote ? string(body.input.meetingNote, 2000) : (topic.meetingNote || '')
      const manualRec = (topic.recommendations || []).find(r => r && r.sourceType !== 'browser-favorite' && r.sourceType !== 'weekly-hot')?.text
        || topic.recommendations?.[0]?.text || ''
      const buildTopicSummary = () => [
        topic.title ? `定题来源：${topic.title}` : '',
        topic.description ? `选题描述：${topic.description}` : '',
        topic.url ? `参考链接：${topic.url.split('?xsec_token=')[0]}` : '',
        topic.angle ? `切入角度：${topic.angle}` : '',
        resolvedNote ? `定题结论：${resolvedNote}` : '',
        manualRec && manualRec !== topic.description ? `推荐理由：${manualRec}` : '',
      ].filter(Boolean).join('\n')

      const promoteOp = writes.then(async () => {
        const { data, etag } = await loadData(true)
        const existingId = string(body.input.existingProjectId, 80)
        const promoteKey = string(body.input.promoteKey, 80)
        const allowMultiple = Boolean(body.input.allowMultiple)
        const duplicateByKey = promoteKey ? data.projects.find(p => p.promoteKey === promoteKey) : null
        const existing = existingId
          ? findStudioProject(data, existingId)
          : duplicateByKey || (!allowMultiple
            ? data.projects.find(p =>
              p.sourceTopicId === topic.id ||
              p.sourceTopicIds?.includes(topic.id) ||
              topic.promotedProjectIds?.includes(p.id) ||
              (topic.promotedProjectId && p.id === topic.promotedProjectId)
            )
            : null)
        if (existing) {
          targetProject = existing
          if (!existing.sourceTopicId) existing.sourceTopicId = topic.id
          existing.sourceTopicIds = [...new Set([...(existing.sourceTopicIds || []), existing.sourceTopicId, topic.id].filter(Boolean))]
          if (body.input.dealId && !existing.dealId) existing.dealId = string(body.input.dealId, 80)
          if (existingId) {
            const summary = buildTopicSummary()
            const prevStep = existing.workflow?.steps?.topic
            const prevText = prevStep?.text?.trim() || ''
            const nextText = !prevText ? summary : (prevText.includes(summary) ? prevText : `${prevText}\n\n---\n${summary}`)
            const nextLinks = [...new Set([...(prevStep?.links || []), prevStep?.link, topic.url].filter(Boolean))]
            saveStudioStep(data, existing, {
              key: 'topic',
              ownerId: existing.ownerId || prevStep?.ownerId || actor.id,
              text: nextText,
              link: prevStep?.link || topic.url || '',
              ...(nextLinks.length ? { links: nextLinks } : {}),
              adopted: true,
              confirm: true,
            }, checkedLink, { topics: [topic] }, actor.name)
            const topicStage = data.stages.find(s => s.projectId === existing.id && s.kind === '选题')
            if (topicStage && topicStage.status === '未开始') topicStage.status = '已完成'
          }
        } else {
          created = true
          const end = validDate(body.input.end)
          const endPeriod = checkedPeriod(body.input.endPeriod, 'pm')
          const start = validDate(body.input.start)
          const startPeriod = checkedPeriod(body.input.startPeriod, 'am')
          if (start && end && halfNumber(start, startPeriod) > halfNumber(end, endPeriod)) fail('结束时间应在开始时间之后')
          const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(body.input.month) ? body.input.month : (end || todayDate()).slice(0, 7)
          const projectCats = Array.isArray(body.input.categories)
            ? [...new Set(body.input.categories.filter(c => categories.includes(c)))]
            : (categories.includes(body.input.category) ? [body.input.category] : [])
          if (body.input.requireCategories && !projectCats.length) fail('请至少选择一个项目类型')
          const finalCats = projectCats.length ? projectCats : [categories[0]]
          const explicitOwners = Array.isArray(body.input.ownerIds) || Object.hasOwn(body.input, 'ownerId')
          const rawOwners = ownerIds(data, body.input)
          const finalOwners = explicitOwners ? rawOwners : (rawOwners.length ? rawOwners : [actor.id])
          const projectName = string(body.input.name) || string(topic.title) || string(topic.description, 60) || string(manualRec, 60) || '新立项视频'
          const projectId = randomUUID()
          const reasonSummary = buildTopicSummary()
          targetProject = {
            id: projectId,
            createdById: actor.id,
            ...(promoteKey ? { promoteKey } : {}),
            name: projectName,
            month,
            category: finalCats[0],
            categories: finalCats,
            status: end ? '已排期' : '未排期',
            ownerId: finalOwners[0] || '',
            ownerIds: finalOwners,
            reviewerId: ownerId(data, body.input.reviewerId),
            sourceTopicId: topic.id,
            sourceTopicIds: [topic.id],
            ...(body.input.dealId ? { dealId: string(body.input.dealId, 80) } : {}),
            start,
            end,
            startPeriod,
            endPeriod,
            platforms: Array.isArray(body.input.platforms) ? [...new Set(body.input.platforms.map(p => string(p, 45)).filter(Boolean))] : [],
            link: checkedLink(body.input.link),
            note: string(body.input.note, 6000),
          }
          data.projects.push(targetProject)
          data.stages.push(...kinds.map(kind => ({
            id: randomUUID(), projectId, kind, name: kind,
            status: kind === '选题' ? '已完成' : '未开始',
            start: '', end: '', ownerId: targetProject.ownerId, reviewerId: targetProject.reviewerId || '', link: '', reviewUrl: '',
          })))
          saveStudioStep(data, targetProject, {
            key: 'topic',
            ownerId: targetProject.ownerId,
            text: reasonSummary,
            link: topic.url || '',
            adopted: true,
            confirm: true,
          }, checkedLink, { topics: [topic] }, actor.name)
        }
        const promoted = await markTopicPromoted(topic.id, targetProject.id, resolvedNote, actor, { hasMeetingNote })
        try {
          data.revision++
          await persist(data, etag)
        } catch (err) {
          await promoted.rollback().catch(() => {})
          throw err
        }
        updatedTopics = { revision: promoted.revision, items: promoted.items, topic: promoted.topic }
        return data
      })
      writes = promoteOp.catch(() => {})
      const updatedData = await promoteOp
      if (body.input.dealId) await linkDealToProject(body.input.dealId, targetProject.id, actor)
      activityTarget = targetProject.name
      return await success({
        created,
        projectId: targetProject.id,
        project: targetProject,
        workspace: workspaceView(updatedData, actor),
        topics: updatedTopics,
      })
    }
    if (body.action === 'deals.promote') {
      const deal = await findDealById(body.input.dealId)
      if (!deal) fail('找不到这条商单', 404)
      let created = false
      let targetProject = null
      const dealPromoteOp = writes.then(async () => {
        const { data, etag } = await loadData(true)
        const existingId = string(body.input.existingProjectId, 80)
        const existing = existingId
          ? findStudioProject(data, existingId)
          : data.projects.find(p => p.dealId === deal.id || (deal.projectId && p.id === deal.projectId))
        if (existing) {
          targetProject = existing
          existing.dealId = deal.id
          if (deal.brief || deal.briefLink) {
            saveStudioStep(data, existing, {
              key: 'brief',
              ownerId: existing.ownerId || deal.ownerId,
              text: [
                `客户：${deal.client}`,
                deal.brief ? `需求与卖点：${deal.brief}` : '',
                deal.proposal ? `提案结论：${deal.proposal}` : '',
                deal.feedback ? `客户反馈：${deal.feedback}` : '',
              ].filter(Boolean).join('\n'),
              link: deal.briefLink || '',
            }, checkedLink, null, actor.name)
          }
        } else {
          created = true
          const end = validDate(body.input.end || deal.deliveryDate)
          const endPeriod = checkedPeriod(body.input.endPeriod || deal.deliveryPeriod, 'pm')
          const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(body.input.month) ? body.input.month : (end || todayDate()).slice(0, 7)
          const projectCats = Array.isArray(body.input.categories)
            ? [...new Set(body.input.categories.filter(c => categories.includes(c)))]
            : (categories.includes(body.input.category) ? [body.input.category] : [])
          const finalCats = projectCats.length ? projectCats : [categories[0]]
          const rawOwners = ownerIds(data, Array.isArray(body.input.ownerIds) ? body.input : { ownerId: body.input.ownerId || deal.ownerId })
          const finalOwners = rawOwners.length ? rawOwners : [actor.id]
          const projectName = string(body.input.name) || deal.title || `${deal.client}商单项目`
          const projectId = randomUUID()
          const sourceTopicId = string(body.input.topicId || deal.topicIds?.[0] || '', 80)
          targetProject = {
            id: projectId,
            createdById: actor.id,
            name: projectName,
            month,
            category: finalCats[0],
            categories: finalCats,
            status: end ? '已排期' : '未排期',
            ownerId: finalOwners[0] || '',
            ownerIds: finalOwners,
            reviewerId: ownerId(data, body.input.reviewerId),
            dealId: deal.id,
            ...(sourceTopicId ? { sourceTopicId } : {}),
            start: '',
            end,
            startPeriod: 'am',
            endPeriod,
            platforms: Array.isArray(body.input.platforms) ? [...new Set(body.input.platforms.map(p => string(p, 45)).filter(Boolean))] : [],
            link: checkedLink(body.input.link || deal.briefLink),
            note: string(body.input.note || `客户：${deal.client}${deal.contact ? ' · 对接人：' + deal.contact : ''}`, 6000),
          }
          data.projects.push(targetProject)
          data.stages.push(...kinds.map(kind => ({
            id: randomUUID(), projectId, kind, name: kind, status: '未开始',
            start: '', end: '', ownerId: targetProject.ownerId, reviewerId: targetProject.reviewerId || '', link: '', reviewUrl: '',
          })))
          saveStudioStep(data, targetProject, {
            key: 'brief',
            ownerId: targetProject.ownerId,
            text: [
              `客户：${deal.client}`,
              deal.brief ? `需求与卖点：${deal.brief}` : '',
              deal.proposal ? `提案结论：${deal.proposal}` : '',
              deal.feedback ? `客户反馈：${deal.feedback}` : '',
            ].filter(Boolean).join('\n'),
            link: deal.briefLink || '',
          }, checkedLink, null, actor.name)
        }
        data.revision++
        await persist(data, etag)
        return data
      })
      writes = dealPromoteOp.catch(() => {})
      const updatedData = await dealPromoteOp
      const updatedDeals = await linkDealToProject(deal.id, targetProject.id, actor)
      if (targetProject.sourceTopicId) {
        await markTopicPromoted(targetProject.sourceTopicId, targetProject.id, deal.proposal || '', actor, { preserveExistingNote: true }).catch(() => {})
      }
      activityTarget = `${deal.client} → ${targetProject.name}`
      return await success({
        created,
        projectId: targetProject.id,
        project: targetProject,
        workspace: workspaceView(updatedData, actor),
        deals: updatedDeals,
      })
    }
    if (body.action === 'activity.visit') {
      activityTarget = visitTarget(body.input.route)
      return await success({ ok: true })
    }
    if (body.action === 'ops.expense.status') return await success(await updateExpenseStatus(body.input, actor))
    if (body.action === 'ops.expense.delete') return await success(await deleteExpense(body.input))
    if (body.action === 'ops.attendance.add') return await success(await addAttendance(body.input, actor))
    if (body.action === 'ops.attendance.status') return await success(await updateAttendanceStatus(body.input, actor))
    if (body.action === 'ops.attendance.delete') return await success(await deleteAttendance(body.input))
    if (body.action === 'ops.acknowledgeErrors') {
      activityTarget = body.input.all ? '全部未处理报错' : (typeof body.input.runId === 'string' ? body.input.runId : '')
      return await success(await acknowledgeOpsErrors(body.input, actor))
    }
    if (body.action === 'ops.enqueueTask') {
      const result = await enqueueWorkerTask(body.input, actor)
      activityTarget = result.task?.title || '抓取队列任务'
      return await success(result)
    }
    if (body.action === 'ops.manageQueue') {
      activityTarget = `${body.input.operation || ''}${body.input.taskId ? ' · ' + body.input.taskId : ''}`
      return await success(await manageWorkerQueue(body.input, actor))
    }
    if (body.action === 'skills.save') {
      activityAction = body.input.id ? 'skills.update' : 'skills.save'
      activityTarget = body.input.name || body.input.githubUrl || body.input.id || ''
      return await success(await saveSkill(body.input, actor))
    }
    if (body.action === 'skills.delete') {
      activityAction = 'skills.delete'
      activityTarget = body.input.name || body.input.id || ''
      return await success(await deleteSkill(body.input))
    }
    if (['topics.add','topics.update'].includes(body.action) && body.input.projectId) {
      findStudioProject((await loadData()).data, body.input.projectId)
    }
    if (body.action === 'topics.importFavorites') {
      const result = await importFavorites(body.input, actor)
      activityTarget = '新增 ' + result.added + ' 条'
      return await success(result)
    }
    if (body.action === 'topics.saveWeeklyHotConfig') {
      const savedConfig = await saveWeeklyHotConfig(body.input, actor)
      activityTarget = `${savedConfig.enabled ? '已开启' : '已暂停'} · ${savedConfig.platforms.length} 个平台 · ${savedConfig.keywords.length} 个关键词`
      return await success({ ok: true, config: savedConfig })
    }
    if (body.action === 'topics.add') {
      const result = await addTopic(body.input, actor)
      const saved = result.items?.find(i => i.id === result.collectedId)
      activityTarget = saved?.title || (saved?.url ? saved.url.split('?')[0] : '')
      return await success(result)
    }
    if (body.action === 'topics.enrich') {
      const result = await enrichTopic(body.input)
      const saved = result.items?.find(i => i.id === body.input.id)
      activityTarget = saved?.title || ''
      return await success(result)
    }
    if (body.action === 'topics.update') {
      const result = await updateTopic(body.input, actor)
      const saved = result.items?.find(i => i.id === body.input.id)
      activityTarget = saved?.title || (saved?.url ? saved.url.split('?')[0] : '')
      return await success(result)
    }
    if (body.action === 'topics.favorite') {
      const result = await toggleTopicFavorite(body.input, actor)
      const saved = result.items?.find(i => i.id === body.input.id)
      activityTarget = saved?.title || ''
      return await success(result)
    }
    if (body.action === 'topics.comment') {
      const result = await addTopicComment(body.input, actor)
      const saved = result.items?.find(i => i.id === body.input.id)
      activityTarget = saved?.title || ''
      return await success(result)
    }
    if (body.action === 'topics.delete') {
      const result = await setTopicDeleted(body.input, actor)
      const saved = result.items?.find(i => i.id === body.input.id)
      activityTarget = saved?.title || ''
      return await success(result)
    }
    if (['studio.search','studio.import','studio.draft','studio.sync'].includes(body.action)) {
      const { data } = await loadData()
      const project = findStudioProject(data, body.input.projectId)
      if (body.action === 'studio.search') return await success(await topicSearch(project, body.input))
      if (!['outline','script'].includes(body.input.key)) fail('请选择大纲或脚本')
      if (body.action === 'studio.import') return await success(await importWriting(project, body.input.key))
      if (body.action === 'studio.sync') {
        if (!isTeamAccount(actor)) fail('仅团队账号可以写入飞书项目文档', 403)
        return await success(await syncWriting(project, body.input))
      }
      const topics = body.input.key === 'outline' ? studioTopics(project, (await readTopics()).items) : []
      return await success(await writePrompt(project, data.stages.filter(s => s.projectId === project.id), body.input, topics))
    }
    if (body.action === 'content.read' || body.action === 'content.assist' || body.action === 'content.package') {
      const { input } = body
      if (body.action === 'content.package') {
        return await success(await generateVideoPackaging({ script: input.script, actorId: actor.id }))
      }
      const data = input.projectId || body.action === 'content.assist' ? (await loadData()).data : null
      const project = data && findStudioProject(data, input.projectId)
      if (body.action === 'content.read') return await success(await readProjectDocument(input.url || project?.link))
      const sources = studioSources(project, input.key, input.text)
      if (input.key === 'retrospective') {
        const metrics = studioMetrics(data, project, await readSnapshot())
        if (metrics.rows.length) sources.unshift({ label: '数据看板 · 关联作品累计表现，缺失数值不可当作零', text: JSON.stringify(metrics) })
      }
      return await success(await assistProjectStep({ key: input.key, projectName: project.name, sources, instruction: input.instruction }))
    }
    if (body.action === 'plan.local' || body.action === 'plan.complete') {
      const project = findStudioProject((await loadData()).data, body.input.projectId)
      const result = body.action === 'plan.local' ? await runPlan(project, body.input, actor.id, true)
        : await finishLocalPlan(project, body.input, actor.id)
      return json(response, 200, result)
    }
    if (body.action === 'cover.finalize') {
      const items = await finalizeCover(body.input)
      return await success({ items })
    }
    if (body.action === 'cover.adaptHorizontal') {
      fail('请更新至 Mac 工作台 0.4.7 或以上并刷新，使用本机 Codex 生图', 409)
    }
    if (body.action === 'video.begin') {
      const result = await beginVideo((await loadData()).data, body.input, actor)
      activityTarget = body.input.name
      return await success(result)
    }
    if (body.action === 'comments.update') {
      activityAction = body.input.operation === 'status' ? (body.input.resolved ? 'comments.resolved' : 'comments.open') : 'comments.' + body.input.operation
      const { data } = await loadData()
      const stage = data.stages.find(item => item.id === body.input.stageId)
      activityTarget = [data.projects.find(item => item.id === stage?.projectId)?.name, stage?.kind].filter(Boolean).join(' / ')
      const comments = await saveReviewComments(body.input, actor)
      return await success(comments)
    }
    let task
    const operation = writes.then(async () => {
      const { data, etag } = await loadData(true)
      const stage = data.stages.find(item => item.id === (body.input.stageId || body.id))
      const project = data.projects.find(item => item.id === (body.input.projectId || stage?.projectId || body.id))
      activityTarget = [project?.name, stage?.kind].filter(Boolean).join(' / ') || activityTarget
      if (['review.submit', 'review.decide', 'review.sync', 'review.withdraw'].includes(body.action)) {
        const { input, action } = body
        input.submitter = actor.name
        const review = updateReview(data, action, input, validDate, new Date(), actor)
        if (review.changed) {
          const video = stage.videos.find(item => item.id === input.videoId)
          if (video.review) {
            video.review.updatedBy = actor
            if (action === 'review.submit') video.review.submittedBy = actor
            if (action === 'review.decide') {
              video.review.decidedBy = actor
              if (input.decision === 'approved') syncVideoCompletion(stage, input.videoId, true)
            }
          }
          data.revision++
          await persist(data, etag)
        }
        return data
      }
      if (body.action === 'video.commit') {
        const change = await commitVideo(data, body.input, actor)
        if (change) {
          const committed = stage.videos.find(item => item.id === body.input.videoId)
          committed.uploadedBy = actor
          data.revision++
          await persist(data,etag)
          if (change.replaced) await removeVideoFiles(stage.id, change.replaced)
          if (!cloud) {
            const targetStageId = stage.id
            const targetVideo = { ...committed }
            void prepareLocalPlayback(targetStageId, targetVideo).then(result => {
              const mark = writes.then(async () => {
                const loaded = await loadData(true)
                const st = loaded.data.stages.find(s => s.id === targetStageId)
                const vid = st?.videos?.find(v => v.id === targetVideo.id)
                if (!vid) return
                vid.playbackState = result.playbackState
                if (result.codec) vid.codec = result.codec
                loaded.data.revision++
                await persist(loaded.data, loaded.etag)
              })
              writes = mark.catch(() => {})
              return mark
            }).catch(() => {})
          }
        }
        return data
      }
      if (body.action === 'video.delete') {
        const removed = await deleteVideo(data, body.input, actor)
        activityTarget = [project?.name, stage?.kind, removed.name].filter(Boolean).join(' / ')
        data.revision++
        await persist(data, etag)
        return data
      }
      const sourceChanged = body.action === 'project.save' &&
        (!project || (project.link || '') !== string(body.input.link, 3000) || (project.note || '') !== string(body.input.note, 6000))
      if (body.action === 'workflow.step' && body.input.files) {
        body.input.files = await checkedFiles(findStudioProject(data, body.id), body.input.key, body.input.files, actor)
      }
      let source
      if (body.action === 'workflow.work') source = await readSnapshot()
      if (body.action === 'workflow.step' && body.input.confirm && ['topic','cover','publish'].includes(body.input.key)) {
        source = await studioProgress(data, findStudioProject(data, body.id))
      }
      const updated = changeData(data, body, actor, source)
      if (body.action === 'project.delete') activityTarget = body.input.name
      if (body.action === 'workflow.sync' || (body.action === 'workflow.step' && !body.input.fromWriting && ['script','brief'].includes(body.input.key))) {
        task = planForChange(findStudioProject(updated, body.id), body.input.key, actor.id, body.action === 'workflow.sync')
      } else if (sourceChanged) {
        const saved = body.id ? findStudioProject(updated, body.id) : updated.projects.at(-1)
        const steps = saved.workflow?.steps
        const key = !body.id && steps?.script ? 'script' : !body.id && steps?.brief ? 'brief' : 'start'
        if (!body.id || (!steps?.script && !steps?.brief)) task = planForChange(saved, key, actor.id)
      }
      await persist(updated,etag)
      return updated
    })
    writes = operation.catch(() => {})
    const updated = await operation
    if (task) {
      if (body.localPlan === true) return await success({ ...workspaceView(updated, actor), localPlan: task })
      void runPlan(findStudioProject(updated, task.projectId), task, actor.id, false)
        .catch(error => console.error('Project plan', error.name, error.status))
    }
    if (['review.submit', 'review.decide', 'review.sync'].includes(body.action)) {
      const delivery = writes.then(() => deliverReviewEvents({ loadData, persist, input: body.input }))
      writes = delivery.catch(() => {})
      let result
      try {
        result = await delivery
      } catch (error) {
        console.error('飞书同步结果待确认', error.status || error.name)
        result = (await loadData()).data
      }
      return await success(workspaceView(result, actor))
    }
    return await success(workspaceView(updated, actor))
  } catch (error) {
    if (!error.status) console.error(error.name, error.message)
    if (response.headersSent) { response.destroy(); return }
    return json(response, error.status || 500, {
      error: error.status ? error.message : '暂时无法保存，请稍后重试',
      ...(error.code && { code: error.code }),
      ...(error.code === 'VIDEO_REPLACEMENT_REQUIRED' && { replaceVideoId: error.replaceVideoId }),
      ...(error.code === 'SCHEDULE_IMPACT_CONFIRM_REQUIRED' && { scheduleImpact: error.scheduleImpact }),
      ...(error.code === 'PROPOSAL_REVISION_CHANGED' && { commentsRevision: error.commentsRevision }),
    })
  }
}

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.dmg': 'application/x-apple-diskimage',
  '.apk': 'application/vnd.android.package-archive',
  '.mobileconfig': 'application/x-apple-aspen-config',
}

export async function runMediaCleanup(now = Date.now()) {
  const reviewOp = writes.then(async () => {
    const { data, etag } = await loadData(true)
    // 归档不改变审片文件已有的清理期限。
    const archivedStages = (data.deletedProjects || []).flatMap(entry => entry.stages)
    const { cleanedCount } = await cleanupExpiredReviewVideos({ stages: [...data.stages, ...archivedStages] }, now)
    if (cleanedCount > 0) {
      data.revision++
      await persist(data, etag)
    }
    return cleanedCount
  })
  writes = reviewOp.catch(() => {})
  const [reviewCleaned, coverRes, topicThumbsCleaned] = await Promise.all([
    reviewOp.catch(() => 0),
    cleanupExpiredCoverHistory(now).catch(() => ({ cleanedCount: 0 })),
    cleanupTopicMedia().catch(() => 0),
  ])
  return { reviewCleaned, coverCleaned: coverRes.cleanedCount || 0, topicThumbsCleaned }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const dist = join(root, 'dist')
  createServer(async (request, response) => {
    if (request.url?.startsWith('/api/')) return api(request, response)
    try {
      const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
      const file = resolve(dist, '.' + (path === '/' ? '/index.html' : path))
      if (!file.startsWith(dist + sep)) fail('找不到该地址', 404)
      let body
      let target = file
      try {
        body = await readFile(file)
      } catch {
        if (!extname(path)) {
          target = join(dist, 'index.html')
          body = await readFile(target)
        } else {
          throw new Error('ENOENT')
        }
      }
      const ext = extname(target)
      const headers = {
        'Content-Type': mime[ext] || 'application/octet-stream',
        'Content-Length': body.length,
        'X-Content-Type-Options': 'nosniff',
      }
      if (ext === '.apk') headers['Content-Disposition'] = 'attachment; filename="vector-forest-workbench.apk"'
      if (ext === '.dmg') headers['Content-Disposition'] = 'attachment; filename="vector-forest-workbench.dmg"'
      response.writeHead(200, headers)
      response.end(request.method === 'HEAD' ? undefined : body)
    } catch {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('页面未找到')
    }
  }).listen(Number(process.env.PORT || 4173), process.env.HOST || '127.0.0.1', () => {
    console.log('项目工作台已启动')
    void runMediaCleanup()
    setInterval(() => void runMediaCleanup(), 30 * 60 * 1000).unref()
  })
}
