// 工作台模块清单与身份可见性共享配置（前后端共同引用，保证单一数据源）

export const SUPER_ADMIN_ROLE_ID = 'admin'
export const DEFAULT_MEMBER_ROLE_ID = 'member'

export const WORKBENCH_SECTIONS = [
  { id: 'collab', label: '协作', modules: ['overview', 'studio', 'deals', 'timeline', 'tasks'] },
  { id: 'tools', label: '内容工具', modules: ['review', 'topics', 'cover', 'skills'] },
  { id: 'review_analytics', label: '复盘', modules: ['analytics'] },
  { id: 'admin_ops', label: '行政', modules: ['expenses', 'attendance'] },
  { id: 'feedback_group', label: '反馈', modules: ['feedback'] },
  { id: 'system_ops', label: '运维', modules: ['monitor'] },
]

export const WORKBENCH_MODULES = [
  { id: 'overview', label: '项目总览', section: '协作', description: '按月查看项目分布、排期状态与负责人。', superAdminOnly: false },
  { id: 'studio', label: '项目协作', section: '协作', description: '按项目交接选题、脚本、视频、封面和发布资料。', superAdminOnly: false },
  { id: 'deals', label: '商务排期', section: '协作', description: '记录客户需求、交付日期、提案与反馈，定题后关联项目。', superAdminOnly: false },
  { id: 'timeline', label: '排期甘特图', section: '协作', description: '一条时间条看总排期，菱形标出已安排的阶段。', superAdminOnly: false },
  { id: 'tasks', label: '任务进展', section: '协作', description: '查看各项目阶段、执行人和完成情况。', superAdminOnly: false },
  { id: 'review', label: '审片中台', section: '内容工具', description: '在线逐帧批注视频版本、核对修改清单与审核状态。', superAdminOnly: false },
  { id: 'topics', label: '选题中台', section: '内容工具', description: '查看团队收集的选题灵感与对标参考视频。', superAdminOnly: false },
  { id: 'cover', label: '封面与文案', section: '内容工具', description: '用脚本生成封面和文案，或上传底图快速排版。', superAdminOnly: false },
  { id: 'skills', label: 'Skill 库', section: '内容工具', description: '查找、上传和更新团队共享 Skill。', superAdminOnly: false },
  { id: 'analytics', label: '数据看板', section: '复盘', description: '查看各平台的整体表现、账号增长和作品数据。', superAdminOnly: false },
  { id: 'expenses', label: '报销', section: '行政', description: '提交有发票或无发票报销，随时查看报销进度。', superAdminOnly: false },
  { id: 'attendance', label: '请假加班', section: '行政', description: '填报加班工时与休假申请，汇总团队考勤记录。', superAdminOnly: false },
  { id: 'feedback', label: '问题反馈', section: '反馈', description: '提交工作台问题、体验优化与功能建议，随时跟进处理进度。', superAdminOnly: false },
  { id: 'monitor', label: '运维监控', section: '运维', description: '设备与云服务、平台账号、任务配置、队列运行记录与身份配置。', superAdminOnly: true },
]

export const MODULE_BY_ID = new Map(WORKBENCH_MODULES.map(item => [item.id, item]))
export const ALL_MODULE_IDS = WORKBENCH_MODULES.map(item => item.id)
export const SUPER_ADMIN_ONLY_MODULE_IDS = WORKBENCH_MODULES.filter(item => item.superAdminOnly).map(item => item.id)
export const CONFIGURABLE_MODULE_IDS = WORKBENCH_MODULES.filter(item => !item.superAdminOnly).map(item => item.id)

export const SUPER_ADMIN_ROLE = Object.freeze({
  id: SUPER_ADMIN_ROLE_ID,
  name: '超级管理员',
  description: '最高管理身份，拥有全部工作台模块（含运维监控与身份配置），不可删减。',
  builtin: true,
  isSuperAdmin: true,
  visibleModules: [...ALL_MODULE_IDS],
})

export function defaultMemberRole() {
  return {
    id: DEFAULT_MEMBER_ROLE_ID,
    name: '团队成员',
    description: '默认成员身份，除运维监控外默认全部可见，可按需开启或关闭模块。',
    builtin: true,
    isSuperAdmin: false,
    visibleModules: [...CONFIGURABLE_MODULE_IDS],
  }
}

export function defaultReviewerRole() {
  return {
    id: 'reviewer',
    name: '审核人',
    description: '负责审片与内容核对的协作身份，可按需配置可见模块。',
    builtin: false,
    isSuperAdmin: false,
    visibleModules: [...CONFIGURABLE_MODULE_IDS],
  }
}

export function normalizeVisibleModules(list, isSuperAdmin = false) {
  if (isSuperAdmin) return [...ALL_MODULE_IDS]
  const allowed = new Set(CONFIGURABLE_MODULE_IDS)
  const raw = Array.isArray(list) ? list : CONFIGURABLE_MODULE_IDS
  const picked = []
  const seen = new Set()
  for (const id of raw) {
    if (typeof id !== 'string') continue
    const clean = id.trim()
    if (!allowed.has(clean) || seen.has(clean)) continue
    seen.add(clean)
    picked.push(clean)
  }
  return picked
}

export function isUserSuperAdmin(user) {
  if (!user) return false
  if (typeof user.isSuperAdmin === 'boolean') return user.isSuperAdmin
  return user.role === SUPER_ADMIN_ROLE_ID || user.role === 'super_admin' || user.roleId === SUPER_ADMIN_ROLE_ID
}

export function getUserVisibleModules(user) {
  if (!user) return [...CONFIGURABLE_MODULE_IDS]
  if (isUserSuperAdmin(user)) return [...ALL_MODULE_IDS]
  if (Array.isArray(user.visibleModules)) {
    const normalized = normalizeVisibleModules(user.visibleModules, false)
    return normalized.length > 0 ? normalized : [CONFIGURABLE_MODULE_IDS[0]]
  }
  return [...CONFIGURABLE_MODULE_IDS]
}

export function canUserViewModule(user, moduleId) {
  if (!user || !moduleId) return false
  if (isUserSuperAdmin(user)) return MODULE_BY_ID.has(moduleId)
  if (SUPER_ADMIN_ONLY_MODULE_IDS.includes(moduleId)) return false
  return getUserVisibleModules(user).includes(moduleId)
}

export function sameVisibleModules(a, b) {
  const left = Array.isArray(a) ? a : []
  const right = Array.isArray(b) ? b : []
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false
  }
  return true
}
