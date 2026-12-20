import React, { useEffect, useMemo, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, Briefcase, CalendarDays, Check, FolderKanban, Pencil, Plus, Trash2, UserRound, X } from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { Badge as UIBadge } from './components/ui/badge.jsx'
import { useAccount, usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import { categories, dealStates, periodName, shortDate } from './model.js'
import { CategoryChecks, OwnerChecks, OwnerOptions, ExternalLink, options } from './editors.jsx'

export default function DealsBoard({ projects = [], members = [], onWorkspaceUpdated, refreshAuth }) {
  const { user } = useAccount()
  const [dealsData, setDealsData, refreshOnShow] = usePageState('deals', null)
  const [statusFilter, setStatusFilter] = useState('')
  const [editing, setEditing] = useState(null)
  const [promoting, setPromoting] = useState(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')

  async function refresh(signal) {
    try {
      const response = await fetch('/api/workbench?deals=1', { signal })
      if (response.status === 401) { await refreshAuth?.(); return }
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || '暂时无法读取商务排期')
      setDealsData(current => current && current.revision >= result.revision ? current : result)
      setProblem('')
    } catch (error) {
      if (error.name !== 'AbortError') setProblem(error.message)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    const update = () => refresh(controller.signal)
    refreshOnShow(update)
    const stop = watchRefresh(update, 15000)
    return () => {
      controller.abort()
      stop()
    }
  }, [])

  const items = dealsData?.items || []
  const filtered = useMemo(() => items.filter(item => !statusFilter || item.status === statusFilter), [items, statusFilter])
  const memberName = id => members.find(m => m.id === id)?.name || '待分配'
  const linkedProject = item => projects.find(p => p.id === item.projectId || p.dealId === item.id) || null

  async function postDealAction(action, input) {
    const response = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, input }),
    })
    const result = await response.json()
    if (response.status === 401) await refreshAuth?.()
    if (!response.ok) throw new Error(result.error || '保存失败，请重试')
    return result
  }

  async function saveForm(event) {
    event.preventDefault()
    if (!editing || busy) return
    setBusy(true)
    setProblem('')
    setNotice('')
    try {
      const result = await postDealAction('deals.save', editing)
      setDealsData({ revision: result.revision, items: result.items })
      setEditing(null)
      setNotice('已保存商务合作记录')
    } catch (error) {
      setProblem(error.message)
    } finally {
      setBusy(false)
    }
  }

  async function removeDeal(deal) {
    if (!confirm(`确定移除「${deal.client}」这条商单记录吗？已关联的项目不会被删除。`)) return
    setBusy(true)
    setProblem('')
    try {
      const result = await postDealAction('deals.delete', { id: deal.id })
      setDealsData({ revision: result.revision, items: result.items })
      setEditing(null)
    } catch (error) {
      setProblem(error.message)
    } finally {
      setBusy(false)
    }
  }

  async function promoteDeal(event) {
    event.preventDefault()
    if (!promoting || busy) return
    setBusy(true)
    setProblem('')
    setNotice('')
    try {
      const result = await postDealAction('deals.promote', promoting)
      if (result.deals) setDealsData({ revision: result.deals.revision, items: result.deals.items })
      if (result.workspace) onWorkspaceUpdated?.(result.workspace)
      setPromoting(null)
      setNotice(result.created ? `已为「${result.project.name}」新建立项并同步客户需求` : `已关联到现有项目「${result.project.name}」`)
    } catch (error) {
      setProblem(error.message)
    } finally {
      setBusy(false)
    }
  }

  return <section className="deals-workspace">
    <Card className="panel">
      <div className="panel-head">
        <div>
          <h2>商务合作与提案排期 <span className="count-tag">{filtered.length}</span></h2>
          <p>保存客户需求、交付日期、提案与客户反馈，定题后一键关联或新建项目排期；普通自主选题可跳过商务。</p>
        </div>
        <div className="panel-actions">
          <select aria-label="商单状态筛选" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
            <option value="">全部状态</option>
            {options(dealStates)}
          </select>
          <Button size="sm" onClick={() => setEditing({
            client: '', title: '', contact: '', brief: '', briefLink: '',
            deliveryDate: '', deliveryPeriod: 'pm', proposal: '', feedback: '',
            status: '待提案', ownerId: user?.id || '',
          })}><Plus size={15}/>登记商单</Button>
        </div>
      </div>

      {notice && <p className="footage-notice" role="status"><Check size={14}/> {notice}</p>}
      {problem && <p className="form-error" role="alert">{problem}</p>}

      {filtered.length ? <div className="table-scroll">
        <table className="project-table">
          <thead>
            <tr>{['客户 / 合作名', '状态', '要求交付日', '负责人', '客户需求与提案', '客户反馈', '关联项目', '操作'].map(col => <th key={col}>{col}</th>)}</tr>
          </thead>
          <tbody>
            {filtered.map(deal => {
              const proj = linkedProject(deal)
              return <tr key={deal.id} id={'deal-' + deal.id}>
                <td>
                  <strong>{deal.client}</strong>
                  {deal.title && deal.title !== deal.client && <div style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>{deal.title}</div>}
                  {deal.contact && <div style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>对接：{deal.contact}</div>}
                </td>
                <td><UIBadge variant={deal.status === '已定题' || deal.status === '已交付' ? 'default' : 'outline'}>{deal.status}</UIBadge></td>
                <td className="numeric">{deal.deliveryDate ? `${shortDate(deal.deliveryDate)} ${periodName(deal.deliveryPeriod)}` : '待确认'}</td>
                <td><span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}><UserRound size={13}/>{memberName(deal.ownerId)}</span></td>
                <td className="note" style={{ maxWidth: '280px' }}>
                  {deal.brief && <div className="project-note-value" title={deal.brief}><strong>需求：</strong>{deal.brief}</div>}
                  {deal.proposal && <div className="project-note-value" title={deal.proposal}><strong>提案：</strong>{deal.proposal}</div>}
                  {deal.briefLink && <ExternalLink href={deal.briefLink}>Brief 文档</ExternalLink>}
                  {!deal.brief && !deal.proposal && !deal.briefLink && '—'}
                </td>
                <td className="note"><span className="project-note-value" title={deal.feedback}>{deal.feedback || '—'}</span></td>
                <td>
                  {proj ? <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <a className="project-link" href={'#studio/' + proj.id}><FolderKanban size={13}/> {proj.name}<ArrowUpRight size={12}/></a>
                    <a className="text-button" href="#timeline" style={{ fontSize: '12px' }}><CalendarDays size={12}/> 查看排期</a>
                  </div> : <Button size="xs" variant="outline" onClick={() => setPromoting({
                    dealId: deal.id,
                    existingProjectId: '',
                    name: deal.title || `${deal.client}合作视频`,
                    category: categories[0],
                    categories: [categories[0]],
                    ownerId: deal.ownerId || user?.id || '',
                    ownerIds: (deal.ownerId || user?.id) ? [deal.ownerId || user?.id] : [],
                    reviewerId: '',
                    end: deal.deliveryDate || '',
                    endPeriod: deal.deliveryPeriod || 'pm',
                  })}>定题立项</Button>}
                </td>
                <td>
                  <Button size="xs" variant="ghost" onClick={() => setEditing({ ...deal })}><Pencil size={13}/>编辑</Button>
                </td>
              </tr>
            })}
          </tbody>
        </table>
      </div> : <div className="empty"><Briefcase size={25}/><p>{dealsData ? '当前暂无商单记录，收到客户 Brief 时点击右上角「登记商单」' : '正在准备商务排期…'}</p></div>}
    </Card>

    <Dialog.Root open={Boolean(editing)} onOpenChange={open => { if (!open && !busy) setEditing(null) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content">
          {editing && <form className="edit-form" onSubmit={saveForm}>
            <div className="dialog-head">
              <Dialog.Title>{editing.id ? '编辑商务合作' : '登记商务合作'}</Dialog.Title>
              <Dialog.Description>保存客户 Brief、提案与反馈，立项后将与项目排期保持双向关联。</Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭"><X size={18}/></Dialog.Close>
            <label>客户 / 品牌名<input required maxLength={120} value={editing.client} onChange={e => setEditing(cur => ({ ...cur, client: e.target.value }))} placeholder="例如：某 AI 工具品牌"/></label>
            <label>合作项目简称<input maxLength={180} value={editing.title || ''} onChange={e => setEditing(cur => ({ ...cur, title: e.target.value }))} placeholder="留空默认用客户名"/></label>
            <label>对接人<input maxLength={80} value={editing.contact || ''} onChange={e => setEditing(cur => ({ ...cur, contact: e.target.value }))} placeholder="客户对接人或媒介"/></label>
            <label>状态<select value={editing.status} onChange={e => setEditing(cur => ({ ...cur, status: e.target.value }))}>{options(dealStates)}</select></label>
            <label>跟进负责人<select value={editing.ownerId || ''} onChange={e => setEditing(cur => ({ ...cur, ownerId: e.target.value }))}><OwnerOptions members={members}/></select></label>
            <div className="date-field">
              <label htmlFor="deal-delivery">要求交付 / 发布日</label>
              <div>
                <input id="deal-delivery" type="date" value={editing.deliveryDate || ''} onChange={e => setEditing(cur => ({ ...cur, deliveryDate: e.target.value }))}/>
                <select value={editing.deliveryPeriod || 'pm'} onChange={e => setEditing(cur => ({ ...cur, deliveryPeriod: e.target.value }))}>
                  <option value="am">上午</option><option value="pm">下午</option>
                </select>
              </div>
            </div>
            <label className="span-2">Brief 文档链接（可选）<input type="url" value={editing.briefLink || ''} onChange={e => setEditing(cur => ({ ...cur, briefLink: e.target.value }))} placeholder="https://..."/></label>
            <label className="span-2">客户需求与限制（卖点、必提点、禁忌）<textarea rows={3} maxLength={8000} value={editing.brief || ''} onChange={e => setEditing(cur => ({ ...cur, brief: e.target.value }))} placeholder="记录客户核心卖点、产品阶段与审核要求"/></label>
            <label className="span-2">我方提案方案<textarea rows={3} maxLength={8000} value={editing.proposal || ''} onChange={e => setEditing(cur => ({ ...cur, proposal: e.target.value }))} placeholder="记录提报给客户的选题方向与切入角度"/></label>
            <label className="span-2">客户反馈<textarea rows={2} maxLength={4000} value={editing.feedback || ''} onChange={e => setEditing(cur => ({ ...cur, feedback: e.target.value }))} placeholder="客户对提案或排期的确认意见"/></label>
            <div className="form-actions span-2">
              {editing.id && <Button type="button" variant="ghost" className="mr-auto text-destructive" disabled={busy} onClick={() => removeDeal(editing)}><Trash2 size={15}/>移除</Button>}
              <Button type="button" variant="outline" disabled={busy} onClick={() => setEditing(null)}>取消</Button>
              <Button disabled={busy}>{busy ? '保存中…' : '保存商单'}</Button>
            </div>
          </form>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>

    <Dialog.Root open={Boolean(promoting)} onOpenChange={open => { if (!open && !busy) setPromoting(null) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="dialog-content">
          {promoting && <form className="edit-form" onSubmit={promoteDeal}>
            <div className="dialog-head">
              <Dialog.Title>从商单立项进入排期</Dialog.Title>
              <Dialog.Description>可新建项目并带入客户 Brief 与交付日，也可直接关联已有项目。重复点击不会重复创建项目。</Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭"><X size={18}/></Dialog.Close>
            <label className="span-2">关联方式
              <select value={promoting.existingProjectId} onChange={e => setPromoting(cur => ({ ...cur, existingProjectId: e.target.value }))}>
                <option value="">＋ 新建项目排期</option>
                {projects.map(p => <option key={p.id} value={p.id}>关联已有项目：{p.name}（{p.month}）</option>)}
              </select>
            </label>
            {!promoting.existingProjectId && <>
              <label className="span-2">项目名称<input required value={promoting.name} onChange={e => setPromoting(cur => ({ ...cur, name: e.target.value }))}/></label>
              <CategoryChecks value={promoting.categories || (promoting.category ? [promoting.category] : [])} onChange={next => setPromoting(cur => ({ ...cur, categories: next, category: next[0] || '' }))}/>
              <OwnerChecks legend="项目负责人" members={members} value={promoting.ownerIds || (promoting.ownerId ? [promoting.ownerId] : [])} onChange={next => setPromoting(cur => ({ ...cur, ownerIds: next, ownerId: next[0] || '' }))}/>
              <label>终审 / 审核人<select value={promoting.reviewerId} onChange={e => setPromoting(cur => ({ ...cur, reviewerId: e.target.value }))}><OwnerOptions members={members} empty="项目负责人兼任"/></select></label>
              <div className="date-field">
                <label htmlFor="promote-deal-end">计划发布日</label>
                <div>
                  <input id="promote-deal-end" type="date" value={promoting.end} onChange={e => setPromoting(cur => ({ ...cur, end: e.target.value }))}/>
                  <select value={promoting.endPeriod} onChange={e => setPromoting(cur => ({ ...cur, endPeriod: e.target.value }))}>
                    <option value="am">上午</option><option value="pm">下午</option>
                  </select>
                </div>
              </div>
            </>}
            <div className="form-actions span-2">
              <Button type="button" variant="outline" disabled={busy} onClick={() => setPromoting(null)}>取消</Button>
              <Button disabled={busy}>{busy ? '处理中…' : promoting.existingProjectId ? '确认关联项目' : '确认立项并入排期'}</Button>
            </div>
          </form>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </section>
}
