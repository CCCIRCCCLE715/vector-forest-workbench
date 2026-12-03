import React, { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { periodName, todayDate } from './model.js'
import { reviewChecks, roughKind } from './studio-model.js'
import './review-workflow.css'

const labels = {
  submitted: '待审核',
  approved: '已通过',
  changes_requested: '已退回',
}
const notifications = [
  ['submitted', '提审通知'],
  ['decision', '审核结果通知'],
  ['task', '改稿待办'],
]
const deliveryLabels = {
  pending: '等待同步',
  unconfigured: '等待飞书配置',
  failed: '同步失败',
  skipped: '无需补发',
}
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
})

export function ReviewBadge({ review }) {
  return <strong className="video-review-badge" data-status={review?.status}>{labels[review?.status] || '未提审'}</strong>
}

export default function ReviewWorkflow({ video, kind, latest, reworkOwner, initialSubmitter, onAction, onRefresh }) {
  const [form, setForm] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const review = video.review
  const rework = review?.rework
  const canSubmit = !review && latest
  const canDecide = review?.status === 'submitted'
  const hasSync = notifications.some(([key]) => ['pending', 'failed', 'unconfigured'].includes(review?.notifications?.[key]?.state))
  const rough = kind === roughKind
  const checks = video.sopVersion && (form === 'submit'
    ? reviewChecks[rough ? 'rough' : 'fine']
    : reviewChecks[rough ? 'roughDecision' : 'fineDecision'])

  function open(next) {
    setError('')
    setForm(next)
  }

  async function run(operation) {
    setBusy(true)
    setError('')
    try {
      await operation()
      setForm(null)
    } catch (failure) {
      setError(failure.message || '暂时无法保存，请重试')
    } finally {
      setBusy(false)
    }
  }

  function save(event) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    if (form === 'submit') {
      run(() => onAction('review.submit', { submitter: values.get('submitter'), selfChecks: values.getAll('sopCheck') }))
      return
    }
    const input = { decision: form, reviewCode: values.get('reviewCode'), reviewerChecks: values.getAll('sopCheck') }
    if (form === 'changes_requested') {
      input.reason = values.get('reason').trim()
      if (!input.reason) {
        setError('请填写退回原因')
        return
      }
      if (values.get('dueDate')) {
        input.dueDate = values.get('dueDate')
        input.duePeriod = values.get('duePeriod')
      }
    }
    run(() => onAction('review.decide', input))
  }

  return <section className="review-workflow" aria-label="版本审核">
    <div className="review-workflow-head">
      <div className="review-workflow-title" aria-live="polite">
        <h2>版本审核</h2><ReviewBadge review={review}/>
        {review?.submittedAt && <small>{review.submitter ? `${review.submitter} · ` : ''}{timestamp.format(new Date(review.submittedAt))} 提审</small>}
        {review?.decidedAt && <small>{timestamp.format(new Date(review.decidedAt))} 审核</small>}
      </div>
      <div className="review-workflow-actions">
        {canSubmit && <Button type="button" size="sm" disabled={busy} onClick={() => open('submit')}>提交审核</Button>}
        {canDecide && <>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => open('changes_requested')}>退回修改</Button>
          <Button type="button" size="sm" disabled={busy} onClick={() => open('approved')}>通过</Button>
        </>}
        {hasSync && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => run(() => onAction('review.sync'))}>重试飞书同步</Button>}
        <Button type="button" size="icon-xs" variant="ghost" title="刷新审核状态" aria-label="刷新审核状态" disabled={busy} onClick={() => run(onRefresh)}><RefreshCw size={14}/></Button>
      </div>
    </div>
    {!review && <p className="review-workflow-detail">{latest ? '飞书接通后，提审时会通知审核人。' : '请切换到最新视频版本提审。'}</p>}
    {review?.reason && <p className="review-workflow-reason"><strong>退回原因</strong> {review.reason}</p>}
    {rework && <p className="review-workflow-detail">
      <strong>{rework.state === 'resubmitted' ? '已提交改稿' : '待提交改稿'}</strong>
      {reworkOwner && <span>负责人 {reworkOwner}</span>}
      {rework.dueDate && <span>截止 {rework.dueDate} {periodName(rework.duePeriod)}</span>}
    </p>}
    {(review?.selfChecks?.length > 0 || review?.reviewerChecks?.length > 0) && <p className="review-workflow-detail">
      {review.selfChecks?.length > 0 && <span>剪辑自检与交付已确认</span>}
      {review.reviewerChecks?.length > 0 && <span>{rough ? '粗剪审核已核对' : '负责人两遍审核已核对'}</span>}
    </p>}
    {review?.notifications && <ul className="review-workflow-delivery" aria-label="飞书同步状态" aria-live="polite">
      {notifications.map(([key, label]) => {
        const state = review.notifications[key]?.state
        if (!state) return null
        const status = state === 'sent' ? (key === 'task' ? '已创建' : '已发送') : deliveryLabels[state] || '等待同步'
        return <li key={key} data-state={state}>{label} · {status}</li>
      })}
    </ul>}
    {form && (form === 'submit' ? canSubmit : canDecide) && <form className="review-workflow-form" key={form} onSubmit={save}>
      {form === 'submit' ? <label>提审人<input name="submitter" maxLength={50} defaultValue={initialSubmitter} placeholder="填写姓名（选填）" autoFocus/></label> : <>
        <label>审核口令<input type="password" name="reviewCode" autoComplete="off" placeholder="请输入独立审核口令" required autoFocus/></label>
        {form === 'changes_requested' && <>
          <label className="review-workflow-reason-field">退回原因<textarea name="reason" rows={2} maxLength={500} required placeholder="写下需要修改的内容"/></label>
          <div className="review-workflow-deadline">
            <label>改稿截止日期<input type="date" name="dueDate" min={todayDate()} aria-describedby="review-deadline-hint"/></label>
            <label>时段<select name="duePeriod" defaultValue="pm"><option value="am">上午</option><option value="pm">下午</option></select></label>
          </div>
          <small id="review-deadline-hint">日期留空时，沿用节点或项目尚未到期的排期。</small>
        </>}
      </>}
      {checks && <fieldset className="review-sop-checks">
        <legend>{form === 'submit' ? '提审前自检与交付' : '负责人检查'}</legend>
        {checks.map(([key, label]) => <label key={key}><input type="checkbox" name="sopCheck" value={key} required/>{label}</label>)}
      </fieldset>}
      <div className="review-workflow-actions">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open(null)}>取消</Button>
        <Button size="sm" disabled={busy}>{busy ? '正在处理…' : form === 'submit' ? '确认提审' : form === 'approved' ? '确认通过' : '确认退回'}</Button>
      </div>
    </form>}
    {busy && !form && <p className="review-workflow-detail" role="status">正在更新审核状态…</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}
