import { pageResult } from './page-data.js'
import { hasFiles } from './FileDrop.jsx'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { copyPlainText } from './clipboard.js'
import { usePageState } from './Account.jsx'
import { watchRefresh } from './background-refresh.js'
import { DropdownMenu } from 'radix-ui'
import * as Dialog from '@radix-ui/react-dialog'
import {
  Copy, Download, MoreHorizontal,
  FolderUp, GitBranch, Plus, RefreshCw, Search, Trash2, Upload, X,
} from 'lucide-react'
import { skillSummary, skillUpdateDate } from './skill-summary.js'
import { Button } from './components/ui/button.jsx'
import { hasNativeCliBridge, runLocalCliChat } from './local-cli-bridge.js'
import './skills.css'

const IGNORED_PATH = /(^|\/)(\.git|node_modules|__pycache__|\.venv|venv|\.DS_Store|__MACOSX)(\/|$)/

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

async function buildClientZipBlob(fileEntries) {
  const encoder = new TextEncoder()
  const localParts = []
  const centralParts = []
  let offset = 0
  let count = 0

  for (const { path, file } of fileEntries) {
    const cleanPath = String(path || file.webkitRelativePath || file.name || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
    if (!cleanPath || IGNORED_PATH.test(cleanPath)) continue

    const nameBytes = encoder.encode(cleanPath)
    const dataBytes = new Uint8Array(await file.arrayBuffer())
    const sum = crc32(dataBytes)

    const local = new Uint8Array(30)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 0, true)
    lv.setUint16(10, 0, true)
    lv.setUint16(12, 0x5821, true)
    lv.setUint32(14, sum, true)
    lv.setUint32(18, dataBytes.byteLength, true)
    lv.setUint32(22, dataBytes.byteLength, true)
    lv.setUint16(26, nameBytes.byteLength, true)
    lv.setUint16(28, 0, true)

    const central = new Uint8Array(46)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, 0, true)
    cv.setUint16(14, 0x5821, true)
    cv.setUint32(16, sum, true)
    cv.setUint32(20, dataBytes.byteLength, true)
    cv.setUint32(24, dataBytes.byteLength, true)
    cv.setUint16(28, nameBytes.byteLength, true)
    cv.setUint32(42, offset, true)

    localParts.push(local, nameBytes, dataBytes)
    centralParts.push(central, nameBytes)
    offset += 30 + nameBytes.byteLength + dataBytes.byteLength
    count++
  }

  if (!count) throw new Error('未在所选目录中找到有效的 Skill 文件')

  const cdLength = centralParts.reduce((sum, part) => sum + part.byteLength, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, count, true)
  ev.setUint16(10, count, true)
  ev.setUint32(12, cdLength, true)
  ev.setUint32(16, offset, true)

  return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' })
}

async function readDroppedEntries(dataTransfer) {
  const items = Array.from(dataTransfer?.items || [])
  const entries = items.map(item => item.webkitGetAsEntry?.()).filter(Boolean)
  if (!entries.length) {
    return Array.from(dataTransfer?.files || []).map(file => ({ path: file.webkitRelativePath || file.name, file }))
  }

  const collected = []
  async function walk(entry, prefix = '') {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (IGNORED_PATH.test(rel)) return
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
      collected.push({ path: rel, file })
    } else if (entry.isDirectory) {
      const reader = entry.createReader()
      let batch
      do {
        batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
        for (const child of batch) await walk(child, rel)
      } while (batch.length > 0)
    }
  }
  for (const entry of entries) await walk(entry)
  return collected
}

async function generatePurposeViaLocalCli({ name, files, skillMarkdown }) {
  if (!hasNativeCliBridge() || !skillMarkdown || skillMarkdown.trim().length < 20) return ''
  const system = '请用一句简短的中文说明这个 Skill 能完成什么任务。直接从动作写起，建议 12 到 26 字。只输出用途，不重复名称，不列技术参数、文件或链接。'
  const prompt = `Skill 名称：${name}\n包含文件（共 ${files.length} 个）：${files.slice(0, 25).join(', ')}\n\nSKILL.md 内容：\n${skillMarkdown.slice(0, 8000)}`
  try {
    const res = await runLocalCliChat({ system, prompt, timeoutMs: 45000 })
    const text = String(res?.reply || '').replace(/^["'「『]|["'」』]$/g, '').replace(/\s+/g, ' ').trim()
    if (text.length >= 12) return text.slice(0, 500)
  } catch {}
  return ''
}

export default function SkillLibrary({ refreshAuth }) {
  const [records, setItems, refreshOnShow] = usePageState('skills', null)
  const items = records ?? []
  const [loading, setLoading] = useState(!records)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')

  const [modal, setModal] = useState(null) // { kind: 'create' | 'update', skill?: object }
  const [sourceMode, setSourceMode] = useState('upload') // 'upload' | 'github'
  const [staged, setStaged] = useState(null)
  const [uploadingPkg, setUploadingPkg] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [nameInput, setNameInput] = useState('')
  const [descInput, setDescInput] = useState('')
  const [githubInput, setGithubInput] = useState('')
  const [refreshAiDesc, setRefreshAiDesc] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitStatus, setSubmitStatus] = useState('')
  const [formError, setFormError] = useState('')

  const [copyStatus, setCopyStatus] = useState('')
  const copyTimer = useRef()
  const readVersion = useRef(0)
  useEffect(() => () => clearTimeout(copyTimer.current), [])
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleting, setDeleting] = useState(false)

  const fileInputRef = useRef(null)
  const folderInputRef = useRef(null)

  async function loadSkills() {
    const version = ++readVersion.current
    try {
      const res = await fetch('/api/workbench?skills=1')
      const json = await res.json().catch(() => ({}))
      if (version !== readVersion.current) return
      if (res.status === 401) {
        await refreshAuth?.()
        return
      }
      if (!res.ok) throw new Error(json.error || '暂时无法读取 Skill 列表')
      setItems(pageResult('skills', json))
      setError('')
    } catch (err) {
      if (version === readVersion.current) setError(err.message)
    } finally {
      if (version === readVersion.current) setLoading(false)
    }
  }

  useEffect(() => {
    refreshOnShow(loadSkills)
    const stop = watchRefresh(loadSkills, 12000)
    return () => {
      readVersion.current++
      stop()
    }
  }, [])

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase()
    return items.filter(skill => {
      if (filter === 'builtin' && !skill.builtin) return false
      if (filter === 'custom' && skill.builtin) return false
      if (!q) return true
      return [skill.name, skillSummary(skill), skill.description, skill.slug, skill.githubUrl, skill.uploadedBy?.name]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q)
    })
  }, [items, query, filter])

  function openCreateModal() {
    setModal({ kind: 'create' })
    setSourceMode('upload')
    setStaged(null)
    setNameInput('')
    setDescInput('')
    setGithubInput('')
    setRefreshAiDesc(false)
    setFormError('')
    setSubmitStatus('')
  }

  function openUpdateModal(skill) {
    setModal({ kind: 'update', skill })
    setSourceMode('upload')
    setStaged(null)
    setNameInput(skill.name || '')
    setDescInput(skill.description || '')
    setGithubInput(skill.githubUrl || '')
    setRefreshAiDesc(false)
    setFormError('')
    setSubmitStatus('')
  }

  function closeModal() {
    if (submitting || uploadingPkg) return
    setModal(null)
    setStaged(null)
    setFormError('')
    setSubmitStatus('')
  }

  async function stageLocalSelection(fileEntries, hintLabel = '') {
    if (!fileEntries.length) return
    setUploadingPkg(true)
    setFormError('')
    try {
      let uploadBlob
      let uploadName = hintLabel
      if (fileEntries.length === 1 && /\.(zip|skill|md)$/i.test(fileEntries[0].file.name) && !fileEntries[0].file.webkitRelativePath) {
        uploadBlob = fileEntries[0].file
        uploadName = fileEntries[0].file.name
      } else {
        const firstPath = fileEntries[0].path || fileEntries[0].file.webkitRelativePath || fileEntries[0].file.name
        const rootFolder = firstPath.includes('/') ? firstPath.split('/')[0] : firstPath.replace(/\.[^.]+$/, '')
        uploadName = (rootFolder || 'skill') + '.zip'
        uploadBlob = await buildClientZipBlob(fileEntries)
      }

      if (uploadBlob.size > 80 * 1024 * 1024) {
        throw new Error('Skill 包体积不能超过 80 MB')
      }

      const res = await fetch(`/api/workbench?skillPackage=1&name=${encodeURIComponent(uploadName)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: uploadBlob,
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '上传 Skill 文件失败')

      setStaged({ ...json, label: uploadName })
    } catch (err) {
      setFormError(err.message)
    } finally {
      setUploadingPkg(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
      if (folderInputRef.current) folderInputRef.current.value = ''
    }
  }

  async function handleSubmit(event) {
    event.preventDefault()
    if (!modal || submitting || uploadingPkg) return
    const isUpdate = modal.kind === 'update'
    const useGithub = sourceMode === 'github'

    if (useGithub && !githubInput.trim()) {
      setFormError('请填写 GitHub 仓库地址')
      return
    }
    if (!useGithub && !isUpdate && !staged?.packageToken) {
      setFormError('请先选择文件或文件夹')
      return
    }
    if (!useGithub && isUpdate && !staged?.packageToken && !nameInput.trim() && !descInput.trim() && !refreshAiDesc) {
      setFormError('请选择文件或从 GitHub 更新')
      return
    }

    setSubmitting(true)
    setFormError('')
    try {
      // Preserving an existing description also preserves its builtin/AI source.
      const keepDescription = isUpdate && !refreshAiDesc && descInput.trim() === (modal.skill.description || '').trim()
      const trimmedDesc = keepDescription || (isUpdate && refreshAiDesc) ? '' : descInput.trim()
      let clientAiDescription = ''

      if (!keepDescription && !trimmedDesc && !useGithub && staged?.skillMarkdown && hasNativeCliBridge()) {
        setSubmitStatus('正在提取用途…')
        clientAiDescription = await generatePurposeViaLocalCli({
          name: nameInput.trim() || staged.detectedName || 'Skill',
          files: staged.files || [],
          skillMarkdown: staged.skillMarkdown,
        })
      }

      setSubmitStatus(
        useGithub
          ? '正在同步…'
          : !keepDescription && !trimmedDesc
            ? '正在整理用途…'
            : '正在保存 Skill…'
      )

      const payload = {
        ...(isUpdate ? { id: modal.skill.id } : {}),
        name: nameInput.trim(),
        description: trimmedDesc,
        clientAiDescription,
        refreshDescription: Boolean(isUpdate && refreshAiDesc),
        ...(useGithub
          ? { githubUrl: githubInput.trim(), syncGithub: true }
          : {
              packageToken: staged?.packageToken || '',
              ...(githubInput.trim() ? { githubUrl: githubInput.trim() } : {}),
            }),
      }

      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skills.save', input: payload }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '保存 Skill 失败')

      readVersion.current++
      setLoading(false)
      if (Array.isArray(json.items)) setItems(json.items)
      else await loadSkills()
      setModal(null)
      setStaged(null)
      setError('')
      if (!isUpdate) {
        setFilter('all')
        setQuery('')
      }
    } catch (err) {
      setFormError(err.message)
    } finally {
      setSubmitting(false)
      setSubmitStatus('')
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      const res = await fetch('/api/workbench', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skills.delete', input: { id: deleteTarget.id, name: deleteTarget.name } }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 401) await refreshAuth?.()
      if (!res.ok) throw new Error(json.error || '删除 Skill 失败')
      readVersion.current++
      setLoading(false)
      if (Array.isArray(json.items)) setItems(json.items)
      else setItems(current => current.filter(item => item.id !== deleteTarget.id))
      setDeleteTarget(null)
    } catch (err) {
      setError(err.message)
      setDeleteTarget(null)
    } finally {
      setDeleting(false)
    }
  }

  async function copySkillMarkdown(text) {
    if (!text) return
    try {
      await copyPlainText(text)
      setCopyStatus('已复制 Skill 指令')
    } catch { setCopyStatus('复制失败，可从菜单下载 Skill 包') }
    clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopyStatus(''), 3000)
  }

  const filters = [['all', '全部'], ['builtin', '团队内置'], ['custom', '成员上传']]

  return (
    <div className="skills-workspace">
      <div className="skills-toolbar">
        <div className="skills-filters" role="group" aria-label="Skill 来源">
          {filters.map(([value, label]) => (
            <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {label}{value === 'all' && !loading && <span>{items.length}</span>}
            </button>
          ))}
        </div>
        <div className="skills-search">
          <Search size={16} aria-hidden="true"/>
          <input aria-label="搜索 Skill" placeholder="搜索名称或用途" value={query}
            onChange={event => setQuery(event.target.value)}/>
          {query && <button type="button" className="icon-button small" aria-label="清空搜索" onClick={() => setQuery('')}>
            <X size={14}/>
          </button>}
        </div>
        <Button type="button" className="skills-upload" onClick={openCreateModal}>
          <Plus size={16}/>上传 Skill
        </Button>
      </div>

      {error && <div className="skills-error-banner" role="alert">
        <span>{error}</span>
        <Button size="xs" variant="outline" onClick={loadSkills}>重试</Button>
      </div>}
      {copyStatus && <div className="toast" role="status">{copyStatus}</div>}

      {loading ? <p className="skills-empty" role="status">正在加载…</p>
        : filteredItems.length === 0 ? (
          !error && <div className="skills-empty" role="status">
            {items.length === 0 ? '点击「上传 Skill」添加团队技能' : <>
              <span>{query.trim() ? '没有找到匹配的 Skill' : '这个分类还没有 Skill'}</span>
              <button type="button" onClick={() => { setFilter('all'); setQuery('') }}>显示全部</button>
            </>}
          </div>
        ) : (
          <ul className="skills-list" aria-label="团队 Skill">
            {filteredItems.map(skill => {
              const updated = skillUpdateDate(skill)
              return <li className="skill-row" key={skill.id}>
                <h2>{skill.name}</h2>
                <p>{skillSummary(skill)}</p>
                {updated && <time dateTime={updated}>更新于 {updated}</time>}
                <DropdownMenu.Root modal={false}>
                  <DropdownMenu.Trigger asChild>
                    <Button className="skill-more" variant="ghost" size="icon" aria-label={`更多操作「${skill.name}」`} title="更多操作">
                      <MoreHorizontal size={18}/>
                    </Button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content align="end" sideOffset={4} collisionPadding={10} className="skill-menu">
                      <DropdownMenu.Item onSelect={() => openUpdateModal(skill)}><RefreshCw size={15}/>编辑与更新</DropdownMenu.Item>
                      {skill.skillMarkdown && <DropdownMenu.Item onSelect={() => copySkillMarkdown(skill.skillMarkdown)}>
                        <Copy size={15}/>复制指令
                      </DropdownMenu.Item>}
                      <DropdownMenu.Item asChild>
                        <a href={`/api/workbench?skillDownload=${encodeURIComponent(skill.id)}`} download={`${skill.slug || 'skill'}.zip`}>
                          <Download size={15}/>下载包
                        </a>
                      </DropdownMenu.Item>
                      <DropdownMenu.Separator className="skill-menu-separator"/>
                      <DropdownMenu.Item className="skill-delete-btn" onSelect={() => setDeleteTarget(skill)}><Trash2 size={15}/>删除</DropdownMenu.Item>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              </li>
            })}
          </ul>
        )}

      {/* Upload & Update Dialog */}
      <Dialog.Root open={Boolean(modal)} onOpenChange={open => { if (!open) closeModal() }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay skill-overlay"/>
          <Dialog.Content className="dialog-content skill-dialog-content">
            <div className="dialog-head">
              <Dialog.Title>
                {modal?.kind === 'update' ? `更新「${modal.skill?.name}」` : '上传 Skill'}
              </Dialog.Title>
              <Dialog.Description className="sr-only">
                {modal?.kind === 'update' ? '修改信息，或用新文件替换团队版本。' : '从本地或 GitHub 添加团队技能。'}
              </Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="关闭窗口" disabled={submitting || uploadingPkg}>
              <X size={18}/>
            </Dialog.Close>

            <form onSubmit={handleSubmit}>
              <div className="skill-mode-switch" role="tablist" aria-label="Skill 来源方式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={sourceMode === 'upload'}
                  className={'skill-mode-btn' + (sourceMode === 'upload' ? ' is-active' : '')}
                  onClick={() => { setSourceMode('upload'); setFormError('') }}
                >
                  <Upload size={14}/>
                  {modal?.kind === 'update' ? '重新上传' : '本地上传'}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={sourceMode === 'github'}
                  className={'skill-mode-btn' + (sourceMode === 'github' ? ' is-active' : '')}
                  onClick={() => { setSourceMode('github'); setFormError('') }}
                >
                  <GitBranch size={14}/>
                  {modal?.kind === 'update' ? '从 GitHub 更新' : '从 GitHub 导入'}
                </button>
              </div>

              {sourceMode === 'upload' ? (
                <div
                  className={'skill-dropzone' + (dragging ? ' is-dragging' : '')}
                  onDragOver={event => { if (hasFiles(event) && !uploadingPkg && !submitting) { event.preventDefault(); setDragging(true) } }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={async event => {
                    if (!hasFiles(event) || uploadingPkg || submitting) return
                    event.preventDefault()
                    setDragging(false)
                    const entries = await readDroppedEntries(event.dataTransfer)
                    await stageLocalSelection(entries)
                  }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".zip,.skill,.md,application/zip,text/markdown"
                    hidden
                    onChange={event => {
                      const files = Array.from(event.target.files || []).map(file => ({ path: file.name, file }))
                      stageLocalSelection(files)
                    }}
                  />
                  <input
                    ref={folderInputRef}
                    type="file"
                    webkitdirectory=""
                    directory=""
                    multiple
                    hidden
                    onChange={event => {
                      const files = Array.from(event.target.files || []).map(file => ({
                        path: file.webkitRelativePath || file.name,
                        file,
                      }))
                      stageLocalSelection(files)
                    }}
                  />

                  {staged ? (
                    <div className="skill-staged-summary">
                      <div className="skill-staged-info">
                        <strong>{staged.detectedName || staged.label}</strong>
                        <small>已选择文件</small>
                      </div>
                      <Button type="button" variant="ghost" size="xs" onClick={() => setStaged(null)}>
                        移除
                      </Button>
                    </div>
                  ) : (
                    <>
                      <p className="skill-dropzone-title">
                        {uploadingPkg ? '正在解析上传的 Skill 包…' : '拖入文件或文件夹'}
                      </p>
                      <p className="skill-dropzone-hint">支持 .zip、.skill、.md，最大 80 MB</p>
                    </>
                  )}

                  <div className="skill-pick-buttons">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={uploadingPkg || submitting}
                      onClick={() => folderInputRef.current?.click()}
                    >
                      <FolderUp size={14}/>选择文件夹
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={uploadingPkg || submitting}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload size={14}/>选择文件
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="skill-field">
                  <label className="skill-field-label" htmlFor="skill-github-url">
                    <span>GitHub 仓库地址</span>
                    <span className="skill-field-hint">支持仓库主页或子目录链接</span>
                  </label>
                  <input
                    id="skill-github-url"
                    type="url"
                    placeholder="https://github.com/owner/repo"
                    value={githubInput}
                    onChange={event => setGithubInput(event.target.value)}
                  />
                </div>
              )}

              <details className="skill-optional" key={modal?.kind} onInvalid={event => { event.currentTarget.open = true }} open={modal?.kind === 'update'}>
                <summary>{modal?.kind === 'update' ? '编辑信息' : '自定义信息（选填）'}</summary>
                <div className="skill-form-fields">
                  <div className="skill-field">
                    <label className="skill-field-label" htmlFor="skill-name-input">
                      <span>Skill 名称</span>
                      <span className="skill-field-hint">留空自动识别</span>
                    </label>
                    <input
                      id="skill-name-input"
                      type="text"
                      placeholder={(sourceMode === 'upload' && staged?.detectedName) || '例如，黄白写稿'}
                      value={nameInput}
                      onChange={event => setNameInput(event.target.value)}
                    />
                  </div>

                  {sourceMode === 'upload' && (
                    <div className="skill-field">
                      <label className="skill-field-label" htmlFor="skill-repo-optional">
                        <span>关联 GitHub 仓库</span>
                        <span className="skill-field-hint">选填，用于后续更新</span>
                      </label>
                      <input
                        id="skill-repo-optional"
                        type="url"
                        placeholder="https://github.com/owner/repo"
                        value={githubInput}
                        onChange={event => setGithubInput(event.target.value)}
                      />
                    </div>
                  )}

                  <div className="skill-field">
                    <label className="skill-field-label" htmlFor="skill-desc-input">
                      <span>用途说明</span>
                      <span className="skill-field-hint">留空自动提取</span>
                    </label>
                    <textarea
                      id="skill-desc-input"
                      placeholder="用一句话说明能完成什么任务"
                      value={descInput}
                      disabled={modal?.kind === 'update' && refreshAiDesc}
                      onChange={event => setDescInput(event.target.value)}
                    />
                    {modal?.kind === 'update' && (
                      <label className="skill-checkbox-row">
                        <input
                          type="checkbox"
                          checked={refreshAiDesc}
                          onChange={event => setRefreshAiDesc(event.target.checked)}
                        />
                        <span>用 AI 重新提取用途</span>
                      </label>
                    )}
                  </div>
                </div>
              </details>

              {formError && <div className="skills-error-banner" style={{ marginTop: 12 }} role="alert">{formError}</div>}

              <div className="skill-dialog-foot">
                <Button type="button" variant="outline" onClick={closeModal} disabled={submitting || uploadingPkg}>
                  取消
                </Button>
                <Button type="submit" disabled={submitting || uploadingPkg}>
                  {submitting
                    ? (submitStatus || '处理中…')
                    : modal?.kind === 'update'
                      ? '确认更新'
                      : (sourceMode === 'github' ? '导入' : '上传')}
                </Button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Delete Confirm Dialog */}
      <Dialog.Root open={Boolean(deleteTarget)} onOpenChange={open => { if (!open && !deleting) setDeleteTarget(null) }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay skill-overlay"/>
          <Dialog.Content className="dialog-content skill-dialog-content" style={{ width: 'min(420px, calc(100vw - 24px))' }}>
            <div className="dialog-head">
              <Dialog.Title>确认删除 Skill</Dialog.Title>
              <Dialog.Description>
                删除「{deleteTarget?.name}」后，团队成员将无法再从这里获取它。
              </Dialog.Description>
            </div>
            <Dialog.Close className="icon-button dialog-close" aria-label="取消删除" disabled={deleting}>
              <X size={18}/>
            </Dialog.Close>
            <div className="skill-dialog-foot">
              <Button type="button" variant="outline" onClick={() => setDeleteTarget(null)} disabled={deleting}>
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={confirmDelete}
                disabled={deleting}
              >
                {deleting ? '正在删除…' : '确认删除'}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  )
}
