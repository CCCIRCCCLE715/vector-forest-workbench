import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'

const dir = await mkdtemp(join(tmpdir(),'review-play-'))
test.after(() => rm(dir,{recursive:true,force:true}))
Object.assign(process.env,{WORKBENCH_DATA:dir,VERCEL:'0'})
const {sendVideo,removeVideoFiles} = await import('../review.mjs')
const stage = {id:'s',kind:'口播粗剪',videos:[{id:'v',extension:'mp4'}]}
const data = {stages:[stage]}
const folder = join(dir,'review-videos/s')
await mkdir(folder,{recursive:true})
await writeFile(join(folder,'v.mp4'),'original-file')
await writeFile(join(folder,'v.play.mp4'),'0123456789')

async function get(quality,headers={},method='GET',source=data) {
  const query = new URLSearchParams({stage:'s',video:'v'})
  if (quality) query.set('quality',quality)
  const chunks = []
  const res = new Writable({write(chunk,_,done) { chunks.push(chunk); done() }})
  res.writeHead = (status,headers) => Object.assign(res,{status,headers})
  await sendVideo(source,{method,headers},res,query)
  return {status:res.status,headers:res.headers,body:Buffer.concat(chunks).toString()}
}

test('流畅版与原片独立，浏览器探测、定位和尾部读取按实际播放文件计数', async()=>{
  assert.equal((await get()).body,'0123456789')
  const raw = await get('original')
  assert.equal(raw.body,'original-file')
  const head = await get('smooth',{},'HEAD')
  assert.equal(head.body,'')
  assert.equal(head.headers['Content-Length'],10)
  assert.notEqual(head.headers.ETag,raw.headers.ETag)
  for (const [range,body] of [['0-1','01'],['4-6','456'],['8-','89'],['-3','789'],['9-99','9']]) {
    const result=await get('smooth',{range:'bytes='+range})
    assert.equal(result.status,206)
    assert.equal(result.body,body)
    assert.equal(result.headers['Content-Length'],body.length)
    assert.match(result.headers['Content-Range'],/\/10$/)
  }
  for (const range of ['10-','8-2','-0','-']) assert.equal((await get('smooth',{range:'bytes='+range})).status,416)
})

test('缓存复用前再次验证访问权限，不混合不同画质的片段',async()=>{
  const {headers} = await get('smooth')
  assert.equal(headers['Cache-Control'],'private, no-cache')
  const cached = {'if-none-match':headers.ETag}
  assert.equal((await get('smooth',cached)).status,304)
  assert.equal((await get('original',cached)).status,200)
  assert.equal((await get('smooth',{'if-range':headers.ETag,range:'bytes=1-2'})).status,206)
  assert.equal((await get('original',{'if-range':headers.ETag,range:'bytes=1-2'})).body,'original-file')
  await assert.rejects(get('smooth',cached,'GET',{stages:[]}),{status:404})
  await removeVideoFiles(stage.id,stage.videos[0])
  await assert.rejects(get('smooth'),{code:'ENOENT'})
})
