// 由 Mac 安装包与 favorite-rules.js 一起提供。网页只传入账号和库内原帖编号。
const emit = data => console.log('VF:' + Buffer.from(JSON.stringify(data)).toString('base64'))
const day = ms => new Date(ms + 28800000).toISOString().slice(0, 10)

function blocked() {
  return /请完成安全验证|请完成验证|请进行安全验证|访问受限|账号异常|网络环境存在风险|访问过于频繁|操作过于频繁|拖动滑块|验证码登录|登录后查看/.test(document.body.innerText.slice(0, 800)) ||
    [...document.querySelectorAll('iframe[src*="captcha"], #captcha_container, .login-container .qrcode')].some(n => n.clientWidth && n.clientHeight && n.getClientRects().length)
}

function douyinPage() {
  if (location.pathname !== '/user/self' || new URL(location.href).searchParams.get('showTab') !== 'favorite_collection') return
  const selected = [...document.querySelectorAll('[role=tab][aria-selected=true]')].map(tab => tab.innerText.trim())
  if (!selected.includes('收藏') || !selected.includes('视频')) return
  const list = [...document.querySelectorAll('[data-e2e="scroll-list"]')].find(el => el.getClientRects().length)
  if (!list) return
  const rows = []
  for (const a of list.querySelectorAll('a[href*="/video/"]')) {
    const id = a.pathname.match(/^\/video\/(\d+)/)?.[1]
    if (!id) continue
    const li = a.closest('li') || a
    let fiber = li[Object.keys(li).find(k => k.startsWith('__reactFiber'))]
    while (fiber && !fiber.memoizedProps?.itemInfo) fiber = fiber.return
    const info = fiber?.memoizedProps?.itemInfo
    if (info?.awemeId !== id || !info.createTime) { rows.push({id}); continue }
    rows.push({id, time:info.createTime * 1000, title:info.itemTitle || info.desc, description:info.desc,
      author:info.authorInfo?.nickname, authorId:info.authorInfo?.uid || info.authorInfo?.secUid, cover:info.video?.coverUrlList?.[0]})
  }
  return {rows, end:/暂时没有更多|没有更多了|暂无收藏|还没有收藏/.test(list.parentElement.innerText)}
}

function scrollDouyin() {
  let el = [...document.querySelectorAll('[data-e2e="scroll-list"]')].find(e => e.getClientRects().length)
  while (el && !(el.scrollHeight > el.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement
  el ||= document.scrollingElement
  el.scrollTop = el.scrollHeight
  el.dispatchEvent(new Event('scroll'))
}

function redPage() {
  const user = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia?._s.get('user')
  if (user?.activeTab?.index !== 1 || new URL(location.href).searchParams.get('tab') !== 'fav' ||
      !location.pathname.endsWith('/' + user.noteQueries[1]?.userId)) return
  const notes = user.notes[1]
  return { rows:notes.map(n => ({ id:n.noteCard?.noteId || n.id, type:n.noteCard?.type, token:n.xsecToken,
    author:n.noteCard?.user?.nickname || n.noteCard?.user?.nickName, authorId:n.noteCard?.user?.userId })),
    end:user.noteQueries[1].hasMore === false }
}

async function redDetail(page, id) {
  // 从自己的收藏卡片打开详情。只接收当前视频的原帖日期，不能用收藏或修改时间代替。
  const selector = 'section.note-item a.cover[href*="/' + id + '"]'
  const opened = await page.evaluate(({id, selector}) => {
    const user = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('user')
    const link = document.querySelector(selector)
    if (!link || !link.pathname.endsWith('/' + id) || user.activeTab.index !== 1 ||
        !location.pathname.endsWith('/' + user.noteQueries[1].userId)) return false
    link.scrollIntoView({block:'center', behavior:'instant'})
    link.click()
    return true
  }, {id, selector})
  if (!opened) return {missingCard:true}
  let row = {}
  for (let wait = 0; wait < 10; wait++) {
    await page.waitForTimeout(450)
    if (await page.evaluate(blocked)) return {blocked:true}
    row = await page.evaluate(id => {
      const stores = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
      const detail = stores.get('note')
      const note = detail?.noteDetailMap[id]?.note
      if (detail?.currentNoteId !== id || note?.noteId !== id || note.type !== 'video' || !note.time) return {}
      const card = stores.get('user').notes[1].find(n => n.noteCard?.noteId === id)?.noteCard
      return { id, time:note.time, title:note.title || card?.displayTitle || note.desc,
        description:[note.desc, ...(note.tagList || []).map(tag => tag.name)].join(' '),
        author:note.user?.nickname || note.user?.nickName || card?.user?.nickname || card?.user?.nickName,
        authorId:note.user?.userId || card?.user?.userId, cover:card?.cover?.urlDefault }
    }, id)
    if (row.time) break
  }
  if (await page.evaluate(() => !!document.querySelector('.note-detail-mask'))) {
    await page.press('body','Escape')
    await page.waitForFunction(() => !document.querySelector('.note-detail-mask') && new URL(location.href).searchParams.get('tab') === 'fav', undefined, {timeout:6000})
  }
  return row
}

async function readList(page, platform, known, cache, report, stopped, repair) {
  const dy = platform === 'douyin'
  const name = dy ? '抖音' : '小红书'
  const stats = {platform, read:0, duplicates:0, unknown:0, filtered:0, added:0, message:'正在打开' + name}
  const seen = new Set()
  const today = day(Date.now())
  let batch = []
  function flush(message) {
    stats.message = message
    report({ ...stats, items:batch })
    batch = []
  }
  const restricted = name + '需要登录或验证，请在 ego lite 完成后重试'
  flush(stats.message)
  try {
    if (dy) await page.goto('https://www.douyin.com/user/self?showTab=favorite_collection')
    else {
      await page.goto('https://www.xiaohongshu.com/explore')
      const ownPath = () => [...document.querySelectorAll('a[href*="/user/profile/"]')].find(a => a.innerText.trim() === '我')?.pathname
      await page.waitForFunction(ownPath, undefined, {timeout:12000})
      const path = await page.evaluate(ownPath)
      if (!/^\/user\/profile\/[a-f\d]{24}$/i.test(path)) return flush(restricted)
      await page.goto('https://www.xiaohongshu.com' + path + '?tab=fav&subTab=note')
    }
    const read = dy ? douyinPage : redPage
    let idle = 0, missing = 0
    for (;;) {
      if (stopped()) return flush('已停止')
      if (await page.evaluate(blocked)) return flush(restricted)
      const result = await page.evaluate(read)
      if (!result || !result.rows.length && !result.end) {
        if (++idle >= 15) return flush(name + '未读到收藏列表，请检查登录及收藏页')
        await page.waitForTimeout(800)
        continue
      }
      let fresh = 0
      for (let row of result.rows) {
        if (!row.id || seen.has(row.id)) continue
        seen.add(row.id)
        fresh++
        if (!dy && row.type !== 'video') continue
        const key = platform + ':' + row.id
        stats.read++
        if (known.has(key)) {
          stats.duplicates++
          if (row.token && repair.has(key)) {
            batch.push({sourcePostId:key, noteToken:row.token, repair:true})
            if (batch.length >= 10) flush('补齐原帖链接')
          }
          continue
        }
        if (isOwnAuthor(row.author, row.authorId, platform) || cache.has(key)) { stats.filtered++; continue }
        const noteToken = row.token
        if (!dy) {
          if (stopped()) return flush('已停止')
          if (await page.evaluate(blocked)) return flush(restricted)
          row = await redDetail(page,row.id)
          if (row.blocked) return flush(restricted)
          await page.waitForTimeout(2200)
        }
        if (!row.time || !Number.isFinite(row.time)) { stats.unknown++; missing++ }
        else {
          missing = 0
          const item = { sourcePostId:key, noteToken, type:'video', publishedAt:day(row.time),
            title:(row.title || '').trim().slice(0,300), description:(row.description || '').slice(0,1000),
            author:row.author?.slice(0,100), authorId:row.authorId, cover:row.cover?.slice(0,2048) }
          const {skip} = screenFavorite(item, today)
          if (skip === 'unknown' || skip === 'invalid') stats.unknown++
          else if (skip) { cache.add(key); stats.filtered++ }
          else { batch.push(item); stats.added++ }
        }
        if (missing >= 5) return flush(row.missingCard ? '收藏卡片未显示，已暂停' : '未能核实原帖信息，已暂停')
        if (batch.length >= 10 || (!dy && (stats.read % 5 === 0 || (batch.length && stats.added === 1)))) flush('读取中')
      }
      if (result.end) return flush('已读完')
      if (!fresh && ++idle >= 3) return flush('列表未继续加载，已保留读到的部分')
      if (fresh) idle = 0
      flush('读取中')
      if (dy) await page.evaluate(scrollDouyin)
      else await page.evaluate(count => {
        const u = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('user')
        if (u.activeTab.index !== 1 || u.notes[1].length > count) return
        // 已收录和已筛除的视频不会打开详情，也需要随列表滚动以显示后续卡片。
        const cards = document.querySelectorAll('section.note-item a.cover')
        cards[cards.length - 1]?.scrollIntoView({block:'start', behavior:'instant'})
      }, result.rows.length)
      await page.waitForTimeout(dy ? 2600 : 2200)
    }
  } catch (error) {
    flush(name + '读取中断，请检查登录、验证或网络')
    if (error.code?.includes('CONTROL') || error.code?.includes('OWNERSHIP')) throw error
  }
}

async function syncFavorites(input) {
  const { existsSync, readFileSync, writeFileSync, mkdirSync } = await import('node:fs')
  const { homedir } = await import('node:os')
  const folder = homedir() + '/Library/Application Support/VectorForest/Favorites'
  mkdirSync(folder, {recursive:true, mode:0o700})
  const file = folder + '/' + input.accountId + '.txt'
  const cache = new Set(existsSync(file) ? readFileSync(file,'utf8').split('\n').filter(Boolean) : [])
  const known = new Set(input.known)
  const stopped = () => existsSync(input.stopPath)
  const task = await taskSpace('向量森林 · 同步收藏 ' + Date.now())
  const page = task.page('p1')
  for (const platform of ['douyin','xiaohongshu']) {
    if (stopped()) break
    await readList(page, platform, known, cache, emit, stopped, new Set(input.repair))
    writeFileSync(file, [...cache].join('\n'), {mode:0o600})
  }
  await task.finish({keep:[]})
  emit({done:true, stopped:stopped()})
}
