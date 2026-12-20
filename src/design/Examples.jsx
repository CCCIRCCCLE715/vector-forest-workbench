import React,{useState,useEffect} from 'react'
import {Button} from '../components/ui/button.jsx'
import {Badge} from '../components/ui/badge.jsx'
import {Card} from '../components/ui/card.jsx'
import {Field,Input,Textarea,Select,Checkbox,Switch,Tabs,Progress,Alert,EmptyState,Modal,ActionMenu,Tooltip,Skeleton} from '../components/ui/controls.jsx'
import {Check,Plus,Film,LoaderCircle,Inbox,ArrowUpRight,Folder,Play,Clock3,Ellipsis,Copy,Archive,Download} from 'lucide-react'

export function Buttons(){
  const [state,set]=useState('idle')
  useEffect(()=>{
    if(state==='idle')return
    const timer=setTimeout(()=>set(state==='loading'?'done':'idle'),state==='loading'?800:1800)
    return ()=>clearTimeout(timer)
  },[state])
  return <div className="ds-row">
    <Button onClick={()=>set('loading')} disabled={state!=='idle'} aria-live="polite">
      {state==='idle'?<><Plus/>新建项目</>:state==='loading'?<><LoaderCircle className="animate-spin"/>创建中</>:<><Check/>已创建</>}
    </Button>
    <Button variant="outline" onClick={()=>set('idle')}>重置</Button>
    <Button variant="ghost" asChild><a href="#projects">查看项目<ArrowUpRight/></a></Button>
  </div>
}

export function Badges(){
  return <div className="ds-row">
    <Badge><Clock3/>待审核</Badge>
    <Badge variant="secondary">剪辑中</Badge>
    <Badge variant="outline"><Check/>已交付</Badge>
    <Badge variant="destructive">已逾期</Badge>
  </div>
}

export function Fields(){
  const [name,set]=useState('森林影像计划')
  return <div className="ds-stack">
    <Field label="项目名称" error={!name.trim()?'请填写项目名称':undefined}>
      <Input value={name} onChange={e=>set(e.target.value)} placeholder="输入项目名称"/>
    </Field>
    <Field label="修改意见" hint="建议标明时间点，方便剪辑定位。">
      <Textarea placeholder="例如，00:12 提前切入近景"/>
    </Field>
  </div>
}

export function Choices(){
  const [notify,set]=useState(true)
  return <div className="ds-stack">
    <Switch label="接收审片提醒" checked={notify} onCheckedChange={set}/>
    <Checkbox label="只提醒我负责的项目" defaultChecked disabled={!notify}/>
    <Checkbox label="同时提醒项目成员" disabled={!notify}/>
  </div>
}

export function Options(){
  const [stage,set]=useState('粗剪')
  return <Field label="交付阶段" hint={'正在查看'+stage+'版本'}>
    <Select value={stage} onChange={e=>set(e.target.value)}>
      <option>粗剪</option><option>精剪</option><option>定稿</option>
    </Select>
  </Field>
}

export function TabExample(){
  return <Tabs aria-label="版本状态" items={[
    {value:'review',label:'待审核',content:'2 个版本等待确认'},
    {value:'editing',label:'修改中',content:'1 个版本正在修改'},
    {value:'done',label:'已通过',content:'4 个版本已通过'}
  ]}/>
}

export function Upload(){
  const [value,set]=useState(68)
  return <div className="ds-stack">
    <div className="ds-row"><Film/> 森林影像计划.mp4 <span style={{marginLeft:'auto'}}>{value}%</span></div>
    <Progress value={value} aria-label="视频上传进度"/>
    <div className="ds-row"><Button size="xs" variant="outline" onClick={()=>set(value===100?0:Math.min(100,value+16))}>{value===100?'重新演示':'推进上传'}</Button>
    {value===100?'上传完成':'正在上传第 2 版'}</div>
  </div>
}

export function Messages(){
  return <div className="ds-stack">
    <Alert title="版本已更新">打开第 3 版查看最新批注。</Alert>
    <Alert tone="success" title="修改清单已保存"/>
    <Alert tone="warning" title="交付日有冲突">小林当天还有 2 个项目待交付。</Alert>
    <Alert tone="error" title="视频上传中断">请检查网络，再继续上传。</Alert>
  </div>
}

export function Empty(){
  return <EmptyState icon={<Inbox size={25}/>} title="没有待审核的视频"
    action={<Button variant="outline" size="sm" asChild><a href="#projects">查看项目</a></Button>}>
    提交新版本后，视频会显示在这里。
  </EmptyState>
}

export function DialogExample(){
  const [open,setOpen]=useState(false)
  const [sent,setSent]=useState(false)
  return <><Button onClick={()=>setOpen(true)} variant="outline"><Play/>{sent?'再次提审':'提交审核'}</Button>
    {sent&&<span role="status">示例已提交</span>}
    <Modal open={open} onOpenChange={setOpen} title="提交精剪第 2 版？"
      description="确认后，审核人可以看到这版视频和修改记录。"
      footer={<><Button variant="outline" onClick={()=>setOpen(false)}>取消</Button>
        <Button onClick={()=>{setSent(true);setOpen(false)}}>确认提交</Button></>}/>
  </>
}

export function Cards(){
  return <Card><div className="ds-row"><Folder/>森林影像计划<Badge variant="secondary">精剪</Badge></div>
    <p>交付日 12 月 24 日 · 负责人 小林</p>
    <Button variant="outline" size="sm" asChild><a href="#schedule">查看排期<ArrowUpRight/></a></Button>
  </Card>
}

export function Menus(){
  const [status,set]=useState('请选择操作')
  return <div className="ds-stack">
    <div className="ds-row">
      <ActionMenu label="项目操作" trigger={<Button variant="outline">项目操作<Ellipsis/></Button>}
        items={[
          {label:'复制项目',icon:<Copy/>,onSelect:()=>set('已生成项目副本')},
          {label:'下载清单',icon:<Download/>,disabled:true},
          {separator:true},
          {label:'归档项目',icon:<Archive/>,onSelect:()=>set('示例已归档')}
        ]}/>
      <Tooltip label="添加视频版本"><Button aria-label="添加视频版本" size="icon" variant="outline" onClick={()=>set('已添加示例版本')}><Plus/></Button></Tooltip>
    </div>
    <span role="status">{status}</span>
  </div>
}

export function Loading(){
  const [busy,set]=useState(true)
  return <div className="ds-stack">
    <div aria-live="polite">
      {busy?<div role="status" aria-label="正在读取项目" className="ds-stack">
        <Skeleton width="45%" height={20}/><Skeleton/><Skeleton width="70%"/>
      </div>:<Card><strong>森林影像计划</strong><span>精剪第 2 版 · 等待审核</span></Card>}
    </div>
    <Switch label="显示加载状态" checked={busy} onCheckedChange={set}/>
  </div>
}
