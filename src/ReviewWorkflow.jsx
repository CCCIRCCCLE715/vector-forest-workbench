import React, { useState } from 'react'
import { AlertTriangle, CheckSquare, Clock, RefreshCw, Send } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { periodName, todayDate } from './model.js'
import { formatCleanupCountdown, reviewStatusLabels } from './review-list.js'
import { reviewChecks, roughKind } from './studio-model.js'
import './review-workflow.css'

const timestamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
})

function isAfternoonNow() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', hour12: false,
  }).format(new Date())
  return Number(parts) >= 12
}

export function ReviewBadge({ review, openCommentCount }) {
  const status = review?.status
  const base = reviewStatusLabels[status] || '未提审'
  const openTag = Number(openCommentCount) > 0 ? ` · 待改 ${openCommentCount}` : ''
  return <strong className="video-review-badge" data-status={status || 'unsubmitted'}>{base}{openTag}</strong>
}

export default function ReviewWorkflow({
  video,
  kind,
  latest,
  reworkOwner,
  designatedReviewer,
  members = [],
  defaultReworkOwnerId = '',
  openCommentCount = 0,
  previousReturn = null,
  pendingRoughWarning = '',
  onJumpRough,
  initialSubmitter,
  onAction,
  onRefresh,
  readOnlyArchived = false,
}) {
  const [form, setForm] = useState(null)
  const [checkedKeys, setCheckedKeys] = useState([])
  const [selectedDueDate, setSelectedDueDate] = useState('')
  const [selectedDuePeriod, setSelectedDuePeriod] = useState('pm')
  const [busy, setBusy] = useState(false)
  const [syncingFeishu, setSyncingFeishu] = useState(false)
  const [error, setError] = useState('')

  const review = video.review || video.reviewHistory
  const rework = review?.rework
  const canSubmit = !readOnlyArchived && (!review || review.status === 'superseded') && latest
  const canDecide = !readOnlyArchived && review?.status === 'submitted'
  const selfItems = kind === roughKind ? reviewChecks.rough : reviewChecks.fine
  const decisionItems = kind === roughKind ? reviewChecks.roughDecision : reviewChecks.fineDecision
  const cleanupHint = !readOnlyArchived ? formatCleanupCountdown(video.cleanupAt) : ''

  const today = todayDate()
  const blockTodayAm = selectedDueDate === today && isAfternoonNow()

  const feishuEntries = Object.entries(review?.notifications || {})
  const hasFeishuFailed = feishuEntries.some(([, item]) => item?.state === 'failed')
  const hasFeishuSent = feishuEntries.some(([, item]) => item?.state === 'sent')

  function open(next) {
    setError('')
    setCheckedKeys([])
    setSelectedDueDate('')
    setSelectedDuePeriod('pm')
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

  async function retryFeishuSync() {
    if (syncingFeishu || busy) return
    setSyncingFeishu(true)
    setError('')
    try {
      await onAction('review.sync', {})
    } catch (failure) {
      setError(failure.message || '飞书补发失败，请检查服务端飞书配置')
    } finally {
      setSyncingFeishu(false)
    }
  }

  function submitWithChecks(event) {
    event.preventDefault()
    if (pendingRoughWarning) {
      setError(pendingRoughWarning)
      return
    }
    if (!selfItems.every(([key]) => checkedKeys.includes(key))) {
      setError('请逐项完成并勾选提审自检清单')
      return
    }
    run(() => onAction('review.submit', { submitter: initialSubmitter, selfChecks: checkedKeys, requireChecks: true }))
  }

  function withdrawDirect() {
    if (!confirm('确定撤回本次审核吗？撤回后可重新修改或再次提审。')) return
    run(() => onAction('review.withdraw', {}))
  }

  function approveWithChecks(event) {
    event.preventDefault()
    if (!decisionItems.every(([key]) => checkedKeys.includes(key))) {
      setError('请完成审核核对清单后再通过')
      return
    }
    if (openCommentCount > 0) {
      if (!confirm(`当前版本还有 ${openCommentCount} 条批注处于「待修改」状态，确定直接通过审核吗？`)) return
    }
    const values = new FormData(event.currentTarget)
    const note = (values.get('approveNote') || '').toString().trim()
    run(() => onAction('review.decide', {
      decision: 'approved',
      reviewerChecks: checkedKeys,
      requireChecks: true,
      ...(note ? { reason: note } : {}),
    }))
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
    const reworkOwnerId = (values.get('reworkOwnerId') || '').toString().trim()
    if (reworkOwnerId) input.reworkOwnerId = reworkOwnerId
    if (selectedDueDate) {
      const finalPeriod = blockTodayAm ? 'pm' : selectedDuePeriod
      input.dueDate = selectedDueDate
      input.duePeriod = finalPeriod
    }
    run(() => onAction('review.decide', input))
  }

  return <section className="review-workflow" aria-label="版本审核">
    <div className="review-workflow-head">
      <div className="review-workflow-title" aria-live="polite">
        <h2>{readOnlyArchived ? '历史版本审核记录' : '版本审核'}</h2>
        <ReviewBadge review={review} openCommentCount={openCommentCount}/>
        {designatedReviewer && !readOnlyArchived && <small>建议审核人：{designatedReviewer}</small>}
        {review?.submittedAt && <small>{review.submitter ? `${review.submitter} · ` : ''}{timestamp.format(new Date(review.submittedAt))} 提审{review.selfChecks?.length ? `（已完成 ${review.selfChecks.length} 项自检）` : ''}</small>}
        {review?.decidedAt && <small>{review.decidedBy?.name ? `${review.decidedBy.name} · ` : ''}{timestamp.format(new Date(review.decidedAt))} {review.status === 'approved' ? '通过' : '退回'}{review.reviewerChecks?.length ? `（已核对 ${review.reviewerChecks.length} 项）` : ''}</small>}
      </div>
      {!readOnlyArchived && <div className="review-workflow-actions">
        {canSubmit && <Button type="button" size="sm" disabled={busy || Boolean(pendingRoughWarning)} onClick={() => open(form === 'submit' ? null : 'submit')}>{busy && form === 'submit' ? '正在提交…' : '提交审核'}</Button>}
        {canDecide && <>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={withdrawDirect}>撤回审核</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => open(form === 'changes_requested' ? null : 'changes_requested')}>退回修改</Button>
          <Button type="button" size="sm" disabled={busy} onClick={() => open(form === 'approve' ? null : 'approve')}>{busy && form === 'approve' ? '正在处理…' : '通过'}</Button>
        </>}
        {hasFeishuFailed && <Button type="button" size="sm" variant="outline" disabled={syncingFeishu || busy} onClick={retryFeishuSync}><Send size={13}/>{syncingFeishu ? '补发中…' : '补发飞书通知'}</Button>}
        <Button type="button" size="icon-xs" variant="ghost" title="刷新审核状态" aria-label="刷新审核状态" disabled={busy} onClick={() => run(onRefresh)}><RefreshCw size={14}/></Button>
      </div>}
    </div>

    {pendingRoughWarning && canSubmit && <div className="review-workflow-warning" role="status">
      <span><AlertTriangle size={14} style={{ display: 'inline', verticalAlign: '-2px', marginRight: '5px' }}/>{pendingRoughWarning}</span>
      {onJumpRough && <Button type="button" size="xs" variant="outline" onClick={onJumpRough}>去查看口播粗剪</Button>}
    </div>}

    {!review && previousReturn && !readOnlyArchived && <div className="review-workflow-prev-return" role="status">
      <div><strong>上一版（V{previousReturn.version}）退回待改要求：</strong>{previousReturn.reason}</div>
      <small>
        {previousReturn.reworkOwnerName ? `改稿负责人：${previousReturn.reworkOwnerName}　` : ''}
        {previousReturn.dueDate ? `改稿截止：${previousReturn.dueDate} ${periodName(previousReturn.duePeriod)}　` : ''}
        核对修改无误后，点击右上角「提交审核」即可交接复审。
      </small>
    </div>}

    {!review && !previousReturn && !readOnlyArchived && <p className="review-workflow-detail">
      {latest ? '团队成员已可查看和添加批注。点击「提交审核」确认自检清单后，会加入待审片列表并发送审片通知。' : '当前查看的是历史旧版本，请切换到最新版本提审。'}
    </p>}

    {review?.status === 'superseded' && <p className="review-workflow-detail">
      此版本提审后已上传更新版本（{review.supersededByVersion ? `第 ${review.supersededByVersion} 版` : '新版'}），请切换到最新版本进行审核。
    </p>}

    {review?.reason && <p className="review-workflow-reason">
      <strong>{review.status === 'approved' ? '审核备注' : '退回原因'}</strong>{review.reason}
    </p>}

    {rework && <p className="review-workflow-detail">
      <strong>{rework.state === 'resubmitted' ? '已提交改稿' : '待提交改稿'}</strong>
      {(reworkOwner || rework.ownerName) && <span>负责人：{reworkOwner || rework.ownerName}</span>}
      {rework.dueDate && <span>截止：{rework.dueDate} {periodName(rework.duePeriod)}</span>}
    </p>}

    {(hasFeishuFailed || hasFeishuSent || cleanupHint) && <ul className="review-workflow-delivery">
      {hasFeishuFailed && <li data-state="failed">飞书通知发送未成功（站内提醒已生效，可点右上角补发飞书）</li>}
      {!hasFeishuFailed && hasFeishuSent && <li data-state="sent">飞书通知已送达</li>}
      {cleanupHint && <li className="review-workflow-cleanup"><Clock size={12} style={{ display: 'inline', verticalAlign: '-1px', marginRight: '4px' }}/>{cleanupHint}</li>}
    </ul>}

    {form === 'submit' && canSubmit && <form className="review-workflow-form" onSubmit={submitWithChecks}>
      <p className="review-workflow-detail"><CheckSquare size={14}/> <strong>{kind === roughKind ? '口播粗剪提审自检清单' : '精剪提审自检清单'}</strong>（全部勾选确认后即可提审）</p>
      <div className="review-sop-checks">
        {selfItems.map(([key, label]) => {
          const checked = checkedKeys.includes(key)
          return <label key={key} className={'review-sop-item' + (checked ? ' is-checked' : '')}>
            <input type="checkbox" checked={checked} onChange={() => toggleCheck(key)}/>
            <span>{label}</span>
          </label>
        })}
      </div>
      <div className="review-workflow-form-foot">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open(null)}>取消</Button>
        <Button size="sm" disabled={busy || checkedKeys.length < selfItems.length}>{busy ? '正在提交…' : `确认完成自检并提审（${checkedKeys.length}/${selfItems.length}）`}</Button>
      </div>
    </form>}

    {form === 'approve' && canDecide && <form className="review-workflow-form" onSubmit={approveWithChecks}>
      <p className="review-workflow-detail"><CheckSquare size={14}/> <strong>{kind === roughKind ? '粗剪审核确认' : '两遍复审核对清单'}</strong></p>
      {openCommentCount > 0 && <div className="review-workflow-warning" role="status">
        <span><AlertTriangle size={14} style={{ display: 'inline', verticalAlign: '-2px', marginRight: '5px' }}/>当前还有 <strong>{openCommentCount}</strong> 条批注尚未标为「已修改」，点击通过时将提示二次确认。</span>
      </div>}
      <div className="review-sop-checks">
        {decisionItems.map(([key, label]) => {
          const checked = checkedKeys.includes(key)
          return <label key={key} className={'review-sop-item' + (checked ? ' is-checked' : '')}>
            <input type="checkbox" checked={checked} onChange={() => toggleCheck(key)}/>
            <span>{label}</span>
          </label>
        })}
      </div>
      <label>审核备注（选填）<input name="approveNote" maxLength={500} placeholder="可选：补充发布注意事项或表扬亮点"/></label>
      <div className="review-workflow-form-foot">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open(null)}>取消</Button>
        <Button size="sm" disabled={busy || checkedKeys.length < decisionItems.length}>{busy ? '正在处理…' : '确认通过审核'}</Button>
      </div>
    </form>}

    {form === 'changes_requested' && canDecide && <form className="review-workflow-form" onSubmit={saveReturn}>
      <label className="review-workflow-reason-field">退回原因<textarea name="reason" rows={2} maxLength={500} required autoFocus placeholder="写明需要重点返修的问题点"/></label>
      <div className="review-workflow-form-row">
        {members.length > 0 && <label>改稿负责人
          <select name="reworkOwnerId" defaultValue={defaultReworkOwnerId}>
            {members.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
          </select>
        </label>}
        <div className="review-workflow-deadline">
          <label>改稿截止日期
            <input type="date" name="dueDate" min={today} value={selectedDueDate}
              onChange={e => {
                const nextDate = e.target.value
                setSelectedDueDate(nextDate)
                if (nextDate === today && isAfternoonNow()) setSelectedDuePeriod('pm')
              }} aria-describedby="review-deadline-hint"/>
          </label>
          <label>时段
            <select name="duePeriod" value={blockTodayAm ? 'pm' : selectedDuePeriod} onChange={e => setSelectedDuePeriod(e.target.value)}>
              <option value="am" disabled={blockTodayAm}>{blockTodayAm ? '上午（今日已过）' : '上午'}</option>
              <option value="pm">下午</option>
            </select>
          </label>
        </div>
      </div>
      <small id="review-deadline-hint">日期留空时，自动沿用节点或项目尚未到期的排期。通过审核 3 天后仅自动清理视频文件，文字批注与审核记录永久保留。</small>
      <div className="review-workflow-form-foot">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open(null)}>取消</Button>
        <Button size="sm" disabled={busy}>{busy ? '正在处理…' : '确认退回修改'}</Button>
      </div>
    </form>}

    {busy && !form && <p className="review-workflow-detail" role="status">正在更新审核状态…</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}
