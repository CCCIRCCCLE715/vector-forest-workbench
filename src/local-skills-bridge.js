const listeners = new Set()
let localState = {
  ready: false,
  loading: false,
  supported: false,
  bridgeKind: '',
  baseDir: '~/.codex/skills',
  skills: null, // Record<slug, { slug, contentHash, fileCount, syncedHash, syncedAt }>
  error: '',
}

function emit() {
  for (const fn of listeners) {
    try { fn(localState) } catch {}
  }
}

export function subscribeLocalSkills(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getLocalSkillsSnapshot() {
  return localState
}

export function detectLocalSkillsBridge() {
  if (typeof window === 'undefined') return ''
  if (typeof window.vfLocalSkills?.invoke === 'function') return 'orca'
  if (typeof window.webkit?.messageHandlers?.localSkills?.postMessage === 'function') return 'macos'
  if (window.WorkbenchMobileApp) return ''
  const host = window.location?.hostname || ''
  if (host === '127.0.0.1' || host === 'localhost') return 'loopback'
  return ''
}

export function hasLocalSkillsBridge() {
  return Boolean(detectLocalSkillsBridge())
}

export function isMobileClient() {
  if (typeof window === 'undefined') return false
  if (window.WorkbenchMobileApp) return true
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '')
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer)
  const chunkSize = 0x8000
  const chunks = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize)
    chunks.push(String.fromCharCode.apply(null, sub))
  }
  return btoa(chunks.join(''))
}

async function invokeNativeOrLoopback(payload) {
  const kind = detectLocalSkillsBridge()
  if (kind === 'orca') {
    const res = await window.vfLocalSkills.invoke(payload)
    if (!res?.ok && !res?.cancelled) throw new Error(res?.error || '本机 Skill 目录操作失败')
    return res
  }
  if (kind === 'macos') {
    const res = await window.webkit.messageHandlers.localSkills.postMessage(payload)
    if (!res?.ok && !res?.cancelled) throw new Error(res?.error || '本机 Skill 目录操作失败')
    return res
  }
  if (kind === 'loopback') {
    const res = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'skills.localBridge', input: payload }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || json?.ok !== true) {
      throw new Error(json?.error || '读取本机 Skill 目录失败')
    }
    return json
  }
  throw new Error('当前环境不支持直接读写本机 Skill 目录')
}

let activeRefresh = null

export async function refreshLocalSkills() {
  const kind = detectLocalSkillsBridge()
  if (!kind) {
    localState = { ...localState, ready: true, loading: false, supported: false, bridgeKind: '' }
    emit()
    return localState
  }
  if (activeRefresh) return activeRefresh

  localState = { ...localState, loading: true, supported: true, bridgeKind: kind, error: '' }
  emit()

  activeRefresh = (async () => {
    try {
      const res = await invokeNativeOrLoopback({ op: 'list' })
      localState = {
        ready: true,
        loading: false,
        supported: true,
        bridgeKind: kind,
        baseDir: res.baseDir || '~/.codex/skills',
        skills: res.skills || {},
        error: '',
      }
    } catch (err) {
      localState = {
        ...localState,
        ready: true,
        loading: false,
        supported: kind !== 'loopback',
        error: err.message || '暂时无法检查本机 Skill 目录',
      }
    } finally {
      activeRefresh = null
      emit()
    }
    return localState
  })()

  return activeRefresh
}

export function compareSkillWithLocal(skill, snapshot = localState) {
  if (!snapshot?.supported || !snapshot?.skills || !skill?.slug) {
    return { status: 'unsupported', needsSync: false, isUpdate: false, label: '' }
  }
  const local = snapshot.skills[skill.slug]
  if (!local) {
    return { status: 'missing', needsSync: true, isUpdate: false, label: '本机未安装' }
  }
  const cloudContentHash = skill.contentHash || ''
  const cloudVersion = cloudContentHash || skill.versionHash || ''

  if (cloudContentHash) {
    if (local.contentHash === cloudContentHash) {
      return { status: 'synced', needsSync: false, isUpdate: false, label: '已与本机一致' }
    }
    if (local.syncedHash) {
      if (local.syncedHash === cloudContentHash && local.contentHash !== local.syncedHash) {
        return { status: 'local_modified', needsSync: false, isUpdate: false, label: '本机有未上传改动' }
      }
      if (local.syncedHash !== cloudContentHash && local.contentHash !== local.syncedHash) {
        return { status: 'conflict', needsSync: true, isUpdate: true, label: '云端已更新（本机也有改动）' }
      }
    }
    return { status: 'outdated', needsSync: true, isUpdate: true, label: '云端已更新' }
  }

  // Fallback before cloud package contentHash is hydrated
  if (local.syncedHash && local.syncedHash === cloudVersion) {
    return { status: 'synced', needsSync: false, isUpdate: false, label: '已与本机一致' }
  }
  return { status: 'present', needsSync: false, isUpdate: false, label: '本机已存在' }
}

export async function syncSkillToLocal(skill) {
  const kind = detectLocalSkillsBridge()
  if (!kind) throw new Error('请在桌面客户端或 Orca 中同步到本地')

  let res
  if (kind === 'loopback') {
    res = await invokeNativeOrLoopback({
      op: 'syncById',
      id: skill.id,
      slug: skill.slug,
    })
  } else {
    const dl = await fetch(`/api/workbench?skillDownload=${encodeURIComponent(skill.id)}`)
    if (!dl.ok) {
      const errJson = await dl.json().catch(() => ({}))
      throw new Error(errJson.error || `下载「${skill.name}」安装包失败`)
    }
    const headerVer = dl.headers.get('x-skill-version') || ''
    const buf = await dl.arrayBuffer()
    const zipBase64 = arrayBufferToBase64(buf)
    res = await invokeNativeOrLoopback({
      op: 'sync',
      slug: skill.slug,
      versionHash: headerVer || skill.contentHash || skill.versionHash || '',
      zipBase64,
    })
  }

  if (res?.ok) {
    const nextSkills = {
      ...(localState.skills || {}),
      [skill.slug]: {
        slug: skill.slug,
        contentHash: res.contentHash,
        fileCount: res.fileCount || skill.fileCount || 1,
        syncedHash: res.syncedHash || res.contentHash,
        syncedAt: res.syncedAt || new Date().toISOString(),
      },
    }
    localState = { ...localState, ready: true, skills: nextSkills, error: '' }
    emit()
  }
  return res
}

export async function packLocalSkillAsBlob(slug) {
  const res = await invokeNativeOrLoopback({ op: 'packLocal', slug })
  const binary = atob(res.zipBase64 || '')
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return {
    blob: new Blob([bytes], { type: 'application/zip' }),
    fileCount: res.fileCount,
    contentHash: res.contentHash,
  }
}

export async function downloadSkillPackage(skill) {
  const filename = `${skill.slug || 'skill'}.zip`
  const dl = await fetch(`/api/workbench?skillDownload=${encodeURIComponent(skill.id)}`)
  if (!dl.ok) {
    const errJson = await dl.json().catch(() => ({}))
    throw new Error(errJson.error || '下载 Skill 安装包失败')
  }
  const buf = await dl.arrayBuffer()
  const kind = detectLocalSkillsBridge()
  if (kind === 'macos' || kind === 'orca') {
    const zipBase64 = arrayBufferToBase64(buf)
    const res = await invokeNativeOrLoopback({ op: 'saveZip', filename, zipBase64 })
    return { saved: Boolean(res?.ok), cancelled: Boolean(res?.cancelled) }
  }
  const blob = new Blob([buf], { type: 'application/zip' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
  return { saved: true, cancelled: false }
}

export function sendDesktopSkillNotification(title, body) {
  try {
    if (typeof window !== 'undefined' && window.vfLocalSkills?.notify) {
      window.vfLocalSkills.notify({ title, body })
      return
    }
    if (typeof window !== 'undefined' && window.webkit?.messageHandlers?.notify) {
      window.webkit.messageHandlers.notify.postMessage({ title, body })
      return
    }
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(title, { body })
    }
  } catch {}
}
