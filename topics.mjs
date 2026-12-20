import { redNoteUrl, favoriteKey, instagramCode, isOwnAuthor, screenFavorite } from './src/favorite-rules.js'
import { randomUUID } from 'node:crypto'
import { cloud, fail, readJson, storagePrefix, writeJson } from './storage.mjs'
import { extractVideoShare, isTopicOwner, normalizeTopicTags, ownRecommendation, shanghaiDate, topicReasonIssue, topicWeekEnd, topicWeekStart } from './src/topic-week.js'
import { topicDecisions } from './src/model.js'
import { captureTopicThumbnail, favoriteCoverURL, fetchFavoriteCover, imageType, parseTopicMetadata, saveFavoriteCover } from './topic-parser.mjs'

const path = storagePrefix + 'topics.json'
const empty = () => ({ revision: 0, items: [] })
const videoPlatformHost = /(xiaohongshu\.com|xhslink\.com|douyin\.com|bilibili\.com|b23\.tv|youtube\.com|youtu\.be|instagram\.com|tiktok\.com|x\.com|twitter\.com)$/i
let writes = Promise.resolve()

const cleanText = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''

function runWrite(updater) {
  if (cloud) return updater()
  const operation = writes.then(updater)
  writes = operation.catch(() => {})
  return operation
}

// 被排除的卡片只在服务端保留，供原帖去重和回退使用。
const libraryView = ({ revision, items }) => ({ revision, items })
const ownMessage = '黄白本人发布的作品不收录到选题库'

function postKey(url) {
  const status = url.match(/^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:[\w]+|i\/web)\/status\/(\d+)/i)
  return status ? 'x:' + status[1] : favoriteKey({ url })
}

function excludedPost(data, url, author, authorId) {
  const key = postKey(url)
  const handle = url.match(/^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([\w]+)\/status\//i)?.[1]
  const profile = url.match(/^https?:\/\/(?:www\.)?(?:xiaohongshu|douyin)\.com\/user\/(?:profile\/)?([\w-]+)(?:[/?]|$)/i)?.[1]
  return isOwnAuthor(handle) || isOwnAuthor(author, authorId || profile, key.split(':')[0]) ||
    data.excluded?.some(item => item.url === url || (key && item.sourcePostId === key))
}

export async function readTopics() {
  return libraryView((await readJson(path, empty)).data)
}

export async function findTopicById(topicId) {
  const { data } = await readJson(path, empty)
  return (data.items || []).find(item => item.id === topicId && !item.deletedAt) || null
}

// 只重排同步收藏占用的位置，保留手动收录和已删除卡片的顺序。
export function sortImportedFavorites(items) {
  const imported = item => item.favoriteTheme && !item.deletedAt
  const sorted = items.filter(imported).sort((a, b) =>
    b.publishedAt.localeCompare(a.publishedAt) || b.createdAt.localeCompare(a.createdAt))
  let i = 0
  return items.map(item => imported(item) ? sorted[i++] : item)
}

export function importFavorites(input, actor) {
  if (input.accountId !== actor.id) fail('工作台账号已切换，请重新读取收藏夹', 403)
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 40) fail('每次提交 1 至 40 条收藏')
  return collectFavorites(input.items, actor)
}

async function collectFavorites(rows, actor) {
  const added = []
  const result = await runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const known = new Map(data.items.map(item => [favoriteKey(item),item]))
    const excluded = new Set(data.excluded?.map(item => item.sourcePostId))
    const now = new Date().toISOString()
    const collectedOn = shanghaiDate(now)
    const weekStart = topicWeekStart(collectedOn)
    let duplicates = 0, repaired = 0
    for (const row of rows) {
      if (row?.repair) {
        const item = known.get(row.sourcePostId)
        if (item && !item.deletedAt && /^xiaohongshu:[a-f0-9]{24}$/.test(row.sourcePostId)) {
          const id = row.sourcePostId.split(':')[1]
          const link = redNoteUrl(id, row.noteToken)
          if (!item.resolvedUrl && item.url === redNoteUrl(id) && link !== item.url) {
            item.resolvedUrl = link
            repaired++
          }
        }
        continue
      }
      const { theme } = screenFavorite(row, collectedOn)
      if (!theme || excluded.has(row.sourcePostId)) continue
      const { sourcePostId } = row
      if (known.has(sourcePostId)) { duplicates++; continue }
      const [platform, id] = sourcePostId.split(':')
      const dy = platform === 'douyin'
      const url = dy ? 'https://www.douyin.com/video/' + id : redNoteUrl(id, row.noteToken)
      const item = {
        id: randomUUID(), url, sourcePostId, category: '参考', title: cleanText(row.title, 300),
        sourceAuthor: cleanText(row.author, 100), publishedAt: row.publishedAt, favoriteTheme: theme,
        owner: { id: actor.id, name: actor.name }, collectedOn, weekStart, weekEnd: topicWeekEnd(weekStart),
        month: collectedOn.slice(0, 7), createdAt: now, parseStatus: 'partial',
        recommendations: [{ id: randomUUID(), accountId: actor.id, username: actor.username, author: actor.name,
          sourceType: 'browser-favorite', text: '收藏夹自动收录 · ' + theme, createdAt: now }],
        favorites: [], comments: [],
      }
      const cover = favoriteCoverURL(row.cover)
      if (cover) item.thumbnail = cover
      known.set(sourcePostId, item)
      added.push(item)
    }
    if (added.length || repaired) {
      if (added.length) data.items = sortImportedFavorites([...added, ...data.items])
      data.revision++
      await writeJson(path, data, etag)
    }
    return { added: added.length, duplicates, skipped: rows.length - added.length - duplicates - repaired, ...(repaired ? {repaired} : {}) }
  })
  // 网络读取不阻塞团队对选题的编辑。保存失败的封面在首次查看时再从原站取。
  if (!cloud) {
    const covers = added.filter(item => item.thumbnail)
    for (let i = 0; i < covers.length; i += 4) {
      await Promise.all(covers.slice(i, i + 4).map(async item => {
        try {
          await saveFavoriteCover(item.id, await fetchFavoriteCover(item.thumbnail))
        } catch (error) {
          console.warn('收藏封面暂未保存', item.id, error.message)
        }
      }))
    }
  }
  return result
}

export function addTopic(input, actor) {
  const reasonIssue = topicReasonIssue(input?.recommendation, input?.url, input?.title)
  if (reasonIssue) fail(reasonIssue)
  const recommendation = input.recommendation.trim()
  const rawCategory = input.category === '参考视频' ? '参考' : input.category
  if (!['参考', '选题'].includes(rawCategory)) fail('请选择选题分类')
  const rawUrl = typeof input.url === 'string' ? input.url.trim() : ''
  const tags = normalizeTopicTags(input.tags)
  const angle = cleanText(input.angle, 300)
  const meetingDecision = topicDecisions.includes(input.meetingDecision) ? input.meetingDecision : ''
  const meetingNote = cleanText(input.meetingNote, 2000)

  // 无外链原创选题卡（需明确为「选题」且填写标题）
  if (!rawUrl && rawCategory === '选题' && cleanText(input.title, 300)) {
    const title = cleanText(input.title, 300)
    return runWrite(async () => {
      const { data, etag } = await readJson(path, empty, true)
      const now = new Date().toISOString()
      const collectedOn = shanghaiDate(now)
      const weekStart = topicWeekStart(collectedOn)
      const weekEnd = topicWeekEnd(weekStart)
      const existing = data.items.find(item => !item.deletedAt && !item.url && item.title === title)
      const entry = {
        id: randomUUID(),
        text: recommendation,
        author: actor.name,
        accountId: actor.id,
        username: actor.username,
        createdAt: now,
      }
      let targetId = existing?.id
      if (existing) {
        existing.recommendations.push(entry)
        if (tags.length) existing.tags = [...new Set([...(existing.tags || []), ...tags])].slice(0, 12)
        if (angle && !existing.angle) existing.angle = angle
        if (meetingDecision) existing.meetingDecision = meetingDecision
        if (meetingNote) existing.meetingNote = meetingNote
      } else {
        targetId = randomUUID()
        data.items.unshift({
          id: targetId,
          url: '',
          isOriginal: true,
          category: '选题',
          title,
          ...(tags.length ? { tags } : {}),
          ...(angle ? { angle } : {}),
          ...(meetingDecision ? { meetingDecision } : {}),
          ...(meetingNote ? { meetingNote } : {}),
          owner: { id: actor.id, name: actor.name },
          collectedOn,
          weekStart,
          weekEnd,
          month: collectedOn.slice(0, 7),
          createdAt: now,
          recommendations: [entry],
          favorites: [],
          comments: [],
        })
      }
      if (input.projectId) {
        const item = existing || data.items[0]
        item.projectIds = [...new Set([...(item.projectIds || []), input.projectId])]
      }
      data.revision++
      await writeJson(path, data, etag)
      return { ...libraryView(data), collectedId: targetId, duplicate: Boolean(existing) }
    })
  }

  const extracted = extractVideoShare(input.url)
  let url
  try { url = new URL(extracted.url || input.url) } catch { fail('请填写完整的视频链接') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 4000) fail('请使用有效的 http 或 https 链接')
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_|^(fbclid|gclid|share_token)$/.test(key)) url.searchParams.delete(key)
  }
  url.hash = ''
  const title = cleanText(input.title, 300) || extracted.title
  const shareAuthor = extracted.sourceAuthor || String(input.url).match(/看看【([^【】]+)的作品】/)?.[1]
  const sourceAuthor = cleanText(input.sourceAuthor, 120) || shareAuthor
  const shouldAutoParse = videoPlatformHost.test(url.hostname)

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const now = new Date().toISOString()
    const collectedOn = shanghaiDate(now)
    const weekStart = topicWeekStart(collectedOn)
    const weekEnd = topicWeekEnd(weekStart)
    if (isOwnAuthor(shareAuthor) || excludedPost(data, url.href, sourceAuthor)) fail(ownMessage)
    const key = favoriteKey({ url: url.href })
    const existing = data.items.find(item => !item.deletedAt && (item.url === url.href || (key && favoriteKey(item) === key)))
    const entry = {
      id: randomUUID(),
      text: recommendation,
      author: actor.name,
      accountId: actor.id,
      username: actor.username,
      createdAt: now,
    }
    let targetId = existing?.id
    if (existing) {
      if (key.startsWith('xiaohongshu:') && !existing.resolvedUrl && existing.url === redNoteUrl(key.split(':')[1]) && url.searchParams.has('xsec_token')) {
        existing.resolvedUrl = redNoteUrl(key.split(':')[1], url.searchParams.get('xsec_token'), url.searchParams.get('xsec_source') || '')
      }
      existing.recommendations.push(entry)
      if (title && !existing.title) existing.title = title
      if (sourceAuthor && !existing.sourceAuthor) existing.sourceAuthor = sourceAuthor
      if (tags.length) existing.tags = [...new Set([...(existing.tags || []), ...tags])].slice(0, 12)
      if (angle && !existing.angle) existing.angle = angle
      if (meetingDecision) existing.meetingDecision = meetingDecision
      if (meetingNote) existing.meetingNote = meetingNote
    } else {
      targetId = randomUUID()
      data.items.unshift({
        id: targetId,
        url: url.href,
        category: rawCategory,
        ...(title ? { title } : {}),
        ...(sourceAuthor ? { sourceAuthor } : {}),
        ...(tags.length ? { tags } : {}),
        ...(angle ? { angle } : {}),
        ...(meetingDecision ? { meetingDecision } : {}),
        ...(meetingNote ? { meetingNote } : {}),
        ...(shouldAutoParse ? { parseStatus: 'parsing' } : {}),
        owner: { id: actor.id, name: actor.name },
        collectedOn,
        weekStart,
        weekEnd,
        month: collectedOn.slice(0, 7),
        createdAt: now,
        recommendations: [entry],
        favorites: [],
        comments: [],
      })
    }
    if (input.projectId) {
      const item = existing || data.items[0]
      item.projectIds = [...new Set([...(item.projectIds || []), input.projectId])]
    }
    data.revision++
    await writeJson(path, data, etag)
    if (shouldAutoParse && targetId && (!existing || !existing.videoUrl)) {
      void enrichTopic({ id: targetId }).catch(() => {})
    }
    return { ...libraryView(data), collectedId: targetId, duplicate: Boolean(existing) }
  })
}

export async function enrichTopic(input) {
  const id = cleanText(input?.id, 80)
  if (!id) fail('缺少选题标识')
  const current = (await readJson(path, empty)).data
  const target = current.items.find(row => row.id === id)
  if (!target) fail('找不到这条记录', 404)
  const meta = await parseTopicMetadata(target.resolvedUrl || target.url, url => excludedPost(current, url))
  const resolved = meta.resolvedUrl || target.url
  const excluded = excludedPost(current, resolved, meta.sourceAuthor, meta.authorId)
  const hasThumb = !excluded && await captureTopicThumbnail(id, {
    thumbnail: meta.thumbnail || target.thumbnail || '',
    videoUrl: meta.videoUrl || target.videoUrl || '',
  })
  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id)
    if (!item) return libraryView(data)
    if (excluded) {
      item.sourcePostId = postKey(resolved) || item.sourcePostId
      if (meta.sourceAuthor) item.sourceAuthor = meta.sourceAuthor
      data.items = data.items.filter(row => row.id !== id)
      data.excluded ??= []
      data.excluded.push(item)
      data.revision++
      await writeJson(path, data, etag)
      return libraryView(data)
    }
    if (meta.title && !item.title) item.title = meta.title.slice(0, 300)
    if (meta.sourceAuthor && !item.sourceAuthor) item.sourceAuthor = meta.sourceAuthor.slice(0, 120)
    if (meta.likes !== null && meta.likes !== undefined) item.likes = meta.likes
    if (meta.likesLabel) item.likesLabel = meta.likesLabel
    const original = favoriteKey({url:resolved})
    if (original) {
      item.sourcePostId = original
      if (/^https?:\/\/(?:xhslink\.com|v\.douyin\.com)\//i.test(item.url)) item.resolvedUrl = resolved
    }
    if (meta.publishedAt && !item.favoriteTheme) item.publishedAt = meta.publishedAt
    if (meta.duration) item.duration = meta.duration
    if (meta.thumbnail) item.thumbnail = meta.thumbnail
    if (hasThumb) item.hasThumb = true
    if (meta.videoUrl) {
      item.videoUrl = meta.videoUrl
      item.videoUrlFetchedAt = new Date().toISOString()
    }
    if (meta.embedUrl) item.embedUrl = meta.embedUrl
    item.parseStatus = (item.likes != null || item.publishedAt || item.videoUrl || item.embedUrl || hasThumb) ? 'done' : 'partial'
    data.revision++
    await writeJson(path, data, etag)
    return libraryView(data)
  })
}

// 本机只回传当前原帖的可见字段与封面，不接收登录信息、视频直链或任意抓取地址。
async function applyInstagramPost(item, post, actor) {
  if (!isTopicOwner(item, actor)) fail('只能补充自己收录的 Instagram 原帖', 403)
  if (!post.code || post.code !== instagramCode(item.url)) fail('读取结果与原帖不一致')
  if (typeof post.author !== 'string' || !/^[\w.]{1,30}$/.test(post.author) ||
      !Number.isSafeInteger(post.timestamp) || post.timestamp < 1262304000 || post.timestamp > Date.now()/1000) {
    fail('未能核实 Instagram 作者或发布日期')
  }
  if (isOwnAuthor(post.author)) fail(ownMessage)
  const caption = cleanText(post.title, 300)
  if (!item.title && caption) item.title = caption
  item.sourceAuthor = post.author
  item.publishedAt = shanghaiDate(post.timestamp * 1000)
  if (Number.isSafeInteger(post.likes) && post.likes >= 0) {
    item.likes = post.likes
    delete item.likesLabel
  }
  if (Number.isFinite(post.duration) && post.duration > 0) item.duration = Math.round(post.duration)
  if (post.cover && !cloud) {
    if (typeof post.cover !== 'string' || post.cover.length > 245760) fail('原帖封面过大')
    const bytes = Buffer.from(post.cover, 'base64')
    if (bytes.length < 512 || !imageType(bytes)) fail('无效的原帖封面')
    await saveFavoriteCover(item.id, bytes)
    item.hasThumb = true
  }
  item.parseStatus = 'done'
}

export function updateTopic(input, actor) {
  const id = cleanText(input.id, 80)
  if (!id) fail('缺少选题标识')
  const rawCategory = input.category === '参考视频' ? '参考' : input.category
  if (rawCategory && !['参考', '选题'].includes(rawCategory)) fail('请选择有效分类')

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id && !row.deletedAt)
    if (!item) fail('找不到这条记录', 404)
    if (input.instagram) {
      await applyInstagramPost(item, input.instagram, actor)
      data.revision++
      await writeJson(path, data, etag)
      return libraryView(data)
    }
    if (input.projectId) {
      const ids = new Set(item.projectIds)
      if (input.detach) ids.delete(input.projectId)
      else ids.add(input.projectId)
      item.projectIds = [...ids]
    }
    if (rawCategory) item.category = rawCategory
    if (typeof input.title === 'string') item.title = cleanText(input.title, 300)
    if (input.tags !== undefined) item.tags = normalizeTopicTags(input.tags)
    if (typeof input.angle === 'string') item.angle = cleanText(input.angle, 300)
    if (typeof input.meetingDecision === 'string') {
      if (input.meetingDecision && !topicDecisions.includes(input.meetingDecision)) fail('请选择有效的选题会结论')
      item.meetingDecision = input.meetingDecision
      item.decidedAt = new Date().toISOString()
      item.decidedBy = { id: actor.id, name: actor.name }
    }
    if (typeof input.meetingNote === 'string') item.meetingNote = cleanText(input.meetingNote, 2000)
    if (Array.isArray(input.referenceTopicIds)) {
      item.referenceTopicIds = [...new Set(input.referenceTopicIds.map(v => cleanText(v, 80)).filter(v => v && v !== id))].slice(0, 20)
    }
    if (typeof input.sourceAuthor === 'string') {
      if (isOwnAuthor(input.sourceAuthor) && item.sourceAuthor !== input.sourceAuthor) fail(ownMessage)
      item.sourceAuthor = cleanText(input.sourceAuthor, 120)
    }
    if (typeof input.recommendation === 'string') {
      const nextText = cleanText(input.recommendation, 2000)
      const issue = topicReasonIssue(input.recommendation, item.url, item.title)
      if (issue) fail(issue)
      const ownRec = ownRecommendation(item, actor)
      if (!ownRec) fail('只能修改自己的推荐理由', 403)
      ownRec.text = nextText
    }
    data.revision++
    await writeJson(path, data, etag)
    return libraryView(data)
  })
}

export function markTopicPromoted(topicId, projectId, meetingNote = '', actor = null) {
  const id = cleanText(topicId, 80)
  if (!id) fail('缺少选题标识')
  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id && !row.deletedAt)
    if (!item) fail('找不到这条选题', 404)
    item.category = '选题'
    item.meetingDecision = '已定题'
    item.promotedProjectId = projectId
    item.projectIds = [...new Set([...(item.projectIds || []), projectId])]
    if (meetingNote) item.meetingNote = cleanText(meetingNote, 2000)
    item.decidedAt = new Date().toISOString()
    if (actor) item.decidedBy = { id: actor.id, name: actor.name }
    data.revision++
    await writeJson(path, data, etag)
    return { ...libraryView(data), topic: item }
  })
}

export function toggleTopicFavorite(input, actor) {
  const id = cleanText(input.id, 80)
  if (!id) fail('缺少选题标识')
  const memberName = actor.name

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id && !row.deletedAt)
    if (!item) fail('找不到这条记录', 404)
    const list = Array.isArray(item.favorites) ? item.favorites : []
    const exists = list.includes(memberName)
    item.favorites = exists ? list.filter(name => name !== memberName) : [...list, memberName]
    data.revision++
    await writeJson(path, data, etag)
    return libraryView(data)
  })
}

export function addTopicComment(input, actor) {
  const id = cleanText(input.id, 80)
  const text = cleanText(input.text, 2000)
  if (!id) fail('缺少选题标识')
  if (!text) fail('请输入评论内容')

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id && !row.deletedAt)
    if (!item) fail('找不到这条记录', 404)
    const comments = Array.isArray(item.comments) ? item.comments : []
    comments.push({
      id: randomUUID(),
      text,
      author: actor.name,
      accountId: actor.id,
      createdAt: new Date().toISOString(),
    })
    item.comments = comments
    data.revision++
    await writeJson(path, data, etag)
    return libraryView(data)
  })
}

export function setTopicDeleted(input, actor) {
  const id = cleanText(input.id, 80)
  if (!id) fail('缺少选题标识')
  const restore = Boolean(input.restore)

  return runWrite(async () => {
    const { data, etag } = await readJson(path, empty, true)
    const item = data.items.find(row => row.id === id)
    if (!item) fail('找不到这条记录', 404)
    if (!isTopicOwner(item, actor)) fail('只能删除或恢复自己收录的记录', 403)
    if (restore) delete item.deletedAt
    else item.deletedAt = new Date().toISOString()
    data.revision++
    await writeJson(path, data, etag)
    return libraryView(data)
  })
}
