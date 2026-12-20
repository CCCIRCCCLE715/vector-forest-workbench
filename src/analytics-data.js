import { addDays, dayNumber, todayDate } from './model.js'

export const platforms = [
  { id:'xhs', name:'小红书', color:'var(--chart-1)', source:'https://creator.xiaohongshu.com/statistics/account/v2?source=official' },
  { id:'douyin', name:'抖音', color:'var(--chart-3)' },
  { id:'bilibili', name:'B 站', color:'var(--chart-2)' },
  { id:'channels', name:'视频号', color:'var(--chart-4)' },
]

export const metrics = [
  { id:'views', label:'观看 / 阅读', short:'观看', description:'各平台后台上报的观看或阅读次数之和，未跨平台去重。' },
  { id:'impressions', label:'曝光次数', short:'曝光', description:'内容展示次数，仅汇入上报了曝光的账号。' },
  { id:'engagement', label:'互动次数', short:'互动', description:'点赞、评论、收藏和分享的合计。四项齐全时才计入。' },
  { id:'netFollowers', label:'净增粉丝', short:'净增粉', description:'采用各后台提供的净增粉丝，未跨平台去重。' },
  { id:'published', label:'发布作品', short:'发布', description:'统计期内各账号的发布次数，同一作品在不同平台分别计数。' },
]

const number = new Intl.NumberFormat('zh-CN')
const fraction = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1})
export const exactNumber = value => Number.isFinite(value) ? number.format(value) : '—'
export const metricNumber = value => {
  if (!Number.isFinite(value)) return '—'
  if (Math.abs(value)>=100000000) return fraction.format(value/100000000)+' 亿'
  if (Math.abs(value)>=10000) return fraction.format(value/10000)+' 万'
  return number.format(value)
}
export const formatDay = date => date ? date.slice(5).replace('-','/') : '—'
export const dateWithin = (date,range) => date >= range.from && date <= range.to
export const addSeparate = numbers => {
  const known=numbers.filter(Number.isFinite)
  return known.length ? known.reduce((sum,n)=>sum+n,0) : null
}
export const contentEngagement = item => [item.likes,item.comments,item.saves,item.shares].every(Number.isFinite)
  ? item.likes+item.comments+item.saves+item.shares : null

export const sourceState = (snapshot,platform) => snapshot.accounts.some(account=>account.platform===platform) ? '已读取快照' : '待接入'
export const emptySnapshot = { kind:'empty', date:null, end:null, accounts:[], daily:[], summaries:[], contents:[] }
export const makeRange = (days,end) => ({ from:addDays(end,-days+1),to:end })
export function previousRange(range) {
  const span=dayNumber(range.to)-dayNumber(range.from)+1
  return { from:addDays(range.from,-span),to:addDays(range.to,-span) }
}

export function accountValues(snapshot,id,range) {
  const exact=snapshot.summaries.find(row=>row.accountId===id&&row.from===range.from&&row.to===range.to)
  if (exact) return exact
  const daily=new Map(snapshot.daily.filter(row=>row.accountId===id&&dateWithin(row.day,range)).map(row=>[row.day,row.values]))
  const length=dayNumber(range.to)-dayNumber(range.from)+1
  const values=Object.fromEntries(metrics.map(({id:key})=>{
    const parts=[...daily.values()].map(row=>row[key])
    return [key,parts.length===length && parts.every(Number.isFinite) ? addSeparate(parts) : null]
  }))
  return { values, comparisons:{}, approximate:[] }
}

export function metricSummary(snapshot,accounts,range) {
  const source=accounts.map(account=>({ account,...accountValues(snapshot,account.id,range),before:accountValues(snapshot,account.id,previousRange(range)) }))
  return Object.fromEntries(metrics.map(({id})=>{
    const rows=source.filter(item=>Number.isFinite(item.values[id]))
    const value=addSeparate(rows.map(item=>item.values[id]))
    const compareFrom=rows.every(item=>Number.isFinite(item.before.values[id])) ? addSeparate(rows.map(item=>item.before.values[id])) : null
    const comparison=rows.length===1 && Number.isFinite(rows[0].comparisons[id]) ? rows[0].comparisons[id] :
      Number.isFinite(compareFrom)&&compareFrom!==0 ? (value-compareFrom)/Math.abs(compareFrom)*100 : null
    return [id,{value,comparison,coverage:rows.length,approximate:rows.some(row=>row.approximate.includes(id))}]
  }))
}

export function dailyPoints(snapshot,accounts,range,metric) {
  const selected=new Set(accounts.map(account=>account.id))
  const reporting=new Set()
  const grouped=new Map()
  for (const row of snapshot.daily) {
    if (!selected.has(row.accountId)||!dateWithin(row.day,range)||!Number.isFinite(row.values[metric])) continue
    reporting.add(row.accountId)
    const values=grouped.get(row.day)||new Map()
    values.set(row.accountId,row.values[metric])
    grouped.set(row.day,values)
  }
  if (grouped.size===0) return []
  const size=dayNumber(range.to)-dayNumber(range.from)+1
  return Array.from({length:size},(_,index)=>{
    const day=addDays(range.from,index)
    const values=grouped.get(day)
    return { day,value:values?.size===reporting.size ? addSeparate([...values.values()]) : null}
  })
}

export function makeSample(end=addDays(todayDate(),-1)) {
  const accountList=[
    { id:'demo-xhs',platform:'xhs',name:'示例创作账号',followers:128400,weight:1,details:{coverCtr:6.8,averageWatch:34,completion:5.7,profileVisitors:22470} },
    { id:'demo-douyin',platform:'douyin',name:'示例视频账号',followers:118500,weight:0.86,details:{averageWatch:24,completion:11.3} },
    { id:'demo-bilibili',platform:'bilibili',name:'示例教程账号',followers:64200,weight:0.61,details:{averageWatch:94,completion:24.2} },
    { id:'demo-channels',platform:'channels',name:'示例分享账号',followers:38200,weight:0.41,details:{averageWatch:27} },
  ]
  const titles=['从草稿到一支完整短片','把随手拍变成一张杂志封面','一个能复用的个人网站','有参考图以后，镜头会更稳吗','新手也能看懂的动态排版','同一个脚本做三种开头','把电脑里的素材整理成作品集','给一段 15 秒视频重新配色']
  const contents=accountList.flatMap((account,i)=>titles.map((title,j)=>{
    const views=Math.round((18500+(titles.length-j)*9900+(j*1913+i*1157)%25000)*account.weight)
    return {
      id:account.id+'-'+j,accountId:account.id,title,
      published:addDays(end,-j*3-i%2),type:j%5===3?'图文':'视频',views,
      impressions:Math.round(views*2.4), likes:Math.round(views*0.052),comments:Math.round(views*0.005),
      saves:Math.round(views*0.037),shares:Math.round(views*0.014),
      gained:Math.round(views*0.006),coverCtr:i===0?Number((4.4+j*0.47).toFixed(1)):null,averageWatch:j%5===3?null:22+j*3,
    }
  }))
  const daily=accountList.flatMap((account,index)=>Array.from({length:90},(_,i)=>{
    const day=addDays(end,i-89)
    const wave=(1+Math.sin(i*0.43+index))/2
    const beat=(i*37+index*17)%19/19
    const published=contents.filter(item=>item.accountId===account.id&&item.published===day).length
    const views=Math.round((4860+6500*wave+4000*beat+i*71+published*4300)*account.weight)
    return {day,accountId:account.id,values:{views,impressions:Math.round(views*(2.1+wave*0.5)),engagement:Math.round(views*(0.043+beat*0.041)),netFollowers:Math.round(views*(0.004+0.003*wave)),published}}
  }))
  return {kind:'sample',date:end,end,accounts:accountList,daily,summaries:[],contents}
}
