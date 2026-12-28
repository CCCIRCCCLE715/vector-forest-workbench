import { useEffect, useSyncExternalStore } from 'react'
import { Bot, Play } from 'lucide-react'
import {
  acceptAndLaunchLocalDispatch,
  getLocalDeviceSnapshot,
  hasLocalDeviceBridge,
  subscribeLocalDevice,
  syncLocalDeviceNow,
} from './local-device-bridge.js'

export default function DeviceAgentBridge({ user, currentPage, canOpenMonitor = false, onOpenMonitor, onToast }) {
  const snap = useSyncExternalStore(subscribeLocalDevice, getLocalDeviceSnapshot)

  useEffect(() => {
    if (!user?.id || !hasLocalDeviceBridge()) return
    void syncLocalDeviceNow()
    const timer = setInterval(() => {
      void syncLocalDeviceNow()
    }, 25000)
    const onFocus = () => { void syncLocalDeviceNow() }
    window.addEventListener('focus', onFocus)
    window.addEventListener('vf-show', onFocus)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('vf-show', onFocus)
    }
  }, [user?.id])

  const pendingItems = (snap.pendingDispatches || []).filter(d => d && d.status === 'pending')
  if (!user?.id || !snap.supported || pendingItems.length === 0 || currentPage === 'monitor') {
    return null
  }

  const topTask = pendingItems[0]
  const busy = snap.launchingId === topTask.id

  async function handleQuickStart() {
    try {
      await acceptAndLaunchLocalDispatch(topTask)
      onToast?.(`已在本地唤起智能体执行「${topTask.title}」`)
    } catch (err) {
      onToast?.(err?.message || '启动本地智能体失败', true)
    }
  }

  return (
    <div className="vf-dispatch-banner" role="region" aria-label="待接单本地任务提示">
      <span className="vf-dispatch-banner-info">
        <Bot size={14}/>
        <strong>收到本机派单：</strong>
        <span>{topTask.title}</span>
        {pendingItems.length > 1 && <small>（共 {pendingItems.length} 项待执行）</small>}
      </span>
      <span className="vf-dispatch-banner-actions">
        {canOpenMonitor && (
          <button type="button" className="vf-dispatch-banner-link" onClick={onOpenMonitor}>
            查看详情
          </button>
        )}
        <button type="button" className="vf-dispatch-banner-btn" disabled={busy} onClick={handleQuickStart}>
          <Play size={12}/>
          <span>{busy ? '启动中…' : '开始本地执行'}</span>
        </button>
      </span>
    </div>
  )
}
