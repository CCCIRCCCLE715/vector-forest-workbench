import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCover } from '../src/cover-agent.js'

// Build a minimal valid PNG of arbitrary width x height for exact aspect-ratio verification.
function makePngDataUrl(width, height) {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = buf => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(typeAndData), 0)
    return Buffer.concat([len, typeAndData, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const rawRows = Buffer.alloc(height * (1 + width * 3))
  const idat = deflateSync(rawRows)
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
  return 'data:image/png;base64,' + png.toString('base64')
}

const dir = await mkdtemp(join(tmpdir(), 'cover-codex-'))
Object.assign(process.env, { WORKBENCH_DATA: dir, VERCEL: '0', OSS_BUCKET: '' })
const { saveCodexCover, saveLayoutCover, switchHorizontalVariant, finalizeCover, listCoverHistory } = await import('../cover.mjs')
const actor = { id: 'designer', name: '编辑' }
const verticalPortrait = 'data:image/jpeg;base64,' + (await readFile(new URL('../public/cover-faces/portrait.jpg', import.meta.url))).toString('base64')
const wide16x9 = makePngDataUrl(480, 270)
const wide4x3 = makePngDataUrl(400, 300)
const job = { actorId: actor.id, jobId: 'a'.repeat(32), projectId: 'A', image: verticalPortrait, ratio: '3:4' }
test.after(() => rm(dir, { recursive: true, force: true }))

test('同一任务重复补存只落一份原图，校验真实横竖宽高比，并拦截过期补存覆盖新重做横版', async () => {
  await assert.rejects(saveCodexCover({ ...job, image: 'data:image/jpeg;base64,YWJj' }, actor), { status: 422 })
  // Reject landscape image submitted as 3:4 vertical
  await assert.rejects(saveCodexCover({ ...job, jobId: '1'.repeat(32), image: wide16x9, ratio: '3:4' }, actor), { status: 422 })
  await assert.rejects(saveCodexCover(job, { id: 'other' }), { status: 409 })

  const [a, b] = await Promise.all([saveCodexCover(job, actor), saveCodexCover(job, actor)])
  assert.equal(a.id, b.id)
  assert.equal((await readdir(join(dir, 'cover-images'))).length, 1)
  assert.equal((await listCoverHistory('project:A')).length, 1)

  // Reject vertical portrait image disguised as 16:9 horizontal
  const badHorizontal = { ...job, id: a.id, sourceUrl: a.imageUrl, ratio: '16:9', image: verticalPortrait, jobId: 'c'.repeat(32) }
  await finalizeCover(a)
  await assert.rejects(saveCodexCover(badHorizontal, actor), { status: 422 })

  // Valid 16:9 horizontal succeeds
  const horizontalA = { ...job, id: a.id, sourceUrl: a.imageUrl, ratio: '16:9', image: wide16x9, jobId: 'b'.repeat(32) }
  const variant = await saveCodexCover(horizontalA, actor)
  assert.deepEqual(await saveCodexCover(horizontalA, actor), variant)
  assert.equal((await readdir(join(dir, 'cover-images'))).length, 2)
  assert.ok(variant.variants['16:9'].imageUrl)

  // Redo 16:9 with new job B, then verify delayed reconnect retry of older job X cannot overwrite B
  const horizontalB = { ...horizontalA, jobId: 'd'.repeat(32), previousVariantJobId: 'b'.repeat(32) }
  const afterB = await saveCodexCover(horizontalB, actor)
  assert.equal(afterB.variants['16:9'].jobId, 'd'.repeat(32))
  assert.equal(afterB.variantHistory['16:9'][0].jobId, 'b'.repeat(32))

  const staleRetry = { ...horizontalA, jobId: 'e'.repeat(32), reconnect: true, previousVariantJobId: 'b'.repeat(32) }
  await assert.rejects(saveCodexCover(staleRetry, actor), { status: 409 })

  // Can switch back to previous horizontal version
  const reverted = await switchHorizontalVariant({ id: a.id, ratio: '16:9', historyIndex: 0 })
  assert.equal(reverted.variants['16:9'].jobId, 'b'.repeat(32))
})

test('独立图片排版支持一次保存 3:4 + 16:9 + 4:3 全套三画幅并直接设为项目定稿', async () => {
  const vertical3x4 = makePngDataUrl(300, 400)
  const saved = await saveLayoutCover({
    projectId: 'LAYOUT_P1',
    coverTitle: '排版大字',
    subtitle: '高清副标',
    style: '清爽知识博主',
    titles: ['排版测试标题'],
    post: '排版测试正文 #AI设计',
    finalize: true,
    images: {
      '3:4': vertical3x4,
      '16:9': wide16x9,
      '4:3': wide4x3,
    },
  }, actor)
  assert.equal(saved.item.isFinal, true)
  assert.equal(saved.item.docKey, 'project:LAYOUT_P1')
  assert.ok(saved.item.imageUrl)
  assert.ok(saved.item.variants['16:9'].imageUrl)
  assert.ok(saved.item.variants['4:3'].imageUrl)
})

test('保存回执丢失自动补存，限额或取消绝不重发生图，诊断不含素材', async t => {
  const reports = [], jobs = []
  let count = 0
  const bridge = { postMessage: async () => [{ image: verticalPortrait, width: 768, height: 1024 }, { code: 'quota' }, { code: 'cancel' }][count++] }
  globalThis.window = { webkit: { messageHandlers: { coverCodex: bridge } }, dispatchEvent: () => {} }
  t.after(() => { delete globalThis.window })
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const input = JSON.parse(opts.body)
    if (input.action === 'agent.recordRun') {
      reports.push(input.input)
      return Response.json({})
    }
    jobs.push(input.jobId)
    const record = await saveCodexCover(input, actor)
    if (jobs.length === 1) throw new Error('network')
    return Response.json(record)
  })
  const invoke = () => runCover({
    actorId: actor.id,
    ratio: '3:4',
    prompt: '不应上报',
    reference: async () => verticalPortrait,
    metadata: { titles: [], post: '不应上报' },
    status: () => {},
  })
  assert.ok((await invoke()).item.imageUrl)
  assert.equal(count, 1)
  assert.equal(jobs.length, 2)
  assert.equal(jobs[0], jobs[1])
  await assert.rejects(invoke(), /额度/)
  assert.equal((await invoke()).cancelled, true)
  assert.equal(count, 3)
  assert.equal(reports.length, 2)
  assert.doesNotMatch(JSON.stringify(reports), /不应上报|base64/)
})
