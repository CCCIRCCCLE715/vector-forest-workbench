import React, { useEffect, useRef } from 'react'
import { Upload } from 'lucide-react'
import './file-drop.css'

export const hasFiles = event => Array.from(event.dataTransfer?.types || []).includes('Files')

// Dropping outside an uploader must not replace the current page with the file.
// Plain text and URL drops keep the browser's normal input behavior.
export function usePreventWindowFileDrop() {
  useEffect(() => {
    const prevent = event => { if (hasFiles(event)) event.preventDefault() }
    window.addEventListener('dragover', prevent)
    window.addEventListener('drop', prevent)
    return () => {
      window.removeEventListener('dragover', prevent)
      window.removeEventListener('drop', prevent)
    }
  }, [])
}

export function fileDrop(onFiles, disabled = false) {
  function highlight(event) {
    if (!hasFiles(event)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = disabled ? 'none' : 'copy'
    event.currentTarget.toggleAttribute('data-file-over', !disabled)
  }
  return {
    onDragEnter: highlight,
    onDragOver: highlight,
    onDragLeave(event) {
      if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.removeAttribute('data-file-over')
    },
    onDrop(event) {
      const files = Array.from(event.dataTransfer.files)
      if (!files.length) return
      event.preventDefault()
      event.stopPropagation()
      event.currentTarget.removeAttribute('data-file-over')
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

export function FileDrop({ label, hint, accept, multiple = false, disabled = false, onFiles }) {
  const picker = useRef(null)
  return <div className="file-drop" {...fileDrop(onFiles, disabled)}>
    <input type="file" hidden ref={picker} aria-label={label} multiple={multiple} accept={accept} disabled={disabled}
      onChange={event => {
        const files = Array.from(event.target.files)
        event.target.value = ''
        if (files.length) onFiles(files)
      }}/>
    <button type="button" disabled={disabled} onClick={() => picker.current.click()}>
      <Upload size={16}/><strong>{label}</strong><span>{hint}</span>
    </button>
  </div>
}
