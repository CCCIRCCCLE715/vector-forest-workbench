import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'

const dir = await mkdtemp(join(tmpdir(), 'studio-preview-'))
test.after(() => rm(dir, { recursive: true, force: true }))
Object.assign(process.env, { WORKBENCH_DATA: dir, VERCEL: '0' })
const { downloadStudioFile, topicPreview } = await import('../studio-files.mjs')
const id = randomUUID()
const files = [{ id, name: '参考.mp4', size: 8 }]
const project = { workflow: { steps: { topic: { files } } } }
const demo = { workflow: { steps: { demo: { files } } } }
await mkdir(join(dir, 'studio-previews'))
await mkdir(join(dir, 'studio-files'))
await writeFile(join(dir, 'studio-files', id), 'original')
await writeFile(join(dir, 'studio-previews', id + '.jpg'), 'poster')
await writeFile(join(dir, 'studio-previews', id + '.mp4'), '0123456789')

async function request(kind, range, method = 'GET', source = project) {
  const chunks = []
  const response = new Writable({ write(chunk, _, done) { chunks.push(chunk); done() } })
  response.writeHead = (status, headers) => Object.assign(response, { status, headers })
  await downloadStudioFile(response, source, id, { method, headers: { range } }, kind)
  return { status: response.status, headers: response.headers, body: Buffer.concat(chunks).toString() }
}

test('选题视频预览必须属于当前项目和节点，即使已有缓存也不可跨项目访问', async () => {
  await assert.rejects(topicPreview({}, id, 'video'), { status: 404 })
  await assert.rejects(topicPreview(demo, id, 'poster'), { status: 404 })
  await assert.rejects(topicPreview(project, id, 'other'), { status: 400 })
  for (const source of [project, demo]) {
    const file = await request(null, undefined, 'GET', source)
    assert.match(file.headers['Content-Disposition'], /^attachment/)
    assert.equal(file.body, 'original')
  }
})

test('预览图和视频独立于原片，支持浏览器探测、进度跳转和尾部读取', async () => {
  const poster = await request('poster')
  assert.equal(poster.headers['Content-Type'], 'image/jpeg')
  assert.equal(poster.body, 'poster')
  const head = await request('video', undefined, 'HEAD')
  assert.equal(head.headers['Content-Type'], 'video/mp4')
  assert.equal(head.headers['Content-Length'], 10)
  assert.equal(head.headers['Content-Disposition'], 'inline')
  assert.equal(head.body, '')
  for (const [range, body] of [['0-1','01'], ['4-6','456'], ['8-','89'], ['-3','789'], ['9-99','9']]) {
    const result = await request('video', 'bytes=' + range)
    assert.equal(result.status, 206)
    assert.equal(result.body, body)
    assert.equal(result.headers['Content-Length'], body.length)
    assert.match(result.headers['Content-Range'], /^bytes .+\/10$/)
  }
  for (const range of ['bytes=10-', 'bytes=8-2', 'bytes=-0', 'bytes=-', 'bad']) {
    assert.equal((await request('video', range)).status, 416)
  }
})
