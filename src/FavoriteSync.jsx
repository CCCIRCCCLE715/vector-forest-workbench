import React, { useEffect, useState, useSyncExternalStore } from 'react'
import { FolderSync, RotateCcw, SlidersHorizontal, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { favoriteKey, favoriteStart } from './favorite-rules.js'
import { shanghaiDate } from './topic-week.js'

const bridge = () => window.webkit?.messageHandlers?.favoriteReader
const listeners = new Set()
const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn) }
let state = null
let activeRunToken = 0

function update(changes) {
  state = changes ? { ...state, ...changes } : null
  listeners.forEach(fn => fn())
}

function hasValidXsecToken(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.includes('xsec_token=')) return false
  try {
    const token = new URL(rawUrl).searchParams.get('xsec_token')
    return Boolean(token && /^[A-Za-z0-9_-]{12,256}={0,2}$/.test(token))
  } catch {
    return false
  }
}

async function receive(payload, runToken) {
  if (runToken !== activeRunToken) return
  if (payload === 'cancel') return update(null)
  if (payload === 'missing') return update({ running: false, install: true, error: '请先安装并打开 ego lite，登录小红书和抖音。' })
  if (payload === 'error' || payload === 'busy') {
    return update({ running: false, error: payload === 'busy' ? '本机正在同步收藏，请稍后再试。' : '读取中断，请确认 ego lite 已启动。' })
  }
  const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), ch => ch.charCodeAt(0))))
  if (runToken !== activeRunToken) return
  if (data.done) return update({ running: false, stopping: false, stopped: data.stopped || state?.stopping })
  if (state?.stopping) return
  const { items, ...stats } = data
  update({ [stats.platform]: stats })
  if (!items.length || state?.stopping) return
  const response = await fetch('/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'topics.importFavorites',
      input: {
        accountId: state.accountId,
        items,
        skipThemeFilter: Boolean(state.skipThemeFilter),
      },
    }),
  })
  if (runToken !== activeRunToken || state?.stopping) return
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '保存失败，请稍后再同步')
  update({
    saved: state.saved + result.added,
    repaired: state.repaired + (result.repaired || 0),
    repeated: state.repeated + result.duplicates,
    rejected: state.rejected + result.skipped,
  })
}

function stopRunningSync() {
  activeRunToken++
  try { bridge()?.postMessage({ stop: true }) } catch {}
  update({ running: false, stopping: false, stopped: true })
}

// 切换栏目时继续处理已确认的任务，每一批都由服务端重新核对登录账号。
function start(user, items, syncOptions = {}) {
  if (state?.running) return
  const platforms = Array.isArray(syncOptions.platforms) && syncOptions.platforms.length
    ? syncOptions.platforms
    : ['douyin', 'xiaohongshu']
  const skipThemeFilter = Boolean(syncOptions.skipThemeFilter)
  const clearCache = Boolean(syncOptions.clearCache)

  update(null)
  if (!bridge()) {
    update({ accountId: user.id, setup: true })
    if (!window.webkit?.messageHandlers?.localCli && /Macintosh/.test(navigator.userAgent)) {
      location.href = 'vfworkbench://favorites/' + user.id
    }
    return
  }
  const runToken = ++activeRunToken
  update({
    accountId: user.id,
    running: true,
    stopping: false,
    platforms,
    skipThemeFilter,
    clearCache,
    saved: 0,
    repaired: 0,
    repeated: 0,
    rejected: 0,
  })
  let queue = Promise.resolve()
  window.__vfFavorites = payload => {
    queue = queue.then(() => {
      if (runToken === activeRunToken && state?.running && state.accountId === user.id) {
        return receive(payload, runToken)
      }
    }).catch(error => {
      if (runToken !== activeRunToken) return
      try { bridge()?.postMessage({ stop: true }) } catch {}
      update({ running: false, stopping: false, error: error.message })
    })
  }
  const repair = items
    .filter(i => {
      if (i.deletedAt) return false
      const key = i.sourcePostId || favoriteKey(i)
      return key.startsWith('xiaohongshu:') && !hasValidXsecToken(i.resolvedUrl || i.url)
    })
    .map(i => i.sourcePostId || favoriteKey(i))
  bridge().postMessage({
    repair,
    accountId: user.id,
    member: user.name + ' · ' + user.username,
    known: items.map(favoriteKey).filter(Boolean),
    platforms,
    skipThemeFilter,
    clearCache,
  })
}

export default function FavoriteSync({ user, library, refresh, showWeek }) {
  const sync = useSyncExternalStore(subscribe, () => state)
  const own = sync?.accountId === user.id ? sync : null
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [platformScope, setPlatformScope] = useState('both')
  const [skipThemeFilter, setSkipThemeFilter] = useState(false)
  const [clearCache, setClearCache] = useState(false)

  const selectedPlatforms = platformScope === 'douyin'
    ? ['douyin']
    : platformScope === 'xiaohongshu'
      ? ['xiaohongshu']
      : ['douyin', 'xiaohongshu']

  const request = location.hash.match(/^#topics\/sync\/([a-f0-9-]+)$/i)?.[1]
  useEffect(() => {
    if (!request || !library || !bridge()) return
    location.replace('#topics')
    if (request === user.id) start(user, library.items, { platforms: selectedPlatforms, skipThemeFilter, clearCache })
    else if (!state?.running) {
      update(null)
      update({ accountId: user.id, error: '浏览器与客户端的工作台账号不同，请先切换到同一账号。' })
    }
  }, [request, library, user.id])

  useEffect(() => {
    if ((own?.saved || own?.repaired) && !own.running) refresh()
  }, [own?.running])

  const rows = [own?.douyin, own?.xiaohongshu].filter(Boolean)
  const sum = key => rows.reduce((total, row) => total + (row[key] || 0), 0)
  const partial = rows.some(row => row.message !== '已读完')
  const since = favoriteStart(shanghaiDate())

  function triggerSync(overrideClear = false) {
    setOptionsOpen(false)
    start(user, library.items, {
      platforms: selectedPlatforms,
      skipThemeFilter,
      clearCache: overrideClear || clearCache,
    })
    if (overrideClear || clearCache) setClearCache(false)
  }

  return <>
    <div className="favorite-sync-control">
      <Button type="button" variant="outline" disabled={!!sync?.running || !library}
        title={`${since} 起发布的小红书（视频/图文）和抖音视频，自动跳过重复与本人作品`}
        onClick={() => triggerSync(false)}>
        <FolderSync size={15}/>{own?.running ? '同步中…' : '一键读取收藏夹'}
      </Button>
      <Button type="button" variant={optionsOpen ? 'secondary' : 'outline'} size="icon-sm"
        className="favorite-sync-gear"
        disabled={!!sync?.running || !library}
        aria-expanded={optionsOpen}
        aria-label="收藏同步范围与重扫设置"
        title="选择同步平台、放开主题过滤或清空重扫"
        onClick={() => setOptionsOpen(v => !v)}>
        <SlidersHorizontal size={14}/>
      </Button>
      {optionsOpen && <div className="favorite-options-popover" role="region" aria-label="收藏同步设置">
        <div className="favorite-options-head">
          <strong>收藏夹同步设置</strong>
          <button type="button" aria-label="关闭同步设置" onClick={() => setOptionsOpen(false)}><X size={14}/></button>
        </div>
        <div className="favorite-options-platforms" role="radiogroup" aria-label="选择同步平台">
          {[['both', '抖音 + 小红书'], ['douyin', '仅抖音'], ['xiaohongshu', '仅小红书']].map(([val, label]) => (
            <button key={val} type="button" aria-pressed={platformScope === val} onClick={() => setPlatformScope(val)}>
              {label}
            </button>
          ))}
        </div>
        <label className="favorite-option-check">
          <input type="checkbox" checked={skipThemeFilter} onChange={e => setSkipThemeFilter(e.target.checked)}/>
          <span>不过滤主题关键词（同步近 3 个月全部视频与小红书图文）</span>
        </label>
        <label className="favorite-option-check">
          <input type="checkbox" checked={clearCache} onChange={e => setClearCache(e.target.checked)}/>
          <span>清空本机已跳过记录，完整重新扫描</span>
        </label>
        <div className="favorite-options-actions">
          <Button type="button" size="xs" variant="ghost" onClick={() => triggerSync(true)}>
            <RotateCcw size={12}/>清空记录并重扫
          </Button>
          <Button type="button" size="xs" onClick={() => triggerSync(false)}>
            <FolderSync size={12}/>开始同步
          </Button>
        </div>
      </div>}
    </div>
    {own && <div className="favorite-report" role="status">
      {own.setup ? <div>
        <strong>用 Mac 工作台读取本机收藏</strong>
        <p>请在 ego lite 登录自己的小红书和抖音，再从 Mac 客户端「选题中台」同步（支持视频与小红书图文）。</p>
        <a href="/downloads/workbench-macos.dmg" target="_blank" rel="noreferrer">下载 Mac 工作台</a>
        <a href="https://lite.ego.app/" target="_blank" rel="noreferrer">下载 ego lite</a>
      </div> : <div>
        <strong>{own.error ? '未完成同步' : own.stopped ? '已停止' : own.running ? '正在同步本机收藏' : partial ? '部分读取' : '同步完成'}
          {!!rows.length && ` · 新增 ${own.saved} 条参考内容`}</strong>
        {!!own.repaired && <span> · 补齐 {own.repaired} 条原帖链接</span>}
        {!!own.saved && <button type="button" onClick={() => { refresh(); showWeek() }}>去参考视频库查看</button>}
        {own.error && <p>{own.error}</p>}
        {own.install && <a href="https://lite.ego.app/" target="_blank" rel="noreferrer">下载 ego lite</a>}
        {!own.error && <p>{since} 起发布 · {own.skipThemeFilter ? '不限主题关键词' : 'AI、影视、编程与网页设计'} · 含小红书图文 · 自动归入参考视频库</p>}
        {rows.map(row => <p key={row.platform}>{row.platform === 'douyin' ? '抖音' : '小红书'} · 已读 {row.read} 条 · {row.message}</p>)}
        {!!rows.length && <p>已收录 {sum('duplicates') + own.repeated} 条 · 已筛除 {sum('filtered') + own.rejected} 条 · 信息不全 {sum('unknown')} 条</p>}
      </div>}
      {own.running
        ? <button type="button" disabled={own.stopping} onClick={stopRunningSync}>{own.stopping ? '正在停止' : '停止'}</button>
        : <button type="button" aria-label="关闭同步结果" onClick={() => update(null)}><X size={16}/></button>}
    </div>}
  </>
}
