import { execFile, spawn } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { cloud, fail, getDataDirectory } from './storage.mjs'
import { getIndexedTopicThumbKey, removeMediaObjects, upsertMediaObject } from './db.mjs'
import {
  copyObject,
  deleteObjects,
  getObjectStream,
  headObject,
  isTosEnabled,
  listAllObjects,
  listObjects,
  presignDailyCachedThumbUrl,
  presignGetUrl,
  putObject,
  tosConfig,
  uploadFileToObject,
} from './volc-tos.mjs'
import { favoriteKey, normalizeDouyinModalUrl } from './src/favorite-rules.js'
import { shanghaiDate } from './src/topic-week.js'

const runFile = promisify(execFile)
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_TOPIC_VIDEO_BYTES = 150 * 1024 * 1024

export const topicVideoKey = (id, isProtected = false) =>
  isProtected ? `topic-media/protected/${id}.mp4` : `topic-media/videos/${id}.mp4`
export const topicThumbObjectKey = id => `topic-media/thumbs/${id}.jpg`

const mediaPathEnv = () => ({
  ...process.env,
  PATH: [process.env.HOME ? `${process.env.HOME}/.local/bin` : '', '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].filter(Boolean).join(':'),
})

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

export function platformReferer(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    if (/(?:bilivideo|hdslb|bilibili)\.(?:com|cn)$/.test(host)) return 'https://www.bilibili.com/'
    if (/xhscdn\.com$|xiaohongshu\.com$/.test(host)) return 'https://www.xiaohongshu.com/'
    if (/(?:douyin|douyinvod|douyinpic|douyincdn|byteimg)\.com$/.test(host)) return 'https://www.douyin.com/'
    if (/(?:cdninstagram\.com|fbcdn\.net|instagram\.com)$/.test(host)) return 'https://www.instagram.com/'
    if (/(?:twimg\.com|twitter\.com|x\.com)$/.test(host)) return 'https://x.com/'
    if (/(?:^|\.)tiktok(?:cdn(?:-[a-z0-9]+)?)?\.com$/.test(host)) return 'https://www.tiktok.com/'
    if (/(?:ytimg\.com|youtube\.com|youtu\.be)$/.test(host)) return 'https://www.youtube.com/'
    if (/(?:githubassets\.com|githubusercontent\.com|github\.com)$/.test(host)) return 'https://github.com/'
    if (/(?:hellogithub\.com|cheatsheet\.store)$/.test(host)) return 'https://hellogithub.com/'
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
    const aPreferred = ah >= 540 && ah <= 1080 ? 1 : 0
    const bPreferred = bh >= 540 && bh <= 1080 ? 1 : 0
    if (aPreferred !== bPreferred) return bPreferred - aPreferred
    if (ah !== bh) return bh - ah
    return (Number(b.tbr) || 0) - (Number(a.tbr) || 0)
  })
  return muxed[0].url
}

async function parseGitHubRepo(url) {
  if (!isSafePublicUrl(url)) return {}
  let owner = ''
  let repo = ''
  try {
    const segs = new URL(url).pathname.split('/').filter(Boolean)
    if (segs.length >= 2) {
      owner = segs[0]
      repo = segs[1].replace(/\.git$/i, '')
    }
  } catch {}
  if (!owner || !repo) return {}
  const fullName = `${owner}/${repo}`
  const fallbackCover = `https://opengraph.githubassets.com/1/${fullName}`
  try {
    const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
      headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(8000),
    })
    if (res.ok) {
      const info = await res.json()
      const desc = typeof info.description === 'string' ? info.description.trim() : ''
      const stars = Number.isFinite(info.stargazers_count) ? Math.floor(info.stargazers_count) : null
      return {
        mediaType: 'repo',
        title: desc ? `${fullName}：${desc.slice(0, 120)}` : fullName,
        sourceAuthor: info.owner?.login || owner,
        sourceDescription: desc.slice(0, 1000),
        likes: stars,
        likesLabel: stars !== null ? `${stars >= 1000 ? `${(stars / 1000).toFixed(1).replace(/\.0$/, '')}k` : stars} Star` : '',
        publishedAt: typeof info.pushed_at === 'string' ? info.pushed_at.slice(0, 10) : '',
        thumbnail: fallbackCover,
      }
    }
  } catch {}
  return {
    mediaType: 'repo',
    title: fullName,
    sourceAuthor: owner,
    thumbnail: fallbackCover,
  }
}

async function parseHelloGitHubRepo(url) {
  if (!isSafePublicUrl(url)) return {}
  let urlSlug = ''
  try {
    const m = new URL(url).pathname.match(/^\/repository\/([\w.-]+\/[\w.-]+)(?:\/|$)/i)
    if (m) urlSlug = m[1].replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
  } catch {}
  const fallbackGithubUrl = urlSlug.includes('/') ? `https://github.com/${urlSlug}` : ''
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': DESKTOP_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      signal: AbortSignal.timeout(9000),
    })
    const html = await res.text()
    const ogImage = html.match(/<meta\s+(?:name|property)="og:image"\s+content="(https?:[^"]+)"/i)?.[1] || ''
    const nextDataRaw = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/i)?.[1]
    if (nextDataRaw) {
      const parsed = JSON.parse(nextDataRaw)
      const repo = parsed?.props?.pageProps?.repo
      if (repo && typeof repo === 'object') {
        const fullName = String(repo.full_name || repo.name || urlSlug || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '')
        const headline = String(repo.title || '').trim()
        const stars = Number.isFinite(repo.stars) ? Math.floor(repo.stars) : null
        const repoUrl = (typeof repo.url === 'string' && isSafePublicUrl(repo.url.trim()))
          ? repo.url.trim()
          : (fullName.includes('/') ? `https://github.com/${fullName}` : fallbackGithubUrl)
        return {
          mediaType: 'repo',
          title: (fullName && headline ? `${repo.name || fullName}：${headline}` : (headline || fullName)).slice(0, 200),
          sourceAuthor: String(repo.author || fullName.split('/')[0] || '').trim(),
          sourceDescription: String(repo.summary || repo.description || '').trim().slice(0, 1200),
          likes: stars,
          likesLabel: stars !== null ? `${stars >= 1000 ? `${(stars / 1000).toFixed(1).replace(/\.0$/, '')}k` : stars} Star` : '',
          publishedAt: typeof repo.updated_at === 'string' ? repo.updated_at.slice(0, 10) : '',
          thumbnail: ogImage || (fullName.includes('/') ? `https://opengraph.githubassets.com/1/${fullName}` : ''),
          ...(repoUrl ? { permanentSearchUrl: repoUrl } : {}),
        }
      }
    }
    const ogTitle = html.match(/<meta\s+(?:name|property)="og:title"\s+content="([^"]{1,200})"/i)?.[1] || ''
    return {
      mediaType: 'repo',
      title: ogTitle.replace(/\s*[-|]\s*HelloGitHub.*$/i, '').trim() || urlSlug,
      ...(urlSlug.includes('/') ? { sourceAuthor: urlSlug.split('/')[0] } : {}),
      thumbnail: ogImage || (urlSlug.includes('/') ? `https://opengraph.githubassets.com/1/${urlSlug}` : ''),
      ...(fallbackGithubUrl ? { permanentSearchUrl: fallbackGithubUrl } : {}),
    }
  } catch {
    return {
      mediaType: 'repo',
      ...(urlSlug ? { title: urlSlug } : {}),
      ...(urlSlug.includes('/') ? { sourceAuthor: urlSlug.split('/')[0], thumbnail: `https://opengraph.githubassets.com/1/${urlSlug}` } : {}),
      ...(fallbackGithubUrl ? { permanentSearchUrl: fallbackGithubUrl } : {}),
    }
  }
}

async function runYtDlp(url) {
  if (!isSafePublicUrl(url)) return {}
  const env = mediaPathEnv()
  const proxyEnv = (process.env.VF_TOPIC_HTTP_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '').trim()
  const needsOverseasProxy = /(?:youtube\.com|youtu\.be|x\.com|twitter\.com|tiktok\.com|instagram\.com)/i.test(url)
  const proxyArgs = proxyEnv && needsOverseasProxy ? ['--proxy', proxyEnv] : []
  try {
    const { stdout } = await runFile('yt-dlp', ['--dump-single-json', '--no-download', '--no-warnings', ...proxyArgs, url], {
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
  let finalUrl = normalizeDouyinModalUrl(rawUrl)
  if (/xhslink\.com|v\.douyin\.com|b23\.tv|youtu\.be/i.test(finalUrl)) {
    finalUrl = await resolveRedirect(finalUrl)
  }
  finalUrl = normalizeDouyinModalUrl(finalUrl)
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
  } else if (host.includes('hellogithub.com')) {
    Object.assign(result, await parseHelloGitHubRepo(finalUrl))
  } else if (host === 'github.com' || host.endsWith('.github.com')) {
    Object.assign(result, await parseGitHubRepo(finalUrl))
  } else {
    const ytdlp = await runYtDlp(finalUrl)
    Object.assign(result, ytdlp)
  }

  return result
}

const thumbDir = () => join(getDataDirectory(), 'topic-thumbs')
const thumbFile = id => join(thumbDir(), `${id}.jpg`)

// 收藏卡片有时给出 HTTP 地址。只从平台图片域名走 HTTPS，不跟随跳转。
export function favoriteCoverURL(value) {
  if (typeof value !== 'string' || value.length > 2048 ||
      !/^https?:\/\/(?:[a-z\d-]+\.)?(?:xhscdn\.com|douyinpic\.com|douyincdn\.com|ytimg\.com|img\.youtube\.com)\//i.test(value)) return ''
  return value.replace(/^http:/i, 'https:')
}

export function imageType(bytes) {
  if (!bytes || bytes.length < 12) return undefined
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes[0] === 0x89 && bytes.toString('ascii', 1, 4) === 'PNG') return 'image/png'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (['ftypavif', 'ftypavis'].includes(bytes.toString('ascii', 4, 12))) return 'image/avif'
}

export function readImageDimensions(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null
  if (bytes[0] === 0x89 && bytes.toString('ascii', 1, 4) === 'PNG' && bytes.length >= 24) {
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' && bytes.length >= 25) {
    const chunk = bytes.toString('ascii', 12, 16)
    if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = bytes.readUInt16LE(26) & 0x3fff
      const height = bytes.readUInt16LE(28) & 0x3fff
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (chunk === 'VP8L' && bytes.length >= 25) {
      const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24]
      const width = 1 + (((b1 & 0x3f) << 8) | b0)
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + bytes.readUIntLE(24, 3)
      const height = 1 + bytes.readUIntLE(27, 3)
      return width > 0 && height > 0 ? { width, height } : null
    }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2
    while (i + 4 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i++
        continue
      }
      while (i < bytes.length && bytes[i] === 0xff) i++
      if (i >= bytes.length) break
      const marker = bytes[i++]
      if (!marker || marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
      if (i + 2 > bytes.length) break
      const segLen = bytes.readUInt16BE(i)
      if (segLen < 2 || i + segLen > bytes.length) break
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && segLen >= 7) {
        const height = bytes.readUInt16BE(i + 3)
        const width = bytes.readUInt16BE(i + 5)
        if (width > 0 && height > 0) return { width, height }
      }
      i += segLen
    }
  }
  return null
}

export function classifyThumbAspect(width, height) {
  if (!width || !height || width <= 0 || height <= 0) return ''
  const ratio = width / height
  if (ratio >= 1.14) return 'landscape'
  if (ratio >= 0.88) return 'square'
  return 'portrait'
}

function runFfmpegPipeThumbPreview(inputBytes, timeoutMs = 4500) {
  return new Promise(resolve => {
    let settled = false
    const finish = val => {
      if (settled) return
      settled = true
      resolve(val)
    }
    let child
    try {
      child = spawn(
        'ffmpeg',
        ['-v', 'error', '-i', 'pipe:0', '-vf', 'scale=48:-2', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '16', 'pipe:1'],
        { env: mediaPathEnv(), stdio: ['pipe', 'pipe', 'ignore'] },
      )
    } catch {
      finish(null)
      return
    }
    const chunks = []
    let total = 0
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish(null)
    }, timeoutMs)
    child.stdout.on('data', chunk => {
      total += chunk.length
      if (total <= 16384) chunks.push(chunk)
    })
    child.on('error', () => {
      clearTimeout(timer)
      finish(null)
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (code !== 0 || total < 80 || total > 4096) {
        finish(null)
        return
      }
      const out = Buffer.concat(chunks)
      finish(imageType(out) === 'image/jpeg' ? out : null)
    })
    child.stdin.on('error', () => {})
    try {
      child.stdin.end(inputBytes)
    } catch {
      clearTimeout(timer)
      finish(null)
    }
  })
}

export async function buildThumbPreviewMeta(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 32) {
    return { thumbPreview: '', thumbAspect: '' }
  }
  const mime = imageType(bytes)
  if (!mime) {
    return { thumbPreview: '', thumbAspect: '' }
  }
  const dims = readImageDimensions(bytes)
  // JPEG / PNG / WebP 必须具备合法头部与帧宽高（拦截仅含魔数头但无有效帧数据的损坏/伪造图片）
  if (!dims && mime !== 'image/avif') {
    return { thumbPreview: '', thumbAspect: '' }
  }
  const hasRealDims = Boolean(dims && dims.width >= 24 && dims.height >= 24)
  let thumbAspect = hasRealDims ? classifyThumbAspect(dims.width, dims.height) : ''

  let previewBuf = await runFfmpegPipeThumbPreview(bytes)
  if (!previewBuf) {
    const tmpIn = join(tmpdir(), `vf-lqip-in-${randomUUID()}.img`)
    const tmpOut = join(tmpdir(), `vf-lqip-out-${randomUUID()}.jpg`)
    try {
      await writeFile(tmpIn, bytes, { mode: 0o600 })
      try {
        await runFile('ffmpeg', ['-y', '-v', 'error', '-i', tmpIn, '-vf', 'scale=48:-2', '-frames:v', '1', '-q:v', '16', tmpOut], {
          timeout: 5000,
          env: mediaPathEnv(),
        })
      } catch {
        await runFile('/usr/bin/sips', ['-Z', '48', '-s', 'format', 'jpeg', '-s', 'formatOptions', '38', tmpIn, '--out', tmpOut], {
          timeout: 5000,
        }).catch(() => {})
      }
      const cand = await readFile(tmpOut).catch(() => null)
      if (cand && cand.length >= 80 && cand.length <= 4096 && imageType(cand) === 'image/jpeg') {
        previewBuf = cand
      }
    } finally {
      await unlink(tmpIn).catch(() => {})
      await unlink(tmpOut).catch(() => {})
    }
  }
  if (!previewBuf) {
    return { thumbPreview: '', thumbAspect: '' }
  }
  if (!thumbAspect) {
    const pDims = readImageDimensions(previewBuf)
    if (pDims && pDims.width >= 24 && pDims.height >= 24) {
      thumbAspect = classifyThumbAspect(pDims.width, pDims.height)
    }
  }
  return {
    thumbPreview: `data:image/jpeg;base64,${previewBuf.toString('base64')}`,
    thumbAspect,
  }
}

const recentSavedThumbBytes = new Map()
function rememberSavedThumbBytes(id, bytes) {
  if (!id || !Buffer.isBuffer(bytes)) return
  if (recentSavedThumbBytes.has(id)) recentSavedThumbBytes.delete(id)
  recentSavedThumbBytes.set(id, bytes)
  while (recentSavedThumbBytes.size > 64) {
    const oldest = recentSavedThumbBytes.keys().next().value
    if (oldest === undefined) break
    recentSavedThumbBytes.delete(oldest)
  }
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
  const host = new URL(url).hostname.toLowerCase()
  const isYtCover = host === 'ytimg.com' || host.endsWith('.ytimg.com') || host === 'img.youtube.com'
  const headers = {
    'User-Agent': DESKTOP_UA,
    Referer: host.endsWith('.xhscdn.com')
      ? 'https://www.xiaohongshu.com/'
      : isYtCover
        ? 'https://www.youtube.com/'
        : 'https://www.douyin.com/',
  }
  const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) })
  if (!res.ok) fail('封面下载失败', res.status)
  return readBoundedImageBytes(res, MAX_IMAGE_BYTES, '无效的收藏封面')
}

export async function saveFavoriteCover(id, bytes) {
  if (isTosEnabled()) {
    const key = topicThumbObjectKey(id)
    await putObject(key, bytes, imageType(bytes) || 'image/jpeg')
    rememberSavedThumbBytes(id, bytes)
    upsertMediaObject({
      objectKey: key,
      category: 'topic-thumb',
      ownerId: id,
      sizeBytes: bytes.length,
    })
    return key
  }
  await mkdir(thumbDir(), { recursive: true, mode: 0o700 })
  await writeFile(thumbFile(id), bytes, { mode: 0o600 })
  rememberSavedThumbBytes(id, bytes)
  upsertMediaObject({
    objectKey: `topic-thumbs/${id}.jpg`,
    category: 'topic-thumb',
    ownerId: id,
    sizeBytes: bytes.length,
  })
  return `topic-thumbs/${id}.jpg`
}

export async function listLocalTopicThumbIds() {
  if (cloud) return new Set()
  try {
    const files = await readdir(thumbDir())
    const ids = new Set()
    for (const name of files) {
      if (typeof name === 'string' && name.endsWith('.jpg') && name.length > 4) {
        ids.add(name.slice(0, -4))
      }
    }
    return ids
  } catch {
    return new Set()
  }
}

export async function readLocalTopicThumbBytes(id) {
  if (cloud || typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) return null
  try {
    const buf = await readFile(thumbFile(id))
    return buf && buf.length >= 32 && imageType(buf) ? buf : null
  } catch {
    return null
  }
}

export async function removeCorruptLocalTopicThumb(id) {
  if (cloud || typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) return false
  const valid = await readLocalTopicThumbBytes(id)
  if (valid) return false
  try {
    await unlink(thumbFile(id))
    return true
  } catch {
    return false
  }
}

export async function listTosTopicThumbKeys() {
  if (cloud || !isTosEnabled()) return null
  try {
    const res = await listAllObjects('topic-media/thumbs/', { safetyCap: 100_000 })
    if (!res?.complete || !Array.isArray(res.items)) return null
    const keys = new Set()
    for (const obj of res.items) {
      const k = typeof obj === 'string' ? obj : String(obj?.key || '')
      if (k) keys.add(k)
    }
    return keys
  } catch {
    return null
  }
}

export function clearStaleTopicThumbIndex(id) {
  if (cloud || typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) return
  recentSavedThumbBytes.delete(id)
  removeMediaObjects([topicThumbObjectKey(id), `topic-thumbs/${id}.jpg`])
}

export function ensureTosTopicThumbIndexed(id, sizeBytes = 0) {
  if (cloud || !isTosEnabled() || typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) return
  const key = topicThumbObjectKey(id)
  const cleanSize = Math.max(0, Number(sizeBytes) || 0)
  if (getIndexedTopicThumbKey(id) !== key || cleanSize > 0) {
    upsertMediaObject({
      objectKey: key,
      category: 'topic-thumb',
      ownerId: id,
      sizeBytes: cleanSize,
    })
  }
}

export async function probeTosTopicThumbBytes(id) {
  if (cloud || typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) {
    return { status: 'transient_error', bytes: null }
  }
  const mem = recentSavedThumbBytes.get(id)
  if (mem && mem.length >= 32 && imageType(mem)) {
    return { status: 'ok', bytes: mem }
  }
  if (!isTosEnabled()) {
    const local = await readLocalTopicThumbBytes(id)
    return local ? { status: 'ok', bytes: local } : { status: 'missing', bytes: null }
  }
  let obj
  try {
    obj = await getObjectStream(topicThumbObjectKey(id), { signal: AbortSignal.timeout(12000) })
  } catch {
    return { status: 'transient_error', bytes: null }
  }
  if (!obj?.stream) {
    return { status: 'missing', bytes: null }
  }
  try {
    const chunks = []
    let size = 0
    for await (const chunk of obj.stream) {
      size += chunk.length
      if (size > MAX_IMAGE_BYTES) {
        obj.stream.destroy()
        return { status: 'corrupt', bytes: null }
      }
      chunks.push(chunk)
    }
    const buf = Buffer.concat(chunks)
    if (Number(obj.contentLength) > 0 && buf.length < Number(obj.contentLength)) {
      return { status: 'transient_error', bytes: null }
    }
    if (buf.length >= 32 && imageType(buf)) {
      return { status: 'ok', bytes: buf }
    }
    return { status: 'corrupt', bytes: null }
  } catch {
    return { status: 'transient_error', bytes: null }
  }
}

function isLoopbackOrigin(originStr) {
  if (!originStr) return false
  try {
    const host = new URL(originStr).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

function isRemoteProductionTosEndpoint() {
  const cfg = tosConfig()
  if (!cfg) return false
  return !isLoopbackOrigin(cfg.internalEndpoint?.origin) || !isLoopbackOrigin(cfg.publicEndpoint?.origin)
}

function isEphemeralTestDataDir(dirPath) {
  const d = String(dirPath || '').replace(/\\/g, '/')
  const sysTmp = String(tmpdir() || '').replace(/\\/g, '/')
  return Boolean(
    (sysTmp && d.startsWith(sysTmp)) ||
    d.startsWith('/tmp/') ||
    d.startsWith('/private/tmp/') ||
    d.includes('/var/folders/')
  )
}

export async function readPersistedTopicThumbBytes(id) {
  if (cloud || typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) return null
  const mem = recentSavedThumbBytes.get(id)
  if (mem && mem.length >= 32 && imageType(mem)) return mem
  if (isTosEnabled()) {
    try {
      const obj = await getObjectStream(topicThumbObjectKey(id), { signal: AbortSignal.timeout(12000) })
      if (obj?.stream) {
        const chunks = []
        let size = 0
        for await (const chunk of obj.stream) {
          size += chunk.length
          if (size > MAX_IMAGE_BYTES) return null
          chunks.push(chunk)
        }
        const buf = Buffer.concat(chunks)
        if (buf.length >= 32 && imageType(buf)) return buf
      }
    } catch {}
  }
  return await readLocalTopicThumbBytes(id)
}

export async function buildSavedThumbPreviewMeta(id, explicitBytes = null) {
  const bytes = Buffer.isBuffer(explicitBytes) ? explicitBytes : await readPersistedTopicThumbBytes(id)
  if (!bytes) return { thumbPreview: '', thumbAspect: '' }
  return await buildThumbPreviewMeta(bytes)
}

export async function hasPersistedTopicThumb(id) {
  if (cloud || typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) return false
  if (isTosEnabled()) {
    const key = topicThumbObjectKey(id)
    const indexedKey = getIndexedTopicThumbKey(id)
    return indexedKey === key || Boolean(await headObject(key).catch(() => null))
  }
  try {
    const info = await stat(thumbFile(id))
    return info.isFile() && info.size >= 32
  } catch {
    return false
  }
}

export async function copyPersistedTopicThumb(fromId, toId) {
  if (cloud || !fromId || !toId || fromId === toId) return false
  if (!/^[\w-]{1,80}$/.test(fromId) || !/^[\w-]{1,80}$/.test(toId)) return false
  try {
    if (isTosEnabled()) {
      const srcKey = topicThumbObjectKey(fromId)
      const dstKey = topicThumbObjectKey(toId)
      const srcMeta = await headObject(srcKey).catch(() => null)
      if (!srcMeta) return false
      await copyObject(srcKey, dstKey)
      const dstMeta = await headObject(dstKey).catch(() => null)
      if (!dstMeta) return false
      upsertMediaObject({
        objectKey: dstKey,
        category: 'topic-thumb',
        ownerId: toId,
        sizeBytes: Number(dstMeta.contentLength) || 0,
      })
      return true
    }
    const bytes = await readFile(thumbFile(fromId))
    if (!bytes || bytes.length < 32 || !imageType(bytes)) return false
    await saveFavoriteCover(toId, bytes)
    return await hasPersistedTopicThumb(toId)
  } catch {
    return false
  }
}

let customCoverFetcher = null

export function setCoverFetchImplForTests(fn) {
  customCoverFetcher = typeof fn === 'function' ? fn : null
}

export function hasCustomCoverFetcher() {
  return typeof customCoverFetcher === 'function'
}

async function tryDownloadThumbBytes(url) {
  if (!isSafePublicUrl(url)) return null
  try {
    const referer = platformReferer(url)
    const headers = { 'User-Agent': DESKTOP_UA, ...(referer ? { Referer: referer } : {}) }
    const activeFetch = customCoverFetcher || fetch
    const res = await activeFetch(url, { headers, signal: AbortSignal.timeout(10000) })
    if (!res.ok) return null
    return await readBoundedImageBytes(res)
  } catch {
    return null
  }
}

export async function captureTopicThumbnail(id, { thumbnail, videoUrl }) {
  if (cloud) return Boolean(thumbnail && isSafePublicUrl(thumbnail))
  if (!id) return false
  const isDegradedPreview = typeof thumbnail === 'string' && /!nd_prv_/i.test(thumbnail)
  if (thumbnail && !isDegradedPreview) {
    const bytes = await tryDownloadThumbBytes(thumbnail)
    if (bytes) {
      await saveFavoriteCover(id, bytes)
      return true
    }
  }
  if (videoUrl && isSafePublicUrl(videoUrl)) {
    const env = mediaPathEnv()
    const referer = platformReferer(videoUrl)
    const headerArgs = referer ? ['-headers', `Referer: ${referer}\r\nUser-Agent: ${DESKTOP_UA}\r\n`] : []
    const tmpThumb = join(tmpdir(), `vf-topic-thumb-${id}-${randomUUID()}.jpg`)
    try {
      for (const seek of ['00:00:00.2', '00:00:01', '00:00:00']) {
        try {
          await runFile('ffmpeg', ['-y', ...headerArgs, '-ss', seek, '-i', videoUrl, '-frames:v', '1', '-update', '1', '-q:v', '2', tmpThumb], {
            timeout: 15000,
            env,
          })
          const info = await stat(tmpThumb)
          if (info.size > 512) {
            const bytes = await readFile(tmpThumb)
            await saveFavoriteCover(id, bytes)
            return true
          }
        } catch {}
      }
    } finally {
      await unlink(tmpThumb).catch(() => {})
    }
  }
  if (thumbnail && isDegradedPreview) {
    const bytes = await tryDownloadThumbBytes(thumbnail)
    if (bytes) {
      await saveFavoriteCover(id, bytes)
      return true
    }
  }
  return false
}

// 本地或存储桶已缓存的封面直接响应，无需重读整份选题库；数据库已知 thumb_key 在桶内时免发远端 HEAD 请求直接秒签 302。
export async function sendCachedTopicThumbById(id, response, method = 'GET', versionTag = '') {
  if (cloud || typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) return false
  if (isTosEnabled()) {
    const key = topicThumbObjectKey(id)
    const indexedKey = getIndexedTopicThumbKey(id)
    const confirmedInTos = indexedKey === key || Boolean(await headObject(key).catch(() => null))
    if (confirmedInTos) {
      const signedUrl = presignDailyCachedThumbUrl(key, versionTag) || presignGetUrl(key, {
        expiresIn: 86400,
        responseContentType: 'image/jpeg',
      })
      response.writeHead(302, {
        Location: signedUrl,
        'Cache-Control': 'private, max-age=86400',
      })
      response.end()
      return true
    }
  }
  try {
    const buf = await readFile(thumbFile(id))
    if (isTosEnabled() && buf.length >= 32 && imageType(buf)) {
      void saveFavoriteCover(id, buf).catch(() => {})
    }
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
    if (await sendCachedTopicThumbById(item.id, response, 'GET', item.thumbUpdatedAt || '')) return
    if (item?.fallbackThumbOwnerId && await sendCachedTopicThumbById(item.fallbackThumbOwnerId, response, 'GET', item.thumbUpdatedAt || '')) return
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
      if (!cloud && item.id) await saveFavoriteCover(item.id, bytes).catch(() => {})
      response.writeHead(200, { 'Content-Type': imageType(bytes), 'Cache-Control': 'private, max-age=86400' })
      return response.end(bytes)
    }
    const buf = await tryDownloadThumbBytes(item.thumbnail)
    if (buf) {
      if (!cloud && item.id) await saveFavoriteCover(item.id, buf).catch(() => {})
      response.writeHead(200, { 'Content-Type': imageType(buf) || 'image/jpeg', 'Cache-Control': 'private, max-age=86400' })
      response.end(buf)
      return
    }
  }
  fail('暂无视频封面', 404)
}

async function downloadDirectStreamToFile(videoUrl, destFile) {
  if (!videoUrl || !isSafePublicUrl(videoUrl)) return false
  const referer = platformReferer(videoUrl)
  const headers = {
    'User-Agent': DESKTOP_UA,
    ...(referer ? { Referer: referer } : {}),
  }
  const res = await fetch(videoUrl, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(90000),
  })
  if (!res.ok || !res.body) return false
  const declaredLen = Number(res.headers.get('content-length') || 0)
  if (declaredLen > MAX_TOPIC_VIDEO_BYTES) {
    res.body.cancel?.().catch?.(() => {})
    throw Object.assign(new Error('视频超过 150 MB 转存上限'), { code: 'ETOOLARGE' })
  }
  let received = 0
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length
      if (received > MAX_TOPIC_VIDEO_BYTES) {
        cb(Object.assign(new Error('视频超过 150 MB 转存上限'), { code: 'ETOOLARGE' }))
        return
      }
      cb(null, chunk)
    },
  })
  await pipeline(Readable.fromWeb(res.body), limiter, createWriteStream(destFile, { mode: 0o600 }))
  return received > 1024
}

async function downloadViaYtDlpToFile(pageUrl, workDir) {
  if (!pageUrl || !isSafePublicUrl(pageUrl)) return ''
  const env = mediaPathEnv()
  const outTemplate = join(workDir, 'ytdlp-src.%(ext)s')
  await runFile('yt-dlp', [
    '--no-playlist',
    '--no-warnings',
    '--max-filesize', '150M',
    '-f', 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best[height<=1080]/best',
    '--merge-output-format', 'mp4',
    '-o', outTemplate,
    pageUrl,
  ], {
    timeout: 180000,
    maxBuffer: 4 * 1024 * 1024,
    env,
  })
  const files = await readdir(workDir)
  const hit = files.find(f => f.startsWith('ytdlp-src.') && !f.endsWith('.part') && !f.endsWith('.ytdl'))
  return hit ? join(workDir, hit) : ''
}

export async function normalizeAndStoreTopicVideoFile(id, inputFilePath, {
  isProtected = false,
  needThumb = false,
  commit,
} = {}) {
  const env = mediaPathEnv()
  const workDir = join(tmpdir(), `vf-topic-mux-${id}-${randomUUID()}`)
  const outMp4 = join(workDir, 'standard.mp4')
  const outThumb = join(workDir, 'thumb.jpg')

  try {
    await mkdir(workDir, { recursive: true, mode: 0o700 })
    const rawInfo = await stat(inputFilePath)
    if (!rawInfo.size || rawInfo.size > MAX_TOPIC_VIDEO_BYTES) {
      fail('参考视频不能为空且单条不超过 150 MB', 413)
    }

    let probe = null
    let hasFfmpeg = true
    try {
      const { stdout } = await runFile('ffprobe', [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height:format=duration',
        '-of', 'json',
        inputFilePath,
      ], { encoding: 'utf8', timeout: 15000, env })
      probe = JSON.parse(stdout)
    } catch (err) {
      if (err?.code === 'ENOENT') hasFfmpeg = false
      else fail('无法识别该视频文件，请确认是有效的视频格式', 422)
    }

    let uploadSourcePath = inputFilePath
    let duration
    if (hasFfmpeg && probe) {
      const streams = Array.isArray(probe.streams) ? probe.streams : []
      const vStream = streams.find(s => s.codec_type === 'video')
      const aStream = streams.find(s => s.codec_type === 'audio')
      if (!vStream) fail('文件中未检测到视频画面流', 422)
      const rawDur = Number(probe.format?.duration)
      if (Number.isFinite(rawDur) && rawDur > 0) duration = Math.round(rawDur)

      const isH264Safe = vStream.codec_name === 'h264' &&
        ['yuv420p', 'yuvj420p'].includes(vStream.pix_fmt) &&
        Math.max(Number(vStream.width) || 0, Number(vStream.height) || 0) <= 1080
      const isAacSafe = !aStream || aStream.codec_name === 'aac'

      const args = [
        '-nostdin', '-v', 'error', '-y', '-i', inputFilePath,
        '-map', '0:v:0', '-map', '0:a:0?',
        ...(isH264Safe
          ? ['-c:v', 'copy']
          : [
              '-vf', "scale='min(1080,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
              '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-threads', '2',
            ]),
        ...(isAacSafe ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k', '-ac', '2']),
        '-movflags', '+faststart',
        outMp4,
      ]
      await runFile('ffmpeg', args, { timeout: 300000, env })
      const muxStat = await stat(outMp4)
      if (muxStat.size > MAX_TOPIC_VIDEO_BYTES) {
        fail('封装后的视频超过 150 MB 上限', 413)
      }
      if (muxStat.size > 0) uploadSourcePath = outMp4

      if (needThumb) {
        for (const seek of ['00:00:00.2', '00:00:00']) {
          try {
            await runFile('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-ss', seek, '-i', uploadSourcePath, '-frames:v', '1', '-update', '1', '-q:v', '2', outThumb], {
              timeout: 15000,
              env,
            })
            const tInfo = await stat(outThumb)
            if (tInfo.size > 512) break
          } catch {}
        }
      }
    }

    const finalInfo = await stat(uploadSourcePath)
    const save = async protectedNow => {
      const targetVideoKey = topicVideoKey(id, protectedNow)
      await uploadFileToObject(targetVideoKey, uploadSourcePath, 'video/mp4')
      upsertMediaObject({
        objectKey: targetVideoKey,
        category: 'topic-video',
        ownerId: id,
        sizeBytes: finalInfo.size,
      })

      let savedThumbKey = ''
      if (needThumb) {
        const thumbBytes = await readFile(outThumb).catch(() => null)
        if (thumbBytes && thumbBytes.length > 512) {
          savedThumbKey = await saveFavoriteCover(id, thumbBytes)
        }
      }

      return {
        mediaKey: targetVideoKey,
        sizeBytes: finalInfo.size,
        ...(duration ? { duration } : {}),
        ...(savedThumbKey ? { thumbKey: savedThumbKey, hasThumb: true } : {}),
      }
    }
    return await (commit ? commit(save) : save(isProtected))
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function cacheRemoteTopicVideo(id, {
  pageUrl = '',
  videoUrl = '',
  isProtected = false,
  needThumb = false,
  commit,
} = {}) {
  if (cloud || !id) return null
  const workDir = join(tmpdir(), `vf-topic-dl-${id}-${randomUUID()}`)
  const directFile = join(workDir, 'direct.mp4')
  try {
    await mkdir(workDir, { recursive: true, mode: 0o700 })
    let downloadedPath = ''
    if (videoUrl && isSafePublicUrl(videoUrl)) {
      const ok = await downloadDirectStreamToFile(videoUrl, directFile).catch(() => false)
      if (ok) downloadedPath = directFile
    }
    if (!downloadedPath && pageUrl && isSafePublicUrl(pageUrl)) {
      downloadedPath = await downloadViaYtDlpToFile(pageUrl, workDir).catch(() => '')
    }
    if (!downloadedPath) return null
    return await normalizeAndStoreTopicVideoFile(id, downloadedPath, { isProtected, needThumb, commit })
  } catch {
    return null
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function promoteTopicVideoProtection(id, currentMediaKey = '') {
  if (cloud || !id) return ''
  const protectedKey = topicVideoKey(id, true)
  const source = currentMediaKey || topicVideoKey(id)
  if (source === protectedKey) return protectedKey
  const meta = await headObject(source)
  if (!meta) return (await headObject(protectedKey)) ? protectedKey : ''
  // 以卡片当前引用为准，旧保护副本可能早于最近一次补档。提交新引用后才能清理源文件。
  await copyObject(source, protectedKey)
  const copied = await headObject(protectedKey)
  if (!copied || copied.size !== meta.size) throw new Error('选题视频保护副本校验失败')
  upsertMediaObject({
    objectKey: protectedKey,
    category: 'topic-video',
    ownerId: id,
    sizeBytes: meta.size,
  })
  return protectedKey
}

export async function removeTopicVideoKeys(keys, { detailed = false } = {}) {
  if (cloud || !keys.length) return detailed ? { deletedKeys: [], failed: [] } : undefined
  const res = await deleteObjects(keys, { returnDetailed: true })
  if (res.deletedKeys.length) {
    removeMediaObjects(res.deletedKeys)
  }
  if (detailed) return res
  if (res.failed.length) {
    throw new Error(`TOS 删除对象失败：${res.failed.map(f => f.message).join(', ')}`)
  }
}

export async function removeTopicMediaArtifacts(id, { keepThumb = false, mediaKey = '', retainedKeys = new Set() } = {}) {
  if (cloud || !id) return
  const videoKeys = [...new Set([mediaKey, topicVideoKey(id, false), topicVideoKey(id, true)].filter(Boolean))]
  await removeTopicVideoKeys(videoKeys.filter(key => !retainedKeys.has(key)))

  if (!keepThumb) {
    const tosThumbKey = topicThumbObjectKey(id)
    if (isTosEnabled()) {
      await deleteObjects([tosThumbKey])
    }
    await unlink(thumbFile(id)).catch(() => {})
    removeMediaObjects([tosThumbKey, `topic-thumbs/${id}.jpg`])
  }
}

export async function sendCachedTopicVideo(item, request, response) {
  if (cloud || !item?.id) return false
  const candidates = [...new Set([
    item.mediaKey,
    topicVideoKey(item.id, true),
    topicVideoKey(item.id, false),
  ].filter(Boolean))]

  if (isTosEnabled()) {
    for (const key of candidates) {
      const meta = await headObject(key).catch(() => null)
      if (meta) {
        const signedUrl = presignGetUrl(key, {
          expiresIn: 3600,
          responseContentType: 'video/mp4',
        })
        response.writeHead(302, {
          Location: signedUrl,
          'Cache-Control': 'private, no-store',
        })
        response.end()
        return true
      }
    }
    return false
  }

  for (const key of candidates) {
    const obj = await getObjectStream(key, { range: request.headers.range || '' }).catch(() => null)
    if (!obj) continue
    if (obj.status === 416) {
      response.writeHead(416, { 'Content-Range': obj.contentRange })
      response.end()
      return true
    }
    const headers = {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Length': obj.contentLength,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(obj.contentRange ? { 'Content-Range': obj.contentRange } : {}),
    }
    response.writeHead(obj.status, headers)
    if (request.method === 'HEAD' || !obj.stream) {
      obj.stream?.destroy?.()
      response.end()
      return true
    }
    try {
      await pipeline(obj.stream, response)
    } catch (error) {
      if (error?.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error
    }
    return true
  }
  return false
}

export async function resolveTopicSignedMediaInfo(item, requestOrigin = '') {
  if (!item?.id) return { hasCachedVideo: false, downloadUrl: null, thumbUrl: null, sizeBytes: 0, mediaKey: '' }
  const candidates = [...new Set([
    item.mediaKey,
    topicVideoKey(item.id, true),
    topicVideoKey(item.id, false),
  ].filter(Boolean))]

  let foundVideoKey = ''
  let sizeBytes = Number(item.mediaSize) || 0
  for (const key of candidates) {
    const meta = await headObject(key).catch(() => null)
    if (meta) {
      foundVideoKey = key
      sizeBytes = meta.size || sizeBytes
      break
    }
  }

  let downloadUrl = null
  if (foundVideoKey) {
    downloadUrl = isTosEnabled()
      ? presignGetUrl(foundVideoKey, { expiresIn: 3600, responseContentType: 'video/mp4' })
      : `${requestOrigin}/api/workbench?topicMedia=1&id=${encodeURIComponent(item.id)}`
  }

  let thumbUrl = null
  if (isTosEnabled()) {
    const tKey = topicThumbObjectKey(item.id)
    const tMeta = await headObject(tKey).catch(() => null)
    if (tMeta) {
      thumbUrl = presignGetUrl(tKey, { expiresIn: 3600, responseContentType: tMeta.contentType || 'image/jpeg' })
    }
  } else {
    const localThumbExists = await stat(thumbFile(item.id)).then(() => true).catch(() => false)
    if (localThumbExists) {
      thumbUrl = `${requestOrigin}/api/workbench?topicThumb=1&id=${encodeURIComponent(item.id)}`
    }
  }

  return {
    hasCachedVideo: Boolean(foundVideoKey),
    mediaKey: foundVideoKey,
    downloadUrl,
    thumbUrl,
    sizeBytes,
    expiresIn: foundVideoKey ? 3600 : 0,
  }
}

export async function cleanupOrphanTopicThumbs(validIds, { activeVideoKeepIds = null, detailed = false, allowMassDelete = false } = {}) {
  if (cloud) return detailed ? { cleanedCount: 0, failedCount: 0, errors: [] } : 0
  const keep = validIds instanceof Set ? validIds : new Set(validIds)
  const keepVideos = activeVideoKeepIds instanceof Set ? activeVideoKeepIds : keep
  let removed = 0
  let failedCount = 0
  const errors = []

  const blockRemoteTosFromTempDir =
    isTosEnabled() &&
    isRemoteProductionTosEndpoint() &&
    isEphemeralTestDataDir(getDataDirectory()) &&
    process.env.VF_ALLOW_REMOTE_TOS_TEST_CLEANUP !== '1'

  if (isTosEnabled() && !blockRemoteTosFromTempDir) {
    const [thumbsSettled, videosSettled] = await Promise.allSettled([
      listAllObjects('topic-media/thumbs/', { safetyCap: 100_000 }),
      listAllObjects('topic-media/videos/', { safetyCap: 100_000 }),
    ])
    const thumbCandidatesToDelete = []
    let totalCloudThumbs = 0
    let thumbsComplete = false
    if (thumbsSettled.status === 'fulfilled' && thumbsSettled.value?.complete) {
      thumbsComplete = true
      const thumbArr = Array.isArray(thumbsSettled.value.items) ? thumbsSettled.value.items : []
      totalCloudThumbs = thumbArr.length
      for (const obj of thumbArr) {
        const key = typeof obj === 'string' ? obj : String(obj?.key || '')
        const m = /^topic-media\/thumbs\/([\w-]+)\.jpg$/.exec(key)
        if (m && !keep.has(m[1])) thumbCandidatesToDelete.push(key)
      }
    } else if (thumbsSettled.status === 'rejected') {
      failedCount++
      errors.push(`列举云端缩略图失败：${String(thumbsSettled.reason?.message || thumbsSettled.reason || '未知错误').slice(0, 140)}`)
    } else {
      failedCount++
      errors.push('列举云端缩略图未完整返回，已跳过清理')
    }
    const videoCandidatesToDelete = []
    if (videosSettled.status === 'fulfilled' && videosSettled.value?.complete) {
      for (const obj of Array.isArray(videosSettled.value.items) ? videosSettled.value.items : []) {
        const key = typeof obj === 'string' ? obj : String(obj?.key || '')
        const m = /^topic-media\/videos\/([\w-]+)\.mp4$/.exec(key)
        if (m && !keepVideos.has(m[1])) videoCandidatesToDelete.push(key)
      }
    } else if (videosSettled.status === 'rejected') {
      failedCount++
      errors.push(`列举云端选题视频失败：${String(videosSettled.reason?.message || videosSettled.reason || '未知错误').slice(0, 140)}`)
    } else {
      failedCount++
      errors.push('列举云端选题视频未完整返回，已跳过清理')
    }

    const massThumbWipeBlocked =
      !allowMassDelete &&
      thumbsComplete &&
      totalCloudThumbs >= 100 &&
      keep.size < Math.max(20, Math.floor(totalCloudThumbs * 0.25)) &&
      thumbCandidatesToDelete.length > Math.floor(totalCloudThumbs * 0.5)

    const toDelete = []
    if (massThumbWipeBlocked) {
      failedCount++
      errors.push(`安全熔断：云端现有 ${totalCloudThumbs} 张缩略图但保留集仅 ${keep.size} 条，已拦截大面积误删`)
    } else if (thumbsComplete) {
      toDelete.push(...thumbCandidatesToDelete)
    }
    if (!allowMassDelete && videoCandidatesToDelete.length >= 50 && keepVideos.size < 10) {
      failedCount++
      errors.push(`安全熔断：已拦截大面积删除 ${videoCandidatesToDelete.length} 条云端选题视频`)
    } else {
      toDelete.push(...videoCandidatesToDelete)
    }
    if (toDelete.length) {
      const delRes = await removeTopicVideoKeys(toDelete, { detailed: true })
      removed += delRes.deletedKeys.length
      if (delRes.failed.length > 0) {
        failedCount += delRes.failed.length
        errors.push(`删除云端选题媒体部分或全部失败：${delRes.failed.map(f => f.message).join(', ').slice(0, 140)}`)
      }
    }
  }

  let files = []
  try {
    files = await readdir(thumbDir())
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      failedCount++
      errors.push(`读取本地缩略图目录失败：${String(err?.message || err).slice(0, 120)}`)
    }
  }
  for (const name of files) {
    if (!name.endsWith('.jpg')) continue
    const id = name.slice(0, -4)
    if (keep.has(id)) continue
    try {
      await unlink(join(thumbDir(), name))
      removeMediaObjects([`topic-thumbs/${name}`])
      removed++
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        failedCount++
        errors.push(`删除缩略图 ${name} 失败：${String(err?.message || err).slice(0, 120)}`)
      }
    }
  }

  const localVideosDir = join(getDataDirectory(), 'topic-media', 'videos')
  let vFiles = []
  try {
    vFiles = await readdir(localVideosDir)
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      failedCount++
      errors.push(`读取本地选题视频目录失败：${String(err?.message || err).slice(0, 120)}`)
    }
  }
  for (const name of vFiles) {
    if (!name.endsWith('.mp4')) continue
    const id = name.slice(0, -4)
    if (keepVideos.has(id)) continue
    try {
      await unlink(join(localVideosDir, name))
      removeMediaObjects([`topic-media/videos/${name}`])
      removed++
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        failedCount++
        errors.push(`删除选题视频 ${name} 失败：${String(err?.message || err).slice(0, 120)}`)
      }
    }
  }

  if (detailed) {
    return { cleanedCount: removed, failedCount, errors }
  }
  if (failedCount > 0 && removed === 0 && errors.length > 0) {
    throw new Error(errors.join('；'))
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
