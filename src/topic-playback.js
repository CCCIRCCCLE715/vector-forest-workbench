import { favoriteKey, instagramCode, redNoteUrl } from './favorite-rules.js'

// 桌面客户端也使用这份规则。仅允许打开已知平台的原帖，不让传入的查询参数决定跳转目标。
export function playbackPost(raw) {
  if (!/^https?:\/\//i.test(raw)) return
  let url
  try { url = new URL(raw) } catch { return }
  if (url.username || url.password || url.port) return
  const [platform,id] = favoriteKey({url:raw}).split(':')
  if (platform === 'xiaohongshu') {
    const token = url.searchParams.get('xsec_token')
    const link = redNoteUrl(id,token,url.searchParams.get('xsec_source') || '')
    return {platform,id,link,hasToken:link.includes('?')}
  }
  if (platform === 'douyin') return {platform,id,link:'https://www.douyin.com/video/'+id}
  const code = instagramCode(raw)
  if (code) return {platform:'instagram',id:code,link:'https://www.instagram.com/'+(url.pathname.includes('/p/')?'p':'reel')+'/'+code+'/',embed:'https://www.instagram.com/p/'+code+'/embed/'}
  const path = url.pathname
  const host = url.hostname.replace(/^(www|mobile)\./,'')
  const status = path.match(/^\/(\w+|i\/web)\/status\/(\d{10,22})(?:\/|$)/)
  if (['x.com','twitter.com'].includes(host) && status) return {platform:'x',id:status[2],link:'https://x.com/'+status[1]+'/status/'+status[2],embed:'https://platform.twitter.com/embed/Tweet.html?id='+status[2]}
  const clip = path.match(/^\/(\@[\w.-]+)\/video\/(\d{15,22})(?:\/|$)/)
  if (host==='tiktok.com' && clip) return {platform:'tiktok',id:clip[2],link:'https://www.tiktok.com/'+clip[1]+'/video/'+clip[2],embed:'https://www.tiktok.com/player/v1/'+clip[2]+'?autoplay=1'}
  if (host === 'youtu.be') {
    const ytId = path.slice(1).split('/')[0]
    if (/^[A-Za-z0-9_-]{11}$/.test(ytId)) {
      return { platform: 'youtube', id: ytId, link: 'https://www.youtube.com/watch?v=' + ytId, embed: 'https://www.youtube.com/embed/' + ytId + '?autoplay=1&rel=0' }
    }
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    const ytId = path === '/watch'
      ? url.searchParams.get('v')
      : path.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/)?.[1]
    if (/^[A-Za-z0-9_-]{11}$/.test(ytId || '')) {
      return { platform: 'youtube', id: ytId, link: 'https://www.youtube.com/watch?v=' + ytId, embed: 'https://www.youtube.com/embed/' + ytId + '?autoplay=1&rel=0' }
    }
  }
}
