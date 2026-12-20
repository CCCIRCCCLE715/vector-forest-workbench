// The desktop workbench can run on HTTP, where the Clipboard API is unavailable.
export async function copyPlainText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch { /* WebKit may still allow a copy from a user gesture. */ }
  }
  const previous = document.activeElement
  const field = document.createElement('textarea')
  field.value = text
  field.readOnly = true
  field.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0'
  const container = previous?.closest('[role="dialog"]') || document.body
  container.appendChild(field)
  try {
    field.select()
    if (!document.execCommand('copy')) throw new Error('无法访问剪贴板')
  } finally {
    field.remove()
    previous?.focus?.({ preventScroll: true })
  }
}
