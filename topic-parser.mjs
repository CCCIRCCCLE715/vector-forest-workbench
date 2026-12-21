import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { cloud, directory, fail } from './storage.mjs'
import { favoriteKey } from './src/favorite-rules.js'
import { shanghaiDate } from './src/topic-week.js'

const runFile = promisify(execFile)
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

// 拦截本机回环、局域网与云元数据地址，防止通过解析或封面转发探测服务器内网。
export function isSafePublicUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  let url
  try { url = new URL(rawUrl) } catch { return false }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || host === 'metadata.google.internal' || !host.includes('.')) {
    return false
  }
  if (/^(?:::|::1|0:0:0:0:0:0:0:1|fe80:|f[cd][0-9a-f]{2}:)/i.test(host)) return false
  const mappedV4 = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1]
  const ipv4 = mappedV4 || (/^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : '')
  if (ipv4) {
    const parts = ipv4.split('.').map(Number)
    if (parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false
    if (a === 169 && b === 254) return false
    if (a === 192 && b === 168) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 100 && b >= 64 && b <= 127) return false
  }
  return true
}

function platformReferer(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    if (/(?:bilivideo|hdslb|bilibili)\.(?:com|cn)$/.test(host)) return 'https://www.bilibili.com/'
    if (/xhscdn\.com$|xiaohongshu\.com$/.test(host)) return 'https://www.xiaohongshu.com/'
    if (/(?:douyin|douyinvod|douyinpic|douyincdn|byteimg)\.com$/.test(host)) return 'https://www.douyin.com/'
    if (/(?:cdninstagram\.com|fbcdn\.net|instagram\.com)$/.test(host)) return 'https://www.instagram.com/'
    if (/(?:twimg\.com|twitter\.com|x\.com)$/.test(host)) return 'https://x.com/'
    if (/tiktok(?:cdn(?:-us)?)?\.com$/.test(host)) return 'https://www.tiktok.com/'
  } catch {}
  return ''
}

function formatTimestamp(msOrSec) {
  const num = Number(msOrSec)
  if (!Number.isFinite(num) || num <= 0) return ''
  const ms = num > 1e12 ? num : num * 1000
  try { return shanghaiDate(new Date(ms)) } catch { return '' }
}

function formatUploadDate(value) {
  if (typeof value === 'string' && /^\d{8}$/.test(value)) {
    return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
  }
  return ''
}

function parseLikesNumber(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.floor(raw)
  if (typeof raw !== 'string') return null
  const text = raw.trim().toUpperCase().replace(/,/g, '')
  if (!text) return null
  if (text.endsWith('K')) return Math.round(parseFloat(text) * 1000)
  if (text.endsWith('M')) return Math.round(parseFloat(text) * 1000000)
  if (text.endsWith('W') || text.endsWith('万')) return Math.round(parseFloat(text) * 10000)
  const num = Number(text)
  return Number.isFinite(num) ? Math.floor(num) : null
}

async function resolveRedirect(url) {
  if (!isSafePublicUrl(url)) return url
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': MOBILE_UA },
      signal: AbortSignal.timeout(8000),
    })
    res?.body?.cancel?.().catch?.(() => {})
    const resolved = res?.url || url
    return isSafePublicUrl(resolved) ? resolved : url
  } catch {
    return url
  }
}

// 精确读取当前笔记编号对应的数据，避免张冠李戴匹配到推荐流或评论区其他笔记。
function extractXiaohongshuNote(html, url) {
  const id = favoriteKey({ url }).split(':')[1]
  const state = html.match(/window\.__INITIAL_STATE__\s*=\s*({[\s\S]*?})\s*;?\s*<\/script>/)?.[1]
  if (!id || !state) return null
  try {
    const parsed = JSON.parse(state.replace(/:\s*undefined(?=[,}])/g, ':null'))
    return parsed?.note?.noteDetailMap?.[id]?.note || null
  } catch {
    return null
  }
}

async function parseXiaohongshuHtml(url) {
  if (!isSafePublicUrl(url)) return {}
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': MOBILE_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      signal: AbortSignal.timeout(10000),
    })
    const html = await res.text()
    const note = extractXiaohongshuNote(html, url)
    if (note) {
      const author = note.user || {}
      const likesRaw = note.interactInfo?.likedCount != null ? String(note.interactInfo.likedCount) : ''
      const timeRaw = note.time || note.lastUpdateTime
      const desc = typeof note.desc === 'string' ? note.desc.trim() : ''
      const titleRaw = (typeof note.title === 'string' && note.title.trim()) || desc.split('\n')[0]?.trim().slice(0, 120) || ''
      const streams = Object.values(note.video?.media?.stream || {}).flat().filter(Boolean)
      const bestStream = streams.find(s => s.format === 'mp4' && s.masterUrl) || streams.find(s => s.masterUrl)
      const videoKey = note.video?.consumer?.originVideoKey
      const cover = note.imageList?.[0]?.urlDefault || note.imageList?.[0]?.urlPre || ''
      const mediaType = note.type === 'video' ? 'video' : (note.type ? 'image' : undefined)
      return {
        sourceAuthor: author.nickname || author.nickName || '',
        authorId: author.userId || '',
        likes: parseLikesNumber(likesRaw),
        likesLabel: likesRaw,
        publishedAt: formatTimestamp(timeRaw),
        title: titleRaw.slice(0, 200),
        sourceDescription: desc.slice(0, 1000),
        ...(mediaType ? { mediaType } : {}),
        thumbnail: typeof cover === 'string' ? cover.replace(/^http:/i, 'https:') : '',
        videoUrl: bestStream?.masterUrl?.replace(/^http:/i, 'https:') || (videoKey ? `https://sns-video-bd.xhscdn.com/${videoKey}` : ''),
      }
    }
    const ogTitle = html.match(/<meta\s+name="og:title"\s+content="([^"]{1,200})"/i)?.[1]
      || html.match(/<meta\s+property="og:title"\s+content="([^"]{1,200})"/i)?.[1] || ''
    const ogImage = html.match(/<meta\s+(?:name|property)="og:image"\s+content="(https?:[^"]+)"/i)?.[1] || ''
    const ogVideo = html.match(/<meta\s+(?:name|property)="og:video"\s+content="(https?:[^"]+)"/i)?.[1] || ''
    return {
      title: ogTitle.replace(/\s*-\s*小红书$/, '').trim(),
      thumbnail: ogImage.replace(/^http:/i, 'https:'),
      videoUrl: ogVideo.replace(/^http:/i, 'https:'),
    }
  } catch {
    return {}
  }
}

async function parseBilibili(url) {
  const bvid = url.match(/\/video\/(BV[A-Za-z0-9]+)/i)?.[1]
  if (!bvid) return {}
  let page = 1
  try {
    const p = Number(new URL(url).searchParams.get('p'))
    if (Number.isInteger(p) && p > 1) page = p
  } catch {}
  const embedUrl = `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bvid)}${page > 1 ? `&page=${page}` : ''}&autoplay=1&danmaku=0`
  try {
    const res = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      headers: { 'User-Agent': DESKTOP_UA, Referer: 'https://www.bilibili.com/' },
      signal: AbortSignal.timeout(8000),
    })
    const payload = await res.json()
    const info = payload?.data
    if (!info) return { embedUrl }
    const partTitle = page > 1 ? info.pages?.find(entry => entry?.page === page)?.part : ''
    const baseTitle = info.title || ''
    return {
      title: partTitle && baseTitle ? `${baseTitle}（P${page} ${partTitle}）` : baseTitle,
      sourceAuthor: info.owner?.name || '',
      authorId: info.owner?.mid ? String(info.owner.mid) : '',
      sourceDescription: typeof info.desc === 'string' ? info.desc.trim().slice(0, 1000) : '',
      likes: Number.isFinite(info.stat?.like) ? info.stat.like : null,
      publishedAt: formatTimestamp(info.pubdate),
      duration: Number.isFinite(info.duration) ? Math.round(info.duration) : null,
      thumbnail: typeof info.pic === 'string' ? info.pic.replace(/^http:/i, 'https:') : '',
      embedUrl,
    }
  } catch {
    return { embedUrl }
  }
}

function parseYouTubeEmbed(url) {
  try {
    const u = new URL(url)
    const host = u.hostname.replace(/^www\./, '').toLowerCase()
    let id = ''
    if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0]
    else if (u.pathname.startsWith('/shorts/')) id = u.pathname.split('/')[2]
    else if (u.pathname === '/watch') id = u.searchParams.get('v') || ''
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? `https://www.youtube.com/embed/${id}?autoplay=1&rel=0` : ''
  } catch {
    return ''
  }
}

function selectBestMuxedMp4(formats) {
  const muxed = formats.filter(f =>
    f && f.ext === 'mp4' &&
    f.vcodec && f.vcodec !== 'none' &&
    f.acodec && f.acodec !== 'none' &&
    typeof f.url === 'string' && /^https?:\/\//i.test(f.url)
  )
  if (!muxed.length) return ''
  muxed.sort((a, b) => {
    const ah = Number(a.height) || 0
    const bh = Number(b.height) || 0
    // 优先选择 720p ~ 1080p 的音画合一高清流，避免选到 144p 最低清流
    const aPreferred = ah >= 540 && ah <= 1080 ? 1 : 0
    const bPreferred = bh >= 540 && bh <= 1080 ? 1 : 0
    if (aPreferred !== bPreferred) return bPreferred - aPreferred
    if (ah !== bh) return bh - ah
    return (Number(b.tbr) || 0) - (Number(a.tbr) || 0)
  })
  return muxed[0].url
}

async function runYtDlp(url) {
  if (!isSafePublicUrl(url)) return {}
  const env = {
    ...process.env,
    PATH: [process.env.HOME ? `${process.env.HOME}/.local/bin` : '', '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].filter(Boolean).join(':'),
  }
  try {
    const { stdout } = await runFile('yt-dlp', ['--dump-single-json', '--no-download', '--no-warnings', url], {
      encoding: 'utf8',
      timeout: 18000,
      maxBuffer: 8 * 1024 * 1024,
      env,
    })
    const info = JSON.parse(stdout)
    const formats = Array.isArray(info.formats) ? info.formats : []
    const bestMuxedUrl = selectBestMuxedMp4(formats)
    const directHasBoth = typeof info.url === 'string' && info.url.startsWith('http') &&
      info.vcodec !== 'none' && info.acodec !== 'none'
    return {
      title: typeof info.title === 'string' ? info.title.trim() : '',
      sourceAuthor: typeof (info.uploader || info.channel) === 'string' ? (info.uploader || info.channel).trim() : '',
      authorId: info.uploader_id || info.channel_id,
      sourceDescription: typeof info.description === 'string' ? info.description.trim().slice(0, 1000) : '',
      likes: Number.isFinite(info.like_count) ? Math.floor(info.like_count) : null,
      publishedAt: formatUploadDate(info.upload_date) || formatTimestamp(info.timestamp),
      duration: Number.isFinite(info.duration) ? Math.round(info.duration) : null,
      thumbnail: typeof info.thumbnail === 'string' ? info.thumbnail : '',
      videoUrl: bestMuxedUrl || (directHasBoth ? info.url : ''),
    }
  } catch {
    return {}
  }
}

export async function parseTopicMetadata(rawUrl, skipUrl) {
  if (!isSafePublicUrl(rawUrl)) return { resolvedUrl: rawUrl }
  let finalUrl = rawUrl
  if (/xhslink\.com|v\.douyin\.com|b23\.tv|youtu\.be/i.test(rawUrl)) {
    finalUrl = await resolveRedirect(rawUrl)
  }
  if (!isSafePublicUrl(finalUrl)) return { resolvedUrl: rawUrl }
  const host = (() => { try { return new URL(finalUrl).hostname.toLowerCase() } catch { return '' } })()
  const result = { resolvedUrl: finalUrl }
  if (skipUrl?.(finalUrl)) return result

  if (host.includes('xiaohongshu.com')) {
    const [xhs, ytdlp] = await Promise.all([parseXiaohongshuHtml(finalUrl), runYtDlp(finalUrl)])
    Object.assign(result, {
      title: xhs.title || ytdlp.title || '',
      sourceAuthor: xhs.sourceAuthor || ytdlp.sourceAuthor || '',
      authorId: xhs.authorId || ytdlp.authorId,
      sourceDescription: xhs.sourceDescription || ytdlp.sourceDescription || '',
      ...(xhs.mediaType ? { mediaType: xhs.mediaType } : {}),
      likes: xhs.likes ?? ytdlp.likes ?? null,
      likesLabel: xhs.likesLabel || '',
      publishedAt: xhs.publishedAt || ytdlp.publishedAt || '',
      duration: ytdlp.duration ?? null,
      thumbnail: ytdlp.thumbnail || xhs.thumbnail || '',
      videoUrl: xhs.mediaType === 'image' ? '' : (ytdlp.videoUrl || xhs.videoUrl || ''),
    })
  } else if (host.includes('bilibili.com')) {
    const [bili, ytdlp] = await Promise.all([parseBilibili(finalUrl), runYtDlp(finalUrl)])
    Object.assign(result, {
      title: bili.title || ytdlp.title || '',
      sourceAuthor: bili.sourceAuthor || ytdlp.sourceAuthor || '',
      authorId: bili.authorId || ytdlp.authorId,
      sourceDescription: bili.sourceDescription || ytdlp.sourceDescription || '',
      likes: bili.likes ?? ytdlp.likes ?? null,
      publishedAt: bili.publishedAt || ytdlp.publishedAt || '',
      duration: bili.duration ?? ytdlp.duration ?? null,
      thumbnail: bili.thumbnail || ytdlp.thumbnail || '',
      videoUrl: ytdlp.videoUrl || '',
      embedUrl: bili.embedUrl || '',
    })
  } else if (host.includes('youtube.com') || host.includes('youtu.be')) {
    const ytdlp = await runYtDlp(finalUrl)
    Object.assign(result, {
      ...ytdlp,
      embedUrl: parseYouTubeEmbed(finalUrl),
    })
  } else {
    const ytdlp = await runYtDlp(finalUrl)
    Object.assign(result, ytdlp)
  }

  return result
}

const thumbDir = () => join(directory, 'topic-thumbs')
const thumbFile = id => join(thumbDir(), `${id}.jpg`)

// 收藏卡片有时给出 HTTP 地址。只从平台图片域名走 HTTPS，不跟随跳转。
export function favoriteCoverURL(value) {
  if (typeof value !== 'string' || value.length > 2048 ||
      !/^https?:\/\/[a-z\d-]+\.(?:xhscdn\.com|douyinpic\.com|douyincdn\.com)\//i.test(value)) return ''
  return value.replace(/^http:/i, 'https:')
}

export function imageType(bytes) {
  if (!bytes || bytes.length < 12) return undefined
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes[0] === 0x89 && bytes.toString('ascii', 1, 4) === 'PNG') return 'image/png'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (['ftypavif', 'ftypavis'].includes(bytes.toString('ascii', 4, 12))) return 'image/avif'
}

async function readBoundedImageBytes(res, limit = MAX_IMAGE_BYTES, invalidMsg = '无效的封面图片') {
  if (!res.body) fail(invalidMsg)
  const chunks = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.length
    if (size > limit) fail('封面超过 5 MB')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  if (size < 512 || !imageType(bytes)) fail(invalidMsg)
  return bytes
}

export async function fetchFavoriteCover(value) {
  const url = favoriteCoverURL(value)
  if (!url) fail('收藏封面地址无效')
  const headers = {
    'User-Agent': DESKTOP_UA,
    Referer: new URL(url).hostname.endsWith('.xhscdn.com') ? 'https://www.xiaohongshu.com/' : 'https://www.douyin.com/',
  }
  const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) })
  if (!res.ok) fail('封面下载失败', res.status)
  return readBoundedImageBytes(res, MAX_IMAGE_BYTES, '无效的收藏封面')
}

export async function saveFavoriteCover(id, bytes) {
  await mkdir(thumbDir(), { recursive: true, mode: 0o700 })
  await writeFile(thumbFile(id), bytes, { mode: 0o600 })
}

async function tryDownloadThumb(url, target) {
  if (!isSafePublicUrl(url)) return false
  try {
    const referer = platformReferer(url)
    const headers = { 'User-Agent': DESKTOP_UA, ...(referer ? { Referer: referer } : {}) }
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) })
    if (!res.ok) return false
    const buf = await readBoundedImageBytes(res)
    await writeFile(target, buf, { mode: 0o600 })
    return true
  } catch {
    return false
  }
}

export async function captureTopicThumbnail(id, { thumbnail, videoUrl }) {
  if (cloud) return Boolean(thumbnail && isSafePublicUrl(thumbnail))
  if (!id) return false
  const target = thumbFile(id)
  await mkdir(thumbDir(), { recursive: true, mode: 0o700 })
  const isDegradedPreview = typeof thumbnail === 'string' && /!nd_prv_/i.test(thumbnail)
  if (thumbnail && !isDegradedPreview && await tryDownloadThumb(thumbnail, target)) {
    return true
  }
  if (videoUrl && isSafePublicUrl(videoUrl)) {
    const env = {
      ...process.env,
      PATH: [process.env.HOME ? `${process.env.HOME}/.local/bin` : '', '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].filter(Boolean).join(':'),
    }
    const referer = platformReferer(videoUrl)
    const headerArgs = referer ? ['-headers', `Referer: ${referer}\r\nUser-Agent: ${DESKTOP_UA}\r\n`] : []
    for (const seek of ['00:00:00.2', '00:00:01', '00:00:00']) {
      try {
        await runFile('ffmpeg', ['-y', ...headerArgs, '-ss', seek, '-i', videoUrl, '-frames:v', '1', '-update', '1', '-q:v', '2', target], {
          timeout: 15000,
          env,
        })
        const info = await stat(target)
        if (info.size > 512) return true
      } catch {}
    }
  }
  if (thumbnail && isDegradedPreview && await tryDownloadThumb(thumbnail, target)) {
    return true
  }
  // 本地模式下若图片下载与视频抽帧均失败，不再误标为有封面，避免页面出现裂图。
  return false
}

// 本地已缓存的封面直接返回，免去每次请求单张封面都要重读整份 topics.json。
export async function sendCachedTopicThumbById(id, response, method = 'GET') {
  if (cloud || typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) return false
  try {
    const buf = await readFile(thumbFile(id))
    response.writeHead(200, {
      'Content-Type': imageType(buf) || 'image/jpeg',
      'Content-Length': buf.length,
      'Cache-Control': 'private, max-age=86400',
    })
    response.end(method === 'HEAD' ? undefined : buf)
    return true
  } catch {
    return false
  }
}

export async function sendTopicThumb(item, response) {
  if (!cloud && item?.id) {
    try {
      const buf = await readFile(thumbFile(item.id))
      response.writeHead(200, { 'Content-Type': imageType(buf) || 'image/jpeg', 'Cache-Control': 'private, max-age=86400' })
      response.end(buf)
      return
    } catch {}
  }
  if (typeof item?.thumbnail === 'string' && item.thumbnail.startsWith('data:image/')) {
    const match = item.thumbnail.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i)
    if (match) {
      const buf = Buffer.from(match[2], 'base64')
      if (buf.length >= 512 && imageType(buf)) {
        response.writeHead(200, { 'Content-Type': imageType(buf), 'Cache-Control': 'private, max-age=86400' })
        response.end(buf)
        return
      }
    }
  }
  if (item?.thumbnail && isSafePublicUrl(item.thumbnail)) {
    if (item.favoriteTheme && favoriteCoverURL(item.thumbnail)) {
      const bytes = await fetchFavoriteCover(item.thumbnail)
      if (!cloud) await saveFavoriteCover(item.id, bytes)
      response.writeHead(200, { 'Content-Type': imageType(bytes), 'Cache-Control': 'private, max-age=86400' })
      return response.end(bytes)
    }
    try {
      const referer = platformReferer(item.thumbnail)
      const headers = { 'User-Agent': DESKTOP_UA, ...(referer ? { Referer: referer } : {}) }
      const res = await fetch(item.thumbnail, { headers, signal: AbortSignal.timeout(10000) })
      if (res.ok) {
        const buf = await readBoundedImageBytes(res)
        if (!cloud && item.id) await saveFavoriteCover(item.id, buf).catch(() => {})
        response.writeHead(200, { 'Content-Type': imageType(buf) || 'image/jpeg', 'Cache-Control': 'private, max-age=86400' })
        response.end(buf)
        return
      }
    } catch {}
  }
  fail('暂无视频封面', 404)
}

export async function cleanupOrphanTopicThumbs(validIds) {
  if (cloud) return 0
  let files
  try { files = await readdir(thumbDir()) } catch { return 0 }
  const keep = validIds instanceof Set ? validIds : new Set(validIds)
  let removed = 0
  for (const name of files) {
    if (!name.endsWith('.jpg')) continue
    const id = name.slice(0, -4)
    if (keep.has(id)) continue
    try {
      await unlink(join(thumbDir(), name))
      removed++
    } catch {}
  }
  return removed
}

export async function proxyTopicMedia(videoUrl, request, response) {
  if (!videoUrl || !isSafePublicUrl(videoUrl)) fail('该视频暂无可内置播放的直链', 404)
  const referer = platformReferer(videoUrl)
  const headers = {
    'User-Agent': DESKTOP_UA,
    ...(referer ? { Referer: referer } : {}),
    ...(request.headers.range ? { Range: request.headers.range } : {}),
  }
  const controller = new AbortController()
  response.once('close', () => controller.abort())
  let upstream
  try {
    upstream = await fetch(videoUrl, { headers, signal: controller.signal })
  } catch {
    fail('视频流加载失败，请重试或在原平台查看', 502)
  }
  if (!upstream.ok && upstream.status !== 206) {
    fail('视频播放链接已过期，请点击重新读取获取新地址', upstream.status === 403 || upstream.status === 404 ? 410 : 502)
  }
  const outHeaders = {
    'Content-Type': upstream.headers.get('content-type') || 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
  }
  for (const key of ['content-length', 'content-range']) {
    const val = upstream.headers.get(key)
    if (val) outHeaders[key] = val
  }
  response.writeHead(upstream.status, outHeaders)
  if (request.method === 'HEAD' || !upstream.body) {
    response.end()
    return
  }
  try {
    await pipeline(Readable.fromWeb(upstream.body), response)
  } catch (error) {
    if (!controller.signal.aborted && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
  }
}
