import test from 'node:test'
import assert from 'node:assert/strict'
import { finishVideoUpload, uploadEstimate, uploadVideoParts } from '../src/review-upload.js'
import { videoReplacementPrompt } from '../src/model.js'

const uploaded = { stageId: 'stage-a', videoId: 'new', name: 'new.mp4', size: 120 }

test('上传速度与剩余时间按本次传输计算，刚开始和传完后不显示估算', () => {
  assert.equal(uploadEstimate(400000, 1000000, 500), '')
  assert.equal(uploadEstimate(4500000, 10000000, 3000), '1.5 MB/s · 剩余约 7 秒')
  assert.equal(uploadEstimate(1500000, 90000000, 2000), '750 KB/s · 剩余约 2 分钟')
  assert.equal(uploadEstimate(400000, 0, 8000), '')
})

test('线路稳定时动态扩大片段，连续发送全部原片字节，兼容固定分段服务', async () => {
  const mb = 1024 * 1024
  const file = { size:806027309, slice:(start,end)=>({start,end}) }
  for (const [maxPartSize, expected] of [[32*mb,26],[undefined,97]]) {
    const target = { partSize:8*mb, maxPartSize }
    let sent = 0
    let count = 0
    await uploadVideoParts({ file, target, offset:0 }, async ({start,end},range) => {
      assert.equal(start,sent)
      assert.ok(end-start <= (maxPartSize || target.partSize))
      assert.equal(range, 'bytes '+start+'-'+(end-1)+'/'+file.size)
      sent = end
      count++
    }, () => {})
    assert.equal(sent,file.size)
    assert.equal(count,expected)
  }
})

test('慢网先发小段并缩短等待，网络恢复后扩大片段', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const file = { size:32, slice:(start,end)=>end-start }
  const target = { initialPartSize:4, minPartSize:1, partSize:8, maxPartSize:16, resumes:[] }
  const sizes = []
  await uploadVideoParts({file,target,offset:0}, async size => {
    sizes.push(size)
    now += sizes.length <= 3 ? 20000 : 1000
  }, () => {})
  assert.deepEqual(sizes,[4,2,1,1,2,4,8,10])
})

function replacement(id) {
  const message = videoReplacementPrompt({ id, name: id + '.mp4', review: { status: 'submitted' } })
  return Object.assign(new Error(message), { status: 409, code: 'VIDEO_REPLACEMENT_REQUIRED', replaceVideoId: id })
}

test('其他人先提交时，取消替换不会再次提交，原上传可以复用', async () => {
  const calls = []
  const commit = async input => {
    calls.push(input)
    if (input.replaceVideoId !== 'v1') throw replacement('v1')
    return 'saved'
  }
  await assert.rejects(finishVideoUpload(uploaded, commit, message => {
    assert.match(message, /v1\.mp4.*未完成的审核/)
    return false
  }), /已保留原有版本/)
  assert.deepEqual(calls, [uploaded])
  assert.equal(await finishVideoUpload(uploaded, commit, () => true), 'saved')
  assert.deepEqual(calls[2], { ...uploaded, replaceVideoId: 'v1' })
  assert.equal(uploaded.replaceVideoId, undefined)
})

test('两位成员均同意替换 V1 时，后提交者必须重新确认 V2', async () => {
  const ids = ['v1', 'v2', 'v3']
  const commit = async input => {
    if (input.replaceVideoId !== ids[0]) throw replacement(ids[0])
    ids.shift()
    ids.push(input.videoId)
    return input.videoId
  }
  const prompts = []
  const results = await Promise.allSettled(['v4', 'v5'].map(videoId =>
    finishVideoUpload({ ...uploaded, videoId, replaceVideoId: 'v1' }, commit, message => {
      prompts.push(message)
      return false
    })))
  assert.deepEqual(results.map(item => item.status), ['fulfilled', 'rejected'])
  assert.deepEqual(ids, ['v2', 'v3', 'v4'])
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /v2\.mp4/)
})

test('替换目标缺失或遇到其他错误时，不会默许替换', async () => {
  for (const error of [replacement(undefined), Object.assign(new Error('无法保存'), {status: 500})]) {
    let attempts = 0
    await assert.rejects(finishVideoUpload(uploaded, async () => {
      attempts++
      throw error
    }, () => assert.fail('不应询问替换')), failure => failure === error)
    assert.equal(attempts, 1)
  }
})
