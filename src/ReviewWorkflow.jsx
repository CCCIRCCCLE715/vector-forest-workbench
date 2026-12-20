import React, { useState } from 'react'
import { CheckSquare, RefreshCw } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { periodName, todayDate } from './model.js'
import { reviewChecks, roughKind } from './studio-model.js'
import './review-workflow.css'

const labels = {
  submitted: '待审核',
  approved: '已通过',
  changes_requested: '已退回',
}
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
})

export function ReviewBadge({ review, hasComments }) {
  return <strong className="video-review-badge" data-status={review?.status}>{labels[review?.status] || (hasComments ? '已提审' : '未提审')}</strong>
}

export default function ReviewWorkflow({ video, kind, latest, reworkOwner, initialSubmitter, onAction, onRefresh }) {
  const [form, setForm] = useState(null)
  const [checkedKeys, setCheckedKeys] = useState([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const review = video.review
  const rework = review?.rework
  const canSubmit = !review && latest
  const canDecide = review?.status === 'submitted'
  const selfItems = kind === roughKind ? reviewChecks.rough : reviewChecks.fine
  const decisionItems = kind === roughKind ? reviewChecks.roughDecision : reviewChecks.fineDecision

  function open(next) {
    setError('')
    setCheckedKeys([])
    setForm(next)
  }

  function toggleCheck(key) {
    setCheckedKeys(current => current.includes(key) ? current.filter(item => item !== key) : [...current, key])
  }

  async function run(operation) {
    setBusy(true)
    setError('')
    try {
      await operation()
      setForm(null)
      setCheckedKeys([])
    } catch (failure) {
      setError(failure.message || '暂时无法保存，请重试')
    } finally {
      setBusy(false)
    }
  }

  function submitWithChecks(event) {
    event.preventDefault()
    if (!selfItems.every(([key]) => checkedKeys.includes(key))) {
      setError('请逐项完成并勾选提审自检清单')
      return
    }
    run(() => onAction('review.submit', { submitter: initialSubmitter, selfChecks: checkedKeys, requireChecks: true }))
  }

  function withdrawDirect() {
    if (!confirm('确定撤回本次审核吗？撤回后可重新提交。')) return
    run(() => onAction('review.withdraw', {}))
  }

  function approveWithChecks(event) {
    event.preventDefault()
    if (!decisionItems.every(([key]) => checkedKeys.includes(key))) {
      setError('请完成审核核对清单后再通过')
      return
    }
    run(() => onAction('review.decide', { decision: 'approved', reviewerChecks: checkedKeys, requireChecks: true }))
  }

  function saveReturn(event) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const input = { decision: 'changes_requested' }
    input.reason = (values.get('reason') || '').toString().trim()
    if (!input.reason) {
      setError('请填写退回原因')
      return
    }
    if (values.get('dueDate')) {
      input.dueDate = values.get('dueDate')
      input.duePeriod = values.get('duePeriod')
    }
    run(() => onAction('review.decide', input))
  }

  return <section className="review-workflow" aria-label="版本审核">
    <div className="review-workflow-head">
      <div className="review-workflow-title" aria-live="polite">
        <h2>版本审核</h2>{review && <ReviewBadge review={review}/>}
        {review?.submittedAt && <small>{review.submitter ? `${review.submitter} · ` : ''}{timestamp.format(new Date(review.submittedAt))} 提审{review.selfChecks?.length ? `（已完成 ${review.selfChecks.length} 项自检）` : ''}</small>}
        {review?.decidedAt && <small>{review.decidedBy?.name ? `${review.decidedBy.name} · ` : ''}{timestamp.format(new Date(review.decidedAt))} 审核{review.reviewerChecks?.length ? `（已核对 ${review.reviewerChecks.length} 项）` : ''}</small>}
      </div>
      <div className="review-workflow-actions">
        {canSubmit && <Button type="button" size="sm" disabled={busy} onClick={() => open(form === 'submit' ? null : 'submit')}>{busy && form === 'submit' ? '正在提交…' : '提交审核'}</Button>}
        {canDecide && <>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={withdrawDirect}>撤回审核</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => open(form === 'changes_requested' ? null : 'changes_requested')}>退回修改</Button>
          <Button type="button" size="sm" disabled={busy} onClick={() => open(form === 'approve' ? null : 'approve')}>{busy && form === 'approve' ? '正在处理…' : '通过'}</Button>
        </>}
        <Button type="button" size="icon-xs" variant="ghost" title="刷新审核状态" aria-label="刷新审核状态" disabled={busy} onClick={() => run(onRefresh)}><RefreshCw size={14}/></Button>
      </div>
    </div>
    {!review && <p className="review-workflow-detail">{latest ? '团队成员已可查看和批注。点击「提交审核」逐项确认自检清单后，会加入待审片列表并提醒审核负责人。' : '请切换到最新视频版本提审。'}</p>}
    {review?.reason && <p className="review-workflow-reason"><strong>退回原因</strong> {review.reason}</p>}
    {rework && <p className="review-workflow-detail">
      <strong>{rework.state === 'resubmitted' ? '已提交改稿' : '待提交改稿'}</strong>
      {reworkOwner && <span>负责人 {reworkOwner}</span>}
      {rework.dueDate && <span>截止 {rework.dueDate} {periodName(rework.duePeriod)}</span>}
    </p>}
    {form === 'submit' && canSubmit && <form className="review-workflow-form" onSubmit={submitWithChecks}>
      <p className="review-workflow-detail"><CheckSquare size={14}/> <strong>{kind === roughKind ? '口播粗剪提审自检清单' : '精剪提审自检清单'}</strong>（全部确认后方可提审）</p>
      <div className="checks">
        {selfItems.map(([key, label]) => <label key={key} className={checkedKeys.includes(key) ? 'checked' : ''} style={{ display: 'flex', alignItems: 'center', gap: '8px', width: '100%' }}>
          <input type="checkbox" checked={checkedKeys.includes(key)} onChange={() => toggleCheck(key)}/>
          <span>{label}</span>
        </label>)}
      </div>
      <div className="review-workflow-actions">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open(null)}>取消</Button>
        <Button size="sm" disabled={busy || checkedKeys.length < selfItems.length}>{busy ? '正在提交…' : '确认完成自检并提审'}</Button>
      </div>
    </form>}
    {form === 'approve' && canDecide && <form className="review-workflow-form" onSubmit={approveWithChecks}>
      <p className="review-workflow-detail"><CheckSquare size={14}/> <strong>{kind === roughKind ? '粗剪审核确认' : '负责人两遍复审清单'}</strong></p>
      <div className="checks">
        {decisionItems.map(([key, label]) => <label key={key} className={checkedKeys.includes(key) ? 'checked' : ''} style={{ display: 'flex', alignItems: 'center', gap: '8px', width: '100%' }}>
          <input type="checkbox" checked={checkedKeys.includes(key)} onChange={() => toggleCheck(key)}/>
          <span>{label}</span>
        </label>)}
      </div>
      <div className="review-workflow-actions">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open(null)}>取消</Button>
        <Button size="sm" disabled={busy || checkedKeys.length < decisionItems.length}>{busy ? '正在处理…' : '确认通过审核'}</Button>
      </div>
    </form>}
    {form === 'changes_requested' && canDecide && <form className="review-workflow-form" onSubmit={saveReturn}>
      <label className="review-workflow-reason-field">退回原因<textarea name="reason" rows={2} maxLength={500} required autoFocus placeholder="写下需要修改的内容"/></label>
      <div className="review-workflow-deadline">
        <label>改稿截止日期<input type="date" name="dueDate" min={todayDate()} aria-describedby="review-deadline-hint"/></label>
        <label>时段<select name="duePeriod" defaultValue="pm"><option value="am">上午</option><option value="pm">下午</option></select></label>
      </div>
      <small id="review-deadline-hint">日期留空时，沿用节点或项目尚未到期的排期。</small>
      <div className="review-workflow-actions">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open(null)}>取消</Button>
        <Button size="sm" disabled={busy}>{busy ? '正在处理…' : '确认退回'}</Button>
      </div>
    </form>}
    {busy && !form && <p className="review-workflow-detail" role="status">正在更新审核状态…</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}
