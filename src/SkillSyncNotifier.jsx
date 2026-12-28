import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownToLine, Bell, RefreshCw, X } from 'lucide-react'
import { usePageState } from './Account.jsx'
import { Button } from './components/ui/button.jsx'
import { watchRefresh } from './background-refresh.js'
import {
  compareSkillWithLocal, getLocalSkillsSnapshot, getSkillLibraryVisible, hasLocalSkillsBridge,
  refreshLocalSkills, sendDesktopSkillNotification, subscribeSkillLibraryVisible,
  subscribeLocalSkills, syncSkillToLocal,
} from './local-skills-bridge.js'
import { skillDisplayName, sortSkillsByCategory } from './skill-summary.js'
import './skills.css'

const DISMISSED_KEY = 'vf-dismissed-skill-sync-sig'

function readDismissedSig() {
  try { return sessionStorage.getItem(DISMISSED_KEY) || '' } catch { return '' }
}

function writeDismissedSig(sig) {
  try { sessionStorage.setItem(DISMISSED_KEY, sig) } catch {}
}

export default function SkillSyncNotifier({ user, onOpenSkills, onToast }) {
  const [sharedItems] = usePageState('skills', null)
  const [sharedMeta] = usePageState('skills.meta', null)
  const [fetchedState, setFetchedState] = useState({ revision: -1, items: [] })
  const [localSnap, setLocalSnap] = useState(getLocalSkillsSnapshot)
  const [libraryVisible, setLibraryVisible] = useState(getSkillLibraryVisible)
  const [dismissedSig, setDismissedSig] = useState(readDismissedSig)
  const [syncing, setSyncing] = useState(false)
  const revRef = useRef(null)
  const busyRef = useRef(false)
  const notifiedDesktopSigRef = useRef('')

  useEffect(() => subscribeLocalSkills(setLocalSnap), [])
  useEffect(() => subscribeSkillLibraryVisible(setLibraryVisible), [])

  useEffect(() => {
    if (typeof sharedMeta?.revision === 'number' && (revRef.current === null || sharedMeta.revision > revRef.current)) {
      revRef.current = sharedMeta.revision
    }
  }, [sharedMeta?.revision])

  useEffect(() => {
    if (!user?.id || !hasLocalSkillsBridge()) {
      setFetchedState({ revision: -1, items: [] })
      revRef.current = null
      return
    }

    async function checkCloudAndLocal(isInitial = false) {
      if (busyRef.current) return
      busyRef.current = true
      try {
        const knownRev = Math.max(revRef.current ?? -1, sharedMeta?.revision ?? -1)
        const since = !isInitial && knownRev >= 0 ? `&sinceRevision=${knownRev}` : ''
        const [res] = await Promise.all([
          fetch(`/api/workbench?skills=1&summary=1&checkGithub=1${since}`),
          refreshLocalSkills(),
        ])
        if (!res.ok) return
        const json = await res.json().catch(() => ({}))
        if (typeof json.revision === 'number') revRef.current = json.revision
        if (!json.unchanged && Array.isArray(json.items)) {
          setFetchedState({ revision: typeof json.revision === 'number' ? json.revision : 0, items: json.items })
        }
      } catch {
      } finally {
        busyRef.current = false
      }
    }

    void checkCloudAndLocal(true)
    const stop = watchRefresh(() => void checkCloudAndLocal(false), 35000)
    return () => stop()
  }, [user?.id])

  const cloudItems = useMemo(() => {
    if (Array.isArray(sharedItems) && (sharedMeta?.revision ?? 0) >= fetchedState.revision) {
      return sharedItems
    }
    return fetchedState.items
  }, [sharedItems, sharedMeta?.revision, fetchedState])

  const diffReport = useMemo(() => {
    if (!user?.id || !localSnap.supported || !localSnap.ready || !cloudItems.length) return null
    const updated = []
    const missing = []
    const ordered = sortSkillsByCategory(cloudItems).map(s => {
      const displayName = skillDisplayName(s)
      return displayName && displayName !== s.name ? { ...s, name: displayName } : s
    })
    for (const skill of ordered) {
      const cmp = compareSkillWithLocal(skill, localSnap)
      if (!cmp.needsSync) continue
      if (cmp.isUpdate) updated.push(skill)
      else if (cmp.status === 'missing') missing.push(skill)
    }
    const targets = [...updated, ...missing]
    if (!targets.length) return null
    const signature = targets
      .map(s => `${s.slug}:${s.contentHash || s.versionHash || s.updatedAt || ''}`)
      .sort()
      .join('|')
    return { updated, missing, targets, signature }
  }, [user?.id, localSnap, cloudItems])

  useEffect(() => {
    if (!diffReport || diffReport.signature === dismissedSig || libraryVisible) return
    if (notifiedDesktopSigRef.current === diffReport.signature) return
    notifiedDesktopSigRef.current = diffReport.signature

    if (diffReport.updated.length > 0) {
      const first = diffReport.updated[0].name
      const title = diffReport.updated.length === 1
        ? `「${first}」已更新`
        : `「${first}」等 ${diffReport.updated.length} 个 Skill 已更新`
      sendDesktopSkillNotification(title, '云端 Skill 版本已更新，可在工作台一键同步到本地。')
    }
  }, [diffReport, dismissedSig, libraryVisible])

  if (libraryVisible || !diffReport || diffReport.signature === dismissedSig) return null

  const { updated, missing, targets, signature } = diffReport
  const title = updated.length === 1 && missing.length === 0
    ? `「${updated[0].name}」已更新`
    : updated.length > 0
      ? `「${updated[0].name}」等 ${updated.length} 个 Skill 已更新`
      : missing.length === 1
        ? `「${missing[0].name}」尚未同步到本地`
        : `发现 ${missing.length} 个团队 Skill 待同步`

  const description = updated.length > 0
    ? `云端版本与本机不一致${missing.length > 0 ? `（另有 ${missing.length} 个未安装）` : ''}，是否立即同步到本地？`
    : `本机尚未安装${missing.slice(0, 2).map(s => `「${s.name}」`).join('、')}${missing.length > 2 ? '等技能' : ''}，是否立即同步？`

  function dismiss() {
    writeDismissedSig(signature)
    setDismissedSig(signature)
  }

  async function handleSyncNow() {
    if (syncing) return
    setSyncing(true)
    let okCount = 0
    let errMsg = ''
    for (const skill of targets) {
      try {
        await syncSkillToLocal(skill)
        okCount++
      } catch (err) {
        errMsg = err.message || `同步「${skill.name}」失败`
      }
    }
    setSyncing(false)
    if (okCount > 0 && !errMsg) {
      onToast?.(`已同步 ${okCount} 个团队 Skill 到本机`)
    } else if (errMsg) {
      onToast?.(okCount > 0 ? `已同步 ${okCount} 个，其余失败：${errMsg}` : errMsg, true)
      if (okCount === 0) dismiss()
    }
  }

  return (
    <div className="skill-sync-notice" role="region" aria-label="Skill 同步更新提醒">
      <div className="skill-sync-notice-head">
        <Bell size={15}/>
        <strong>{title}</strong>
        <button type="button" className="icon-button" aria-label="暂不提醒" disabled={syncing} onClick={dismiss}>
          <X size={15}/>
        </button>
      </div>
      <p>{description}</p>
      <div className="skill-sync-notice-actions">
        <Button type="button" size="sm" variant="ghost" disabled={syncing} onClick={dismiss}>
          稍后
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={syncing}
          onClick={() => {
            onOpenSkills?.()
            dismiss()
          }}
        >
          查看库
        </Button>
        <Button type="button" size="sm" disabled={syncing} onClick={handleSyncNow}>
          {syncing ? <RefreshCw size={14} className="is-spinning"/> : <ArrowDownToLine size={14}/>}
          {syncing ? '正在同步…' : '立即同步'}
        </Button>
      </div>
    </div>
  )
}
