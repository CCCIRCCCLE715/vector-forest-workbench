// 本机脚本只读取点中的原帖，不扫描推荐流，也不读取或导出登录信息。
function currentSources({platform,id}) {
  const path = location.pathname
  if (platform === 'xiaohongshu') {
    if (!path.endsWith('/'+id)) return []
    const note = window.__INITIAL_STATE__?.note?.noteDetailMap?.[id]?.note
      || document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia?._s.get('note')?.noteDetailMap[id]?.note
    if (note?.noteId !== id) return []
    return Object.values(note.video?.media?.stream || {}).flat()
      .filter(v => v.format === 'mp4' && v.masterUrl)
      .sort((a,b) => Math.abs(Math.min(a.width,a.height)-720)-Math.abs(Math.min(b.width,b.height)-720))
      .flatMap(v => [v.masterUrl,...(v.backupUrls || [])])
  }
  if (platform === 'douyin') {
    if (path !== '/video/'+id) return []
    const v = document.querySelector('[data-e2e="player-container"] video')
    return v ? [v.currentSrc, ...Array.from(v.querySelectorAll('source'),s=>s.src)] : []
  }
  if (platform === 'instagram') {
    if (!path.split('/').includes(id)) return []
    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      if (!s.textContent.includes(id)) continue
      let sources
      JSON.parse(s.textContent, (_,v)=>{
        if (v?.code === id && v.video_versions?.length) sources = v.video_versions.map(x=>x.url)
        return v
      })
      if (sources) return sources
    }
  }
  if (platform === 'x') {
    const post = [...document.querySelectorAll('article')].find(a=>a.querySelector('time')?.closest('a')?.pathname.endsWith('/status/'+id))
    if (!post) return []
    let f = post[Object.keys(post).find(k=>k.startsWith('__reactFiber'))]
    while (f) {
      const t = f.memoizedProps?.tweet
      if (t?.id_str === id) {
        const media = t.extended_entities?.media?.find(m=>m.video_info)
        return (media?.video_info.variants || []).filter(v=>v.content_type==='video/mp4').sort((a,b)=>b.bitrate-a.bitrate).map(v=>v.url)
      }
      f = f.return
    }
  }
  if (platform === 'tiktok') {
    const data = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__')
    const post = data && JSON.parse(data.textContent).__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct
    if (post?.id === id) return [post.video?.playAddr]
  }
  return []
}

function playbackSources(post, list) {
  const hosts = {
    xiaohongshu: /\.xhscdn\.com$/,
    douyin: /\.(douyinvod|douyin|douyincdn)\.com$/,
    instagram: /\.(cdninstagram\.com|fbcdn\.net)$/,
    x: /^video\.twimg\.com$/,
    tiktok: /\.(tiktok\.com|tiktokcdn\.com|tiktokcdn-us\.com)$/,
  }
  return [...new Set(list.filter(v=>typeof v==='string' && /^https?:\/\/[\w.-]+\//i.test(v) && hosts[post.platform].test(new URL(v).hostname))
    .map(u=>u.replace(/^http:/i,'https:')))].slice(0,3)
}

async function resolveTopicPage(page, input) {
  const post = playbackPost(input.url)
  if (!post) return {error:'无法识别这个原帖地址'}
  const {platform,id} = post
  const visit = link => page.goto(link,{waitUntil:'domcontentloaded',timeout:18000})
  const ready = async (fn,timeout) => {
    try { return await page.waitForFunction(fn,id,{timeout}) }
    catch (err) {
      if (/timeout|timed out/i.test(err.message)) return false
      throw err
    }
  }
  if (platform === 'xiaohongshu') {
    const load = async link => {
      await visit(link)
      await ready(id=>location.pathname.startsWith('/404') || !!window.__INITIAL_STATE__?.note?.noteDetailMap?.[id]?.note || !!document.querySelector('video,.login-container'),5000)
      return page.evaluate(id=>location.pathname.endsWith('/'+id) && (window.__INITIAL_STATE__?.note?.noteDetailMap?.[id]?.note?.noteId===id || !!document.querySelector('video')),id)
    }
    if (!post.hasToken || !await load(post.link)) {
      const title = input.title?.trim().slice(0,64)
      if (!title) return {error:'缺少笔记分享参数，请补充小红书的完整分享链接'}
      if (post.hasToken && await page.evaluate(()=>!!document.querySelector('.login-container,.captcha-container') || /请完成安全验证|访问过于频繁/.test(document.body.innerText))) return {error:'请在 ego lite 完成小红书登录或验证'}
      await visit('https://www.xiaohongshu.com/search_result?keyword='+encodeURIComponent(title)+'&source=web_explore_feed')
      const found = await ready(id=>!!document.querySelector('section.note-item a.cover[href*="/'+id+'"]'),6500)
      if (!found) return {error:'没找到编号一致的小红书笔记。请确认 ego lite 已登录，或粘贴完整分享链接。'}
      const href = await page.evaluate(id=>document.querySelector('section.note-item a.cover[href*="/'+id+'"]')?.href,id)
      const match = playbackPost(href)
      if (match?.id !== id || !match.hasToken || !await load(match.link)) return {error:'这条笔记暂时无法打开，请检查小红书登录和原帖权限'}
      post.link = match.link
    }
    if (input.open) return {opened:true}
  } else {
    await visit(post.link)
    if (platform==='douyin') await ready(()=>!!document.querySelector('[data-e2e="player-container"] video')?.currentSrc,9000)
    if (platform==='x') await ready(id=>[...document.querySelectorAll('article time')].some(t=>t.closest('a')?.pathname.endsWith('/status/'+id)),10000)
  }
  const sources = playbackSources(post,await page.evaluate(currentSources,{platform,id}))
  if (!sources.length) return {error:'当前原帖没有可播放的视频，请确认 ego lite 已登录且有权观看。'}
  return {sources,link:post.link}
}

async function playTopic(input) {
  const task = await createTaskSpace('选题播放 '+Date.now())
  let result
  try {
    result = await resolveTopicPage(task.page('p1'),input)
  } finally {
    if (task.ownership==='agent') await task.finish({keep:result?.opened?['p1']:[]})
  }
  console.log('VFMEDIA:'+JSON.stringify(result))
}
