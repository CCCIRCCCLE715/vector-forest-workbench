import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyPlainText } from '../src/clipboard.js'

function install(t, key, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { value, configurable: true })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous)
    else delete globalThis[key]
  })
}

test('复制成功时无需操作文档', async t => {
  let text
  install(t, 'navigator', { clipboard: { writeText: async value => { text = value } } })
  await copyPlainText('审片链接')
  assert.equal(text, '审片链接')
})

for (const ok of [true, false]) {
  test(ok ? '缺少剪贴板接口时在当前弹窗内复制' : '复制被拒绝时提示失败并恢复焦点', async t => {
    const calls = []
    const field = {
      style: {},
      select() { calls.push(this.value) },
      remove() { calls.push('remove') },
    }
    const dialog = { appendChild(node) { assert.equal(node, field) } }
    const trigger = {
      closest(selector) { assert.equal(selector, '[role="dialog"]'); return dialog },
      focus() { calls.push('focus') },
    }
    install(t, 'navigator', ok ? {} : { clipboard: { writeText: async () => { throw Error('denied') } } })
    install(t, 'document', {
      activeElement: trigger,
      createElement(tag) { assert.equal(tag, 'textarea'); return field },
      execCommand(command) { calls.push(command); return ok },
    })
    if (ok) await copyPlainText('标题\n正文')
    else await assert.rejects(copyPlainText('标题\n正文'), /无法访问剪贴板/)
    assert.deepEqual(calls, ['标题\n正文', 'copy', 'remove', 'focus'])
  })
}
