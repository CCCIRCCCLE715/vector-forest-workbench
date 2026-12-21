import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMockTosServer } from './mock-tos-server.mjs'

test('Step 2：火山云上海 TOS S3 V4 双端点签名、大文件分片直传、Range 秒定位、对象复制与无密钥本地回退', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-volc-tos-step2-'))
  const prevEnv = {
    WORKBENCH_DATA: process.env.WORKBENCH_DATA,
    VOLC_TOS_REGION: process.env.VOLC_TOS_REGION,
    VOLC_TOS_BUCKET: process.env.VOLC_TOS_BUCKET,
    VOLC_TOS_PUBLIC_ENDPOINT: process.env.VOLC_TOS_PUBLIC_ENDPOINT,
    VOLC_TOS_INTERNAL_ENDPOINT: process.env.VOLC_TOS_INTERNAL_ENDPOINT,
    VOLC_TOS_ACCESS_KEY_ID: process.env.VOLC_TOS_ACCESS_KEY_ID,
    VOLC_TOS_SECRET_ACCESS_KEY: process.env.VOLC_TOS_SECRET_ACCESS_KEY,
  }
  process.env.WORKBENCH_DATA = dir

  const {
    abortMultipartUpload,
    completeMultipartUpload,
    copyObject,
    deleteObjects,
    getObjectBuffer,
    getObjectStream,
    headObject,
    initiateMultipartUpload,
    isTosEnabled,
    listObjects,
    listUploadedParts,
    presignGetUrl,
    presignPutUrl,
    presignUploadPartUrl,
    putObject,
    tosConfig,
    tosStorageAdapter,
  } = await import('../volc-tos.mjs')
  const { closeDatabase, createDatabaseBackupSnapshot } = await import('../db.mjs')

  const mockPub = await createMockTosServer()

  t.after(async () => {
    closeDatabase(dir)
    await mockPub.close()
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  await t.test('1. 未配置 VOLC_TOS_BUCKET 时自动回退本地磁盘，支持 Range 分段读取、复制、列举与删除', async () => {
    delete process.env.VOLC_TOS_BUCKET
    assert.equal(isTosEnabled(), false)

    await putObject('review-videos/raw/st-local/v1.mp4', Buffer.from('0123456789ABCDEF'), 'video/mp4')
    await assert.doesNotReject(() => stat(join(dir, 'review-videos', 'raw', 'st-local', 'v1.mp4')))

    const head = await headObject('review-videos/raw/st-local/v1.mp4')
    assert.equal(head.size, 16)

    const partial = await getObjectStream('review-videos/raw/st-local/v1.mp4', { range: 'bytes=4-9' })
    assert.equal(partial.status, 206)
    assert.equal(partial.contentRange, 'bytes 4-9/16')
    const chunks = []
    for await (const c of partial.stream) chunks.push(c)
    assert.equal(Buffer.concat(chunks).toString('utf8'), '456789')

    await copyObject('review-videos/raw/st-local/v1.mp4', 'covers/final/p1/copy.mp4')
    assert.equal((await getObjectBuffer('covers/final/p1/copy.mp4')).toString('utf8'), '0123456789ABCDEF')

    const listed = await listObjects('review-videos/')
    assert.equal(listed.length, 1)
    assert.equal(listed[0].key, 'review-videos/raw/st-local/v1.mp4')

    await deleteObjects(['review-videos/raw/st-local/v1.mp4', 'covers/final/p1/copy.mp4'])
    assert.equal(await headObject('review-videos/raw/st-local/v1.mp4'), null)
  })

  await t.test('2. 正式上海虚拟主机域名生成标准 Virtual-Hosted S3 V4 预签名 URL', async () => {
    process.env.VOLC_TOS_REGION = 'cn-shanghai'
    process.env.VOLC_TOS_BUCKET = 'vf-workbench-prod'
    delete process.env.VOLC_TOS_PUBLIC_ENDPOINT
    delete process.env.VOLC_TOS_INTERNAL_ENDPOINT
    process.env.VOLC_TOS_ACCESS_KEY_ID = 'AK_PROD'
    process.env.VOLC_TOS_SECRET_ACCESS_KEY = 'SK_PROD'

    const cfg = tosConfig()
    assert.equal(cfg.internalEndpoint.host, 'vf-workbench-prod.tos-s3-cn-shanghai.ivolces.com')
    assert.equal(cfg.publicEndpoint.host, 'vf-workbench-prod.tos-s3-cn-shanghai.volces.com')
    const signedUrl = presignGetUrl('review-videos/smooth/stage-1/clip.mp4', { expiresIn: 1800 })
    const parsed = new URL(signedUrl)
    assert.equal(parsed.origin, 'https://vf-workbench-prod.tos-s3-cn-shanghai.volces.com')
    assert.equal(parsed.pathname, '/review-videos/smooth/stage-1/clip.mp4')
    assert.equal(parsed.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256')
    assert.match(parsed.searchParams.get('X-Amz-Credential'), /^AK_PROD\/\d{8}\/cn-shanghai\/s3\/aws4_request$/)
    assert.match(parsed.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/)
  })

  await t.test('3. 真实 HTTP 模拟 TOS 端到端校验：预签名直传、分片断点续传合并、Range 拖动进度条直链播放、草稿转定稿复制与数据库快照备份入桶', async () => {
    process.env.VOLC_TOS_REGION = mockPub.region
    process.env.VOLC_TOS_BUCKET = mockPub.bucket
    process.env.VOLC_TOS_PUBLIC_ENDPOINT = mockPub.endpoint
    process.env.VOLC_TOS_INTERNAL_ENDPOINT = mockPub.endpoint
    process.env.VOLC_TOS_ACCESS_KEY_ID = mockPub.ak
    process.env.VOLC_TOS_SECRET_ACCESS_KEY = mockPub.sk

    const putUrl = presignPutUrl('covers/drafts/draft-1.png', { expiresIn: 600 })
    const browserPut = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.from('PNG_DRAFT_DATA'),
    })
    assert.equal(browserPut.status, 200)

    await copyObject('covers/drafts/draft-1.png', 'covers/final/proj-99/draft-1.png', { deleteSource: true })
    assert.equal(await headObject('covers/drafts/draft-1.png'), null)
    assert.equal((await getObjectBuffer('covers/final/proj-99/draft-1.png')).toString('utf8'), 'PNG_DRAFT_DATA')

    const videoKey = 'review-videos/raw/st-9/big-video.mp4'
    const { uploadId } = await initiateMultipartUpload(videoKey, 'video/mp4')
    assert.ok(uploadId)

    const part1Url = presignUploadPartUrl(videoKey, { uploadId, partNumber: 1 })
    const part2Url = presignUploadPartUrl(videoKey, { uploadId, partNumber: 2 })

    const r1 = await fetch(part1Url, { method: 'PUT', body: Buffer.from('PART_ONE_') })
    assert.equal(r1.status, 200)
    const uploadedSoFar = await listUploadedParts(videoKey, uploadId)
    assert.equal(uploadedSoFar.length, 1)
    assert.equal(uploadedSoFar[0].partNumber, 1)
    assert.equal(uploadedSoFar[0].size, 9)

    const r2 = await fetch(part2Url, { method: 'PUT', body: Buffer.from('PART_TWO_END') })
    assert.equal(r2.status, 200)

    await completeMultipartUpload(videoKey, uploadId, [
      { partNumber: 2, etag: r2.headers.get('etag') },
      { partNumber: 1, etag: r1.headers.get('etag') },
    ])

    const playUrl = presignGetUrl(videoKey, { expiresIn: 900, responseContentType: 'video/mp4' })
    const rangePlay = await fetch(playUrl, { headers: { Range: 'bytes=9-16' } })
    assert.equal(rangePlay.status, 206)
    assert.equal(rangePlay.headers.get('content-range'), 'bytes 9-16/21')
    assert.equal(await rangePlay.text(), 'PART_TWO')

    const aborted = await initiateMultipartUpload('review-videos/raw/st-9/aborted.mp4', 'video/mp4')
    await abortMultipartUpload('review-videos/raw/st-9/aborted.mp4', aborted.uploadId)
    assert.equal(mockPub.uploads.has(aborted.uploadId), false)

    const { kvWrite } = await import('../db.mjs')
    kvWrite('workbench.json', { projects: [] })
    for (let d = 1; d <= 15; d++) {
      await createDatabaseBackupSnapshot({
        date: `2026-12-${String(d).padStart(2, '0')}`,
        keepCount: 14,
        storageAdapter: tosStorageAdapter,
      })
    }
    const backupsInTos = await listObjects('backups/db/workbench-')
    assert.equal(backupsInTos.length, 14)
    assert.equal(backupsInTos[0].key, 'backups/db/workbench-2026-12-02.sqlite.gz')
    assert.equal(backupsInTos[13].key, 'backups/db/workbench-2026-12-15.sqlite.gz')
  })
})
