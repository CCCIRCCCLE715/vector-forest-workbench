import React, { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { Bot, Check, Cloud, KeyRound, Plug, Plus, RefreshCw, Send, Settings2, Sparkles, Trash2, Wrench, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { callNativeCli, hasNativeCliBridge, setPreferredLocalCli } from './local-cli-bridge.js'
import AgentReply from './AgentReply.jsx'
import { isTopicSearch, searchTopics, topicIndex, topicPrompt, topicReply } from './agent-topics.js'
import './agent.css'

const providerMeta = {
  'codex-cli': { label: '本机 Codex CLI（ChatGPT 会员）', defaultModel: 'default', defaultUrl: '', keyHint: '自动复用本机 Codex 会员登录，无需 API Key', localCli: true },
  'antigravity-cli': { label: '本机 Antigravity CLI（反重力）', defaultModel: 'default', defaultUrl: '', keyHint: '自动复用本机反重力账号登录，无需 API Key', localCli: true },
  gemini: { label: 'Gemini 云端 API', defaultModel: 'gemini-3.6-flash', defaultUrl: 'https://generativelanguage.googleapis.com/v1beta', keyHint: '填写 Google AI Studio / Gemini API Key' },
  openai: { label: 'OpenAI / Codex 兼容 API', defaultModel: 'gpt-6.2-sol', defaultUrl: 'https://api.openai.com/v1', keyHint: '填写 OpenAI 或兼容接口 API Key' },
  'cloud-agent': { label: '云端 Agent / 云端电脑', defaultModel: '', defaultUrl: 'https://your-cloud-agent.example.com/run', keyHint: '可选：Bearer 鉴权 Token' },
}

const agyModelPresets = [
  'default',
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'gemini-4-carbon-high',
  'gemini-4-hydrogen-high',
  'gemini-pro-orchestrator-neon',
  'claude-opus-5-5-high',
  'claude-sonnet-5-5-high',
]

const emptyForm = (provider = 'antigravity-cli') => ({
  id: '',
  name: provider === 'codex-cli' ? 'Codex CLI（ChatGPT 会员）' : provider === 'antigravity-cli' ? 'Antigravity CLI（反重力）' : provider === 'gemini' ? 'Gemini 云端助手' : provider === 'openai' ? 'Codex / OpenAI' : '我的云端电脑 Agent',
  provider,
  model: providerMeta[provider].defaultModel,
  baseUrl: providerMeta[provider].defaultUrl,
  apiKey: '',
  systemPrompt: '',
  setDefault: true,
})

const isPlainEnter = event =>
  event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229

export default function AgentDock({ topicPanel, open, width = 370, onResize, onClose, context, request, onDataChanged }) {
  const [tab, setTab] = useState('chat')
  const [state, setState] = useState(null)
  const [selectedId, setSelectedId] = useState('')
  const [input, setInput] = useState('')
  const [outbox, setOutbox] = useState([])
  const nextId = useRef(0)
  const active = outbox[0]
  const [problem, setProblem] = useState('')
  const [editing, setEditing] = useState(null)
  const [saving, setSaving] = useState(false)
  const [testingId, setTestingId] = useState('')
  const [testNotice, setTestNotice] = useState('')
  const [resizing, setResizing] = useState(false)
  const listRef = useRef(null)
  const inputRef = useRef(null)
  const dragOrigin = useRef(null)
  const index = useMemo(() => topicPanel && topicIndex(topicPanel.items, state?.runs), [topicPanel, state?.runs])

  function showTopics(items, prompt, related = false) {
    topicPanel.show({ ids: items.map(item => item.id), prompt, related })
    if (window.matchMedia('(max-width: 1100px)').matches) onClose()
  }

  // 只有这个页面发起的新回复才自动联动。打开旧对话时由用户选择定位。
  const showAnswer = useEffectEvent((run, turn) => {
    if (!index || turn.context?.page !== 'topics' || turn.context.projectId !== context.projectId) return
    const {items} = topicReply(run.reply, index)
    if (items.length) showTopics(items, turn.message)
    else if (isTopicSearch(turn.message)) {
      const related = /没有找到|没找到|未找到|没有匹配|未收录/.test(run.reply)
        ? [] : searchTopics(index, turn.message).slice(0, 5)
      showTopics(related, turn.message, true)
    }
  })

  async function load(signal) {
    try {
      const response = await fetch('/api/workbench?agents=1', { signal })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || '无法读取外接 Agent 配置')
      setState(result)
      const defaultAgent = (result.agents || []).find(item => item.id === result.defaultId) || result.agents?.[0]
      if (defaultAgent) setPreferredLocalCli(defaultAgent)
      setSelectedId(current => current && result.agents.some(item => item.id === current) ? current : result.defaultId)
      setProblem('')
    } catch (error) {
      if (!signal.aborted) setProblem(error.message)
    }
  }

  // 收起侧栏时保持队列运行，重新打开时避免旧记录覆盖刚收到的回复。
  useEffect(() => {
    if (!open || active) return
    const controller = new AbortController()
    const refresh = () => load(controller.signal)
    refresh()
    window.addEventListener('cover-agent-run', refresh)
    return () => {
      controller.abort()
      window.removeEventListener('cover-agent-run', refresh)
    }
  }, [open, active])

  // 仅队首变化时启动下一轮，此时上一轮的回复已经写入对话记录。
  useEffect(() => {
    if (!active || active.error) return
    const controller = new AbortController()
    const { signal } = controller
    runTurn(active, state.runs, signal).then(run => {
      if (signal.aborted) return
      setState(prev => ({ ...prev, runs: [...prev.runs, run] }))
      setOutbox(queue => queue.slice(1))
      showAnswer(run, active)
      if (run.dataChanged) onDataChanged?.()
    }, error => {
      if (!signal.aborted) setOutbox(queue => [{ ...active, error: error.message || '发送失败' }, ...queue.slice(1)])
    })
    return () => controller.abort()
  }, [active])
  useEffect(() => {
    if (open && tab === 'chat' && window.innerWidth > 860) {
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [open, tab])
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight
  }, [open, tab, state?.runs?.length, outbox])

  if (!open) return null

  const agents = state?.agents || []
  const currentAgent = agents.find(item => item.id === selectedId) || agents[0]
  const runs = state?.runs || []
  const tools = state?.tools || []
  const isAgentCliReady = agent => hasNativeCliBridge() || Boolean(state?.serverCli?.[agent?.provider])
  const isCurrentLocalCli = Boolean(currentAgent && providerMeta[currentAgent.provider]?.localCli)
  const ready = Boolean(currentAgent && (
    isCurrentLocalCli
      ? isAgentCliReady(currentAgent)
      : currentAgent.provider === 'cloud-agent'
        ? Boolean(currentAgent.baseUrl)
        : (currentAgent.hasKey || currentAgent.hasEnvKey)
  ))

  function send(presetText) {
    const message = (typeof presetText === 'string' ? presetText : input).trim()
    if (!message || !ready) return
    const turn = { id: ++nextId.current, message, agent: currentAgent, context }
    setOutbox(queue => [...queue, turn])
    setProblem('')
    if (typeof presetText !== 'string') setInput('')
    inputRef.current?.focus()
  }

  async function runTurn({ message, agent: currentAgent, context }, runs, signal) {
    const isLocalCli = providerMeta[currentAgent.provider]?.localCli
    if (isLocalCli && hasNativeCliBridge()) {
      const [wb, tp] = await Promise.all([
        fetch('/api/workbench').then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('/api/workbench?topics=1').then(r => r.ok ? r.json() : null).catch(() => null),
      ])
      if (signal.aborted) return
      const projects = (wb?.projects || []).slice(0, 20).map(p => ({ name: p.name, month: p.month, status: p.status, category: p.category }))
      const topics = context?.page === 'topics' && tp
        ? topicPrompt(topicIndex(tp.items, runs), message)
        : JSON.stringify((tp?.items || []).filter(t => !t.deletedAt).slice(0, 20).map(t => ({ title: t.title, kind: t.kind === 'topic' ? '选题' : '参考视频', platform: t.platform, author: t.author, likes: t.likes })))
      const toolSpecs = state?.toolSpecs || []
      const toolGuide = toolSpecs.length
        ? [
            '【中台可执行工具】只有当用户明确要求创建/修改中台数据或读取飞书文档时，才输出一个或多个工具标签（格式严格为 <workbench_tool>{"name":"工具名","args":{...}}</workbench_tool>）；若仅询问或检索已有项目与选题快照，请直接用中文回答，不要输出工具标签。',
            JSON.stringify(toolSpecs),
          ].join('\n')
        : ''
      const system = [
        currentAgent.systemPrompt || '你是向量森林视频团队的 Personal Agent，回答简洁务实。',
        context?.summary ? `当前页面上下文：${context.summary}` : '',
        `当前工作台实时数据：项目(${projects.length})=${JSON.stringify(projects)}；选题中台=${topics}`,
        toolGuide,
      ].filter(Boolean).join('\n')
      const recent = runs.slice(-6).flatMap(item => [`用户：${item.prompt}`, ...(item.reply ? [`助手：${item.reply}`] : [])])
      let rollingPrompt = [...recent, `用户：${message}`].join('\n\n')
      const toolCalls = []
      let dataChanged = false
      let finalReply = ''

      for (let step = 0; step < 3; step++) {
        const res = await callNativeCli({ op: 'chat', provider: currentAgent.provider, system, prompt: rollingPrompt, model: currentAgent.model || 'default' })
        if (signal.aborted) return
        const rawReply = String(res.reply || '').trim()
        const matches = [...rawReply.matchAll(/<workbench_tool>\s*([\s\S]*?)\s*<\/workbench_tool>/g)]
        if (!matches.length) {
          finalReply = rawReply
          break
        }
        const results = []
        for (const match of matches) {
          let parsed = null
          try { parsed = JSON.parse(match[1]) } catch {}
          if (!parsed?.name) continue
          try {
            const exec = await request('agent.tool', { name: parsed.name, args: parsed.args || {} })
            if (exec.dataChanged) dataChanged = true
            toolCalls.push({ name: parsed.name, ok: true })
            results.push({ tool: parsed.name, ok: true, result: exec.result })
          } catch (err) {
            toolCalls.push({ name: parsed.name, ok: false, error: err.message })
            results.push({ tool: parsed.name, ok: false, error: err.message })
          }
        }
        if (!results.length) {
          finalReply = rawReply.replace(/<workbench_tool>[\s\S]*?<\/workbench_tool>/g, '').trim() || rawReply
          break
        }
        rollingPrompt += `\n\n助手工具调用：${matches.map(m => m[1]).join(' ; ')}\n中台工具执行结果：${JSON.stringify(results)}\n请基于以上真实执行结果，用简洁中文向用户汇报最终结果（不要再重复调用已成功的工具）。`
      }
      if (!finalReply) finalReply = '已完成中台工具调用。'
      return request('agent.recordRun', {
        agentId: currentAgent.id,
        agentName: currentAgent.name,
        provider: currentAgent.provider,
        prompt: message,
        reply: finalReply,
        toolCalls,
        dataChanged,
        contextSummary: context?.summary || '',
      })
    }
    return request('agent.chat', { agentId: currentAgent.id, message, context })
  }

  async function saveAgent(event) {
    event.preventDefault()
    if (!editing || saving) return
    setSaving(true)
    setProblem('')
    setTestNotice('')
    try {
      const updated = await request('agent.save', editing)
      setState(prev => ({ ...(prev || { runs: [], tools: [] }), ...updated }))
      const nextDefault = (updated.agents || []).find(item => item.id === updated.defaultId)
      if (nextDefault) setPreferredLocalCli(nextDefault)
      setSelectedId(updated.defaultId)
      setEditing(null)
    } catch (error) {
      setProblem(error.message)
    } finally {
      setSaving(false)
    }
  }

  async function removeAgent(id) {
    if (!confirm('移除这个外接 Agent 配置？')) return
    setProblem('')
    try {
      const updated = await request('agent.delete', { id })
      setState(prev => ({ ...prev, ...updated }))
      if (selectedId === id) setSelectedId(updated.defaultId)
    } catch (error) {
      setProblem(error.message)
    }
  }

  async function testAgent(id) {
    setTestingId(id)
    setProblem('')
    setTestNotice('')
    try {
      const target = agents.find(item => item.id === id)
      if (target && providerMeta[target.provider]?.localCli && hasNativeCliBridge()) {
        const res = await callNativeCli({ op: 'check', provider: target.provider })
        setTestNotice(res.detail || '本机 CLI 已就绪')
      } else {
        const result = await request('agent.test', { id })
        setTestNotice(result.detail || '连接正常')
      }
    } catch (error) {
      setProblem(error.message)
    } finally {
      setTestingId('')
    }
  }

  async function setDefault(id) {
    setProblem('')
    try {
      const updated = await request('agent.setDefault', { id })
      setState(prev => ({ ...prev, ...updated }))
      const nextDefault = (updated.agents || []).find(item => item.id === updated.defaultId)
      if (nextDefault) setPreferredLocalCli(nextDefault)
      setSelectedId(updated.defaultId)
    } catch (error) {
      setProblem(error.message)
    }
  }

  async function clearHistory() {
    if (!runs.length || !confirm('清空当前成员的 Agent 对话记录？')) return
    const updated = await request('agent.clear', {})
    setState(prev => ({ ...prev, runs: updated.runs }))
  }

  // The grid may have reduced a saved width after the window was resized.
  function visibleWidth(event) {
    return event.currentTarget.parentElement?.getBoundingClientRect().width || width
  }

  function startResize(event) {
    if (!onResize) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragOrigin.current = { startX: event.clientX, startWidth: visibleWidth(event) }
    setResizing(true)
  }

  function moveResize(event) {
    if (!dragOrigin.current || !onResize) return
    const delta = dragOrigin.current.startX - event.clientX
    onResize(dragOrigin.current.startWidth + delta)
  }

  function endResize(event) {
    if (!dragOrigin.current) return
    if (event?.currentTarget?.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    dragOrigin.current = null
    setResizing(false)
  }

  return <>
    <div className="agent-backdrop" aria-hidden="true" onClick={onClose}/>
    <aside className={'agent-dock' + (resizing ? ' is-resizing' : '')} aria-label="外接 Agent 助手">
    <div className="agent-resizer" role="separator" aria-orientation="vertical" aria-label="拖动调整 Agent 聊天框宽度"
      tabIndex={0} onPointerDown={startResize} onPointerMove={moveResize} onPointerUp={endResize} onPointerCancel={endResize}
      onKeyDown={event => {
        if (!onResize) return
        if (event.key === 'ArrowLeft') { event.preventDefault(); onResize(visibleWidth(event) + 24) }
        else if (event.key === 'ArrowRight') { event.preventDefault(); onResize(visibleWidth(event) - 24) }
        else if (event.key === 'Escape' && dragOrigin.current) {
          onResize(dragOrigin.current.startWidth)
          dragOrigin.current = null
          setResizing(false)
        }
      }}/>
    <header className="agent-dock-head">
      <div className="agent-dock-title">
        <span className="agent-badge-icon"><Bot size={16}/></span>
        <div>
          <strong>云端 Agent</strong>
          <small>{!state ? '读取中…' : currentAgent ? currentAgent.name : '未配置'}</small>
        </div>
      </div>
      <div className="agent-dock-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'chat'} onClick={() => { setTab('chat'); setEditing(null) }}>对话</button>
        <button type="button" role="tab" aria-selected={tab === 'config'} onClick={() => setTab('config')}>外接管理</button>
      </div>
      <button type="button" className="icon-button" aria-label="关闭 Agent 侧栏" onClick={onClose}><X size={16}/></button>
    </header>

    {tab === 'chat' ? <>
      <div className="agent-bar">
        <select aria-label="选择外接 Agent" value={currentAgent?.id || ''} onChange={event => {
          const id = event.target.value
          setSelectedId(id)
          const picked = agents.find(item => item.id === id)
          if (picked) setPreferredLocalCli(picked)
        }}>
          {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select>
        <span className={'agent-status ' + (ready ? 'is-ready' : 'is-pending')}>
          <i/>{ready ? (isCurrentLocalCli ? 'CLI 就绪' : '云端就绪') : (isCurrentLocalCli ? '仅桌面端' : '待填 Key')}
        </span>
        {!ready && <Button size="xs" variant="outline" onClick={() => { setTab('config'); if (currentAgent && !isCurrentLocalCli) setEditing({ ...currentAgent, apiKey: '' }) }}><KeyRound size={12}/>{isCurrentLocalCli ? '切换' : '去配置'}</Button>}
        {runs.length > 0 && <button type="button" className="agent-link-btn" disabled={Boolean(active)} onClick={clearHistory}>清空</button>}
      </div>

      {context?.summary && <div className="agent-context"><Sparkles size={13}/><span>上下文：{context.summary}</span></div>}
      {isCurrentLocalCli && !ready && <div className="agent-cli-hint">本机 CLI 复用 Mac 客户端上的会员登录；在手机或网页端可点击「外接管理 → 新增」配置云端 API Agent，或在 Mac 客户端中使用。</div>}

      <div className="agent-messages" ref={listRef}>
        {!state ? <div className="agent-empty">
          <RefreshCw size={22} className="spin"/>
          <strong>正在读取 Agent 配置…</strong>
        </div> : runs.length === 0 && !active ? <div className="agent-empty">
          <Bot size={26} strokeWidth={1.4}/>
          <strong>{ready ? '外接 Agent 已就位' : isCurrentLocalCli ? '当前为桌面端本机 CLI 模式' : '外接云端 Agent 待配置'}</strong>
          <p>{ready ? '直接下达任务，Agent 会调用中台工具读写项目、排期、审片意见或选题。' : isCurrentLocalCli ? '手机与网页浏览器无法直接调用你 Mac 电脑上的本地会员 CLI；在 Mac 桌面客户端打开即可零费用对话，也可在「外接管理」新增云端接口。' : '请先在「外接管理」填入 API Key（或接入云端电脑 Agent），即可直接操作中台。'}</p>
          <div className="agent-quick-list">
            {['帮我汇总当前所有项目的进度和排期', '新建一个本月的 AIGC 视频项目', '查看选题中台最近收集了哪些参考'].map(prompt => (
              <button key={prompt} type="button" disabled={!ready} onClick={() => send(prompt)}>{prompt}</button>
            ))}
          </div>
        </div> : runs.map(run => <div className="agent-turn" key={run.id}>
          <div className="agent-bubble is-user">{run.prompt}</div>
          <div className="agent-bubble is-model">
            <div className="agent-bubble-meta"><span>{run.agentName}</span></div>
            {run.toolCalls?.length > 0 && <div className="agent-tool-chips">
              {run.toolCalls.map((call, idx) => <span key={idx} className={call.ok ? 'ok' : 'err'}><Wrench size={11}/>{call.name}{call.ok ? '' : '（失败）'}</span>)}
            </div>}
            <AgentReply run={run} index={index} onShow={showTopics}/>
          </div>
        </div>)}
        {outbox.map((turn, index) => <div className="agent-turn" key={turn.id}>
          <div className="agent-bubble is-user">{turn.message}</div>
          {index > 0
            ? <div className="agent-queued">
              <span>排队中 · 第 {index} 条</span>
              <button type="button" className="agent-link-btn" onClick={() => setOutbox(queue => queue.filter(item => item !== turn))}>取消</button>
            </div>
            : turn.error
              ? <div className="agent-error" role="alert">{turn.error}
                <div className="agent-queue-actions">
                  <Button type="button" size="xs" variant="outline" onClick={() => setOutbox(queue => [{ ...turn, error: '' }, ...queue.slice(1)])}>重试</Button>
                  <Button type="button" size="xs" variant="ghost" onClick={() => setOutbox(queue => queue.slice(1))}>{outbox.length > 1 ? '跳过并继续' : '移除'}</Button>
                </div>
              </div>
              : <div className="agent-bubble is-model is-loading" role="status"><RefreshCw size={13} className="spin"/>{turn.agent.name} 正在回复…</div>}
        </div>)}
      </div>

      {problem && <p className="agent-error" role="alert">{problem}</p>}

      <form className="agent-composer" onSubmit={event => { event.preventDefault(); send() }}>
        <textarea ref={inputRef} value={input} rows={3} maxLength={4000}
          disabled={!ready}
          onChange={event => setInput(event.target.value)}
          onKeyDown={event => { if (isPlainEnter(event)) { event.preventDefault(); send() } }}
          placeholder={ready ? (active ? '继续补充… 回车发送，Shift + 回车换行' : '交代任务… 回车发送，Shift + 回车换行') : isCurrentLocalCli ? '请在 Mac 桌面客户端使用本机 CLI，或在「外接管理」切换云端 Agent' : '请先在「外接管理」中填入 API Key'}/>
        <div className="agent-composer-foot">
          <span aria-live="polite">{active?.error ? '发送失败，队列已暂停' : active
            ? (outbox.length > 1 ? `还有 ${outbox.length - 1} 条待发送` : '可继续追加，将按顺序发送')
            : '支持直接读写项目、排期、审片意见与选题'}</span>
          <Button size="sm" disabled={!ready || !input.trim()}><Send size={13}/>{active ? '追加' : '发送'}</Button>
        </div>
      </form>
    </> : <div className="agent-config-body">
      <div className="agent-config-head">
        <div>
          <h3>已接入的 Agent</h3>
          <p>支持本机 Antigravity（反重力）/ Codex 会员 CLI，或接入 Gemini、OpenAI 云端 Agent。</p>
        </div>
        {!editing && <Button size="sm" onClick={() => { setEditing(emptyForm('antigravity-cli')); setTestNotice('') }}><Plus size={14}/>新增</Button>}
      </div>

      {problem && <p className="agent-error" role="alert">{problem}</p>}
      {testNotice && <p className="agent-notice" role="status"><Check size={13}/>{testNotice}</p>}

      {editing ? <form className="agent-form" onSubmit={saveAgent}>
        <label>接入方式
          <select value={editing.provider} onChange={event => {
            const nextProvider = event.target.value
            setEditing(prev => ({
              ...prev,
              provider: nextProvider,
              model: providerMeta[nextProvider].defaultModel,
              baseUrl: providerMeta[nextProvider].defaultUrl,
            }))
          }}>
            {Object.entries(providerMeta).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
          </select>
        </label>
        <label>显示名称
          <input value={editing.name} onChange={event => setEditing(prev => ({ ...prev, name: event.target.value }))} placeholder="例如：Gemini 2.5 Pro / 云端 Codex" required/>
        </label>
        {editing.provider !== 'cloud-agent' && <label>{providerMeta[editing.provider]?.localCli ? '指定模型（填 default 自动用本机默认）' : '模型名称'}
          <input list={editing.provider === 'antigravity-cli' ? 'agy-cli-models' : undefined} value={editing.model} onChange={event => setEditing(prev => ({ ...prev, model: event.target.value }))} placeholder={providerMeta[editing.provider].defaultModel} required/>
          {editing.provider === 'antigravity-cli' && <datalist id="agy-cli-models">{agyModelPresets.map(m => <option key={m} value={m}/>)}</datalist>}
        </label>}
        {!providerMeta[editing.provider]?.localCli && <label>{editing.provider === 'cloud-agent' ? '云端 Agent 端点 URL' : 'API 接口地址'}
          <input value={editing.baseUrl} onChange={event => setEditing(prev => ({ ...prev, baseUrl: event.target.value }))} placeholder={providerMeta[editing.provider].defaultUrl}/>
        </label>}
        {!providerMeta[editing.provider]?.localCli && <label>{editing.provider === 'cloud-agent' ? '访问 Token（可选）' : 'API Key'}
          <input type="password" value={editing.apiKey} onChange={event => setEditing(prev => ({ ...prev, apiKey: event.target.value }))}
            placeholder={editing.hasKey ? `已保存（${editing.maskedKey}），留空则保持不变` : providerMeta[editing.provider].keyHint}/>
        </label>}
        <label>个人偏好 / 系统指令（可选）
          <textarea rows={3} value={editing.systemPrompt} onChange={event => setEditing(prev => ({ ...prev, systemPrompt: event.target.value }))} placeholder="例如：回复尽量精炼，排期按工作日安排"/>
        </label>
        <div className="agent-form-actions">
          <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(null)}>取消</Button>
          <Button type="submit" size="sm" disabled={saving}><Check size={14}/>{saving ? '保存中…' : '保存配置'}</Button>
        </div>
      </form> : <>
        <div className="agent-cards">
          {agents.map(agent => {
            const isDefault = agent.id === state?.defaultId
            const isLocal = Boolean(providerMeta[agent.provider]?.localCli)
            const hasCred = isLocal ? isAgentCliReady(agent) : agent.provider === 'cloud-agent' ? Boolean(agent.baseUrl) : (agent.hasKey || agent.hasEnvKey)
            return <div className={'agent-card' + (isDefault ? ' is-default' : '')} key={agent.id}>
              <div className="agent-card-top">
                <span className="agent-card-icon">{agent.provider === 'cloud-agent' ? <Cloud size={15}/> : <Plug size={15}/>}</span>
                <div className="agent-card-info">
                  <strong>{agent.name} {isDefault && <em>默认</em>}</strong>
                  <small>{providerMeta[agent.provider]?.label}{agent.model ? ' · ' + agent.model : ''}</small>
                </div>
                <span className={'agent-dot ' + (hasCred ? 'ok' : 'warn')} title={hasCred ? '已就绪' : isLocal ? '仅在 Mac 桌面客户端可用' : '待配置凭据'}/>
              </div>
              <div className="agent-card-meta">
                <span>{isLocal ? (hasCred ? '已连接本机会员 CLI（0 API 费用）' : '需在 Mac 桌面客户端运行本机 CLI') : agent.hasKey ? `Key: ${agent.maskedKey}` : agent.hasEnvKey ? '使用服务端环境变量 Key' : '尚未填写 API Key'}</span>
              </div>
              <div className="agent-card-actions">
                {!isDefault && <button type="button" onClick={() => setDefault(agent.id)}>设为默认</button>}
                <button type="button" disabled={testingId === agent.id} onClick={() => testAgent(agent.id)}>{testingId === agent.id ? '测试中…' : '测试连接'}</button>
                <button type="button" disabled={outbox.some(turn => turn.agent.id === agent.id)} onClick={() => { setEditing({ ...agent, apiKey: '' }); setTestNotice('') }}><Settings2 size={12}/>编辑</button>
                {agents.length > 1 && <button type="button" className="danger" disabled={outbox.some(turn => turn.agent.id === agent.id)} onClick={() => removeAgent(agent.id)}><Trash2 size={12}/></button>}
              </div>
            </div>
          })}
        </div>

        <details className="agent-tools-box">
          <summary><Wrench size={13}/>中台已开放的 Agent 工具（{tools.length}）</summary>
          <ul>
            {tools.map(tool => <li key={tool.name}><code>{tool.name}</code><span>{tool.description}</span></li>)}
          </ul>
        </details>
      </>}
    </div>}
  </aside>
  </>
}
