import React, { useEffect, useMemo, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Check, Lock, Plus, ShieldCheck, Trash2, UserCog, X } from 'lucide-react'
import { Card } from './components/ui/card.jsx'
import { Button } from './components/ui/button.jsx'
import {
  CONFIGURABLE_MODULE_IDS,
  DEFAULT_MEMBER_ROLE_ID,
  SUPER_ADMIN_ROLE_ID,
  WORKBENCH_MODULES,
  WORKBENCH_SECTIONS,
  isUserSuperAdmin,
} from './modules.js'

const COLLAB_PRESET = ['overview', 'studio', 'timeline', 'tasks', 'review', 'feedback']

export default function RoleAccessSection({ currentUser, refreshTick = 0, onNotice, onRefreshAuth }) {
  const canManageRoles = isUserSuperAdmin(currentUser)
  const [config, setConfig] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selectedRoleId, setSelectedRoleId] = useState(DEFAULT_MEMBER_ROLE_ID)

  // 当前选中身份的编辑态（同步派生签名，避免 useEffect 滞后一帧导致首帧闪现 0/13 未保存或吞掉首次点击）
  const [syncedRoleSig, setSyncedRoleSig] = useState('')
  const [draftName, setDraftName] = useState('')
  const [draftDesc, setDraftDesc] = useState('')
  const [draftModules, setDraftModules] = useState([])
  const [savingRole, setSavingRole] = useState(false)
  const [confirmDeleteRole, setConfirmDeleteRole] = useState(false)
  const [assignBusyId, setAssignBusyId] = useState('')
  const [savedMemberId, setSavedMemberId] = useState('')

  // 新建身份弹窗
  const [createOpen, setCreateOpen] = useState(false)
  const [newRoleName, setNewRoleName] = useState('')
  const [newRoleDesc, setNewRoleDesc] = useState('')
  const [newRoleModules, setNewRoleModules] = useState(() => [...CONFIGURABLE_MODULE_IDS])
  const [creatingRole, setCreatingRole] = useState(false)
  const [createError, setCreateError] = useState('')

  async function loadRoleConfig() {
    if (!canManageRoles) return
    setLoading(true)
    setError('')
    try {
      const res = await fetch('/api/workbench?roleConfig=1')
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '无法读取身份与权限配置')
      setConfig(json)
    } catch (err) {
      setError(err?.message || '无法读取身份与权限配置')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadRoleConfig()
  }, [canManageRoles, currentUser?.id, refreshTick])

  const roles = config?.roles || []
  const users = config?.users || []
  const modules = config?.modules || WORKBENCH_MODULES
  const sections = config?.sections || WORKBENCH_SECTIONS
  const moduleById = useMemo(() => new Map(modules.map(m => [m.id, m])), [modules])

  const selectedRole = useMemo(() => {
    return roles.find(r => r.id === selectedRoleId)
      || roles.find(r => r.id === DEFAULT_MEMBER_ROLE_ID)
      || roles[0]
      || null
  }, [roles, selectedRoleId])

  const selectedRoleSig = selectedRole
    ? `${selectedRole.id}|${selectedRole.name || ''}|${selectedRole.description || ''}|${(selectedRole.visibleModules || []).join(',')}`
    : ''

  if (selectedRole && selectedRoleSig !== syncedRoleSig) {
    setSyncedRoleSig(selectedRoleSig)
    if (selectedRole.id !== selectedRoleId) {
      setSelectedRoleId(selectedRole.id)
    }
    setDraftName(selectedRole.name || '')
    setDraftDesc(selectedRole.description || '')
    setDraftModules(Array.isArray(selectedRole.visibleModules) ? [...selectedRole.visibleModules] : [])
    setConfirmDeleteRole(false)
  }

  const activeSuperAdminCount = useMemo(
    () => users.filter(u => u && !u.disabled && u.isSuperAdmin).length,
    [users],
  )

  const hasUnsavedChanges = useMemo(() => {
    if (!selectedRole || selectedRole.isSuperAdmin) return false
    if (draftName.trim() !== (selectedRole.name || '')) return true
    if (draftDesc.trim() !== (selectedRole.description || '')) return true
    const prev = [...(selectedRole.visibleModules || [])].sort().join(',')
    const curr = [...draftModules].sort().join(',')
    return prev !== curr
  }, [selectedRole, draftName, draftDesc, draftModules])

  if (!canManageRoles) return null

  function toggleDraftModule(moduleId) {
    if (!selectedRole || selectedRole.isSuperAdmin) return
    const mod = moduleById.get(moduleId)
    if (mod?.superAdminOnly) return
    setDraftModules(prev => (
      prev.includes(moduleId) ? prev.filter(id => id !== moduleId) : [...prev, moduleId]
    ))
  }

  function toggleNewRoleModule(moduleId) {
    const mod = moduleById.get(moduleId)
    if (mod?.superAdminOnly) return
    setNewRoleModules(prev => (
      prev.includes(moduleId) ? prev.filter(id => id !== moduleId) : [...prev, moduleId]
    ))
  }

  async function saveSelectedRole() {
    if (!selectedRole || selectedRole.isSuperAdmin || savingRole) return
    if (!draftName.trim()) {
      setError('请填写身份名称')
      return
    }
    if (draftModules.length === 0) {
      setError('请至少保留 1 个可见模块')
      return
    }
    setSavingRole(true)
    setError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'account.saveRole',
          input: {
            id: selectedRole.id,
            name: draftName.trim(),
            description: draftDesc.trim(),
            visibleModules: draftModules,
          },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '保存身份配置失败')
      if (json.roleConfig) setConfig(json.roleConfig)
      onNotice?.(`已保存「${json.role?.name || draftName.trim()}」可见模块配置，对应成员页面将自动同步`)
    } catch (err) {
      setError(err?.message || '保存身份配置失败')
    } finally {
      setSavingRole(false)
    }
  }

  async function deleteSelectedRole() {
    if (!selectedRole || selectedRole.builtin || selectedRole.isSuperAdmin || savingRole) return
    setSavingRole(true)
    setError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'account.deleteRole',
          input: { id: selectedRole.id },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '删除身份失败')
      if (json.roleConfig) setConfig(json.roleConfig)
      setSelectedRoleId(DEFAULT_MEMBER_ROLE_ID)
      setConfirmDeleteRole(false)
      const movedHint = json.migratedUsers > 0 ? `，原属该身份的 ${json.migratedUsers} 位成员已自动切回「团队成员」` : ''
      onNotice?.(`已删除身份「${selectedRole.name}」${movedHint}`)
    } catch (err) {
      setError(err?.message || '删除身份失败')
    } finally {
      setSavingRole(false)
    }
  }

  async function submitCreateRole(e) {
    e?.preventDefault()
    if (creatingRole) return
    if (!newRoleName.trim()) {
      setCreateError('请填写身份名称')
      return
    }
    if (newRoleModules.length === 0) {
      setCreateError('请至少选择 1 个可见模块')
      return
    }
    setCreatingRole(true)
    setCreateError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'account.saveRole',
          input: {
            name: newRoleName.trim(),
            description: newRoleDesc.trim(),
            visibleModules: newRoleModules,
          },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '新建身份失败')
      if (json.roleConfig) setConfig(json.roleConfig)
      if (json.role?.id) setSelectedRoleId(json.role.id)
      setCreateOpen(false)
      setNewRoleName('')
      setNewRoleDesc('')
      setNewRoleModules([...CONFIGURABLE_MODULE_IDS])
      onNotice?.(`已新建身份「${json.role?.name || newRoleName.trim()}」`)
    } catch (err) {
      setCreateError(err?.message || '新建身份失败')
    } finally {
      setCreatingRole(false)
    }
  }

  async function handleAssignMemberRole(member, nextRoleId) {
    if (!member || !nextRoleId || member.roleId === nextRoleId || assignBusyId) return
    setAssignBusyId(member.id)
    setError('')
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'account.assignRole',
          input: { accountId: member.id, roleId: nextRoleId },
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || '切换成员身份失败')
      if (json.roleConfig) setConfig(json.roleConfig)
      setSavedMemberId(member.id)
      setTimeout(() => setSavedMemberId(cur => (cur === member.id ? '' : cur)), 2200)
      onNotice?.(`已将「${member.name}」设为「${json.member?.roleName || nextRoleId}」`)
      if (member.id === currentUser?.id) {
        void onRefreshAuth?.()
      }
    } catch (err) {
      setError(err?.message || '切换成员身份失败')
    } finally {
      setAssignBusyId('')
    }
  }

  return (
    <Card className="panel ops-role-card" aria-label="身份与可见模块配置">
      <div className="ops-clean-section-head ops-role-head">
        <div className="ops-role-head-text">
          <span className="ops-role-title-row">
            <ShieldCheck size={15}/>
            <h3>身份与模块权限</h3>
          </span>
          <small className="ops-clean-hint">
            超级管理员保持全部可见；运维监控仅超级管理员可见，可按身份自定义其他成员可见的工作台模块
          </small>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => {
            setNewRoleName('')
            setNewRoleDesc('')
            setNewRoleModules([...CONFIGURABLE_MODULE_IDS])
            setCreateError('')
            setCreateOpen(true)
          }}
        >
          <Plus size={13}/>新建身份
        </Button>
      </div>

      {error && <p className="ops-monitor-error" role="alert">{error}</p>}

      {loading && !config ? (
        <div className="ops-clean-empty">正在读取身份与模块权限配置…</div>
      ) : config ? (
        <div className="ops-role-layout">
          {/* 1. 身份切换标签栏 */}
          <div className="ops-role-tabs" role="tablist" aria-label="身份列表">
            {roles.map(role => {
              const active = selectedRole?.id === role.id
              return (
                <button
                  key={role.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={'ops-role-tab' + (active ? ' is-active' : '') + (role.isSuperAdmin ? ' is-super' : '')}
                  onClick={() => {
                    setSelectedRoleId(role.id)
                    setError('')
                  }}
                >
                  {role.isSuperAdmin && <Lock size={12}/>}
                  <span>{role.name}</span>
                  <em className="ops-role-tab-count numeric">{role.memberCount ?? 0}人</em>
                </button>
              )
            })}
          </div>

          {/* 2. 当前身份的可见模块配置面板 */}
          {selectedRole && (
            <div className="ops-role-editor">
              {selectedRole.isSuperAdmin ? (
                <div className="ops-role-super-banner">
                  <Lock size={14}/>
                  <span>
                    <strong>{selectedRole.name}</strong> 为最高权限身份，永久保持全部 {modules.length} 个模块可见（含运维监控与本身份配置），不可删减。
                  </span>
                </div>
              ) : (
                <div className="ops-role-meta-row">
                  <label className="ops-role-field">
                    <span>身份名称</span>
                    <input
                      value={draftName}
                      maxLength={24}
                      placeholder="例如：剪辑、编导、实习生"
                      onChange={e => setDraftName(e.target.value)}
                    />
                  </label>
                  <label className="ops-role-field is-desc">
                    <span>备注说明（选填）</span>
                    <input
                      value={draftDesc}
                      maxLength={120}
                      placeholder="简短说明该身份的协作职责"
                      onChange={e => setDraftDesc(e.target.value)}
                    />
                  </label>
                  <div className="ops-role-quick-btns">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => setDraftModules([...CONFIGURABLE_MODULE_IDS])}
                    >
                      全选业务模块
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => setDraftModules([...COLLAB_PRESET])}
                    >
                      仅保留协作与审片
                    </Button>
                  </div>
                </div>
              )}

              <div className="ops-role-sections">
                {sections.map(sec => (
                  <div key={sec.id} className="ops-role-sec-group">
                    <span className="ops-role-sec-label">{sec.label}</span>
                    <div className="ops-role-mod-grid">
                      {sec.modules.map(modId => {
                        const mod = moduleById.get(modId)
                        if (!mod) return null
                        const isLockedSuperOnly = Boolean(mod.superAdminOnly)
                        const isReadOnly = Boolean(selectedRole.isSuperAdmin || isLockedSuperOnly)
                        const checked = selectedRole.isSuperAdmin
                          ? true
                          : (!isLockedSuperOnly && draftModules.includes(modId))
                        return (
                          <button
                            key={modId}
                            type="button"
                            disabled={isReadOnly}
                            aria-pressed={checked}
                            title={mod.description}
                            className={
                              'ops-role-mod-chip'
                              + (checked ? ' is-checked' : '')
                              + (isLockedSuperOnly && !selectedRole.isSuperAdmin ? ' is-locked-hidden' : '')
                              + (selectedRole.isSuperAdmin ? ' is-locked-on' : '')
                            }
                            onClick={() => toggleDraftModule(modId)}
                          >
                            <span className="ops-role-mod-check" aria-hidden="true">
                              {isLockedSuperOnly && !selectedRole.isSuperAdmin
                                ? <Lock size={11}/>
                                : checked
                                  ? <Check size={11}/>
                                  : null}
                            </span>
                            <span className="ops-role-mod-text">
                              <strong>{mod.label}</strong>
                              {isLockedSuperOnly && !selectedRole.isSuperAdmin && (
                                <small>仅超级管理员可见</small>
                              )}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>

              {!selectedRole.isSuperAdmin && (
                <div className="ops-role-editor-foot">
                  <span className="ops-role-foot-stat numeric">
                    已选 <strong>{draftModules.length}</strong> / {CONFIGURABLE_MODULE_IDS.length} 个业务模块
                    {hasUnsavedChanges && <em className="ops-role-dirty-tag">未保存</em>}
                  </span>
                  <div className="ops-role-foot-actions">
                    {!selectedRole.builtin && (
                      confirmDeleteRole ? (
                        <>
                          <Button type="button" size="xs" variant="destructive" disabled={savingRole} onClick={deleteSelectedRole}>
                            确认删除身份
                          </Button>
                          <Button type="button" size="xs" variant="ghost" disabled={savingRole} onClick={() => setConfirmDeleteRole(false)}>
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button type="button" size="xs" variant="ghost" disabled={savingRole} onClick={() => setConfirmDeleteRole(true)}>
                          <Trash2 size={12}/>删除身份
                        </Button>
                      )
                    )}
                    {hasUnsavedChanges && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={savingRole}
                        onClick={() => {
                          setDraftName(selectedRole.name || '')
                          setDraftDesc(selectedRole.description || '')
                          setDraftModules([...(selectedRole.visibleModules || [])])
                        }}
                      >
                        还原
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="xs"
                      disabled={savingRole || !hasUnsavedChanges || draftModules.length === 0 || !draftName.trim()}
                      onClick={saveSelectedRole}
                    >
                      {savingRole ? '保存中…' : '保存可见模块'}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 3. 团队成员身份分配列表 */}
          <div className="ops-role-members">
            <div className="ops-role-members-head">
              <span className="ops-role-members-title">
                <UserCog size={14}/>
                <strong>成员身份分配</strong>
              </span>
              <small className="numeric">共 {users.length} 位成员 · 切换即刻生效</small>
            </div>
            <div className="ops-role-member-list">
              {users.map(member => {
                const isLastSuper = member.isSuperAdmin && !member.disabled && activeSuperAdminCount <= 1
                const isEnvLockedSuper = Boolean(member.envLockedSuperAdmin)
                const lockSuper = isLastSuper || isEnvLockedSuper
                const lockTitle = isEnvLockedSuper
                  ? '该账号由系统环境变量锁定为超级管理员，不可在此降级'
                  : '团队至少需要保留一位超级管理员'
                const isBusy = assignBusyId === member.id
                const justSaved = savedMemberId === member.id
                return (
                  <div key={member.id} className={'ops-role-member-row' + (member.disabled ? ' is-disabled' : '')}>
                    <div className="ops-role-member-info">
                      <span className={'ops-role-member-avatar' + (member.isSuperAdmin ? ' is-super' : '')}>
                        {(member.name || '?').slice(-2)}
                      </span>
                      <div className="ops-role-member-meta">
                        <div className="ops-role-member-name">
                          <strong>{member.name}</strong>
                          {member.id === currentUser?.id && <span className="ops-role-self-pill">当前账号</span>}
                          {member.disabled && <span className="ops-role-disabled-pill">已停用</span>}
                        </div>
                        <small className="numeric">
                          {member.username} · 可见 {member.visibleModules?.length || 0} 个模块
                        </small>
                      </div>
                    </div>
                    <div className="ops-role-member-control">
                      {justSaved && <span className="ops-role-saved-tick"><Check size={12}/>已更新</span>}
                      {lockSuper ? (
                        <span className="ops-role-super-lock" title={lockTitle}>
                          <Lock size={12}/>超级管理员
                        </span>
                      ) : (
                        <select
                          aria-label={`设置 ${member.name} 的身份`}
                          className="ops-role-select"
                          value={member.roleId}
                          disabled={Boolean(assignBusyId)}
                          onChange={e => handleAssignMemberRole(member, e.target.value)}
                        >
                          {roles.map(r => (
                            <option key={r.id} value={r.id}>
                              {r.name}{r.id === SUPER_ADMIN_ROLE_ID ? '（全部可见）' : `（${r.visibleModules?.length || 0}个模块）`}
                            </option>
                          ))}
                        </select>
                      )}
                      {isBusy && <small className="ops-role-saving-text">保存中…</small>}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      ) : null}

      {/* 新建自定义身份弹窗 */}
      <Dialog.Root open={createOpen} onOpenChange={setCreateOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay"/>
          <Dialog.Content className="dialog-content ops-role-create-dialog">
            <div className="dialog-head">
              <Dialog.Title>新建身份</Dialog.Title>
              <Dialog.Description>创建自定义成员身份并勾选该身份可见的工作台模块（运维监控仅超级管理员可见）。</Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭新建身份弹窗"><X size={16}/></Dialog.Close>

            <form className="ops-role-create-form" onSubmit={submitCreateRole}>
              <label className="ops-role-field">
                <span>身份名称</span>
                <input
                  autoFocus
                  required
                  maxLength={24}
                  value={newRoleName}
                  onChange={e => setNewRoleName(e.target.value)}
                  placeholder="例如：剪辑、编导、商务、实习生"
                />
              </label>
              <label className="ops-role-field">
                <span>备注说明（选填）</span>
                <input
                  maxLength={120}
                  value={newRoleDesc}
                  onChange={e => setNewRoleDesc(e.target.value)}
                  placeholder="简短说明该身份的可见范围与分工"
                />
              </label>

              <div className="ops-role-create-mods">
                <div className="ops-role-create-mods-head">
                  <span>选择可见模块（已选 {newRoleModules.length} 个）</span>
                  <div className="ops-role-quick-btns">
                    <button type="button" className="ops-link-btn" onClick={() => setNewRoleModules([...CONFIGURABLE_MODULE_IDS])}>全选</button>
                    <button type="button" className="ops-link-btn" onClick={() => setNewRoleModules([...COLLAB_PRESET])}>协作与审片</button>
                  </div>
                </div>
                <div className="ops-role-mod-grid">
                  {modules.filter(m => !m.superAdminOnly).map(mod => {
                    const checked = newRoleModules.includes(mod.id)
                    return (
                      <button
                        key={mod.id}
                        type="button"
                        aria-pressed={checked}
                        className={'ops-role-mod-chip' + (checked ? ' is-checked' : '')}
                        onClick={() => toggleNewRoleModule(mod.id)}
                      >
                        <span className="ops-role-mod-check" aria-hidden="true">
                          {checked ? <Check size={11}/> : null}
                        </span>
                        <span className="ops-role-mod-text">
                          <strong>{mod.label}</strong>
                          <small>{mod.section}</small>
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {createError && <p className="form-error" role="alert">{createError}</p>}

              <div className="ops-role-create-foot">
                <Button type="button" size="sm" variant="ghost" disabled={creatingRole} onClick={() => setCreateOpen(false)}>取消</Button>
                <Button type="submit" size="sm" disabled={creatingRole || !newRoleName.trim() || newRoleModules.length === 0}>
                  {creatingRole ? '创建中…' : '创建身份'}
                </Button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </Card>
  )
}
