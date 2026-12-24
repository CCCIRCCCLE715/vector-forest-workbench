import { resolve, join } from 'node:path'
import { BlobNotFoundError, BlobPreconditionFailedError, del, get, head, put } from '@vercel/blob'
import { fileURLToPath } from 'node:url'
import { kvDelete, kvListKeys, kvRead, kvWrite, kvWriteBatch, resolveDataDirectory } from './db.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
export const cloud = process.env.VERCEL === '1'
export const directory = process.env.WORKBENCH_DATA ? resolve(process.env.WORKBENCH_DATA) : join(root, 'data')
export const getDataDirectory = () => resolveDataDirectory()
export const storagePrefix = cloud && process.env.VERCEL_ENV === 'preview' ? 'preview-review/' : ''

export function fail(message, status = 400, code = '') {
  throw Object.assign(new Error(message), { status, ...(code ? { code } : {}) })
}

export async function readJson(path, empty = () => null, forWrite = false) {
  if (!cloud) {
    const res = kvRead(path, { forWrite })
    if (!res.exists) {
      return forWrite
        ? { data: empty(), exists: false, etag: null }
        : { data: empty(), exists: false }
    }
    return forWrite
      ? { data: res.data, exists: true, etag: res.etag }
      : { data: res.data, exists: true }
  }
  let version
  if (forWrite) {
    try {
      version = await head(path)
    } catch (error) {
      if (error instanceof BlobNotFoundError) return { data: empty(), exists: false }
      throw error
    }
  }
  const result = await get(path, { access: 'private', useCache: false })
  if (!result) return { data: empty(), exists: false }
  const data = await new Response(result.stream).json()
  if (forWrite && (await head(path)).etag !== version.etag) fail('数据已更新，请刷新后再保存', 409)
  return { data, exists: true, etag: version?.etag }
}

export async function writeJson(path, data, etag) {
  if (cloud) {
    try {
      await put(path, JSON.stringify(data), {
        access: 'private',
        allowOverwrite: Boolean(etag),
        ...(etag ? { ifMatch: etag } : {}),
        addRandomSuffix: false,
        contentType: 'application/json',
      })
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError || /already exists/i.test(error.message)) {
        fail('数据已更新，请刷新后再保存', 409)
      }
      throw error
    }
    return
  }
  const res = kvWrite(path, data, etag)
  if (res.conflict) {
    fail('数据已更新，请刷新后再保存', 409)
  }
}

export async function writeJsonBatch(entries = []) {
  const list = Array.isArray(entries) ? entries.filter(e => e && e.path) : []
  if (!list.length) return
  if (cloud) {
    for (const entry of list) {
      await writeJson(entry.path, entry.data, entry.etag)
    }
    return
  }
  const res = kvWriteBatch(list.map(e => ({ key: e.path, data: e.data, etag: e.etag })))
  if (res.conflict) {
    fail('数据已更新，请刷新后再保存', 409)
  }
}

export async function deleteJson(path) {
  if (cloud) {
    const keys = (Array.isArray(path) ? path : [path]).filter(Boolean)
    if (keys.length) await del(keys).catch(() => {})
    return
  }
  kvDelete(path)
}

export async function listJsonKeys(prefix = '') {
  if (cloud) return []
  return kvListKeys(prefix)
}
