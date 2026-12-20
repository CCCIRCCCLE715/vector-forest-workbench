export const directionOptions=[
  { id:'subject', label:'突出主体', prompt:'突出主体：放大前景核心主体与关键结果道具，画面焦点一眼锁定。' },
  { id:'perspective', label:'强透视效果', prompt:'强透视效果：使用广角、近大远小纵深或仰拍/俯拍机位，强化空间冲击力。' },
  { id:'funny', label:'搞笑抽象', prompt:'搞笑抽象：加入反差幽默、夸张表情或脑洞视觉隐喻，制造一眼发笑的记忆点。' },
  { id:'composition', label:'强调构图', prompt:'强调构图：突出画面几何秩序、视觉引导线、前后层次或左右对比张力。' },
]

// The editor, submit handler and API all use the same creative requirements.
const field = text => typeof text === 'string' ? text.trim().slice(0, 240) : ''

export function coverCreative(input, selected) {
  const creative = {
    firstSight: field(input?.firstSight),
    highlight: field(input?.highlight),
    idea: field(input?.idea),
  }
  const options = directionOptions.filter(item => Array.isArray(selected) && selected.includes(item.id))
  const issue = !creative.firstSight ? '请填写视觉主体'
    : !creative.highlight ? '请填写视频看点'
    : !creative.idea ? '请填写画面创意'
    : !options.length ? '请至少选择一个构图方向' : ''
  return {
    creative, issue,
    directions: options.map(item => item.id),
    direction: options.map(item => item.prompt).join(' '),
  }
}
