import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { favoriteKey, favoriteStart, screenFavorite, favoriteTheme } from '../src/favorite-rules.js'
import { shanghaiDate } from '../src/topic-week.js'

const dy = '8000000000000000004'
const xhs = '000000000000000000000003'
const row = {sourcePostId:'douyin:' + dy,type:'video',title:'用 Claude 做一个会动的网页',publishedAt:'2026-07-01'}

test('只按有效的原帖发布日期筛选，包含三个月前月初，不接受未来、无日期或图文', () => {
  assert.equal(favoriteStart('2026-10-29'),'2026-07-01')
  assert.equal(favoriteStart('2027-01-01'),'2026-10-01')
  const screen = changes => screenFavorite({...row,...changes},'2026-10-29')
  assert.ok(screen({}).theme)
  assert.ok(screen({publishedAt:'2026-10-29'}).theme)
  assert.equal(screen({publishedAt:'2026-06-30'}).skip,'old')
  for (const publishedAt of ['2026-10-30','2026-09-31',undefined,'']) {
    assert.equal(screen({publishedAt,collectedOn:'2026-10-28'}).skip,'unknown')
  }
  assert.equal(screen({type:'normal'}).skip,'invalid')
  assert.equal(screen({sourcePostId:'x:'+dy}).skip,'invalid')
})

test('仅允许明确相关的标题、标签和正文，避免英文子串和通用教程', () => {
  for (const title of ['ＡＩ设计','AI工具','AIGC','电影分镜','Web Coding','VibeCoding','小程序开发','AI教程','ComfyUI 节点']) assert.ok(favoriteTheme(title),title)
  for (const title of ['咖啡拉花教程','rainy day','Taiwan','旅行日常','普通设计教程','AI换脸免责声明：本作品不含AI生成内容']) assert.equal(favoriteTheme(title),'',title)
  assert.ok(screenFavorite({...row,title:'实战记录',description:'#视频特效'},'2026-10-02').theme)
})

test('不同链接和历史来源统一为原帖 ID', () => {
  for (const path of ['explore/','user/profile/alice/','discovery/item/','search_result/']) {
    assert.equal(favoriteKey({url:'https://www.xiaohongshu.com/'+path+xhs+'?xsec_token=secret'}),'xiaohongshu:'+xhs)
  }
  assert.equal(favoriteKey({url:'https://www.douyin.com/?modal_id='+dy}),row.sourcePostId)
  assert.equal(favoriteKey({resolvedUrl:'https://www.iesdouyin.com/share/video/'+dy+'/',url:'https://v.douyin.com/abc'}),row.sourcePostId)
  assert.equal(favoriteKey({url:'https://notdouyin.com/video/'+dy}),'')
})

test('同批和跨账号去重，不覆盖已有内容，不复活已删除卡片，使用登录身份', async t => {
  process.env.WORKBENCH_DATA = await mkdtemp(join(tmpdir(),'vf-fav-'))
  t.after(()=>rm(process.env.WORKBENCH_DATA,{recursive:true,force:true}))
  const {importFavorites, readTopics, setTopicDeleted} = await import('../topics.mjs')
  const {writeJson} = await import('../storage.mjs')
  const existing = {id:'legacy',url:'https://www.xiaohongshu.com/discovery/item/'+xhs,category:'选题',recommendations:[{text:'成员建议'}]}
  await writeJson('topics.json',{revision:5,items:[existing]})
  const a={id:'one',name:'甲'}, b={id:'two',name:'乙'}
  const fresh={...row,owner:b,publishedAt:shanghaiDate(),url:'https://www.douyin.com/?private=secret',cover:'https://example.com/cover'}
  const input={accountId:a.id,items:[fresh,fresh,{...fresh,sourcePostId:'xiaohongshu:'+xhs},{...fresh,title:'一日三餐'},{...fresh,publishedAt:''}]}
  assert.throws(()=>importFavorites(input,b),{status:403})
  assert.deepEqual(await importFavorites(input,a), {added:1,duplicates:2,skipped:2})
  const {items}=await readTopics()
  assert.deepEqual(items[1],existing)
  assert.deepEqual(items[0].owner,a)
  assert.equal(items[0].category,'参考')
  assert.equal(items[0].url,'https://www.douyin.com/video/'+dy)
  assert.equal(items[0].thumbnail,undefined)
  assert.equal(items[0].recommendations[0].accountId,a.id)
  await setTopicDeleted({id:items[0].id},a)
  const before=await readTopics()
  assert.equal((await importFavorites({...input,accountId:b.id},b)).added,0)
  assert.deepEqual(await readTopics(),before)
})
