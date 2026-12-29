import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { matchReviewUploadTarget } from '../src/review-match.js'
import { findSpokenSegmentAt, parseTranscriptInput } from '../review.mjs'

test('审片智能项目匹配、禁止乱建项目、时间轴口播匹配与 Agent 改片状态回标全链路核验', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-review-agent-'))
  const prevData = process.env.WORKBENCH_DATA
  const prevDisableAsr = process.env.WORKBENCH_DISABLE_TRANSCRIPT
  process.env.WORKBENCH_DATA = dir
  process.env.WORKBENCH_DISABLE_TRANSCRIPT = '1'
  process.env.VERCEL = '0'

  const { api } = await import('../server.mjs')
  const server = createServer(api)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const endpoint = `${origin}/api/workbench`

  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    if (prevData === undefined) delete process.env.WORKBENCH_DATA; else process.env.WORKBENCH_DATA = prevData
    if (prevDisableAsr === undefined) delete process.env.WORKBENCH_DISABLE_TRANSCRIPT; else process.env.WORKBENCH_DISABLE_TRANSCRIPT = prevDisableAsr
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }).catch(() => {})
  })

  async function post(action, input = {}, cookie = '', extra = {}) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ action, input, ...extra }),
    })
    return {
      status: res.status,
      data: await res.json(),
      cookie: res.headers.get('set-cookie')?.split(';')[0] || '',
    }
  }

  async function get(query = '', cookie = '') {
    const res = await fetch(endpoint + query, { headers: cookie ? { cookie } : {} })
    return { status: res.status, data: await res.json() }
  }

  const reg = await post('account.register', { name: '黄白', email: 'hb@vf.local', password: 'password-2026' })
  assert.equal(reg.status, 200)
  const cookie = reg.cookie
  const actor = reg.data.user

  let ws = (await get('', cookie)).data
  const createLap = await post('project.save', {
    name: '腾讯 LAP 拉普（AI 游戏资产创作软件）',
    month: '2026-12',
    category: 'AIGC 类',
    status: '进行中',
    ownerId: actor.id,
    platforms: ['B 站', '抖音'],
    link: '',
    note: '',
  }, cookie, { revision: ws.revision })
  assert.equal(createLap.status, 200)
  ws = createLap.data

  const createSeed = await post('project.save', {
    name: 'Seedance 2.5 电影感短片教程',
    month: '2026-12',
    category: 'AIGC 类',
    status: '已排期',
    ownerId: actor.id,
    platforms: ['小红书'],
    link: '',
    note: '',
  }, cookie, { revision: ws.revision })
  assert.equal(createSeed.status, 200)
  ws = createSeed.data

  const lapProject = ws.projects.find(p => p.name.includes('拉普'))
  const seedProject = ws.projects.find(p => p.name.includes('Seedance'))

  await t.test('1. 智能识别已有项目与审片阶段：命中品牌简称、拦截错误上下文、拒绝未知乱建与同名歧义', async () => {
    // 命中真实案例：拉普-大闹天宫_完整审片_V3.mp4 -> 腾讯 LAP 拉普（AI 游戏资产创作软件） · 视频初稿
    const m1 = matchReviewUploadTarget(ws, { fileName: '拉普-大闹天宫_完整审片_V3.mp4' })
    assert.equal(m1.matched, true)
    assert.equal(m1.project.id, lapProject.id)
    assert.equal(m1.stage.kind, '视频初稿')
    assert.equal(m1.nextVersion, 1)
    assert.equal(m1.fileVersionHint, 3)

    // 粗剪文件名自动归入「口播粗剪」阶段
    const mRough = matchReviewUploadTarget(ws, { fileName: 'Seedance2.5_口播粗剪_V1.mp4' })
    assert.equal(mRough.matched, true)
    assert.equal(mRough.project.id, seedProject.id)
    assert.equal(mRough.stage.kind, '口播粗剪')

    // 错误上下文拦截：虽然传入了 Seedance 的 projectId，但文件名明确是拉普，必须拦截防止传错项目！
    const mConflict = matchReviewUploadTarget(ws, {
      fileName: '拉普-大闹天宫_完整审片_V3.mp4',
      projectId: seedProject.id,
    })
    assert.equal(mConflict.matched, false)
    assert.equal(mConflict.reason, 'explicit_target_conflict')

    // 完全无关的文件名：绝不匹配到错误项目，也绝不新建项目
    const mUnknown = matchReviewUploadTarget(ws, { fileName: '神秘新物种纪录片_终版.mp4' })
    assert.equal(mUnknown.matched, false)
    assert.equal(mUnknown.reason, 'no_confident_match')
    assert.equal(mUnknown.candidates.length, 2)

    // 存在两个高度相近的同品牌项目时，模糊文件名触发歧义拦截供确认
    const ambiguousWs = {
      projects: [
        ...ws.projects,
        { id: 'proj-lap-2', name: '腾讯 LAP 拉普 第二期进阶实测', month: '2026-12', status: '进行中' },
      ],
      stages: ws.stages,
    }
    const mAmbig = matchReviewUploadTarget(ambiguousWs, { fileName: '拉普_V1.mp4' })
    assert.equal(mAmbig.matched, false)
    assert.equal(mAmbig.reason, 'ambiguous_project')
  })

  await t.test('2. Agent 自动上传审片视频：精准落入已有项目对应阶段与递增版本，绝不乱建新项目', async () => {
    const beforeProjectCount = (await get('', cookie)).data.projects.length
    const clipPath1 = join(dir, '拉普-大闹天宫_完整审片_V1.mp4')
    const clipPath2 = join(dir, '拉普-大闹天宫_完整审片_V2.mp4')
    const unmatchedPath = join(dir, '完全不存在的项目成片.mp4')
    const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex')
    await writeFile(clipPath1, fakeMp4)
    await writeFile(clipPath2, fakeMp4)
    await writeFile(unmatchedPath, fakeMp4)

    // 未匹配文件调用 upload_review_video -> 安全中止，项目总数不变
    const badUp = await post('agent.tool', {
      name: 'upload_review_video',
      args: { filePath: unmatchedPath },
    }, cookie)
    assert.equal(badUp.status, 200)
    assert.equal(badUp.data.result.ok, false)
    assert.equal(badUp.data.result.reason, 'no_confident_match')
    assert.equal((await get('', cookie)).data.projects.length, beforeProjectCount)

    // 正常上传第 1 版与第 2 版到「腾讯 LAP 拉普 · 视频初稿」
    const up1 = await post('agent.tool', {
      name: 'upload_review_video',
      args: { filePath: clipPath1 },
    }, cookie)
    assert.equal(up1.status, 200)
    assert.equal(up1.data.result.ok, true)
    assert.equal(up1.data.result.project.id, lapProject.id)
    assert.equal(up1.data.result.stage.kind, '视频初稿')
    assert.equal(up1.data.result.video.version, 1)

    const up2 = await post('agent.tool', {
      name: 'upload_review_video',
      args: { filePath: clipPath2 },
    }, cookie)
    assert.equal(up2.status, 200)
    assert.equal(up2.data.result.ok, true)
    assert.equal(up2.data.result.project.id, lapProject.id)
    assert.equal(up2.data.result.video.version, 2)
    assert.equal((await get('', cookie)).data.projects.length, beforeProjectCount)
  })

  await t.test('3. 时间轴口播解析展示与 Agent 读取批注 + 回标「已修改 / 待修改」闭环', async () => {
    const latestWs = (await get('', cookie)).data
    const fineStage = latestWs.stages.find(s => s.projectId === lapProject.id && s.kind === '视频初稿')
    const latestVideo = fineStage.videos.at(-1)
    assert.equal(latestVideo.version, 2)

    // 导入 SRT 口播字幕，验证解析与时间点命中（含说话刚停 0.8s 内的暂停反应缓冲）
    const srtText = [
      '1',
      '00:00:00,000 --> 00:00:03,200',
      '我用 AI 做了一个大闹天宫的游戏场景',
      '',
      '2',
      '00:00:04,000 --> 00:00:07,500',
      '不用自己手动建哪怕一个模型资产',
      '',
      '3',
      '00:00:07,500 --> 00:00:11,800',
      '直接输入提示词就能生成整套贴图和绑定',
    ].join('\n')

    const parsed = parseTranscriptInput(srtText)
    assert.equal(parsed.length, 3)
    assert.equal(findSpokenSegmentAt(parsed, 1.5)?.text, '我用 AI 做了一个大闹天宫的游戏场景')
    // 03.60s 处于第 1 句刚结束 0.4s 停顿区，应顺畅保留刚才那句口播供一键复制
    assert.equal(findSpokenSegmentAt(parsed, 3.6)?.text, '我用 AI 做了一个大闹天宫的游戏场景')
    assert.equal(findSpokenSegmentAt(parsed, 8.2)?.text, '直接输入提示词就能生成整套贴图和绑定')

    const saveTr = await post('review.saveTranscript', {
      stageId: fineStage.id,
      videoId: latestVideo.id,
      srt: srtText,
    }, cookie)
    assert.equal(saveTr.status, 200)
    assert.equal(saveTr.data.transcript.segments.length, 3)

    // 前端拉取 comments?includeTranscript=1 时一次拿齐批注与口播分段
    const c1Id = randomUUID()
    const c2Id = randomUUID()
    await post('comments.update', {
      operation: 'add',
      stageId: fineStage.id,
      videoId: latestVideo.id,
      id: c1Id,
      time: 1.8,
      text: '开场字幕「大闹天宫」放大一点',
      revision: 0,
    }, cookie)
    await post('comments.update', {
      operation: 'add',
      stageId: fineStage.id,
      videoId: latestVideo.id,
      id: c2Id,
      time: 8.6,
      text: '这里补一个拉普贴图界面特写',
      revision: 1,
    }, cookie)

    const fetched = await get(`?comments=1&includeProposals=1&includeTranscript=1&stage=${fineStage.id}&video=${latestVideo.id}`, cookie)
    assert.equal(fetched.status, 200)
    assert.equal(fetched.data.items.length, 2)
    assert.equal(fetched.data.transcript.status, 'ready')
    assert.equal(fetched.data.transcript.segments.length, 3)

    // Agent 仅凭 projectHint="拉普" 即可读取最新审片版的所有待修改意见及对应口播
    const listed = await post('agent.tool', {
      name: 'list_review_comments',
      args: { projectHint: '拉普', onlyOpen: true },
    }, cookie)
    assert.equal(listed.status, 200)
    assert.equal(listed.data.result.openCount, 2)
    assert.equal(listed.data.result.items[0].spokenLine.text, '我用 AI 做了一个大闹天宫的游戏场景')
    assert.equal(listed.data.result.items[1].spokenLine.text, '直接输入提示词就能生成整套贴图和绑定')

    // Agent 改完第 1 条后调用 set_review_comment_status 将 c1 标为已修改
    const markOne = await post('agent.tool', {
      name: 'set_review_comment_status',
      args: { projectHint: '拉普', commentId: c1Id, resolved: true },
    }, cookie)
    assert.equal(markOne.status, 200)
    assert.equal(markOne.data.result.openCount, 1)
    assert.equal(markOne.data.result.resolvedCount, 1)

    // Agent 全部改完后一键 allOpen: true 标为已修改，并校验工作台 video.openCommentCount 同步归零
    const markAll = await post('agent.tool', {
      name: 'set_review_comment_status',
      args: { stageId: fineStage.id, videoId: latestVideo.id, allOpen: true, resolved: true },
    }, cookie)
    assert.equal(markAll.status, 200)
    assert.equal(markAll.data.result.openCount, 0)
    assert.equal(markAll.data.result.resolvedCount, 2)

    const wsAfter = (await get('', cookie)).data
    const videoAfter = wsAfter.stages.find(s => s.id === fineStage.id).videos.find(v => v.id === latestVideo.id)
    assert.equal(videoAfter.openCommentCount, 0)

    // 支持将某条重新标回「待修改」
    const reopen = await post('agent.tool', {
      name: 'set_review_comment_status',
      args: { stageId: fineStage.id, videoId: latestVideo.id, commentIds: [c2Id], resolved: false },
    }, cookie)
    assert.equal(reopen.status, 200)
    assert.equal(reopen.data.result.openCount, 1)
  })
})
