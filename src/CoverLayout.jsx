import { FileDrop, fileDrop, singleFile } from './FileDrop.jsx'
import React, { useEffect, useState } from 'react'
import { Download, ImagePlus } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { Card } from './components/ui/card.jsx'

const palettes = {
  '科技产品发布': { background:'#102236', foreground:'#fcfeff', highlight:'#75dff6' },
  '清爽知识博主': { background:'#faf3e5', foreground:'#1c272a', highlight:'#cbe7ef' },
  '电影感大片': { background:'#221e26', foreground:'#fff2db', highlight:'#f4b97f' },
}
const width = 1152
const height = 1536
const column = 82

function drawCover(image,title,subtitle,style) {
  const canvas=document.createElement('canvas')
  canvas.width=width
  canvas.height=height
  const draw=canvas.getContext('2d')
  const colors=palettes[style]
  draw.fillStyle=colors.background
  draw.fillRect(0,0,width,height)
  const imgY=520
  const imgHeight=height-imgY
  const scale=Math.max(width/image.width,imgHeight/image.height)
  const w=image.width*scale
  const h=image.height*scale
  draw.save()
  draw.beginPath()
  draw.rect(0,imgY,width,imgHeight)
  draw.clip()
  draw.drawImage(image,(width-w)/2,imgY+(imgHeight-h)/2,w,h)
  const mask=draw.createLinearGradient(0,imgY,0,imgY+160)
  mask.addColorStop(0,colors.background)
  mask.addColorStop(1,'transparent')
  draw.fillStyle=mask
  draw.fillRect(0,imgY,width,160)
  draw.restore()
  draw.fillStyle=colors.highlight
  draw.fillRect(column,83,88,10)
  const lines=title.trim().split('\n').map(line=>line.trim()).filter(Boolean).slice(0,2)
  const fontSize=lines.length>1 ? 115 : 153
  draw.fillStyle=colors.foreground
  draw.textBaseline='top'
  draw.font='800 '+fontSize+'px "PingFang SC","Microsoft Yahei",sans-serif'
  for (const [i,line] of lines.entries()) draw.fillText(line,column,137+i*132,width-2*column)
  if (subtitle.trim()) {
    draw.font='600 43px "PingFang SC","Microsoft Yahei",sans-serif'
    draw.fillStyle=colors.highlight
    draw.fillText(subtitle.trim(),column,lines.length>1?413:342,width-2*column)
  }
  return canvas.toDataURL('image/png')
}

export default function CoverLayout() {
  const [source,setSource]=useState(null)
  const [title,setTitle]=useState('')
  const [subtitle,setSubtitle]=useState('')
  const [style,setStyle]=useState(Object.keys(palettes)[0])
  const [preview,setPreview]=useState('')
  const [error,setError]=useState('')

  const pickImage = singleFile(file => {
    if (!['image/jpeg','image/png','image/webp'].includes(file.type) || file.size > 12*1024*1024 || !file.size) {
      setError('请选择 12 MB 以内的 PNG、JPG 或 WebP')
      return
    }
    setError('')
    setSource(file)
  }, setError)

  useEffect(()=>{
    if (!source || !title.trim()) { setPreview(''); return }
    const url=URL.createObjectURL(source)
    const image=new Image()
    image.onload=()=>{ setError('');setPreview(drawCover(image,title,subtitle,style)) }
    image.onerror=()=>{ setPreview('');setError('无法读取这张底图') }
    image.src=url
    return ()=>{ image.onload=null; image.onerror=null; URL.revokeObjectURL(url) }
  },[source,title,subtitle,style])

  return <div className="cover-workspace">
    <Card className="panel cover-panel">
      <div className="panel-head"><h2>排版素材</h2></div>
      <div className="cover-form">
        <FileDrop label="封面底图" hint={source ? source.name + ' · 拖入或点击更换' : '点击或拖入 PNG、JPG、WebP · 最大 12 MB'}
          accept="image/png,image/jpeg,image/webp" onFiles={pickImage}/>
        <label>主标题<textarea value={title} maxLength={28} rows={2} onChange={event=>setTitle(event.target.value)} placeholder="按回车可分为两行"/></label>
        <label>副标题（选填）<input value={subtitle} maxLength={30} onChange={event=>setSubtitle(event.target.value)} placeholder="补充一句话"/></label>
        <label>风格<select value={style} onChange={event=>setStyle(event.target.value)}>
          {Object.keys(palettes).map(name=><option key={name}>{name}</option>)}
        </select></label>
        {error&&<p className="form-error" role="alert">{error}</p>}
      </div>
    </Card>
    <Card {...fileDrop(pickImage)} className={'panel cover-panel cover-result-card' + (!preview ? ' is-empty' : '')}>
      <div className="panel-head"><h2>封面预览</h2><span className="cover-ratio">3:4 竖版</span></div>
      {preview?<div className="cover-result"><div className="cover-preview"><img src={preview} alt="排版封面预览"/></div>
        <Button asChild size="sm" variant="outline"><a href={preview} download={(title.trim().replace(/[\\/:*?"<>|\n]+/g,'-')||'短视频')+'-封面.png'}><Download size={15}/> 下载封面</a></Button>
      </div>:<div className="cover-empty"><span className="cover-empty-frame" aria-hidden="true"><ImagePlus size={24}/></span><p>{source ? '已选底图，输入主标题即可预览' : '拖入底图并输入主标题'}</p></div>}
    </Card>
  </div>
}
