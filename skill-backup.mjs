import { createHash } from 'node:crypto'
import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'

async function entries(dir) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

const versionName = /^(\d{13})-([a-f0-9]{64})\.zip$/

// 当前包与历史包按内容去重。只清理本次已成功同步的技能，避免本地缺失时误删桶内副本。
export async function backupSkillPackages(dataDir, storage) {
  const root = join(dataDir, 'skill-packages')
  const keys = []
  const removedKeys = []
  for (const entry of await entries(root)) {
    if (!entry.isFile() || !/^[a-zA-Z0-9_-]+\.zip$/.test(entry.name)) continue
    const id = entry.name.slice(0, -4)
    const prefix = `backups/skills/${id}/`
    const remote = (await storage.listObjects(prefix))
      .map(item => typeof item === 'string' ? item : item.key)
      .filter(key => key.startsWith(prefix) && versionName.test(key.slice(prefix.length)))
      .sort().reverse()
    const history = join(root, 'versions', id)
    const versions = (await entries(history))
      .filter(file => file.isFile() && versionName.test(file.name))
      .map(file => file.name).sort().reverse()
    const keep = new Map()
    for (const name of [entry.name, ...versions]) {
      const current = name === entry.name
      const handle = await open(join(current ? root : history, name), 'r')
      try {
        // 当前包的临时文件先写入、旧包后归档，不能只依赖当前文件的修改时间。
        const stamp = current
          ? Math.max(Math.floor((await handle.stat()).mtimeMs), Number(versions[0]?.slice(0, 13) || 0) + 1)
          : versionName.exec(name)[1]
        const bytes = await handle.readFile()
        const hash = createHash('sha256').update(bytes).digest('hex')
        if (!bytes.length || (!current && !name.endsWith(`-${hash}.zip`))) {
          throw new Error(`技能包内容校验失败：${name}`)
        }
        if (keep.has(hash)) continue
        const key = `${prefix}${stamp}-${hash}.zip`
        if (!remote.includes(key)) await storage.putObject(key, bytes, 'application/zip')
        keep.set(hash, key)
        if (keep.size === 3) break
      } finally {
        await handle.close()
      }
    }
    for (const key of remote) {
      if (keep.size === 3) break
      const hash = versionName.exec(key.slice(prefix.length))[2]
      if (!keep.has(hash)) keep.set(hash, key)
    }
    const retained = [...keep.values()]
    keys.push(...retained)
    removedKeys.push(...remote.filter(key => !retained.includes(key)))
  }
  return { keys, removedKeys }
}
