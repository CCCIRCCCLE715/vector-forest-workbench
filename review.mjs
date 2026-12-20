import { createReadStream, createWriteStream } from 'node:fs'
import { execFile } from 'node:child_process'
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { createHash, randomUUID } from 'node:crypto'
import { BlobNotFoundError, del, get, head } from '@vercel/blob'
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client'
import { cloud, directory, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { reviewKinds, videoTypes, videoLimit, maxVideosPerStage, videoReplacementPrompt } from './src/model.js'

const runFile = promisify(execFile)
const mediaEnv = () => ({
  ...process.env,
  PATH: [process.env.HOME ? `${process.env.HOME}/.local/bin` : '', '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].filter(Boolean).join(':'),
})

const validId = value => typeof value === 'string' && /^[A-Za-z0-9-]{1,72}$/.test(value)
const typeFromName = name => videoTypes[name.split('.').at(-1)?.toLowerCase()]
const emptyComments = () => ({ revision: 0, items: [] })
const partSize = 8 * 1024 * 1024
const maxPartSize = 32 * 1024 * 1024
const resumeLifetime = 24 * 60 * 60 * 1000
const uploadDirectory = join(directory, 'review-uploads')
const activeParts = new Map()
const partialVideo = (actor, stageId, id, extension, size) =>
  join(uploadDirectory, [actor.id, stageId, id, extension, size, 'part'].join('.'))

async function partialFiles() {
  try {
    return await readdir(uploadDirectory)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function resumeCandidates(actor, stageId, file, checkpoint) {
  const matches = []
  for (const name of await partialFiles()) {
    const id = name.split('.')[2]
    const path = join(uploadDirectory, name)
    if (!validId(id) || path !== partialVideo(actor, stageId, id, file.extension, file.size)) continue
    if (checkpoint && id !== checkpoint.id) continue
    try {
      const { size, mtimeMs } = await stat(path)
      if (!size || size > file.size || Date.now() - mtimeMs > resumeLifetime) continue
      // Only a live File can reuse a confirmed offset. Reselecting always hashes from byte zero.
      const start = checkpoint && Number.isSafeInteger(checkpoint.offset) && checkpoint.offset > 0 &&
        checkpoint.offset <= size ? checkpoint.offset : 0
      const hash = createHash('sha256')
      if (start < size) {
        for await (const chunk of createReadStream(path, { start, end: size - 1 })) hash.update(chunk)
      }
      matches.push({ id, start, offset: size, digest: hash.digest('hex') })
    } catch (error) {
      // 正好已完成提交或到期清理的文件不再是续传候选。
      if (error.code !== 'ENOENT') throw error
    }
  }
  return matches.sort((a, b) => b.offset - a.offset)
}
export { maxVideosPerStage }
export const reviewCleanupMs = () => {
  const raw = Number(process.env.WORKBENCH_REVIEW_CLEANUP_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 3 * 24 * 60 * 60 * 1000
}
let localCommentWrites = Promise.resolve()

function playbackPath(stageId, videoId) {
  if (!validId(stageId) || !validId(videoId)) fail('视频标识无效')
  return storagePrefix + 'review-videos/' + stageId + '/' + videoId + '.play.mp4'
}

export async function removeVideoFiles(stageId, video) {
  const mediaPath = videoPath(stageId, video.id, video.extension)
  const playPath = playbackPath(stageId, video.id)
  const notesPath = commentPath(video.id)
  if (cloud) {
    await del([mediaPath, playPath, notesPath]).catch(() => {})
    return
  }
  await Promise.all([
    unlink(join(directory, mediaPath)).catch(() => {}),
    unlink(join(directory, playPath)).catch(() => {}),
    unlink(join(directory, notesPath)).catch(() => {}),
  ])
}

export async function prepareLocalPlayback(stageId, video) {
  if (cloud) return { playbackState: 'original' }
  const src = join(directory, videoPath(stageId, video.id, video.extension))
  const out = join(directory, playbackPath(stageId, video.id))
  const tmp = out + '.' + randomUUID() + '.tmp.mp4'
  const env = mediaEnv()
  let probe
  try {
    const { stdout } = await runFile('ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height,bit_rate,time_base:format=bit_rate', '-of', 'json', src,
    ], { encoding: 'utf8', timeout: 10000, env })
    probe = JSON.parse(stdout)
  } catch {
    return { playbackState: 'original' }
  }
  const streams = Array.isArray(probe?.streams) ? probe.streams : []
  const vStream = streams.find(s => s.codec_type === 'video')
  const aStream = streams.find(s => s.codec_type === 'audio')
  if (!vStream) return { playbackState: 'original' }

  const isWebSafeVideo = vStream.codec_name === 'h264' && (vStream.pix_fmt === 'yuv420p' || vStream.pix_fmt === 'yuvj420p')
  const keepAudio = aStream?.codec_name === 'aac' && Number(aStream.bit_rate) <= 192000
  const keepVideo = isWebSafeVideo && Number(probe.format?.bit_rate) <= 1800000 &&
    Math.max(vStream.width, vStream.height) <= 1080
  const codec = [vStream.codec_name, aStream?.codec_name].filter(Boolean).join('/')

  try {
    // Bound peaks on the shared connection and keep original frame timestamps for notes.
    const args = [
      '-nostdin', '-v', 'error', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a:0?',
      ...(keepVideo ? ['-c:v','copy'] : [
        '-vf', "scale='min(1080,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
        '-maxrate', '1550k', '-bufsize', '1550k', '-force_key_frames', 'expr:gte(t,n_forced*1)',
        '-fps_mode', 'passthrough', '-enc_time_base:v', vStream.time_base, '-threads', '2',
      ]),
      ...(keepAudio ? ['-c:a','copy'] : ['-c:a','aac','-b:a','128k','-ac','2']),
      '-movflags', '+faststart', tmp,
    ]
    await runFile('ffmpeg', args, { timeout: 1800000, env })
    const info = await stat(tmp)
    if (info.size > 0) {
      await rename(tmp, out)
      return { playbackState: 'ready', codec, transcoded: !keepVideo || Boolean(aStream && !keepAudio) }
    }
  } catch (error) {
    console.error('Review playback preparation failed', video.id, error.code || error.signal)
    await unlink(tmp).catch(() => {})
  }
  return { playbackState: 'original', codec }
}

function archiveVideoRecord(stage, video, reason, actor) {
  const archived = Array.isArray(stage.archivedVideos) ? stage.archivedVideos : []
  archived.push({
    id: video.id,
    name: video.name,
    size: video.size,
    createdAt: video.createdAt,
    archivedAt: new Date().toISOString(),
    reason,
    // Keep approval evidence for the publish step after timed media removal.
    ...(reason === 'auto_cleanup_3d' && video.review?.status === 'approved'
      ? { review: { status: 'approved', decidedAt: video.review.decidedAt } } : {}),
    ...(actor ? { archivedBy: { id: actor.id, name: actor.name } } : {}),
  })
  stage.archivedVideos = archived.slice(-20)
}

export function reopenLinkedRework(data, stage, video) {
  if (video.review?.status !== 'submitted') return
  for (const candidate of data.stages) {
    if (candidate.projectId !== stage.projectId) continue
    for (const previous of candidate.videos || []) {
      const rework = previous.review?.rework
      if (rework?.state !== 'resubmitted' || rework.resubmittedVideoId !== video.id) continue
      rework.state = 'open'
      delete rework.resubmittedVideoId
    }
  }
}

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
  if (!name || !type) fail('请选择 MP4、MOV、M4V、WebM、MKV 或 AVI 视频')
  const extension = name.split('.').at(-1).toLowerCase()
  const size = Number(input.size)
  if (!Number.isSafeInteger(size) || size <= 0 || size > videoLimit) fail('视频不能超过 1 GB')
  return { name, type, extension, size }
}

export async function beginVideo(data, input, actor) {
  const stage = getReviewStage(data,input.stageId)
  const video = descriptor(input)
  const id = randomUUID()
  const pathname = videoPath(stage.id,id,video.extension)
  if (!cloud) {
    const target = { id, pathname, type: video.type, local: true, partSize }
    if (input.resumable) {
      if (input.accountId && input.accountId !== actor.id) fail('账号已切换，请用原上传账号继续', 403)
      target.initialPartSize = 2 * 1024 * 1024
      target.minPartSize = 512 * 1024
      target.maxPartSize = maxPartSize
      target.resumes = await resumeCandidates(actor, stage.id, video, input.checkpoint)
    }
    return target
  }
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

export async function commitVideo(data, input, actor) {
  const stage = getReviewStage(data,input.stageId)
  if (stage.videos?.some(video => video.id === input.videoId)) return false
  const file = descriptor(input)
  const pathname = videoPath(stage.id,input.videoId,file.extension)
  const partial = !cloud && input.resumable && partialVideo(actor, stage.id, input.videoId, file.extension, file.size)
  let uploaded
  try {
    uploaded = cloud ? await head(pathname) : await stat(partial || join(directory,pathname))
  } catch (error) {
    if (error instanceof BlobNotFoundError || error.code === 'ENOENT') fail('视频还未上传完成，请重试')
    throw error
  }
  if (uploaded.size !== file.size || (cloud && uploaded.contentType !== file.type)) fail('视频信息不匹配，请重新上传')
  // A parallel upload may have filled the final slot or changed which version is oldest.
  if (stage.videos?.length > maxVideosPerStage) fail('历史版本数量超出限制，请先手动整理版本', 422)
  const replaced = stage.videos?.length === maxVideosPerStage ? stage.videos[0] : null
  if (replaced && replaced.id !== input.replaceVideoId) {
    throw Object.assign(new Error('版本列表已更新。' + videoReplacementPrompt(replaced)), {
      status: 409, code: 'VIDEO_REPLACEMENT_REQUIRED', replaceVideoId: replaced.id,
    })
  }
  if (partial) await rename(partial, join(directory, pathname))
  stage.videos = [...(stage.videos || []), {
    id: input.videoId, name: file.name, extension: file.extension, size: file.size, createdAt: new Date().toISOString(),
    sopVersion: 'team-sop-v1', hasComments: false,
    ...(!cloud ? { playbackState: 'processing' } : {}),
  }]
  if (replaced) {
    stage.videos.shift()
    reopenLinkedRework(data, stage, replaced)
    archiveVideoRecord(stage, replaced, 'exceeded_limit')
  }
  // The caller removes the files only after the new workbench revision is durable.
  return { replaced }
}

export async function deleteVideo(data, input, actor) {
  const stage = getReviewStage(data, input.stageId)
  const index = (stage.videos || []).findIndex(entry => entry.id === input.videoId)
  if (index < 0) fail('找不到这版视频', 404)
  const [removed] = stage.videos.splice(index, 1)
  reopenLinkedRework(data, stage, removed)
  archiveVideoRecord(stage, removed, 'deleted', actor)
  await removeVideoFiles(stage.id, removed)
  return removed
}

export async function acceptLocalVideo(data, request, query, actor) {
  const stage = getReviewStage(data,query.get('stage'))
  const extension = query.get('ext')
  const videoId = query.get('video')
  const pathname = videoPath(stage.id, videoId, extension)
  if (stage.videos?.some(video => video.id === videoId)) fail('该版本已上传，请刷新查看', 409)
  const size = Number(request.headers['content-length'])
  if (request.headers['content-type'] !== videoTypes[extension] || !Number.isSafeInteger(size) || size < 1 || size > videoLimit) fail('视频格式或大小无效')
  const target = join(directory,pathname)
  await mkdir(dirname(target),{recursive:true,mode:0o700})
  const range = request.headers['content-range']
  if (range !== undefined) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range)
    if (!match) fail('视频分段范围无效')
    const [, start, end, total] = match.map(Number)
    const resumable = query.get('resume') === '1'
    if (total > videoLimit || end >= total || end - start + 1 !== size || size > (resumable ? maxPartSize : partSize)) fail('视频分段大小无效')
    const partial = partialVideo(actor, stage.id, videoId, extension, total)
    if (start === 0) await mkdir(uploadDirectory, { recursive: true, mode: 0o700 })
    else {
      const saved = await stat(partial).catch(error => {
        if (error.code === 'ENOENT') fail('上传进度已失效，请重新选择视频', 409)
        throw error
      })
      if (resumable ? saved.size !== start : saved.size < start || saved.size > end + 1) fail('视频分段顺序不正确', 409)
    }
    // After a Wi-Fi switch the old socket may still be open. Never allow two streams
    // to write to this file. Recheck the final offset once the old stream closes.
    const previous = activeParts.get(partial)
    if (previous) {
      previous.destroy()
      fail('正在切换上传连接，请重新核对断点', 409)
    }
    activeParts.set(partial, request)
    try {
      await pipeline(request, createWriteStream(partial, { flags: start ? 'r+' : 'w', start, mode: 0o600 }))
    } finally {
      activeParts.delete(partial)
    }
    if ((await stat(partial)).size !== end + 1) fail('该段未上传完整')
    if (end + 1 !== total) return false
    // 保留已传完但尚未确认版本的文件，重开页面时可直接继续提交。
    if (!resumable) await rename(partial, target)
    return true
  }
  const temporary = target+'.'+randomUUID()+'.tmp'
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
    return true
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export function syncVideoCompletion(stage, videoId, completed, now = Date.now()) {
  const video = stage?.videos?.find(entry => entry.id === videoId)
  if (!video) return false
  if (completed) {
    const approval = video.review?.status === 'approved' ? video.review.decidedAt || '' : ''
    if (video.completedAt && video.cleanupAt && approval <= video.completedAt) return false
    const completedAt = new Date(now).toISOString()
    video.completedAt = completedAt
    video.cleanupAt = new Date(now + reviewCleanupMs()).toISOString()
    return true
  }
  if (!video.completedAt && !video.cleanupAt) return false
  delete video.completedAt
  delete video.cleanupAt
  return true
}

export async function cleanupExpiredReviewVideos(data, now = Date.now()) {
  if (!cloud) {
    for (const name of await partialFiles()) {
      if (!name.endsWith('.part')) continue
      const path = join(uploadDirectory, name)
      if (now - (await stat(path)).mtimeMs > resumeLifetime) await unlink(path)
    }
  }
  let cleanedCount = 0
  const removals = []
  const pending = new Set((data.stages || []).flatMap(stage => Array.isArray(stage.videos)
    ? stage.videos.filter(video => video.review?.status === 'submitted').map(video => video.id) : []))
  for (const stage of data.stages || []) {
    if (!Array.isArray(stage.videos) || !stage.videos.length) continue
    const kept = []
    for (const video of stage.videos) {
      const dueAt = video.cleanupAt ? Date.parse(video.cleanupAt) : NaN
      const rework = video.review?.rework
      if (!Number.isFinite(dueAt) || dueAt > now || pending.has(video.id) ||
          rework?.state === 'open' || pending.has(rework?.resubmittedVideoId)) {
        kept.push(video)
        continue
      }
      // Comments and the cleanup timer are stored separately. A later note may
      // have been saved even if the corresponding timer reset never committed.
      const { data: comments } = await readJson(commentPath(video.id), emptyComments)
      if (comments.items.some(item => !item.resolved && (item.updatedAt || item.createdAt || '') >= (video.completedAt || ''))) {
        kept.push(video)
        continue
      }
      archiveVideoRecord(stage, video, 'auto_cleanup_3d')
      removals.push([stage.id, video])
      cleanedCount++
    }
    stage.videos = kept
  }
  if (removals.length) await Promise.all(removals.map(([stageId, video]) => removeVideoFiles(stageId, video)))
  return { cleanedCount }
}

export function lookupVideo(data, stageId, videoId) {
  const stage = getReviewStage(data,stageId)
  const video = stage.videos?.find(entry => entry.id === videoId)
  if (!video) fail('找不到这版视频',404)
  return { stage, video }
}

export async function sendVideo(data, request, response, query) {
  const { stage, video } = lookupVideo(data,query.get('stage'),query.get('video'))
  const rawPathname = videoPath(stage.id,video.id,video.extension)
  let path = join(directory,rawPathname)
  let contentType = videoTypes[video.extension] || 'video/mp4'
  let file
  if (!cloud && query.get('quality') !== 'original') {
    const preview = join(directory,playbackPath(stage.id,video.id))
    try {
      file = await stat(preview)
      path = preview
      contentType = 'video/mp4'
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  if (!cloud && !file) file = await stat(path)
  const size = cloud ? video.size : file.size
  const etag = !cloud && '"' + video.id + '-' + size + '-' + file.mtimeMs + '"'
  const cache = cloud ? { 'Cache-Control':'private, no-store' } :
    { 'Cache-Control':'private, no-cache', ETag:etag, Vary:'Cookie' }
  if (etag && request.headers['if-none-match'] === etag) {
    response.writeHead(304,cache)
    return response.end()
  }
  const range = etag && request.headers['if-range'] && request.headers['if-range'] !== etag ? null : request.headers.range
  const bytes = /^bytes=(\d*)-(\d*)$/.exec(range || '')
  const start = bytes ? (bytes[1] ? Number(bytes[1]) : Math.max(0,size-Number(bytes[2]))) : 0
  const requestedEnd = bytes?.[1] && bytes[2] ? Math.min(size-1,Number(bytes[2])) : size-1
  const end = cloud && bytes ? Math.min(requestedEnd,start + 4*1024*1024-1) : requestedEnd
  if (range && (!bytes || (!bytes[1] && !bytes[2]) || start > end || start >= size)) {
    response.writeHead(416,{ 'Content-Range':'bytes */'+size })
    return response.end()
  }
  const headers = {
    'Content-Type': contentType, 'Accept-Ranges':'bytes', 'Content-Length':end-start+1,
    ...cache, 'X-Content-Type-Options':'nosniff',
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
      const result = await get(rawPathname,{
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

export function updateComments(data, input, actor) {
  lookupVideo(data,input.stageId,input.videoId)
  const path = commentPath(input.videoId)
  const update = async () => {
    const { data:comments, etag } = await readJson(path,emptyComments,true)
    const existing = comments.items.find(item => item.id === input.id)
    if (input.operation === 'add' && existing) return comments
    if (input.revision !== comments.revision) fail('批注已更新，请再提交一次',409)
    const at = new Date().toISOString()
    const change = { at, by: actor.name, accountId: actor.id }
    if (input.operation === 'add' || input.operation === 'edit') {
      const text = typeof input.text === 'string' ? input.text.trim() : ''
      if (!text || text.length > 4000) fail('请填写 4000 字以内的修改意见')
      if (input.operation === 'edit') {
        if (!existing) fail('批注已找不到',404)
        if (existing.text === text) return comments
        existing.history ??= []
        existing.history.push({ ...change, previousText: existing.text })
        existing.text = text
      } else {
        if (comments.items.length >= 2000) fail('这版视频的批注数量已达上限')
        if (!validId(input.id) || !Number.isFinite(input.time) || input.time < 0 || input.time > 86400) fail('批注时间无效')
        comments.items.push({ id:input.id, text, author:actor.name, accountId:actor.id, username:actor.username, time:Math.round(input.time*100)/100, resolved:false, createdAt:at })
      }
    } else if (input.operation === 'status' && existing && typeof input.resolved === 'boolean') {
      if (existing.resolved === input.resolved) return comments
      existing.history ??= []
      existing.history.push({ ...change, resolved: input.resolved })
      existing.resolved = input.resolved
    } else if (input.operation === 'delete' && existing) {
      comments.items = comments.items.filter(item => item.id !== existing.id)
    } else fail('找不到该批注操作',404)
    const changed = comments.items.find(item => item.id === input.id)
    if (changed) { changed.updatedBy = actor; changed.updatedAt = at }
    comments.revision++
    await writeJson(path,comments,etag)
    return comments
  }
  if (cloud) return update()
  const operation = localCommentWrites.then(update)
  localCommentWrites = operation.catch(() => {})
  return operation
}
