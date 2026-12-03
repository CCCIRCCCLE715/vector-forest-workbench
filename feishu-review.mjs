import { createHash } from 'node:crypto'
import { lookupVideo } from './review.mjs'
import { reviewDueTimestamp } from './review-workflow.mjs'
import { videoReviewLink, periodName } from './src/model.js'

const feishu = 'https://open.feishu.cn/open-apis'
const openId = value => typeof value === 'string' && /^ou_[A-Za-z0-9]+$/.test(value)
const plain = content => ({ tag: 'plain_text', content })
const mention = id => `<at id="${id}"></at>`
const safeText = value => String(value || '').replace(/[<>&]/g, character => ({ '<': '＜', '>': '＞', '&': '＆' })[character])
  .replace(/[\\`*_~\[\]()]/g, '\\$&')

function memberMap() {
  try { return JSON.parse(process.env.FEISHU_MEMBER_MAP || '{}') || {} } catch { return {} }
}

async function feishuRequest(path, body, token) {
  const response = await fetch(feishu + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5500),
  })
  const result = await response.json()
  if (!response.ok || result.code !== 0) {
    throw Object.assign(new Error('飞书接口返回失败'), { remoteCode: Number(result.code) || response.status })
  }
  return result
}

function card(title, color, body, link, id) {
  const content = (id ? mention(id) + '\n' : '') + body
  return {
    header: { template: color, title: plain(title) },
    elements: [
      { tag: 'markdown', content },
      { tag: 'action', actions: [{ tag: 'button', text: plain('打开审片'), type: 'primary', url: link }] },
    ],
  }
}

function eventRequest(event, context) {
  const { review, project, stage, video, assignee, link, chat, reviewer } = context
  const key = createHash('sha256').update(stage.id + ':' + video.id + ':' + event).digest('hex').slice(0, 32)
  const projectLabel = safeText(project.name) + ' · ' + safeText(stage.name || stage.kind)
  if (event === 'task') {
    if (review.rework.state !== 'open') return { state: 'skipped' }
    if (!openId(assignee)) return { state: 'unconfigured' }
    const timestamp = reviewDueTimestamp(review.rework)
    return { path: '/task/v2/tasks?user_id_type=open_id', body: {
      summary: ('改稿 · ' + project.name + ' · ' + (stage.name || stage.kind)).slice(0, 100),
      description: `视频版本：${video.name}\n退回原因：${review.reason}\n审片链接：${link}`,
      members: [{ id: assignee, type: 'user', role: 'assignee' }],
      ...(timestamp ? { due: { timestamp, is_all_day: false } } : {}),
      client_token: key,
    } }
  }
  if (event === 'submitted' && review.status !== 'submitted') return { state: 'skipped' }
  if (!/^oc_[A-Za-z0-9]+$/.test(chat || '') || (event === 'submitted' && !openId(reviewer))) {
    return { state: 'unconfigured' }
  }
  const base = `${projectLabel}\n版本：${safeText(video.name)}`
  let content
  if (event === 'submitted') {
    content = card('视频待审核', 'blue', base + (review.submitter ? `\n提审人：${safeText(review.submitter)}` : ''), link, reviewer)
  } else if (review.status === 'approved') {
    content = card('视频审核通过', 'green', base + (review.reason ? `\n审核意见：${safeText(review.reason)}` : ''), link)
  } else {
    const { dueDate, duePeriod } = review.rework
    const due = dueDate ? `\n改稿截止：${dueDate} ${periodName(duePeriod)}` : ''
    content = card('视频退回修改', 'orange', base + `\n退回原因：${safeText(review.reason)}` + due, link, openId(assignee) ? assignee : '')
  }
  return { path: '/im/v1/messages?receive_id_type=chat_id', body: {
    receive_id: chat, msg_type: 'interactive', uuid: key, content: JSON.stringify(content),
  } }
}

export async function deliverReviewEvents({ loadData, persist, input }) {
  const { data } = await loadData()
  const { stage, video } = lookupVideo(data, input.stageId, input.videoId)
  const review = video.review
  const project = data.projects.find(item => item.id === stage.projectId)
  const { FEISHU_APP_ID: app_id, FEISHU_APP_SECRET: app_secret,
    FEISHU_REVIEW_CHAT_ID: chat, FEISHU_REVIEWER_OPEN_ID: reviewer } = process.env
  const origin = process.env.WORKBENCH_ORIGIN?.trim()
  const link = origin?.startsWith('https://') ? new URL('/' + videoReviewLink(stage.id, video.id), origin).href : ''
  const assignee = memberMap()[review.rework?.ownerId]
  const context = { stage, review, project, video, chat, reviewer, assignee, link }
  let tokenRequest
  const results = await Promise.all(Object.entries(review.notifications).map(async ([event, previous]) => {
    if (['sent', 'skipped'].includes(previous.state)) return [event, previous]
    const request = eventRequest(event, context)
    if (request.state) return [event, { state: request.state }]
    if (!app_id || !app_secret || !link) return [event, { state: 'unconfigured' }]
    try {
      tokenRequest ??= feishuRequest('/auth/v3/tenant_access_token/internal', { app_id, app_secret })
      const token = (await tokenRequest).tenant_access_token
      const result = await feishuRequest(request.path, request.body, token)
      return [event, { state: 'sent', sentAt: new Date().toISOString(), remoteId: result.data?.message_id || result.data?.task?.guid || '' }]
    } catch (error) {
      return [event, { state: 'failed', code: error.remoteCode || 'connection' }]
    }
  }))
  if (results.every(([event, result]) => JSON.stringify(result) === JSON.stringify(review.notifications[event]))) return data

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { data: latest, etag } = await loadData(true)
      const current = lookupVideo(latest, stage.id, video.id).video.review.notifications
      for (const [event, result] of results) {
        if (current[event]?.state !== 'sent') current[event] = result
      }
      latest.revision++
      await persist(latest, etag)
      return latest
    } catch (error) {
      if (error.status !== 409 || attempt === 2) throw error
    }
  }
}
