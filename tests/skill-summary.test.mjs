import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { SKILL_CATEGORY_OPTIONS, skillCategoryLabel, skillSummary, skillUpdateDate } from '../src/skill-summary.js'

test('Skill 使用北京时间的更新日期，拒绝非法日历顺延并兼容无时区时间', () => {
  assert.equal(skillUpdateDate({ updatedAt: '2026-12-09T16:01:00Z' }), '2026-12-10')
  assert.equal(skillUpdateDate({ updatedAt: '2026-12-10 00:30:00' }), '2026-12-10')
  assert.equal(skillUpdateDate({ updatedAt: '2026-02-30' }), '')
  assert.equal(skillUpdateDate({ updatedAt: '2026-02-30T10:00:00Z' }), '')
  assert.equal(skillUpdateDate({ createdAt: '2026-12-10' }), '')
  assert.equal(skillUpdateDate({ updatedAt: 'unknown' }), '')
})

test('内置目录全部归入四大阶段分类，用途短句简洁可读', async () => {
  const catalog = JSON.parse(await readFile(new URL('../skills/builtin-skills.json', import.meta.url), 'utf8'))
  const validCategories = new Set(SKILL_CATEGORY_OPTIONS.map(([k]) => k))
  for (const entry of catalog) {
    assert.ok(validCategories.has(entry.category), `${entry.slug} category=${entry.category}`)
    assert.ok(['策划', '制作', '运营', '通用'].includes(skillCategoryLabel(entry.category)))
    const summary = skillSummary(Object.freeze(entry))
    assert.ok(summary.length > 5 && summary.length <= 24, entry.slug)
    assert.doesNotMatch(summary, /^(?:本|该)\s*Skill|^用于|暂无用途|https?:|\.zip|…/i)
    assert.notEqual(summary, entry.description)
  }
})

test('保留手写或新包更新后的用途，不再死锁内置旧短句', () => {
  const skill = { slug: 'huangbai-script', description: '为播客整理采访提纲。' }
  assert.equal(skillSummary(skill), '为播客整理采访提纲')
  assert.equal(skillSummary({ ...skill, builtin: true, descriptionSource: 'manual' }), '为播客整理采访提纲')
  assert.equal(skillSummary({ ...skill, builtin: true, descriptionSource: 'doc' }), '为播客整理采访提纲')
})

test('长用途保留完整动作，不把时间状语前半句截成残句', () => {
  const description = '该 Skill 用于批量校对视频字幕，逐条记录时间码和修改意见，并写入团队共享的飞书表格。支持多种字幕格式。'
  assert.equal(skillSummary({ description }), '批量校对视频字幕')
  assert.equal(
    skillSummary({ description: '生成字幕后，按时间码逐条检查错别字与时间轴偏移，并自动输出飞书修订清单。' }),
    '生成字幕后，按时间码逐条检查错别字与时间轴偏移',
  )
  assert.equal(skillSummary({ description: '用途：根据脚本，生成配图。支持中文。' }), '根据脚本，生成配图')
  assert.equal(skillSummary({ description: '转换 .srt 文件为 .vtt 格式。' }), '转换 .srt 文件为 .vtt 格式')
})

test('没有可用说明时不展示文件清单', () => {
  assert.equal(skillSummary({}), '暂无用途说明')
  assert.equal(skillSummary({ description: '样例：包含 2 个技能文件（SKILL.md），用于辅助团队完成对应工作流任务。' }), '暂无用途说明')
})
