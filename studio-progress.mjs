import { readJson, storagePrefix, fail } from './storage.mjs'
import { listCoverHistory, normalizeDocKey } from './cover.mjs'
import { readTopics } from './topics.mjs'
import { readComments } from './review.mjs'
import { latestStageVideo } from './src/studio-model.js'
import { projectWorks, topicReferenced, topicReferenceIds, topicReferences, workKey, workOwner } from './src/studio-links.js'
import { coverDocumentUrl } from './src/cover-draft.js'

export const readSnapshot = async () => (await readJson(storagePrefix + 'analytics-snapshot.json', () => null)).data

export function studioTopics(project, items) {
  const urls = topicReferences(project)
  const refIds = topicReferenceIds(project)
  return items.filter(item => !item.deletedAt && (
    item.projectIds?.includes(project.id) ||
    refIds.has(item.id) ||
    topicReferenced(urls, item)
  ))
    .map(item => ({
      id: item.id,
      title: item.title,
      url: item.url,
      category: item.category,
      meetingDecision: item.meetingDecision || '',
      linkedByProjectId: Boolean(item.projectIds?.includes(project.id)),
      linkedByRefId: refIds.has(item.id),
      owner: item.owner?.name || item.recommendations?.[0]?.author,
      reason: item.recommendations?.at(-1)?.text,
      count: item.recommendations?.length || 0,
      comments: item.comments?.length || 0,
      likes: item.likes,
    }))
}

function documents(project) {
  return [project.workflow?.steps?.script?.link, project.link].map(coverDocumentUrl).filter(Boolean)
}

export function studioCovers(projects, project, history) {
  const docs = documents(project).filter(url => !projects.some(p => p.id !== project.id && documents(p).includes(url)))
  const keys = new Set([normalizeDocKey('', project.id), ...docs.map(url => normalizeDocKey(url))])
  const items = history.filter(item => item.projectId && item.projectId !== 'general'
    ? item.projectId === project.id : keys.has(item.docKey))
  const images = items.filter(item => item.imageUrl)
  const final = images.filter(item => item.isFinal).sort((a, b) => (b.finalizedAt || b.createdAt).localeCompare(a.finalizedAt || a.createdAt))[0]
  const latest = images[0]
  const saved = project.workflow?.artifacts
  const copies = [project.workflow?.copyDraft, items.find(item => item.post || item.titles?.length)]
    .filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const copy = copies[0]
  if (!latest && !copy && !saved) return null
  const image = item => item && ({
    id: item.id, imageUrl: item.imageUrl, title: item.coverTitle, author: item.createdBy?.name,
    createdAt: item.createdAt, finalizedAt: item.finalizedAt,
  })
  return {
    finalWithCopy: Boolean(final && ((final.post && final.titles?.length) || (saved?.post && saved.titles?.length && (!saved.coverImageUrl || saved.coverImageUrl === final.imageUrl)))),
    count: images.length, final: image(final), latest: image(latest),
    copy: copy && { author: copy.createdBy?.name || copy.author, titles: copy.titles, post: copy.post, copies: copy.copies, createdAt: copy.createdAt },
  }
}

export function studioMetrics(data, project, snapshot) {
  const rows = projectWorks(data, snapshot).filter(row => row.owner === project.id)
    .map(({ item, account }) => {
      const { id, accountId, title, published, views, likes, comments, saves, shares, gained, impressions } = item
      return {
        id, accountId, title, published, views, likes, comments, saves, shares, gained, impressions,
        owner: data.members?.find(member => member.id === (item.ownerId || account.ownerId))?.name || item.ownerName || account.ownerName,
        account: account.name, platform: account.platform,
      }
    })
  return { available: snapshot?.kind === 'backend', date: snapshot?.date, rows }
}

export async function studioProgress(data, project) {
  const stages = data.stages.filter(stage => stage.projectId === project.id)
  const reviews = {}
  const [topics, covers, snapshot] = await Promise.all([readTopics(), listCoverHistory(), readSnapshot()])
  for (const key of ['aroll', 'fine']) {
    const active = latestStageVideo(stages, key)
    if (!active || active.video.archivedAt) continue
    const { items } = await readComments(data, active.stage.id, active.video.id)
    reviews[key] = { id: active.video.id, total: items.length, open: items.filter(item => !item.resolved).length }
  }
  return {
    projectId: project.id,
    reviews,
    topics: studioTopics(project, topics.items),
    cover: studioCovers(data.projects, project, covers),
    metrics: studioMetrics(data, project, snapshot),
  }
}

export function linkWork(data, project, snapshot, input) {
  const item = snapshot?.kind === 'backend' && snapshot.contents.find(row => row.id === input.contentId && row.accountId === input.accountId)
  if (!item || !item.id || !item.accountId) fail('未找到这条真实作品数据，请刷新看板', 404)
  const owner = workOwner(data.projects, item)
  if (item.projectId || (owner && owner !== project.id)) fail('此作品已关联项目，请核对数据来源', 409)
  const workflow = project.workflow ??= { steps: {} }
  const keys = new Set(workflow.workKeys)
  if (input.detach) keys.delete(workKey(item))
  else keys.add(workKey(item))
  workflow.workKeys = [...keys]
}
