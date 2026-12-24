import React from 'react'
import { ArrowUpRight, Search } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { OriginalTopicLink } from './TopicPlayer.jsx'
import { topicReply } from './agent-topics.js'

function renderPlainFormatted(text, keyPrefix) {
  if (!text) return null
  const tokens = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g)
  return tokens.map((token, idx) => {
    if (!token) return null
    const key = `${keyPrefix}-${idx}`
    if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      return <code key={key} className="agent-inline-code">{token.slice(1, -1)}</code>
    }
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      return <strong key={key}>{token.slice(2, -2)}</strong>
    }
    return token
  })
}

function renderInline(text, index, onShow, prompt, keyPrefix = 'in') {
  const { parts } = topicReply(text || '', index)
  return parts.map((part, i) => {
    const key = `${keyPrefix}-${i}`
    if (part.item) {
      return <button className="agent-topic-link" key={key} type="button" onClick={() => onShow([part.item], prompt)}>{part.text}</button>
    }
    if (part.href) {
      return <a className="agent-topic-link" key={key} href={part.href} target="_blank" rel="noopener noreferrer" title={part.href}>{part.text}<ArrowUpRight size={12}/></a>
    }
    return <React.Fragment key={key}>{renderPlainFormatted(part.text, key)}</React.Fragment>
  })
}

function parseBlocks(raw = '') {
  const blocks = []
  const segments = String(raw || '').split(/(```[\s\S]*?```)/g)
  for (const seg of segments) {
    if (!seg) continue
    if (seg.startsWith('```') && seg.endsWith('```')) {
      const inner = seg.slice(3, -3)
      const nl = inner.indexOf('\n')
      const code = (nl >= 0 ? inner.slice(nl + 1) : inner).replace(/\n$/, '')
      blocks.push({ type: 'code', code })
      continue
    }
    const lines = seg.split(/\r?\n/)
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      const trimmed = line.trim()
      if (!trimmed) { i++; continue }

      const heading = trimmed.match(/^(#{1,4})\s+(.+)$/)
      if (heading) {
        blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] })
        i++
        continue
      }

      if (trimmed.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const splitRow = row => row.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
        const headers = splitRow(trimmed)
        i += 2
        const rows = []
        while (i < lines.length && lines[i].trim().includes('|')) {
          rows.push(splitRow(lines[i]))
          i++
        }
        blocks.push({ type: 'table', headers, rows })
        continue
      }

      if (/^[-*•]\s+/.test(trimmed)) {
        const listItems = []
        while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
          listItems.push(lines[i].trim().replace(/^[-*•]\s+/, ''))
          i++
        }
        blocks.push({ type: 'ul', items: listItems })
        continue
      }

      if (/^\d+[.)、]\s+/.test(trimmed)) {
        const listItems = []
        while (i < lines.length && /^\d+[.)、]\s+/.test(lines[i].trim())) {
          listItems.push(lines[i].trim().replace(/^\d+[.)、]\s+/, ''))
          i++
        }
        blocks.push({ type: 'ol', items: listItems })
        continue
      }

      const paraLines = []
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4})\s+/.test(lines[i].trim()) &&
        !/^[-*•]\s+/.test(lines[i].trim()) &&
        !/^\d+[.)、]\s+/.test(lines[i].trim()) &&
        !(lines[i].trim().includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]))
      ) {
        paraLines.push(lines[i])
        i++
      }
      blocks.push({ type: 'p', text: paraLines.join('\n') })
    }
  }
  return blocks
}

export default function AgentReply({ run, index, onShow }) {
  const { items } = topicReply(run.reply || '', index)
  const blocks = parseBlocks(run.reply || '')
  return <div className="agent-rich-reply">
    {blocks.map((block, bIdx) => {
      if (block.type === 'code') {
        return <pre key={bIdx} className="agent-code-block"><code>{block.code}</code></pre>
      }
      if (block.type === 'heading') {
        return <h4 key={bIdx} className="agent-reply-heading">{renderInline(block.text, index, onShow, run.prompt, `h-${bIdx}`)}</h4>
      }
      if (block.type === 'ul') {
        return <ul key={bIdx} className="agent-reply-list">{block.items.map((item, idx) => <li key={idx}>{renderInline(item, index, onShow, run.prompt, `ul-${bIdx}-${idx}`)}</li>)}</ul>
      }
      if (block.type === 'ol') {
        return <ol key={bIdx} className="agent-reply-list is-ordered">{block.items.map((item, idx) => <li key={idx}>{renderInline(item, index, onShow, run.prompt, `ol-${bIdx}-${idx}`)}</li>)}</ol>
      }
      if (block.type === 'table') {
        return <div key={bIdx} className="agent-table-wrap"><table className="agent-reply-table">
          <thead><tr>{block.headers.map((h, hIdx) => <th key={hIdx}>{renderInline(h, index, onShow, run.prompt, `th-${bIdx}-${hIdx}`)}</th>)}</tr></thead>
          <tbody>{block.rows.map((row, rIdx) => <tr key={rIdx}>{row.map((cell, cIdx) => <td key={cIdx}>{renderInline(cell, index, onShow, run.prompt, `td-${bIdx}-${rIdx}-${cIdx}`)}</td>)}</tr>)}</tbody>
        </table></div>
      }
      return <p key={bIdx}>{renderInline(block.text, index, onShow, run.prompt, `p-${bIdx}`)}</p>
    })}
    {items.length > 0 && <div className="agent-result-actions">
      <Button type="button" size="xs" onClick={() => onShow(items, run.prompt)}>
        <Search size={13}/>{items.length === 1 ? '定位到选题' : '查看 ' + items.length + ' 条选题'}
      </Button>
      {items.length === 1 && <OriginalTopicLink item={items[0]} className="agent-topic-link">打开原帖<ArrowUpRight size={13}/></OriginalTopicLink>}
    </div>}
  </div>
}
