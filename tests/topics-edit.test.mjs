import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isTopicOwner, matchesTopicScope, ownRecommendation, topicEditChanges, topicEditDraft,
} from '../src/topic-week.js'

const owner = { id: 'a', name: '甲' }
const contributor = { id: 'b', name: '乙' }
const namesake = { id: 'c', name: '甲' }

test('周表覆盖周四至次周三，忽略旧单日选择，全部周表不限制周次', () => {
  const week = { mode: 'week', week: '2026-11-26', date: '2026-11-30' }
  const dates = ['2026-11-25', '2026-11-26', '2026-11-30', '2026-12-02', '2026-12-03']
  const select = period => dates.filter(collectedOn => matchesTopicScope({ collectedOn }, period, 'all'))
  assert.deepEqual(select(week), ['2026-11-26', '2026-11-30', '2026-12-02'])
  assert.deepEqual(select({ ...week, week: 'all' }), dates)
})

test('周表、月份和已删除列表使用同一成员筛选规则', () => {
  const item = { owner, collectedOn: '2026-12-01', recommendations: [{ author: '乙' }] }
  const week = { mode: 'week', week: '2026-11-26' }
  assert.equal(matchesTopicScope(item, week, '甲'), true)
  assert.equal(matchesTopicScope(item, week, '乙'), true)
  assert.equal(matchesTopicScope(item, week, '丙'), false)
  assert.equal(matchesTopicScope(item, { mode: 'month', month: '2026-12' }, '乙'), true)
  assert.equal(matchesTopicScope(item, { mode: 'month', month: '2026-11' }, '甲'), false)
  const removed = { ...item, deletedAt: '2026-12-02' }
  assert.equal(matchesTopicScope(removed, week, 'all'), false)
  assert.equal(matchesTopicScope(removed, { mode: 'deleted' }, '乙'), true)
  assert.equal(matchesTopicScope(removed, { mode: 'deleted' }, '丙'), false)
})

test('仅有署名的旧选题保留归属，有账号的选题优先按账号判断', () => {
  const legacy = { recommendations: [{ author: '甲', text: '推荐' }] }
  assert.equal(isTopicOwner(legacy, owner), true)
  assert.equal(isTopicOwner(legacy, contributor), false)
  assert.equal(ownRecommendation(legacy, owner).text, '推荐')
  const current = { recommendations: [{ ...legacy.recommendations[0], accountId: owner.id }] }
  assert.equal(isTopicOwner(current, namesake), false)
  assert.equal(ownRecommendation(current, namesake), undefined)
})

test('多人推荐、编辑、收藏与删除保持对应成员和原始记录', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'vf-topic-edit-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  process.env.WORKBENCH_DATA = directory
  process.env.VERCEL = '0'
  const { addTopic, readTopics, setTopicDeleted, toggleTopicFavorite, updateTopic } = await import('../topics.mjs')
  const input = { url: 'https://example.invalid/topic', recommendation: '甲的原文', category: '选题' }
  const { collectedId: id } = await addTopic(input, owner)

  await t.test('收藏别人的选题只写入当前成员收藏，按成员查看收藏时也能看到他人作品', async () => {
    const { items: [item] } = await toggleTopicFavorite({ id, memberName: owner.name }, contributor)
    assert.deepEqual(item.favorites, [contributor.name])
    const favorites = { mode: 'favorites' }
    assert.equal(matchesTopicScope(item, favorites, 'all', contributor.name), true)
    assert.equal(matchesTopicScope(item, favorites, contributor.name, owner.name), true)
    assert.equal(matchesTopicScope(item, favorites, owner.name, contributor.name), false)
    assert.equal(matchesTopicScope(item, { mode: 'week', week: 'all' }, contributor.name, owner.name), false)
    assert.equal(matchesTopicScope({ ...item, deletedAt: '2026-12-01' }, favorites, contributor.name, owner.name), false)
  })

  await t.test('第二位推荐人只改分类时，不会覆盖任何推荐理由或同时更新的标题', async () => {
    const shared = await addTopic({ ...input, recommendation: '乙的原文' }, contributor)
    assert.equal(shared.collectedId, id)
    const draft = topicEditDraft(shared.items[0], contributor)
    assert.equal(draft.recommendation, '乙的原文')
    const changes = topicEditChanges({ ...draft, category: '参考' })
    assert.deepEqual(changes, { id, category: '参考' })
    await updateTopic({ id, title: '另一人已更新标题' }, owner)
    const { items: [item] } = await updateTopic(changes, contributor)
    assert.equal(item.title, '另一人已更新标题')
    assert.equal(item.category, '参考')
    assert.deepEqual(item.recommendations.map(rec => rec.text), ['甲的原文', '乙的原文'])
    const edited = await updateTopic(topicEditChanges({ ...draft, recommendation: '乙的修订' }), contributor)
    assert.deepEqual(edited.items[0].recommendations.map(rec => rec.text), ['甲的原文', '乙的修订'])
    assert.equal(edited.items[0].category, '参考')
  })

  await t.test('同名成员可改共享标题，不能改他人推荐理由、删除或恢复他人记录', async () => {
    const { items: [item] } = await readTopics()
    assert.equal(topicEditDraft(item, namesake).recommendation, undefined)
    await updateTopic({ id, title: '共享标题' }, namesake)
    await assert.rejects(updateTopic({ id, recommendation: '误操作' }, namesake), { status: 403 })
    await assert.rejects(setTopicDeleted({ id }, namesake), { status: 403 })
    await setTopicDeleted({ id }, owner)
    await assert.rejects(setTopicDeleted({ id, restore: true }, namesake), { status: 403 })
    await assert.rejects(updateTopic({ id, title: '过时编辑' }, contributor), { status: 404 })
    const restored = await setTopicDeleted({ id, restore: true }, owner)
    assert.equal(restored.items[0].title, '共享标题')
    assert.equal(restored.items[0].recommendations[0].text, '甲的原文')
  })
})
