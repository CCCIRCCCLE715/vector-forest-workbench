// 只返回请求的原帖。Reels 页面也会预载其他作者的视频。
async function instagramPost(code) {
  if (!location.pathname.split('/').includes(code)) return null
  let post
  for (const node of document.querySelectorAll('script[type="application/json"]')) {
    if (!node.textContent.includes(code)) continue
    JSON.parse(node.textContent, (_, value) => {
      if (value?.code === code && value.user?.username && value.taken_at) post = value
      return value
    })
    if (post) break
  }
  if (!post) return null
  const og = key => document.querySelector('meta[property="og:' + key + '"]')?.content
  const samePost = og('url')?.split('/').includes(code)
  const candidates = Array.isArray(post.image_versions2?.candidates) ? post.image_versions2.candidates : []
  const mediumCandidate = candidates.find(c => c?.url && c.width >= 360 && c.width <= 800) || candidates.at(-1) || candidates[0]
  const cover = mediumCandidate?.url || (samePost && og('image')) || candidates[0]?.url
  const result = {
    code,
    author: post.user.username,
    title: post.caption?.text?.trim().split('\n')[0].slice(0, 300) || '',
    timestamp: post.taken_at,
    likes: post.like_count,
    duration: post.video_duration || Number(post.video_dash_manifest?.match(/mediaPresentationDuration="PT([\d.]+)S"/)?.[1]) || undefined,
  }
  if (cover && /^https:\/\/[\w.-]+\.(?:cdninstagram\.com|fbcdn\.net)\//i.test(cover)) {
    try {
      const res = await fetch(cover, { credentials: 'omit', signal: AbortSignal.timeout(8000) })
      if (res.ok) {
        let blob = await res.blob()
        if (blob.size > 175 * 1024 && typeof createImageBitmap === 'function' && typeof document.createElement === 'function') {
          const bitmap = await createImageBitmap(blob)
          const scale = Math.min(1, 720 / Math.max(bitmap.width || 720, bitmap.height || 720))
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.round(bitmap.width * scale))
          canvas.height = Math.max(1, Math.round(bitmap.height * scale))
          canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
          const compressed = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.82))
          if (compressed) blob = compressed
        }
        if (blob.size <= 180 * 1024) {
          const reader = new FileReader()
          result.cover = await new Promise((resolve, reject) => {
            reader.onload = () => resolve(reader.result.split(',')[1])
            reader.onerror = reject
            reader.readAsDataURL(blob)
          })
        }
      }
    } catch { result.cover = '' } // 没拿到封面时仍保存已核实的文字和日期。
  }
  return result
}

async function readInstagram(page, code) {
  await page.goto('https://www.instagram.com/reel/' + code + '/', { waitUntil: 'domcontentloaded', timeout: 25000 })
  return page.evaluate(instagramPost, code)
}

async function collectInstagram(code) {
  const task = await taskSpace('选题原帖 ' + code)
  try {
    const data = await readInstagram(task.page('p1'), code)
    console.log('VFPOST:' + JSON.stringify(data))
  } finally {
    if (task.ownership === 'agent') await task.finish({ keep: [] })
  }
}
