// 按北京时间的自然月计算，十月从七月一日开始。
export function favoriteStart(today) {
  const [year, month] = today.split('-').map(Number)
  return new Date(Date.UTC(year, month - 4, 1)).toISOString().slice(0, 10)
}

export function favoriteKey(item) {
  if (/^(?:douyin:\d{15,21}|xiaohongshu:[\da-f]{24})$/.test(item.sourcePostId)) return item.sourcePostId
  for (const raw of [item.resolvedUrl, item.url]) {
    if (!raw) continue
    let url
    try { url = new URL(raw) } catch { continue }
    if (/(^|\.)(?:ies)?douyin\.com$/.test(url.hostname)) {
      const id = url.pathname.match(/\/(?:video|note)\/(\d+)(?:\/|$)/)?.[1] || url.searchParams.get('modal_id')
      if (/^\d{15,21}$/.test(id)) return 'douyin:' + id
    }
    if (/(^|\.)xiaohongshu\.com$/.test(url.hostname)) {
      const id = url.pathname.match(/^\/(?:explore|discovery\/item|search_result|user\/profile\/[^/]+)\/([a-f0-9]{24})(?:\/|$)/i)?.[1]
      if (id) return 'xiaohongshu:' + id.toLowerCase()
    }
  }
  return ''
}

// 仅核对原作者。平台账号 ID 优先于昵称，旧客户端没有 ID 时才用完整昵称。
const authorSettings = globalThis.process?.env || {}
const douyinIds = (authorSettings.WORKBENCH_DOUYIN_IDS || '').split(',').filter(Boolean)
const redUid = authorSettings.WORKBENCH_RED_UID
const authorHandle = authorSettings.WORKBENCH_AUTHOR_HANDLE?.toLowerCase()

export function isOwnAuthor(author, authorId, platform) {
  if (platform === 'douyin' && authorId) return douyinIds.includes(String(authorId))
  if (platform === 'xiaohongshu' && authorId) return authorId === redUid
  const name = typeof author === 'string' ? author.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '').trim().replace(/^@\s*/, '') : ''
  return name === '黄白' || name === '黃白' || name.toLowerCase() === authorHandle
}

const themes = [
  ['编程开发', /编程|写代码|代码生成|程序开发|开发者工具|网页开发|网站开发|前端开发|后端开发|全栈开发|开发网页|开发网站|做网站|搭建网站|网页设计|交互设计|独立开发|(?:web|网站|网页|小程序|游戏|应用|app)开发|web\s*(?:design|dev)|\b(?:coding|vibecoding|webcoding|programming|javascript|typescript|python|three\.js|webgl|react\.js|vue\.js|next\.js|html5?|css3?|codex|cursor)\b/i],
  ['影视创作', /影视|电影|电视剧|影评|影像创作|纪录片|短片创作|导演|短剧|分镜|运镜|镜头语言|剪辑|剪映|调色教程|后期制作|视频制作|视频特效|特效合成|拍摄技巧|摄影教程|布光教程|动画制作|三维动画|视效|达芬奇调色|\b(?:cinematography|filmmaking|vfx|after effects|premiere pro|blender)\b/i],
  ['AI 与 AIGC', /人工智能|生成式|大模型|多模态|智能体|提示词|文生图|图生视频|文生视频|数字人|机器学习|深度学习|即梦|可灵|通义千问|豆包(?:模型|助手|生成|视频)|(?:^|[^a-z])(?:ai(?:gc)?|chatgpt|gpt|openai|claude|gemini|nanobanana|nano banana|midjourney|stable diffusion|comfyui|deepseek|seedance|seedream|sora|qwen|llm|vibe coding|copilot|runwayml|veo|aiagent|aidesign|aivideo|aitutorial|aitools?)(?![a-z])/i],
]

export function favoriteTheme(text) {
  const normalized = text.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '')
  const content = normalized.replace(/(?:AI换脸)?免责声明[：:].*|(?:本作品|本视频|本内容)?(?:不含|未使用|不涉及|非)\s*AI(?:生成|制作|合成|创作)?(?:内容)?|#(?:即梦)?AI创作者成长计划|(?:内容|画面|视频)(?:由|为)AI生成/gi, '')
  return themes.find(([, pattern]) => pattern.test(content))?.[0] || ''
}

export function screenFavorite(row, today) {
  if (!row || typeof row.sourcePostId !== 'string' || row.type !== 'video' || typeof row.title !== 'string' || !row.title.trim() ||
      !/^(douyin:\d{15,21}|xiaohongshu:[0-9a-f]{24})$/.test(row.sourcePostId)) return { skip: 'invalid' }
  if (isOwnAuthor(row.author, row.authorId, row.sourcePostId.split(':')[0])) return { skip: 'own' }
  const day = row.publishedAt
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day || day > today) return { skip: 'unknown' }
  if (day < favoriteStart(today)) return { skip: 'old' }
  const theme = favoriteTheme(row.title.slice(0, 300) + ' ' + String(row.description || '').slice(0, 1000))
  return theme ? { theme } : { skip: 'unrelated' }
}

export function instagramCode(url) {
  return url.match(/^https?:\/\/(?:(?:www|m)\.)?instagram\.com\/(?:[\w.]+\/)?(?:reels?|p)\/([\w-]{5,24})(?:[/?#]|$)/i)?.[1]
}

// 只保留笔记本身的分享参数，不保存收藏者主页、追踪参数或浏览器登录信息。
export function redNoteUrl(id, token, source = 'pc_user') {
  const base = 'https://www.xiaohongshu.com/explore/' + id
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{12,256}={0,2}$/.test(token)) return base
  const params = new URLSearchParams({xsec_token:token})
  if (/^pc_[a-z_]{1,32}$/.test(source)) params.set('xsec_source',source)
  return base + '?' + params
}
