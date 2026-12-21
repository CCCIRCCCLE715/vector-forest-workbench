export const directionOptions = [
  { id: 'subject', label: '突出主体', prompt: '突出主体：放大前景核心主体与关键结果道具，画面焦点一眼锁定。' },
  { id: 'perspective', label: '强透视效果', prompt: '强透视效果：使用广角、近大远小纵深或仰拍/俯拍机位，强化空间冲击力。' },
  { id: 'funny', label: '搞笑抽象', prompt: '搞笑抽象：加入反差幽默、夸张表情或脑洞视觉隐喻，制造一眼发笑的记忆点。' },
  { id: 'composition', label: '强调构图', prompt: '强调构图：突出画面几何秩序、视觉引导线、前后层次或左右对比张力。' },
]

export const coverStyleOptions = [
  { id: 'auto', label: 'AI 自动匹配风格', summary: '根据脚本主题从 8 套黄白封面风格中自动匹配最合适的一套' },
  { id: 'cinematic', label: '电影感大片风', summary: '片场、故事场景或电影帧做核心视觉物，前中后景分明，人物脸部有清楚主光' },
  { id: 'education', label: '清爽知识博主风', summary: '明亮真实的讲解场景，暖白与清透蓝为主，只留一个核心道具，大标题清楚压顶' },
  { id: 'comparison', label: '夸张对比冲击风', summary: '前后对比一眼可辨，一侧普通、一侧清楚展示成果，保留真实画面差异' },
  { id: 'editorial', label: '高级杂志封面风', summary: '稳定版心、克制留白和大标题，用高质量侧光和真实材质撑起封面' },
  { id: 'minimal', label: '极简产品图风', summary: '聚焦一个产品和一个结果，画面明快有秩序，留白清晰' },
  { id: 'documentary', label: '真实场景纪实风', summary: '真实创作桌面与工作现场，自然窗光，干净有生活质感，清晰高字型大标题' },
  { id: 'retro', label: '复古商业海报风', summary: '粗壮标题、纸面层次和少量胶片印刷质感，围绕主题选核心物件' },
  { id: 'launch', label: '科技产品发布风', summary: '发布会级产品摄影，清晰屏幕与设备，冷白石墨为主配少量亮色点缀' },
]

// The editor, submit handler and API share the same creative field normalization.
// Pass { optional: true } when empty creative fields are allowed to be inferred from script by local AI.
const field = (text, max = 240) => typeof text === 'string' ? text.trim().slice(0, max) : ''

export function coverCreative(input, selected, { optional = false } = {}) {
  const creative = {
    firstSight: field(input?.firstSight),
    highlight: field(input?.highlight),
    idea: field(input?.idea),
  }
  const options = directionOptions.filter(item => Array.isArray(selected) && selected.includes(item.id))
  const issue = optional ? ''
    : !creative.firstSight ? '请填写视觉主体'
    : !creative.highlight ? '请填写视频看点'
    : !creative.idea ? '请填写画面创意'
    : !options.length ? '请至少选择一个构图方向' : ''
  return {
    creative,
    issue,
    directions: options.map(item => item.id),
    direction: options.map(item => item.prompt).join(' '),
  }
}
