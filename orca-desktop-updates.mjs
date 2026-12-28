import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { resolveDataDirectory } from './db.mjs'
import {
  abortMultipartUpload,
  completeMultipartUpload,
  deleteObjects,
  headObject,
  initiateMultipartUpload,
  isTosEnabled,
  listAllObjects,
  presignGetUrl,
  presignUploadPartUrl,
} from './volc-tos.mjs'

const VALID_ARCH_RE = /^(arm64|x64)$/
const VALID_VER_RE = /^\d+\.\d+\.\d+$/
const VALID_SHA256_RE = /^[a-f0-9]{64}$/i
const MIN_PACKAGE_BYTES = 1024 // 允许单元测试使用小体积模拟包；真实打包脚本另行校验 >100MB
const MAX_PACKAGE_BYTES = 1500 * 1024 * 1024
const DEFAULT_PART_SIZE = 16 * 1024 * 1024
const KEEP_RECENT_RELEASES = 2

const localUploadSessions = new Map()

function releasesRootDir(customDataDir) {
  return join(resolveDataDirectory(customDataDir), 'orca-desktop-releases')
}

function manifestPathForArch(arch, customDataDir) {
  return join(releasesRootDir(customDataDir), `latest-${arch}.json`)
}

export function parseSemverTuple(ver) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(ver || '').trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

export function compareReleaseVersion(verA, patchA = 0, verB, patchB = 0) {
  const a = parseSemverTuple(verA)
  const b = parseSemverTuple(verB)
  if (!a && !b) return 0
  if (a && !b) return 1
  if (!a && b) return -1
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1
  }
  const pa = Number.isFinite(Number(patchA)) ? Number(patchA) : 0
  const pb = Number.isFinite(Number(patchB)) ? Number(patchB) : 0
  if (pa === pb) return 0
  return pa > pb ? 1 : -1
}

export async function readLatestDesktopRelease(arch = 'arm64', customDataDir) {
  const cleanArch = VALID_ARCH_RE.test(arch) ? arch : 'arm64'
  try {
    const raw = await readFile(manifestPathForArch(cleanArch, customDataDir), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || !VALID_VER_RE.test(String(parsed.version || ''))) return null
    return parsed
  } catch {
    return null
  }
}

export async function buildDesktopReleaseFeedPayload({
  arch = 'arm64',
  currentVersion = '',
  currentPatch = 0,
  origin = '',
  customDataDir,
} = {}) {
  const cleanArch = VALID_ARCH_RE.test(arch) ? arch : 'arm64'
  const latest = await readLatestDesktopRelease(cleanArch, customDataDir)
  if (!latest) {
    return { ok: true, hasUpdate: false, latest: null }
  }
  const hasCur = Boolean(parseSemverTuple(currentVersion))
  const cmp = hasCur
    ? compareReleaseVersion(latest.version, latest.patchRevision || 1, currentVersion, Number(currentPatch) || 0)
    : 1
  const hasUpdate = cmp > 0

  const baseOrigin = String(origin || '').replace(/\/+$/, '')
  const fallbackDownloadUrl = `${baseOrigin}/api/orca-desktop-release/download?arch=${encodeURIComponent(cleanArch)}&v=${encodeURIComponent(`${latest.version}-r${latest.patchRevision || 1}`)}`
  let downloadUrl = fallbackDownloadUrl
  if (latest.storage === 'tos' && latest.tosKey && isTosEnabled()) {
    try {
      downloadUrl = presignGetUrl(latest.tosKey, {
        expiresIn: 7200,
        responseContentType: 'application/zip',
      })
    } catch {
      downloadUrl = fallbackDownloadUrl
    }
  }

  // 若仅修订号升级（同官方底版），展示带修订后缀的版本号以便客户端原生通知卡片识别为新版本
  const sameBaseAsCurrent = hasCur && compareReleaseVersion(latest.version, 0, currentVersion, 0) === 0
  const displayVersion = (sameBaseAsCurrent && hasUpdate)
    ? `${latest.version}.${latest.patchRevision || 1}`
    : latest.version

  return {
    ok: true,
    hasUpdate,
    latest: {
      version: displayVersion,
      orcaVersion: latest.version,
      patchRevision: latest.patchRevision || 1,
      arch: cleanArch,
      size: latest.size,
      sha256: latest.sha256,
      publishedAt: latest.publishedAt,
      releaseUrl: latest.releaseUrl || 'https://orca.dev/changelog',
      notes: latest.notes || `已同步官方 ${latest.version} 更新，保留向量森林工作台全部功能与专属图标`,
      downloadUrl,
      fallbackDownloadUrl: `${fallbackDownloadUrl}&proxy=1`,
    },
  }
}

export async function serveDesktopReleaseDownload(request, response, url, customDataDir) {
  const archParam = url.searchParams.get('arch') || 'arm64'
  const cleanArch = VALID_ARCH_RE.test(archParam) ? archParam : 'arm64'
  const forceProxy = url.searchParams.get('proxy') === '1'
  const latest = await readLatestDesktopRelease(cleanArch, customDataDir)
  if (!latest) {
    response.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: '暂无已发布的桌面客户端更新包' }))
    return
  }

  if (latest.storage === 'tos' && latest.tosKey && isTosEnabled() && !forceProxy) {
    const signedUrl = presignGetUrl(latest.tosKey, {
      expiresIn: 7200,
      responseContentType: 'application/zip',
    })
    response.writeHead(302, {
      Location: signedUrl,
      'Cache-Control': 'no-store',
    })
    response.end()
    return
  }

  if (latest.storage === 'tos' && latest.tosKey && isTosEnabled() && forceProxy) {
    const signedUrl = presignGetUrl(latest.tosKey, { expiresIn: 7200 })
    const upstream = await fetch(signedUrl, {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: request.headers.range ? { Range: request.headers.range } : {},
    })
    const headers = {
      'Content-Type': 'application/zip',
      'Cache-Control': 'no-store',
    }
    const cl = upstream.headers.get('content-length')
    const cr = upstream.headers.get('content-range')
    if (cl) headers['Content-Length'] = cl
    if (cr) headers['Content-Range'] = cr
    response.writeHead(upstream.status, headers)
    if (request.method === 'HEAD' || !upstream.body) {
      response.end()
      return
    }
    for await (const chunk of upstream.body) {
      response.write(chunk)
    }
    response.end()
    return
  }

  const pkgPath = join(releasesRootDir(customDataDir), 'packages', String(latest.localFile || ''))
  let fileStat
  try {
    fileStat = await stat(pkgPath)
    if (!fileStat.isFile()) throw new Error('NOT_FILE')
  } catch {
    response.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: '本地更新包文件不存在' }))
    return
  }

  const total = fileStat.size
  const rangeHeader = String(request.headers.range || '').trim()
  const baseHeaders = {
    'Content-Type': 'application/zip',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    ETag: `"${latest.sha256}"`,
    'Content-Disposition': `attachment; filename="vector-forest-orca-${latest.version}-${cleanArch}.zip"`,
  }

  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader)
    if (m) {
      const start = m[1] ? Number(m[1]) : 0
      const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1
      if (start >= 0 && start <= end && start < total) {
        response.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': end - start + 1,
        })
        if (request.method === 'HEAD') return response.end()
        await pipeline(createReadStream(pkgPath, { start, end }), response)
        return
      }
    }
  }

  response.writeHead(200, {
    ...baseHeaders,
    'Content-Length': total,
  })
  if (request.method === 'HEAD') return response.end()
  await pipeline(createReadStream(pkgPath), response)
}

export async function initDesktopReleaseUpload(input = {}, customDataDir) {
  const version = String(input.version || '').trim()
  const patchRevision = Math.max(1, Math.trunc(Number(input.patchRevision) || 1))
  const arch = VALID_ARCH_RE.test(String(input.arch || 'arm64')) ? String(input.arch || 'arm64') : 'arm64'
  const size = Math.trunc(Number(input.size) || 0)
  const sha256 = String(input.sha256 || '').trim().toLowerCase()
  const notes = String(input.notes || '').trim().slice(0, 1000)
  const releaseUrl = String(input.releaseUrl || 'https://orca.dev/changelog').trim().slice(0, 500)
  const requestedPartSize = Math.trunc(Number(input.partSize) || DEFAULT_PART_SIZE)
  const partSize = Math.max(5 * 1024 * 1024, Math.min(64 * 1024 * 1024, requestedPartSize))

  if (!VALID_VER_RE.test(version)) {
    throw Object.assign(new Error('无效的客户端版本号格式'), { status: 400 })
  }
  if (!VALID_SHA256_RE.test(sha256)) {
    throw Object.assign(new Error('无效的更新包 SHA-256 校验值'), { status: 400 })
  }
  if (size < MIN_PACKAGE_BYTES || size > MAX_PACKAGE_BYTES) {
    throw Object.assign(new Error('更新包文件大小超出合理范围'), { status: 400 })
  }

  const partCount = Math.max(1, Math.ceil(size / partSize))
  if (partCount > 500) {
    throw Object.assign(new Error('分片数量过多'), { status: 400 })
  }

  if (isTosEnabled()) {
    const tosKey = `orca-desktop-releases/${arch}/${version}-r${patchRevision}/vf-orca-${version}-${arch}-mac.zip`
    const { uploadId } = await initiateMultipartUpload(tosKey, 'application/zip')
    const partUrls = []
    for (let partNumber = 1; partNumber <= partCount; partNumber++) {
      partUrls.push({
        partNumber,
        url: presignUploadPartUrl(tosKey, { uploadId, partNumber, expiresIn: 7200 }),
      })
    }
    return {
      ok: true,
      mode: 'tos-multipart',
      uploadId,
      tosKey,
      version,
      patchRevision,
      arch,
      size,
      sha256,
      notes,
      releaseUrl,
      partSize,
      partCount,
      partUrls,
    }
  }

  const uploadId = `local-${randomUUID()}`
  const stageDir = join(releasesRootDir(customDataDir), 'staging', uploadId)
  await mkdir(stageDir, { recursive: true })
  localUploadSessions.set(uploadId, {
    uploadId,
    stageDir,
    version,
    patchRevision,
    arch,
    size,
    sha256,
    notes,
    releaseUrl,
    partCount,
    createdAt: Date.now(),
  })
  return {
    ok: true,
    mode: 'local-parts',
    uploadId,
    version,
    patchRevision,
    arch,
    size,
    sha256,
    notes,
    releaseUrl,
    partSize,
    partCount,
  }
}

export async function receiveLocalDesktopReleasePart(request, url) {
  const uploadId = String(url.searchParams.get('uploadId') || '').trim()
  const partNumber = Math.trunc(Number(url.searchParams.get('partNumber') || 0))
  const sess = localUploadSessions.get(uploadId)
  if (!sess) {
    throw Object.assign(new Error('上传会话不存在或已过期'), { status: 404 })
  }
  if (partNumber < 1 || partNumber > sess.partCount) {
    throw Object.assign(new Error('分片序号无效'), { status: 400 })
  }
  const partPath = join(sess.stageDir, `part-${String(partNumber).padStart(5, '0')}`)
  const hasher = createHash('md5')
  let bytes = 0
  const ws = createWriteStream(partPath)
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > MAX_PACKAGE_BYTES) {
      ws.destroy()
      throw Object.assign(new Error('单个分片体积超限'), { status: 413 })
    }
    hasher.update(chunk)
    if (!ws.write(chunk)) {
      await new Promise(resolve => ws.once('drain', resolve))
    }
  }
  await new Promise((resolve, reject) => {
    ws.end(err => (err ? reject(err) : resolve()))
  })
  return { ok: true, partNumber, size: bytes, etag: `"${hasher.digest('hex')}"` }
}

async function pruneOldReleases(arch, keepTosKey, keepLocalFile, customDataDir) {
  const rootDir = releasesRootDir(customDataDir)
  if (isTosEnabled() && keepTosKey) {
    try {
      const prefix = `orca-desktop-releases/${arch}/`
      const objects = await listAllObjects(prefix)
      const byReleaseDir = new Map()
      for (const obj of objects) {
        const key = String(obj.key || '')
        if (!key.startsWith(prefix)) continue
        const rel = key.slice(prefix.length)
        const dirSeg = rel.split('/')[0]
        if (!dirSeg) continue
        const prev = byReleaseDir.get(dirSeg) || { keys: [], latestTime: 0 }
        prev.keys.push(key)
        const ts = Date.parse(obj.lastModified || '') || 0
        if (ts > prev.latestTime) prev.latestTime = ts
        byReleaseDir.set(dirSeg, prev)
      }
      const keepDir = keepTosKey.slice(prefix.length).split('/')[0]
      const others = [...byReleaseDir.entries()]
        .filter(([dirSeg]) => dirSeg !== keepDir)
        .sort((a, b) => b[1].latestTime - a[1].latestTime)
      const toDelete = others.slice(Math.max(0, KEEP_RECENT_RELEASES - 1)).flatMap(([, info]) => info.keys)
      if (toDelete.length > 0) {
        await deleteObjects(toDelete)
      }
    } catch {}
  }

  try {
    const pkgDir = join(rootDir, 'packages')
    const names = await readdir(pkgDir)
    const archFiles = []
    for (const name of names) {
      if (!name.endsWith(`-${arch}-mac.zip`) || name === keepLocalFile) continue
      const st = await stat(join(pkgDir, name)).catch(() => null)
      if (st?.isFile()) archFiles.push({ name, mtimeMs: st.mtimeMs })
    }
    archFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const old of archFiles.slice(Math.max(0, KEEP_RECENT_RELEASES - 1))) {
      await rm(join(pkgDir, old.name), { force: true }).catch(() => {})
    }
  } catch {}
}

export async function completeDesktopReleaseUpload(input = {}, customDataDir) {
  const mode = String(input.mode || '').trim()
  const uploadId = String(input.uploadId || '').trim()
  const rootDir = releasesRootDir(customDataDir)
  await mkdir(rootDir, { recursive: true })

  let manifest
  if (mode === 'tos-multipart' && isTosEnabled()) {
    const version = String(input.version || '').trim()
    const patchRevision = Math.max(1, Math.trunc(Number(input.patchRevision) || 1))
    const arch = VALID_ARCH_RE.test(String(input.arch || 'arm64')) ? String(input.arch || 'arm64') : 'arm64'
    const size = Math.trunc(Number(input.size) || 0)
    const sha256 = String(input.sha256 || '').trim().toLowerCase()
    const tosKey = String(input.tosKey || '').trim()
    const expectedPrefix = `orca-desktop-releases/${arch}/${version}-r${patchRevision}/`
    if (!VALID_VER_RE.test(version) || !VALID_SHA256_RE.test(sha256) || !tosKey.startsWith(expectedPrefix)) {
      throw Object.assign(new Error('完成上传参数校验失败'), { status: 400 })
    }
    try {
      await completeMultipartUpload(tosKey, uploadId, input.parts || [])
      const meta = await headObject(tosKey)
      if (!meta || Number(meta.size) !== size) {
        throw Object.assign(new Error(`对象存储文件大小不匹配（期望 ${size}，实际 ${meta?.size ?? 'null'}）`), { status: 400 })
      }
    } catch (err) {
      await abortMultipartUpload(tosKey, uploadId).catch(() => {})
      throw err
    }
    manifest = {
      version,
      patchRevision,
      arch,
      size,
      sha256,
      storage: 'tos',
      tosKey,
      publishedAt: new Date().toISOString(),
      releaseUrl: String(input.releaseUrl || 'https://orca.dev/changelog').trim(),
      notes: String(input.notes || '').trim(),
    }
  } else {
    const sess = localUploadSessions.get(uploadId)
    if (!sess) {
      throw Object.assign(new Error('本地分片上传会话不存在或已过期'), { status: 404 })
    }
    localUploadSessions.delete(uploadId)
    const pkgDir = join(rootDir, 'packages')
    await mkdir(pkgDir, { recursive: true })
    const localFile = `vf-orca-${sess.version}-r${sess.patchRevision}-${sess.arch}-mac.zip`
    const tmpOut = join(pkgDir, `.tmp-${randomUUID()}.zip`)
    const finalOut = join(pkgDir, localFile)
    try {
      const hasher = createHash('sha256')
      let totalBytes = 0
      const ws = createWriteStream(tmpOut)
      for (let i = 1; i <= sess.partCount; i++) {
        const partPath = join(sess.stageDir, `part-${String(i).padStart(5, '0')}`)
        for await (const chunk of createReadStream(partPath)) {
          totalBytes += chunk.length
          hasher.update(chunk)
          if (!ws.write(chunk)) {
            await new Promise(resolve => ws.once('drain', resolve))
          }
        }
      }
      await new Promise((resolve, reject) => ws.end(err => (err ? reject(err) : resolve())))
      const actualSha = hasher.digest('hex').toLowerCase()
      if (totalBytes !== sess.size || actualSha !== sess.sha256) {
        await rm(tmpOut, { force: true }).catch(() => {})
        throw Object.assign(new Error(`更新包校验未通过（大小 ${totalBytes}/${sess.size}，哈希 ${actualSha.slice(0, 12)}/${sess.sha256.slice(0, 12)}）`), { status: 400 })
      }
      await rename(tmpOut, finalOut)
    } finally {
      await rm(sess.stageDir, { recursive: true, force: true }).catch(() => {})
    }
    manifest = {
      version: sess.version,
      patchRevision: sess.patchRevision,
      arch: sess.arch,
      size: sess.size,
      sha256: sess.sha256,
      storage: 'local',
      localFile,
      publishedAt: new Date().toISOString(),
      releaseUrl: sess.releaseUrl,
      notes: sess.notes,
    }
  }

  const manifestTarget = manifestPathForArch(manifest.arch, customDataDir)
  const manifestTmp = `${manifestTarget}.tmp-${randomUUID()}`
  await writeFile(manifestTmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  await rename(manifestTmp, manifestTarget)
  await pruneOldReleases(manifest.arch, manifest.tosKey || '', manifest.localFile || '', customDataDir)
  return { ok: true, release: manifest }
}
