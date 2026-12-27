import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { del, get, put } from '@vercel/blob'
import { generateImage } from 'ai'
import { cloud, directory, fail, getDataDirectory, readJson, storagePrefix, writeJson } from './storage.mjs'
import { getDb, removeMediaObjects, upsertMediaObject } from './db.mjs'
import {
  cleanHuangbaiWording, completeWorkbenchTextWithMeta, coverScriptLimit,
  extractJsonObject, resolveGeminiFallback, stripEmoji,
} from './content-sources.mjs'
import { coverCreative, coverStyleOptions } from './cover-creative.mjs'
import { checkLocalCli } from './local-cli.mjs'
import { getLibtvStatus, renderCoverWithLibtv } from './libtv.mjs'
import {
  copyObject,
  deleteObjects,
  getObjectBuffer,
  getObjectStream,
  headObject,
  isTosEnabled,
  putObject,
} from './volc-tos.mjs'

const rootDir = fileURLToPath(new URL('.', import.meta.url))
const bundledSkillDir = join(rootDir, 'skills', 'huangbai-cover')
const skillCache = new Map()

async function readSkillDoc(relPath) {
  if (skillCache.has(relPath)) return skillCache.get(relPath)
  const candidates = [
    join(bundledSkillDir, relPath),
    process.env.HOME ? join(process.env.HOME, '.gemini', 'skills', 'huangbai-cover-and-copy', relPath) : '',
    process.env.HOME ? join(process.env.HOME, '.codex', 'skills', 'tp-codex-cover-and-copy', relPath) : '',
  ].filter(Boolean)
  for (const file of candidates) {
    try {
      const content = await readFile(file, 'utf8')
      if (content.trim()) {
        skillCache.set(relPath, content.trim())
        return content.trim()
      }
    } catch {}
  }
  return ''
}

export const presetFaces = {
  portrait: { file: 'portrait.jpg', type: 'image/jpeg' },
  cutout: { file: 'cutout.png', type: 'image/png' },
  cartoon: { file: 'cartoon.jpg', type: 'image/jpeg' },
}

const faceSizeLimit = 4 * 1024 * 1024
const mime = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' }
const imagePattern = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+={0,2})$/
const sizeLimit = 12 * 1024 * 1024
const imagePath = id => storagePrefix + 'cover-images/' + id
const draftCoverKey = id => `${storagePrefix}covers/drafts/${id}`
export function coverFinalFolder(projectId = '', docKey = '') {
  const safe = raw => String(raw || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 72) || 'general'
  if (projectId && projectId !== 'general') return safe(projectId)
  if (typeof docKey === 'string' && docKey.startsWith('project:')) return safe(docKey.slice('project:'.length))
  if (typeof docKey === 'string' && docKey.startsWith('user:')) return 'user-' + safe(docKey.slice('user:'.length))
  return 'general'
}
export const finalCoverKey = (id, projectId = '', docKey = '') =>
  `${storagePrefix}covers/final/${coverFinalFolder(projectId, docKey)}/${id}`
const coverHistoryPath = () => storagePrefix + 'cover-history.json'

function findTrackedCoverKeys(id) {
  try {
    const db = getDb()
    const rows = db.prepare(`
      SELECT object_key, category, size_bytes
      FROM media_objects
      WHERE status = 'active'
        AND category IN ('cover-final', 'cover-draft')
        AND (object_key = ? OR object_key LIKE ?)
      ORDER BY CASE WHEN category = 'cover-final' THEN 0 ELSE 1 END, updated_at DESC
    `).all(draftCoverKey(id), `%/${id}`)
    return rows.map(r => ({ key: r.object_key, category: r.category, sizeBytes: Number(r.size_bytes) || 0 }))
  } catch {
    return []
  }
}

async function hasLocalCover(id) {
  try { return (await stat(join(getDataDirectory(), imagePath(id)))).isFile() }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

async function resolveTosCoverObjectKey(id) {
  const tracked = findTrackedCoverKeys(id)
  for (const entry of tracked) {
    const meta = await headObject(entry.key).catch(() => null)
    if (meta) return { key: entry.key, meta }
  }
  for (const fallback of [draftCoverKey(id), finalCoverKey(id, 'general'), imagePath(id)]) {
    const meta = await headObject(fallback).catch(() => null)
    if (meta) return { key: fallback, meta }
  }
  return null
}
const emptyHistory = () => ({ items: [] })
let historyWrites = Promise.resolve()
let lastAutoCleanupAt = 0

// Post-finalization retention for unselected versions in the same project: 2 days by default.
export const coverCleanupMs = () => {
  const raw = Number(process.env.WORKBENCH_COVER_CLEANUP_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 2 * 24 * 60 * 60 * 1000
}

// Unfinalized draft retention: 30 days by default (replaces silent 200-item truncation).
export const coverDraftRetentionMs = () => {
  const raw = Number(process.env.WORKBENCH_COVER_DRAFT_RETENTION_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 30 * 24 * 60 * 60 * 1000
}

// Project covers ALWAYS group by projectId so shared Feishu docs never collide
// and adding a Feishu link later never hides earlier project covers.
// Standalone covers isolate per signed-in account when actorId is provided.
export function normalizeDocKey(docUrl, projectId = '', actorId = '') {
  const pid = typeof projectId === 'string' ? projectId.trim() : ''
  if (pid && pid !== 'general') return `project:${pid}`
  const aid = typeof actorId === 'string' ? actorId.trim() : ''
  if (aid) return `user:${aid}`
  const raw = typeof docUrl === 'string' ? docUrl.trim() : ''
  if (raw) {
    try {
      const u = new URL(raw)
      return `doc:${u.origin}${u.pathname.replace(/\/+$/, '')}`
    } catch {}
  }
  return 'general'
}

export function imageIdFromUrl(url) {
  const m = String(url || '').match(/[?&]coverImage=([a-f0-9-]{36}\.(?:png|jpeg|webp))$/)
  return m ? m[1] : ''
}

async function removeCoverImageUrl(url) {
  const id = imageIdFromUrl(url)
  if (!id) return true
  const legacyPath = imagePath(id)
  try {
    if (cloud) {
      await del([legacyPath])
      return true
    }
    const trackedKeys = findTrackedCoverKeys(id).map(r => r.key)
    if (isTosEnabled()) {
      const keysToDelete = [...new Set([...trackedKeys, draftCoverKey(id), legacyPath])]
      await deleteObjects(keysToDelete)
    } else if (trackedKeys.length && !await hasLocalCover(id)) {
      // 云端配置临时缺失时，不能把本地不存在当作已删除。
      return false
    }
    const dataDir = getDataDirectory()
    await unlink(join(dataDir, legacyPath)).catch(err => {
      if (err?.code !== 'ENOENT') throw err
    })
    removeMediaObjects([...trackedKeys, draftCoverKey(id), legacyPath])
    return true
  } catch (error) {
    console.error('Cover image delete failed:', id, error?.message || error)
    return false
  }
}

export async function inspectImageBytes(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 16) return null
  // PNG: 8-byte signature + IHDR chunk + IEND trailer
  if (bytes.length >= 32 &&
      bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
      bytes.subarray(12, 16).toString('ascii') === 'IHDR' &&
      bytes.subarray(-8).toString('hex') === '49454e44ae426082') {
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    if (width > 0 && height > 0) return { format: 'png', width, height }
    return null
  }
  // JPEG: SOI (FF D8 FF) ... SOFn ... EOI (FF D9)
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let tail = bytes.length - 1
    while (tail > 4 && bytes[tail] === 0x00) tail--
    if (bytes[tail - 1] !== 0xff || bytes[tail] !== 0xd9) return null
    let offset = 2
    while (offset + 8 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset++; continue }
      while (offset < bytes.length && bytes[offset] === 0xff) offset++
      if (offset >= bytes.length) break
      const marker = bytes[offset++]
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
      if (offset + 2 > bytes.length) break
      const segLen = bytes.readUInt16BE(offset)
      if (segLen < 2 || offset + segLen > bytes.length) break
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof && segLen >= 7) {
        const height = bytes.readUInt16BE(offset + 3)
        const width = bytes.readUInt16BE(offset + 5)
        if (width > 0 && height > 0) return { format: 'jpeg', width, height }
        return null
      }
      offset += segLen
    }
    return null
  }
  // WebP: RIFF....WEBP (VP8 / VP8L / VP8X)
  if (bytes.length >= 30 &&
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    const chunk = bytes.subarray(12, 16).toString('ascii')
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + bytes.readUIntLE(24, 3)
      const height = 1 + bytes.readUIntLE(27, 3)
      if (width > 0 && height > 0) return { format: 'webp', width, height }
    } else if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24]
      const width = 1 + (((b1 & 0x3f) << 8) | b0)
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
      if (width > 0 && height > 0) return { format: 'webp', width, height }
    } else if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = bytes.readUInt16LE(26) & 0x3fff
      const height = bytes.readUInt16LE(28) & 0x3fff
      if (width > 0 && height > 0) return { format: 'webp', width, height }
    }
  }
  return null
}

export function validateCoverAspectRatio(info, ratio) {
  if (!info || !info.width || !info.height) fail('未收到完整的封面图（仅支持有效的 PNG、JPG 或 WebP），已保留原版本', 422)
  const actual = info.width / info.height
  if (ratio === '3:4') {
    if (actual > 0.96) {
      fail(`生成的图片为横图（${info.width}×${info.height}），不符合 3:4 竖版封面要求，已保留原版本`, 422)
    }
  } else if (ratio === '16:9') {
    if (actual < 1.38) {
      fail(`生成的图片比例异常（${info.width}×${info.height}），不符合 16:9 横版封面要求，未覆盖原横版`, 422)
    }
  } else if (ratio === '4:3') {
    if (actual < 1.05 || actual > 1.65) {
      fail(`生成的图片比例异常（${info.width}×${info.height}），不符合 4:3 横版封面要求，未覆盖原横版`, 422)
    }
  }
}

async function readPublishedCoverImage(url, notFoundLabel = '找不到封面原图') {
  const id = imageIdFromUrl(url)
  if (!id) fail(notFoundLabel, 404)
  const extension = id.split('.').at(-1)
  const legacyPath = imagePath(id)
  if (cloud) {
    const result = await get(legacyPath, { access: 'private' })
    if (!result?.stream) fail(notFoundLabel, 404)
    const bytes = Buffer.from(await new Response(result.stream).arrayBuffer())
    return { bytes, type: mime[extension] || 'image/png' }
  }
  if (isTosEnabled() && !await hasLocalCover(id)) {
    const found = await resolveTosCoverObjectKey(id)
    if (!found) fail(notFoundLabel, 404)
    const bytes = await getObjectBuffer(found.key)
    if (!bytes) fail(notFoundLabel, 404)
    return { bytes, type: mime[extension] || 'image/png' }
  }
  try {
    const bytes = await readFile(join(getDataDirectory(), legacyPath))
    return { bytes, type: mime[extension] || 'image/png' }
  } catch (error) {
    if (error?.code === 'ENOENT') fail(notFoundLabel, 404)
    throw error
  }
}

function queueHistoryWrite(fn) {
  const op = historyWrites.then(fn)
  historyWrites = op.catch(() => {})
  return op
}

function collectRecordUrls(item) {
  const urls = [item.imageUrl]
  for (const v of Object.values(item.variants || {})) {
    if (v?.imageUrl) urls.push(v.imageUrl)
  }
  for (const list of Object.values(item.variantHistory || {})) {
    if (Array.isArray(list)) {
      for (const h of list) if (h?.imageUrl) urls.push(h.imageUrl)
    }
  }
  return urls.filter(Boolean)
}

function isItemExpired(item, now) {
  if (item.isFinal) return false
  if (item.expiresAt) return Date.parse(item.expiresAt) <= now
  if (item.draftExpiresAt) return Date.parse(item.draftExpiresAt) <= now
  if (item.createdAt) {
    const created = Date.parse(item.createdAt)
    if (Number.isFinite(created)) return created + coverDraftRetentionMs() <= now
  }
  return false
}

export async function cleanupExpiredCoverHistory(now = Date.now()) {
  lastAutoCleanupAt = now
  return queueHistoryWrite(async () => {
    const historyFile = coverHistoryPath()
    const { data, etag } = await readJson(historyFile, emptyHistory, true)
    const items = Array.isArray(data.items) ? data.items : []
    if (!items.some(item => isItemExpired(item, now))) return { cleanedCount: 0 }

    const { data: workbench } = await readJson(storagePrefix + 'workbench.json', () => ({ projects: [] }))
    const inUse = new Set()
    for (const project of workbench.projects || []) {
      const artifacts = project?.workflow?.artifacts
      if (!artifacts) continue
      if (artifacts.coverImageUrl) inUse.add(artifacts.coverImageUrl)
      if (artifacts.coverVariants && typeof artifacts.coverVariants === 'object') {
        for (const v of Object.values(artifacts.coverVariants)) {
          const url = typeof v === 'string' ? v : v?.imageUrl
          if (url) inUse.add(url)
        }
      }
    }

    const candidates = items.filter(item => isItemExpired(item, now) && !collectRecordUrls(item).some(u => inUse.has(u)))
    if (!candidates.length) return { cleanedCount: 0 }

    const candidateSet = new Set(candidates)
    const survivingItems = items.filter(item => !candidateSet.has(item))
    const survivingUrls = new Set(survivingItems.flatMap(item => [...collectRecordUrls(item), item.faceImageUrl].filter(Boolean)))

    // Delete underlying files FIRST and verify deletion before removing metadata records.
    const confirmedRemoved = new Set()
    let failedCount = 0
    for (const item of candidates) {
      const urlsToDelete = [...new Set([...collectRecordUrls(item), item.faceImageUrl].filter(u => u && !survivingUrls.has(u)))]
      const results = await Promise.all(urlsToDelete.map(u => removeCoverImageUrl(u)))
      if (results.every(Boolean)) {
        confirmedRemoved.add(item)
      } else {
        failedCount++
      }
    }
    if (!confirmedRemoved.size) return { cleanedCount: 0, failedCount }

    await writeJson(historyFile, { items: items.filter(item => !confirmedRemoved.has(item)) }, etag)
    return { cleanedCount: confirmedRemoved.size, failedCount }
  })
}

function triggerOpportunisticCleanup() {
  const now = Date.now()
  if (now - lastAutoCleanupAt < 10 * 60 * 1000) return
  lastAutoCleanupAt = now
  void cleanupExpiredCoverHistory(now).catch(() => {})
}

function matchesProjectGroup(item, docKey, projectId = '') {
  const pid = projectId || (docKey.startsWith('project:') ? docKey.slice('project:'.length) : '')
  if (pid && pid !== 'general') {
    return item.docKey === `project:${pid}` || item.projectId === pid
  }
  return item.docKey === docKey
}

export async function listCoverHistory(docKey = '', options = {}) {
  triggerOpportunisticCleanup()
  const { data } = await readJson(coverHistoryPath(), emptyHistory)
  const items = Array.isArray(data.items) ? data.items : []
  if (!docKey || options.all) return items
  return items.filter(item => matchesProjectGroup(item, docKey, options.projectId))
}

export async function verifyProjectCoverArtifact(projectId, coverImageUrl) {
  if (!coverImageUrl) return true
  const id = imageIdFromUrl(coverImageUrl)
  if (!id) fail('封面图片地址格式无效')
  const { data } = await readJson(coverHistoryPath(), emptyHistory)
  const items = Array.isArray(data.items) ? data.items : []
  const hit = items.find(item => collectRecordUrls(item).includes(coverImageUrl))
  if (hit && hit.projectId && hit.projectId !== 'general' && projectId && hit.projectId !== projectId) {
    fail('这张封面属于其他项目，不能保存到当前项目', 409)
  }
  // Verify underlying storage file actually exists.
  await readPublishedCoverImage(coverImageUrl, '所选封面图片不存在或已被清理，请重新选择')
  return true
}

async function moveCoverImage(id, destKey) {
  const tracked = findTrackedCoverKeys(id)
  let size = tracked[0]?.sizeBytes || 0
  if (isTosEnabled()) {
    const found = await resolveTosCoverObjectKey(id)
    if (!found) {
      if (!await hasLocalCover(id)) fail('未找到封面文件，请检查存储连接后重试', 404)
      const bytes = await readFile(join(getDataDirectory(), imagePath(id)))
      await putObject(destKey, bytes, mime[id.split('.').at(-1)])
      size = bytes.length
    } else {
      size = found.meta.size
      if (found.key !== destKey) await copyObject(found.key, destKey, { deleteSource: true })
    }
  } else if (tracked.length && !await hasLocalCover(id)) {
    fail('云存储未连接，暂时无法移动此封面', 503)
  }
  removeMediaObjects(tracked.map(row => row.key).filter(key => key !== destKey), { hardDelete: true })
  return size
}

async function promoteRecordImagesToFinal(item, projectId = '', docKey = '') {
  if (cloud) return
  const urls = [...new Set([...collectRecordUrls(item), item.faceImageUrl].filter(Boolean))]
  for (const url of urls) {
    const imgId = imageIdFromUrl(url)
    if (!imgId) continue
    const destKey = finalCoverKey(imgId, projectId || item.projectId, docKey || item.docKey)
    const sizeBytes = await moveCoverImage(imgId, destKey)
    upsertMediaObject({
      objectKey: destKey,
      category: 'cover-final',
      ownerId: item.createdBy?.id || '',
      sizeBytes,
      expireAfterAt: '',
    })
  }
}

async function demoteRecordImagesToDraft(item, expiresAt, protectedUrls = new Set()) {
  if (cloud) return
  const urls = [...new Set([...collectRecordUrls(item), item.faceImageUrl].filter(u => u && !protectedUrls.has(u)))]
  for (const url of urls) {
    const imgId = imageIdFromUrl(url)
    if (!imgId) continue
    const destKey = draftCoverKey(imgId)
    const sizeBytes = await moveCoverImage(imgId, destKey)
    upsertMediaObject({
      objectKey: destKey,
      category: 'cover-draft',
      ownerId: item.createdBy?.id || '',
      sizeBytes,
      expireAfterAt: expiresAt,
    })
  }
}

export async function finalizeCover({ id, docKey, projectId = '' }) {
  if (!id) fail('缺少封面 ID')
  return queueHistoryWrite(async () => {
    const historyFile = coverHistoryPath()
    const { data, etag } = await readJson(historyFile, emptyHistory, true)
    const items = Array.isArray(data.items) ? data.items : []
    const target = items.find(item => item.id === id)
    if (!target) fail('找不到这条封面记录', 404)
    if (docKey && !matchesProjectGroup(target, docKey, projectId)) {
      fail('封面与当前项目或文档不匹配，请刷新后重试', 409)
    }
    const effectivePid = (target.projectId && target.projectId !== 'general') ? target.projectId : projectId
    const groupKey = effectivePid && effectivePid !== 'general' ? `project:${effectivePid}` : target.docKey
    if (!target.imageUrl) fail('请选择带有图片的封面版本')
    const now = Date.now()
    const finalizedAt = new Date(now).toISOString()
    const expiresAt = new Date(now + coverCleanupMs()).toISOString()
    const demoted = []
    for (const item of items) {
      if (!matchesProjectGroup(item, groupKey, effectivePid)) continue
      if (item.id === id) {
        item.isFinal = true
        item.finalizedAt = finalizedAt
        item.expiresAt = ''
        item.draftExpiresAt = ''
      } else {
        item.isFinal = false
        item.expiresAt = expiresAt
        demoted.push(item)
      }
    }
    await promoteRecordImagesToFinal(target, effectivePid, groupKey)
    const protectedUrls = new Set(
      items
        .filter(i => i.isFinal)
        .flatMap(i => [...collectRecordUrls(i), i.faceImageUrl].filter(Boolean)),
    )
    for (const other of demoted) {
      await demoteRecordImagesToDraft(other, expiresAt, protectedUrls)
    }
    await writeJson(historyFile, { items }, etag)
    return items.filter(item => matchesProjectGroup(item, groupKey, effectivePid))
  })
}

export async function switchHorizontalVariant({ id, ratio, historyIndex = 0 }) {
  if (!id || !['16:9', '4:3'].includes(ratio)) fail('横版参数无效')
  return queueHistoryWrite(async () => {
    const historyFile = coverHistoryPath()
    const { data, etag } = await readJson(historyFile, emptyHistory, true)
    const items = Array.isArray(data.items) ? data.items : []
    const target = items.find(item => item.id === id)
    if (!target) fail('找不到这条封面记录', 404)
    const past = target.variantHistory?.[ratio]
    if (!Array.isArray(past) || !past[historyIndex]?.imageUrl) fail('没有可切回的上一版横版封面', 404)
    const current = target.variants?.[ratio]
    const chosen = past[historyIndex]
    const nextHistory = [...past.filter((_, idx) => idx !== historyIndex)]
    if (current?.imageUrl) nextHistory.unshift(current)
    target.variants = { ...target.variants, [ratio]: chosen }
    target.variantHistory = { ...target.variantHistory, [ratio]: nextHistory.slice(0, 2) }
    await writeJson(historyFile, { items }, etag)
    return target
  })
}

function decodeImage(data, maximum) {
  if (typeof data !== 'string' || data.length > Math.ceil(maximum / 3) * 4 + 128) return null
  const match = imagePattern.exec(data.trim())
  if (!match) return null
  const ext = match[1] === 'jpg' ? 'jpeg' : match[1]
  const bytes = Buffer.from(match[2], 'base64')
  return bytes.length && bytes.length <= maximum ? { bytes, extension: ext } : null
}

async function publishImage(data, { isFinal = false, projectId = '', docKey = '', ownerId = '', expireAfterAt = '' } = {}) {
  const decoded = decodeImage(data, sizeLimit)
  if (decoded) {
    const info = await inspectImageBytes(decoded.bytes)
    const ext = info?.format || decoded.extension
    const id = randomUUID() + '.' + ext
    const legacyPath = imagePath(id)
    const tierKey = isFinal ? finalCoverKey(id, projectId, docKey) : draftCoverKey(id)
    if (cloud) {
      await put(legacyPath, decoded.bytes, { access: 'private', contentType: mime[ext], addRandomSuffix: false })
    } else if (isTosEnabled()) {
      await putObject(tierKey, decoded.bytes, mime[ext])
      upsertMediaObject({
        objectKey: tierKey,
        category: isFinal ? 'cover-final' : 'cover-draft',
        ownerId,
        sizeBytes: decoded.bytes.length,
        expireAfterAt: isFinal ? '' : expireAfterAt,
      })
    } else {
      const dataDir = getDataDirectory()
      await mkdir(join(dataDir, storagePrefix + 'cover-images'), { recursive: true, mode: 0o700 })
      await writeFile(join(dataDir, legacyPath), decoded.bytes, { mode: 0o600 })
      upsertMediaObject({
        objectKey: tierKey,
        category: isFinal ? 'cover-final' : 'cover-draft',
        ownerId,
        sizeBytes: decoded.bytes.length,
        expireAfterAt: isFinal ? '' : expireAfterAt,
      })
    }
    return '/api/workbench?coverImage=' + id
  }
  return ''
}

export const styles = {
  cinematic: ['电影感大片风', 'cinematic-blockbuster.md', '片场、故事场景或电影帧做核心视觉物。前中后景分明，标题像片名，人物脸部有清楚主光。'],
  education: ['清爽知识博主风', 'clean-knowledge-creator.md', '明亮真实的讲解场景，暖白和清透蓝为主。屏幕、白板或便签只留一个核心道具，标题清楚压顶。'],
  comparison: ['夸张对比冲击风', 'dramatic-before-after.md', '前后对比一眼可辨，一侧普通、一侧清楚展示成果。标记数量少，保留实际画面差异。'],
  editorial: ['高级杂志封面风', 'editorial-magazine.md', '稳定版心、克制留白和大标题。保留一个核心对象，用高质量侧光和材质撑起封面。'],
  minimal: ['极简产品图风', 'minimal-product-visual.md', '聚焦一个产品和一个结果，画面明快有秩序。留白清晰，人物不抢产品焦点。'],
  documentary: ['真实场景纪实风', 'real-workspace-documentary.md', '创作桌面、手写板和材料痕迹来自真实工作现场。自然窗光，干净但不空，清晰的大标题。'],
  retro: ['复古商业海报风', 'retro-commercial-poster.md', '用粗标题、纸面层次和少量胶片质感，基于主题选择旧广告或物件，不默认移动到老街。'],
  launch: ['科技产品发布风', 'tech-product-launch.md', '发布会级产品摄影，清晰屏幕和设备，冷白石墨为主，少量电光青或暖橙。'],
}

function resolveStyleIdByLabel(styleIdOrLabel) {
  if (styleIdOrLabel && Object.hasOwn(styles, styleIdOrLabel)) return styleIdOrLabel
  for (const [id, [label]] of Object.entries(styles)) {
    if (label === styleIdOrLabel) return id
  }
  return ''
}

async function loadPresetFace(key = 'portrait') {
  const entry = presetFaces[key] || presetFaces.portrait
  for (const dir of ['dist/cover-faces', 'public/cover-faces']) {
    try {
      const bytes = await readFile(join(rootDir, dir, entry.file))
      if (bytes.length) return { bytes, type: entry.type }
    } catch {}
  }
  return null
}

async function defaultFace(presetKey = 'portrait') {
  const key = Object.hasOwn(presetFaces, presetKey) ? presetKey : 'portrait'
  const bundled = await loadPresetFace(key)
  if (bundled) return bundled
  try {
    const url = new URL(process.env.WORKBENCH_COVER_FACE_URL || '')
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('参考图地址无效')
    const response = await fetch(url, { signal: AbortSignal.timeout(12000), redirect: 'error' })
    const type = response.headers.get('content-type')?.split(';')[0]
    if (!response.ok || !Object.values(mime).includes(type)) throw new Error('参考图不可用')
    if (Number(response.headers.get('content-length')) > sizeLimit) throw new Error('参考图过大')
    const bytes = await response.arrayBuffer()
    if (!bytes.byteLength || bytes.byteLength > sizeLimit) throw new Error('参考图大小无效')
    return { bytes: Buffer.from(bytes), type }
  } catch {
    fail('内置人物参考图暂时无法读取，可上传本次使用的参考图', 502)
  }
}

async function readFace(input) {
  if (!input || input.faceMode === 'none') return null
  if (input.faceImageUrl && typeof input.faceImageUrl === 'string') {
    return readPublishedCoverImage(input.faceImageUrl, '原自定义人脸参考图已失效，请重新上传')
  }
  if (input.faceMode === 'custom') {
    const face = decodeImage(input.face, faceSizeLimit)
    if (!face) fail('请上传 4 MB 以内的 JPG、PNG 或 WebP 人脸参考图')
    return { bytes: face.bytes, type: mime[face.extension], rawDataUrl: input.face }
  }
  if (!['default', 'preset'].includes(input.faceMode || 'default')) fail('请选择人脸参考方式')
  const presetKey = Object.hasOwn(presetFaces, input.facePreset) ? input.facePreset : 'portrait'
  return { ...(await defaultFace(presetKey)), presetKey }
}

async function resolveRecordOriginalFace(record) {
  if (!record || record.faceMode === 'none') return null
  if (record.faceImageUrl) {
    try {
      return await readPublishedCoverImage(record.faceImageUrl)
    } catch {}
  }
  if (record.facePreset && Object.hasOwn(presetFaces, record.facePreset)) {
    try {
      return await defaultFace(record.facePreset)
    } catch {}
  }
  return null
}

export async function sendCoverFace(response, method, presetKey = 'portrait') {
  const safeKey = Object.hasOwn(presetFaces, presetKey) ? presetKey : 'portrait'
  const { bytes, type } = await defaultFace(safeKey)
  response.writeHead(200, {
    'Content-Type': type,
    'Content-Length': bytes.length,
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(method === 'HEAD' ? undefined : bytes)
}

export async function getCoverCapabilities() {
  if (cloud) {
    return {
      localServer: false,
      libtv: { installed: false, loggedIn: false, error: '当前为云端环境，请在电脑本机使用' },
      codexCli: { installed: false, version: '' },
      agyCli: { installed: false, version: '' },
      styles: coverStyleOptions,
    }
  }
  const [libtv, codexCli, agyCli] = await Promise.all([
    getLibtvStatus(),
    checkLocalCli('codex-cli'),
    checkLocalCli('antigravity-cli'),
  ])
  return {
    localServer: true,
    libtv,
    codexCli,
    agyCli,
    styles: coverStyleOptions,
  }
}

function value(input, maximum) {
  return typeof input === 'string' ? input.trim().slice(0, maximum) : ''
}

function fallbackBriefFromScript(script, creative, direction, userOverrides = {}) {
  const lines = String(script || '')
    .split(/[\r\n。！？!?]+/)
    .map(s => stripEmoji(s.trim()))
    .filter(s => s.length >= 4)
  const firstClause = (userOverrides.confirmedTitle || lines[0] || '本期重点').replace(/[，,：:|｜—-].*$/, '').trim()
  const coverTitle = userOverrides.coverTitle || firstClause.slice(0, 8) || '实测揭秘'
  const subtitle = userOverrides.subtitle || ''
  const highlight = creative.highlight || lines.find(s => /结果|做出|完成|搞定|看懂|提升|免费|对比/.test(s))?.slice(0, 80) || lines[0]?.slice(0, 80) || script.slice(0, 60)
  const firstSight = creative.firstSight || '人物与核心成果画面形成前后互动'
  const idea = creative.idea || `主体清晰突出，围绕「${coverTitle}」展示核心视觉道具与实际效果，顶部留出高字型大标题空间`
  const style = (userOverrides.style && Object.hasOwn(styles, userOverrides.style))
    ? userOverrides.style
    : (/对比|前后|vs/i.test(script) ? 'comparison' : /电影|短剧|大片/.test(script) ? 'cinematic' : 'education')
  const titles = userOverrides.titles?.length
    ? userOverrides.titles
    : [userOverrides.confirmedTitle || `${coverTitle}：实操思路与效果拆解`].filter(Boolean)
  const post = userOverrides.post || `${highlight}\n\n#AI设计 #效率工具 #实操教程`
  return {
    coverTitle,
    subtitle,
    hook: highlight,
    coreObject: firstSight,
    personAction: '自信微笑，与前景核心道具自然互动，不站着死板摆拍',
    backgroundWorld: '与主题强相关的真实创作空间，细节适度收敛不抢主体',
    visual: [idea, direction].filter(Boolean).join('；'),
    style,
    titles,
    post,
    fallback: true,
  }
}

async function generateBrief(script, creative, direction, actorId = '', userOverrides = {}) {
  const choices = Object.entries(styles).map(([id, [name, , summary]]) => `${id}（${name}：${summary}）`).join('\n- ')
  const [briefRef, creativeRef, designRef, copyRef] = await Promise.all([
    readSkillDoc('references/content-brief.md'),
    readSkillDoc('references/creative-direction.md'),
    readSkillDoc('references/design-system.md'),
    readSkillDoc('references/copywriting.md'),
  ])
  const system = [
    '你已内置「黄白封面与文案 Skill (huangbai-cover-and-copy)」，请严格按照以下技能规范提炼短视频封面创意简报与小红书配套文案。',
    '【写稿用词硬约束】采用设计师黄白第一人称实操口吻，严禁使用“接得住”“不会串”这类生硬说法（改用“完全搞得定”“没问题”“一直保持一致”“前后统一”等自然口语），绝不编造脚本中未出现的事实或数据。',
    '只返回一个 JSON 对象，不要 markdown 代码块或额外解释，字段如下：',
    '- coverTitle：封面画面主标题（2 到 6 个汉字或核心产品短名，短关键词/结果名词，服务点击，不要“三步上线”“40秒搞定”这类流程句；若用户已指定画面主标题则原样保留）',
    '- subtitle：最多 1 条极短副标题（0-12 字，可空，用于补充主标题无法承载的信息）',
    '- hook：封面只表达的一个最强视觉钩子（一句话，具体可见，不要抽象口号）',
    '- coreObject：核心视觉物/前景夸张道具（把抽象能力翻译为一眼能看懂的具体物体）',
    '- personAction：人物动作与核心道具的具体互动（自然真人比例，自信微笑，不站着摆拍）',
    '- backgroundWorld：与主题强相关的背景世界观（不是纯色棚拍，适度收敛不抢主体）',
    '- visual：完整的场景、机位视角、构图关系与光线执行细节',
    '- style：从以下 8 个风格文档 ID 中自动匹配最适合的一个英文 ID（仅返回 ID）：\n- ' + choices,
    '- titles：6 个不同角度的小红书纯文字发布标题数组（16-26 字，严禁任何 emoji 或特殊图形符号）',
    '- post：约 180-240 字小红书正文（专业、高效、克制、重工具与具体结果，末尾带 3-5 个 #标签）',
    briefRef ? '\n【Skill · Content Brief 规范】\n' + briefRef.slice(0, 2400) : '',
    creativeRef ? '\n【Skill · Creative Direction 规范】\n' + creativeRef.slice(0, 1800) : '',
    designRef ? '\n【Skill · Visual Direction 规范】\n' + designRef.slice(0, 1200) : '',
    copyRef ? '\n【Skill · Copywriting 摘要】\n' + copyRef.slice(0, 1200) : '',
  ].filter(Boolean).join('\n')

  const { text, provider } = await completeWorkbenchTextWithMeta({
    maxOutputTokens: 2200,
    actorId,
    system,
    prompt: JSON.stringify({
      脚本: script,
      ...(userOverrides.coverTitle ? { 用户指定画面主标题: userOverrides.coverTitle } : {}),
      ...(userOverrides.subtitle ? { 用户指定画面副标题: userOverrides.subtitle } : {}),
      ...(userOverrides.style && userOverrides.style !== 'auto' ? { 用户指定风格ID: userOverrides.style } : {}),
      ...(creative.firstSight ? { 希望观众第一眼看到什么: creative.firstSight } : {}),
      ...(creative.highlight ? { 视频最有意思的点: creative.highlight } : {}),
      ...(creative.idea ? { 封面创意点: creative.idea } : {}),
      ...(direction ? { 构图方向: direction } : {}),
      ...(userOverrides.confirmedTitle ? { 已选视频发布标题: userOverrides.confirmedTitle } : {}),
    }),
  })
  const data = extractJsonObject(text)
  const coverTitle = cleanHuangbaiWording(stripEmoji(userOverrides.coverTitle || value(data.coverTitle, 24)))
  const subtitle = cleanHuangbaiWording(stripEmoji(userOverrides.subtitle !== undefined && userOverrides.subtitle !== '' ? userOverrides.subtitle : value(data.subtitle, 30)))
  const post = cleanHuangbaiWording(value(data.post, 4500)) || userOverrides.post || ''
  const titles = Array.isArray(data.titles)
    ? data.titles.map(t => cleanHuangbaiWording(stripEmoji(value(typeof t === 'string' ? t : t?.text, 120)))).filter(Boolean).slice(0, 6)
    : []
  const finalTitles = titles.length ? titles : (userOverrides.titles || [])
  if (!coverTitle || (!post && !finalTitles.length)) fail('这次未能提炼封面和文案，请重试', 502)
  const chosenStyle = (userOverrides.style && Object.hasOwn(styles, userOverrides.style))
    ? userOverrides.style
    : (Object.hasOwn(styles, data.style) ? data.style : 'documentary')
  return {
    coverTitle,
    subtitle,
    hook: cleanHuangbaiWording(value(data.hook, 180)) || creative.highlight,
    coreObject: cleanHuangbaiWording(value(data.coreObject, 220)) || creative.firstSight,
    personAction: cleanHuangbaiWording(value(data.personAction, 220)),
    backgroundWorld: cleanHuangbaiWording(value(data.backgroundWorld, 240)),
    visual: cleanHuangbaiWording(value(data.visual, 700)) || creative.idea,
    style: chosenStyle,
    titles: finalTitles,
    post,
    provider,
  }
}

export async function buildSkillCoverPrompt(brief, styleMeta, hasFace, creative, direction, { refineInstruction = '', hasOriginalFaceAndDraft = false } = {}) {
  const [styleName, styleFile, styleSummary] = styleMeta
  const [styleDoc, templateDoc, identityDoc] = await Promise.all([
    readSkillDoc(`references/cover-styles/${styleFile}`),
    readSkillDoc('references/cover-prompt-templates.md'),
    readSkillDoc('references/identity-stability.md'),
  ])

  if (refineInstruction) {
    return [
      '基于当前已生成的 3:4 竖版中文短视频封面做【最小范围局部微调】（严格遵循「黄白封面 Skill」最小迭代原则）：',
      hasOriginalFaceAndDraft
        ? '输入参考说明：已同时提供真实人物原始人脸身份锚点与上一版封面图。必须以原始人脸图锁定本人真实五官、脸型与自然皮肤纹理，防止二次生成变脏或脸部走形；其余构图、光影与道具沿用上一版封面。'
        : (hasFace ? '严格保持人物原本的真实脸型、五官比例与气质不变，不重画成陌生人。' : '保持无真人面孔的场景主体结构不变。'),
      `【本次仅修改以下指定点】：${refineInstruction}`,
      `【必须保持不变的部分】：保持原封面风格（${styleName}）、整体构图景别、光线色调，画面主标题为「${brief.coverTitle}」` + (brief.subtitle ? `，副标题为「${brief.subtitle}」` : '（无副标题）') + '，维持高而厚实的粗壮字形，禁止金属字。',
      '【洁净度与禁区】：细节集中在主体和视觉焦点，背景及大面积表面保持干净、平整、连续，避免反复叠加产生噪点、假细节、过度锐化、水印、假 logo 或多余乱码小字。',
    ].filter(Boolean).join('\n\n')
  }

  return [
    '生成一张比例为 3:4 的中文短视频爆款封面（严格遵循内置「黄白封面 Skill」全套规范）：高级商业质感、强层级、强冲击，每张封面只表达一个最强核心钩子，移动端缩略图一眼可读。',
    '',
    '1. 标题与高字型规范：',
    `画面主标题「${brief.coverTitle}」` + (brief.subtitle ? `，副标题「${brief.subtitle}」（最多一条，作为短贴纸/副牌/角标）` : '，无副标题') + '。',
    '主标题位于顶部主要视觉空间（约占顶部 25%-38%），严格保持高字型（高而厚实的粗壮笔画，高宽比约 2:1 作字形参考，绝不能变成细瘦压缩体）；清晰加粗、移动端一眼可读；可带描边、投影、材质纹理与轻微非金属厚度；严禁金属质感、铬合金字、黄金字、银色镭射字、镜面电镀字或液态金属字。画面除上述主副标题外不乱加其他长句文字。',
    '',
    '2. 人物与真实皮肤质感锚点：',
    hasFace
      ? [
          '输入图是真实人物身份锚点：必须严格保留同一人的脸型、五官比例、眉眼特征、眼镜/发型气质与年龄感；不要复制参考图的背景、服装、姿势、手势、室内环境或原始光线。',
          `人物采用自然真人比例，动作与表情：${brief.personAction || '自信微笑，与前景核心视觉物发生真实互动，不站着死板摆拍'}。`,
          '面部质感要求：真实人像摄影质感，皮肤干净且有自然细微纹理，眼睛清晰有自然反光，柔和主光展现面部轮廓与层次，高光克制；避免过度磨皮、塑料蜡像感、满脸油亮、过度锐化或重复假毛孔。',
          identityDoc ? identityDoc.slice(0, 600) : '',
        ].filter(Boolean).join('\n')
      : '本轮不使用真人人脸参考，突出核心视觉物、事件与场景本身，不生成陌生真人面孔。',
    '',
    '3. 视觉钩子、主体与背景世界：',
    brief.hook && `核心视觉钩子：${brief.hook}`,
    (brief.coreObject || creative.firstSight) && `核心视觉物/前景夸张道具：${brief.coreObject || creative.firstSight}（可适度前置放大、带透视冲击）`,
    brief.backgroundWorld && `背景世界观：${brief.backgroundWorld}（与主题强相关，适度收敛细节不与主体抢戏，不要纯黑或纯白棚拍）`,
    brief.visual && `画面与机位执行：${brief.visual}`,
    creative.firstSight && `观众第一眼必须看到：${creative.firstSight}`,
    creative.highlight && `视频核心看点：${creative.highlight}`,
    creative.idea && `画面创意细节：${creative.idea}`,
    direction && `指定构图方向：${direction}`,
    '',
    `4. 匹配封面风格文档规范（${styleName}）：`,
    styleDoc || styleSummary,
    templateDoc ? '\n5. 版式层级补充要求：\n标题最大，人物第二，核心道具第三，背景最后。细节集中在主体和视觉焦点，墙面、桌面、天空和阴影等大面积表面保持干净、平整、连续，材质纹理符合物体真实大小，避免密集重复的假细节、噪点与边缘光晕。' : '',
    '',
    '6. 画面禁区：',
    '严禁假 logo、水印、二维码、不可读小字、乱码文字、复杂流程图、过多 UI 卡片、过多标签、陌生人脸、元素平均用力；不要默认蓝紫科技光、赛博霓虹、HUD 扫描线、粒子爆炸或廉价金属字。',
  ].filter(Boolean).join('\n')
}

export async function buildHorizontalCoverPrompt(target, ratio, { dualReferenceComposite = false } = {}) {
  const styleId = target.styleId || resolveStyleIdByLabel(target.style) || 'documentary'
  const styleMeta = styles[styleId] || styles.documentary
  const [styleName, styleFile, styleSummary] = styleMeta
  const styleDoc = await readSkillDoc(`references/cover-styles/${styleFile}`)
  return [
    `基于已定稿的竖版 3:4 母版封面，重新横向构图生成同系列 ${ratio} 横版短视频封面（严格遵循内置「黄白封面 Skill」横版延展规范）。`,
    dualReferenceComposite
      ? '【输入参考图重要说明】：输入参考图是一张左右并排的辅助参考板——左半侧是人物【原始高清真实人脸照】（作为五官身份唯一锚点，严格保持此人的真实脸型、五官与自然皮肤质感，防止二次生图脸部变形变脏）；右半侧是【已定稿 3:4 竖版封面母版】（作为同系列配色、服装、核心道具与标题字体参考）。输出必须是单张完整连贯的 ' + ratio + ' 横版封面画面，严禁在成片中画出左右分割线或拼图边框！'
      : '【身份与风格锁定】：严格保持与定稿母版完全一致的人物真实身份五官（自然干净皮肤质感，防止二次叠图变脏走形）、表情气质、核心视觉道具与色彩光线。',
    `【标题与版式重构】：保留高字型粗壮主标题「${target.coverTitle || ''}」` + (target.subtitle ? `及副标题「${target.subtitle}」` : '') + '（严禁金属字，严禁新增无关文字或乱码小字）。',
    `不要简单拉伸、压扁或上下裁切竖图！必须针对 ${ratio} 横屏画幅重新组织空间：将背景世界自然横向延展，采用左右黄金分栏（例如人物与夸张核心道具居右或居左占视觉重心，高字型大标题居另一侧醒目留白区或压顶），确保移动端横屏缩略图一眼可读。`,
    `【匹配风格质感（${styleName}）】：\n${(styleDoc || styleSummary).slice(0, 1100)}`,
    '【洁净度要求】：细节集中在人物与核心道具，大面积背景保持干净平整连续，避免噪点、过度锐化、水印、假 logo 或多余边框。',
  ].join('\n\n')
}

// Assemble the full 8-style Huangbai Skill prompt for desktop local Codex CLI or preview inspection.
export async function prepareCoverPrompt(input, actorId = '') {
  const mode = input?.mode || 'create'
  if (mode === 'horizontal') {
    const ratio = ['16:9', '4:3'].includes(input?.ratio) ? input.ratio : '16:9'
    const { data } = await readJson(coverHistoryPath(), emptyHistory)
    const target = (data.items || []).find(item => item.id === input?.id)
    if (!target || !target.imageUrl) fail('找不到已定稿的竖版封面记录', 404)
    if (!target.isFinal) fail('请先将该竖版封面设为定稿，再延展横版', 409)
    const hasOriginalFace = target.faceMode !== 'none' && Boolean(target.faceImageUrl || (target.facePreset && Object.hasOwn(presetFaces, target.facePreset)))
    const originalFaceUrl = target.faceImageUrl || (hasOriginalFace ? `/api/workbench?coverFace=1&facePreset=${encodeURIComponent(target.facePreset || 'portrait')}` : '')
    const prompt = await buildHorizontalCoverPrompt(target, ratio, {
      dualReferenceComposite: Boolean(originalFaceUrl && input?.forCodexComposite),
    })
    return {
      mode: 'horizontal',
      ratio,
      prompt,
      sourceUrl: target.imageUrl,
      originalFaceUrl,
      coverTitle: target.coverTitle || '',
      subtitle: target.subtitle || '',
      styleId: target.styleId || resolveStyleIdByLabel(target.style) || 'documentary',
      style: target.style || '真实场景纪实风',
      previousVariantJobId: target.variants?.[ratio]?.jobId || '',
    }
  }

  if (mode === 'refine') {
    const instruction = value(input?.instruction, 600)
    if (!instruction) fail('请输入本次局部微调的具体修改意见')
    const { data } = await readJson(coverHistoryPath(), emptyHistory)
    const source = (data.items || []).find(item => item.id === input?.sourceId)
    if (!source || !source.imageUrl) fail('找不到要微调的原封面记录', 404)
    const styleId = (input?.style && Object.hasOwn(styles, input.style))
      ? input.style
      : (source.styleId || resolveStyleIdByLabel(source.style) || 'documentary')
    const styleMeta = styles[styleId] || styles.documentary
    const brief = {
      coverTitle: cleanHuangbaiWording(stripEmoji(value(input?.coverTitle, 24))) || source.coverTitle || '',
      subtitle: input?.subtitle !== undefined ? cleanHuangbaiWording(stripEmoji(value(input.subtitle, 30))) : (source.subtitle || ''),
    }
    const hasOriginalFace = source.faceMode !== 'none' && Boolean(source.faceImageUrl || source.facePreset)
    const originalFaceUrl = source.faceImageUrl || (hasOriginalFace ? `/api/workbench?coverFace=1&facePreset=${encodeURIComponent(source.facePreset || 'portrait')}` : '')
    const codexPrompt = [
      await buildSkillCoverPrompt(brief, styleMeta, source.faceMode !== 'none', source.creative || {}, '', {
        refineInstruction: instruction,
        hasOriginalFaceAndDraft: Boolean(originalFaceUrl && input?.forCodexComposite),
      }),
      input?.forCodexComposite && originalFaceUrl
        ? '【参考图布局说明】：输入图左半侧为真实人物原始人脸锚点（锁定五官不走形），右半侧为上一版待微调封面原图（保留构图与色调，仅按上述意见做局部微调）。输出单张完整的 3:4 竖版封面，不要画出拼图分割线！'
        : '',
    ].filter(Boolean).join('\n\n')
    return {
      mode: 'refine',
      ratio: '3:4',
      prompt: codexPrompt,
      sourceId: source.id,
      sourceUrl: source.imageUrl,
      originalFaceUrl,
      faceMode: source.faceMode || (originalFaceUrl ? 'default' : 'none'),
      facePreset: source.facePreset || 'portrait',
      faceImageUrl: source.faceImageUrl || '',
      coverTitle: brief.coverTitle,
      subtitle: brief.subtitle,
      styleId,
      style: styleMeta[0],
      creative: source.creative || {},
      directions: source.directions || [],
      titles: source.titles || [],
      post: source.post || '',
    }
  }

  // mode === 'create'
  const script = value(input?.script, coverScriptLimit + 1)
  if (script.length < 20 || script.length > coverScriptLimit) {
    fail(`请输入 20 到 ${coverScriptLimit} 字的脚本或文案`)
  }
  const { creative, directions, direction } = coverCreative({
    firstSight: input?.creative?.firstSight ?? input?.focus,
    highlight: input?.creative?.highlight,
    idea: input?.creative?.idea,
  }, input?.directions, { optional: true })

  const requestedStyle = input?.style && input.style !== 'auto' && Object.hasOwn(styles, input.style) ? input.style : ''
  const userCoverTitle = cleanHuangbaiWording(stripEmoji(value(input?.coverTitle, 24)))
  const userSubtitle = cleanHuangbaiWording(stripEmoji(value(input?.subtitle, 30)))
  const confirmedTitle = cleanHuangbaiWording(stripEmoji(value(input?.confirmedTitle, 120)))
  const providedTitles = Array.isArray(input?.titles) ? input.titles.map(t => value(t, 120)).filter(Boolean).slice(0, 6) : []
  const providedPost = value(input?.post, 4500)

  let brief
  const hasAllManualFields = Boolean(userCoverTitle && requestedStyle && creative.firstSight && creative.highlight && creative.idea && (providedTitles.length || providedPost))
  if (hasAllManualFields && input?.skipAiBrief) {
    brief = {
      coverTitle: userCoverTitle,
      subtitle: userSubtitle,
      hook: creative.highlight,
      coreObject: creative.firstSight,
      personAction: '自信微笑，与前景核心视觉物真实自然互动',
      backgroundWorld: '与主题强相关的真实场景空间，细节收敛突出主体',
      visual: [creative.idea, direction].filter(Boolean).join('；'),
      style: requestedStyle,
      titles: providedTitles,
      post: providedPost,
    }
  } else {
    try {
      brief = await generateBrief(script, creative, direction, actorId, {
        coverTitle: userCoverTitle,
        subtitle: userSubtitle,
        style: requestedStyle,
        confirmedTitle,
        titles: providedTitles,
        post: providedPost,
      })
    } catch {
      brief = fallbackBriefFromScript(script, creative, direction, {
        coverTitle: userCoverTitle,
        subtitle: userSubtitle,
        style: requestedStyle,
        confirmedTitle,
        titles: providedTitles,
        post: providedPost,
      })
    }
  }

  const styleId = Object.hasOwn(styles, brief.style) ? brief.style : 'documentary'
  const styleMeta = styles[styleId]
  const hasFace = (input?.faceMode || 'default') !== 'none'
  const basePrompt = await buildSkillCoverPrompt(brief, styleMeta, hasFace, creative, direction)
  const codexInstruction = input?.forCodex
    ? '\n\n【执行要求】：请直接根据以上完整规范调用一次内置生图生成 3:4 竖版封面图。无需在画面外输出长篇解释，JSON 与说明文字绝不入画。'
    : ''

  return {
    mode: 'create',
    ratio: '3:4',
    prompt: basePrompt + codexInstruction,
    coverTitle: brief.coverTitle,
    subtitle: brief.subtitle,
    styleId,
    style: styleMeta[0],
    creative: {
      firstSight: creative.firstSight || brief.coreObject || '',
      highlight: creative.highlight || brief.hook || '',
      idea: creative.idea || brief.visual || '',
    },
    directions: directions.length ? directions : ['subject'],
    titles: providedTitles.length ? providedTitles : brief.titles,
    post: providedPost || brief.post,
    provider: brief.provider || '',
  }
}

async function renderCoverWithGemini(prompt, face, actorId, ratio = '3:4') {
  const gemini = await resolveGeminiFallback(actorId)
  if (!gemini) return ''
  const preferred = process.env.WORKBENCH_GEMINI_IMAGE_MODEL?.trim()
  const candidates = [...new Set([preferred, 'gemini-3-pro-image', 'gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image', 'gemini-2.5-flash-image'].filter(Boolean))]
  const parts = [
    ...(face ? [{ inlineData: { mimeType: face.type, data: face.bytes.toString('base64') } }] : []),
    { text: prompt },
  ]
  for (const model of candidates) {
    const url = `${gemini.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(gemini.apiKey)}`
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          responseModalities: ['IMAGE', 'TEXT'],
          imageConfig: { aspectRatio: ratio },
        },
      }),
      signal: AbortSignal.timeout(180000),
    })
    if (response.status === 404) continue
    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      console.error('Gemini cover image failed', model, response.status, payload?.error?.message)
      continue
    }
    const outParts = payload?.candidates?.[0]?.content?.parts || []
    const img = outParts.find(p => p.inlineData?.data && /^image\/(png|jpeg|webp)$/.test(p.inlineData.mimeType || ''))
    if (img) return `data:${img.inlineData.mimeType};base64,${img.inlineData.data}`
  }
  return ''
}

async function renderCover(prompt, face, actorId = '', { ratio = '3:4', refLabel = '人物参考', extraReference = null, extraRefLabel = '定稿竖版母版' } = {}) {
  const {
    WORKBENCH_AI_IMAGE_MODEL: model,
    WORKBENCH_AI_BASE_URL: base,
    WORKBENCH_AI_API_KEY: key,
    WORKBENCH_AI_IMAGE_SIZE: size = '1152x1536',
  } = process.env
  const ratioSize = ratio === '16:9' ? '1536x864' : ratio === '4:3' ? '1536x1152' : size
  if (model) {
    if (!base || !key) fail('请联系管理员检查生图服务配置', 503)
    const headers = { Authorization: 'Bearer ' + key }
    const settings = { model, prompt, size: ratioSize, n: 1, quality: 'low' }
    let body
    const primaryRef = extraReference || face
    if (primaryRef) {
      body = new FormData()
      for (const [field, val] of Object.entries(settings)) body.append(field, String(val))
      body.append('image[]', new Blob([primaryRef.bytes], { type: primaryRef.type }), 'reference.' + primaryRef.type.split('/')[1])
      if (extraReference && face && face !== extraReference) {
        body.append('image[]', new Blob([face.bytes], { type: face.type }), 'face.' + face.type.split('/')[1])
      }
    } else {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(settings)
    }
    const endpoint = base.replace(/\/+$/, '') + '/images/' + (primaryRef ? 'edits' : 'generations')
    const response = await fetch(endpoint, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(180000) })
    if (!response.ok) fail('生图服务暂未返回图片', 502)
    const result = await response.json()
    const base64 = result.data?.[0]?.b64_json
    return { imageDataUrl: base64 ? 'data:image/png;base64,' + base64 : '', canvasUrl: '', engine: model }
  }

  let libtvNotice = ''
  if (!cloud) {
    try {
      const libtv = await renderCoverWithLibtv(prompt, face, { ratio, refLabel, extraReference, extraRefLabel })
      if (libtv.imageDataUrl) return libtv
      if (libtv.reason) libtvNotice = libtv.reason
    } catch (error) {
      console.error('LibTV cover image failed', error.message)
      libtvNotice = error.message || '本机 LibTV CLI 生图失败'
    }
  }

  const geminiImage = await renderCoverWithGemini(prompt, extraReference || face, actorId, ratio)
  if (geminiImage) return { imageDataUrl: geminiImage, canvasUrl: '', engine: 'Gemini Image' }

  if (!process.env.AI_GATEWAY_API_KEY && !process.env.VERCEL_OIDC_TOKEN) {
    fail(libtvNotice ? `本机生图未就绪（${libtvNotice}）。请在终端登录 libtv login web --open 或在 Mac 客户端使用本机 Codex 生图` : '当前无云端生图算力，请在电脑端使用本机 Codex 或登录本机 LibTV CLI 生图', 503)
  }

  const refInput = extraReference || face
  const result = await generateImage({
    model: 'openai/gpt-image-2',
    prompt: refInput ? { text: prompt, images: [refInput.bytes] } : prompt,
    size: ratioSize,
    n: 1,
    maxRetries: 0,
    providerOptions: { openai: { quality: 'low' } },
    abortSignal: AbortSignal.timeout(190000),
  })
  return {
    imageDataUrl: result.image ? 'data:' + result.image.mediaType + ';base64,' + result.image.base64 : '',
    canvasUrl: '',
    engine: 'AI Gateway',
    notice: libtvNotice,
  }
}

export async function adaptHorizontalCovers({ id, docKey, ratios }, actorId = '') {
  if (!id) fail('缺少封面 ID')
  const historyFile = coverHistoryPath()
  const { data } = await readJson(historyFile, emptyHistory)
  const target = (data.items || []).find(item => item.id === id)
  if (!target || !target.imageUrl) fail('请先选择已生成封面的记录', 404)
  if (docKey && !matchesProjectGroup(target, docKey, '')) fail('封面与当前项目或文档不匹配，请刷新后重试', 409)
  if (!target.isFinal) fail('请先选定最终封面', 409)

  const sourceImage = await readPublishedCoverImage(target.imageUrl, '找不到已生成的竖版封面原图')
  const originalFace = await resolveRecordOriginalFace(target)
  const targetRatios = Array.isArray(ratios) && ratios.length
    ? [...new Set(ratios.filter(r => ['16:9', '4:3'].includes(r)))]
    : ['16:9', '4:3']
  if (!targetRatios.length) fail('请选择有效的横版比例（16:9 或 4:3）')

  const variants = {}
  try {
    for (const ratio of targetRatios) {
      const prompt = await buildHorizontalCoverPrompt(target, ratio)
      const rendered = originalFace
        ? await renderCover(prompt, originalFace, actorId, {
            ratio,
            refLabel: '人物参考',
            extraReference: sourceImage,
            extraRefLabel: '定稿竖版母版',
          })
        : await renderCover(prompt, sourceImage, actorId, {
            ratio,
            refLabel: '定稿竖版母版',
          })
      if (rendered.imageDataUrl) {
        const decoded = decodeImage(rendered.imageDataUrl, sizeLimit)
        const info = decoded && await inspectImageBytes(decoded.bytes)
        if (info) validateCoverAspectRatio(info, ratio)
      }
      const imageUrl = await publishImage(rendered.imageDataUrl, {
        isFinal: true,
        projectId: target.projectId,
        docKey: target.docKey,
        ownerId: actorId,
      })
      if (!imageUrl) fail(`生图服务未返回有效的 ${ratio} 封面，原有版本已保留`, 502)
      variants[ratio] = {
        imageUrl,
        jobId: randomUUID().replaceAll('-', ''),
        canvasUrl: rendered.canvasUrl || '',
        engine: rendered.engine || '',
        createdAt: new Date().toISOString(),
      }
    }
    return await queueHistoryWrite(async () => {
      const { data: latest, etag } = await readJson(historyFile, emptyHistory, true)
      const items = Array.isArray(latest.items) ? latest.items : []
      const item = items.find(entry => entry.id === id)
      if (!item) fail('找不到这条封面记录', 404)
      if (!item.isFinal || item.imageUrl !== target.imageUrl) fail('最终封面已变更，请刷新后重试', 409)
      item.variantHistory ??= {}
      for (const ratio of targetRatios) {
        const prev = item.variants?.[ratio]
        if (prev?.imageUrl) {
          const hist = Array.isArray(item.variantHistory[ratio]) ? item.variantHistory[ratio] : []
          item.variantHistory[ratio] = [prev, ...hist].slice(0, 2)
        }
      }
      item.variants = { ...item.variants, ...variants }
      await writeJson(historyFile, { items }, etag)
      return { item, items: items.filter(entry => matchesProjectGroup(entry, item.docKey, item.projectId)) }
    })
  } catch (error) {
    await Promise.all(Object.values(variants).map(v => removeCoverImageUrl(v.imageUrl)))
    throw error
  }
}

export async function generateCover(input, actorId = '', actor = null) {
  const isRefine = input?.mode === 'refine' && input?.sourceId
  const projectId = value(input?.projectId, 72)
  const docKey = normalizeDocKey(input?.docUrl, projectId, actorId || actor?.id || '')
  const docTitle = value(input?.docTitle, 180)

  let prepared
  let face = null
  let extraReference = null
  let persistedFaceUrl = value(input?.faceImageUrl, 240)

  if (isRefine) {
    prepared = await prepareCoverPrompt({ ...input, mode: 'refine' }, actorId)
    const { data } = await readJson(coverHistoryPath(), emptyHistory)
    const sourceRecord = (data.items || []).find(item => item.id === input.sourceId)
    face = await resolveRecordOriginalFace(sourceRecord)
    extraReference = await readPublishedCoverImage(prepared.sourceUrl, '找不到待微调的原封面图片')
    persistedFaceUrl = sourceRecord?.faceImageUrl || ''
  } else {
    const script = value(input?.script, coverScriptLimit + 1)
    if (script.length < 20 || script.length > coverScriptLimit) {
      fail(`请输入 20 到 ${coverScriptLimit} 字的脚本或文案`)
    }
    if (input?.strictCreative) {
      const { issue } = coverCreative({
        firstSight: input?.creative?.firstSight ?? input?.focus,
        highlight: input?.creative?.highlight,
        idea: input?.creative?.idea,
      }, input?.directions, { optional: false })
      if (issue) fail(issue)
    }
    face = await readFace(input)
    if (input?.faceMode === 'custom' && face?.rawDataUrl && !persistedFaceUrl) {
      persistedFaceUrl = await publishImage(face.rawDataUrl, {
        ownerId: actorId || actor?.id || '',
        expireAfterAt: new Date(Date.now() + coverDraftRetentionMs()).toISOString(),
      })
    }
    prepared = await prepareCoverPrompt({ ...input, mode: 'create' }, actorId)
  }

  let imageUrl = ''
  let canvasUrl = ''
  let engine = ''
  let notice = ''
  try {
    const rendered = isRefine
      ? await renderCover(prepared.prompt, face || extraReference, actorId, {
          ratio: '3:4',
          refLabel: face ? '人物参考' : '上一版封面',
          extraReference: face ? extraReference : null,
          extraRefLabel: '上一版封面',
        })
      : await renderCover(prepared.prompt, face, actorId, { ratio: '3:4', refLabel: '人物参考' })
    if (rendered.imageDataUrl) {
      const decoded = decodeImage(rendered.imageDataUrl, sizeLimit)
      const info = decoded && await inspectImageBytes(decoded.bytes)
      if (info) validateCoverAspectRatio(info, '3:4')
    }
    imageUrl = await publishImage(rendered.imageDataUrl, {
      ownerId: actorId || actor?.id || '',
      expireAfterAt: new Date(Date.now() + coverDraftRetentionMs()).toISOString(),
    })
    canvasUrl = rendered.canvasUrl || ''
    engine = rendered.engine || ''
    notice = rendered.notice || ''
  } catch (error) {
    console.error('Cover image provider', error.name, error.status || error.statusCode, error.message)
    notice = error.message || ''
  }

  const now = Date.now()
  const record = {
    id: randomUUID(),
    docKey,
    docTitle,
    projectId: projectId === 'general' ? '' : projectId,
    imageUrl,
    canvasUrl,
    engine,
    coverTitle: prepared.coverTitle,
    subtitle: prepared.subtitle || '',
    titles: prepared.titles || [],
    post: prepared.post || '',
    styleId: prepared.styleId || 'documentary',
    style: prepared.style || '真实场景纪实风',
    creative: prepared.creative || {},
    directions: prepared.directions || [],
    faceMode: isRefine ? prepared.faceMode : (input?.faceMode || 'default'),
    facePreset: isRefine ? prepared.facePreset : (input?.facePreset || 'portrait'),
    ...(persistedFaceUrl ? { faceImageUrl: persistedFaceUrl } : {}),
    ...(isRefine ? { refinedFromId: input.sourceId, refineInstruction: value(input.instruction, 600) } : {}),
    skill: '黄白封面 Skill',
    isFinal: false,
    finalizedAt: '',
    expiresAt: '',
    draftExpiresAt: new Date(now + coverDraftRetentionMs()).toISOString(),
    variants: {},
    createdAt: new Date(now).toISOString(),
    ...(actor ? { createdBy: { id: actor.id, name: actor.name } } : {}),
    warning: imageUrl ? '' : (notice ? `封面图片暂未生成（${notice}），文案已保留。` : '封面图片暂未生成，文案已保留。'),
  }

  await queueHistoryWrite(async () => {
    const historyFile = coverHistoryPath()
    const { data, etag } = await readJson(historyFile, emptyHistory, true)
    const items = Array.isArray(data.items) ? data.items : []
    const existingFinal = items.find(i => matchesProjectGroup(i, docKey, record.projectId) && i.isFinal)
    if (existingFinal) record.expiresAt = new Date(now + coverCleanupMs()).toISOString()
    items.unshift(record)
    await writeJson(historyFile, { items }, etag)
  })
  return record
}

// A lost HTTP response can be replayed with the same job ID, never a new model call.
export async function saveCodexCover(input, actor) {
  const { jobId, ratio, image, actorId } = input
  if (actorId !== actor.id) fail('当前账号已改变，请切回原账号保存', 409)
  if (!/^[a-f0-9]{32}$/.test(jobId) || !['3:4', '16:9', '4:3'].includes(ratio)) fail('封面任务信息无效')
  const decoded = decodeImage(image, sizeLimit)
  const info = decoded && await inspectImageBytes(decoded.bytes)
  validateCoverAspectRatio(info, ratio)

  let persistedFaceUrl = value(input.faceImageUrl, 240)
  if (ratio === '3:4' && input.faceMode === 'custom' && input.rawFace && !persistedFaceUrl) {
    const decodedFace = decodeImage(input.rawFace, faceSizeLimit)
    if (decodedFace && await inspectImageBytes(decodedFace.bytes)) {
      persistedFaceUrl = await publishImage(input.rawFace)
    }
  }

  return queueHistoryWrite(async () => {
    const historyFile = coverHistoryPath()
    const { data, etag } = await readJson(historyFile, emptyHistory, true)
    const items = Array.isArray(data.items) ? data.items : []
    const variant = ratio !== '3:4'

    const prior = items.find(item => {
      if (!variant) return item?.jobId === jobId && item.createdBy?.id === actor.id
      if (item.variants?.[ratio]?.jobId === jobId && item.variants[ratio].createdBy?.id === actor.id) return true
      return (item.variantHistory?.[ratio] || []).some(h => h?.jobId === jobId && h.createdBy?.id === actor.id)
    })
    if (prior) return prior

    const target = variant && items.find(item => item.id === input.id)
    if (variant) {
      if (!target?.isFinal || target.imageUrl !== input.sourceUrl) fail('定稿已变更，横版未覆盖原图', 409)
      const currentVariant = target.variants?.[ratio]
      // Prevent a delayed retry of job A from overwriting a newer redo job B!
      if (input.reconnect && currentVariant?.jobId && input.previousVariantJobId !== undefined &&
          currentVariant.jobId !== input.previousVariantJobId) {
        fail('已有更新的横版封面，本次补存未覆盖新版本', 409)
      }
    }

    const imageUrl = await publishImage(image, {
      isFinal: Boolean(variant && target?.isFinal),
      projectId: variant ? (target?.projectId || '') : (value(input.projectId, 72) === 'general' ? '' : value(input.projectId, 72)),
      docKey: variant ? (target?.docKey || '') : normalizeDocKey(value(input.docUrl, 2048), value(input.projectId, 72), actor.id),
      ownerId: actor.id,
      expireAfterAt: variant ? '' : new Date(Date.now() + coverDraftRetentionMs()).toISOString(),
    })
    const entry = {
      imageUrl,
      jobId,
      width: info.width,
      height: info.height,
      engine: '本机 Codex CLI · 黄白封面规范',
      createdAt: new Date().toISOString(),
      createdBy: { id: actor.id, name: actor.name },
    }
    try {
      if (variant) {
        target.variantHistory ??= {}
        const prev = target.variants?.[ratio]
        if (prev?.imageUrl) {
          const hist = Array.isArray(target.variantHistory[ratio]) ? target.variantHistory[ratio] : []
          target.variantHistory[ratio] = [prev, ...hist].slice(0, 2)
        }
        target.variants = { ...target.variants, [ratio]: entry }
        await writeJson(historyFile, { items }, etag)
        return target
      }
      const rawPid = value(input.projectId, 72)
      const projectId = rawPid === 'general' ? '' : rawPid
      const docKey = normalizeDocKey(value(input.docUrl, 2048), projectId, actor.id)
      const now = Date.now()
      const styleId = (input.styleId && Object.hasOwn(styles, input.styleId)) ? input.styleId : (resolveStyleIdByLabel(input.style) || 'documentary')
      const styleLabel = styles[styleId]?.[0] || value(input.style, 40) || '黄白封面'
      const record = {
        ...entry,
        id: randomUUID(),
        projectId,
        docKey,
        docTitle: value(input.docTitle, 180),
        coverTitle: cleanHuangbaiWording(stripEmoji(value(input.coverTitle, 120))),
        subtitle: cleanHuangbaiWording(stripEmoji(value(input.subtitle, 60))),
        styleId,
        style: styleLabel,
        creative: input.creative && typeof input.creative === 'object' ? {
          firstSight: value(input.creative.firstSight, 240),
          highlight: value(input.creative.highlight, 240),
          idea: value(input.creative.idea, 240),
        } : {},
        directions: Array.isArray(input.directions) ? input.directions.slice(0, 4) : [],
        faceMode: value(input.faceMode, 20) || 'default',
        facePreset: value(input.facePreset, 30) || 'portrait',
        ...(persistedFaceUrl ? { faceImageUrl: persistedFaceUrl } : {}),
        ...(input.refinedFromId ? { refinedFromId: value(input.refinedFromId, 72), refineInstruction: value(input.refineInstruction, 600) } : {}),
        skill: '黄白封面 Skill',
        titles: Array.isArray(input.titles) ? input.titles.slice(0, 6).map(t => cleanHuangbaiWording(stripEmoji(value(t, 120)))).filter(Boolean) : [],
        post: cleanHuangbaiWording(value(input.post, 4500)),
        isFinal: false,
        finalizedAt: '',
        variants: {},
        expiresAt: items.some(i => matchesProjectGroup(i, docKey, projectId) && i.isFinal) ? new Date(now + coverCleanupMs()).toISOString() : '',
        draftExpiresAt: new Date(now + coverDraftRetentionMs()).toISOString(),
      }
      items.unshift(record)
      await writeJson(historyFile, { items }, etag)
      return record
    } catch (error) {
      await removeCoverImageUrl(imageUrl)
      throw error
    }
  })
}

// Save covers composed in the standalone CoverLayout editor (supports 3:4, 16:9, 4:3 and direct finalization).
export async function saveLayoutCover(input, actor) {
  const rawPid = value(input?.projectId, 72)
  const projectId = rawPid === 'general' ? '' : rawPid
  const docKey = normalizeDocKey(value(input?.docUrl, 2048), projectId, actor.id)
  const finalize = Boolean(input?.finalize)
  const targetId = value(input?.id, 72)
  const ratio = ['3:4', '16:9', '4:3'].includes(input?.ratio) ? input.ratio : '3:4'

  // Support saving a bundle { '3:4': dataUrl, '16:9'?: dataUrl, '4:3'?: dataUrl } or single { ratio, image }.
  const rawImages = input?.images && typeof input.images === 'object' ? input.images : { [ratio]: input?.image }
  const published = {}
  const dimensions = {}

  try {
    for (const [r, dataUrl] of Object.entries(rawImages)) {
      if (!dataUrl || !['3:4', '16:9', '4:3'].includes(r)) continue
      const decoded = decodeImage(dataUrl, sizeLimit)
      const info = decoded && await inspectImageBytes(decoded.bytes)
      validateCoverAspectRatio(info, r)
      const url = await publishImage(dataUrl, {
        isFinal: finalize,
        projectId,
        docKey,
        ownerId: actor.id,
        expireAfterAt: finalize ? '' : new Date(Date.now() + coverDraftRetentionMs()).toISOString(),
      })
      if (!url) fail(`保存 ${r} 排版封面失败`, 422)
      published[r] = url
      dimensions[r] = info
    }
    if (!Object.keys(published).length) fail('请先生成排版预览图再保存')

    return await queueHistoryWrite(async () => {
      const historyFile = coverHistoryPath()
      const { data, etag } = await readJson(historyFile, emptyHistory, true)
      const items = Array.isArray(data.items) ? data.items : []
      const now = Date.now()
      const nowIso = new Date(now).toISOString()

      // Attach horizontal layout variant onto an existing vertical cover record
      if (!published['3:4'] && targetId) {
        const target = items.find(item => item.id === targetId)
        if (!target) fail('找不到对应的竖版封面记录，请先保存 3:4 竖版', 404)
        target.variants ??= {}
        target.variantHistory ??= {}
        for (const r of ['16:9', '4:3']) {
          if (!published[r]) continue
          const prev = target.variants[r]
          if (prev?.imageUrl) {
            target.variantHistory[r] = [prev, ...(target.variantHistory[r] || [])].slice(0, 2)
          }
          target.variants[r] = {
            imageUrl: published[r],
            width: dimensions[r].width,
            height: dimensions[r].height,
            engine: '图片排版',
            createdAt: nowIso,
            createdBy: { id: actor.id, name: actor.name },
          }
        }
        if (finalize && target.imageUrl) {
          const expiresAt = new Date(now + coverCleanupMs()).toISOString()
          const demoted = []
          for (const entry of items) {
            if (!matchesProjectGroup(entry, docKey, projectId)) continue
            if (entry.id === target.id) {
              entry.isFinal = true
              entry.finalizedAt = nowIso
              entry.expiresAt = ''
              entry.draftExpiresAt = ''
            } else {
              entry.isFinal = false
              entry.expiresAt = expiresAt
              demoted.push(entry)
            }
          }
          await promoteRecordImagesToFinal(target, projectId, docKey)
          const protectedUrls = new Set(
            items.filter(i => i.isFinal).flatMap(i => [...collectRecordUrls(i), i.faceImageUrl].filter(Boolean)),
          )
          for (const other of demoted) {
            await demoteRecordImagesToDraft(other, expiresAt, protectedUrls)
          }
        } else if (target.isFinal) {
          await promoteRecordImagesToFinal(target, projectId || target.projectId, docKey || target.docKey)
        }
        await writeJson(historyFile, { items }, etag)
        return {
          item: target,
          items: items.filter(entry => matchesProjectGroup(entry, docKey, projectId)),
        }
      }

      if (!published['3:4']) {
        fail('首次保存到项目请先生成 3:4 竖版封面（可同时附带横版）')
      }

      const variants = {}
      for (const r of ['16:9', '4:3']) {
        if (!published[r]) continue
        variants[r] = {
          imageUrl: published[r],
          width: dimensions[r].width,
          height: dimensions[r].height,
          engine: '图片排版',
          createdAt: nowIso,
          createdBy: { id: actor.id, name: actor.name },
        }
      }

      const hasExistingFinal = items.some(i => matchesProjectGroup(i, docKey, projectId) && i.isFinal)
      const record = {
        id: randomUUID(),
        projectId,
        docKey,
        docTitle: value(input?.docTitle, 180),
        imageUrl: published['3:4'],
        width: dimensions['3:4'].width,
        height: dimensions['3:4'].height,
        engine: '图片排版',
        coverTitle: cleanHuangbaiWording(stripEmoji(value(input?.coverTitle, 120))),
        subtitle: cleanHuangbaiWording(stripEmoji(value(input?.subtitle, 60))),
        style: value(input?.style, 40) || '图片排版',
        skill: '图片排版',
        titles: Array.isArray(input?.titles) ? input.titles.slice(0, 6).map(t => cleanHuangbaiWording(stripEmoji(value(t, 120)))).filter(Boolean) : [],
        post: cleanHuangbaiWording(value(input?.post, 4500)),
        isFinal: finalize,
        finalizedAt: finalize ? nowIso : '',
        expiresAt: !finalize && hasExistingFinal ? new Date(now + coverCleanupMs()).toISOString() : '',
        draftExpiresAt: finalize ? '' : new Date(now + coverDraftRetentionMs()).toISOString(),
        variants,
        createdAt: nowIso,
        createdBy: { id: actor.id, name: actor.name },
      }

      if (finalize) {
        const expiresAt = new Date(now + coverCleanupMs()).toISOString()
        const demoted = []
        for (const entry of items) {
          if (!matchesProjectGroup(entry, docKey, projectId)) continue
          entry.isFinal = false
          entry.expiresAt = expiresAt
          demoted.push(entry)
        }
        items.unshift(record)
        await promoteRecordImagesToFinal(record, projectId, docKey)
        const protectedUrls = new Set(
          items.filter(i => i.isFinal).flatMap(i => [...collectRecordUrls(i), i.faceImageUrl].filter(Boolean)),
        )
        for (const other of demoted) {
          await demoteRecordImagesToDraft(other, expiresAt, protectedUrls)
        }
      } else {
        items.unshift(record)
      }
      await writeJson(historyFile, { items }, etag)
      return {
        item: record,
        items: items.filter(entry => matchesProjectGroup(entry, docKey, projectId)),
      }
    })
  } catch (error) {
    await Promise.all(Object.values(published).map(u => removeCoverImageUrl(u)))
    throw error
  }
}

export async function sendCoverImage(response, id, method) {
  if (!/^[a-f0-9-]{36}\.(png|jpeg|webp)$/.test(id)) fail('找不到封面图片', 404)
  const extension = id.split('.').at(-1)
  const legacyPath = imagePath(id)
  let stream
  let size
  if (cloud) {
    const result = await get(legacyPath, { access: 'private' })
    if (!result?.stream) fail('找不到封面图片', 404)
    stream = Readable.fromWeb(result.stream)
    size = result.blob.size
  } else if (isTosEnabled() && !await hasLocalCover(id)) {
    const found = await resolveTosCoverObjectKey(id)
    if (!found) fail('找不到封面图片', 404)
    size = found.meta.size
    if (method !== 'HEAD') {
      const result = await getObjectStream(found.key)
      if (!result?.stream) fail('找不到封面图片', 404)
      stream = result.stream
    }
  } else {
    const file = join(getDataDirectory(), legacyPath)
    try { size = (await stat(file)).size }
    catch (error) { if (error.code === 'ENOENT') fail('找不到封面图片', 404); throw error }
    stream = createReadStream(file)
  }
  response.writeHead(200, {
    'Content-Type': mime[extension],
    ...(size ? { 'Content-Length': size } : {}),
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
  })
  if (method === 'HEAD') { stream?.destroy(); response.end(); return }
  await pipeline(stream, response)
}
