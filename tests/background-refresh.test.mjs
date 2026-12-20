import test from 'node:test'
import assert from 'node:assert/strict'
import { watchRefresh } from '../src/background-refresh.js'

test('窗口恢复只刷新一次，隐藏和离开栏目后不再刷新', t => {
  const frames = new Map()
  let sequence = 0
  const browser = {
    window: new EventTarget(),
    document: new EventTarget(),
    requestAnimationFrame(callback) {
      frames.set(++sequence, callback)
      return sequence
    },
    cancelAnimationFrame: id => frames.delete(id),
  }
  Object.assign(globalThis, browser)
  t.after(() => { for (const key of Object.keys(browser)) delete globalThis[key] })
  const refresh = t.mock.fn()
  const stop = watchRefresh(refresh, 0)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(frames.size, 0)

  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('focus'))
  for (const run of frames.values()) run()
  frames.clear()
  assert.equal(refresh.mock.callCount(), 1)

  window.dispatchEvent(new Event('focus'))
  assert.equal(frames.size, 1)
  stop()
  window.dispatchEvent(new Event('focus'))
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(frames.size, 0)
})
