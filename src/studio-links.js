// A snapshot may contain one row per platform for the same work.
export const workKey = item => JSON.stringify([item.accountId, item.id])

export function workOwner(projects, item) {
  const key = workKey(item)
  return item.projectId || projects.find(p => p.workflow?.workKeys?.includes(key))?.id
}

export function workUrl(value) {
  if (!/^https?:\/\//i.test(value || '') || !URL.canParse(value)) return ''
  const url = new URL(value)
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_|^(share_token|share_source|share_from|from|spm_id_from|xsec_token|xsec_source|fbclid|gclid)$/i.test(key)) url.searchParams.delete(key)
  }
  url.searchParams.sort()
  return url.host + url.pathname.replace(/\/+$/, '') + url.search + (/^#(?:!|\/)/.test(url.hash) ? url.hash : '')
}

function stepUrls(step) {
  const refUrls = Array.isArray(step?.topicRefs) ? step.topicRefs.map(ref => ref?.url).filter(Boolean) : []
  return [step?.link, ...(step?.links || []), ...refUrls, ...(step?.text?.match(/https?:\/\/[^\s，。；！？）】]+/ig) || [])]
}

export function topicReferenceIds(project) {
  const refs = project?.workflow?.steps?.topic?.topicRefs
  const ids = new Set(Array.isArray(refs) ? refs.map(ref => ref?.id).filter(Boolean) : [])
  if (project?.sourceTopicId) ids.add(project.sourceTopicId)
  return ids
}

export function topicReferences(project) {
  const steps = project?.workflow?.steps
  return new Set([...stepUrls(steps?.topic), ...stepUrls(steps?.collect)].map(workUrl).filter(Boolean))
}

export function topicReferenced(urls, item) {
  return urls.size > 0 && [item.url, item.resolvedUrl].some(url => urls.has(workUrl(url)))
}

export function projectWorks(data, snapshot) {
  if (snapshot?.kind !== 'backend') return []
  const links = new Map()
  for (const project of data.projects) {
    const urls = [...stepUrls(project.workflow?.steps?.publish),
      ...data.stages.filter(s => s.projectId === project.id && s.kind === '发布／发稿').map(s => s.link)]
    for (const url of urls) {
      const key = workUrl(url)
      if (key) links.set(key, links.has(key) && links.get(key) !== project.id ? null : project.id)
    }
  }
  const unique = new Map()
  for (const item of snapshot.contents || []) {
    if (!item.id || !item.accountId) continue
    const account = snapshot.accounts.find(a => a.id === item.accountId)
    if (!account) continue
    const owner = workOwner(data.projects, item) || links.get(workUrl(item.url || item.link || item.shareUrl))
    if (owner) unique.set(workKey(item), { item, account, owner })
  }
  return [...unique.values()]
}
