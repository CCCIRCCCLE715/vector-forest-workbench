import React from 'react'

export function MemberAvatar({ name = '', avatarClassName = 'avatar', showUnassigned = false, boldLongName = false }) {
  const clean = typeof name === 'string' ? name.trim() : ''
  if (!clean || clean === '待分配') {
    if (!showUnassigned) return null
    return <span className="owner"><span aria-hidden className={avatarClassName}>—</span>待分配</span>
  }
  return (
    <span className="owner" title={clean}>
      <span className={avatarClassName}>{clean.slice(-2)}</span>
      {clean.length > 2 && (boldLongName ? <strong>{clean}</strong> : clean)}
    </span>
  )
}

export function MemberAvatarGroup({ names = [], avatarClassName = 'avatar', max = 3, className = 'owners-list', titlePrefix = '' }) {
  const list = []
  for (const entry of (Array.isArray(names) ? names : [])) {
    const clean = typeof entry === 'string' ? entry.trim() : (entry?.name ? String(entry.name).trim() : '')
    if (clean && !list.includes(clean)) list.push(clean)
  }
  if (!list.length) return null
  const fullTitle = list.length > 1 && titlePrefix ? `${titlePrefix}${list.join('、')}` : list.join('、')
  return (
    <span className={className} title={fullTitle}>
      {list.slice(0, max).map(memberName => (
        <MemberAvatar key={memberName} name={memberName} avatarClassName={avatarClassName}/>
      ))}
      {list.length > max && <small className="owner-more">+{list.length - max}</small>}
    </span>
  )
}
