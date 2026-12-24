import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { cloud, deleteJson, fail, getDataDirectory, listJsonKeys, readJson, writeJson } from './storage.mjs'
import { removeMediaObjects, upsertMediaObject } from './db.mjs'
import {
  deleteObjects,
  downloadObjectToFile,
  headObject,
  isTosEnabled,
  presignGetUrl,
  uploadFileToObject,
} from './volc-tos.mjs'

const runFile = promisify(execFile)
const localFolder = () => join(getDataDirectory(), 'studio-files')
const localPreviews = () => join(getDataDirectory(), 'studio-previews')
const studioTempKey = id => `studio-temp/${id}`
const studioPreviewKey = (id, poster) => `studio-temp/previews/${id}${poster ? '.jpg' : '.mp4'}`
const video = /\.(mp4|mov|m4v|webm|avi|mkv|mpg|mpeg|wmv|flv|3gp|ts)$/i

export const studioCleanupMs = () => {
  const raw = Number(process.env.WORKBENCH_STUDIO_CLEANUP_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 7 * 24 * 60 * 60 * 1000
}

export const studioOrphanMs = () => {
  const raw = Number(process.env.WORKBENCH_STUDIO_ORPHAN_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 24 * 60 * 60 * 1000
}

export async function uploadStudioFile(request, project, query, actor) {
  if (cloud) fail('请在团队服务器上传附件', 501)
  const key = query.get('key')
  const name = (query.get('name') || '').replace(/[\x00-\x1f/\\]/g, '').trim()
  const size = Number(request.headers['content-length'])
  if (!['topic', 'demo'].includes(key) || !name || name.length > 240) fail('请选择有效的项目文件')
  if (key === 'topic' && !video.test(name)) fail('选题请上传视频文件')
  if (!Number.isInteger(size) || size < 1 || size > 500 * 1024 * 1024) fail('文件不能为空，单个文件最大 500 MB', 413)
  const id = randomUUID()
  const file = { id, name, size }
  const uploadedAt = new Date().toISOString()
  const useTos = isTosEnabled()
  const objectKey = useTos ? studioTempKey(id) : `studio-files/${id}`

  let received = 0
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length
      if (received > size) return cb(Object.assign(new Error('上传文件超出已声明大小'), { status: 413 }))
      cb(null, chunk)
    },
  })

  if (useTos) {
    const tmpPath = join(tmpdir(), `vf-studio-upload-${id}.tmp`)
    try {
      await pipeline(request, limiter, createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 }))
      if (received !== size) fail('文件上传未完成')
      await uploadFileToObject(objectKey, tmpPath)
      await writeJson('studio-files/' + id + '.json', {
        projectId: project.id,
        key,
        by: actor.id,
        file,
        uploadedAt,
        storageDriver: 'volc-tos',
        objectKey,
      })
      upsertMediaObject({
        objectKey,
        category: 'studio-temp',
        ownerId: actor.id,
        sizeBytes: size,
        expireAfterAt: new Date(Date.now() + studioOrphanMs()).toISOString(),
        createdAt: uploadedAt,
      })
    } catch (error) {
      await deleteObjects([objectKey]).catch(() => {})
      throw error
    } finally {
      await unlink(tmpPath).catch(() => {})
    }
    return file
  }

  const folder = localFolder()
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const path = join(folder, id)
  try {
    await pipeline(request, limiter, createWriteStream(path, { flags: 'wx', mode: 0o600 }))
    if (received !== size) fail('文件上传未完成')
    await writeJson('studio-files/' + id + '.json', { projectId: project.id, key, by: actor.id, file, uploadedAt, objectKey })
    upsertMediaObject({
      objectKey,
      category: 'studio-temp',
      ownerId: actor.id,
      sizeBytes: size,
      expireAfterAt: new Date(Date.now() + studioOrphanMs()).toISOString(),
      createdAt: uploadedAt,
    })
  } catch (error) {
    if (error.code !== 'EEXIST') await unlink(path).catch(e => { if (e.code !== 'ENOENT') throw e })
    throw error
  }
  return file
}

export async function checkedFiles(project, key, files, actor) {
  if (!['topic', 'demo'].includes(key) || !Array.isArray(files) || files.length > 30) fail('每个节点最多添加 30 个文件')
  const existing = project.workflow?.steps?.[key]?.files || []
  const nowIso = new Date().toISOString()
  const nextIds = new Set()
  const validated = await Promise.all([...new Set(files.map(item => item?.id))].map(async id => {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) fail('附件编号无效')
    nextIds.add(id)
    const saved = existing.find(file => file.id === id)
    if (saved) return saved
    const { data, etag } = await readJson('studio-files/' + id + '.json', () => null, true)
    if (data?.projectId !== project.id || data.key !== key || data.by !== actor.id) fail('附件未上传至这个项目节点', 403)
    if (!cloud) {
      await writeJson('studio-files/' + id + '.json', { ...data, attachedAt: data.attachedAt || nowIso, detachedAt: '' }, etag).catch(() => {})
      const objKey = data.objectKey || (isTosEnabled() ? studioTempKey(id) : `studio-files/${id}`)
      upsertMediaObject({
        objectKey: objKey,
        category: 'studio-temp',
        ownerId: data.by || actor.id,
        sizeBytes: data.file?.size || 0,
        expireAfterAt: '',
      })
    }
    return data.file
  }))

  // 从项目中移除的附件启动 7 天清理倒计时，仍在用项目的附件永久保留。
  if (!cloud) {
    const expireIso = new Date(Date.now() + studioCleanupMs()).toISOString()
    for (const old of existing) {
      if (!old?.id || nextIds.has(old.id)) continue
      const { data, etag } = await readJson('studio-files/' + old.id + '.json', () => null, true).catch(() => ({ data: null }))
      if (data && !data.detachedAt) {
        await writeJson('studio-files/' + old.id + '.json', { ...data, detachedAt: nowIso }, etag).catch(() => {})
        const objKey = data.objectKey || (data.storageDriver === 'volc-tos' ? studioTempKey(old.id) : `studio-files/${old.id}`)
        upsertMediaObject({
          objectKey: objKey,
          category: 'studio-temp',
          ownerId: data.by || '',
          sizeBytes: data.file?.size || 0,
          expireAfterAt: expireIso,
        })
      }
    }
  }
  return validated
}

export async function markProjectFilesDetached(project, nowIso = new Date().toISOString()) {
  if (cloud || !project?.workflow?.steps) return
  const ids = Object.values(project.workflow.steps).flatMap(step => (step?.files || []).map(f => f?.id)).filter(Boolean)
  const expireIso = new Date(Date.parse(nowIso) + studioCleanupMs()).toISOString()
  for (const id of new Set(ids)) {
    if (!/^[a-f0-9-]{36}$/.test(id)) continue
    const { data, etag } = await readJson('studio-files/' + id + '.json', () => null, true).catch(() => ({ data: null }))
    if (data && !data.detachedAt) {
      await writeJson('studio-files/' + id + '.json', { ...data, detachedAt: nowIso }, etag).catch(() => {})
      const objKey = data.objectKey || (data.storageDriver === 'volc-tos' ? studioTempKey(id) : `studio-files/${id}`)
      upsertMediaObject({
        objectKey: objKey,
        category: 'studio-temp',
        ownerId: data.by || '',
        sizeBytes: data.file?.size || 0,
        expireAfterAt: expireIso,
      })
    }
  }
}

async function removeStudioFileArtifacts(id, meta = null) {
  const folder = localFolder()
  const previews = localPreviews()
  const tosKeys = [
    studioTempKey(id),
    studioPreviewKey(id, true),
    studioPreviewKey(id, false),
  ]
  if (meta?.storageDriver === 'volc-tos' && !isTosEnabled()) {
    throw new Error('云存储未连接，保留附件记录等待重试')
  }
  if (isTosEnabled()) await deleteObjects(tosKeys)
  await Promise.all([
    rm(join(folder, id), { force: true }),
    rm(join(previews, id + '.jpg'), { force: true }),
    rm(join(previews, id + '.mp4'), { force: true }),
  ])
  await rm(join(folder, id + '.json'), { force: true })
  await deleteJson('studio-files/' + id + '.json')
  removeMediaObjects([...tosKeys, `studio-files/${id}`])
}

export async function cleanupExpiredStudioFiles(data, now = Date.now()) {
  if (cloud) return { cleanedCount: 0 }
  const activeIds = new Set()
  for (const project of (data?.projects || [])) {
    for (const step of Object.values(project?.workflow?.steps || {})) {
      for (const file of (step?.files || [])) {
        if (file?.id) activeIds.add(file.id)
      }
    }
  }
  const deletedProjectTimes = new Map()
  for (const entry of (data?.deletedProjects || [])) {
    if (entry?.project?.id && entry.deletedAt) {
      deletedProjectTimes.set(entry.project.id, Date.parse(entry.deletedAt) || now)
    }
  }

  const folder = localFolder()
  const previews = localPreviews()
  let entries = []
  try {
    entries = await readdir(folder)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const dbMetaKeys = await listJsonKeys('studio-files/')
  const metaFileNames = new Set([
    ...entries.filter(n => n.endsWith('.json')),
    ...dbMetaKeys
      .map(k => k.slice('studio-files/'.length))
      .filter(n => n.endsWith('.json') && !n.includes('/')),
  ])
  if (!entries.length && !metaFileNames.size) return { cleanedCount: 0 }

  const retentionMs = studioCleanupMs()
  const orphanMs = studioOrphanMs()
  const rawGraceMs = Math.min(3600 * 1000, orphanMs)
  const jsonIds = new Set()
  let cleanedCount = 0
  let failedCount = 0
  async function cleanOne(id, meta) {
    try {
      await removeStudioFileArtifacts(id, meta)
      cleanedCount++
    } catch (err) {
      failedCount++
      console.error('附件清理失败，下轮重试', id, err.message)
    }
  }

  for (const name of metaFileNames) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -5)
    if (!/^[a-f0-9-]{36}$/.test(id)) continue
    jsonIds.add(id)
    if (activeIds.has(id)) continue

    const loaded = await readJson('studio-files/' + name, () => null, true).catch(() => ({ data: null }))
    const meta = loaded.data
    if (!meta) continue

    const deletedTime = deletedProjectTimes.get(meta.projectId)
    const detachedTime = Date.parse(meta.detachedAt || '') || deletedTime || 0
    if (detachedTime > 0) {
      if (now - detachedTime >= retentionMs) {
        await cleanOne(id, meta)
      }
      continue
    }

    if (meta.attachedAt) {
      await writeJson('studio-files/' + name, { ...meta, detachedAt: new Date(now).toISOString() }, loaded.etag).catch(() => {})
      continue
    }

    let uploadedTime = Date.parse(meta.uploadedAt || '') || 0
    if (!uploadedTime) {
      const st = await stat(join(folder, name)).catch(() => null)
      uploadedTime = st?.mtimeMs || now
    }
    if (now - uploadedTime >= orphanMs) {
      await cleanOne(id, meta)
    }
  }

  for (const name of entries) {
    if (name.endsWith('.json') || name.endsWith('.tmp')) continue
    if (!/^[a-f0-9-]{36}$/.test(name) || activeIds.has(name) || jsonIds.has(name)) continue
    const st = await stat(join(folder, name)).catch(() => null)
    if (st && now - st.mtimeMs >= rawGraceMs) {
      await cleanOne(name)
    }
  }

  const previewEntries = await readdir(previews).catch(() => [])
  for (const pName of previewEntries) {
    const match = /^([a-f0-9-]{36})\.(jpg|mp4)$/.exec(pName)
    if (!match) continue
    const id = match[1]
    if (!activeIds.has(id) && !jsonIds.has(id)) {
      const existsRaw = await stat(join(folder, id)).catch(() => null)
      if (!existsRaw) await rm(join(previews, pName), { force: true })
    }
  }

  return { cleanedCount, failedCount }
}

const preparing = new Map()
const localMedia = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,avi,mpeg,mpegts,flv,asf']

async function hasTosStudioObject(id) {
  if (!isTosEnabled()) return false
  const localExists = await stat(join(localFolder(), id)).then(() => true).catch(() => false)
  if (localExists) return false
  return Boolean(await headObject(studioTempKey(id)).catch(() => null))
}

async function prepareTosPreview(file, poster) {
  const prevKey = studioPreviewKey(file.id, poster)
  const existing = await headObject(prevKey).catch(() => null)
  if (existing) return prevKey

  const workDir = join(tmpdir(), `vf-studio-prev-${file.id}-${randomUUID()}`)
  const srcPath = join(workDir, 'src')
  const outPath = join(workDir, poster ? 'out.jpg' : 'out.mp4')
  try {
    await mkdir(workDir, { recursive: true, mode: 0o700 })
    const pulled = await downloadObjectToFile(studioTempKey(file.id), srcPath)
    if (!pulled) throw new Error('missing-source')
    const input = [...localMedia, '-i', srcPath]
    if (!poster && /\.(mp4|m4v)$/i.test(file.name)) {
      const { stdout } = await runFile('ffprobe', [
        '-v', 'error', ...input,
        '-show_entries', 'stream=codec_name,codec_type,pix_fmt', '-of', 'json',
      ], { timeout: 15000 })
      const { streams } = JSON.parse(stdout)
      const picture = streams.find(stream => stream.codec_type === 'video')
      const sound = streams.find(stream => stream.codec_type === 'audio')
      if (picture?.codec_name === 'h264' && ['yuv420p', 'yuvj420p'].includes(picture.pix_fmt) &&
          (!sound || sound.codec_name === 'aac')) {
        return studioTempKey(file.id)
      }
    }
    const output = poster
      ? ['-an', '-frames:v', '1', '-vf', "scale='min(640,iw)':'min(640,ih)':force_original_aspect_ratio=decrease", '-q:v', '4']
      : ['-map', '0:a:0?', '-vf', "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
         '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
         '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart']
    await runFile('ffmpeg', ['-v', 'error', '-nostdin', '-threads', '2', ...input, '-map', '0:V:0', ...output, outPath], {
      timeout: poster ? 20000 : 600000,
    })
    const outStat = await stat(outPath)
    await uploadFileToObject(prevKey, outPath, poster ? 'image/jpeg' : 'video/mp4')
    upsertMediaObject({
      objectKey: prevKey,
      category: 'studio-temp',
      sizeBytes: outStat.size,
    })
    return prevKey
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function prepareLocalPreview(file, poster, path) {
  if (await stat(path).catch(error => { if (error.code !== 'ENOENT') throw error })) return path
  const original = join(localFolder(), file.id)
  const input = [...localMedia, '-i', original]
  if (!poster && /\.(mp4|m4v)$/i.test(file.name)) {
    const { stdout } = await runFile('ffprobe', ['-v', 'error', ...input,
      '-show_entries', 'stream=codec_name,codec_type,pix_fmt', '-of', 'json'], { timeout: 15000 })
    const { streams } = JSON.parse(stdout)
    const picture = streams.find(stream => stream.codec_type === 'video')
    const sound = streams.find(stream => stream.codec_type === 'audio')
    if (picture?.codec_name === 'h264' && ['yuv420p', 'yuvj420p'].includes(picture.pix_fmt)
      && (!sound || sound.codec_name === 'aac')) return original
  }
  const previews = localPreviews()
  await mkdir(previews, { recursive: true, mode: 0o700 })
  const temp = join(previews, randomUUID() + (poster ? '.jpg' : '.mp4'))
  const output = poster
    ? ['-an', '-frames:v', '1', '-vf', "scale='min(640,iw)':'min(640,ih)':force_original_aspect_ratio=decrease", '-q:v', '4']
    : ['-map', '0:a:0?', '-vf', "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
       '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
       '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart']
  try {
    await runFile('ffmpeg', ['-v', 'error', '-nostdin', '-threads', '2', ...input,
      '-map', '0:V:0', ...output, temp], { timeout: poster ? 20000 : 600000 })
    await rename(temp, path)
    return path
  } finally {
    await rm(temp, { force: true })
  }
}

export async function topicPreview(project, id, kind) {
  const file = project.workflow?.steps?.topic?.files?.find(item => item.id === id)
  if (!file || !/^[a-f0-9-]{36}$/.test(id) || !video.test(file.name)) fail('项目中没有这个参考视频', 404)
  if (!['poster', 'video'].includes(kind)) fail('未知的预览类型')
  const poster = kind === 'poster'
  const type = poster ? 'image/jpeg' : 'video/mp4'
  if (await hasTosStudioObject(id)) {
    const lockKey = `tos:${id}:${kind}`
    if (!preparing.has(lockKey)) {
      preparing.set(lockKey, prepareTosPreview(file, poster).finally(() => preparing.delete(lockKey)))
    }
    try {
      return { tosKey: await preparing.get(lockKey), type }
    } catch {
      fail('无法预览这段视频，请下载原片查看', 422)
    }
  }
  const path = join(localPreviews(), id + (poster ? '.jpg' : '.mp4'))
  if (!preparing.has(path)) preparing.set(path, prepareLocalPreview(file, poster, path).finally(() => preparing.delete(path)))
  try {
    return { path: await preparing.get(path), type }
  } catch {
    fail('无法预览这段视频，请下载原片查看', 422)
  }
}

async function sendPreview(request, response, project, id, kind) {
  const prepared = await topicPreview(project, id, kind)
  if (prepared.tosKey) {
    const signedUrl = presignGetUrl(prepared.tosKey, {
      expiresIn: 3600,
      responseContentType: prepared.type,
      responseContentDisposition: 'inline',
    })
    response.writeHead(302, {
      Location: signedUrl,
      'Cache-Control': 'private, no-store',
    })
    return response.end()
  }
  const { path, type } = prepared
  const { size } = await stat(path)
  const range = request.headers.range
  const bytes = /^bytes=(\d*)-(\d*)$/.exec(range || '')
  const start = bytes ? (bytes[1] ? Number(bytes[1]) : Math.max(0, size - Number(bytes[2]))) : 0
  const end = bytes?.[1] && bytes[2] ? Math.min(size - 1, Number(bytes[2])) : size - 1
  if (range && (!bytes || start > end)) {
    response.writeHead(416, { 'Content-Range': 'bytes */' + size })
    return response.end()
  }
  response.writeHead(bytes ? 206 : 200, {
    'Content-Type': type, 'Content-Disposition': 'inline', 'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    ...(bytes ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size } : {}),
  })
  if (request.method === 'HEAD') return response.end()
  await pipeline(createReadStream(path, { start, end }), response).catch(error => {
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
  })
}

export async function downloadStudioFile(response, project, id, request, preview) {
  if (preview) return sendPreview(request, response, project, id, preview)
  const file = ['topic', 'demo'].flatMap(key => project.workflow?.steps?.[key]?.files || []).find(item => item.id === id)
  if (!file) fail('项目中没有这个附件', 404)
  const disposition = "attachment; filename*=UTF-8''" + encodeURIComponent(file.name)
  if (await hasTosStudioObject(id)) {
    const signedUrl = presignGetUrl(studioTempKey(id), {
      expiresIn: 3600,
      responseContentDisposition: disposition,
    })
    response.writeHead(302, {
      Location: signedUrl,
      'Cache-Control': 'private, no-store',
    })
    return response.end()
  }
  response.writeHead(200, {
    'Content-Disposition': disposition,
    'Content-Type': 'application/octet-stream', 'Content-Length': file.size, 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  if (request.method === 'HEAD') return response.end()
  await pipeline(createReadStream(join(localFolder(), file.id)), response)
}

// Sample only the selected, already attached video. No URL input or external playlists.
export async function topicFrames(project, id) {
  const file = project.workflow?.steps?.topic?.files?.find(file => file.id === id)
  if (!file) fail('请先保存选题视频')
  const useTos = await hasTosStudioObject(id)
  const tempSrc = useTos ? join(tmpdir(), `vf-topic-frames-${id}-${randomUUID()}.tmp`) : ''
  const inputPath = useTos ? tempSrc : join(localFolder(), file.id)
  const images = []
  let bytes
  try {
    if (useTos) {
      const ok = await downloadObjectToFile(studioTempKey(id), tempSrc)
      if (!ok) fail('找不到已上传的选题视频文件', 404)
    }
    const { stdout } = await runFile('ffmpeg', [
      '-v', 'error', '-nostdin', '-threads', '2', '-protocol_whitelist', 'file',
      '-format_whitelist', 'mov,matroska,webm,avi,mpeg,mpegts,flv', '-i', inputPath,
      '-an', '-frames:v', '4', '-vf', "select='isnan(prev_selected_t)+gte(t-prev_selected_t,5)',setpts=N/FRAME_RATE/TB,scale='min(iw,480)':'min(ih,480)':force_original_aspect_ratio=decrease",
      '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
    ], { encoding: 'buffer', timeout: 18000, maxBuffer: 3 * 1024 * 1024 })
    bytes = stdout
  } catch (err) {
    if (err?.status) throw err
    fail('视频抽帧失败，请上传可播放的 MP4，或用工作稿搜索相似选题', 422)
  } finally {
    if (tempSrc) await unlink(tempSrc).catch(() => {})
  }
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(Buffer.from([0xff, 0xd9]), start)
    if (end < 0) break
    images.push(bytes.subarray(start, end + 2).toString('base64'))
    start = end + 2
  }
  if (!images.length) fail('未能从该视频读取画面', 422)
  return images
}
