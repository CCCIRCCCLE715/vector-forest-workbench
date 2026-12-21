import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalPostKey, favoriteKey, favoriteStart, screenFavorite, favoriteTheme } from '../src/favorite-rules.js'
import { shanghaiDate } from '../src/topic-week.js'

const dy = '8000000000000000004'
const xhs = '000000000000000000000003'
const xhsImg = '000000000000000000000008'
const row = { sourcePostId: 'douyin:' + dy, type: 'video', title: '用 Claude 做一个会动的网页', publishedAt: '2026-07-01' }

test('D3：按原帖发布日期筛选，放开小红书图文笔记并支持“不过滤主题关键词”开关', () => {
  assert.equal(favoriteStart('2026-10-29'), '2026-07-01')
  assert.equal(favoriteStart('2027-01-01'), '2026-10-01')
  const screen = (changes, opts) => screenFavorite({ ...row, ...changes }, '2026-10-29', opts)
  assert.ok(screen({}).theme)
  assert.ok(screen({ publishedAt: '2026-10-29' }).theme)
  assert.equal(screen({ publishedAt: '2026-06-30' }).skip, 'old')
  for (const publishedAt of ['2026-10-30', '2026-09-31', undefined, '']) {
    assert.equal(screen({ publishedAt, collectedOn: '2026-10-28' }).skip, 'unknown')
  }
  // 抖音仍要求视频；小红书允许 normal / image 图文笔记
  assert.equal(screen({ type: 'normal' }).skip, 'invalid')
  const redImageNote = screen({ sourcePostId: 'xiaohongshu:' + xhsImg, type: 'normal', title: 'ComfyUI 工作流排版拆解图' })
  assert.equal(redImageNote.theme, 'AI 与 AIGC')
  assert.equal(redImageNote.mediaType, 'image')
  // 开启 skipThemeFilter 时，非三大固定主题词的灵感也可正常入库
  assert.equal(screen({ title: '极简桌面灯光布置灵感' }).skip, 'unrelated')
  assert.equal(screen({ title: '极简桌面灯光布置灵感' }, { skipThemeFilter: true }).theme, '收藏灵感')
  assert.equal(screen({ sourcePostId: 'x:' + dy }).skip, 'invalid')
})

test('仅允许明确相关的标题、标签和正文，避免英文子串和通用教程', () => {
  for (const title of ['ＡＩ设计', 'AI工具', 'AIGC', '电影分镜', 'Web Coding', 'VibeCoding', '小程序开发', 'AI教程', 'ComfyUI 节点']) assert.ok(favoriteTheme(title), title)
  for (const title of ['咖啡拉花教程', 'rainy day', 'Taiwan', '旅行日常', '普通设计教程', 'AI换脸免责声明：本作品不含AI生成内容']) assert.equal(favoriteTheme(title), '', title)
  assert.ok(screenFavorite({ ...row, title: '实战记录', description: '#视频特效' }, '2026-10-02').theme)
})

test('不同链接、多平台分享参数统一为原帖唯一 ID', () => {
  for (const path of ['explore/', 'user/profile/alice/', 'discovery/item/', 'search_result/']) {
    assert.equal(favoriteKey({ url: 'https://www.xiaohongshu.com/' + path + xhs + '?xsec_token=secret' }), 'xiaohongshu:' + xhs)
  }
  assert.equal(favoriteKey({ url: 'https://www.douyin.com/?modal_id=' + dy }), row.sourcePostId)
  assert.equal(favoriteKey({ resolvedUrl: 'https://www.iesdouyin.com/share/video/' + dy + '/', url: 'https://v.douyin.com/abc' }), row.sourcePostId)
  assert.equal(favoriteKey({ url: 'https://notdouyin.com/video/' + dy }), '')
  assert.equal(canonicalPostKey('https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007'), 'bilibili:BV1xx411c7mD')
  assert.equal(canonicalPostKey('https://www.bilibili.com/video/BV1xx411c7mD?p=3'), 'bilibili:BV1xx411c7mD:p3')
  assert.equal(canonicalPostKey('https://youtu.be/dQw4w9WgXcQ?si=abc'), 'youtube:dQw4w9WgXcQ')
  assert.equal(canonicalPostKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12s'), 'youtube:dQw4w9WgXcQ')
  assert.equal(canonicalPostKey('https://twitter.com/openai/status/1800000000000000001?s=20'), 'x:1800000000000000001')
})

test('同批和跨账号去重，支持小红书图文与不过滤主题同步，不复活已删除卡片', async t => {
  process.env.WORKBENCH_DATA = await mkdtemp(join(tmpdir(), 'vf-fav-'))
  t.after(() => rm(process.env.WORKBENCH_DATA, { recursive: true, force: true }))
  const { importFavorites, readTopics, setTopicDeleted } = await import('../topics.mjs')
  const { writeJson } = await import('../storage.mjs')
  const existing = { id: 'legacy', url: 'https://www.xiaohongshu.com/discovery/item/' + xhs, category: '选题', recommendations: [{ text: '成员建议' }] }
  await writeJson('topics.json', { revision: 5, items: [existing] })
  const a = { id: 'one', name: '甲' }, b = { id: 'two', name: '乙' }
  const fresh = { ...row, owner: b, publishedAt: shanghaiDate(), url: 'https://www.douyin.com/?private=secret', cover: 'https://example.com/cover' }
  const redImg = { sourcePostId: 'xiaohongshu:' + xhsImg, type: 'normal', title: '极简杂志排版参考', publishedAt: shanghaiDate() }
  const input = { accountId: a.id, items: [fresh, fresh, { ...fresh, sourcePostId: 'xiaohongshu:' + xhs }, { ...fresh, title: '一日三餐' }, { ...fresh, publishedAt: '' }] }
  assert.throws(() => importFavorites(input, b), { status: 403 })
  assert.deepEqual(await importFavorites(input, a), { added: 1, duplicates: 2, skipped: 2 })

  // 开启 skipThemeFilter 同步小红书图文笔记，归入参考视频库并标记 mediaType === 'image'
  const imgRes = await importFavorites({ accountId: a.id, skipThemeFilter: true, items: [redImg] }, a)
  assert.equal(imgRes.added, 1)

  const { items } = await readTopics()
  const savedImg = items.find(i => i.sourcePostId === 'xiaohongshu:' + xhsImg)
  assert.equal(savedImg.mediaType, 'image')
  assert.equal(savedImg.category, '参考')

  const savedDy = items.find(i => i.sourcePostId === 'douyin:' + dy)
  assert.deepEqual(savedDy.owner, a)
  assert.equal(savedDy.category, '参考')
  assert.equal(savedDy.url, 'https://www.douyin.com/video/' + dy)
  assert.equal(savedDy.thumbnail, undefined)
  assert.equal(savedDy.recommendations[0].accountId, a.id)

  await setTopicDeleted({ id: savedDy.id }, a)
  const before = await readTopics()
  assert.equal((await importFavorites({ ...input, accountId: b.id }, b)).added, 0)
  assert.deepEqual(await readTopics(), before)
})
