import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('桌面改装版更新分发接口：鉴权上传、完整性校验、版本比较与断点下载', async t => {
  const tmpData = await mkdtemp(join(tmpdir(), 'vf-orca-upd-test-'))
  const prevData = process.env.WORKBENCH_DATA
  const prevKey = process.env.VF_AUTOMATION_API_KEY
  const prevTosBucket = process.env.VOLC_TOS_BUCKET
  process.env.WORKBENCH_DATA = tmpData
  process.env.VF_AUTOMATION_API_KEY = 'test-secret-orca-sync-key-12345'
  delete process.env.VOLC_TOS_BUCKET

  const { api } = await import('../server.mjs')
  const srv = createServer((req, res) => api(req, res))
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  const base = `http://127.0.0.1:${port}`

  t.after(async () => {
    await new Promise(resolve => srv.close(resolve))
    if (prevData === undefined) delete process.env.WORKBENCH_DATA
    else process.env.WORKBENCH_DATA = prevData
    if (prevKey === undefined) delete process.env.VF_AUTOMATION_API_KEY
    else process.env.VF_AUTOMATION_API_KEY = prevKey
    if (prevTosBucket !== undefined) process.env.VOLC_TOS_BUCKET = prevTosBucket
    await rm(tmpData, { recursive: true, force: true }).catch(() => {})
  })

  // 1) 未上架前返回 hasUpdate: false
  const emptyFeed = await fetch(`${base}/api/orca-desktop-release?arch=arm64&currentVersion=1.4.323`).then(r => r.json())
  assert.equal(emptyFeed.ok, true)
  assert.equal(emptyFeed.hasUpdate, false)

  // 2) 未带自动化密钥上传必须返回 401
  const unauthRes = await fetch(`${base}/api/orca-desktop-release/upload-init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: '1.4.324', size: 2048, sha256: 'a'.repeat(64) }),
  })
  assert.equal(unauthRes.status, 401)

  // 3) 模拟两分片上传并校验 SHA-256
  const pkgBytes = Buffer.alloc(12 * 1024)
  for (let i = 0; i < pkgBytes.length; i++) pkgBytes[i] = (i * 31 + 7) & 0xff
  const sha256 = createHash('sha256').update(pkgBytes).digest('hex')

  const initRes = await fetch(`${base}/api/orca-desktop-release/upload-init`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-vf-automation-key': 'test-secret-orca-sync-key-12345',
    },
    body: JSON.stringify({
      version: '1.4.324',
      patchRevision: 2,
      arch: 'arm64',
      size: pkgBytes.length,
      sha256,
      partSize: 5 * 1024 * 1024,
      notes: '同步官方 1.4.324 并保留工作台',
    }),
  }).then(r => r.json())
  assert.equal(initRes.ok, true)
  assert.equal(initRes.mode, 'local-parts')
  assert.equal(initRes.partCount, 1)

  const partRes = await fetch(`${base}/api/orca-desktop-release/upload-part?uploadId=${encodeURIComponent(initRes.uploadId)}&partNumber=1`, {
    method: 'PUT',
    headers: { 'x-vf-automation-key': 'test-secret-orca-sync-key-12345' },
    body: pkgBytes,
  }).then(r => r.json())
  assert.equal(partRes.ok, true)

  const compRes = await fetch(`${base}/api/orca-desktop-release/upload-complete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-vf-automation-key': 'test-secret-orca-sync-key-12345',
    },
    body: JSON.stringify({ mode: 'local-parts', uploadId: initRes.uploadId }),
  }).then(r => r.json())
  assert.equal(compRes.ok, true)
  assert.equal(compRes.release.version, '1.4.324')

  // 4) 旧版本 1.4.323 检查应发现更新；同版本修订号更低 (patch=1 < 2) 也应发现更新；同版本同修订号不提示更新
  const oldClient = await fetch(`${base}/api/orca-desktop-release?arch=arm64&currentVersion=1.4.323&currentPatch=2`).then(r => r.json())
  assert.equal(oldClient.hasUpdate, true)
  assert.equal(oldClient.latest.version, '1.4.324')
  assert.equal(oldClient.latest.sha256, sha256)

  const oldPatchClient = await fetch(`${base}/api/orca-desktop-release?arch=arm64&currentVersion=1.4.324&currentPatch=1`).then(r => r.json())
  assert.equal(oldPatchClient.hasUpdate, true)
  assert.equal(oldPatchClient.latest.version, '1.4.324.2')

  const latestClient = await fetch(`${base}/api/orca-desktop-release?arch=arm64&currentVersion=1.4.324&currentPatch=2`).then(r => r.json())
  assert.equal(latestClient.hasUpdate, false)

  // 5) 下载完整包与 Range 分段下载核验
  const dlBuf = Buffer.from(await fetch(oldClient.latest.downloadUrl).then(r => r.arrayBuffer()))
  assert.equal(dlBuf.length, pkgBytes.length)
  assert.equal(createHash('sha256').update(dlBuf).digest('hex'), sha256)

  const rangeRes = await fetch(oldClient.latest.downloadUrl, { headers: { Range: 'bytes=100-299' } })
  assert.equal(rangeRes.status, 206)
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer())
  assert.deepEqual(rangeBuf, pkgBytes.subarray(100, 300))
})
