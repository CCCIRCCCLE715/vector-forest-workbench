import React, { useEffect, useEffectEvent, useRef, useState } from 'react'
import { ArrowUpRight, Film, RefreshCw, Volume2 } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { playbackPost } from './topic-playback.js'

const reader = () => window.webkit?.messageHandlers?.topicPlayback
// 搜索得到的分享参数仅在当前卡片上复用，不传回团队聊天。
const foundLinks = new WeakMap()
async function read(item, open = false) {
  const result = await reader().postMessage({url:foundLinks.get(item) || item.resolvedUrl || item.url, title:item.title || '', open})
  if (result.link) foundLinks.set(item,result.link)
  return result
}

export function OriginalTopicLink({item, children, ...props}) {
  const [busy,setBusy] = useState(false)
  if (!item.url && !item.resolvedUrl) {
    return <span {...props}>原创选题</span>
  }
  const post = playbackPost(item.resolvedUrl || item.url)
  const red = post?.platform === 'xiaohongshu'
  const search = red && !post.hasToken && item.title
  const href = search ? 'https://www.xiaohongshu.com/search_result?keyword='+encodeURIComponent(item.title) : red ? post.link : item.url
  async function open(event) {
    event.stopPropagation()
    if (!red || !reader()) return
    event.preventDefault()
    if (busy) return
    setBusy(true)
    try {
      const result = await read(item,true)
      if (result.error) window.alert(result.error)
    } catch (error) { window.alert(error.message) }
    finally { setBusy(false) }
  }
  return <a {...props} href={href} target="_blank" rel="noopener noreferrer" onClick={open}
    title={search && !reader() ? '原帖缺少分享参数，按标题在小红书查找' : '打开原帖'}>
    {busy ? '正在打开原帖…' : children}
  </a>
}

function Video({src, onFail, onReady}) {
  const ref = useRef(null)
  const [muted,setMuted] = useState(false)
  const [loading,setLoading] = useState(true)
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
    const timer = setTimeout(stalled,30000)
    return () => clearTimeout(timer)
  }, [loading])
  return <>
    <video ref={ref} src={src} playsInline controls autoPlay onError={onFail}
      onLoadedData={()=>setLoading(false)} onPlaying={onReady}/>
    {loading && <span className="topic-buffer"><RefreshCw size={17} className="spin"/>正在加载视频…</span>}
    {muted && !loading && <button className="topic-unmute-btn" onClick={()=>{
      ref.current.muted = false
      setMuted(false)
    }}><Volume2 size={14}/>点击开启声音</button>}
  </>
}

function PlatformPlayer({embed, title, onFail}) {
  const frame = useRef(null)
  useEffect(()=>{
    if (!embed.startsWith('https://www.tiktok.com/player/')) return
    function status(event) {
      if (event.source !== frame.current.contentWindow || event.origin !== 'https://www.tiktok.com') return
      if (['onPlayerError','onError'].includes(event.data?.type)) onFail()
    }
    window.addEventListener('message',status)
    return ()=>window.removeEventListener('message',status)
  },[embed, onFail])
  return <iframe ref={frame} src={embed} title={title || '视频播放'} allow="autoplay; fullscreen; encrypted-media" allowFullScreen/>
}

export default function TopicPlayer({item, cache}) {
  const [attempt, retry] = useState(0)
  const [result,setResult] = useState(null)
  const [index,setIndex] = useState(0)
  const post = playbackPost(item.resolvedUrl || item.url)
  const native = Boolean(post && reader())
  const embed = item.embedUrl || post?.embed
  const [embedFailed,setEmbedFailed] = useState(false)
  useEffect(()=>{
    // 原站视频不需要收到团队工作台的地址。关闭弹窗后恢复页面原有策略。
    const policy = document.createElement('meta')
    const previous = document.referrerPolicy || 'strict-origin-when-cross-origin'
    policy.name = 'referrer'
    policy.content = 'no-referrer'
    document.head.append(policy)
    return ()=>{policy.content = previous; policy.remove()}
  },[])
  useEffect(()=>{
    let closed = false
    const cached = cache.current.get(item.id)
    async function load() {
      if (native) {
        if (!attempt && cached) return {sources:[cached],cached:true}
        return read(item)
      }
      return {sources:item.videoUrl ? ['/api/workbench?topicMedia=1&id='+encodeURIComponent(item.id)+'&v='+attempt] : []}
    }
    load().then(data=>{if (!closed) setResult(data)},error=>{if (!closed) setResult({error:error.message})})
    return ()=>{closed=true}
  },[item.id, item.resolvedUrl, item.url, item.videoUrl, native, attempt, cache])

  function reload() {
    cache.current.delete(item.id)
    setEmbedFailed(false)
    setResult(null)
    setIndex(0)
    retry(n=>n+1)
  }
  if (!result || !native && !result.sources?.length && !embed && item.parseStatus==='parsing') {
    return <div className="topic-player-fallback"><RefreshCw size={22} className="spin"/>
      <p>{native ? '正在通过本机 ego lite 读取视频…' : '正在获取视频…'}</p></div>
  }
  const src = result.sources?.[index]
  if (src) return <Video key={src} src={src}
    onReady={()=>{if(native) cache.current.set(item.id,src)}}
    onFail={()=>{
      cache.current.delete(item.id)
      if (result.cached) reload()
      else setIndex(index+1)
    }}/>
  if (embed && !embedFailed) return <PlatformPlayer embed={embed} title={item.title} onFail={()=>setEmbedFailed(true)}/>
  return <div className="topic-player-fallback">
    <Film size={26}/>
    <p>{result.error || (native || embedFailed ? '平台暂时无法播放这条视频，请重新读取。' :
      post ? '请在 Mac 工作台 0.4.5 或更高版本中播放，并在 ego lite 登录原平台。' : '这条链接暂时没有可内嵌的视频。')}</p>
    <div className="topic-player-fallback-actions">
      {(native || item.videoUrl || embedFailed) && <Button size="sm" variant="outline" onClick={reload}><RefreshCw size={13}/>重新读取</Button>}
      <OriginalTopicLink item={item} className="topic-source-btn">打开原帖<ArrowUpRight size={14}/></OriginalTopicLink>
    </div>
  </div>
}
