import React from 'react'
import { ArrowUpRight, Search } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { OriginalTopicLink } from './TopicPlayer.jsx'
import { topicReply } from './agent-topics.js'

export default function AgentReply({ run, index, onShow }) {
  const {parts, items} = topicReply(run.reply, index)
  return <>
    <p>{parts.map((part, i) => {
      if (part.item) return <button className="agent-topic-link" key={i} type="button"
        onClick={() => onShow([part.item], run.prompt)}>{part.text}</button>
      if (part.href) return <a className="agent-topic-link" key={i} href={part.href}
        target="_blank" rel="noopener noreferrer" title={part.href}>{part.text}<ArrowUpRight size={12}/></a>
      return part.text
    })}</p>
    {items.length > 0 && <div className="agent-result-actions">
      <Button type="button" size="xs" onClick={() => onShow(items, run.prompt)}>
        <Search size={13}/>{items.length === 1 ? '定位到选题' : '查看 ' + items.length + ' 条选题'}
      </Button>
      {items.length === 1 && <OriginalTopicLink item={items[0]} className="agent-topic-link">打开原帖<ArrowUpRight size={13}/></OriginalTopicLink>}
    </div>}
  </>
}
