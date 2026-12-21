import test from 'node:test'
import assert from 'node:assert/strict'
import { isTopicSearch, searchTopics, topicIndex, topicPrompt, topicReply } from '../src/agent-topics.js'

const cat = { id: 'cat-id', url: 'https://www.instagram.com/reel/ExampleVid2/?igsh=123', title: 'saved candy with my cat senses', sourceAuthor: 'sickmanai', recommendations: [{ text: '猫咪与狗狗穿着盔甲递上零食' }] }
const other = { id: 'racer', url: 'https://www.douyin.com/video/8000000000000000002', sourceDescription: '打字赛车游戏' }
const originalTopic = {
  id: 'orig-1',
  url: '',
  isOriginal: true,
  category: '选题',
  title: '多智能体并行审片工作流',
  description: '实测四人团队同屏批注省掉导出导回时间',
  angle: '拿一期真实商单掐表对比',
  tags: ['智能体', '审片实测'],
  meetingDecision: '已定题',
  meetingNote: '安排下周四重点拍',
  recommendations: [{ text: '痛点极强', author: '黄白' }],
}
const removed = { id: 'removed', url: 'https://example.com/removed', title: '猫咪', deletedAt: '2026-10-01' }
const history = { prompt: '帮我找小猫骑士', reply: '**[点击观看原视频](https://www.instagram.com/reel/ExampleVid2/)**\n[查看选题库封面](http://example.org/api/workbench?topicThumb=1&id=cat-id)' }
const index = topicIndex([other, cat, originalTopic, removed], [history])

test('可在最近 20 条以外按画面描述、作者、无外链原创选题、标签、角度与会议结论检索，不展示已删除记录', () => {
  const first = Array.from({ length: 45 }, (_, i) => ({ id: 'video' + i, url: 'https://example.com/' + i, title: '赛车教学' }))
  const all = topicIndex([...first, removed, cat, originalTopic], [history])
  for (const prompt of ['找穿着盔甲的猫咪', '查一下 sickmanai', '小猫骑士']) {
    assert.equal(searchTopics(all, prompt)[0].id, cat.id)
    assert.match(topicPrompt(all, prompt), /"id":"cat-id"/)
  }
  assert.equal(all.byId.size, 47)
  assert.equal(searchTopics(index, '找打字赛车')[0].id, 'racer')
  // 无外链原创选题、选题描述、切入角度、标签和会议结论均可被精准检索并渲染引用
  for (const q of ['找多智能体并行审片', '搜一下掐表对比', '查审片实测标签', '找已定题的选题']) {
    assert.equal(searchTopics(all, q)[0].id, originalTopic.id, q)
  }
  assert.deepEqual(topicReply('推荐先拍 [多智能体并行审片工作流](topic:orig-1)', index).items, [originalTopic])
  assert.equal(isTopicSearch('检查脚本里有没有错别字'), false)
})

test('原帖与封面引用合并到同一卡片，保留可以打开的外链', () => {
  const { parts, items } = topicReply(history.reply, index)
  assert.deepEqual(items, [cat])
  assert.equal(parts.find(p => p.href).href, 'https://www.instagram.com/reel/ExampleVid2/')
  assert.equal(parts.find(p => p.item).item, cat)
  assert.equal(parts.some(p => p.text.includes('**')), false)
})

test('按回复顺序筛选，支持混合平台、去重和直接链接', () => {
  const { items, parts } = topicReply('看 [猫咪](topic:cat-id) 和 https://www.douyin.com/?modal_id=8000000000000000002。还有 [同条](topic:racer)', index)
  assert.deepEqual(items, [cat, other])
  assert.equal(parts.find(p => p.href).href, 'https://www.douyin.com/?modal_id=8000000000000000002')
  assert.deepEqual(topicReply('https://www.instagram.com/sickmanai/reels/ExampleVid2/', index).items, [cat])
})

test('不渲染危险协议，不接受虚构编号、已删除原帖或非视频域名上的同名路径', () => {
  const result = topicReply('[执行](javascript:alert(1)) [假](topic:false) [删](topic:removed) https://fakeinstagram.com/reel/ExampleVid2/ https://user:pass@example.org/', index)
  assert.deepEqual(result.items, [])
  assert.deepEqual(result.parts.filter(p => p.href).map(p => p.href), ['https://fakeinstagram.com/reel/ExampleVid2/'])
})
