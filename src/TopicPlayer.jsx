import React, { useEffect, useEffectEvent, useRef, useState } from 'react'
import { ArrowUpRight, Film, Image as ImageIcon, RefreshCw, Volume2 } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { playbackPost } from './topic-playback.js'

const reader = () => window.webkit?.messageHandlers?.topicPlayback
// 搜索得到的分享参数仅在当前卡片上复用，不传回团队聊天。
const foundLinks = new WeakMap()
async function read(item, open = false) {
  const result = await reader().postMessage({ url: foundLinks.get(item) || item.resolvedUrl || item.url, title: item.title || '', open })
  if (result?.link) foundLinks.set(item, result.link)
  return result
}

export function OriginalTopicLink({ item, children, ...props }) {
  const [busy, setBusy] = useState(false)
  if (!item.url && !item.resolvedUrl) {
    return <span {...props}>原创选题</span>
  }
  const post = playbackPost(item.resolvedUrl || item.url)
  const red = post?.platform === 'xiaohongshu'
  const search = red && !post.hasToken && item.title
  const href = search ? 'https://www.xiaohongshu.com/search_result?keyword=' + encodeURIComponent(item.title) : red ? post.link : item.url
  async function open(event) {
    event.stopPropagation()
    if (!red || !reader()) return
    event.preventDefault()
    if (busy) return
    setBusy(true)
    try {
      const result = await read(item, true)
      if (result?.error) window.alert(result.error)
    } catch (error) { window.alert(error.message) }
    finally { setBusy(false) }
  }
  return <a {...props} href={href} target="_blank" rel="noopener noreferrer" onClick={open}
    title={search && !reader() ? '原帖缺少分享参数，按标题在小红书查找' : '打开原帖'}>
    {busy ? '正在打开原帖…' : children}
  </a>
}

function Video({ src, onFail, onReady }) {
  const ref = useRef(null)
  const [muted, setMuted] = useState(false)
  const [loading, setLoading] = useState(true)
  const stalled = useEffectEvent(onFail)
  useEffect(() => {
    const el = ref.current
    el.play().catch(error => {
      if (el !== ref.current || error.name !== 'NotAllowedError') return
      el.muted = true
      setMuted(true)
      el.play().catch(() => {}) // 保留系统播放控件，用户可手动开始。
    })
    return () => el.pause()
  }, [])
  useEffect(() => {
    if (!loading) return
    const timer = setTimeout(stalled, 30000)
    return () => clearTimeout(timer)
  }, [loading])
  return <>
    <video ref={ref} src={src} referrerPolicy="no-referrer" playsInline controls autoPlay onError={onFail}
      onLoadedData={() => setLoading(false)} onPlaying={onReady}/>
    {loading && <span className="topic-buffer"><RefreshCw size={17} className="spin"/>正在加载视频…</span>}
    {muted && !loading && <button type="button" className="topic-unmute-btn" onClick={() => {
      ref.current.muted = false
      setMuted(false)
    }}><Volume2 size={14}/>点击开启声音</button>}
  </>
}

function PlatformPlayer({ embed, title, onFail }) {
  const frame = useRef(null)
  useEffect(() => {
    if (!embed.startsWith('https://www.tiktok.com/player/')) return
    function status(event) {
      if (event.source !== frame.current?.contentWindow || event.origin !== 'https://www.tiktok.com') return
      if (['onPlayerError', 'onError'].includes(event.data?.type)) onFail()
    }
    window.addEventListener('message', status)
    return () => window.removeEventListener('message', status)
  }, [embed, onFail])
  return <iframe ref={frame} src={embed} title={title || '视频播放'}
    referrerPolicy="strict-origin-when-cross-origin"
    allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
    allowFullScreen/>
}

export default function TopicPlayer({ item, cache, onRefreshMedia }) {
  const [attempt, retry] = useState(0)
  const [result, setResult] = useState(null)
  const [index, setIndex] = useState(0)
  const [refreshingServer, setRefreshingServer] = useState(false)
  const autoFetchedRef = useRef('')
  const post = playbackPost(item.resolvedUrl || item.url)
  const native = Boolean(post && reader())
  const embed = item.embedUrl || post?.embed
  const [embedFailed, setEmbedFailed] = useState(false)
  const serverMediaUrl = item.videoUrl
    ? '/api/workbench?topicMedia=1&id=' + encodeURIComponent(item.id) + '&v=' + attempt + '&t=' + encodeURIComponent(item.videoUrlFetchedAt || '')
    : ''

  useEffect(() => {
    if (item.mediaType === 'image') {
      setResult({ sources: [], isImageNote: true })
      return
    }
    let closed = false
    const cached = cache.current.get(item.id)
    async function load() {
      if (native) {
        if (!attempt && cached) {
          const backups = serverMediaUrl && serverMediaUrl !== cached ? [serverMediaUrl] : []
          return { sources: [cached, ...backups], cached: true }
        }
        try {
          const nativeRes = await read(item)
          const nativeSources = Array.isArray(nativeRes?.sources) ? nativeRes.sources : []
          if (nativeSources.length) {
            return {
              ...nativeRes,
              sources: serverMediaUrl ? [...nativeSources, serverMediaUrl] : nativeSources,
            }
          }
          // Mac 本机读取失败时，若服务端已有有效播放地址则自动回退播放，不白白浪费现成视频流
          if (serverMediaUrl) return { sources: [serverMediaUrl], nativeFallback: true, error: nativeRes?.error }
          return nativeRes || { sources: [] }
        } catch (err) {
          if (serverMediaUrl) return { sources: [serverMediaUrl], nativeFallback: true, error: err.message }
          return { error: err.message, sources: [] }
        }
      }
      if (serverMediaUrl) return { sources: [serverMediaUrl] }
      // 收藏同步进来的视频尚未抓播放直链时，在网页和手机端点播自动触发一次后台解析
      if (onRefreshMedia && !embed && item.url && autoFetchedRef.current !== item.id) {
        autoFetchedRef.current = item.id
        setRefreshingServer(true)
        try {
          const refreshed = await onRefreshMedia(item)
          if (refreshed?.videoUrl) {
            return {
              sources: ['/api/workbench?topicMedia=1&id=' + encodeURIComponent(item.id) + '&v=' + (attempt + 1) + '&t=' + encodeURIComponent(refreshed.videoUrlFetchedAt || 'fresh')],
            }
          }
        } catch (err) {
          return { sources: [], error: err.message }
        } finally {
          if (!closed) setRefreshingServer(false)
        }
      }
      return { sources: [] }
    }
    load().then(
      data => { if (!closed) setResult(data) },
      error => { if (!closed) setResult({ error: error.message, sources: [] }) }
    )
    return () => { closed = true }
  }, [item.id, item.resolvedUrl, item.url, item.videoUrl, item.videoUrlFetchedAt, item.mediaType, native, attempt, cache, serverMediaUrl, embed])

  async function reload(forceServer = true) {
    cache.current.delete(item.id)
    setEmbedFailed(false)
    setResult(null)
    setIndex(0)
    if (forceServer && onRefreshMedia && item.url) {
      setRefreshingServer(true)
      try { await onRefreshMedia(item) } catch {}
      finally { setRefreshingServer(false) }
    }
    retry(n => n + 1)
  }

  if (item.mediaType === 'image') {
    return <div className="topic-player-fallback">
      <ImageIcon size={28}/>
      <p>这是一篇图文笔记，没有视频流，可直接打开原帖查看完整多图与正文。</p>
      <div className="topic-player-fallback-actions">
        <OriginalTopicLink item={item} className="topic-source-btn">打开图文原帖<ArrowUpRight size={14}/></OriginalTopicLink>
      </div>
    </div>
  }

  if (refreshingServer || !result || (!native && !result.sources?.length && !embed && item.parseStatus === 'parsing')) {
    return <div className="topic-player-fallback">
      <RefreshCw size={22} className="spin"/>
      <p>{refreshingServer ? '正在重新抓取最新视频地址…' : native ? '正在通过本机 ego lite 读取视频…' : '正在获取视频…'}</p>
    </div>
  }

  const src = result.sources?.[index]
  if (src) return <Video key={src} src={src}
    onReady={() => { if (native && !src.startsWith('/api/workbench')) cache.current.set(item.id, src) }}
    onFail={() => {
      cache.current.delete(item.id)
      if (index + 1 < (result.sources?.length || 0)) setIndex(index + 1)
      else if (result.cached) void reload(false)
      else setIndex(index + 1)
    }}/>

  if (embed && !embedFailed) return <PlatformPlayer embed={embed} title={item.title} onFail={() => setEmbedFailed(true)}/>

  return <div className="topic-player-fallback">
    <Film size={26}/>
    <p>{result.error || (native || embedFailed
      ? '视频播放链接可能已过期或需要原平台登录验证，请点击「重新读取」获取新地址。'
      : post
        ? '当前未获取到直链，可点击「重新读取」尝试解析，或在 Mac 工作台配合 ego lite 登录播放。'
        : '这条链接暂时没有可内嵌播放的视频。')}</p>
    <div className="topic-player-fallback-actions">
      {Boolean(item.url) && <Button size="sm" variant="outline" disabled={refreshingServer} onClick={() => void reload(true)}>
        <RefreshCw size={13}/>重新读取新地址
      </Button>}
      <OriginalTopicLink item={item} className="topic-source-btn">打开原帖<ArrowUpRight size={14}/></OriginalTopicLink>
    </div>
  </div>
}
