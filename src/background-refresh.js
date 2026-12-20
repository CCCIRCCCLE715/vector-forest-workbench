// macOS 恢复窗口时可能同时触发 focus 和 visibilitychange。下一帧只同步一次。
export function watchRefresh(refresh, interval) {
  let frame
  const sync = () => {
    if (document.hidden) return
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => refresh())
  }
  const timer = interval && setInterval(sync, interval)
  window.addEventListener('focus', sync)
  document.addEventListener('visibilitychange', sync)
  return () => {
    clearInterval(timer)
    cancelAnimationFrame(frame)
    window.removeEventListener('focus', sync)
    document.removeEventListener('visibilitychange', sync)
  }
}
