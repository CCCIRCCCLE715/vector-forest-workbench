import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { skillSummary, skillUpdateDate } from '../src/skill-summary.js'

test('Skill 使用北京时间的更新日期，不把上传或当前日期当作更新时间', () => {
  assert.equal(skillUpdateDate({ updatedAt: '2026-12-09T16:01:00Z' }), '2026-12-10')
  assert.equal(skillUpdateDate({ createdAt: '2026-12-10' }), '')
  assert.equal(skillUpdateDate({ updatedAt: 'unknown' }), '')
})

test('内置用途短句覆盖团队目录，保留原说明供编辑和搜索', async () => {
  const catalog = JSON.parse(await readFile(new URL('../skills/builtin-skills.json', import.meta.url), 'utf8'))
  for (const entry of catalog) {
    const summary = skillSummary(Object.freeze(entry))
    assert.ok(summary.length > 5 && summary.length <= 24, entry.slug)
    assert.doesNotMatch(summary, /^(?:本|该)\s*Skill|^用于|暂无用途|https?:|\.zip|…/i)
    assert.notEqual(summary, entry.description)
  }
})

test('保留手写用途，成员上传即使与内置标识相同也能显示自己的说明', () => {
  const skill = { slug: 'huangbai-script', description: '为播客整理采访提纲。' }
  assert.equal(skillSummary(skill), '为播客整理采访提纲')
  assert.equal(skillSummary({ ...skill, builtin: true, descriptionSource: 'manual' }), '为播客整理采访提纲')
})

test('长用途保留首个完整动作，短句保留必要信息', () => {
  const description = '该 Skill 用于批量校对视频字幕，逐条记录时间码和修改意见，并写入团队共享的飞书表格。支持多种字幕格式。'
  assert.equal(skillSummary({ description }), '批量校对视频字幕')
  assert.equal(skillSummary({ description: '用途：根据脚本，生成配图。支持中文。' }), '根据脚本，生成配图')
  assert.equal(skillSummary({ description: '转换 .srt 文件为 .vtt 格式。' }), '转换 .srt 文件为 .vtt 格式')
})

test('没有可用说明时不展示文件清单', () => {
  assert.equal(skillSummary({}), '暂无用途说明')
  assert.equal(skillSummary({ description: '样例：包含 2 个技能文件（SKILL.md），用于辅助团队完成对应工作流任务。' }), '暂无用途说明')
})
