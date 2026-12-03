import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { BlobNotFoundError, get, head } from '@vercel/blob'
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client'
import { cloud, directory, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { reviewKinds, videoTypes, videoLimit } from './src/model.js'

const validId = value => typeof value === 'string' && /^[A-Za-z0-9-]{1,72}$/.test(value)
const typeFromName = name => videoTypes[name.split('.').at(-1)?.toLowerCase()]
const emptyComments = () => ({ revision: 0, items: [] })
let localCommentWrites = Promise.resolve()

export function getReviewStage(data, id) {
  const stage = validId(id) && data.stages.find(row => row.id === id)
  if (!stage || (!reviewKinds.includes(stage.kind) && !stage.videos?.length)) fail('找不到这个视频节点', 404)
  return stage
}

function videoPath(stageId, videoId, extension) {
  if (!validId(stageId) || !validId(videoId) || !Object.hasOwn(videoTypes,extension)) fail('视频标识无效')
  return storagePrefix + 'review-videos/' + stageId + '/' + videoId + '.' + extension
}

function descriptor(input) {
  const name = typeof input.name === 'string' ? input.name.trim().slice(0,180) : ''
  const type = typeFromName(name)
  if (!name || !type) fail('请选择 MP4、MOV 或 WebM 视频')
  const extension = name.split('.').at(-1).toLowerCase()
  const size = Number(input.size)
  if (!Number.isSafeInteger(size) || size <= 0 || size > videoLimit) fail('视频不能超过 1 GB')
  return { name, type, extension, size }
}

export async function beginVideo(data, input) {
  const stage = getReviewStage(data,input.stageId)
  const video = descriptor(input)
  const id = randomUUID()
  const pathname = videoPath(stage.id,id,video.extension)
  if (!cloud) return { id, pathname, type: video.type, local: true }
  const token = await generateClientTokenFromReadWriteToken({
    pathname,
    allowedContentTypes: [video.type],
    maximumSizeInBytes: video.size,
    validUntil: Date.now() + 60*60*1000,
    addRandomSuffix: false,
    allowOverwrite: false,
  })
  return { id, pathname, type: video.type, token }
}

export async function commitVideo(data, input) {
  const stage = getReviewStage(data,input.stageId)
  if (stage.videos?.some(video => video.id === input.videoId)) return false
  const file = descriptor(input)
  const pathname = videoPath(stage.id,input.videoId,file.extension)
  let uploaded
  try {
    uploaded = cloud ? await head(pathname) : await stat(join(directory,pathname))
  } catch (error) {
    if (error instanceof BlobNotFoundError || error.code === 'ENOENT') fail('视频还未上传完成，请重试')
    throw error
  }
  if (uploaded.size !== file.size || (cloud && uploaded.contentType !== file.type)) fail('视频信息不匹配，请重新上传')
  stage.videos = [...(stage.videos || []), {
    id: input.videoId, name: file.name, extension: file.extension, size: file.size, createdAt: new Date().toISOString(),
    sopVersion: 'team-sop-v1',
  }]
  return true
}

export async function acceptLocalVideo(data, request, query) {
  const stage = getReviewStage(data,query.get('stage'))
  const extension = query.get('ext')
  const pathname = videoPath(stage.id,query.get('video'),extension)
  const size = Number(request.headers['content-length'])
  if (request.headers['content-type'] !== videoTypes[extension] || !Number.isSafeInteger(size) || size < 1 || size > videoLimit) fail('视频格式或大小无效')
  const target = join(directory,pathname)
  const temporary = target+'.'+randomUUID()+'.tmp'
  await mkdir(dirname(target),{recursive:true,mode:0o700})
  let received = 0
  const limiter = new Transform({ transform(chunk,encoding,callback) {
    received += chunk.length
    if (received > size) return callback(new Error('视频超过已声明大小'))
    callback(null,chunk)
  } })
  try {
    await pipeline(request,limiter,createWriteStream(temporary,{ flags:'wx',mode:0o600 }))
    if (received !== size) fail('视频上传未完成')
    await rename(temporary,target)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export function lookupVideo(data, stageId, videoId) {
  const stage = getReviewStage(data,stageId)
  const video = stage.videos?.find(entry => entry.id === videoId)
  if (!video) fail('找不到这版视频',404)
  return { stage, video }
}

export async function sendVideo(data, request, response, query) {
  const { stage, video } = lookupVideo(data,query.get('stage'),query.get('video'))
  const pathname = videoPath(stage.id,video.id,video.extension)
  const path = join(directory,pathname)
  const size = cloud ? video.size : (await stat(path)).size
  const bytes = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range || '')
  const start = bytes ? (bytes[1] ? Number(bytes[1]) : Math.max(0,size-Number(bytes[2]))) : 0
  const requestedEnd = bytes?.[1] && bytes[2] ? Math.min(size-1,Number(bytes[2])) : size-1
  const end = cloud && bytes ? Math.min(requestedEnd,start + 4*1024*1024-1) : requestedEnd
  if (request.headers.range && (!bytes || start > end || start >= size)) {
    response.writeHead(416,{ 'Content-Range':'bytes */'+size })
    return response.end()
  }
  const headers = {
    'Content-Type': videoTypes[video.extension], 'Accept-Ranges':'bytes', 'Content-Length':end-start+1,
    'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff',
    ...(bytes ? { 'Content-Range':'bytes '+start+'-'+end+'/'+size } : {}),
  }
  if (request.method === 'HEAD') {
    response.writeHead(bytes ? 206 : 200,headers)
    return response.end()
  }
  if (cloud) {
    const controller = new AbortController()
    response.once('close',()=>controller.abort())
    try {
      const result = await get(pathname,{
        access:'private', abortSignal:controller.signal,
        ...(bytes ? { headers:{ Range:'bytes='+start+'-'+end } } : {}),
      })
      if (!result?.stream) fail('视频文件未找到',404)
      if (bytes && !result.headers.get('content-range')) {
        await result.stream.cancel()
        fail('暂时无法定位视频进度，请重试',502)
      }
      response.writeHead(bytes ? 206 : 200,headers)
      await pipeline(Readable.fromWeb(result.stream),response)
    } catch (error) {
      if (controller.signal.aborted || error.code === 'ERR_STREAM_PREMATURE_CLOSE') return
      throw error
    }
    return
  }
  response.writeHead(bytes ? 206 : 200,headers)
  try { await pipeline(createReadStream(path,{start,end}),response) }
  catch (error) { if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error }

}

const commentPath = id => storagePrefix + 'review-comments/' + id + '.json'

export async function readComments(data, stage, video) {
  lookupVideo(data,stage,video)
  return (await readJson(commentPath(video),emptyComments)).data
}

export function updateComments(data, input) {
  lookupVideo(data,input.stageId,input.videoId)
  const path = commentPath(input.videoId)
  const update = async () => {
    const { data:comments, etag } = await readJson(path,emptyComments,true)
    const existing = comments.items.find(item => item.id === input.id)
    if (input.operation === 'add' && existing) return comments
    if (input.revision !== comments.revision) fail('批注已更新，请再提交一次',409)
    if (input.operation === 'add' || input.operation === 'edit') {
      const text = typeof input.text === 'string' ? input.text.trim() : ''
      const author = typeof input.author === 'string' ? input.author.trim().slice(0,40) : ''
      if (!text || text.length > 4000 || !author) fail('请填写署名和批注')
      if (input.operation === 'edit') {
        if (!existing) fail('批注已找不到',404)
        existing.text = text
        existing.author = author
      } else {
        if (comments.items.length >= 2000) fail('这版视频的批注数量已达上限')
        if (!validId(input.id) || !Number.isFinite(input.time) || input.time < 0 || input.time > 86400) fail('批注时间无效')
        comments.items.push({ id:input.id, text, author, time:Math.round(input.time*100)/100, resolved:false, createdAt:new Date().toISOString() })
      }
    } else if (input.operation === 'status' && existing && typeof input.resolved === 'boolean') {
      existing.resolved = input.resolved
    } else if (input.operation === 'delete' && existing) {
      comments.items = comments.items.filter(item => item.id !== existing.id)
    } else fail('找不到该批注操作',404)
    comments.revision++
    await writeJson(path,comments,etag)
    return comments
  }
  if (cloud) return update()
  const operation = localCommentWrites.then(update)
  localCommentWrites = operation.catch(() => {})
  return operation
}
