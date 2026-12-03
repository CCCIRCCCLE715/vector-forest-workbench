import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, resolve, join } from 'node:path'
import { BlobNotFoundError, BlobPreconditionFailedError, get, head, put } from '@vercel/blob'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
export const cloud = process.env.VERCEL === '1'
export const directory = process.env.WORKBENCH_DATA ? resolve(process.env.WORKBENCH_DATA) : join(root, 'data')
export const storagePrefix = cloud && process.env.VERCEL_ENV === 'preview' ? 'preview-review/' : ''

export function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status })
}

export async function readJson(path, empty, forWrite = false) {
  if (!cloud) {
    try {
      return { data: JSON.parse(await readFile(join(directory, path), 'utf8')), exists: true }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return { data: empty(), exists: false }
    }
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
  const file = join(directory, path)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(file), randomUUID() + '.tmp')
  await writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600 })
  await rename(temporary, file)
}
