export function materialKind(name = '', text = '') {
  if (/脚本|口播|逐字稿|分镜|\.srt$|script\b/i.test(name)) return 'script'
  if (/brief|需求|商单|大纲/i.test(name)) return 'brief'
  if (/^(?:品牌.{0,12}brief|项目需求|品牌需求|合作需求|推广需求)/i.test(text)) return 'brief'
  if (/^(?:视频脚本|脚本正文|口播稿|分镜脚本|大家好|哈喽|今天我|这期视频)/.test(text)) return 'script'
  return /(?:口播|旁白|画面|镜头\s*\d*|台词|解说|脚本)\s*[：:]|\d\d:\d\d:\d\d[,.]\d{3}\s*-->/.test(text) ? 'script' : 'brief'
}

export const acceptMaterials = '.docx,.txt,.md,.srt'

export async function readMaterial(file) {
  const word = /\.docx$/i.test(file.name)
  if (!/\.(docx|txt|md|srt)$/i.test(file.name)) throw new Error('请选择 DOCX、TXT、MD 或 SRT 文件')
  if (file.size > (word ? 20 * 1024 * 1024 : 160000)) throw new Error('文件太大，请精简后上传。Word 文档最大 20 MB，正文最多 36000 字')
  let text
  if (word) {
    const { unzipSync } = await import('fflate')
    const xml = unzipSync(new Uint8Array(await file.arrayBuffer()), {
      filter: entry => entry.name === 'word/document.xml' && entry.originalSize <= 5000000,
    })['word/document.xml']
    if (!xml) throw new Error('无法读取这份 Word 正文，请粘贴文字或上传 TXT')
    const dom = new DOMParser().parseFromString(new TextDecoder().decode(xml), 'application/xml')
    text = Array.from(dom.getElementsByTagNameNS('*', 'p'), p =>
      Array.from(p.getElementsByTagNameNS('*', 't'), node => node.textContent).join('')
    ).join('\n')
  } else {
    text = await file.text()
    if (text.includes('\ufffd')) throw new Error('文字编码无法识别，请另存为 UTF-8 后上传')
  }
  text = text.trim()
  if (!text) throw new Error('文件内没有可提取的文字')
  if (text.length > 36000) throw new Error('正文超过 36000 字，请精简后再上传')
  return text
}
