const dateFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
})

export const SKILL_CATEGORY_TABS = [
  ['all', '全部'],
  ['planning', '策划'],
  ['production', '制作'],
  ['operations', '运营'],
  ['general', '通用'],
]

export const SKILL_CATEGORY_OPTIONS = SKILL_CATEGORY_TABS.filter(([key]) => key !== 'all')

const categoryLabels = Object.fromEntries(SKILL_CATEGORY_OPTIONS)
const categoryRank = {
  planning: 0,
  production: 1,
  operations: 2,
  general: 3,
}

const builtinWorkflowRank = {
  'video-collect': 0,
  'huangbai-script': 1,
  'huangbai-aroll-maker': 0,
  'huangbai-broll-maker': 1,
  'huangbai-video-editor': 2,
  'huangbai-videocheck': 3,
  'huangbai-cover-and-copy': 4,
  'short-video-cover-generator': 5,
  'huangbai-guoshen': 0,
}

const legacyNameMap = new Map([
  ['黄白写稿', '写稿'],
  ['黄白做 B-roll 配画', 'B-roll 配画'],
  ['黄白 B-roll 配画', 'B-roll 配画'],
  ['黄白 Broll Maker', 'B-roll 配画'],
  ['黄白封面设计与文案', '封面设计与文案'],
  ['黄白封面与文案', '封面设计与文案'],
  ['黄白 A-roll 口播制作', 'A-roll 口播制作'],
  ['黄白成片剪辑', '成片剪辑'],
  ['黄白视频拆表与审片批注', '视频拆表与审片批注'],
])

export function cleanSkillDisplayName(name) {
  const raw = typeof name === 'string' ? name.trim() : ''
  if (!raw) return ''
  if (legacyNameMap.has(raw)) return legacyNameMap.get(raw)
  const stripped = raw.replace(/^黄白的?(?:做\s*)?/, '').trim()
  return stripped || raw
}

export function skillDisplayName(skill) {
  if (!skill) return ''
  const raw = typeof skill.name === 'string' ? skill.name.trim() : ''
  if (legacyNameMap.has(raw)) return legacyNameMap.get(raw)
  if (skill.builtin) return cleanSkillDisplayName(raw)
  return raw
}

export function sortSkillsByCategory(items) {
  if (!Array.isArray(items)) return []
  return [...items].sort((a, b) => {
    const ca = categoryRank[a?.category] ?? categoryRank.general
    const cb = categoryRank[b?.category] ?? categoryRank.general
    if (ca !== cb) return ca - cb

    const wa = Object.prototype.hasOwnProperty.call(builtinWorkflowRank, a?.slug) ? builtinWorkflowRank[a.slug] : 999
    const wb = Object.prototype.hasOwnProperty.call(builtinWorkflowRank, b?.slug) ? builtinWorkflowRank[b.slug] : 999
    if (wa !== wb) return wa - wb

    const ta = Date.parse(a?.updatedAt || '') || 0
    const tb = Date.parse(b?.updatedAt || '') || 0
    if (tb !== ta) return tb - ta

    return String(a?.name || '').localeCompare(String(b?.name || ''), 'zh-CN')
  })
}

export function skillCategoryLabel(category) {
  return categoryLabels[category] || '通用'
}

function isValidCalendarYmd(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const probe = new Date(Date.UTC(year, month - 1, day))
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  )
}

export function skillUpdateDate(skill) {
  const raw = typeof skill?.updatedAt === 'string' ? skill.updatedAt.trim() : ''
  if (!raw) return ''

  // Validate explicit YYYY-MM-DD prefix so impossible dates like 2026-02-30 never roll over
  const ymdPrefix = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(raw)
  if (ymdPrefix) {
    const y = Number(ymdPrefix[1])
    const m = Number(ymdPrefix[2])
    const d = Number(ymdPrefix[3])
    if (!isValidCalendarYmd(y, m, d)) return ''
    if (raw.length === 10) return `${ymdPrefix[1]}-${ymdPrefix[2]}-${ymdPrefix[3]}`
  }

  // If timestamp lacks explicit timezone (Z or ±HH:MM), interpret consistently as Beijing time (+08:00)
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)
  const normalized = !hasTz && /^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(raw)
    ? raw.replace(' ', 'T') + '+08:00'
    : raw

  const date = new Date(normalized)
  return Number.isFinite(date.getTime()) ? dateFormatter.format(date) : ''
}

// Short display copy only. Keep the full descriptions for editing and search.
const builtinSummaries = new Map([
  ['huangbai-script', '按黄白的风格撰写、改写和审校视频脚本'],
  ['huangbai-broll-maker', '按口播脚本制作录屏、动画和补充镜头'],
  ['huangbai-cover-and-copy', '根据脚本生成封面、小红书标题和正文'],
  ['short-video-cover-generator', '提炼视频看点，设计封面创意和构图'],
  ['huangbai-aroll-maker', '剪掉卡壳和重录片段，整理口播音轨'],
  ['huangbai-video-editor', '在剪映里合成口播、配画和字幕'],
  ['huangbai-videocheck', '把视频拆成分镜表，同步审片意见到飞书'],
  ['huangbai-guoshen', '标出可能影响过审的片段，给出修改建议'],
  ['video-collect', '汇总各平台的点赞和收藏，去重后存入选题库'],
])

const incompleteClauseEnding = /(?:之?[后前时中]|的时候|之后|之前|期间|以内|以外|条件下|情况下)$/
const completeActionLead = /^(?:自动|批量|一键)?(?:生成|提取|制作|整理|拆分|汇总|分析|检查|标记|校对|导出|同步|创建|撰写|改写|翻译|转换|识别|编写|管理|查询|搜索|收集|设计|录制|剪辑|优化).{3,}/

export function skillSummary(skill) {
  const description = typeof skill?.description === 'string' ? skill.description.trim() : ''
  const builtin = skill?.builtin && builtinSummaries.get(skill.slug)
  if (builtin && (skill.descriptionSource === 'builtin' || !description)) return builtin
  // The server's last-resort description lists file names, not a purpose.
  if (!description || /包含 \d+ 个技能文件.*用于辅助团队完成对应工作流任务/.test(description)) {
    return builtin || '暂无用途说明'
  }

  const text = description
    .replace(/^(?:用途(?:说明)?\s*[：:]\s*)?(?:(?:该|本|这个)\s*(?:skill|技能|工具)\s*)?(?:主要用于|用于|可以帮助你|可以帮你|可以)?\s*/i, '')
    .replace(/\s+/g, ' ')
  const [sentence] = text.split(/[。！？；]|[.!?;](?=\s|$)/)
  if (sentence.length <= 30) return sentence || description

  const clauses = sentence.split('，').map(s => s.trim()).filter(Boolean)
  const [first, second] = clauses
  if (first && first.length >= 6 && first.length <= 28 && completeActionLead.test(first) && !incompleteClauseEnding.test(first)) {
    return first
  }
  if (first && second) {
    const pair = `${first}，${second}`
    if (pair.length <= 38 && !incompleteClauseEnding.test(second)) return pair
  }
  return sentence
}
