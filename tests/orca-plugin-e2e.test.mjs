import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const mcpEntry = resolve(here, '../../orca-catalog/plugins/vector-forest/src/vf-review-mcp.mjs')

test('跨端真机联调：工作台 server.mjs × ORCA 私有插件 vf-review-mcp.mjs 完整闭环', { skip: !existsSync(mcpEntry) }, async t => {
  const wbDir = await mkdtemp(join(tmpdir(), 'vf-e2e-wb-'))
  const vfHome = await mkdtemp(join(tmpdir(), 'vf-e2e-home-'))
  const localProjectDir = await mkdtemp(join(tmpdir(), 'vf-e2e-localproj-'))
  const prevData = process.env.WORKBENCH_DATA
  process.env.WORKBENCH_DATA = wbDir

  const { api } = await import('../server.mjs')
  const { writeJson, readJson } = await import('../storage.mjs')
  const server = createServer(api)
  await new Promise(r => server.listen(0, '127.0.0.1', r))

  const mcpProc = spawn(process.execPath, [mcpEntry], {
    cwd: localProjectDir,
    env: { ...process.env, VF_HOME_DIR: vfHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  t.after(async () => {
    mcpProc.kill('SIGTERM')
    await new Promise(r => server.close(r))
    if (prevData === undefined) delete process.env.WORKBENCH_DATA; else process.env.WORKBENCH_DATA = prevData
    await rm(wbDir, { recursive: true, force: true })
    await rm(vfHome, { recursive: true, force: true })
    await rm(localProjectDir, { recursive: true, force: true })
  })

  let rpcId = 1
  const pending = new Map()
  let outBuf = ''
  mcpProc.stdout.setEncoding('utf8')
  mcpProc.stdout.on('data', chunk => {
    outBuf += chunk
    let idx
    while ((idx = outBuf.indexOf('\n')) !== -1) {
      const line = outBuf.slice(0, idx).trim()
      outBuf = outBuf.slice(idx + 1)
      if (!line.startsWith('{')) continue
      const msg = JSON.parse(line)
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
    }
  })

  function callRpc(method, params = {}) {
    const id = rpcId++
    return new Promise((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => rejectRpc(new Error('MCP timeout: ' + method)), 8000)
      pending.set(id, msg => {
        clearTimeout(timer)
        resolveRpc(msg)
      })
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  const endpoint = `http://127.0.0.1:${server.address().port}/api/workbench`
  async function wbPost(action, input = {}, cookie = '', extra = {}) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ action, input, ...extra }),
    })
    return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] || '' }
  }

  // 1. 注册并创建项目、视频与批注
  const reg = await wbPost('account.register', { email: 'cutter@vf.local', name: '剪辑小李', password: 'password-2026' })
  assert.equal(reg.status, 200)
  const cookie = reg.cookie

  const createdProj = await wbPost('project.save', {
    name: '小豆视频实测', month: '2026-12', category: 'AIGC 类', status: '已排期',
    ownerId: reg.data.user.id, platforms: ['抖音', '小红书'], link: '', note: '',
  }, cookie, { revision: 1 })
  assert.equal(createdProj.status, 200)
  const project = createdProj.data.projects[0]
  const stage = createdProj.data.stages.find(s => s.projectId === project.id && s.kind === '视频初稿')
  const vid = { id: randomUUID(), name: 'xiaodou-v1.mp4', extension: 'mp4', size: 512, createdAt: new Date().toISOString() }

  const stored = (await readJson('workbench.json', () => ({}))).data
  stored.stages.find(s => s.id === stage.id).videos = [vid]
  stored.revision++
  await writeJson('workbench.json', stored)

  await wbPost('comments.update', {
    stageId: stage.id, videoId: vid.id, operation: 'add', id: randomUUID(), time: 8.5, text: '08 秒口播停顿太长，剪紧半秒', revision: 0,
  }, cookie)
  await wbPost('comments.update', {
    stageId: stage.id, videoId: vid.id, operation: 'add', id: randomUUID(), time: 10.0, text: '这里建议保留停顿配呼吸音效', revision: 1,
  }, cookie)

  // 2. 审片页点击「交给助手」签发短期凭证
  const issued = await wbPost('orca.issueReviewToken', { stageId: stage.id, videoId: vid.id }, cookie)
  assert.equal(issued.status, 200)
  const bundleJson = JSON.stringify(issued.data.bundle)

  // 3. MCP 握手 + 绑定当前本地项目目录 + 导出清单（不覆盖测试）
  const initRes = await callRpc('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'orca-test', version: '1.4.315' },
  })
  assert.ok(initRes.result?.serverInfo)

  const bindRes = await callRpc('tools/call', {
    name: 'bind_workbench_task',
    arguments: { bundleOrJson: bundleJson },
  })
  assert.equal(bindRes.result?.isError, false)

  const exp1 = await callRpc('tools/call', { name: 'export_review_checklist', arguments: {} })
  assert.equal(exp1.result?.isError, false)
  const exp2 = await callRpc('tools/call', { name: 'export_review_checklist', arguments: {} })
  assert.equal(exp2.result?.isError, false)

  const md1 = await readFile(join(localProjectDir, '小豆视频实测-视频初稿-第1版-修改清单.md'), 'utf8')
  const md2 = await readFile(join(localProjectDir, '小豆视频实测-视频初稿-第1版-修改清单-2.md'), 'utf8')
  assert.match(md1, /08 秒口播停顿太长/)
  assert.match(md1, /冲突|相近/)
  assert.match(md2, /仅作视频修改参考素材/)

  // 4. MCP 提交补充意见草稿 → 网页读取待确认草稿并确认写回
  const propRpc = await callRpc('tools/call', {
    name: 'propose_review_comment',
    arguments: { time: 45, text: '45 秒结尾加上关注引导卡' },
  })
  assert.equal(propRpc.result?.isError, false)

  const propsOnWeb = await (await fetch(`${endpoint}?proposals=1&stage=${stage.id}&video=${vid.id}`, { headers: { cookie } })).json()
  assert.equal(propsOnWeb.items.length, 1)

  const decided = await wbPost('orca.decideProposal', {
    stageId: stage.id, videoId: vid.id, proposalId: propsOnWeb.items[0].id,
    decision: 'confirm', expectedRevision: propsOnWeb.commentsRevision,
  }, cookie)
  assert.equal(decided.status, 200)
  assert.equal(decided.data.comments.items.length, 3)
  assert.ok(decided.data.comments.items.some(i => i.text === '45 秒结尾加上关注引导卡'))

  // 5. 退出登录后，MCP 读取立即被拒绝
  await wbPost('account.signOut', {}, cookie)
  const readAfterLogout = await callRpc('tools/call', { name: 'read_workbench_project', arguments: {} })
  assert.equal(readAfterLogout.result?.isError, true)
})
