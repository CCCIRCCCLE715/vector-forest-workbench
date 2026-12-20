// Executed as the body of an async function by WebKit.m.
const find = selector => document.querySelector(selector)
const frame = () => new Promise(requestAnimationFrame)
const issues = []
const active = () => find('.navitem.active')?.hash.split('/')[0].slice(1)
function click(page) {
  const link = selector => find(selector + '[href^="#' + page + '"]')
  if (innerWidth > 860) return link('.navitem').click()
  if (link('.mobile-tab')) return link('.mobile-tab').click()
  find('.mobile-bottom-nav button').click()
  link('.mobile-app-tile').click()
}
async function until(ready) {
  const end = performance.now() + 4000
  while (!ready()) {
    if (performance.now() > end) throw new Error(location.hash + ' ' + ready)
    await frame()
  }
}

await until(() => find('.studio textarea'))
const input = find('.studio textarea')
Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '保留工作稿')
input.dispatchEvent(new Event('input', { bubbles: true }))
await frame()

function sample() {
  const text = find('main')?.innerText.trim()
  if (!text || /正在(读取选题|加载…|读取数据来源|读取报销记录|读取上报记录)/.test(text)) issues.push(location.hash + ' loading')
  requestAnimationFrame(sample)
}
sample()
click('topics')
await frame()
click('overview')
await until(() => active() === 'overview')
await new Promise(resolve => setTimeout(resolve, 250))
if (active() !== 'overview') issues.push('late response')

click('topics')
await until(() => find('.topic-row img')?.naturalWidth)
const image = find('.topic-row img')
scrollTo(0, 420)
await frame()
await frame()
for (const page of ['skills', 'analytics', 'expenses', 'attendance', 'timeline', 'tasks', 'topics']) {
  click(page)
  await until(() => active() === page)
  if (location.hash.split('/')[0] !== '#' + page) issues.push(page + ' URL')
}
if (scrollY !== 420) issues.push('scroll ' + scrollY)
if (image !== find('.topic-row img') || !image.naturalWidth) issues.push('thumbnail')
click('studio')
await until(() => active() === 'studio')
if (input !== find('.studio textarea') || input.value !== '保留工作稿') issues.push('draft')
history.back()
await until(() => active() === 'topics')
history.forward()
await until(() => active() === 'studio')
window.navigationIssues = issues
