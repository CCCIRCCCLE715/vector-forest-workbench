import { callNativeCli } from './local-cli-bridge.js'

const reasons = {
  client: '当前不在 Mac 桌面客户端内，请切换到「本机 LibTV 2K」生图或打开 Mac 工作台 0.4.7+。',
  missing: '本机找不到 Codex CLI，请先安装并登录，或切换到「本机 LibTV 2K」。',
  login: '本机 Codex 登录失效，请在终端运行 codex login。',
  startup: 'Codex 会话未能启动，请检查网络和 CLI 版本。未提交生图。',
  busy: '本机还有封面正在生成，请等待完成。',
  blocked: '本次请求被安全检查拦截，请检查素材与客户端版本。',
  quota: 'Codex 额度或请求频率受限，请在额度恢复后再操作。',
  policy: 'Codex 拒绝了这次生图，请检查素材和设计要求。',
  uncertain: '与 Codex 的连接中断，任务状态未知。请先核对本机生成记录，未自动重发。',
  no_image: 'Codex 没有返回可读取的图片，未自动重发。',
  aspect_mismatch: '生成的图片长宽比例与目标画幅不符，未覆盖原记录，请重试。',
  too_large: '图片超过 12 MB，未自动重发。请检查 Mac 上的 Codex 生成目录。',
  reference: '参考图读取失败，请检查原图。未提交生图。',
  save: '图片已生成，团队保存暂未完成。',
  stale_variant: '已有更新的横版封面被保存，本次延迟补存未覆盖新版本。',
  account: '登录或定稿已变更，未覆盖团队记录。',
  invalid: '服务端校验未接受这张图片（比例或文件不完整），请保留原图。',
}

export const hasCoverCodex = () => typeof window !== 'undefined' && Boolean(window.webkit?.messageHandlers?.coverCodex)

export function verifyClientImageRatio(width, height, ratio) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return true
  const actual = width / height
  if (ratio === '3:4') return actual <= 0.96
  if (ratio === '16:9') return actual >= 1.38
  if (ratio === '4:3') return actual >= 1.05 && actual <= 1.65
  return true
}

// Combine original clean face photo (left) + finalized vertical cover (right) into a single reference sheet
// so single-image native bridges preserve both zero-degradation facial identity and cover style.
export async function composeDualReferenceDataUrl(faceDataUrl, draftDataUrl) {
  if (!faceDataUrl) return draftDataUrl || ''
  if (!draftDataUrl || typeof document === 'undefined') return faceDataUrl
  const loadImg = src => new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('reference'))
    img.src = src
  })
  try {
    const [faceImg, draftImg] = await Promise.all([loadImg(faceDataUrl), loadImg(draftDataUrl)])
    const canvas = document.createElement('canvas')
    const h = 1024
    const pad = 24
    const leftW = Math.round((faceImg.width / Math.max(1, faceImg.height)) * (h - pad * 2))
    const rightW = Math.round((draftImg.width / Math.max(1, draftImg.height)) * (h - pad * 2))
    const clampedLeftW = Math.max(360, Math.min(860, leftW))
    const clampedRightW = Math.max(420, Math.min(860, rightW))
    canvas.width = clampedLeftW + clampedRightW + pad * 3
    canvas.height = h
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#f4f4f2'
    ctx.fillRect(0, 0, canvas.width, canvas.height)

    const drawContain = (img, boxX, boxY, boxW, boxH) => {
      const scale = Math.min(boxW / img.width, boxH / img.height)
      const dw = img.width * scale
      const dh = img.height * scale
      ctx.drawImage(img, boxX + (boxW - dw) / 2, boxY + (boxH - dh) / 2, dw, dh)
    }
    drawContain(faceImg, pad, pad, clampedLeftW, h - pad * 2)
    drawContain(draftImg, pad * 2 + clampedLeftW, pad, clampedRightW, h - pad * 2)
    return canvas.toDataURL('image/jpeg', 0.92)
  } catch {
    return draftDataUrl
  }
}

async function report(actorId, payload) {
  const response = await fetch('/api/workbench', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ action: 'agent.recordRun', input: { ...payload, actorId } }),
  })
  if (!response.ok) throw new Error('report')
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event('cover-agent-run'))
  }
}

export async function flushCoverReports(actorId) {
  if (typeof localStorage === 'undefined' || !actorId) return
  const prefix = 'cover-incident.' + actorId + '.'
  for (const key of Object.keys(localStorage).filter(key => key.startsWith(prefix))) {
    try {
      await report(actorId, JSON.parse(localStorage.getItem(key)))
      localStorage.removeItem(key)
    } catch { return }
  }
}

async function saveImage(payload) {
  const res = await fetch('/api/workbench?cover=codex', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(90000),
    body: JSON.stringify(payload),
  })
  if (res.status === 409) {
    const errBody = await res.json().catch(() => ({}))
    if (/更新的横版/.test(errBody?.error || '')) throw new Error('stale_variant')
    throw new Error('account')
  }
  if ([401, 403].includes(res.status)) throw new Error('account')
  if (res.status >= 400 && res.status < 500 && res.status !== 408) throw new Error('invalid')
  if (!res.ok) throw new Error('save')
  const item = await res.json()
  const image = payload.ratio === '3:4' ? item : item.variants?.[payload.ratio]
  if (image?.jobId !== payload.jobId || !image.imageUrl) throw new Error('save')
  return item
}

// The incident handler has no permission to send a generation request.
export async function repairCover({ job, code, calls, status, saved }) {
  let item = saved
  let detail = ''
  status('封面 Agent 正在检查…')
  if (code === 'save') {
    status('正在补存原图，不会再次生图…')
    try {
      item = await saveImage(job)
      calls.push({ name: '补存并核对同一任务', ok: true })
      detail = '已确认图片保存成功，未重复生图。'
    } catch (err) {
      if (['account', 'invalid', 'stale_variant'].includes(err.message)) code = err.message
      calls.push({ name: '补存原图', ok: false })
    }
  } else if (!item && ['startup', 'uncertain', 'no_image', 'login'].includes(code)) {
    const ok = await callNativeCli({ op: 'check', provider: 'codex-cli' }, 8000).then(() => true, () => false)
    calls.push({ name: '检查本机 Codex 登录', ok })
    detail = ok ? '本机登录检查通过。' : '未能确认本机登录。'
  }
  const reason = reasons[code] || reasons.uncertain
  const reply = item ? detail || '已在提交前重新连接，图片已保存。' : reason + detail
  const payload = {
    agentId: 'cover-repair',
    agentName: '封面修复 Agent',
    provider: 'codex-cli',
    prompt: job.ratio + ' 封面 · ' + job.jobId.slice(0, 8) + ' · ' + code,
    reply,
    toolCalls: calls,
  }
  let notice
  try {
    await report(job.actorId, payload)
    notice = '已记录到 Agent。'
  } catch {
    try {
      localStorage.setItem('cover-incident.' + job.actorId + '.' + job.jobId, JSON.stringify(payload))
      notice = '报告已暂存本机，联网后补报。'
    } catch { notice = '诊断报告未能保存。' }
  }
  if (item) return { item, notice: reply + notice }
  const keepUnsaved = job.image && !['invalid', 'aspect_mismatch', 'stale_variant'].includes(code)
  throw Object.assign(new Error(reply + notice), {
    unsaved: keepUnsaved ? { ...job, reconnect: code === 'save' } : null,
  })
}

export async function runCover({ actorId, ratio, prompt, reference, rawFace, metadata, status, retry }) {
  const calls = []
  const job = retry || {
    ...metadata,
    actorId,
    ratio,
    ...(rawFace ? { rawFace } : {}),
    jobId: Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join(''),
  }
  const fail = code => repairCover({
    job,
    code,
    status,
    calls: [...calls, { name: job.image ? '保存封面' : code === 'reference' ? '读取参考图' : '连接 Codex 并取图', ok: false, error: code }],
  })
  if (!retry) {
    if (!hasCoverCodex()) return fail('client')
    status('正在准备参考图…')
    let face
    try { face = await reference() } catch { return fail('reference') }
    status('请在 Mac 确认，本机 Codex 将生成一张 ' + ratio + ' 封面')
    let result
    try { result = await window.webkit.messageHandlers.coverCodex.postMessage({ prompt, face }) }
    catch { return fail('uncertain') }
    if (result.code === 'cancel') return { cancelled: true }
    if (result.restarted) calls.push({ name: '提交前重建 Codex 会话', ok: result.code !== 'startup' })
    if (!result.image) return fail(Object.hasOwn(reasons, result.code) ? result.code : 'no_image')
    if (!verifyClientImageRatio(result.width, result.height, ratio)) {
      return fail('aspect_mismatch')
    }
    job.image = result.image
    if (ratio === '3:4' && result.brief) {
      const raw = result.brief.match(/\{[\s\S]*\}/)?.[0]
      let brief
      try { brief = JSON.parse(raw) } catch { brief = null }
      if (!job.coverTitle && typeof brief?.coverTitle === 'string') job.coverTitle = brief.coverTitle
      if (!job.titles?.length && Array.isArray(brief?.titles)) job.titles = brief.titles
      if (!job.post && typeof brief?.post === 'string') job.post = brief.post
    }
  }
  status('已取回原图，正在保存…')
  let item
  try { item = await saveImage(job) }
  catch (err) { return fail(['account', 'invalid', 'stale_variant'].includes(err.message) ? err.message : 'save') }
  if (calls.length) return repairCover({ job, code: 'startup', calls, status, saved: item })
  return { item }
}
