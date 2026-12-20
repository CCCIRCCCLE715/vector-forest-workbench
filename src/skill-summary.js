const dateFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
})

export function skillUpdateDate(skill) {
  if (!skill?.updatedAt) return ''
  const date = new Date(skill.updatedAt)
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

  // Only shorten at a complete action. Keep lists, lead-ins and unbroken prose intact.
  const [first] = sentence.split('，')
  const action = /^(?:自动|批量|一键)?(?:生成|提取|制作|整理|拆分|汇总|分析|检查|标记|校对|导出|同步|创建|撰写|改写|翻译|转换|识别|编写).{2,}/
  return action.test(first) ? first : sentence
}
