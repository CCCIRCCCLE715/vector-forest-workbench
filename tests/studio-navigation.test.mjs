import test from 'node:test'
import assert from 'node:assert/strict'
import { isStudioStepChange } from '../src/studio-navigation.js'
import { workflowGroups } from '../src/studio-model.js'

test('同一项目切换任务、阶段和历史记录时保留当前位置', () => {
  const routes = ['studio', 'studio/a', ...workflowGroups.flatMap(group => group.items.map(item => 'studio/a/' + item.key))]
  for (const from of routes) {
    for (const to of routes.slice(2)) {
      assert.ok(isStudioStepChange(from, to))
      assert.ok(isStudioStepChange(to, from))
    }
  }
})

test('更换项目或切换栏目仍使用原来的页面导航', () => {
  for (const [from, to] of [
    ['studio/a/topic', 'studio/b/demo'], ['studio/a/topic', 'studio/b'],
    ['studio','studio/b'], ['studio/a/topic', 'topics/a'], ['review/a/b', 'studio/a/aroll'],
    ['cover/a', 'cover/b'], ['review/a/b', 'review/a/c'],
  ]) {
    assert.equal(isStudioStepChange(from, to), false)
    assert.equal(isStudioStepChange(to, from), false)
  }
})
