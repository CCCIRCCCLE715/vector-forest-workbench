// Feishu raw_content exposes headings as lines, including table cells as plain text.
export function documentPart(text, key) {
  let start = -1
  let end = text.length
  for (const match of text.matchAll(/^[ \t#*【（(一二三四五六七八九十0-9.、)）-]*(?:视频|拍摄|口播|分镜|内容|创意|完整|项目|推广)?(脚本|口播稿|逐字稿|大纲|背景|选题|封面|文案|发布|参考资料|素材|合作要求|brief)(?:正文|草稿|初稿|终稿|定稿|方案|[ vV\d.]+)?[】*：: \t]*$/gim)) {
    const section = ['脚本','口播稿','逐字稿'].includes(match[1]) ? 'script' : match[1] === '大纲' ? 'outline' : 'other'
    if (section === key) {
      start = match.index + match[0].length
      end = text.length
    } else if (start >= 0 && end === text.length) end = match.index
  }
  return start < 0 ? null : text.slice(start, end).trim()
}

export function writingRows(text) {
  const lines = text.trim().split(/\r?\n/).filter(line => line.trim() && !/^[\s|:-]+$/.test(line))
  const rows = lines.map(line => line.trim().replace(/^\||\|$/g, '').split(/[|｜\t]/).map(cell => cell.trim()))
  if (rows[0]?.[0] === '阶段') rows.shift()
  let phase = ''
  for (const row of rows) {
    if (!row[0]) row[0] = phase
    if (row.length !== 3 || row.some(cell => !cell)) return null
    phase = row[0]
  }
  return rows.length ? rows : null
}

export function groupedRows(rows) {
  const groups = []
  for (const [stage, line, shot] of rows) {
    if (groups.at(-1)?.stage !== stage) groups.push({ stage, lines: [] })
    groups.at(-1).lines.push([line, shot])
  }
  return groups
}
