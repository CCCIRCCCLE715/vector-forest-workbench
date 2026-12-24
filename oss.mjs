// 兼容过渡层：原阿里云 OSS 硬编码已统一替换为火山云上海 TOS（volc-tos.mjs）。
import { Readable } from 'node:stream'
import {
  deleteObjects,
  getObjectStream,
  headObject,
  isTosEnabled,
  putObject,
  tosConfig,
} from './volc-tos.mjs'

export const ossConfig = tosConfig
export const isOssEnabled = isTosEnabled
export const ossPut = async (key, body, contentType = 'application/octet-stream') => {
  await putObject(key, body, contentType)
  return key
}
export const ossHead = key => headObject(key)
export const ossGet = async (key, opts = {}) => {
  const res = await getObjectStream(key, opts)
  if (!res) return null
  return {
    stream: res.stream ? Readable.toWeb(res.stream) : null,
    headers: res.headers,
    status: res.status,
  }
}
export const ossDelete = keys => deleteObjects(keys)
