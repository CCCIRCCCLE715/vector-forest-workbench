import React, { useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, Check, Copy, Hash, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Select } from './components/ui/controls.jsx'
import { copyPlainText } from './clipboard.js'
import './traffic-tags.css'

const source = 'https://betteropc.com/self-media/traffic-tags'
const updateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

function TagCard({ item }) {
  const [notice, setNotice] = useState('')
  const timer = useRef()
  useEffect(() => () => clearTimeout(timer.current), [])

  async function copy() {
    try {
      await copyPlainText(item.tags.join(' '))
      setNotice('已复制')
    } catch {
      setNotice('请手动复制')
    }
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setNotice(''), 2000)
  }

  return <article className="traffic-card">
    <div className="traffic-meta">
      <span>{item.platform}</span>
      {item.category && <span>{item.category}</span>}
      <span className="traffic-status" data-state={item.status}>{item.status}</span>
    </div>
    <h3><a href={item.url} target="_blank" rel="noopener noreferrer">{item.title} <ArrowUpRight size={14}/></a></h3>
    {item.dateRange && <p className="traffic-dates">{item.dateRange}</p>}
    <div className="traffic-tags">{item.tags.map(tag => <span key={tag}>{tag}</span>)}</div>
    <div className="traffic-actions">
      <details>
        <summary>{item.requirements.length ? '参与条件' : '标签说明'}</summary>
        {item.description && <p>{item.description}</p>}
        {item.requirements.length > 0 && <ul>{item.requirements.map((text, i) => <li key={i}>{text}</li>)}</ul>}
        {item.relatedUrl && <a href={item.relatedUrl} target="_blank" rel="noopener noreferrer">活动页面 <ArrowUpRight size={13}/></a>}
      </details>
      <Button type="button" size="sm" variant="outline" onClick={copy} aria-live="polite">
        {notice === '已复制' ? <Check/> : <Copy/>}{notice || '复制标签'}
      </Button>
    </div>
  </article>
}

function TrafficTagsContent() {
  const [feed, setFeed] = useState(null)
  const [error, setError] = useState('')
  const [platform, setPlatform] = useState('')
  const [category, setCategory] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const res = await fetch('/api/workbench?trafficTags=1', { signal: controller.signal })
        const data = await res.json()
        if (!res.ok || !data.items?.length) {
          setError(data.error || '暂时没有可用的流量标签。')
          return
        }
        setFeed(data)
      } catch {
        if (!controller.signal.aborted) setError('加载失败，请检查网络或访问原站。')
      }
    }
    load()
    return () => controller.abort()
  }, [])

  const items = feed?.items || []
  const platforms = [...new Set(items.map(item => item.platform))]
  const scoped = items.filter(item => !platform || item.platform === platform)
  const categories = [...new Set(scoped.map(item => item.category).filter(Boolean))]
  const filtered = scoped.filter(item => !category || item.category === category)
  const active = filtered.filter(item => item.status !== '已失效')
  const expired = filtered.filter(item => item.status === '已失效')

  return <Dialog.Content className="dialog-content dialog-page traffic-dialog">
    <div className="dialog-head">
      <Dialog.Title>推荐流量标签</Dialog.Title>
      <Dialog.Description>
        <a href={source} target="_blank" rel="noopener noreferrer">BetterOPC <ArrowUpRight size={13}/></a>
        {feed && <> · {updateTime.format(new Date(feed.fetchedAt))} 更新</>}
        {feed?.stale && <span role="status"> · 更新失败，显示上次结果</span>}
      </Dialog.Description>
      <Dialog.Close asChild><Button size="icon-sm" variant="ghost" className="dialog-close" aria-label="关闭"><X/></Button></Dialog.Close>
    </div>
    {!feed ? <p role="status">{error || '正在获取流量标签…'}</p> : <>
      <div className="traffic-filters">
        <div role="group" aria-label="平台">
          {['', ...platforms].map(name => <Button key={name} type="button" size="sm"
            variant={platform === name ? 'default' : 'ghost'} aria-pressed={platform === name}
            onClick={() => { setPlatform(name); setCategory('') }}>{name || '全部'}</Button>)}
        </div>
        <Select aria-label="分类" value={category} onChange={event => setCategory(event.target.value)}>
          <option value="">全部分类</option>
          {categories.map(name => <option key={name}>{name}</option>)}
        </Select>
      </div>
      <div className="traffic-list" key={platform + ':' + category}>
        {!active.length && <p>当前筛选下暂无有效标签。</p>}
        <div className="traffic-grid">{active.map(item => <TagCard item={item} key={item.id}/>)}</div>
        {expired.length > 0 && <details className="traffic-expired">
          <summary>已失效（{expired.length}）</summary>
          <div className="traffic-grid">{expired.map(item => <TagCard item={item} key={item.id}/>)}</div>
        </details>}
      </div>
    </>}
  </Dialog.Content>
}

export default function TrafficTagsDialog() {
  return <Dialog.Root>
    <Dialog.Trigger asChild>
      <Button type="button" variant="ghost" size="icon-sm" className="topbar-icon-btn" aria-label="推荐流量标签" title="推荐流量标签">
        <Hash size={16}/>
      </Button>
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className="dialog-overlay"/>
      <TrafficTagsContent/>
    </Dialog.Portal>
  </Dialog.Root>
}
