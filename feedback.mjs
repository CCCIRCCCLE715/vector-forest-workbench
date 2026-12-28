import { createReadStream } from 'node:fs'
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { fail, getDataDirectory, readJson, storagePrefix, writeJson } from './storage.mjs'
import { isSuperAdmin } from './accounts.mjs'

const feedbackFile = storagePrefix + 'feedback.json'
const emptyFeedback = () => ({ revision: 0, items: [] })
const fileDir = () => join(getDataDirectory(), 'feedback-files')
let feedbackWrites = Promise.resolve()

const ALLOWED_TYPES = new Set(['问题报错', '体验优化', '功能建议', '其他'])
const ALLOWED_STATUSES = new Set(['待处理', '处理中', '已解决', '暂不处理'])
const ALLOWED_PRIORITIES = new Set(['普通', '紧急'])
const allowedMime = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
}
const extToMime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }
const maxAttachmentBytes = 10 * 1024 * 1024
const maxAttachmentsPerItem = 4

const clean = (value, limit = 200) => typeof value === 'string' ? value.trim().slice(0, limit) : ''

function queueWrite(fn) {
  const op = feedbackWrites.then(fn)
  feedbackWrites = op.catch(() => {})
  return op
}

function matchesImageMagic(bytes, ext) {
  if (!Buffer.isBuffer(bytes)) return false
  if (ext === 'png') {
    return bytes.length >= 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  }
  if (ext === 'jpg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  }
  if (ext === 'webp') {
    return bytes.length >= 12
      && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  }
  return false
}

function decodeImageAttachment(dataUrl) {
  const match = typeof dataUrl === 'string' && /^data:([a-zA-Z0-9/+.-]+);base64,/i.exec(dataUrl)
  if (!match) fail('截图格式不支持，请上传 JPG、PNG 或 WebP 图片')
  const mime = match[1].toLowerCase()
  const ext = allowedMime[mime]
  if (!ext) fail('截图仅支持 JPG、PNG 或 WebP 格式')
  const encoded = dataUrl.slice(match[0].length).replace(/\s+/g, '')
  if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    fail('截图编码无效，请重新选择图片')
  }
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length > maxAttachmentBytes) fail('单张截图大小不能超过 10 MB')
  if (!bytes.length || bytes.toString('base64') !== encoded) {
    fail('截图数据损坏或不完整，请重新选择图片')
  }
  if (!matchesImageMagic(bytes, ext)) {
    fail('文件内容与所声明的图片格式不符，请上传真实的 JPG、PNG 或 WebP 截图')
  }
  return { bytes, mime, ext }
}

async function saveAttachments(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return []
  if (rawList.length > maxAttachmentsPerItem) {
    fail(`每次最多上传 ${maxAttachmentsPerItem} 张截图`)
  }
  await mkdir(fileDir(), { recursive: true, mode: 0o700 })
  const saved = []
  try {
    for (let i = 0; i < rawList.length; i++) {
      const entry = rawList[i]
      const dataUrl = typeof entry === 'string' ? entry : entry?.dataUrl
      const rawName = typeof entry === 'object' ? entry?.name : ''
      const decoded = decodeImageAttachment(dataUrl)
      const id = `${randomUUID()}.${decoded.ext}`
      await writeFile(join(fileDir(), id), decoded.bytes, { mode: 0o600 })
      saved.push({
        id,
        name: clean(rawName, 140) || `screenshot-${i + 1}.${decoded.ext}`,
        mime: decoded.mime,
        size: decoded.bytes.length,
        url: `/api/workbench?feedbackFile=${id}`,
      })
    }
    return saved
  } catch (err) {
    for (const file of saved) {
      await unlink(join(fileDir(), file.id)).catch(() => {})
    }
    throw err
  }
}

export async function readFeedback() {
  const { data } = await readJson(feedbackFile, emptyFeedback)
  return {
    revision: Number(data?.revision) || 0,
    items: Array.isArray(data?.items) ? data.items : [],
  }
}

function deriveTitleFromDetail(detail) {
  const firstLine = String(detail || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean) || ''
  if (!firstLine) return ''
  return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine
}

export async function addFeedback(input, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const type = ALLOWED_TYPES.has(input?.type) ? input.type : ''
  const priority = ALLOWED_PRIORITIES.has(input?.priority) ? input.priority : ''
  const moduleId = clean(input?.moduleId, 40)
  const moduleLabel = clean(input?.moduleLabel, 40)
  const rawTitle = clean(input?.title, 120)
  const detail = clean(input?.detail, 3000)
  if (!detail && !rawTitle) fail('请填写问题描述')
  const title = rawTitle || deriveTitleFromDetail(detail)

  const attachments = await saveAttachments(input?.attachments)
  const now = new Date().toISOString()
  const record = {
    id: randomUUID(),
    type,
    priority,
    moduleId,
    moduleLabel,
    title,
    detail,
    attachments,
    status: '待处理',
    submitter: {
      id: actor.id,
      name: actor.name,
      username: actor.username,
    },
    replies: [],
    createdAt: now,
    updatedAt: now,
  }

  try {
    return await queueWrite(async () => {
      const { data, etag } = await readJson(feedbackFile, emptyFeedback, true)
      data.revision = (Number(data.revision) || 0) + 1
      data.items = [record, ...(Array.isArray(data.items) ? data.items : [])]
      await writeJson(feedbackFile, data, etag)
      return { ok: true, item: record, revision: data.revision, items: data.items }
    })
  } catch (err) {
    for (const file of attachments) {
      await unlink(join(fileDir(), file.id)).catch(() => {})
    }
    throw err
  }
}

export async function replyFeedback(input, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const id = clean(input?.id, 72)
  const text = clean(input?.text, 1500)
  if (!id) fail('请指定要回复的反馈记录')
  if (!text) fail('请填写回复内容')

  return queueWrite(async () => {
    const { data, etag } = await readJson(feedbackFile, emptyFeedback, true)
    const target = (data.items || []).find(entry => entry.id === id)
    if (!target) fail('找不到这条反馈记录', 404)
    const now = new Date().toISOString()
    const reply = {
      id: randomUUID(),
      text,
      author: {
        id: actor.id,
        name: actor.name,
        isSuperAdmin: isSuperAdmin(actor),
      },
      createdAt: now,
    }
    target.replies = [...(Array.isArray(target.replies) ? target.replies : []), reply]
    target.updatedAt = now
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(feedbackFile, data, etag)
    return { ok: true, item: target, reply, revision: data.revision, items: data.items }
  })
}

export async function updateFeedbackStatus(input, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  if (!isSuperAdmin(actor)) fail('仅超级管理员可变更问题反馈的处理状态', 403)
  const id = clean(input?.id, 72)
  const status = clean(input?.status, 20)
  if (!id) fail('请指定要更新的反馈记录')
  if (!ALLOWED_STATUSES.has(status)) fail('反馈处理状态无效')

  return queueWrite(async () => {
    const { data, etag } = await readJson(feedbackFile, emptyFeedback, true)
    const target = (data.items || []).find(entry => entry.id === id)
    if (!target) fail('找不到这条反馈记录', 404)
    target.status = status
    target.updatedBy = { id: actor.id, name: actor.name }
    target.updatedAt = new Date().toISOString()
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(feedbackFile, data, etag)
    return { ok: true, item: target, revision: data.revision, items: data.items }
  })
}

export async function deleteFeedback(input, actor) {
  if (!actor?.id) fail('请先登录账号', 401)
  const id = clean(input?.id, 72)
  if (!id) fail('请指定要删除的反馈记录')

  return queueWrite(async () => {
    const { data, etag } = await readJson(feedbackFile, emptyFeedback, true)
    const idx = (data.items || []).findIndex(entry => entry.id === id)
    if (idx < 0) fail('找不到这条反馈记录', 404)
    const target = data.items[idx]
    const isOwner = target?.submitter?.id && target.submitter.id === actor.id
    if (!isOwner && !isSuperAdmin(actor)) {
      fail('只能删除自己提交的反馈，或由超级管理员删除', 403)
    }
    const [removed] = data.items.splice(idx, 1)
    data.revision = (Number(data.revision) || 0) + 1
    await writeJson(feedbackFile, data, etag)
    for (const file of removed?.attachments || []) {
      if (file?.id) await unlink(join(fileDir(), file.id)).catch(() => {})
    }
    return { ok: true, deletedId: id, revision: data.revision, items: data.items }
  })
}

export async function sendFeedbackFile(response, rawId, method = 'GET') {
  const id = typeof rawId === 'string' ? rawId.trim() : ''
  if (!/^[a-f0-9-]{36}\.(jpg|png|webp)$/i.test(id)) fail('附件地址无效', 400)
  const ext = id.split('.').pop().toLowerCase()
  const mime = extToMime[ext]
  if (!mime) fail('附件格式不支持', 400)
  const filePath = join(fileDir(), id)
  let info
  try {
    info = await stat(filePath)
  } catch {
    fail('找不到该截图附件', 404)
  }
  response.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': info.size,
    'Cache-Control': 'private, max-age=86400',
    'Content-Disposition': 'inline',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
  })
  if (method === 'HEAD') return response.end()
  await pipeline(createReadStream(filePath), response)
}
