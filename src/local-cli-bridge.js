const pending = new Map()
let seq = 0
const PREF_KEY = 'workbench-preferred-local-cli'
const LOCAL_PROVIDERS = ['antigravity-cli', 'codex-cli']

if (typeof window !== 'undefined' && !window.__workbenchLocalCliResolve) {
  window.__workbenchLocalCliResolve = (id, b64) => {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    clearTimeout(entry.timer)
    try {
      const binary = atob(b64)
      const bytes = Uint8Array.from(binary, c => c.charCodeAt(0))
      const payload = JSON.parse(new TextDecoder().decode(bytes))
      if (payload.ok) entry.resolve(payload)
      else entry.reject(new Error(payload.error || '本机 CLI 执行失败'))
    } catch (error) {
      entry.reject(error)
    }
  }
}

export function hasNativeCliBridge() {
  return typeof window !== 'undefined' && Boolean(window.webkit?.messageHandlers?.localCli)
}

export function setPreferredLocalCli(agent) {
  if (!agent || !LOCAL_PROVIDERS.includes(agent.provider)) return
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify({
      provider: agent.provider,
      model: agent.model || 'default',
    }))
  } catch {}
}

export function getPreferredLocalCli() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PREF_KEY) || 'null')
    if (parsed && LOCAL_PROVIDERS.includes(parsed.provider)) {
      return { provider: parsed.provider, model: parsed.model || 'default' }
    }
  } catch {}
  return { provider: 'antigravity-cli', model: 'default' }
}

export function callNativeCli(request, timeoutMs = 150000) {
  if (!hasNativeCliBridge()) return Promise.reject(new Error('当前不在桌面客户端内，无法调用本机 CLI'))
  const id = 'cli_' + (++seq) + '_' + Date.now()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('本机 CLI 执行超时，请检查代理或登录状态'))
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    window.webkit.messageHandlers.localCli.postMessage({ id, ...request })
  })
}

export async function runLocalCliChat({ system = '', prompt = '', timeoutMs = 150000 }) {
  const pref = getPreferredLocalCli()
  const fallbackProvider = pref.provider === 'antigravity-cli' ? 'codex-cli' : 'antigravity-cli'
  const attempts = [
    { provider: pref.provider, model: pref.model || 'default' },
    { provider: fallbackProvider, model: 'default' },
  ]
  let lastError = null
  for (const candidate of attempts) {
    try {
      const res = await callNativeCli({
        op: 'chat',
        provider: candidate.provider,
        model: candidate.model,
        system,
        prompt,
      }, timeoutMs)
      if (res?.reply?.trim()) return res
    } catch (error) {
      lastError = error
    }
  }
  throw lastError || new Error('本机 CLI 未返回正文')
}
