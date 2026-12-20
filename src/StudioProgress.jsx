import React, { useEffect, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { watchRefresh } from './background-refresh.js'
import { exactNumber, platforms } from './analytics-data.js'
import { workKey } from './studio-links.js'

// Topics, cover history and analytics have independent revisions.
export function useStudioProgress(project) {
  const [progress, setProgress] = useState(null)
  useEffect(() => {
    if (!project) return
    let controller
    async function refresh() {
      controller?.abort()
      controller = new AbortController()
      const { signal } = controller
      try {
        const response = await fetch('/api/workbench?studioProgress=' + encodeURIComponent(project.id), { signal })
        if (!response.ok) throw new Error('暂时无法读取项目联动进度')
        const next = await response.json()
        if (!signal.aborted) setProgress(next)
      } catch {
        if (!signal.aborted) setProgress(current => ({
          ...(current?.projectId === project.id ? current : { projectId: project.id }),
          problem: '联动数据刷新失败，当前进度可能有延迟',
        }))
      }
    }
    refresh()
    const stop = watchRefresh(refresh, 8000)
    return () => { stop(); controller.abort() }
  }, [project])
  return progress?.projectId === project?.id ? progress : null
}

export function StudioSources({ step, progress, artifacts }) {
  if (step === 'topic' && progress?.topics?.length) return <div className="studio-sources">
    <strong>已关联选题 · {progress.topics.length}</strong>
    {progress.topics.map(item => <div key={item.id}>
      <a href={item.url} target="_blank" rel="noreferrer">{item.title || item.url} <ArrowUpRight size={13}/></a>
      <small>{item.owner && item.owner + ' · '}{item.category} · {item.count} 条推荐 · {item.comments} 条评论{Number.isFinite(item.likes) && ' · ' + exactNumber(item.likes) + ' 赞'}</small>
      {item.reason && <p>{item.reason}</p>}
    </div>)}
  </div>
  if (step === 'cover' && progress?.cover) {
    const { final, latest, copy } = progress.cover
    const posts = copy?.copies?.length ? copy.copies : [copy?.post].filter(Boolean)
    const showCopy = copy && (posts.length > 1 || copy.post !== artifacts?.post || copy.titles?.join() !== artifacts?.titles?.join())
    return <div className="studio-sources">
      {[final, latest].map((item, index) => item && !(index && item.id === final?.id) &&
        <div className="studio-cover" key={item.id}>
          {item.imageUrl !== artifacts?.coverImageUrl && <a href={item.imageUrl} target="_blank" rel="noreferrer"><img src={item.imageUrl} alt={index ? '最新生成的封面' : '已定稿封面'}/></a>}
          <div><strong>{index ? '最新生成' : '已定稿'}{item.imageUrl === artifacts?.coverImageUrl && ' · 已保存到项目'}</strong>
            {item.title}<small>{item.author}</small></div>
        </div>)}
      {artifacts && <div className="studio-cover">
        {artifacts.coverImageUrl && <a href={artifacts.coverImageUrl} target="_blank" rel="noreferrer"><img src={artifacts.coverImageUrl} alt="项目已保存的封面"/></a>}
        <section><strong>项目已保存{artifacts.coverTitle && ' · ' + artifacts.coverTitle}</strong>
          {artifacts.author && <small>{artifacts.author}</small>}
          {artifacts.titles?.map((title,index) => <p key={index}>{title}</p>)}
          {artifacts.post && <p>{artifacts.post}</p>}
        </section>
      </div>}
      {showCopy && <details open>
        <summary>最新生成的标题与文案{copy.titles?.[0] && ' · ' + copy.titles[0]}</summary>
        {copy.author && <small>{copy.author}</small>}
        {copy.titles?.map((title, index) => <p key={index}>{title}</p>)}
        {posts.map((post,index) => <p key={index}>{post}</p>)}
      </details>}
    </div>
  }
  if (['publish','retrospective'].includes(step) && progress?.metrics) {
    const { rows, date, available } = progress.metrics
    return <div className="studio-sources">
      <a href={'#analytics/' + progress.projectId}>数据看板 <ArrowUpRight size={13}/></a>
      {rows.length ? <><small>{date && '采集于 ' + date + ' · '}作品累计表现</small>
        {rows.map(item => <div key={workKey(item)}>
          <strong>{item.title}</strong>
          <small>{platforms.find(p => p.id === item.platform)?.name || item.platform} · {item.account}{item.published && ' · ' + item.published}{item.owner && ' · ' + item.owner}</small>
          <dl>{[['观看 / 阅读','views'],['曝光','impressions'],['点赞','likes'],['评论','comments'],['收藏','saves'],['分享','shares'],['涨粉','gained']].map(([label,key]) =>
            <div key={key}><dt>{label}</dt><dd>{exactNumber(item[key])}</dd></div>)}</dl>
        </div>)}</> : <small>{available ? '在数据看板的作品详情中关联本项目，或在发布排期中登记作品链接。' : '暂无后台作品快照。示例数据不计入项目。'}</small>}
    </div>
  }
  return null
}
