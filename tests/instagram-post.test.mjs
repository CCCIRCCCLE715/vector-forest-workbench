import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
process.env.WORKBENCH_AUTHOR_HANDLE = 'example_creator'
const { instagramCode } = await import('../src/favorite-rules.js')

const code = 'ExampleVid1'
const ownCode = 'OwnCreatorVid'
const url = 'https://www.instagram.com/reel/' + code + '/?igsh=share'
const ownUrl = 'https://www.instagram.com/reel/' + ownCode + '/'
const owner = { id: 'one', name: '甲' }
const teammate = { id: 'other', name: '乙' }
const post = { code, author: 'video_author', timestamp: 1797075789, likes: 202214, title: 'Goal 100 WPM Achieve', duration: 33.111656 }

test('只读取原帖编号对应的数据，忽略后续推荐视频和相似域名', async () => {
  assert.equal(instagramCode(url), code)
  assert.equal(instagramCode('https://instagram.com/name/reels/' + code), code)
  assert.equal(instagramCode('https://otherinstagram.com/reel/' + code), undefined)
  const source = await readFile(new URL('../macos-app/instagram-reader.js', import.meta.url), 'utf8')
  const media = {
    code, user: { username: post.author }, caption: { text: post.title + '\n#tags' }, taken_at: post.timestamp,
    like_count: post.likes, video_dash_manifest: '<MPD mediaPresentationDuration="PT33.111656S">',
  }
  const document = { querySelectorAll: () => [{ textContent: JSON.stringify([{ ...media, code: 'next', like_count: 1 }, media]) }], querySelector: () => null }
  const read = runInNewContext(source + '\ninstagramPost', { document, location: { pathname: '/reels/' + code + '/' } })
  assert.deepEqual(JSON.parse(JSON.stringify(await read(code))), post)
  assert.equal(await read('next'), null)
})

test('团队成员均可补充匹配原帖，识别出黄白本人作品时自动移入排除库', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-instagram-'))
  process.env.WORKBENCH_DATA = dir
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { writeJson, readJson } = await import('../storage.mjs')
  const { updateTopic, readTopics } = await import('../topics.mjs')
  const item = { id: 'one', owner, url, parseStatus: 'partial', recommendations: [{ text: '推荐理由' }] }
  const ownItem = { id: 'own-ig', owner, url: ownUrl, parseStatus: 'partial', recommendations: [{ text: '误收本人' }] }
  const original = { revision: 2, items: [item, { ...item, id: 'two', title: '编辑过的标题' }, ownItem], excluded: [{ id: 'excluded' }] }
  await writeJson('topics.json', original)
  const apply = (fields, actor = owner, id = 'one') => updateTopic({ id, instagram: { ...post, ...fields } }, actor)

  await assert.rejects(apply({ code: 'unrelated' }), /原帖不一致/)
  await assert.rejects(apply({ cover: 'bad' }), /无效/)
  await assert.rejects(apply({ timestamp: -1 }), /发布日期/)

  const cover = Buffer.concat([Buffer.from([255, 216, 255]), Buffer.alloc(600)])
  // G1：团队其他成员也可为卡片补充原帖信息
  await apply({ cover: cover.toString('base64'), videoUrl: 'https://invalid.example/test' }, teammate, 'one')
  await apply({ likes: 0 }, owner, 'two')

  // D1：Instagram 原帖补全识别出黄白本人账号时，自动从列表剔除并归入 excluded
  const excludedRes = await updateTopic({ id: 'own-ig', instagram: { ...post, code: ownCode, author: 'example_creator' } }, owner)
  assert.equal(excludedRes.excludedOwn, true)

  const { items } = await readTopics()
  assert.equal(items.length, 2)
  assert.deepEqual(items[0], { ...item, title: post.title, sourceAuthor: post.author, publishedAt: '2026-12-12', likes: post.likes, duration: 33, hasThumb: true, parseStatus: 'done' })
  assert.equal(items[1].title, '编辑过的标题')
  assert.equal(items[1].likes, 0)
  assert.deepEqual(await readFile(join(dir, 'topic-thumbs', 'one.jpg')), cover)
  assert.equal((await readJson('topics.json')).data.excluded.length, 2)
})
