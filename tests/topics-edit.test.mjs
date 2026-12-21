import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isTopicFavorited, isTopicOwner, itemActiveWeeks, matchesTopicScope,
  ownRecommendation, topicEditChanges, topicEditDraft,
} from '../src/topic-week.js'

const owner = { id: 'a', name: '甲' }
const contributor = { id: 'b', name: '乙' }
const namesake = { id: 'c', name: '甲' }

test('周表覆盖周四至次周三，历史视频在本周重新推荐也会进入本周周表', () => {
  const week = { mode: 'week', week: '2026-11-26', date: '2026-11-30' }
  const dates = ['2026-11-25', '2026-11-26', '2026-11-30', '2026-12-02', '2026-12-03']
  const select = period => dates.filter(collectedOn => matchesTopicScope({ collectedOn }, period, 'all'))
  assert.deepEqual(select(week), ['2026-11-26', '2026-11-30', '2026-12-02'])
  assert.deepEqual(select({ ...week, week: 'all' }), dates)

  // 10 月收录的老视频在 12 月被队友重新手动推荐，12 月当周选题会也能直接看到
  const reRecommended = {
    collectedOn: '2026-10-08',
    recommendations: [
      { author: '甲', text: '十月首推', createdAt: '2026-10-08T04:00:00Z' },
      { author: '乙', text: '十二月结合新功能重推', createdAt: '2026-12-19T06:00:00Z' },
    ],
  }
  assert.deepEqual(itemActiveWeeks(reRecommended), ['2026-10-08', '2026-12-17'])
  assert.equal(matchesTopicScope(reRecommended, { mode: 'week', week: '2026-12-17' }, 'all'), true)
  assert.equal(matchesTopicScope(reRecommended, { mode: 'week', week: '2026-10-08' }, 'all'), true)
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

test('多人推荐增删改、同名账号收藏隔离与并发编辑冲突保护', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'vf-topic-edit-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  process.env.WORKBENCH_DATA = directory
  process.env.VERCEL = '0'
  const { addTopic, readTopics, setTopicDeleted, toggleTopicFavorite, updateTopic } = await import('../topics.mjs')
  const input = { url: 'https://example.invalid/topic', recommendation: '甲的原文', category: '选题' }
  const { collectedId: id } = await addTopic(input, owner)

  await t.test('同名不同账号收藏互不串号，按个人或全队查看收藏均准确', async () => {
    await toggleTopicFavorite({ id }, owner)
    const { items: [afterOwnerFav] } = await readTopics()
    assert.equal(isTopicFavorited(afterOwnerFav, owner), true)
    assert.equal(isTopicFavorited(afterOwnerFav, namesake), false)

    // 同名成员 namesake 点击收藏不会取消 owner 的收藏，而是独立加入自己的收藏
    const { items: [afterBothFav] } = await toggleTopicFavorite({ id }, namesake)
    assert.equal(isTopicFavorited(afterBothFav, owner), true)
    assert.equal(isTopicFavorited(afterBothFav, namesake), true)

    await toggleTopicFavorite({ id }, owner)
    const { items: [onlyNamesake] } = await readTopics()
    assert.equal(isTopicFavorited(onlyNamesake, owner), false)
    assert.equal(isTopicFavorited(onlyNamesake, namesake), true)
    assert.equal(matchesTopicScope(onlyNamesake, { mode: 'favorites' }, 'team', owner.name, owner.id), true)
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

  await t.test('每位成员可独立添加、修改和删除自己的 1 条推荐理由，绝不覆盖同名他人的理由，且并发旧版本保存触发 409 冲突保护', async () => {
    const { items: [before] } = await readTopics()
    assert.equal(topicEditDraft(before, namesake).recommendation, undefined)

    // namesake 直接补充自己的 1 条推荐理由，不会动到同名 owner 的“甲的原文”
    const withNamesake = await updateTopic({ id, recommendation: '同名新成员自己的理由' }, namesake)
    assert.deepEqual(withNamesake.items[0].recommendations.map(r => [r.accountId, r.text]), [
      ['a', '甲的原文'],
      ['b', '乙的修订'],
      ['c', '同名新成员自己的理由'],
    ])

    // namesake 删除自己的推荐理由，owner 与 contributor 的理由完好保留
    const afterRemoveRec = await updateTopic({ id, removeRecommendation: true }, namesake)
    assert.deepEqual(afterRemoveRec.items[0].recommendations.map(r => r.text), ['甲的原文', '乙的修订'])

    // 并发冲突保护：传入过期的 expectedItemRevision 时拒绝静默覆盖
    const staleRevision = (afterRemoveRec.items[0].itemRevision || 1) - 1
    await assert.rejects(
      updateTopic({ id, title: '过期版本覆盖', expectedItemRevision: staleRevision }, contributor),
      { status: 409 }
    )

    // G1 平级删除与恢复，且已删除期间若有人重新提交同一链接则自动恢复不留双卡
    await setTopicDeleted({ id }, namesake)
    await assert.rejects(updateTopic({ id, title: '已删不可编辑' }, contributor), { status: 404 })
    const reAdded = await addTopic({ url: input.url, category: '参考', recommendation: '重新激活该参考', upsertOwnRecommendation: true }, namesake)
    assert.equal(reAdded.restored, true)
    assert.equal(reAdded.items.filter(i => !i.deletedAt).length, 1)
  })
})
