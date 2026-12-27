import { createHash, createHmac, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { resolveDataDirectory } from './db.mjs'

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

function encodeRfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
}

export function normalizeObjectKey(key) {
  const cleaned = String(key || '').replace(/\\/g, '/').replace(/^\/+/, '').trim()
  if (!cleaned || cleaned.includes('..') || cleaned.startsWith('.')) {
    throw Object.assign(new Error('存储对象键名无效'), { status: 400 })
  }
  return cleaned
}

function encodeS3Path(pathname) {
  return pathname
    .split('/')
    .map(seg => encodeRfc3986(seg))
    .join('/')
}

function sha256Hex(input) {
  if (!input || (Buffer.isBuffer(input) && input.length === 0) || input === '') return EMPTY_SHA256
  return createHash('sha256').update(input).digest('hex')
}

function hmacSha256(key, data, encoding) {
  const h = createHmac('sha256', key).update(data)
  return encoding ? h.digest(encoding) : h.digest()
}

const signingKeyCache = new Map()

function deriveSigningKey(secretAccessKey, dateStamp, region, service = 's3') {
  const cacheKey = `${dateStamp}:${region}:${service}:${sha256Hex(secretAccessKey).slice(0, 16)}`
  const hit = signingKeyCache.get(cacheKey)
  if (hit) return hit
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, service)
  const derived = hmacSha256(kService, 'aws4_request')
  if (signingKeyCache.size >= 32) signingKeyCache.clear()
  signingKeyCache.set(cacheKey, derived)
  return derived
}

export function formatAmzDate(date = new Date()) {
  const iso = (date instanceof Date ? date : new Date(date)).toISOString().replace(/[:-]|\.\d{3}/g, '')
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  }
}

function parseEndpointSpec(rawEndpoint, bucket, forcePathStyle = false) {
  const trimmed = String(rawEndpoint || '').trim().replace(/\/+$/, '')
  const hasScheme = /^https?:\/\//i.test(trimmed)
  const base = new URL(hasScheme ? trimmed : `https://${trimmed}`)
  const hostname = base.hostname.toLowerCase()
  const isIpOrLocal = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)
  const pathStyle = forcePathStyle || isIpOrLocal || base.protocol === 'http:'
  const host = pathStyle
    ? base.host
    : (hostname.startsWith(`${bucket.toLowerCase()}.`) ? base.host : `${bucket}.${base.host}`)
  const prefix = pathStyle ? `/${encodeRfc3986(bucket)}` : ''
  return {
    protocol: base.protocol,
    host,
    origin: `${base.protocol}//${host}`,
    pathPrefix: prefix,
    pathStyle,
  }
}

export function tosConfig() {
  const bucket = process.env.VOLC_TOS_BUCKET?.trim() || ''
  const region = process.env.VOLC_TOS_REGION?.trim() || 'cn-shanghai'
  const accessKeyId = process.env.VOLC_TOS_ACCESS_KEY_ID?.trim() || ''
  const secretAccessKey = process.env.VOLC_TOS_SECRET_ACCESS_KEY?.trim() || ''
  if (!bucket || !accessKeyId || !secretAccessKey) return null

  const publicRaw = process.env.VOLC_TOS_PUBLIC_ENDPOINT?.trim() || 'tos-s3-cn-shanghai.volces.com'
  const internalRaw = process.env.VOLC_TOS_INTERNAL_ENDPOINT?.trim() || (process.env.VOLC_TOS_PUBLIC_ENDPOINT?.trim() ? publicRaw : 'tos-s3-cn-shanghai.ivolces.com')
  const forcePathStyle = process.env.VOLC_TOS_FORCE_PATH_STYLE === '1'

  return {
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    publicEndpoint: parseEndpointSpec(publicRaw, bucket, forcePathStyle),
    internalEndpoint: parseEndpointSpec(internalRaw, bucket, forcePathStyle),
  }
}

export const isTosEnabled = () => Boolean(tosConfig())

function buildCanonicalQueryString(queryEntries = []) {
  const encoded = queryEntries.map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v ?? '')])
  encoded.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)))
  return encoded.map(([k, v]) => `${k}=${v}`).join('&')
}

function buildObjectUri(endpointSpec, key = '') {
  if (!key) {
    return endpointSpec.pathPrefix ? `${endpointSpec.pathPrefix}/` : '/'
  }
  const cleanKey = normalizeObjectKey(key)
  const encodedKey = encodeS3Path(cleanKey)
  return endpointSpec.pathPrefix ? `${endpointSpec.pathPrefix}/${encodedKey}` : `/${encodedKey}`
}

export function signS3V4Headers({
  method,
  endpointSpec,
  key = '',
  query = [],
  headers = {},
  payloadHash = 'UNSIGNED-PAYLOAD',
  cfg,
  now = new Date(),
}) {
  const { amzDate, dateStamp } = formatAmzDate(now)
  const canonicalUri = buildObjectUri(endpointSpec, key)
  const canonicalQuery = buildCanonicalQueryString(query)

  const signHeaderMap = new Map([
    ['host', endpointSpec.host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', amzDate],
  ])
  for (const [hk, hv] of Object.entries(headers)) {
    const lower = hk.toLowerCase()
    if (lower.startsWith('x-amz-')) {
      signHeaderMap.set(lower, String(hv).trim().replace(/\s+/g, ' '))
    }
  }

  const sortedHeaderNames = [...signHeaderMap.keys()].sort()
  const canonicalHeaders = sortedHeaderNames.map(name => `${name}:${signHeaderMap.get(name)}\n`).join('')
  const signedHeaders = sortedHeaderNames.join(';')

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const signingKey = deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region, 's3')
  const signature = hmacSha256(signingKey, stringToSign, 'hex')
  const authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const url = `${endpointSpec.origin}${canonicalUri}${canonicalQuery ? '?' + canonicalQuery : ''}`
  return {
    url,
    headers: {
      ...headers,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      Authorization: authorization,
    },
  }
}

export function presignS3V4Url({
  method = 'GET',
  key,
  expiresIn = 3600,
  query = [],
  useInternal = false,
  now = new Date(),
}) {
  const cfg = tosConfig()
  if (!cfg) throw new Error('火山云 TOS 未配置')
  const endpointSpec = useInternal ? cfg.internalEndpoint : cfg.publicEndpoint
  const { amzDate, dateStamp } = formatAmzDate(now)
  const credentialScope = `${dateStamp}/${cfg.region}/s3/aws4_request`
  const safeExpires = Math.max(1, Math.min(Number(expiresIn) || 3600, 604800))
  const canonicalUri = buildObjectUri(endpointSpec, key)

  const allQuery = [
    ...query,
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${cfg.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(safeExpires)],
    ['X-Amz-SignedHeaders', 'host'],
  ]
  const canonicalQuery = buildCanonicalQueryString(allQuery)
  const canonicalHeaders = `host:${endpointSpec.host}\n`
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n')

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')
  const signingKey = deriveSigningKey(cfg.secretAccessKey, dateStamp, cfg.region, 's3')
  const signature = hmacSha256(signingKey, stringToSign, 'hex')

  return `${endpointSpec.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`
}

export function presignPutUrl(key, { expiresIn = 3600, query = [] } = {}) {
  return presignS3V4Url({ method: 'PUT', key, expiresIn, query })
}

export function presignUploadPartUrl(key, { uploadId, partNumber, expiresIn = 3600 }) {
  if (!uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    throw Object.assign(new Error('分片上传参数无效'), { status: 400 })
  }
  return presignS3V4Url({
    method: 'PUT',
    key,
    expiresIn,
    query: [
      ['partNumber', String(partNumber)],
      ['uploadId', String(uploadId)],
    ],
  })
}

const dailyThumbUrlCache = new Map()
let dailyThumbCacheStamp = ''

export function presignGetUrl(key, {
  expiresIn = 3600,
  responseContentType = '',
  responseContentDisposition = '',
  useInternal = false,
  now,
} = {}) {
  const query = []
  if (responseContentType) query.push(['response-content-type', responseContentType])
  if (responseContentDisposition) query.push(['response-content-disposition', responseContentDisposition])
  return presignS3V4Url({ method: 'GET', key, expiresIn, query, useInternal, ...(now ? { now } : {}) })
}

export function presignDailyCachedThumbUrl(key, versionTag = '') {
  const cfg = tosConfig()
  if (!cfg || !key) return ''
  const now = new Date()
  const utcMidnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0))
  const stamp = `${utcMidnight.toISOString().slice(0, 10)}:${cfg.publicEndpoint.origin}:${cfg.bucket}`
  if (dailyThumbCacheStamp !== stamp) {
    dailyThumbUrlCache.clear()
    dailyThumbCacheStamp = stamp
  }
  const verNum = Number(versionTag)
  const age = now.getTime() - verNum
  const freshCustomSignTime = Number.isFinite(verNum) && verNum > 0 && age >= -60_000 && age < 86400_000
    ? new Date(Math.floor(verNum / 1000) * 1000)
    : null
  const cacheKey = freshCustomSignTime ? `${key}@${freshCustomSignTime.getTime()}` : key
  const hit = dailyThumbUrlCache.get(cacheKey)
  if (hit) return hit
  const url = presignGetUrl(key, {
    expiresIn: 172800, // 48 小时有效期，确保当天任意时刻访问均有效且 URL 整天恒定可命中浏览器缓存；24h 内重抓封面时随时间戳即时刷新
    now: freshCustomSignTime || utcMidnight,
  })
  if (dailyThumbUrlCache.size < 10000) dailyThumbUrlCache.set(cacheKey, url)
  return url
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function extractXmlTag(xml, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)
  return m ? decodeXmlEntities(m[1].trim()) : ''
}

export async function initiateMultipartUpload(key, contentType = 'application/octet-stream') {
  const cfg = tosConfig()
  if (!cfg) throw new Error('火山云 TOS 未配置')
  const signed = signS3V4Headers({
    method: 'POST',
    endpointSpec: cfg.internalEndpoint,
    key,
    query: [['uploads', '']],
    headers: { 'Content-Type': contentType },
    payloadHash: EMPTY_SHA256,
    cfg,
  })
  const res = await fetch(signed.url, {
    method: 'POST',
    headers: signed.headers,
    signal: AbortSignal.timeout(20000),
  })
  const xml = await res.text()
  if (!res.ok) throw new Error(`TOS 初始化分片上传失败（HTTP ${res.status}）`)
  const uploadId = extractXmlTag(xml, 'UploadId')
  if (!uploadId) throw new Error('TOS 未返回有效的 UploadId')
  return { uploadId, key: normalizeObjectKey(key) }
}

export async function listUploadedParts(key, uploadId) {
  const cfg = tosConfig()
  if (!cfg) return []
  const parts = []
  let marker = ''
  for (let page = 0; page < 15; page++) {
    const query = [['uploadId', String(uploadId)]]
    if (marker) query.push(['part-number-marker', marker])
    const signed = signS3V4Headers({
      method: 'GET',
      endpointSpec: cfg.internalEndpoint,
      key,
      query,
      payloadHash: EMPTY_SHA256,
      cfg,
    })
    const res = await fetch(signed.url, {
      method: 'GET',
      headers: signed.headers,
      signal: AbortSignal.timeout(20000),
    })
    if (res.status === 404) return []
    const xml = await res.text()
    if (!res.ok) throw new Error(`TOS 查询已上传分片失败（HTTP ${res.status}）`)
    for (const m of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
      const block = m[1]
      const partNumber = Number(extractXmlTag(block, 'PartNumber'))
      const etag = extractXmlTag(block, 'ETag')
      const size = Number(extractXmlTag(block, 'Size') || 0)
      if (Number.isInteger(partNumber) && partNumber > 0 && etag) {
        parts.push({ partNumber, etag, size })
      }
    }
    if (extractXmlTag(xml, 'IsTruncated') !== 'true') break
    marker = extractXmlTag(xml, 'NextPartNumberMarker')
    if (!marker) break
  }
  return parts.sort((a, b) => a.partNumber - b.partNumber)
}

export async function completeMultipartUpload(key, uploadId, parts) {
  const cfg = tosConfig()
  if (!cfg) throw new Error('火山云 TOS 未配置')
  const sorted = [...(parts || [])]
    .filter(p => Number.isInteger(Number(p?.partNumber)) && Number(p.partNumber) > 0 && p?.etag)
    .map(p => ({ partNumber: Number(p.partNumber), etag: String(p.etag).trim() }))
    .sort((a, b) => a.partNumber - b.partNumber)
  if (!sorted.length) throw Object.assign(new Error('缺少可合并的视频分片信息'), { status: 400 })

  const xmlBody = [
    '<CompleteMultipartUpload>',
    ...sorted.map(p => {
      const quoted = p.etag.startsWith('"') ? p.etag : `"${p.etag}"`
      return `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${quoted}</ETag></Part>`
    }),
    '</CompleteMultipartUpload>',
  ].join('')
  const bodyBuf = Buffer.from(xmlBody, 'utf8')

  const signed = signS3V4Headers({
    method: 'POST',
    endpointSpec: cfg.internalEndpoint,
    key,
    query: [['uploadId', String(uploadId)]],
    headers: { 'Content-Type': 'application/xml' },
    payloadHash: sha256Hex(bodyBuf),
    cfg,
  })
  const res = await fetch(signed.url, {
    method: 'POST',
    headers: signed.headers,
    body: bodyBuf,
    signal: AbortSignal.timeout(60000),
  })
  const respXml = await res.text()
  if (!res.ok || /<Error>/i.test(respXml)) {
    const msg = extractXmlTag(respXml, 'Message') || `HTTP ${res.status}`
    throw new Error(`TOS 合并分片失败（${msg}）`)
  }
  return {
    key: normalizeObjectKey(key),
    etag: extractXmlTag(respXml, 'ETag') || res.headers.get('etag') || '',
  }
}

export async function abortMultipartUpload(key, uploadId) {
  const cfg = tosConfig()
  if (!cfg || !uploadId) return
  const signed = signS3V4Headers({
    method: 'DELETE',
    endpointSpec: cfg.internalEndpoint,
    key,
    query: [['uploadId', String(uploadId)]],
    payloadHash: EMPTY_SHA256,
    cfg,
  })
  const res = await fetch(signed.url, {
    method: 'DELETE',
    headers: signed.headers,
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok && res.status !== 404 && res.status !== 204) {
    throw new Error(`TOS 取消分片上传失败（HTTP ${res.status}）`)
  }
}

function inferMimeFromKey(key) {
  const lower = String(key || '').toLowerCase()
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4'
  if (lower.endsWith('.mov')) return 'video/quicktime'
  if (lower.endsWith('.webm')) return 'video/webm'
  if (lower.endsWith('.mkv')) return 'video/x-matroska'
  if (lower.endsWith('.avi')) return 'video/x-msvideo'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.zip')) return 'application/zip'
  if (lower.endsWith('.gz')) return 'application/gzip'
  return 'application/octet-stream'
}

export async function putObject(key, body, contentType = '', { timeoutMs = 300000, customDir } = {}) {
  const cleanKey = normalizeObjectKey(key)
  const resolvedType = contentType || inferMimeFromKey(cleanKey)
  const cfg = tosConfig()

  if (cfg) {
    const isBufferOrStr = Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === 'string'
    const payloadBuf = typeof body === 'string' ? Buffer.from(body, 'utf8') : (isBufferOrStr ? Buffer.from(body) : null)
    const payloadHash = payloadBuf ? sha256Hex(payloadBuf) : 'UNSIGNED-PAYLOAD'
    const headers = {
      'Content-Type': resolvedType,
      ...(payloadBuf ? { 'Content-Length': String(payloadBuf.length) } : {}),
    }
    const signed = signS3V4Headers({
      method: 'PUT',
      endpointSpec: cfg.internalEndpoint,
      key: cleanKey,
      headers,
      payloadHash,
      cfg,
    })
    const res = await fetch(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: payloadBuf ?? body,
      ...(payloadBuf ? {} : { duplex: 'half' }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`TOS 上传失败（HTTP ${res.status}${errText ? ': ' + extractXmlTag(errText, 'Message') : ''}）`)
    }
    return {
      key: cleanKey,
      etag: res.headers.get('etag') || '',
      size: payloadBuf ? payloadBuf.length : undefined,
    }
  }

  // 本地无密钥回退
  const target = join(resolveDataDirectory(customDir), cleanKey)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    if (Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === 'string') {
      const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body)
      await pipeline(Readable.from([buf]), createWriteStream(temp, { mode: 0o600 }))
    } else if (body && typeof body.pipe === 'function') {
      await pipeline(body, createWriteStream(temp, { mode: 0o600 }))
    } else if (body instanceof ReadableStream) {
      await pipeline(Readable.fromWeb(body), createWriteStream(temp, { mode: 0o600 }))
    } else {
      throw new Error('不支持的写入数据类型')
    }
    const info = await stat(temp)
    await rename(temp, target)
    return { key: cleanKey, etag: `"local-${info.size}-${Math.floor(info.mtimeMs)}"`, size: info.size }
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

export async function headObject(key, { customDir } = {}) {
  const cleanKey = normalizeObjectKey(key)
  const cfg = tosConfig()
  if (cfg) {
    const signed = signS3V4Headers({
      method: 'HEAD',
      endpointSpec: cfg.internalEndpoint,
      key: cleanKey,
      payloadHash: EMPTY_SHA256,
      cfg,
    })
    const res = await fetch(signed.url, {
      method: 'HEAD',
      headers: signed.headers,
      signal: AbortSignal.timeout(15000),
    })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`TOS HEAD 失败（HTTP ${res.status}）`)
    return {
      size: Number(res.headers.get('content-length') || 0),
      contentType: res.headers.get('content-type') || inferMimeFromKey(cleanKey),
      etag: res.headers.get('etag') || '',
      lastModified: res.headers.get('last-modified') || '',
    }
  }

  const target = join(resolveDataDirectory(customDir), cleanKey)
  try {
    const info = await stat(target)
    if (!info.isFile()) return null
    return {
      size: info.size,
      contentType: inferMimeFromKey(cleanKey),
      etag: `"local-${info.size}-${Math.floor(info.mtimeMs)}"`,
      lastModified: info.mtime.toUTCString(),
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim())
  if (!m || (!m[1] && !m[2])) return { invalid: true }
  const start = m[1] ? Number(m[1]) : Math.max(0, totalSize - Number(m[2]))
  const end = m[1] && m[2] ? Math.min(totalSize - 1, Number(m[2])) : totalSize - 1
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalSize || (!m[1] && Number(m[2]) === 0)) {
    return { invalid: true }
  }
  return { start, end }
}

export async function getObjectStream(key, { range = '', signal, customDir } = {}) {
  const cleanKey = normalizeObjectKey(key)
  const cfg = tosConfig()
  if (cfg) {
    const headers = range ? { Range: range } : {}
    const signed = signS3V4Headers({
      method: 'GET',
      endpointSpec: cfg.internalEndpoint,
      key: cleanKey,
      headers,
      payloadHash: EMPTY_SHA256,
      cfg,
    })
    const res = await fetch(signed.url, {
      method: 'GET',
      headers: signed.headers,
      signal,
    })
    if (res.status === 404) return null
    if (res.status === 416) {
      return {
        status: 416,
        headers: res.headers,
        contentRange: res.headers.get('content-range') || '',
        stream: null,
      }
    }
    if (!res.ok && res.status !== 206) {
      throw new Error(`TOS 读取失败（HTTP ${res.status}）`)
    }
    return {
      status: res.status,
      stream: res.body ? Readable.fromWeb(res.body) : Readable.from([]),
      webStream: res.body,
      headers: res.headers,
      contentType: res.headers.get('content-type') || inferMimeFromKey(cleanKey),
      contentLength: Number(res.headers.get('content-length') || 0),
      contentRange: res.headers.get('content-range') || '',
      etag: res.headers.get('etag') || '',
    }
  }

  const target = join(resolveDataDirectory(customDir), cleanKey)
  let info
  try {
    info = await stat(target)
    if (!info.isFile()) return null
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }

  const parsedRange = parseByteRange(range, info.size)
  if (parsedRange?.invalid) {
    return {
      status: 416,
      contentRange: `bytes */${info.size}`,
      size: info.size,
      stream: null,
    }
  }

  const start = parsedRange ? parsedRange.start : 0
  const end = parsedRange ? parsedRange.end : Math.max(0, info.size - 1)
  const length = info.size === 0 ? 0 : end - start + 1
  const stream = info.size === 0 ? Readable.from([]) : createReadStream(target, { start, end })
  if (signal) {
    const onAbort = () => stream.destroy(signal.reason || new Error('Aborted'))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const contentRange = parsedRange ? `bytes ${start}-${end}/${info.size}` : ''
  const headersMap = new Headers({
    'content-type': inferMimeFromKey(cleanKey),
    'content-length': String(length),
    'accept-ranges': 'bytes',
    ...(contentRange ? { 'content-range': contentRange } : {}),
  })
  return {
    status: parsedRange ? 206 : 200,
    stream,
    headers: headersMap,
    size: info.size,
    contentType: inferMimeFromKey(cleanKey),
    contentLength: length,
    contentRange,
    etag: `"local-${info.size}-${Math.floor(info.mtimeMs)}"`,
  }
}

export async function getObjectBuffer(key, { customDir } = {}) {
  const cleanKey = normalizeObjectKey(key)
  if (!isTosEnabled()) {
    try {
      return await readFile(join(resolveDataDirectory(customDir), cleanKey))
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
  }
  const res = await getObjectStream(cleanKey, { customDir })
  if (!res?.stream) return null
  const chunks = []
  for await (const chunk of res.stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

export async function downloadObjectToFile(key, destFilePath, { signal, customDir } = {}) {
  const res = await getObjectStream(key, { signal, customDir })
  if (!res?.stream) return false
  await mkdir(dirname(destFilePath), { recursive: true, mode: 0o700 })
  await pipeline(res.stream, createWriteStream(destFilePath, { mode: 0o600 }))
  return true
}

export async function uploadFileToObject(key, srcFilePath, contentType = '', { timeoutMs = 600000, customDir } = {}) {
  const info = await stat(srcFilePath)
  const cleanKey = normalizeObjectKey(key)
  const cfg = tosConfig()
  if (!cfg) {
    const target = join(resolveDataDirectory(customDir), cleanKey)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    if (srcFilePath !== target) {
      const temp = `${target}.${randomUUID()}.tmp`
      await copyFile(srcFilePath, temp)
      await rename(temp, target)
    }
    return { key: cleanKey, size: info.size }
  }

  const resolvedType = contentType || inferMimeFromKey(cleanKey)
  const signed = signS3V4Headers({
    method: 'PUT',
    endpointSpec: cfg.internalEndpoint,
    key: cleanKey,
    headers: {
      'Content-Type': resolvedType,
      'Content-Length': String(info.size),
    },
    payloadHash: 'UNSIGNED-PAYLOAD',
    cfg,
  })
  const res = await fetch(signed.url, {
    method: 'PUT',
    headers: signed.headers,
    body: createReadStream(srcFilePath),
    duplex: 'half',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) {
    throw new Error(`TOS 文件流上传失败（HTTP ${res.status}）`)
  }
  return { key: cleanKey, size: info.size, etag: res.headers.get('etag') || '' }
}

export async function copyObject(sourceKey, destKey, { deleteSource = false, customDir } = {}) {
  const srcClean = normalizeObjectKey(sourceKey)
  const dstClean = normalizeObjectKey(destKey)
  if (srcClean === dstClean) return { key: dstClean }

  const cfg = tosConfig()
  if (cfg) {
    const copySource = `/${encodeRfc3986(cfg.bucket)}/${encodeS3Path(srcClean)}`
    const signed = signS3V4Headers({
      method: 'PUT',
      endpointSpec: cfg.internalEndpoint,
      key: dstClean,
      headers: {
        'x-amz-copy-source': copySource,
      },
      payloadHash: EMPTY_SHA256,
      cfg,
    })
    const res = await fetch(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      signal: AbortSignal.timeout(30000),
    })
    const xml = await res.text()
    if (!res.ok || /<Error>/i.test(xml)) {
      throw new Error(`TOS 复制对象失败（HTTP ${res.status}）`)
    }
    if (deleteSource) {
      await deleteObjects([srcClean])
    }
    return { key: dstClean, etag: extractXmlTag(xml, 'ETag') }
  }

  const baseDir = resolveDataDirectory(customDir)
  const srcPath = join(baseDir, srcClean)
  const dstPath = join(baseDir, dstClean)
  await mkdir(dirname(dstPath), { recursive: true, mode: 0o700 })
  if (deleteSource) {
    await rename(srcPath, dstPath)
  } else {
    await copyFile(srcPath, dstPath)
  }
  return { key: dstClean }
}

export async function deleteObjects(keys, customDirOrOptions) {
  const opts = (customDirOrOptions && typeof customDirOrOptions === 'object')
    ? customDirOrOptions
    : { customDir: customDirOrOptions, returnDetailed: false }
  const customDir = opts.customDir
  const returnDetailed = Boolean(opts.returnDetailed)
  const list = [...new Set((Array.isArray(keys) ? keys : [keys]).filter(Boolean).map(k => normalizeObjectKey(k)))]
  if (!list.length) return returnDetailed ? { deletedKeys: [], failed: [] } : 0

  const cfg = tosConfig()
  if (cfg) {
    const deletedKeys = []
    const failed = []
    const concurrency = 8
    for (let i = 0; i < list.length; i += concurrency) {
      const batch = list.slice(i, i + concurrency)
      await Promise.all(batch.map(async cleanKey => {
        try {
          const signed = signS3V4Headers({
            method: 'DELETE',
            endpointSpec: cfg.internalEndpoint,
            key: cleanKey,
            payloadHash: EMPTY_SHA256,
            cfg,
          })
          const res = await fetch(signed.url, {
            method: 'DELETE',
            headers: signed.headers,
            signal: AbortSignal.timeout(15000),
          })
          if (!res.ok && res.status !== 404 && res.status !== 204) {
            failed.push({ key: cleanKey, message: `${cleanKey}(HTTP ${res.status})` })
          } else {
            deletedKeys.push(cleanKey)
          }
        } catch (error) {
          failed.push({ key: cleanKey, message: `${cleanKey}(${error?.message || 'network'})` })
        }
      }))
    }
    if (returnDetailed) {
      return { deletedKeys, failed }
    }
    if (failed.length) {
      throw new Error(`TOS 删除对象失败：${failed.map(f => f.message).join(', ')}`)
    }
    return deletedKeys.length
  }

  const baseDir = resolveDataDirectory(customDir)
  const deletedKeys = []
  const failed = []
  await Promise.all(list.map(async cleanKey => {
    try {
      await rm(join(baseDir, cleanKey), { force: true })
      deletedKeys.push(cleanKey)
    } catch (err) {
      if (returnDetailed) {
        failed.push({ key: cleanKey, message: `${cleanKey}(${err?.message || 'rm_failed'})` })
      }
    }
  }))
  if (returnDetailed) {
    return { deletedKeys, failed }
  }
  return list.length
}

async function walkLocalPrefix(baseDir, currentDir, prefix, out, maxKeys) {
  if (out.length >= maxKeys) return
  let entries
  try {
    entries = await readdir(currentDir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (out.length >= maxKeys) return
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      await walkLocalPrefix(baseDir, full, prefix, out, maxKeys)
    } else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
      const rel = relative(baseDir, full).split('\\').join('/')
      if (!prefix || rel.startsWith(prefix)) {
        const info = await stat(full).catch(() => null)
        if (info) {
          out.push({ key: rel, size: info.size, lastModified: info.mtime.toISOString() })
        }
      }
    }
  }
}

function isLegalXml10CodePoint(cp) {
  return Number.isInteger(cp) && (
    cp === 0x09 ||
    cp === 0x0A ||
    cp === 0x0D ||
    (cp >= 0x20 && cp <= 0xD7FF) ||
    (cp >= 0xE000 && cp <= 0xFFFD) ||
    (cp >= 0x10000 && cp <= 0x10FFFF)
  )
}

function decodeBasicXmlEntities(str = '') {
  return String(str).replace(/&(?:(lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-fA-F]+));/g, (full, named, dec, hex) => {
    if (named === 'lt') return '<'
    if (named === 'gt') return '>'
    if (named === 'quot') return '"'
    if (named === 'apos') return "'"
    if (named === 'amp') return '&'
    const cp = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16)
    return isLegalXml10CodePoint(cp) ? String.fromCodePoint(cp) : full
  })
}

function hasValidXmlEntities(str = '') {
  if (typeof str !== 'string') return false
  if (str.includes('<') || str.includes(']]>')) return false
  let idx = 0
  while (idx < str.length) {
    const amp = str.indexOf('&', idx)
    if (amp < 0) break
    const rest = str.slice(amp)
    const m = rest.match(/^&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-fA-F]+));/)
    if (!m) return false
    if (m[2] !== undefined) {
      const sigDec = m[2].replace(/^0+/, '') || '0'
      if (sigDec.length > 7) return false
      const cp = Number.parseInt(sigDec, 10)
      if (!isLegalXml10CodePoint(cp)) return false
    } else if (m[3] !== undefined) {
      const sigHex = m[3].replace(/^0+/, '') || '0'
      if (sigHex.length > 6) return false
      const cp = Number.parseInt(sigHex, 16)
      if (!isLegalXml10CodePoint(cp)) return false
    }
    idx = amp + m[0].length
  }
  return true
}

function findTagCloseQuoteAware(xml, startIdx) {
  let quote = ''
  for (let i = startIdx; i < xml.length; i++) {
    const ch = xml[i]
    if (quote) {
      if (ch === quote) quote = ''
      else if (ch === '<') return -1
    } else {
      if (ch === '"' || ch === "'") quote = ch
      else if (ch === '<') return -1
      else if (ch === '>') return i
    }
  }
  return -1
}

function validateXmlAttributesSegment(attrSegment) {
  if (attrSegment === '') return true
  if (!/^[\s]/.test(attrSegment)) return false
  const seen = new Set()
  let pos = 0
  let prevEnd = 0
  const n = attrSegment.length
  while (pos < n) {
    const wsStart = pos
    while (pos < n && /\s/.test(attrSegment[pos])) pos++
    if (pos >= n) break
    if (pos === wsStart && prevEnd > 0) return false
    const nameMatch = attrSegment.slice(pos).match(/^([A-Za-z_][A-Za-z0-9._:-]*)/)
    if (!nameMatch) return false
    const attrName = nameMatch[1]
    if (seen.has(attrName)) return false
    seen.add(attrName)
    pos += attrName.length
    while (pos < n && /\s/.test(attrSegment[pos])) pos++
    if (pos >= n || attrSegment[pos] !== '=') return false
    pos++
    while (pos < n && /\s/.test(attrSegment[pos])) pos++
    if (pos >= n || (attrSegment[pos] !== '"' && attrSegment[pos] !== "'")) return false
    const q = attrSegment[pos]
    const closeQ = attrSegment.indexOf(q, pos + 1)
    if (closeQ < 0) return false
    const attrVal = attrSegment.slice(pos + 1, closeQ)
    if (!hasValidXmlEntities(attrVal)) return false
    prevEnd = closeQ + 1
    pos = prevEnd
  }
  return true
}

export function parseStrictListBucketXml(rawXml) {
  if (typeof rawXml !== 'string') return { valid: false, reason: 'not_string' }
  const cleanedRaw = rawXml.replace(/^\uFEFF/, '')
  for (const ch of cleanedRaw) {
    if (!isLegalXml10CodePoint(ch.codePointAt(0))) {
      return { valid: false, reason: 'illegal_xml_char' }
    }
  }
  let xml = cleanedRaw.trim()
  if (xml.startsWith('<?xml')) {
    const gt = findTagCloseQuoteAware(xml, 5)
    if (gt < 6 || xml[gt - 1] !== '?') return { valid: false, reason: 'unclosed_xml_decl' }
    const declAttrs = xml.slice(5, gt - 1)
    if (!validateXmlAttributesSegment(declAttrs)) return { valid: false, reason: 'invalid_xml_decl_attrs' }
    xml = xml.slice(gt + 1).trim()
  }
  if (!xml.startsWith('<ListBucketResult') || !xml.endsWith('</ListBucketResult>')) {
    return { valid: false, reason: 'missing_root_bounds' }
  }

  const stack = []
  let rootNode = null
  let rootCount = 0
  let cursor = 0
  const len = xml.length

  while (cursor < len) {
    const lt = xml.indexOf('<', cursor)
    if (lt < 0) {
      if (xml.slice(cursor).trim() !== '') return { valid: false, reason: 'trailing_text' }
      break
    }
    const textChunk = xml.slice(cursor, lt)
    if (stack.length === 0) {
      if (textChunk.trim() !== '') return { valid: false, reason: 'outside_root_text' }
    } else {
      if (!hasValidXmlEntities(textChunk)) return { valid: false, reason: 'invalid_text_entities' }
      stack[stack.length - 1].text += textChunk
    }

    if (xml.startsWith('<!--', lt)) {
      const cEnd = xml.indexOf('-->', lt + 4)
      if (cEnd < 0 || xml.slice(lt + 4, cEnd).includes('--')) return { valid: false, reason: 'unclosed_or_invalid_comment' }
      cursor = cEnd + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      if (stack.length === 0) return { valid: false, reason: 'cdata_outside_root' }
      const cdEnd = xml.indexOf(']]>', lt + 9)
      if (cdEnd < 0) return { valid: false, reason: 'unclosed_cdata' }
      stack[stack.length - 1].text += xml.slice(lt + 9, cdEnd)
      cursor = cdEnd + 3
      continue
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      return { valid: false, reason: 'unexpected_pi_or_dtd' }
    }

    const gt = findTagCloseQuoteAware(xml, lt + 1)
    if (gt < 0) return { valid: false, reason: 'unclosed_tag' }
    const rawTag = xml.slice(lt + 1, gt).trim()
    if (!rawTag) return { valid: false, reason: 'malformed_tag' }

    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim()
      if (!/^[A-Za-z_][A-Za-z0-9._:-]*$/.test(closeName) || stack.length === 0) {
        return { valid: false, reason: 'unexpected_close_tag' }
      }
      const popped = stack.pop()
      if (popped.name !== closeName) {
        return { valid: false, reason: 'mismatched_close_tag' }
      }
      if (stack.length === 0) {
        rootNode = popped
      }
    } else {
      const isSelfClosing = rawTag.endsWith('/')
      const body = isSelfClosing ? rawTag.slice(0, -1) : rawTag
      const nameMatch = body.match(/^([A-Za-z_][A-Za-z0-9._:-]*)([\s\S]*)$/)
      if (!nameMatch) return { valid: false, reason: 'invalid_open_tag' }
      const tagName = nameMatch[1]
      const attrPart = nameMatch[2] || ''
      if (!validateXmlAttributesSegment(attrPart)) {
        return { valid: false, reason: 'invalid_tag_attributes' }
      }
      const node = { name: tagName, text: '', children: [] }
      if (stack.length === 0) {
        rootCount++
        if (rootCount > 1 || tagName !== 'ListBucketResult') {
          return { valid: false, reason: 'invalid_root_element' }
        }
      } else {
        stack[stack.length - 1].children.push(node)
      }
      if (isSelfClosing) {
        if (stack.length === 0) rootNode = node
      } else {
        stack.push(node)
      }
    }
    cursor = gt + 1
  }

  if (stack.length !== 0 || !rootNode || rootCount !== 1 || rootNode.name !== 'ListBucketResult') {
    return { valid: false, reason: 'unclosed_elements' }
  }

  const getChildVal = (parent, childName) => {
    const found = parent.children.filter(c => c.name === childName)
    if (found.length === 0) return undefined
    if (found.length > 1) return null
    if (found[0].children.length > 0) return null
    return decodeBasicXmlEntities(found[0].text)
  }

  const rawTrunc = getChildVal(rootNode, 'IsTruncated')
  if (rawTrunc !== 'true' && rawTrunc !== 'false') {
    return { valid: false, reason: 'missing_or_invalid_is_truncated' }
  }
  const isTruncated = rawTrunc === 'true'
  const nextTokenRaw = getChildVal(rootNode, 'NextContinuationToken')
  if (nextTokenRaw === null) return { valid: false, reason: 'duplicate_continuation_token' }
  const nextContinuationToken = (nextTokenRaw || '').trim()
  if (isTruncated && !nextContinuationToken) {
    return { valid: false, reason: 'truncated_without_token' }
  }

  const keyCountRaw = getChildVal(rootNode, 'KeyCount')
  if (keyCountRaw === null || (keyCountRaw !== undefined && !/^\d+$/.test(keyCountRaw.trim()))) {
    return { valid: false, reason: 'invalid_key_count' }
  }

  const items = []
  let commonPrefixesCount = 0
  for (const child of rootNode.children) {
    if (child.name === 'CommonPrefixes') {
      commonPrefixesCount++
      continue
    }
    if (child.name !== 'Contents') continue
    const keyVal = getChildVal(child, 'Key')
    const sizeVal = getChildVal(child, 'Size')
    const modVal = getChildVal(child, 'LastModified')
    if (!keyVal || sizeVal === undefined || sizeVal === null || !/^\d+$/.test(sizeVal.trim()) || modVal === null) {
      return { valid: false, reason: 'incomplete_contents_entry' }
    }
    items.push({
      key: keyVal,
      size: Number(sizeVal.trim()),
      lastModified: (modVal || '').trim(),
    })
  }

  if (keyCountRaw !== undefined && Number(keyCountRaw.trim()) !== (items.length + commonPrefixesCount)) {
    return { valid: false, reason: 'key_count_mismatch' }
  }

  return {
    valid: true,
    isTruncated,
    nextContinuationToken,
    items,
  }
}

export async function listObjects(prefix = '', { maxKeys = 1000, customDir } = {}) {
  const cleanPrefix = prefix ? String(prefix).replace(/\\/g, '/').replace(/^\/+/, '') : ''
  const cfg = tosConfig()
  if (cfg) {
    const out = []
    let continuationToken = ''
    while (out.length < maxKeys) {
      const pageMax = Math.min(1000, maxKeys - out.length)
      const query = [
        ['list-type', '2'],
        ['max-keys', String(pageMax)],
      ]
      if (cleanPrefix) query.push(['prefix', cleanPrefix])
      if (continuationToken) query.push(['continuation-token', continuationToken])

      const signed = signS3V4Headers({
        method: 'GET',
        endpointSpec: cfg.internalEndpoint,
        key: '',
        query,
        payloadHash: EMPTY_SHA256,
        cfg,
      })
      const res = await fetch(signed.url, {
        method: 'GET',
        headers: signed.headers,
        signal: AbortSignal.timeout(20000),
      })
      if (!res.ok) throw new Error(`TOS 列举对象失败（HTTP ${res.status}）`)
      const xml = await res.text()
      const parsed = parseStrictListBucketXml(xml)
      if (!parsed.valid) {
        throw new Error(`TOS 列举对象返回残缺或非法 XML（${parsed.reason}）`)
      }
      for (const item of parsed.items) {
        if (out.length >= maxKeys) break
        out.push(item)
      }
      if (!parsed.isTruncated) break
      continuationToken = parsed.nextContinuationToken
      if (!continuationToken) break
    }
    return out
  }

  const baseDir = resolveDataDirectory(customDir)
  const slashIdx = cleanPrefix.lastIndexOf('/')
  const startSubdir = slashIdx > 0 ? join(baseDir, cleanPrefix.slice(0, slashIdx)) : baseDir
  const out = []
  await walkLocalPrefix(baseDir, startSubdir, cleanPrefix, out, maxKeys)
  return out
}

export async function listAllObjects(prefix = '', { pageSize = 1000, safetyCap = 50_000, customDir } = {}) {
  const cleanPrefix = prefix ? String(prefix).replace(/\\/g, '/').replace(/^\/+/, '') : ''
  const cfg = tosConfig()
  if (cfg) {
    const out = []
    const seenTokens = new Set()
    let continuationToken = ''
    let complete = true
    const effPageSize = Math.max(1, Math.min(1000, Number(pageSize) || 1000))
    while (true) {
      if (out.length >= safetyCap) {
        complete = false
        break
      }
      const query = [
        ['list-type', '2'],
        ['max-keys', String(Math.min(effPageSize, safetyCap - out.length))],
      ]
      if (cleanPrefix) query.push(['prefix', cleanPrefix])
      if (continuationToken) query.push(['continuation-token', continuationToken])

      const signed = signS3V4Headers({
        method: 'GET',
        endpointSpec: cfg.internalEndpoint,
        key: '',
        query,
        payloadHash: EMPTY_SHA256,
        cfg,
      })
      const res = await fetch(signed.url, {
        method: 'GET',
        headers: signed.headers,
        signal: AbortSignal.timeout(20000),
      })
      if (!res.ok) throw new Error(`TOS 列举对象失败（HTTP ${res.status}）`)
      const xml = await res.text()
      const parsed = parseStrictListBucketXml(xml)
      if (!parsed.valid) {
        complete = false
        break
      }
      const pageCount = parsed.items.length
      for (const item of parsed.items) {
        out.push(item)
      }
      if (!parsed.isTruncated) {
        complete = true
        break
      }
      const nextToken = parsed.nextContinuationToken
      if (!nextToken || seenTokens.has(nextToken) || pageCount === 0) {
        complete = false
        break
      }
      seenTokens.add(nextToken)
      continuationToken = nextToken
    }
    return { items: out, complete }
  }

  const baseDir = resolveDataDirectory(customDir)
  const slashIdx = cleanPrefix.lastIndexOf('/')
  const startSubdir = slashIdx > 0 ? join(baseDir, cleanPrefix.slice(0, slashIdx)) : baseDir
  const out = []
  await walkLocalPrefix(baseDir, startSubdir, cleanPrefix, out, safetyCap + 1)
  if (out.length > safetyCap) {
    return { items: out.slice(0, safetyCap), complete: false }
  }
  return { items: out, complete: true }
}

export const tosStorageAdapter = {
  isEnabled: isTosEnabled,
  putObject: (key, body, contentType) => putObject(key, body, contentType),
  headObject: key => headObject(key),
  getObjectStream: (key, opts) => getObjectStream(key, opts),
  deleteObjects: keys => deleteObjects(keys),
  listObjects: (prefix, opts) => listObjects(prefix, opts),
}
