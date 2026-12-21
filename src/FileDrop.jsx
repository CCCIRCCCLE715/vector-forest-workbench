import React, { useEffect, useRef } from 'react'
import { LoaderCircle, Upload } from 'lucide-react'
import { cn } from './components/ui/utils.js'
import './file-drop.css'

export const hasFiles = event => Array.from(event.dataTransfer?.types || []).includes('Files')

export function clearFileOverHighlights(root = typeof document !== 'undefined' ? document : null) {
  root?.querySelectorAll?.('[data-file-over]')?.forEach(node => node.removeAttribute('data-file-over'))
}

// Dropping outside an uploader must not replace the current page with the file.
// Plain text and URL drops keep the browser's normal input behavior.
export function usePreventWindowFileDrop() {
  useEffect(() => {
    const preventDrag = event => { if (hasFiles(event)) event.preventDefault() }
    const preventDrop = event => {
      clearFileOverHighlights()
      if (hasFiles(event)) event.preventDefault()
    }
    const clearAll = () => clearFileOverHighlights()
    window.addEventListener('dragover', preventDrag)
    window.addEventListener('drop', preventDrop)
    window.addEventListener('dragend', clearAll)
    return () => {
      window.removeEventListener('dragover', preventDrag)
      window.removeEventListener('drop', preventDrop)
      window.removeEventListener('dragend', clearAll)
    }
  }, [])
}

export function fileDrop(onFiles, disabled = false) {
  function highlight(event) {
    if (!hasFiles(event)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = disabled ? 'none' : 'copy'
    clearFileOverHighlights()
    event.currentTarget.toggleAttribute('data-file-over', !disabled)
  }
  return {
    onDragEnter: highlight,
    onDragOver: highlight,
    onDragLeave(event) {
      if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.removeAttribute('data-file-over')
    },
    onDrop(event) {
      const files = Array.from(event.dataTransfer?.files || [])
      clearFileOverHighlights()
      if (!files.length) return
      event.preventDefault()
      event.stopPropagation()
      if (disabled) return
      if (event.currentTarget.tagName === 'DETAILS') event.currentTarget.open = true
      onFiles(files)
    },
  }
}

export function singleFile(onFile, onError) {
  return files => {
    if (files.length > 1) return onError('这里每次可上传一个文件，请重新选择')
    if (files.length) onFile(files[0])
  }
}

export function FileDrop({ label, hint, accept, multiple = false, disabled = false, busy = false, className, onFiles }) {
  const picker = useRef(null)
  const isDisabled = disabled || busy
  return <div className={cn('file-drop', busy && 'is-busy', className)} {...fileDrop(onFiles, isDisabled)}>
    <input type="file" hidden ref={picker} aria-label={label} multiple={multiple} accept={accept} disabled={isDisabled}
      onChange={event => {
        const files = Array.from(event.target.files || [])
        event.target.value = ''
        if (files.length) onFiles(files)
      }}/>
    <button type="button" disabled={isDisabled} aria-busy={busy || undefined} onClick={() => picker.current?.click()}>
      {busy ? <LoaderCircle size={16} className="spin"/> : <Upload size={16}/>}
      <strong>{label}</strong>{hint && <span>{hint}</span>}
    </button>
  </div>
}
