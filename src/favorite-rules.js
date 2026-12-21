// 按北京时间的自然月计算，十月从七月一日开始。
export function favoriteStart(today) {
  const [year, month] = today.split('-').map(Number)
  return new Date(Date.UTC(year, month - 4, 1)).toISOString().slice(0, 10)
}

export function favoriteKey(item) {
  if (!item) return ''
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

export function instagramCode(url) {
  if (typeof url !== 'string' || !url) return undefined
  return url.match(/^https?:\/\/(?:(?:www|m)\.)?instagram\.com\/(?:[\w.]+\/)?(?:reels?|p)\/([\w-]{5,24})(?:[/?#]|$)/i)?.[1]
}

// 跨平台统一提取原帖唯一标识，消除分享参数与长短链差异造成的重复入库。
export function canonicalPostKey(input) {
  const item = typeof input === 'string' ? { url: input } : input
  if (!item) return ''
  const fav = favoriteKey(item)
  if (fav) return fav
  if (typeof item.sourcePostId === 'string' && /^(?:douyin|xiaohongshu|instagram|bilibili|youtube|x|tiktok):[\w:-]+$/.test(item.sourcePostId)) {
    return item.sourcePostId
  }
  for (const raw of [item.resolvedUrl, item.url]) {
    if (typeof raw !== 'string' || !raw) continue
    const ig = instagramCode(raw)
    if (ig) return 'instagram:' + ig
    let url
    try { url = new URL(raw) } catch { continue }
    const host = url.hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
      const bvid = url.pathname.match(/\/video\/(BV[A-Za-z0-9]+)/i)?.[1]
      if (bvid) {
        const page = Number(url.searchParams.get('p')) || 1
        return 'bilibili:' + bvid + (page > 1 ? ':p' + page : '')
      }
    }
    if (host === 'youtu.be') {
      const id = url.pathname.slice(1).split('/')[0]
      if (/^[A-Za-z0-9_-]{11}$/.test(id)) return 'youtube:' + id
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      const id = url.pathname === '/watch'
        ? url.searchParams.get('v')
        : url.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/)?.[1]
      if (/^[A-Za-z0-9_-]{11}$/.test(id || '')) return 'youtube:' + id
    }
    if (host === 'x.com' || host === 'twitter.com') {
      const id = url.pathname.match(/\/status\/(\d{10,22})(?:\/|$)/)?.[1]
      if (id) return 'x:' + id
    }
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
      const id = url.pathname.match(/\/@[\w.-]+\/video\/(\d{15,22})(?:\/|$)/)?.[1]
      if (id) return 'tiktok:' + id
    }
  }
  return ''
}

// 采用「平台账号编号 + 本人昵称清单」双保险排除黄白本人作品，并过滤空环境变量避免空字符串误拦普通链接。
const authorSettings = globalThis.process?.env || {}
const douyinIds = (authorSettings.WORKBENCH_DOUYIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
const redUids = (authorSettings.WORKBENCH_RED_UID || '').split(',').map(s => s.trim()).filter(Boolean)
const authorHandles = (authorSettings.WORKBENCH_AUTHOR_HANDLE || '')
  .split(',')
  .map(s => s.trim().toLowerCase().replace(/^[@＠]+\s*/, ''))
  .filter(Boolean)
const ownAuthorNames = new Set([
  '黄白',
  '黃白',
  '黄白aigc',
  '黃白aigc',
  '设计师黄白',
  '设计师黃白',
  '黄白ai',
  '黃白ai',
  'huangbaiaigc',
  ...authorHandles,
])

export function isOwnAuthor(author, authorId, platform) {
  const cleanId = authorId !== null && authorId !== undefined ? String(authorId).trim() : ''
  if (cleanId) {
    if ((!platform || platform === 'douyin') && douyinIds.includes(cleanId)) return true
    if ((!platform || platform === 'xiaohongshu') && redUids.includes(cleanId)) return true
    if (authorHandles.includes(cleanId.toLowerCase())) return true
  }
  const name = typeof author === 'string'
    ? author.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '').trim().replace(/^[@＠]+\s*/, '').toLowerCase()
    : ''
  return Boolean(name && ownAuthorNames.has(name))
}

const themes = [
  ['编程开发', /编程|写代码|代码生成|程序开发|开发者工具|网页开发|网站开发|前端开发|后端开发|全栈开发|开发网页|开发网站|做网站|搭建网站|网页设计|交互设计|独立开发|(?:web|网站|网页|小程序|游戏|应用|app)开发|web\s*(?:design|dev)|\b(?:coding|vibecoding|webcoding|programming|javascript|typescript|python|three\.js|webgl|react\.js|vue\.js|next\.js|html5?|css3?|codex|cursor)\b/i],
  ['影视创作', /影视|电影|电视剧|影评|影像创作|纪录片|短片创作|导演|短剧|分镜|运镜|镜头语言|剪辑|剪映|调色教程|后期制作|视频制作|视频特效|特效合成|拍摄技巧|摄影教程|布光教程|动画制作|三维动画|视效|达芬奇调色|\b(?:cinematography|filmmaking|vfx|after effects|premiere pro|blender)\b/i],
  ['AI 与 AIGC', /人工智能|生成式|大模型|多模态|智能体|提示词|文生图|图生视频|文生视频|数字人|机器学习|深度学习|即梦|可灵|通义千问|豆包(?:模型|助手|生成|视频)|(?:^|[^a-z])(?:ai(?:gc)?|chatgpt|gpt|openai|claude|gemini|nanobanana|nano banana|midjourney|stable diffusion|comfyui|deepseek|seedance|seedream|sora|qwen|llm|vibe coding|copilot|runwayml|veo|aiagent|aidesign|aivideo|aitutorial|aitools?)(?![a-z])/i],
]

export function favoriteTheme(text) {
  const normalized = String(text || '').normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '')
  const content = normalized.replace(/(?:AI换脸)?免责声明[：:].*|(?:本作品|本视频|本内容)?(?:不含|未使用|不涉及|非)\s*AI(?:生成|制作|合成|创作)?(?:内容)?|#(?:即梦)?AI创作者成长计划|(?:内容|画面|视频)(?:由|为)AI生成/gi, '')
  return themes.find(([, pattern]) => pattern.test(content))?.[0] || ''
}

export function screenFavorite(row, today, options = {}) {
  if (!row || typeof row.sourcePostId !== 'string' || typeof row.title !== 'string' || !row.title.trim() ||
      !/^(douyin:\d{15,21}|xiaohongshu:[0-9a-f]{24})$/.test(row.sourcePostId)) return { skip: 'invalid' }
  const platform = row.sourcePostId.split(':')[0]
  const allowedTypes = platform === 'xiaohongshu' ? ['video', 'normal', 'image'] : ['video']
  if (!allowedTypes.includes(row.type)) return { skip: 'invalid' }
  if (isOwnAuthor(row.author, row.authorId, platform)) return { skip: 'own' }
  const day = row.publishedAt
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day || day > today) return { skip: 'unknown' }
  if (day < favoriteStart(today)) return { skip: 'old' }
  const matched = favoriteTheme(row.title.slice(0, 300) + ' ' + String(row.description || '').slice(0, 1000))
  const theme = matched || (options?.skipThemeFilter ? '收藏灵感' : '')
  if (!theme) return { skip: 'unrelated' }
  const mediaType = row.type === 'video' ? 'video' : 'image'
  return { theme, mediaType }
}

// 只保留笔记本身的分享参数，不保存收藏者主页、追踪参数或浏览器登录信息。
export function redNoteUrl(id, token, source = 'pc_user') {
  const base = 'https://www.xiaohongshu.com/explore/' + id
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{12,256}={0,2}$/.test(token)) return base
  const params = new URLSearchParams({ xsec_token: token })
  if (/^pc_[a-z_]{1,32}$/.test(source)) params.set('xsec_source', source)
  return base + '?' + params
}
