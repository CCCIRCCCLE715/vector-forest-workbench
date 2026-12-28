import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shanghaiDate } from '../src/topic-week.js'

test('同步收藏持久保存平台封面，跨批次按原帖日期倒序，手动收录位置不动', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vf-fav-covers-'))
  process.env.WORKBENCH_DATA = dir
  t.after(() => rm(dir, {recursive:true, force:true}))
  const { importFavorites, readTopics, sortImportedFavorites } = await import('../topics.mjs')
  const { favoriteCoverURL, sendTopicThumb, fetchFavoriteCover } = await import('../topic-parser.mjs')
  const http = 'http://sns-webpic-qc.xhscdn.com/abc!nc_n_webp_mw_1'
  const https = http.replace('http:', 'https:')
  assert.equal(favoriteCoverURL(http), https)
  for (const value of ['https://img.xhscdn.com.fake.net/img','https://img.xhscdn.com@fake.net/img','file:///tmp/a','https://127.0.0.1/img']) {
    assert.equal(favoriteCoverURL(value), '')
  }
  const bytes = await readFile(new URL('../public/icon-192.png', import.meta.url))
  const net = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url,https)
    assert.equal(options.redirect,'error')
    assert.equal(options.headers.Referer,'https://www.xiaohongshu.com/')
    return new Response(bytes)
  })
  const actor = { id:'u', name:'甲' }
  const insert = row => importFavorites({accountId:actor.id,items:[row]},actor)
  const recent = {sourcePostId:'xiaohongshu:000000000000000000000003',type:'video',likes:3200,title:'AI设计',publishedAt:shanghaiDate(),cover:http}
  const older = {...recent,sourcePostId:'douyin:8000000000000000004',publishedAt:shanghaiDate(Date.now()-86400000),cover:''}
  assert.equal((await insert(recent)).added,1)
  assert.equal((await insert(older)).added,1)
  assert.equal((await insert(recent)).duplicates,1)
  const {items} = await readTopics()
  assert.deepEqual(items.map(i=>i.sourcePostId),[recent.sourcePostId,older.sourcePostId])
  assert.equal(items[0].thumbnail,https)
  assert.deepEqual(await readFile(join(dir,'topic-thumbs',items[0].id+'.jpg')),bytes)
  let mime,contents
  await sendTopicThumb(items[0],{writeHead(code,headers){mime=headers['Content-Type']},end(body){contents=body}})
  assert.equal(mime,'image/png')
  assert.deepEqual(contents,bytes)
  assert.equal(net.mock.callCount(),1)
  const manual={id:'manual'}, later={...items[0],createdAt:'2099-01-01'}, deleted={...items[1],deletedAt:'2026-01-01'}
  assert.deepEqual(sortImportedFavorites([items[1],manual,items[0],deleted,later]),[later,manual,items[0],deleted,items[1]])
  net.mock.mockImplementation(async()=>new Response('<html>'+'.'.repeat(700)))
  await assert.rejects(fetchFavoriteCover(http),/无效的收藏封面/)
})
