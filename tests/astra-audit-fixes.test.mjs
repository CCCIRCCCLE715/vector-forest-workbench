import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { zipSync, strToU8 } from 'fflate'

const dir = await mkdtemp(join(tmpdir(), 'vf-astra-audit-'))
process.env.WORKBENCH_DATA = dir
process.env.WORKBENCH_REVIEW_CLEANUP_MS = '100'
process.env.WORKBENCH_DISABLE_BUILTIN_SKILLS = '1'
process.env.VERCEL = '0'

const { api, runMediaCleanup } = await import('../server.mjs')
const { writeJson, readJson } = await import('../storage.mjs')
const { videoStorage } = await import('../review.mjs')
const {
  buildCurlDownloadArgs,
  checkGithubSkillUpdates,
  githubDownloadTransport,
  saveSkill,
  shouldSendGithubAuth,
} = await import('../skills.mjs')
const { addTopic } = await import('../topics.mjs')
const { executeWorkbenchTool } = await import('../agents.mjs')
const { topicIndex, topicPrompt } = await import('../src/agent-topics.js')

const server = createServer(api)
await new Promise(r => server.listen(0, '127.0.0.1', r))
const endpoint = `http://127.0.0.1:${server.address().port}/api/workbench`

test.after(async () => {
  await new Promise(r => server.close(r))
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})

async function post(action, input = {}, cookie = '', extra = {}) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ action, input, ...extra }),
  })
  return {
    status: res.status,
    data: await res.json().catch(() => ({})),
    cookie: res.headers.get('set-cookie')?.split(';')[0] || '',
  }
}

async function putLocalVideo(stageId, videoId, buf, cookie) {
  const res = await fetch(`${endpoint}?upload=1&stage=${stageId}&video=${videoId}&ext=mp4`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(buf.length),
      cookie,
    },
    body: buf,
  })
  assert.ok(res.status === 200 || res.status === 201)
}

function makeSkillZip(name = 'demo-skill') {
  const md = `---\nname: ${name}\ndescription: 测试技能包\n---\n# ${name}\n用于验证下载兜底。\n`
  return Buffer.from(zipSync({
    [`${name}-main/SKILL.md`]: strToU8(md),
  }))
}

test('交叉验收问题全量回归测试（审片防误删/重试、Skill 安全与同步、选题分库、封面精简、慢网批注）', async t => {
  const reg = await post('account.register', {
    email: 'audit-owner@vf.local',
    name: '黄白',
    password: 'password-2026',
  })
  assert.equal(reg.status, 200)
  const cookie = reg.cookie
  const actor = reg.data.user

  await t.test('1. 项目曾有视频修改版过审后，新上传的未过审初稿勾选完成全部批注也不会启动倒计时或被误删', async () => {
    const created = await post('project.save', {
      name: '防误删回归项目',
      month: '2026-12',
      category: 'AIGC 类',
      status: '进行中',
      ownerId: actor.id,
      platforms: ['抖音'],
      link: '',
      note: '',
    }, cookie, { revision: 1 })
    assert.equal(created.status, 200)
    const project = created.data.projects[0]
    const draftStage = created.data.stages.find(s => s.projectId === project.id && s.kind === '视频初稿')
    const modStage = created.data.stages.find(s => s.projectId === project.id && s.kind === '视频修改')
    assert.ok(draftStage && modStage)

    // 先在「视频修改」上传一版并过审
    const modBuf = Buffer.from('mod-approved-video-bytes')
    const begMod = await post('video.begin', { stageId: modStage.id, name: 'mod-v1.mp4', size: modBuf.length }, cookie)
    assert.equal(begMod.status, 200)
    await putLocalVideo(modStage.id, begMod.data.id, modBuf, cookie)
    const comMod = await post('video.commit', { stageId: modStage.id, videoId: begMod.data.id, name: 'mod-v1.mp4', size: modBuf.length }, cookie)
    assert.equal(comMod.status, 200)
    const subMod = await post('review.submit', { stageId: modStage.id, videoId: begMod.data.id }, cookie)
    assert.equal(subMod.status, 200)
    const appMod = await post('review.decide', { stageId: modStage.id, videoId: begMod.data.id, decision: 'approved' }, cookie)
    assert.equal(appMod.status, 200)

    // 等待一点时间，确保新初稿的创建时间晚于此前修改版的过审时间
    await new Promise(r => setTimeout(r, 20))

    // 之后再在「视频初稿」上传全新的未提审初稿
    const newDraftBuf = Buffer.from('new-unsubmitted-draft-video-bytes')
    const begDraft = await post('video.begin', { stageId: draftStage.id, name: 'draft-new.mp4', size: newDraftBuf.length }, cookie)
    assert.equal(begDraft.status, 200)
    await putLocalVideo(draftStage.id, begDraft.data.id, newDraftBuf, cookie)
    const comDraft = await post('video.commit', { stageId: draftStage.id, videoId: begDraft.data.id, name: 'draft-new.mp4', size: newDraftBuf.length }, cookie)
    assert.equal(comDraft.status, 200)

    // 给新初稿添加一条批注，然后勾选为已修改（全部批注完成）
    const commentId = randomUUID()
    const addNote = await post('comments.update', {
      stageId: draftStage.id,
      videoId: begDraft.data.id,
      operation: 'add',
      id: commentId,
      time: 3.5,
      text: '开头声音小了一点',
      revision: 0,
    }, cookie)
    assert.equal(addNote.status, 200)

    const resolveNote = await post('comments.update', {
      stageId: draftStage.id,
      videoId: begDraft.data.id,
      operation: 'status',
      id: commentId,
      resolved: true,
      revision: addNote.data.revision,
    }, cookie)
    assert.equal(resolveNote.status, 200)

    // 断言：未过审新初稿绝对没有启动 cleanupAt
    const storedAfterResolve = (await readJson('workbench.json', () => ({}))).data
    const storedDraft = storedAfterResolve.stages.find(s => s.id === draftStage.id).videos.find(v => v.id === begDraft.data.id)
    assert.ok(storedDraft, '新初稿应保持在活跃视频列表')
    assert.equal(storedDraft.cleanupAt, undefined, '未过审的新初稿不应启动 3 天清理倒计时')

    // 即使人工污染挂了过期 cleanupAt，runMediaCleanup 也不会删除它，还会自动清除错误倒计时
    storedDraft.cleanupAt = new Date(Date.now() - 5000).toISOString()
    storedDraft.completedAt = new Date(Date.now() - 10000).toISOString()
    await writeJson('workbench.json', storedAfterResolve)

    await runMediaCleanup(Date.now() + 5000)

    const draftFilePath = join(dir, 'review-videos', draftStage.id, `${begDraft.data.id}.mp4`)
    await assert.doesNotReject(() => stat(draftFilePath), '未过审的新初稿视频文件绝不能被自动删除')
    const afterCleanup = (await readJson('workbench.json', () => ({}))).data
    const stillThere = afterCleanup.stages.find(s => s.id === draftStage.id).videos.find(v => v.id === begDraft.data.id)
    assert.ok(stillThere, '未过审的新初稿绝不能从阶段中移除')
    assert.equal(stillThere.cleanupAt, undefined, '被误挂的倒计时应被安全护栏自动清除')
  })

  await t.test('2. 物理文件删除失败时不得标记为已清理，故障恢复后下次清理自动重试成功', async () => {
    const ws = (await readJson('workbench.json', () => ({}))).data
    const project = ws.projects[0]
    const stage = ws.stages.find(s => s.projectId === project.id && s.kind === '视频修改')
    const buf = Buffer.from('retry-cleanup-video-bytes')
    const beg = await post('video.begin', { stageId: stage.id, name: 'retry-v2.mp4', size: buf.length }, cookie)
    await putLocalVideo(stage.id, beg.data.id, buf, cookie)
    await post('video.commit', { stageId: stage.id, videoId: beg.data.id, name: 'retry-v2.mp4', size: buf.length }, cookie)
    await post('review.submit', { stageId: stage.id, videoId: beg.data.id }, cookie)
    await post('review.decide', { stageId: stage.id, videoId: beg.data.id, decision: 'approved' }, cookie)

    const rawFile = join(dir, 'review-videos', stage.id, `${beg.data.id}.mp4`)
    await assert.doesNotReject(() => stat(rawFile))

    const originalRemoveMedia = videoStorage.removeMedia
    try {
      // 模拟删除失败（例如磁盘只读/权限错误）
      videoStorage.removeMedia = async () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      }
      const resFail = await runMediaCleanup(Date.now() + 10000)
      assert.equal(resFail.reviewCleaned, 0, '删除失败时不应计入已清理')

      const afterFail = (await readJson('workbench.json', () => ({}))).data
      const stAfterFail = afterFail.stages.find(s => s.id === stage.id)
      assert.ok(stAfterFail.videos.some(v => v.id === beg.data.id), '删除失败的视频必须继续保留在待清理队列')
      assert.ok(!(stAfterFail.archivedVideos || []).some(v => v.id === beg.data.id), '删除失败的视频不得提前归档为已清理')
      await assert.doesNotReject(() => stat(rawFile))
    } finally {
      videoStorage.removeMedia = originalRemoveMedia
    }

    // 恢复正常删除能力后再次执行，自动重试成功
    const resOk = await runMediaCleanup(Date.now() + 10000)
    assert.ok(resOk.reviewCleaned >= 1, '故障恢复后应自动重试并清理成功')
    await assert.rejects(() => stat(rawFile), { code: 'ENOENT' })
    const afterOk = (await readJson('workbench.json', () => ({}))).data
    const stAfterOk = afterOk.stages.find(s => s.id === stage.id)
    assert.ok(!stAfterOk.videos.some(v => v.id === beg.data.id))
    assert.ok((stAfterOk.archivedVideos || []).some(v => v.id === beg.data.id && v.reason === 'auto_cleanup_3d'))
  })

  await t.test('3. Skill 库严禁向第三方镜像携带 GITHUB_TOKEN，且下载中断可自动切入备用下载流程', async () => {
    assert.equal(shouldSendGithubAuth('https://codeload.github.com/org/repo/zip/main'), true)
    assert.equal(shouldSendGithubAuth('https://github.com/org/repo'), true)
    assert.equal(shouldSendGithubAuth('https://ghfast.top/https://github.com/org/repo/archive/refs/heads/main.zip'), false)
    assert.equal(shouldSendGithubAuth('http://codeload.github.com/org/repo/zip/main'), false)

    const officialArgs = buildCurlDownloadArgs('https://codeload.github.com/org/repo/zip/main', '', 'ghp_secret_123')
    assert.ok(officialArgs.some(a => a.includes('ghp_secret_123')), '官方 GitHub HTTPS 域名可携带认证头')

    const mirrorArgs = buildCurlDownloadArgs('https://ghfast.top/https://github.com/org/repo/archive/refs/heads/main.zip', '', 'ghp_secret_123')
    assert.ok(!mirrorArgs.some(a => a.includes('ghp_secret_123') || a.includes('Authorization')), '第三方镜像绝不允许携带 GITHUB_TOKEN 或 Authorization 头')

    // 验证下载到一半（res.ok 但 arrayBuffer 断网抛错）能正常进入备用下载流程
    const prevFetch = globalThis.fetch
    const prevAllow = githubDownloadTransport.allowFallback
    const prevProxy = githubDownloadTransport.detectProxy
    const prevDownload = githubDownloadTransport.downloadFallback
    const fallbackCalled = []
    try {
      globalThis.fetch = async url => {
        const u = String(url)
        if (u.includes('codeload.github.com')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': '1024' }),
            async arrayBuffer() {
              throw new Error('socket hang up mid-stream')
            },
          }
        }
        throw new Error('network timeout')
      }
      githubDownloadTransport.allowFallback = () => true
      githubDownloadTransport.detectProxy = async () => ''
      githubDownloadTransport.downloadFallback = async targetUrl => {
        fallbackCalled.push(targetUrl)
        if (targetUrl.startsWith('https://ghfast.top/')) return makeSkillZip('fallback-demo')
        throw new Error('direct curl failed')
      }

      const saved = await saveSkill({
        githubUrl: 'https://github.com/demo-org/fallback-demo',
        name: '断网兜底测试技能',
      }, actor)
      assert.ok(saved.saved?.id)
      assert.ok(fallbackCalled.some(u => u.includes('codeload.github.com')))
      assert.ok(fallbackCalled.some(u => u.startsWith('https://ghfast.top/')), '流式读取中途断网后必须进入备用下载流程')
    } finally {
      globalThis.fetch = prevFetch
      githubDownloadTransport.allowFallback = prevAllow
      githubDownloadTransport.detectProxy = prevProxy
      githubDownloadTransport.downloadFallback = prevDownload
    }
  })

  await t.test('4. Skill 库所有关联仓库同步检查失败时，必须如实报告失败数量而不能假装已是最新', async () => {
    const prevFetch = globalThis.fetch
    try {
      globalThis.fetch = async () => {
        throw new Error('ETIMEDOUT')
      }
      const result = await checkGithubSkillUpdates({ force: true, actor })
      assert.ok(result.total >= 1, '应统计到关联 GitHub 的仓库数')
      assert.equal(result.checked, 0, '全网失败时成功检查数必须为 0')
      assert.equal(result.failedCount, result.total, '失败数量必须如实上报')
      assert.ok(result.failedNames.length >= 1)
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  await t.test('5. 选题中台智能搜索与工具检索严格按「选题库 / 参考视频库」分库隔离不混排', async () => {
    await addTopic({
      title: '原创选题：AI 剪辑全流程',
      description: '准备实测 AI 自动粗剪和字幕校对的全流程对比',
      category: '选题',
    }, actor)
    await addTopic({
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      title: '参考视频：AI 剪辑节奏拆解',
      recommendation: '开头三秒节奏抓人，适合参考转场设计',
      category: '参考',
    }, actor)

    const topicOnly = await executeWorkbenchTool('list_topics', {}, {
      actor,
      context: { page: 'topics', topicPartition: '选题' },
    })
    assert.equal(topicOnly.result.category, '选题')
    assert.ok(topicOnly.result.items.length >= 1)
    assert.ok(topicOnly.result.items.every(i => i.category === '选题'), '选题库检索绝不能混入参考视频')

    const refOnly = await executeWorkbenchTool('list_topics', {}, {
      actor,
      context: { page: 'topics', topicPartition: '参考' },
    })
    assert.equal(refOnly.result.category, '参考')
    assert.ok(refOnly.result.items.length >= 1)
    assert.ok(refOnly.result.items.every(i => i.category === '参考'), '参考视频库检索绝不能混入选题库')

    const promptText = topicPrompt(topicIndex(topicOnly.result.items), 'AI 剪辑', { partition: '选题' })
    assert.match(promptText, /仅限选题库/)
    assert.doesNotMatch(promptText, /BV1xx411c7mD/)
  })

  await t.test('6. 前端关键护栏核验：无旧永久保留文案、批注版本单调、选题不自动挂项目、封面不提交隐藏旧参数', async () => {
    const [wfSrc, vrSrc, tlSrc, crSrc, slSrc] = await Promise.all([
      readFile(new URL('../src/ReviewWorkflow.jsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/VideoReview.jsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/TopicLibrary.jsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/Creation.jsx', import.meta.url), 'utf8'),
      readFile(new URL('../src/SkillLibrary.jsx', import.meta.url), 'utf8'),
    ])
    assert.doesNotMatch(wfSrc, /文字批注与审核记录永久保留/)
    assert.doesNotMatch(vrSrc, /cur\.revision >= result\.revision && cur\.items\?\.length/)
    assert.doesNotMatch(tlSrc, /projectId:\s*project\?\.id/)
    assert.doesNotMatch(crSrc, /draft\.(subtitle|focus|highlight|directions)/)
    assert.match(slSrc, /failedCount/)
  })
})
