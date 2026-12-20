import React, { useEffect, useSyncExternalStore } from 'react'
import { FolderSync, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { favoriteKey, favoriteStart } from './favorite-rules.js'
import { shanghaiDate } from './topic-week.js'

const bridge = () => window.webkit?.messageHandlers?.favoriteReader
const listeners = new Set()
const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn) }
let state = null
function update(changes) {
  state = changes ? { ...state, ...changes } : null
  listeners.forEach(fn => fn())
}

async function receive(payload) {
  if (payload === 'cancel') return update(null)
  if (payload === 'missing') return update({running:false, install:true, error:'请先安装并打开 ego lite，登录小红书和抖音。'})
  if (payload === 'error' || payload === 'busy') return update({running:false, error:payload === 'busy' ? '本机正在同步收藏，请稍后再试。' : '读取中断，请确认 ego lite 已启动。'})
  const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), ch => ch.charCodeAt(0))))
  if (data.done) return update({running:false, stopped:data.stopped})
  const {items, ...stats} = data
  update({[stats.platform]:stats})
  if (!items.length) return
  const response = await fetch('/api/workbench', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({action:'topics.importFavorites', input:{accountId:state.accountId, items}}),
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '保存失败，请稍后再同步')
  update({saved:state.saved + result.added, repaired:state.repaired + (result.repaired || 0), repeated:state.repeated + result.duplicates, rejected:state.rejected + result.skipped})
}

// 切换栏目时继续处理已确认的任务，每一批都由服务端重新核对登录账号。
function start(user, items) {
  if (state?.running) return
  update(null)
  if (!bridge()) {
    update({accountId:user.id, setup:true})
    if (!window.webkit?.messageHandlers?.localCli && /Macintosh/.test(navigator.userAgent)) {
      location.href = 'vfworkbench://favorites/' + user.id
    }
    return
  }
  update({accountId:user.id, running:true, saved:0, repaired:0, repeated:0, rejected:0})
  let queue = Promise.resolve()
  window.__vfFavorites = payload => {
    queue = queue.then(() => {
      if (state?.running && state.accountId === user.id) return receive(payload)
    }).catch(error => {
      bridge().postMessage({stop:true})
      update({running:false, error:error.message})
    })
  }
  const repair = items.filter(i => !i.deletedAt && !i.resolvedUrl && i.sourcePostId?.startsWith('xiaohongshu:') && !i.url.includes('xsec_token=')).map(i => i.sourcePostId)
  bridge().postMessage({ repair, accountId:user.id, member:user.name + ' · ' + user.username, known:items.map(favoriteKey).filter(Boolean) })
}

export default function FavoriteSync({user, library, refresh, showWeek}) {
  const sync = useSyncExternalStore(subscribe, () => state)
  const own = sync?.accountId === user.id ? sync : null
  const request = location.hash.match(/^#topics\/sync\/([a-f0-9-]+)$/i)?.[1]
  useEffect(() => {
    if (!request || !library || !bridge()) return
    location.replace('#topics')
    if (request === user.id) start(user, library.items)
    else if (!state?.running) { update(null); update({accountId:user.id,error:'浏览器与客户端的工作台账号不同，请先切换到同一账号。'}) }
  }, [request, library, user.id])
  useEffect(() => {
    if ((own?.saved || own?.repaired) && !own.running) refresh()
  }, [own?.running])
  const rows = [own?.douyin, own?.xiaohongshu].filter(Boolean)
  const sum = key => rows.reduce((total, row) => total + row[key], 0)
  const partial = rows.some(row => row.message !== '已读完')
  const since = favoriteStart(shanghaiDate())
  return <>
    <Button type="button" variant="outline" disabled={!!sync?.running || !library}
      title={since + ' 起发布的小红书和抖音视频，自动跳过重复'} onClick={() => start(user, library.items)}>
      <FolderSync size={15}/>{own?.running ? '同步中…' : '一键读取收藏夹'}
    </Button>
    {own && <div className="favorite-report" role="status">
      {own.setup ? <div>
        <strong>用 Mac 工作台读取本机收藏</strong>
        <p>请使用 0.3.5 或更高版本，在 ego lite 登录自己的小红书和抖音，再从客户端「选题中台」同步。</p>
        <a href="/downloads/workbench-macos.dmg" target="_blank" rel="noreferrer">下载 Mac 工作台</a>
        <a href="https://lite.ego.app/" target="_blank" rel="noreferrer">下载 ego lite</a>
      </div> : <div>
        <strong>{own.error ? '未完成同步' : own.stopped ? '已停止' : own.running ? '同步本机收藏' : partial ? '部分读取' : '同步完成'}
          {!!rows.length && ' · 新增 ' + own.saved + ' 条参考视频'}</strong>
        {!!own.repaired && <span> · 补齐 {own.repaired} 条原帖链接</span>}
        {!!own.saved && <button type="button" onClick={() => {refresh(); showWeek()}}>查看本周</button>}
        {own.error && <p>{own.error}</p>}
        {own.install && <a href="https://lite.ego.app/" target="_blank" rel="noreferrer">下载 ego lite</a>}
        {!own.error && <p>{since} 起发布 · AI、影视、编程与网页设计 · 仅同步到团队参考库</p>}
        {rows.map(row => <p key={row.platform}>{row.platform === 'douyin' ? '抖音' : '小红书'} · 已读 {row.read} 条 · {row.message}</p>)}
        {!!rows.length && <p>已收录 {sum('duplicates') + own.repeated} 条 · 已筛除 {sum('filtered') + own.rejected} 条 · 信息不全 {sum('unknown')} 条</p>}
      </div>}
      {own.running
        ? <button type="button" disabled={own.stopping} onClick={() => {bridge().postMessage({stop:true});update({stopping:true})}}>{own.stopping ? '正在停止' : '停止'}</button>
        : <button type="button" aria-label="关闭同步结果" onClick={() => update(null)}><X size={16}/></button>}
    </div>}
  </>
}
