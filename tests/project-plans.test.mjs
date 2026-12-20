import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { materialKind } from '../src/project-material.js'

const dir = await mkdtemp(join(tmpdir(), 'workbench-plans-'))
Object.assign(process.env, { WORKBENCH_DATA: dir, VERCEL: '0', WORKBENCH_AI_BASE_URL:'https://text.invalid/v1', WORKBENCH_AI_API_KEY:'test', WORKBENCH_AI_TEXT_MODEL:'test' })
const { planForChange, runPlan, matchTopics, readPlans, finishLocalPlan, parsePlan } = await import('../project-plans.mjs')
const { saveStudioStep } = await import('../studio.mjs')
const { writeJson } = await import('../storage.mjs')
test.after(() => rm(dir, { recursive: true, force: true }))

const script = '画面：俯拍手机和一杯咖啡。口播：我用手机陀螺仪做出了可以拉花的小游戏。'
const reply = JSON.stringify({
  summary: '倾斜手机控制拉花', concepts: [{ title:'手机拉花', firstSight:'倾斜的手机', highlight:'陀螺仪控制拉花', idea:'俯拍两块屏幕上的拉花动作', directions:['perspective'] }],
  titles: ['我把手机变成了拉花壶'], post:'两台手机的拉花游戏',
})
const items = [
  { id: 'coffee', title: '咖啡拉花模拟器', recommendations: [{text:'用陀螺仪交互'}] },
  { id: 'poster', title:'用 AI 排版海报' },
  { id:'removed', title:'陀螺仪咖啡拉花', deletedAt:'2026-12-11' },
]
test('新建项目识别分镜或商单，新建只有项目名时只查库', async t => {
  assert.equal(materialKind('最新脚本.docx'), 'script')
  assert.equal(materialKind('', script), 'script')
  assert.equal(materialKind('品牌 brief', script), 'brief')
  await writeJson('topics.json', {items})
  const project = { id:'a', name:'咖啡拉花' }
  const task = planForChange(project, 'start', 'alice')
  const request = t.mock.method(globalThis, 'fetch', () => { throw new Error('无需调用文字模型') })
  await runPlan(project,task,'alice',false)
  assert.equal(request.mock.callCount(), 0)
  assert.deepEqual((await readPlans(project)).start.matches.map(item=>item.id), ['coffee'])
})

test('只推荐库内有效条目，拒绝虚构、已删除和重复的选题引用', () => {
  const candidates = matchTopics(items, '咖啡拉花带陀螺仪')
  const matches = ['coffee','removed','other','coffee'].map(id=>({id,reason:'互动场景'}))
  const plan = parsePlan(JSON.stringify({summary:'互动咖啡杯', matches}), {kind:'topics',candidates})
  assert.deepEqual(plan.matches.map(item=>item.id), ['coffee'])
})
test('同一稿保存与确认只分析一次，旧稿、其他账号和已完成任务不能回写，成品不变', async () => {
  const project = { id:'b', name:'咖啡', workflow:{steps:{outline:{status:'done'}}, artifacts:{post:'保留'}} }
  const save = (text,confirm) => {
    saveStudioStep({stages:[],members:[]}, project, {key:'script',text,confirm}, ()=>'')
    return planForChange(project,'script','alice')
  }
  const first = save(script,false)
  const prompt = await runPlan(project, first, 'alice', true)
  assert.ok(prompt.prompt.includes(script))
  assert.equal(save(script,true), undefined)
  const second = save(script+'第二期',false)
  await runPlan(project, second, 'alice', true)
  await assert.rejects(finishLocalPlan(project, {...first,reply}, 'alice'), {status:409})
  await assert.rejects(finishLocalPlan(project, {...second,reply}, 'bob'), {status:409})
  await finishLocalPlan(project, {...second,reply}, 'alice')
  await assert.rejects(finishLocalPlan(project, {...second,reply}, 'alice'), {status:409})
  const {script:plan} = await readPlans(project)
  assert.ok(plan.ai)
  assert.equal(plan.concepts[0].firstSight,'倾斜的手机')
  assert.equal(project.workflow.steps.script.status,'draft')
  assert.deepEqual(project.workflow.artifacts,{post:'保留'})
  save('',false)
  assert.equal((await readPlans(project)).script, undefined)
})
test('读取飞书脚本并自动分析，文字接口只请求一轮，不请求图片', async t => {
  Object.assign(process.env,{FEISHU_APP_ID:'test', FEISHU_APP_SECRET:'test'})
  const project = {id:'c', name:'飞书测试', link:'https://test.feishu.cn/docx/abcdefghijk'}
  const task = planForChange(project,'start','alice')
  const calls = []
  t.mock.method(globalThis, 'fetch', async(url,init) => {
    const path = new URL(url).pathname
    calls.push(path)
    if (path.includes('/auth/')) return Response.json({code:0,tenant_access_token:'token'})
    if (path.endsWith('raw_content')) return Response.json({code:0,data:{content:script}})
    if (path.includes('/docx/')) return Response.json({code:0,data:{document:{title:'拉花脚本'}}})
    assert.equal(path, '/v1/chat/completions')
    assert.ok(init.body.includes('拉花'))
    return Response.json({choices:[{message:{content:reply}}]})
  })
  await runPlan(project,task,'alice',false)
  const plan = (await readPlans(project)).start
  assert.equal(plan.script,script)
  assert.equal(plan.ai,true)
  assert.equal(calls.length,4)
  const sync = planForChange(project,'start','alice',true)
  await runPlan(project,sync,'alice',false)
  assert.equal(calls.filter(url=>url.includes('/chat/completions')).length,1)
  assert.ok((await readPlans(project)).start.ai)
})
test('新建时粘贴的脚本可直接同步，未改动的手动同步不会再次调用本机模型', async () => {
  const project = {id:'p',name:'手机拉花',note:script}
  const task = planForChange(project,'start','alice')
  await runPlan(project,task,'alice',true)
  await finishLocalPlan(project,{...task, reply},'alice')
  const sync = planForChange(project,'start','alice',true)
  assert.deepEqual(await runPlan(project,sync,'alice',true),{})
  const plan = (await readPlans(project)).start
  assert.equal(plan.script,script)
  assert.equal(plan.kind,'cover')
  assert.equal(plan.titles.length,1)
})
test('模型出错保留可编辑的脚本摘录，不伪装为 AI 结果，也不自动重试', async t => {
  const project = { id:'d', name:'咖啡', workflow:{steps:{script:{text:script}}} }
  const task = planForChange(project,'script','alice')
  const call = t.mock.method(globalThis,'fetch',async()=>Response.json({},{status:503}))
  await runPlan(project,task,'alice',false)
  const plan = (await readPlans(project)).script
  assert.equal(call.mock.callCount(),1)
  assert.ok(!plan.ai && plan.problem && !plan.pending)
  assert.equal(plan.concepts[0].firstSight,'俯拍手机和一杯咖啡')
})
