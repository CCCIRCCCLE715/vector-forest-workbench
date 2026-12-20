import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCover } from '../src/cover-agent.js'

const dir=await mkdtemp(join(tmpdir(),'cover-codex-'))
Object.assign(process.env,{WORKBENCH_DATA:dir,VERCEL:'0',OSS_BUCKET:''})
const {saveCodexCover,finalizeCover,listCoverHistory}=await import('../cover.mjs')
const actor={id:'designer',name:'编辑'}
const image='data:image/jpeg;base64,'+(await readFile(new URL('../public/cover-faces/portrait.jpg',import.meta.url))).toString('base64')
const job={actorId:actor.id,jobId:'a'.repeat(32),projectId:'A',image,ratio:'3:4'}
test.after(()=>rm(dir,{recursive:true,force:true}))

test('同一任务重复补存只落一份原图，确认定稿后逐张补存横版',async()=>{
  await assert.rejects(saveCodexCover({...job,image:'data:image/jpeg;base64,YWJj'},actor),{status:422})
  await assert.rejects(saveCodexCover(job,{id:'other'}),{status:409})
  const [a,b]=await Promise.all([saveCodexCover(job,actor),saveCodexCover(job,actor)])
  assert.equal(a.id,b.id)
  assert.equal((await readdir(join(dir,'cover-images'))).length,1)
  assert.equal((await listCoverHistory('project:A')).length,1)
  const horizontal={...job,id:a.id,sourceUrl:a.imageUrl,ratio:'16:9',jobId:'b'.repeat(32)}
  await assert.rejects(saveCodexCover(horizontal,actor),{status:409})
  await finalizeCover(a)
  const variant=await saveCodexCover(horizontal,actor)
  assert.deepEqual(await saveCodexCover(horizontal,actor),variant)
  assert.equal((await readdir(join(dir,'cover-images'))).length,2)
  assert.equal(variant.imageUrl,a.imageUrl)
})

test('保存回执丢失自动补存，限额或取消绝不重发生图，诊断不含素材',async t=>{
  const reports=[],jobs=[]
  let count=0
  const bridge={postMessage:async()=>[{image},{code:'quota'},{code:'cancel'}][count++]}
  globalThis.window={webkit:{messageHandlers:{coverCodex:bridge}},dispatchEvent:()=>{}}
  t.after(()=>{delete globalThis.window})
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    const input=JSON.parse(opts.body)
    if(input.action==='agent.recordRun'){
      reports.push(input.input)
      return Response.json({})
    }
    jobs.push(input.jobId)
    const record=await saveCodexCover(input,actor)
    if(jobs.length===1)throw new Error('network')
    return Response.json(record)
  })
  const invoke=()=>runCover({actorId:actor.id,ratio:'3:4',prompt:'不应上报',reference:async()=>image,metadata:{titles:[],post:'不应上报'},status:()=>{}})
  assert.ok((await invoke()).item.imageUrl)
  assert.equal(count,1)
  assert.equal(jobs.length,2)
  assert.equal(jobs[0],jobs[1])
  await assert.rejects(invoke(),/额度/)
  assert.equal((await invoke()).cancelled,true)
  assert.equal(count,3)
  assert.equal(reports.length,2)
  assert.doesNotMatch(JSON.stringify(reports),/不应上报|base64/)
})
