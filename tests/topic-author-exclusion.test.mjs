import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shanghaiDate } from '../src/topic-week.js'

process.env.WORKBENCH_AUTHOR_HANDLE = 'example_creator'
process.env.WORKBENCH_DOUYIN_IDS = '20000000001,local-author'
process.env.WORKBENCH_RED_UID = '000000000000000000000001'
const { isOwnAuthor, screenFavorite } = await import('../src/favorite-rules.js')

const dy = '8000000000000000002'
const red = '000000000000000000000003'
const redUid = '000000000000000000000001'
const today = shanghaiDate()
const video = { type: 'video', sourcePostId: 'douyin:' + dy, likes: 3600, title: '@黄白 分享 AI 设计', publishedAt: today }
const actor = { id: 'one', name: '黄白', username: 'hb' }

test('D1：采用「平台账号编号 + 昵称清单」双保险排除本人作品，且空作者不会误命中', () => {
  const screen = fields => screenFavorite({ ...video, ...fields }, today)
  for (const author of ['黄白', '＠黃白', ' 黄\u200b白 ', '黄白AIGC', '设计师黄白', '@example_creator']) {
    assert.equal(screen({ author }).skip, 'own', author)
  }
  // 编号命中（改昵称仍排除）
  assert.equal(screen({ author: '新昵称', authorId: '20000000001' }).skip, 'own')
  assert.equal(screen({ sourcePostId: 'xiaohongshu:' + red, authorId: redUid }).skip, 'own')
  // 双保险：即使平台返回了未配置的另一种编号，只要昵称明确是黄白/黄白AIGC，依然自动排除不漏网
  assert.equal(screen({ author: '黄白', authorId: '1234567890' }).skip, 'own')
  assert.equal(screen({ sourcePostId: 'xiaohongshu:' + red, author: '黄白AIGC', authorId: '999999999999999999999999' }).skip, 'own')
  // 非本人相似昵称与正文提及不误拦，无作者普通链接也不误拦
  assert.equal(isOwnAuthor('', '', 'douyin'), false)
  assert.equal(isOwnAuthor(undefined, undefined, undefined), false)
  assert.ok(screen({ author: '小黄白' }).theme)
  assert.ok(screen({ author: '其他作者', description: '黄白' }).theme)
})

test('已排除原帖不能通过其他成员、分享口令、不同链接或还原再次入库', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-own-'))
  process.env.WORKBENCH_DATA = dir
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { writeJson, readJson } = await import('../storage.mjs')
  const { addTopic, importFavorites, readTopics, setTopicDeleted, enrichTopic } = await import('../topics.mjs')
  const old = { id: 'old', owner: actor, sourcePostId: video.sourcePostId, url: 'https://www.douyin.com/video/' + dy }
  await writeJson('topics.json', { revision: 1, items: [], excluded: [old] })
  const add = url => addTopic({ url, category: '参考', recommendation: '开头用结果引入，值得参考。' }, actor)
  for (const url of [
    'https://www.douyin.com/?modal_id=' + dy,
    'https://x.com/example_creator/status/1234',
    'https://twitter.com/example_creator/status/5678',
    '看看【黄白的作品】 https://v.douyin.com/test/',
    '看看【黄白AIGC的作品】真标题 https://v.douyin.com/test/',
    '【案例 - 黄白 | 小红书】 https://xhslink.com/test',
    'https://www.xiaohongshu.com/user/profile/' + redUid + '/' + red,
  ]) {
    await assert.rejects(async () => add(url), /黄白本人/)
  }
  await assert.rejects(setTopicDeleted({ id: 'old', restore: true }, actor), { status: 404 })
  const other = { id: 'two', name: '乙' }
  assert.deepEqual(
    await importFavorites({ accountId: 'two', items: [video, { ...video, sourcePostId: 'xiaohongshu:' + red, author: '黄白' }] }, other),
    { added: 0, duplicates: 0, skipped: 2 }
  )
  const saved = await add('https://example.com/post')
  assert.equal(saved.items[0].owner.name, '黄白')
  assert.equal(saved.excluded, undefined)
  assert.deepEqual(await readTopics(), { revision: 2, items: saved.items })
  const data = (await readJson('topics.json')).data
  data.items.push({ id: 'short', url: 'https://v.douyin.com/test/' })
  await writeJson('topics.json', data)
  t.mock.method(globalThis, 'fetch', async () => ({ url: old.url }))
  const result = await enrichTopic({ id: 'short' })
  assert.equal(result.excludedOwn, true)
  assert.deepEqual(result.items, saved.items)
  assert.equal((await readJson('topics.json')).data.excluded.length, 2)
})
