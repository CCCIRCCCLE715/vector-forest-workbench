import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateCover, sendCoverFace, sendCoverImage } from './cover.mjs'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { acceptLocalVideo, beginVideo, commitVideo, readComments, sendVideo, updateComments } from './review.mjs'
import { updateReview } from './review-workflow.mjs'
import { deliverReviewEvents } from './feishu-review.mjs'
import { assistProjectStep, readProjectDocument } from './content-sources.mjs'
import { findStudioProject, saveStudioCover, saveStudioStep, studioSources } from './studio.mjs'
import { categories, projectStates, stageStates, kinds, release, halfNumber } from './src/model.js'
import { linkedStepKey } from './src/studio-model.js'

const root = fileURLToPath(new URL('.', import.meta.url))
let writes = Promise.resolve()

const blobPath = storagePrefix + 'workbench.json'
const cookieName = 'workbench_session'
const sessionSeconds = 60 * 60 * 24 * 7
const emptyData = () => ({ revision: 0, members: [], projects: [], stages: [] })
const loadData = (forWrite = false) => readJson(blobPath,emptyData,forWrite)
const persist = (data, etag) => writeJson(blobPath,data,etag)

function equal(value, expected) {
  if (typeof value !== 'string' || typeof expected !== 'string' || !expected) return false
  const left = Buffer.from(value)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

function sign(expires) {
  return createHmac('sha256', process.env.WORKBENCH_PASSWORD).update(cookieName + ':' + expires).digest('hex')
}

function authorize(request) {
  if (!cloud) return
  const token = (request.headers.cookie || '').split(';').map(item => item.trim()).find(item => item.startsWith(cookieName + '='))
  const [expires, signature] = (token?.slice(cookieName.length+1) || '').split('.')
  if (!/^\d+$/.test(expires) || Number(expires) <= Date.now()/1000 || !equal(signature,sign(expires))) fail('请输入团队访问口令',401)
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

function normalizeProject(input, data) {
  const name = string(input.name)
  if (!name) fail('请填写项目名称')
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month)) fail('请选择归属月份')
  if (!categories.includes(input.category) || !projectStates.includes(input.status)) fail('请选择类型和排期状态')
  if (!Array.isArray(input.platforms)) fail('请选择分发平台')
  return {
    name, month: input.month, category: input.category, status: input.status,
    ownerId: ownerId(data, input.ownerId), ...dateFields(input),
    platforms: [...new Set(input.platforms.map(platform => string(platform, 45)).filter(Boolean))],
    link: checkedLink(input.link), note: string(input.note, 6000),
  }
}

function changeData(data, { action, id, input, revision }) {
  if (revision !== data.revision) fail('数据已更新，已刷新，请确认后再保存', 409)
  if (action === 'workflow.step') {
    saveStudioStep(data, findStudioProject(data, id), input, checkedLink)
  } else if (action === 'workflow.cover') {
    saveStudioCover(findStudioProject(data, id), input)
  } else if (action === 'project.save') {
    const project = normalizeProject(input, data)
    const existing = data.projects.find(record => record.id === id)
    if (id && !existing) fail('项目已找不到', 404)
    if (existing) Object.assign(existing, project)
    else {
      const projectId = randomUUID()
      data.projects.push({ id: projectId, ...project })
      data.stages.push(...kinds.map(kind => ({
        id: randomUUID(), projectId, kind, name: kind, status: '未开始',
        start: '', end: '', ownerId: '', link: '', reviewUrl: '',
      })))
    }
  } else if (action === 'stage.save') {
    const existing = data.stages.find(record => record.id === id)
    if (id && !existing) fail('阶段已找不到', 404)
    const projectId = existing?.projectId || input.projectId
    const project = data.projects.find(record => record.id === projectId)
    if (!project) fail('请先选择一个项目')
    const kind = existing?.kind === release ? release : string(input.kind, 45)
    if (existing?.videos?.length && kind !== existing.kind) fail('已有审片视频的节点不能更换类型')
    const name = string(input.name || kind)
    if (!kind || !name || !stageStates.includes(input.status)) fail('请填写阶段名称和状态')
    const dates = dateFields(input)
    if (kind === release && data.stages.some(stage => stage.projectId === projectId && stage.kind === release && stage.id !== id)) fail('此项目已有发布节点')
    if (kind === release) {
      const end = dates.end || dates.start
      const endPeriod = dates.end ? dates.endPeriod : dates.startPeriod
      if (project.start && end && halfNumber(project.start,project.startPeriod || 'am') > halfNumber(end,endPeriod)) fail('发布时间应在项目开始时间之后')
      project.end = end || ''
      project.endPeriod = endPeriod
      dates.start = ''
      dates.end = ''
    }
    const managed = project.workflow?.steps?.[linkedStepKey(kind)]
    const statusManaged = managed || existing?.videos?.some(video => video.review)
    const stage = { projectId, kind, name, ...dates, status: statusManaged && existing ? existing.status : input.status,
      ownerId: ownerId(data, input.ownerId), link: checkedLink(input.link), reviewUrl: checkedLink(input.reviewUrl) }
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
    if (url.pathname !== '/api/workbench') return json(response, 404, { error: '找不到该地址' })
    const query = url.searchParams
    if (cloud && !process.env.WORKBENCH_PASSWORD) fail('工作台尚未完成配置', 503)
    if (request.method === 'GET' || (request.method === 'HEAD' && (query.has('media') || query.has('coverImage') || query.has('coverFace')))) {
      authorize(request)
      if (query.has('coverFace')) return await sendCoverFace(response, request.method)
      if (query.has('coverImage')) return await sendCoverImage(response,query.get('coverImage'),request.method)
      if (query.has('analytics')) {
        const { data: snapshot } = await readJson(storagePrefix + 'analytics-snapshot.json', () => null)
        return json(response,200,snapshot)
      }
      const { data } = await loadData()
      if (query.has('media')) return await sendVideo(data,request,response,query)
      if (query.has('comments')) return json(response,200,await readComments(data,query.get('stage'),query.get('video')))
      return json(response, 200, data)
    }
    if (!cloud && request.method === 'PUT' && query.has('upload')) {
      await acceptLocalVideo((await loadData()).data,request,query)
      return json(response,201,{ ok:true })
    }
    if (request.method !== 'POST') return json(response, 405, { error: '请求方式不支持' })
    if (query.has('cover')) {
      authorize(request)
      return json(response,200,await generateCover(await bodyJson(request,3*1024*1024)))
    }
    const body = await bodyJson(request, 256 * 1024)
    if (cloud && body?.action === 'session.signIn') {
      if (!equal(body.password, process.env.WORKBENCH_PASSWORD)) fail('访问口令有误',401)
      const expires = Math.floor(Date.now()/1000) + sessionSeconds
      response.setHeader('Set-Cookie', cookieName+'='+expires+'.'+sign(String(expires))+'; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age='+sessionSeconds)
      return json(response, 200, { ok: true })
    }
    if (cloud && body?.action === 'workspace.initialize') {
      if (!equal(request.headers['x-workbench-import-key'],process.env.WORKBENCH_IMPORT_KEY)) fail('导入凭据无效',401)
      if (!body.data || !Array.isArray(body.data.projects) || !Array.isArray(body.data.stages) || !Array.isArray(body.data.members)) fail('导入数据格式无效')
      if ((await loadData()).exists) fail('工作台已有数据',409)
      await persist({ revision: 0, projects: body.data.projects, stages: body.data.stages, members: body.data.members })
      return json(response, 201, { projects:body.data.projects.length, stages:body.data.stages.length, members:body.data.members.length })
    }
    authorize(request)
    if (!body || typeof body.input !== 'object' || !body.input) fail('缺少需保存的数据')
    if (body.action === 'content.read' || body.action === 'content.assist') {
      const { input } = body
      const project = input.projectId || body.action === 'content.assist' ? findStudioProject((await loadData()).data, input.projectId) : null
      if (body.action === 'content.read') return json(response, 200, await readProjectDocument(input.url || project?.link))
      return json(response, 200, await assistProjectStep({ key: input.key, projectName: project.name,
        sources: studioSources(project, input.key, input.text), instruction: input.instruction }))
    }
    if (body.action === 'video.begin') return json(response,200,await beginVideo((await loadData()).data,body.input))
    if (body.action === 'comments.update') return json(response,200,await updateComments((await loadData()).data,body.input))
    const operation = writes.then(async () => {
      const { data, etag } = await loadData(true)
      if (['review.submit', 'review.decide', 'review.sync'].includes(body.action)) {
        const { input, action } = body
        if (action === 'review.decide') {
          if (!process.env.WORKBENCH_REVIEW_CODE) fail('审核口令尚未配置', 503)
          if (!equal(input.reviewCode, process.env.WORKBENCH_REVIEW_CODE)) fail('审核口令有误', 403)
        }
        const review = updateReview(data, action, input, validDate)
        if (review.changed) {
          data.revision++
          await persist(data, etag)
        }
        return data
      }
      if (body.action === 'video.commit') {
        if (await commitVideo(data,body.input)) {
          data.revision++
          await persist(data,etag)
        }
        return data
      }
      const updated = changeData(data, body)
      await persist(updated,etag)
      return updated
    })
    writes = operation.catch(() => {})
    const updated = await operation
    if (['review.submit', 'review.decide', 'review.sync'].includes(body.action)) {
      const delivery = writes.then(() => deliverReviewEvents({ loadData, persist, input: body.input }))
      writes = delivery.catch(() => {})
      try {
        return json(response, 200, await delivery)
      } catch (error) {
        console.error('飞书同步结果待确认', error.status || error.name)
        return json(response, 200, (await loadData()).data)
      }
    }
    return json(response, 200, updated)
  } catch (error) {
    if (!error.status) console.error(error.name, error.message)
    if (response.headersSent) { response.destroy(); return }
    return json(response, error.status || 500, { error: error.status ? error.message : '暂时无法保存，请稍后重试' })
  }
}

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' }

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const dist = join(root, 'dist')
  createServer(async (request, response) => {
    if (request.url?.startsWith('/api/')) return api(request, response)
    try {
      const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
      const file = resolve(dist, '.' + (path === '/' ? '/index.html' : path))
      if (!file.startsWith(dist + sep)) fail('找不到该地址', 404)
      const body = await readFile(file)
      response.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' })
      response.end(body)
    } catch {
      response.writeHead(404)
      response.end('页面未找到')
    }
  }).listen(Number(process.env.PORT || 4173), '127.0.0.1', () => console.log('项目工作台已启动'))
}
