// The server groups covers by the document path, ignoring share parameters.
export function coverDocumentUrl(text) {
  try {
    const url = new URL(text.trim())
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      (url.hostname.endsWith('.feishu.cn') || url.hostname.endsWith('.larksuite.com')) &&
      /^\/(docx|wiki)\/[A-Za-z0-9]+\/?$/.test(url.pathname)) {
      return url.origin + url.pathname.replace(/\/$/, '')
    }
  } catch {}
  return ''
}

export function coverDraftKey(projectId, link) {
  const doc = coverDocumentUrl(link)
  return doc ? projectId + '\n' + doc : projectId
}

export function coverOutput(result, confirmedTitle, confirmedCopy) {
  const title = confirmedTitle?.trim()
  return {
    ...(result.imageUrl ? { coverImageUrl: result.imageUrl } : {}),
    ...(result.coverTitle ? { coverTitle: result.coverTitle } : {}),
    post: confirmedCopy?.trim() || result.post || '',
    titles: title ? [title] : result.titles || [],
  }
}
