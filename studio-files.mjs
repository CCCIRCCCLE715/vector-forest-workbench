import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { cloud, directory, fail, readJson, writeJson } from './storage.mjs'

const runFile = promisify(execFile)
const folder = join(directory, 'studio-files')
const video = /\.(mp4|mov|m4v|webm|avi|mkv|mpg|mpeg|wmv|flv|3gp|ts)$/i

export async function uploadStudioFile(request, project, query, actor) {
  if (cloud) fail('请在团队服务器上传附件', 501)
  const key = query.get('key')
  const name = (query.get('name') || '').replace(/[\x00-\x1f/\\]/g, '').trim()
  const size = Number(request.headers['content-length'])
  if (!['topic','demo'].includes(key) || !name || name.length > 240) fail('请选择有效的项目文件')
  if (key === 'topic' && !video.test(name)) fail('选题请上传视频文件')
  if (!Number.isInteger(size) || size < 1 || size > 500 * 1024 * 1024) fail('文件不能为空，单个文件最大 500 MB', 413)
  const id = randomUUID()
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const path = join(folder, id)
  const file = { id, name, size }
  try {
    await pipeline(request, createWriteStream(path, { flags: 'wx', mode: 0o600 }))
    await writeJson('studio-files/' + id + '.json', { projectId: project.id, key, by: actor.id, file })
  } catch (error) {
    if (error.code !== 'EEXIST') await unlink(path).catch(e => { if (e.code !== 'ENOENT') throw e })
    throw error
  }
  return file
}

export async function checkedFiles(project, key, files, actor) {
  if (!['topic','demo'].includes(key) || !Array.isArray(files) || files.length > 30) fail('每个节点最多添加 30 个文件')
  const existing = project.workflow?.steps?.[key]?.files || []
  return Promise.all([...new Set(files.map(item => item?.id))].map(async id => {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) fail('附件编号无效')
    const saved = existing.find(file => file.id === id)
    if (saved) return saved
    const { data } = await readJson('studio-files/' + id + '.json', () => null)
    if (data?.projectId !== project.id || data.key !== key || data.by !== actor.id) fail('附件未上传至这个项目节点', 403)
    return data.file
  }))
}

const previews = join(directory, 'studio-previews')
const preparing = new Map()
const localMedia = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,avi,mpeg,mpegts,flv,asf']

async function preparePreview(file, poster, path) {
  if (await stat(path).catch(error => { if (error.code !== 'ENOENT') throw error })) return path
  const original = join(folder, file.id)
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
  if (!['poster','video'].includes(kind)) fail('未知的预览类型')
  const poster = kind === 'poster'
  const path = join(previews, id + (poster ? '.jpg' : '.mp4'))
  // Browsers may request several ranges of the same clip while it is being prepared.
  if (!preparing.has(path)) preparing.set(path, preparePreview(file, poster, path).finally(() => preparing.delete(path)))
  try {
    return { path: await preparing.get(path), type: poster ? 'image/jpeg' : 'video/mp4' }
  } catch {
    fail('无法预览这段视频，请下载原片查看', 422)
  }
}

async function sendPreview(request, response, project, id, kind) {
  const { path, type } = await topicPreview(project, id, kind)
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
  const file = ['topic','demo'].flatMap(key => project.workflow?.steps?.[key]?.files || []).find(item => item.id === id)
  if (!file) fail('项目中没有这个附件', 404)
  response.writeHead(200, {
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.name),
    'Content-Type': 'application/octet-stream', 'Content-Length': file.size, 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  if (request.method === 'HEAD') return response.end()
  await pipeline(createReadStream(join(folder, file.id)), response)
}

// Sample only the selected, already attached video. No URL input or external playlists.
export async function topicFrames(project, id) {
  const file = project.workflow?.steps?.topic?.files?.find(file => file.id === id)
  if (!file) fail('请先保存选题视频')
  const images = []
  let bytes
  try {
    const { stdout } = await runFile('ffmpeg', [
      '-v', 'error', '-nostdin', '-threads', '2', '-protocol_whitelist', 'file',
      '-format_whitelist', 'mov,matroska,webm,avi,mpeg,mpegts,flv', '-i', join(folder, file.id),
      '-an', '-frames:v', '4', '-vf', "select='isnan(prev_selected_t)+gte(t-prev_selected_t,5)',setpts=N/FRAME_RATE/TB,scale='min(iw,480)':'min(ih,480)':force_original_aspect_ratio=decrease",
      '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
    ], { encoding: 'buffer', timeout: 18000, maxBuffer: 3 * 1024 * 1024 })
    bytes = stdout
  } catch {
    fail('视频抽帧失败，请上传可播放的 MP4，或用工作稿搜索相似选题', 422)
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
