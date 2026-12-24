// Keep the Mac frontend in the signed app. Only the API and media use the team server.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const [dest, endpoint] = process.argv.slice(2)
const url = new URL(endpoint)
if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
    url.pathname !== '/' || url.search || url.hash) {
  throw new Error('请使用工作台服务的根地址，不带账号、查询参数或片段')
}

process.env.WORKBENCH_SINGLE_ENTRY = '1'
const { output } = await build({
  root: fileURLToPath(new URL('../', import.meta.url)),
  publicDir: false,
  build: {
    write: false,
    cssCodeSplit: false,
    modulePreload: false,
    rolldownOptions: { output: { codeSplitting: false } },
  },
})
const entry = output.find(file => file.type === 'chunk' && file.isEntry)
const css = output.find(file => file.fileName.endsWith('.css'))
const index = output.find(file => file.fileName === 'index.html')
if (!entry || !css || !index || output.length !== 3) throw new Error('客户端需要单个入口、脚本和样式文件')

const html = String(index.source)
  .replace(/<link\b[^>]*href="\/assets\/[^"]+\.css"[^>]*>/,
    () => '<style>' + String(css.source).replace(/<\/style/gi, '<\\/style') + '</style>')
  .replace(/<script\b[^>]*src="\/assets\/[^"]+\.js"[^>]*><\/script>/,
    () => '<script type="module">' + entry.code.replace(/<\/script/gi, '<\\/script') + '</script>')
if (html.includes('/' + entry.fileName) || html.includes('/' + css.fileName) ||
    !html.includes('<style>') || !html.includes('<script type="module">')) {
  throw new Error('客户端资源未完整内嵌')
}

await mkdir(dest, { recursive: true })
await writeFile(join(dest, 'index.html'), html)
await writeFile(join(dest, '.workbench.env'), 'WORKBENCH_APP_URL=' + url.origin + '/\n')
