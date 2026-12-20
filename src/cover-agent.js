import { callNativeCli } from './local-cli-bridge.js'

const reasons = {
  client: '请打开 Mac 工作台 0.4.7 或以上版本，浏览器无法调用本机 Codex。',
  missing: '本机找不到 Codex CLI，请先安装并登录。',
  login: '本机 Codex 登录失效，请在终端运行 codex login。',
  startup: 'Codex 会话未能启动，请检查网络和 CLI 版本。未提交生图。',
  busy: '本机还有封面正在生成，请等待完成。',
  blocked: '本次请求被安全检查拦截，请检查素材与客户端版本。',
  quota: 'Codex 额度或请求频率受限，请在额度恢复后再操作。',
  policy: 'Codex 拒绝了这次生图，请检查素材和设计要求。',
  uncertain: '与 Codex 的连接中断，任务状态未知。请先核对本机生成记录，未自动重发。',
  no_image: 'Codex 没有返回可读取的图片，未自动重发。',
  too_large: '图片超过 12 MB，未自动重发。请检查 Mac 上的 Codex 生成目录。',
  reference: '参考图读取失败，请检查原图。未提交生图。',
  save: '图片已生成，团队保存暂未完成。',
  account: '登录或定稿已变更，未覆盖团队记录。',
  invalid: '团队服务未接受图片，请保留原图。',
}

export const hasCoverCodex = () => Boolean(window.webkit?.messageHandlers?.coverCodex)

async function report(actorId, payload) {
  const response = await fetch('/api/workbench', {
    method:'POST', headers:{'Content-Type':'application/json'}, signal:AbortSignal.timeout(8000),
    body:JSON.stringify({ action:'agent.recordRun', input:{...payload, actorId} }),
  })
  if (!response.ok) throw new Error('report')
  window.dispatchEvent(new Event('cover-agent-run'))
}

export async function flushCoverReports(actorId) {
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
    method:'POST', headers:{'Content-Type':'application/json'}, signal:AbortSignal.timeout(90000),
    body:JSON.stringify(payload),
  })
  if ([401,403,409].includes(res.status)) throw new Error('account')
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
      calls.push({ name:'补存并核对同一任务', ok:true })
      detail = '已确认图片保存成功，未重复生图。'
    } catch (err) {
      if (['account','invalid'].includes(err.message)) code = err.message
      calls.push({ name:'补存原图', ok:false })
    }
  } else if (!item && ['startup','uncertain','no_image','login'].includes(code)) {
    const ok = await callNativeCli({ op:'check',provider:'codex-cli' }, 8000).then(()=>true,()=>false)
    calls.push({ name:'检查本机 Codex 登录', ok })
    detail = ok ? '本机登录检查通过。' : '未能确认本机登录。'
  }
  const reason = reasons[code] || reasons.uncertain
  const reply = item ? detail || '已在提交前重新连接，图片已保存。' : reason + detail
  const payload = {
    agentId:'cover-repair',agentName:'封面修复 Agent',provider:'codex-cli',
    prompt:job.ratio + ' 封面 · ' + job.jobId.slice(0,8) + ' · ' + code,
    reply, toolCalls:calls,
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
  if (item) return { item, notice:reply + notice }
  throw Object.assign(new Error(reply + notice), { unsaved:job.image ? {...job,reconnect:code==='save'} : null })
}

export async function runCover({ actorId, ratio, prompt, reference, metadata, status, retry }) {
  const calls = []
  const job = retry || {
    ...metadata, actorId, ratio,
    jobId:Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,'0')).join(''),
  }
  const fail = code => repairCover({ job, code, status, calls:[...calls,{name:job.image ? '保存封面' : code==='reference' ? '读取参考图' : '连接 Codex 并取图',ok:false,error:code}] })
  if (!retry) {
    if (!hasCoverCodex()) return fail('client')
    status('正在准备参考图…')
    let face
    try { face = await reference() } catch { return fail('reference') }
    status('请在 Mac 确认，Codex 将生成一张 ' + ratio + ' 封面')
    let result
    try { result = await window.webkit.messageHandlers.coverCodex.postMessage({ prompt, face }) }
    catch { return fail('uncertain') }
    if (result.code === 'cancel') return { cancelled:true }
    if (result.restarted) calls.push({ name:'提交前重建 Codex 会话', ok:result.code !== 'startup' })
    if (!result.image) return fail(Object.hasOwn(reasons, result.code) ? result.code : 'no_image')
    job.image = result.image
    if (ratio === '3:4' && result.brief) {
      const raw = result.brief.match(/\{[\s\S]*\}/)?.[0]
      let brief
      try { brief = JSON.parse(raw) } catch { brief = null }
      if (typeof brief?.coverTitle === 'string') job.coverTitle = brief.coverTitle
      if (!job.titles.length && Array.isArray(brief?.titles)) job.titles = brief.titles
      if (!job.post && typeof brief?.post === 'string') job.post = brief.post
    }
  }
  status('已取回原图，正在保存…')
  let item
  try { item = await saveImage(job) }
  catch (err) { return fail(['account','invalid'].includes(err.message) ? err.message : 'save') }
  if (calls.length) return repairCover({job,code:'startup',calls,status,saved:item})
  return {item}
}
