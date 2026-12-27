const listeners = new Set()
let state = {
  supported: false,
  deviceId: '',
  deviceName: '',
  linkedDutyWorkerId: '',
  toggles: null,
  pendingDispatches: [],
  launchingId: '',
  lastSyncedAt: null,
  error: '',
}

let inflightSync = null
const notifiedDispatchIds = new Set()
const autoClaimedDispatchIds = new Set()

function emit() {
  for (const fn of listeners) {
    try { fn(state) } catch {}
  }
}

export function hasLocalDeviceBridge() {
  return typeof window !== 'undefined' && typeof window.vfDeviceAgent?.invoke === 'function'
}

export function getLocalDeviceSnapshot() {
  return state
}

export function subscribeLocalDevice(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export async function syncLocalDeviceNow({ triggerAutoAccept = true } = {}) {
  if (!hasLocalDeviceBridge()) return null
  if (inflightSync) return inflightSync

  inflightSync = (async () => {
    try {
      const localHb = await window.vfDeviceAgent.invoke({ op: 'collectHeartbeat' })
      if (!localHb?.ok || !localHb.deviceId) return null

      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ops.clientDeviceHeartbeat',
          input: localHb,
        }),
      })
      if (!res.ok) return null
      const data = await res.json().catch(() => null)
      if (!data?.ok) return null

      const desiredToggles = data.desiredToggles || localHb.toggles || {}
      const effectiveRole = data.linkedDutyWorkerId || data.device?.role === 'duty' ? 'duty' : 'personal'
      await window.vfDeviceAgent.invoke({
        op: 'applyConfig',
        toggles: desiredToggles,
        role: effectiveRole,
      })

      const pendingList = Array.isArray(data.pendingDispatches) ? data.pendingDispatches : []
      state = {
        ...state,
        supported: true,
        deviceId: localHb.deviceId,
        deviceName: localHb.name || '',
        linkedDutyWorkerId: data.linkedDutyWorkerId || '',
        toggles: desiredToggles,
        pendingDispatches: pendingList,
        lastSyncedAt: new Date().toISOString(),
        error: '',
      }
      emit()

      // 新指派任务桌面提醒 & 空闲自动接单
      const justArrived = pendingList.filter(d => d && d.status === 'pending' && !notifiedDispatchIds.has(d.id))
      for (const item of justArrived) {
        notifiedDispatchIds.add(item.id)
        try {
          window.vfLocalSkills?.notify?.({
            title: '收到新的向量森林任务派单',
            body: `${item.createdByName || '团队'}指派：${item.title}`,
          })
        } catch {}
      }

      const anyRunningHere = pendingList.some(d => d && d.status === 'running')
      if (
        triggerAutoAccept &&
        desiredToggles.taskReceiver !== false &&
        desiredToggles.autoAcceptTasks &&
        !anyRunningHere &&
        !state.launchingId
      ) {
        const nextPending = pendingList.find(d => d && d.status === 'pending' && !autoClaimedDispatchIds.has(d.id))
        if (nextPending) {
          autoClaimedDispatchIds.add(nextPending.id)
          void acceptAndLaunchLocalDispatch(nextPending).catch(() => {})
        }
      }

      return data
    } catch (err) {
      state = { ...state, supported: hasLocalDeviceBridge(), error: err?.message || '' }
      emit()
      return null
    } finally {
      inflightSync = null
    }
  })()

  return inflightSync
}

export async function acceptAndLaunchLocalDispatch(dispatch) {
  if (!hasLocalDeviceBridge()) throw new Error('请在「向量森林」桌面客户端内接单执行')
  if (!dispatch?.id) throw new Error('缺少派单编号')

  state = { ...state, launchingId: dispatch.id, error: '' }
  emit()
  try {
    const localHb = await window.vfDeviceAgent.invoke({ op: 'collectHeartbeat' })
    const claimRes = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'ops.claimAgentDispatch',
        input: {
          dispatchId: dispatch.id,
          deviceId: localHb?.deviceId || state.deviceId,
          deviceName: localHb?.name || state.deviceName,
        },
      }),
    })
    const claimJson = await claimRes.json().catch(() => ({}))
    if (!claimRes.ok || !claimJson?.ok || !claimJson.claimToken) {
      throw new Error(claimJson?.error || '接单失败，可能已被取消或由其他节点认领')
    }

    let launchRes = null
    let launchErrMsg = ''
    try {
      launchRes = await window.vfDeviceAgent.invoke({
        op: 'launchDispatch',
        dispatch: claimJson.dispatch || dispatch,
        claimToken: claimJson.claimToken,
      })
      if (!launchRes?.ok) {
        launchErrMsg = launchRes?.error || '唤起本地智能体失败'
      }
    } catch (invokeErr) {
      launchErrMsg = invokeErr?.message || '唤起本地智能体通信异常'
    }
    if (launchErrMsg) {
      await fetch('/api/workbench', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-VF-Dispatch-Token': claimJson.claimToken,
        },
        body: JSON.stringify({
          action: 'ops.reportAgentDispatch',
          input: {
            dispatchId: dispatch.id,
            status: 'failed',
            summary: `本机启动智能体失败：${launchErrMsg}`,
          },
        }),
      }).catch(() => {})
      await syncLocalDeviceNow({ triggerAutoAccept: false })
      throw new Error(launchErrMsg)
    }

    await syncLocalDeviceNow({ triggerAutoAccept: false })
    return { ok: true, launchRes, monitor: claimJson.monitor || null }
  } finally {
    state = { ...state, launchingId: '' }
    emit()
  }
}
