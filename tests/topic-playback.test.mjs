import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { playbackPost } from '../src/topic-playback.js'
import { redNoteUrl } from '../src/favorite-rules.js'
import { shanghaiDate } from '../src/topic-week.js'

const id='000000000000000000000005', token='ABC_test-123456=='
test('小红书保留笔记分享参数，移除个人主页和无关参数',()=>{
  const entry = playbackPost('https://www.xiaohongshu.com/user/profile/abc/'+id+'?foo=secret&xsec_token='+token+'&xsec_source=pc_user')
  assert.equal(entry.id,id)
  assert.equal(entry.link,redNoteUrl(id,token))
  assert.equal(new URL(entry.link).searchParams.get('xsec_token'),token)
  assert.equal(playbackPost(redNoteUrl(id)).hasToken,false)
  assert.equal(redNoteUrl(id,'123&redirect=bad'),redNoteUrl(id))
})

test('平台地址只解析精确视频编号，不允许传入任意目标',()=>{
  for (const url of ['https://user:pass@www.xiaohongshu.com/explore/'+id,'file:///etc/passwd','https://evilinstagram.com/reel/abcdefg','https://www.douyin.com.evil.com/video/8000000000000000006','http://localhost:4173/api']) assert.equal(playbackPost(url),undefined)
  assert.equal(playbackPost('https://www.douyin.com/?modal_id=8000000000000000006').link,'https://www.douyin.com/video/8000000000000000006')
  assert.equal(playbackPost('https://www.instagram.com/reel/ExampleVid2/?igsh=xx').id,'ExampleVid2')
  assert.equal(playbackPost('https://x.com/abc/status/8000000000000000007').platform,'x')
  assert.equal(playbackPost('https://www.tiktok.com/@example_author/video/8000000000000000008').id,'8000000000000000008')
})

const script = await readFile(new URL('../macos-app/topic-reader.js',import.meta.url),'utf8')
const reader = runInNewContext(script+'\n;({playbackSources,resolveTopicPage})',{playbackPost,URL})
test('仅选用同平台的视频源，重复地址去重，保留备选',()=>{
  const list=reader.playbackSources({platform:'xiaohongshu'},['http://a.xhscdn.com/v','https://a.xhscdn.com/v','https://b.xhscdn.com/v','https://a.xhscdn.com.evil.org/v','https://video.twimg.com/v','https://a.xhscdn.com@evil.org/v'])
  assert.deepEqual([...list],['https://a.xhscdn.com/v','https://b.xhscdn.com/v'])
})
test('同标题但编号不同的搜索结果不打开也不播放',async()=>{
  const visited=[]
  const page={goto:url=>visited.push(url),waitForFunction:async()=>true,evaluate:async()=>redNoteUrl('000000000000000000000009',token)}
  const result=await reader.resolveTopicPage(page,{url:redNoteUrl(id),title:'原帖',open:true})
  assert.ok(result.error)
  assert.equal(visited.length,1)
  assert.equal(new URL(visited[0]).pathname,'/search_result')
})
test('收藏同步保留分享链接，补齐旧条目时不改顺序、推荐、时间或已有效的链接',async t=>{
  process.env.WORKBENCH_DATA=await mkdtemp(join(tmpdir(),'vf-post-links-'))
  t.after(()=>rm(process.env.WORKBENCH_DATA,{recursive:true,force:true}))
  const {importFavorites,readTopics}=await import('../topics.mjs')
  const actor={id:'one',name:'甲'}
  const insert=items=>importFavorites({accountId:actor.id,items},actor)
  const old={sourcePostId:'xiaohongshu:'+id,type:'video',likes:3200,title:'AI短片',publishedAt:shanghaiDate()}
  const next={...old,sourcePostId:'xiaohongshu:000000000000000000000009',noteToken:token}
  await insert([old,next])
  const {items}=await readTopics()
  assert.equal(new URL(items[1].url).searchParams.get('xsec_token'),token)
  const repair={sourcePostId:old.sourcePostId,noteToken:token,repair:true}
  const result=await insert([repair,{...repair,sourcePostId:next.sourcePostId,noteToken:'changed_token'}])
  assert.equal(result.repaired,1)
  items[0].resolvedUrl=redNoteUrl(id,token)
  assert.deepEqual((await readTopics()).items,items)
})
