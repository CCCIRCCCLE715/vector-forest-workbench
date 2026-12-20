import './team-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyzeScheduleImpact, projectCategories, projectOwnerIds } from '../src/model.js'

test('项目类型和负责人辅助函数兼容单值与多选数组', () => {
  assert.deepEqual(projectCategories({ category: 'AIGC 类' }), ['AIGC 类'])
  assert.deepEqual(projectCategories({ category: 'AIGC 类', categories: ['设计类', 'Coding 类', '设计类'] }), ['设计类', 'Coding 类'])
  assert.deepEqual(projectOwnerIds({ ownerId: 'u1' }), ['u1'])
  assert.deepEqual(projectOwnerIds({ ownerId: 'u1', ownerIds: ['u2', 'u3', 'u2'] }), ['u2', 'u3'])
  assert.deepEqual(projectOwnerIds({ ownerId: '', ownerIds: [] }), [])
})

test('发布日撞期分析覆盖多选负责人中的所有成员', () => {
  const data = {
    members: [{ id: 'u1', name: '成员甲' }, { id: 'u2', name: '成员乙' }],
    projects: [
      { id: 'p1', name: '项目一', status: '已排期', end: '2026-12-20', endPeriod: 'pm', ownerId: 'u1', ownerIds: ['u1', 'u2'] },
      { id: 'p2', name: '项目二', status: '已排期', end: '2026-12-22', endPeriod: 'pm', ownerId: 'u2', ownerIds: ['u2'] },
    ],
    stages: [
      { id: 's1', projectId: 'p1', kind: '发布／发稿', name: '发布／发稿', status: '未开始', ownerId: '' },
      { id: 's2', projectId: 'p2', kind: '发布／发稿', name: '发布／发稿', status: '未开始', ownerId: '' },
    ],
  }
  const impact = analyzeScheduleImpact(data, 'p1', '2026-12-22', 'pm', ['u1', 'u2'])
  assert.equal(impact.requiresConfirm, true)
  assert.equal(impact.ownerConflicts.length, 1)
  assert.equal(impact.ownerConflicts[0].ownerId, 'u2')
})

test('服务端项目保存支持类型与负责人多选并兼容旧单选格式', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-multiselect-'))
  process.env.WORKBENCH_DATA = dir
  const { api } = await import('../server.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  const endpoint = `http://127.0.0.1:${server.address().port}/api/workbench`

  const loginRes = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'account.signIn', input: { email: 'member1@example.org', password: 'member-test-pass' } }),
  })
  assert.equal(loginRes.status, 200)
  const cookie = loginRes.headers.get('set-cookie').split(';')[0]
  const headers = { 'Content-Type': 'application/json', Cookie: cookie }

  const loginRes2 = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'account.signIn', input: { email: 'member2@example.org', password: 'member-test-pass' } }),
  })
  assert.equal(loginRes2.status, 200)

  const initial = await (await fetch(endpoint, { headers })).json()
  const [m1, m2] = initial.members
  assert.ok(m1 && m2)

  // 创建多类型 + 多负责人项目
  const createRes = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'project.save',
      revision: initial.revision,
      input: {
        name: '双人多类型项目',
        month: '2026-12',
        category: 'AIGC 类',
        categories: ['AIGC 类', '设计类'],
        ownerId: m1.id,
        ownerIds: [m1.id, m2.id],
        status: '未排期',
        start: '',
        end: '',
        startPeriod: 'am',
        endPeriod: 'pm',
        platforms: ['小红书'],
        link: '',
        note: '',
      },
    }),
  })
  assert.equal(createRes.status, 200)
  const afterCreate = await createRes.json()
  const created = afterCreate.projects.find(p => p.name === '双人多类型项目')
  assert.ok(created)
  assert.deepEqual(created.categories, ['AIGC 类', '设计类'])
  assert.equal(created.category, 'AIGC 类')
  assert.deepEqual(created.ownerIds, [m1.id, m2.id])
  assert.equal(created.ownerId, m1.id)

  // 清空所有类型应被拒绝
  const emptyCatRes = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'project.save',
      id: created.id,
      revision: afterCreate.revision,
      input: { ...created, categories: [], category: '' },
    }),
  })
  assert.equal(emptyCatRes.status, 400)

  // 允许清空负责人为待分配（空数组）
  const unassignedRes = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'project.save',
      id: created.id,
      revision: afterCreate.revision,
      input: { ...created, ownerIds: [], ownerId: '' },
    }),
  })
  assert.equal(unassignedRes.status, 200)
  const afterUnassigned = await unassignedRes.json()
  const updated = afterUnassigned.projects.find(p => p.id === created.id)
  assert.deepEqual(updated.ownerIds, [])
  assert.equal(updated.ownerId, '')

  // 兼容旧单选提交
  const legacyRes = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'project.save',
      id: created.id,
      revision: afterUnassigned.revision,
      input: {
        name: updated.name,
        month: updated.month,
        category: 'Coding 类',
        ownerId: m2.id,
        status: '未排期',
        start: '',
        end: '',
        startPeriod: 'am',
        endPeriod: 'pm',
        platforms: [],
        link: '',
        note: '',
      },
    }),
  })
  assert.equal(legacyRes.status, 200)
  const afterLegacy = await legacyRes.json()
  const legacyUpdated = afterLegacy.projects.find(p => p.id === created.id)
  assert.deepEqual(legacyUpdated.categories, ['Coding 类'])
  assert.deepEqual(legacyUpdated.ownerIds, [m2.id])
})
