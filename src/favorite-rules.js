// 按北京时间的自然月计算，十月从七月一日开始。
export function favoriteStart(today) {
  const [year, month] = today.split('-').map(Number)
  return new Date(Date.UTC(year, month - 4, 1)).toISOString().slice(0, 10)
}

export function favoriteKey(item) {
  if (!item) return ''
  for (const raw of [item.resolvedUrl, item.url]) {
    if (!raw) continue
    let url
    try { url = new URL(raw) } catch { continue }
    if (/(^|\.)(?:ies)?douyin\.com$/.test(url.hostname)) {
      const id = url.pathname.match(/\/(?:video|note)\/(\d+)(?:\/|$)/)?.[1] || url.searchParams.get('modal_id')
      if (/^\d{15,21}$/.test(id)) return 'douyin:' + id
    }
    if (/(^|\.)xiaohongshu\.com$/.test(url.hostname)) {
      const id = url.pathname.match(/^\/(?:explore|discovery\/item|search_result|note|user\/profile\/[^/]+)\/([a-f0-9]{24})(?:\/|$)/i)?.[1]
      if (id) return 'xiaohongshu:' + id.toLowerCase()
    }
  }
  const hasUrlHost = [item.resolvedUrl, item.url].some(raw => {
    if (typeof raw !== 'string' || !raw) return false
    try { return Boolean(new URL(raw).hostname) } catch { return false }
  })
  if (!hasUrlHost && /^(?:douyin:\d{15,21}|xiaohongshu:[\da-f]{24})$/.test(item.sourcePostId)) return item.sourcePostId
  return ''
}

export function instagramCode(url) {
  if (typeof url !== 'string' || !url) return undefined
  return url.match(/^https?:\/\/(?:(?:www|m)\.)?instagram\.com\/(?:[\w.]+\/)?(?:reels?|p|tv)\/([\w-]{5,24})(?:[/?#]|$)/i)?.[1]
}

function normalizeBilibiliVideoId(rawId) {
  if (typeof rawId !== 'string' || !rawId) return ''
  const [vid, pagePart] = rawId.trim().split(':')
  const pageSuffix = pagePart && /^p([2-9]|\d{2,})$/i.test(pagePart) ? ':p' + pagePart.slice(1) : ''
  if (/^bv[A-Za-z0-9]{10}$/i.test(vid)) return 'BV' + vid.slice(2) + pageSuffix
  if (/^av\d+$/i.test(vid)) return 'av' + vid.slice(2) + pageSuffix
  return ''
}

function normalizePlatformAlias(raw) {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (clean === 'xiaohongshu' || clean === 'xhs' || clean === 'red' || clean === '小红书') return 'xiaohongshu'
  if (clean === 'douyin' || clean === 'dy' || clean === '抖音') return 'douyin'
  if (clean === 'bilibili' || clean === 'bili' || clean === 'b站' || clean === '哔哩哔哩') return 'bilibili'
  if (clean === 'x' || clean === 'twitter' || clean === '推特') return 'x'
  if (clean === 'tiktok' || clean === 'tt') return 'tiktok'
  if (clean === 'instagram' || clean === 'ins' || clean === 'ig') return 'instagram'
  return clean
}

function inferKnownUrlPlatform(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return ''
  try {
    const host = new URL(rawUrl).hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
    if (host === 'x.com' || host === 'twitter.com' || host === 't.co') return 'x'
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok'
    if (host === 'instagram.com' || host.endsWith('.instagram.com') || host === 'instagr.am') return 'instagram'
    if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return 'youtube'
    if (host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com') || host === 'xhslink.com') return 'xiaohongshu'
    if (host === 'douyin.com' || host.endsWith('.douyin.com') || host === 'iesdouyin.com') return 'douyin'
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv') return 'bilibili'
  } catch {}
  return ''
}

// 跨平台统一提取原帖唯一标识，始终以真实链接域名与路径编号为最高优先级，防止跨平台编号伪造。
export function canonicalPostKey(input) {
  const item = typeof input === 'string' ? { url: input } : input
  if (!item) return ''
  const fav = favoriteKey(item)
  if (fav) return fav

  let detectedUrlHostPlat = ''
  for (const raw of [item.resolvedUrl, item.url]) {
    if (typeof raw !== 'string' || !raw) continue
    if (!detectedUrlHostPlat) detectedUrlHostPlat = inferKnownUrlPlatform(raw)
    const ig = instagramCode(raw)
    if (ig) return 'instagram:' + ig
    let url
    try { url = new URL(raw) } catch { continue }
    const host = url.hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
      const rawVid = url.pathname.match(/\/video\/(BV[A-Za-z0-9]{10}|av\d+)/i)?.[1]
        || url.pathname.match(/\/video\/(BV[A-Za-z0-9]+)/i)?.[1]
      if (rawVid) {
        const normVid = normalizeBilibiliVideoId(rawVid) || rawVid
        const page = Number(url.searchParams.get('p')) || 1
        return 'bilibili:' + normVid + (page > 1 ? ':p' + page : '')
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
      const id = url.pathname.match(/\/(?:@[\w.-]+\/)?(?:video|photo)\/(\d{15,24})(?:\/|$)/)?.[1]
      if (id) return 'tiktok:' + id
    }
  }

  if (typeof item.sourcePostId === 'string') {
    const prefixed = item.sourcePostId.trim().match(/^(douyin|xiaohongshu|instagram|bilibili|youtube|x|tiktok):([\w:-]+)$/i)
    if (prefixed) {
      const plat = prefixed[1].toLowerCase()
      const rest = prefixed[2]
      if (!detectedUrlHostPlat || detectedUrlHostPlat === plat) {
        if (plat === 'xiaohongshu' && /^[\da-f]{24}$/i.test(rest)) return 'xiaohongshu:' + rest.toLowerCase()
        if (plat === 'bilibili') {
          const normBili = normalizeBilibiliVideoId(rest)
          return 'bilibili:' + (normBili || rest)
        }
        return plat + ':' + rest
      }
    }
  }

  const rawSourceTrimmed = typeof item.sourcePostId === 'string' ? item.sourcePostId.trim() : ''
  const rawPostTrimmed = typeof item.postId === 'string' ? item.postId.trim() : ''
  const usableSourceTrimmed = rawSourceTrimmed && !/^(douyin|xiaohongshu|instagram|bilibili|youtube|x|tiktok):/i.test(rawSourceTrimmed)
    ? rawSourceTrimmed
    : ''
  const fallbackIdRaw = usableSourceTrimmed || rawPostTrimmed
  if (fallbackIdRaw) {
    const rawId = fallbackIdRaw
    const plat = detectedUrlHostPlat || normalizePlatformAlias(item.platform)
    if ((plat === 'xiaohongshu' || !plat) && /^[a-f0-9]{24}$/i.test(rawId)) {
      return 'xiaohongshu:' + rawId.toLowerCase()
    }
    if ((plat === 'douyin' || !plat) && /^\d{15,21}$/.test(rawId)) {
      return 'douyin:' + rawId
    }
    if (plat === 'bilibili' || (!detectedUrlHostPlat && /^BV[A-Za-z0-9]{10}(?::p\d+)?$/i.test(rawId))) {
      const normBili = normalizeBilibiliVideoId(rawId)
      if (normBili) return 'bilibili:' + normBili
    }
    if (plat === 'x' && /^\d{10,24}$/.test(rawId)) {
      return 'x:' + rawId
    }
    if (plat === 'tiktok' && /^\d{15,24}$/.test(rawId)) {
      return 'tiktok:' + rawId
    }
    if (plat === 'instagram' && /^[\w-]{5,24}$/.test(rawId)) {
      return 'instagram:' + rawId
    }
  }
  return ''
}

// 采用「平台账号编号 + 本人昵称清单」双保险排除黄白本人作品，并过滤空环境变量避免空字符串误拦普通链接。
const authorSettings = globalThis.process?.env || {}
const splitEnvList = value => (value || '').split(',').map(s => s.trim()).filter(Boolean)
const douyinIds = splitEnvList(authorSettings.WORKBENCH_DOUYIN_IDS)
const redUids = splitEnvList(authorSettings.WORKBENCH_RED_UID)
const biliUids = [...splitEnvList(authorSettings.WORKBENCH_BILIBILI_UID), ...splitEnvList(authorSettings.WORKBENCH_BILI_UID)]
const authorHandles = splitEnvList(authorSettings.WORKBENCH_AUTHOR_HANDLE)
  .map(s => s.toLowerCase().replace(/^[@＠]+\s*/, ''))
  .filter(Boolean)
const baseOwnAuthorNames = [
  '黄白',
  '黃白',
  '黄白aigc',
  '黃白aigc',
  '设计师黄白',
  '设计师黃白',
  '黄白ai',
  '黃白ai',
  'huangbaiaigc',
]

// 海外平台（X / TikTok / Instagram）本人 handle 集合，避免在国内平台（如 B站）误拦拼音同名 UP 主
const baseOverseasOwnHandles = new Set([
  'huangbai_',
  'huangbai',
  'huangbaiaigc',
])

export function extractUrlHandle(url) {
  if (typeof url !== 'string' || !url) return { platform: '', handle: '' }
  try {
    const u = new URL(url)
    const host = u.hostname.replace(/^(?:www|m|mobile)\./i, '').toLowerCase()
    if (host === 'x.com' || host === 'twitter.com') {
      const h = u.pathname.match(/^\/([\w]+)\/status\/\d+/i)?.[1] || ''
      return { platform: 'x', handle: h && h.toLowerCase() !== 'i' ? h.toLowerCase() : '' }
    }
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
      const h = u.pathname.match(/^\/@([\w.-]+)\/(?:video|photo)\/\d+/i)?.[1] || ''
      return { platform: 'tiktok', handle: h.toLowerCase() }
    }
    if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
      const h = u.pathname.match(/^\/([\w.]+)\/(?:reels?|p|tv)\/[\w-]+/i)?.[1] || ''
      if (h && !['reel', 'reels', 'p', 'tv', 'explore', 'stories'].includes(h.toLowerCase())) {
        return { platform: 'instagram', handle: h.toLowerCase() }
      }
      return { platform: 'instagram', handle: '' }
    }
  } catch {}
  return { platform: '', handle: '' }
}

export function isOwnAuthor(author, authorId, platform) {
  const env = globalThis.process?.env || {}
  const activeDouyinIds = env.WORKBENCH_DOUYIN_IDS ? [...new Set([...douyinIds, ...splitEnvList(env.WORKBENCH_DOUYIN_IDS)])] : douyinIds
  const activeRedUids = env.WORKBENCH_RED_UID ? [...new Set([...redUids, ...splitEnvList(env.WORKBENCH_RED_UID)])] : redUids
  const activeBiliUids = (env.WORKBENCH_BILIBILI_UID || env.WORKBENCH_BILI_UID)
    ? [...new Set([...biliUids, ...splitEnvList(env.WORKBENCH_BILIBILI_UID), ...splitEnvList(env.WORKBENCH_BILI_UID)])]
    : biliUids
  const activeHandles = env.WORKBENCH_AUTHOR_HANDLE
    ? [...new Set([...authorHandles, ...splitEnvList(env.WORKBENCH_AUTHOR_HANDLE).map(s => s.toLowerCase().replace(/^[@＠]+\s*/, '')).filter(Boolean)])]
    : authorHandles
  const normPlatform = normalizePlatformAlias(platform)
  const isOverseasPlat = normPlatform === 'x' || normPlatform === 'tiktok' || normPlatform === 'instagram'

  const cleanId = authorId !== null && authorId !== undefined ? String(authorId).trim() : ''
  const normIdHandle = cleanId.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '').trim().replace(/^[@＠]+\s*/, '').toLowerCase()
  if (cleanId) {
    if ((!normPlatform || normPlatform === 'douyin') && activeDouyinIds.includes(cleanId)) return true
    if ((!normPlatform || normPlatform === 'xiaohongshu') && activeRedUids.includes(cleanId)) return true
    if ((!normPlatform || normPlatform === 'bilibili') && activeBiliUids.includes(cleanId)) return true
    if (normIdHandle && activeHandles.includes(normIdHandle)) return true
    if (normIdHandle && (isOverseasPlat || !normPlatform) && baseOverseasOwnHandles.has(normIdHandle)) return true
    if (normIdHandle && baseOwnAuthorNames.includes(normIdHandle)) return true
  }
  const name = typeof author === 'string'
    ? author.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '').trim().replace(/^[@＠]+\s*/, '').toLowerCase()
    : ''
  if (!name) return false
  if (baseOwnAuthorNames.includes(name) || activeHandles.includes(name)) return true
  if ((isOverseasPlat || !normPlatform) && baseOverseasOwnHandles.has(name)) return true
  return false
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
