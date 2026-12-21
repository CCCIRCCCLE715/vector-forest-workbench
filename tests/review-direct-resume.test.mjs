import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runVideoUpload } from '../src/review-transfer.js'
import { videoDigest } from '../src/review-upload.js'
import { createMockTosServer } from './mock-tos-server.mjs'

test('云端小视频首传无旧任务时，直接上传完整文件并提交', async t => {
  const calls = []
  class Request {
    upload = {}
    open(method) { this.method = method }
    setRequestHeader() {}
    send(body) {
      const input = this.method === 'POST' ? JSON.parse(body) : body
      calls.push(input)
      this.status = 200
      this.response = input.action === 'video.begin'
        ? { driver:'volc-tos', uploadMode:'single', id:'small', uploadUrl:'mock' }
        : { stages:[] }
      this.onload()
      this.onloadend()
    }
  }
  for (const [key, value] of Object.entries({window:new EventTarget(), XMLHttpRequest:Request})) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis,key,{value,configurable:true})
    t.after(() => original ? Object.defineProperty(globalThis,key,original) : delete globalThis[key])
  }
  const file = new File(['clip'], 'clip.mp4')
  const descriptor = {stageId:'stage', name:file.name, size:file.size}
  await runVideoUpload({file, descriptor}, new AbortController().signal, () => {}, () => {})
  assert.equal(calls[1], file)
  assert.equal(calls[2].action, 'video.commit')
  assert.equal(calls[2].input.videoId, 'small')
  assert.equal(calls.length, 3)
})

test('云端只允许内容相同的原片重用分片，同名等长且仅尾字节变化也重新上传', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'review-resume-'))
  const tos = await createMockTosServer()
  const env = {
    VERCEL:'0', WORKBENCH_DATA:dir, VOLC_TOS_REGION:tos.region, VOLC_TOS_BUCKET:tos.bucket,
    VOLC_TOS_PUBLIC_ENDPOINT:tos.endpoint, VOLC_TOS_INTERNAL_ENDPOINT:tos.endpoint,
    VOLC_TOS_ACCESS_KEY_ID:tos.ak, VOLC_TOS_SECRET_ACCESS_KEY:tos.sk,
  }
  const before = {...process.env}
  Object.assign(process.env,env)
  t.after(async () => {
    for (const key in env) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
    await tos.close()
    await rm(dir,{recursive:true,force:true})
  })
  const {beginVideo} = await import('../review.mjs')
  const stage = {id:'stage', videos:[{id:'old'}]}
  const prefix = Buffer.alloc(8 * 1024 * 1024)
  const input = {name:'clip.mp4', stageId:stage.id, size:prefix.length+1}
  const begin = (fileDigest, checkpoint) => beginVideo({stages:[stage]}, {...input,fileDigest,checkpoint}, {id:'user'})
  const first = await videoDigest(new File([prefix,'a'],input.name))
  const changed = await videoDigest(new File([prefix,'b'],input.name))
  const target = await begin(first)
  assert.equal((await fetch(target.partUrls[1], {method:'PUT',body:prefix})).status, 200)
  const resumed = await begin(first)
  assert.equal(resumed.id, target.id)
  assert.equal(resumed.fileDigest, first)
  assert.equal(resumed.uploadedParts.length, 1)
  const checkpoint = {id:target.id,uploadId:target.uploadId}
  for (const next of [await begin(changed), await begin(changed,checkpoint), await begin(undefined,checkpoint)]) {
    assert.notEqual(next.id, target.id)
    assert.deepEqual(next.uploadedParts, [])
  }
})

test('流畅版就绪只在暂停时自动切换，手选画质仍立即生效（源码检查）', async () => {
  const source = await readFile(new URL('../src/VideoReview.jsx', import.meta.url), 'utf8')
  assert.match(source, /if \(!playing && desired !== activeQuality\) \{\s*setActiveQuality\(desired\)/)
  assert.match(source, /setPreferred\(val\)\s*setActiveQuality\(val\)/)
})
