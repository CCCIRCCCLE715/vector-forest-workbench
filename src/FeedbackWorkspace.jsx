import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertCircle, Check, ImagePlus, Lightbulb, MessageSquare,
  MessageSquarePlus, Search, Send, Sparkles, Trash2, Upload, X,
} from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import { useAccount, usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import { WORKBENCH_MODULES, getUserVisibleModules, isUserSuperAdmin } from './modules.js'
import './feedback.css'

const FEEDBACK_TYPES = [
  { id: '问题报错', icon: AlertCircle, tone: 'danger' },
  { id: '体验优化', icon: Sparkles, tone: 'warn' },
  { id: '功能建议', icon: Lightbulb, tone: 'info' },
  { id: '其他', icon: MessageSquare, tone: 'neutral' },
]

const FEEDBACK_STATUSES = ['待处理', '处理中', '已解决', '暂不处理']
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp'])
const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 10 * 1024 * 1024

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('无法读取所选截图'))
    reader.readAsDataURL(file)
  })
}

function formatFeedbackTime(iso) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  return new Date(ms).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function statusClass(status) {
  if (status === '已解决') return 'is-resolved'
  if (status === '处理中') return 'is-progress'
  if (status === '暂不处理') return 'is-closed'
  return 'is-open'
}

function typeClass(type) {
  if (type === '问题报错') return 'is-bug'
  if (type === '体验优化') return 'is-opt'
  if (type === '功能建议') return 'is-feat'
  return 'is-other'
}

export default function FeedbackWorkspace({ refreshAuth }) {
  const { user } = useAccount()
  const isSuper = isUserSuperAdmin(user)
  const [snapshot, setSnapshot, refreshOnShow] = usePageState('feedback', null)
  const items = snapshot?.items || []
  const [loading, setLoading] = useState(!snapshot)
  useEffect(() => {
    if (snapshot !== null) setLoading(false)
  }, [snapshot])

  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const readVersion = useRef(0)

  // 提交表单状态
  const [type, setType] = useState('问题报错')
  const [priority, setPriority] = useState('普通')
  const [moduleId, setModuleId] = useState('')
  const [title, setTitle] = useState('')
  const [detail, setDetail] = useState('')
  const [files, setFiles] = useState([]) // [{ id, file, previewUrl, name }]
  const filesRef = useRef(files)
  filesRef.current = files
  const [submitting, setSubmitting] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const fileInputRef = useRef(null)

  // 列表筛选与交互
  const [statusFilter, setStatusFilter] = useState('all')
  const [onlyMine, setOnlyMine] = useState(false)
  const [query, setQuery] = useState('')
  const [openReplyId, setOpenReplyId] = useState('')
  const [replyDrafts, setReplyDrafts] = useState({})
  const [busyItemId, setBusyItemId] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState('')
  const [previewImg, setPreviewImg] = useState(null)

  const moduleOptions = useMemo(() => {
    const visibleIds = new Set(getUserVisibleModules(user))
    return WORKBENCH_MODULES.filter(m => visibleIds.has(m.id) && m.id !== 'feedback')
  }, [user])

  useEffect(() => {
    return () => {
      for (const f of filesRef.current) {
        if (f.previewUrl) URL.revokeObjectURL(f.previewUrl)
      }
    }
  }, [])

  useEffect(() => {
    if (!previewImg) return
    const onKeyDown = e => {
      if (e.key === 'Escape') setPreviewImg(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [previewImg])

  function applyItems(nextPayload) {
    readVersion.current++
    setSnapshot({
      revision: Number(nextPayload?.revision) || 0,
      items: Array.isArray(nextPayload?.items) ? nextPayload.items : [],
    })
    setLoading(false)
  }

  async function load() {
    const version = ++readVersion.current
    try {
      const res = await fetch('/api/workbench?feedback=1')
      const json = await res.json().catch(() => ({}))
      if (version !== readVersion.current) return
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '无法读取问题反馈列表')
      setSnapshot({
        revision: Number(json?.revision) || 0,
        items: Array.isArray(json?.items) ? json.items : [],
      })
      setError('')
    } catch (err) {
      if (version === readVersion.current) setError(err?.message || '读取失败')
    } finally {
      if (version === readVersion.current) setLoading(false)
    }
  }

  useEffect(() => {
    refreshOnShow(load)
    const stop = watchRefresh(load, 15000)
    return () => {
      readVersion.current++
      stop()
    }
  }, [])

  function addImageFiles(rawFileList) {
    const list = Array.from(rawFileList || []).filter(Boolean)
    if (!list.length) return
    setError('')
    setFiles(prev => {
      const next = [...prev]
      for (const file of list) {
        if (next.length >= MAX_IMAGES) {
          setError(`每次最多上传 ${MAX_IMAGES} 张截图`)
          break
        }
        if (!ALLOWED_MIME.has(file.type)) {
          setError('截图仅支持 JPG、PNG 或 WebP 格式')
          continue
        }
        if (file.size <= 0 || file.size > MAX_IMAGE_BYTES) {
          setError('单张截图大小需在 10 MB 以内')
          continue
        }
        next.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          name: file.name || '粘贴截图.png',
          previewUrl: URL.createObjectURL(file),
        })
      }
      return next
    })
  }

  function removePendingFile(fileId) {
    setFiles(prev => {
      const found = prev.find(item => item.id === fileId)
      if (found?.previewUrl) URL.revokeObjectURL(found.previewUrl)
      return prev.filter(item => item.id !== fileId)
    })
  }

  function handlePaste(event) {
    const itemsList = event.clipboardData?.items
    if (!itemsList) return
    const pastedImages = []
    for (const item of itemsList) {
      if (item.kind === 'file' && ALLOWED_MIME.has(item.type)) {
        const f = item.getAsFile()
        if (f) pastedImages.push(f)
      }
    }
    if (pastedImages.length > 0) {
      event.preventDefault()
      addImageFiles(pastedImages)
    }
  }

  async function submitFeedback(e) {
    e.preventDefault()
    if (submitting) return
    if (!title.trim()) {
      setError('请填写一句简明的问题或建议标题')
      return
    }
    setSubmitting(true)
    setError('')
    setNotice('')
    try {
      const attachments = []
      for (const entry of files) {
        attachments.push({
          name: entry.name,
          dataUrl: await readAsDataUrl(entry.file),
        })
      }
      const matchedModule = moduleOptions.find(m => m.id === moduleId)
      const res = await fetch('/api/workbench?feedbackSubmit=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type,
          priority,
          moduleId: matchedModule?.id || '',
          moduleLabel: matchedModule?.label || '工作台整体',
          title: title.trim(),
          detail: detail.trim(),
          attachments,
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '提交失败，请重试')
      applyItems(json)
      for (const f of files) {
        if (f.previewUrl) URL.revokeObjectURL(f.previewUrl)
      }
      setFiles([])
      setTitle('')
      setDetail('')
      setPriority('普通')
      setNotice('问题反馈已提交，团队和管理员均可看到并跟进')
    } catch (err) {
      setError(err?.message || '提交失败，请重试')
    } finally {
      setSubmitting(false)
    }
  }

  async function changeStatus(item, nextStatus) {
    if (!isSuper || busyItemId || item.status === nextStatus) return
    setBusyItemId(item.id)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'feedback.status',
          input: { id: item.id, status: nextStatus },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '更新状态失败')
      applyItems(json)
      setNotice(`已将「${item.title}」标记为${nextStatus}`)
    } catch (err) {
      setError(err?.message || '更新状态失败')
    } finally {
      setBusyItemId('')
    }
  }

  async function submitReply(item) {
    const text = (replyDrafts[item.id] || '').trim()
    if (!text || busyItemId) return
    setBusyItemId(item.id)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'feedback.reply',
          input: { id: item.id, text },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '回复失败')
      applyItems(json)
      setReplyDrafts(prev => ({ ...prev, [item.id]: '' }))
      setOpenReplyId(item.id)
    } catch (err) {
      setError(err?.message || '回复失败')
    } finally {
      setBusyItemId('')
    }
  }

  async function removeItem(item) {
    if (busyItemId) return
    setBusyItemId(item.id)
    setError('')
    setNotice('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'feedback.delete',
          input: { id: item.id, title: item.title },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '删除失败')
      applyItems(json)
      setConfirmDeleteId('')
      setNotice('已删除该条问题反馈')
    } catch (err) {
      setError(err?.message || '删除失败')
    } finally {
      setBusyItemId('')
    }
  }

  const stats = useMemo(() => {
    const counts = { all: items.length, 待处理: 0, 处理中: 0, 已解决: 0, 暂不处理: 0 }
    for (const it of items) {
      if (it.status in counts) counts[it.status]++
    }
    return counts
  }, [items])

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase()
    return items.filter(it => {
      if (statusFilter !== 'all' && it.status !== statusFilter) return false
      if (onlyMine && it.submitter?.id !== user?.id) return false
      if (q) {
        const hay = `${it.title || ''} ${it.detail || ''} ${it.moduleLabel || ''} ${it.type || ''} ${it.submitter?.name || ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [items, statusFilter, onlyMine, query, user?.id])

  return (
    <section className="feedback-workspace">
      <div className="feedback-stats-bar">
        {[
          ['all', '全部反馈', stats.all],
          ['待处理', '待处理', stats['待处理']],
          ['处理中', '处理中', stats['处理中']],
          ['已解决', '已解决', stats['已解决']],
          ['暂不处理', '暂不处理', stats['暂不处理']],
        ].map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            className={'feedback-stat-card' + (statusFilter === key ? ' is-active' : '')}
            onClick={() => setStatusFilter(key)}
          >
            <span>{label}</span>
            <strong className="numeric">{count}</strong>
          </button>
        ))}
      </div>

      {error && <p className="feedback-alert is-error" role="alert">{error}</p>}
      {notice && (
        <div className="feedback-alert is-notice" role="status">
          <span><Check size={14}/>{notice}</span>
          <button type="button" aria-label="关闭提示" onClick={() => setNotice('')}><X size={13}/></button>
        </div>
      )}

      <div className="feedback-grid">
        {/* 左侧：提交问题或建议 */}
        <Card className="panel feedback-form-card">
          <div className="feedback-card-head">
            <span className="feedback-card-title">
              <MessageSquarePlus size={16}/>
              <h2>提交反馈</h2>
            </span>
            <small>遇到报错、卡顿或好点子都可以直接记在这里</small>
          </div>

          <form className="feedback-form" onSubmit={submitFeedback} onPaste={handlePaste}>
            <div className="feedback-field">
              <span>反馈类型</span>
              <div className="feedback-type-pills" role="radiogroup" aria-label="反馈类型">
                {FEEDBACK_TYPES.map(opt => {
                  const Icon = opt.icon
                  const active = type === opt.id
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={'feedback-type-pill' + (active ? ' is-active' : '')}
                      onClick={() => setType(opt.id)}
                    >
                      <Icon size={13}/>
                      <span>{opt.id}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="feedback-inline-fields">
              <label className="feedback-field">
                <span>涉及模块</span>
                <select value={moduleId} onChange={e => setModuleId(e.target.value)}>
                  <option value="">工作台整体</option>
                  {moduleOptions.map(mod => (
                    <option key={mod.id} value={mod.id}>{mod.label}</option>
                  ))}
                </select>
              </label>
              <label className="feedback-field">
                <span>紧急程度</span>
                <select value={priority} onChange={e => setPriority(e.target.value)}>
                  <option value="普通">普通</option>
                  <option value="紧急">紧急（影响正常使用）</option>
                </select>
              </label>
            </div>

            <label className="feedback-field">
              <span>一句话标题</span>
              <input
                required
                maxLength={120}
                value={title}
                onChange={e => setTitle(e.target.value)}
                placeholder="例如：审片中台在手机上拖动进度条偶发卡住"
              />
            </label>

            <label className="feedback-field">
              <span>详细描述（选填 · 支持直接 Ctrl/⌘+V 粘贴截图）</span>
              <textarea
                rows={4}
                maxLength={3000}
                value={detail}
                onChange={e => setDetail(e.target.value)}
                placeholder="可以写下操作步骤、期望效果或报错提示，直接按粘贴键也能附带截图…"
              />
            </label>

            <div className="feedback-field">
              <span>附带截图（选填，最多 {MAX_IMAGES} 张）</span>
              <div
                className={'feedback-dropzone' + (dragActive ? ' is-drag' : '')}
                onDragOver={e => { e.preventDefault(); setDragActive(true) }}
                onDragLeave={() => setDragActive(false)}
                onDrop={e => {
                  e.preventDefault()
                  setDragActive(false)
                  addImageFiles(e.dataTransfer?.files)
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  multiple
                  hidden
                  onChange={e => {
                    addImageFiles(e.target.files)
                    e.target.value = ''
                  }}
                />
                <button
                  type="button"
                  className="feedback-upload-trigger"
                  disabled={files.length >= MAX_IMAGES}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={14}/>
                  <span>{files.length >= MAX_IMAGES ? '已达截图上限' : '选择图片 / 拖入 / 粘贴截图'}</span>
                </button>
                {files.length > 0 && (
                  <div className="feedback-pending-thumbs">
                    {files.map(entry => (
                      <div key={entry.id} className="feedback-pending-thumb">
                        <img src={entry.previewUrl} alt={entry.name}/>
                        <button
                          type="button"
                          aria-label={`移除截图 ${entry.name}`}
                          onClick={() => removePendingFile(entry.id)}
                        >
                          <X size={11}/>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <Button type="submit" disabled={submitting || !title.trim()}>
              <Send size={14}/>
              <span>{submitting ? '正在提交…' : '提交问题反馈'}</span>
            </Button>
          </form>
        </Card>

        {/* 右侧：反馈列表与跟进 */}
        <Card className="panel feedback-list-card">
          <div className="feedback-list-toolbar">
            <div className="feedback-search-box">
              <Search size={14}/>
              <input
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="搜索问题标题、模块或提交人…"
              />
              {query && (
                <button type="button" aria-label="清空搜索" onClick={() => setQuery('')}><X size={13}/></button>
              )}
            </div>
            <div className="feedback-filter-actions">
              <div className="tabs">
                <button type="button" className={!onlyMine ? 'active' : ''} onClick={() => setOnlyMine(false)}>全部成员</button>
                <button type="button" className={onlyMine ? 'active' : ''} onClick={() => setOnlyMine(true)}>只看我提的</button>
              </div>
              <select
                aria-label="按处理状态筛选"
                className="feedback-status-filter"
                value={statusFilter}
                onChange={e => setStatusFilter(e.target.value)}
              >
                <option value="all">全部状态 ({stats.all})</option>
                {FEEDBACK_STATUSES.map(st => (
                  <option key={st} value={st}>{st} ({stats[st] || 0})</option>
                ))}
              </select>
            </div>
          </div>

          {loading ? (
            <div className="feedback-empty">正在读取反馈记录…</div>
          ) : filteredItems.length === 0 ? (
            <div className="feedback-empty">
              <ImagePlus size={22}/>
              <strong>{items.length === 0 ? '还没有问题反馈' : '没有符合筛选条件的反馈'}</strong>
              <p>{items.length === 0 ? '团队成员提交的问题和建议都会汇总在这里，方便统一跟进处理。' : '可以清空搜索词或切换状态筛选查看全部记录。'}</p>
            </div>
          ) : (
            <div className="feedback-list">
              {filteredItems.map(item => {
                const canDelete = isSuper || (user?.id && item.submitter?.id === user.id)
                const replyOpen = openReplyId === item.id
                const replies = Array.isArray(item.replies) ? item.replies : []
                const isBusy = busyItemId === item.id
                return (
                  <article key={item.id} className="feedback-item">
                    <div className="feedback-item-top">
                      <div className="feedback-item-badges">
                        <span className={'feedback-badge ' + typeClass(item.type)}>{item.type}</span>
                        {item.priority === '紧急' && <span className="feedback-badge is-urgent">紧急</span>}
                        <span className="feedback-module-tag">{item.moduleLabel || '工作台整体'}</span>
                        <span className={'feedback-status-pill ' + statusClass(item.status)}>{item.status}</span>
                      </div>
                      <div className="feedback-item-controls">
                        {isSuper && (
                          <select
                            aria-label={`更新「${item.title}」的处理状态`}
                            className="feedback-status-select"
                            value={item.status}
                            disabled={isBusy}
                            onChange={e => changeStatus(item, e.target.value)}
                          >
                            {FEEDBACK_STATUSES.map(st => (
                              <option key={st} value={st}>{st}</option>
                            ))}
                          </select>
                        )}
                        {canDelete && (
                          confirmDeleteId === item.id ? (
                            <span className="feedback-confirm-del">
                              <Button type="button" size="xs" variant="destructive" disabled={isBusy} onClick={() => removeItem(item)}>确认删除</Button>
                              <Button type="button" size="xs" variant="ghost" disabled={isBusy} onClick={() => setConfirmDeleteId('')}>取消</Button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="icon-button feedback-del-btn"
                              aria-label={`删除反馈 ${item.title}`}
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(item.id)}
                            >
                              <Trash2 size={14}/>
                            </button>
                          )
                        )}
                      </div>
                    </div>

                    <h3 className="feedback-item-title">{item.title}</h3>
                    {item.detail && <p className="feedback-item-detail">{item.detail}</p>}

                    {Array.isArray(item.attachments) && item.attachments.length > 0 && (
                      <div className="feedback-item-attachments">
                        {item.attachments.map(att => (
                          <button
                            key={att.id}
                            type="button"
                            className="feedback-att-thumb"
                            onClick={() => setPreviewImg(att)}
                            title="点击查看大图"
                          >
                            <img src={att.url} alt={att.name || '反馈截图'} loading="lazy"/>
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="feedback-item-foot">
                      <span className="feedback-item-meta numeric">
                        <strong>{item.submitter?.name || '成员'}</strong>
                        <span>提交于 {formatFeedbackTime(item.createdAt)}</span>
                        {item.updatedBy?.name && item.status !== '待处理' && (
                          <span>· {item.updatedBy.name} 标为{item.status}</span>
                        )}
                      </span>
                      <button
                        type="button"
                        className="feedback-reply-toggle"
                        onClick={() => setOpenReplyId(cur => (cur === item.id ? '' : item.id))}
                      >
                        <MessageSquare size={13}/>
                        <span>{replies.length > 0 ? `跟进回复 (${replies.length})` : '回复'}</span>
                      </button>
                    </div>

                    {(replyOpen || replies.length > 0) && (
                      <div className="feedback-replies-box">
                        {replies.map(rep => (
                          <div key={rep.id} className="feedback-reply-row">
                            <div className="feedback-reply-head">
                              <strong>{rep.author?.name || '成员'}</strong>
                              {rep.author?.isSuperAdmin && <span className="feedback-admin-tag">超级管理员</span>}
                              <time className="numeric">{formatFeedbackTime(rep.createdAt)}</time>
                            </div>
                            <p>{rep.text}</p>
                          </div>
                        ))}
                        {replyOpen && (
                          <div className="feedback-reply-composer">
                            <input
                              value={replyDrafts[item.id] || ''}
                              maxLength={1500}
                              placeholder="写下补充说明或处理进展…"
                              onChange={e => setReplyDrafts(prev => ({ ...prev, [item.id]: e.target.value }))}
                              onKeyDown={e => {
                                if (e.key === 'Enter' && !e.shiftKey) {
                                  e.preventDefault()
                                  void submitReply(item)
                                }
                              }}
                            />
                            <Button
                              type="button"
                              size="xs"
                              disabled={isBusy || !(replyDrafts[item.id] || '').trim()}
                              onClick={() => submitReply(item)}
                            >
                              发送
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          )}
        </Card>
      </div>

      {previewImg && typeof document !== 'undefined' && createPortal(
        <div className="feedback-lightbox" role="dialog" aria-modal="true" aria-label="截图预览" onClick={() => setPreviewImg(null)}>
          <button type="button" className="feedback-lightbox-close" aria-label="关闭预览" onClick={() => setPreviewImg(null)}>
            <X size={20}/>
          </button>
          <img src={previewImg.url} alt={previewImg.name || '截图'} onClick={e => e.stopPropagation()}/>
        </div>,
        document.body,
      )}
    </section>
  )
}
