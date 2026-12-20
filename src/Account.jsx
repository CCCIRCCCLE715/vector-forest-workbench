import React, { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { createPageStore } from './page-data.js'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, ChevronUp, Copy, History, KeyRound, LogIn, LogOut, ShieldCheck, UserRound, X } from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import { copyPlainText } from './clipboard.js'
import './account.css'

const AccountContext = createContext(null)
export const useAccount = () => useContext(AccountContext)

// 只在当前登录会话中保留上次显示的内容，离开栏目后不保留它的轮询或事件监听。
export function usePageState(key, initial) {
  const { pages } = useAccount()
  const entry = pages(key, initial)
  const value = useSyncExternalStore(entry.subscribe, entry.read)
  function refreshOnShow(load) {
    if (!entry.prepared) load()
    entry.prepared = false
  }
  return [value, entry.write, refreshOnShow]
}

const timestamp = value => new Date(value).toLocaleString('zh-CN', { timeZone:'Asia/Shanghai', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' })

async function accountAction(action, input = {}) {
  const response = await fetch('/api/workbench', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({action,input}) })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '暂时无法完成，请重试')
  return result
}

export function AccountProvider({ children }) {
  const [user, setUser] = useState(undefined)
  const [policy, setPolicy] = useState({ inviteOnly: false, inviteRequired: false })
  const pages = useMemo(createPageStore, [user?.id])
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState('login')
  useEffect(() => {
    fetch('/api/workbench?account=1&policy=1').then(r => r.ok ? r.json() : null).then(res => {
      if (res?.policy) setPolicy(res.policy)
    }).catch(() => {})
  }, [open])
  function openAccount() { setMode(user ? 'profile' : 'login'); setOpen(true) }
  return <AccountContext.Provider value={{user, setUser, openAccount, pages, policy}}>
    {children}
    <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Portal><Dialog.Overlay className="dialog-overlay account-overlay"/><Dialog.Content className={'dialog-content account-dialog'+(['activity','team'].includes(mode)?' account-activity-dialog':'')}>
      <div className="dialog-head"><Dialog.Title>{mode==='activity'?'操作记录':mode==='team'?'团队成员与访问权限':user?'我的账号':mode==='register'?'受邀加入工作台':'登录工作台'}</Dialog.Title><Dialog.Description>{mode==='activity'?'查看团队成员的操作与时间。':mode==='team'?'管理受邀成员、生成邀请码或撤销成员访问权限（撤销后网页与 ORCA 插件立即停止访问）。':user?'所有修改都会记录当前账号。':policy.inviteRequired?'仅限团队受邀成员加入，创建账号需填写团队邀请码。':'使用自己的账号参与团队协作。'}</Dialog.Description></div>
      <Dialog.Close className="icon-button dialog-close" aria-label="关闭账号窗口"><X size={18}/></Dialog.Close>
      {mode==='activity' && user ? <ActivityLog user={user}/>
        : mode==='team' && user ? <TeamAccessPanel currentUser={user} onBack={() => setMode('profile')}/>
        : user ? <Profile user={user} showActivity={()=>setMode('activity')} showTeam={()=>setMode('team')} onSignedOut={()=>{setUser(null);setOpen(false)}}/>
        : <AccountForm key={mode} register={mode==='register'} policy={policy} changeMode={()=>setMode(mode==='register'?'login':'register')} onSignedIn={account=>{setUser(account);setOpen(false)}}/>}
    </Dialog.Content></Dialog.Portal></Dialog.Root>
  </AccountContext.Provider>
}

export function AccountControl({ floating = false }) {
  const { user, openAccount } = useAccount()
  return <div className={'account-control'+(floating?' account-floating':'')}><button className="account-trigger" onClick={openAccount} aria-label={user?'账号与操作记录':'登录账号'}>
    <span className="account-avatar">{user ? user.name.slice(-2) : <UserRound size={18}/>}</span>
    <span className="account-trigger-text"><strong>{user?.name || '登录账号'}</strong><small>{user ? user.username : '参与团队协作'}</small></span>
    {user ? <ChevronUp size={15}/> : <LogIn size={16}/>}
  </button></div>
}

function AccountForm({ register, policy, changeMode, onSignedIn }) {
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  async function submit(event) {
    event.preventDefault()
    const input = Object.fromEntries(new FormData(event.currentTarget))
    setBusy(true);setError('')
    try { const result=await accountAction(register?'account.register':'account.signIn',input);onSignedIn(result.user) }
    catch (failure) { setError(failure.message) }
    finally { setBusy(false) }
  }
  return <form className="account-form" onSubmit={submit}>
    {register && <label>姓名<input name="name" autoComplete="name" placeholder="团队里怎么称呼你" maxLength={40} required/></label>}
    <label>邮箱<input name="email" type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} placeholder="输入邮箱" maxLength={254} required/></label>
    <label>密码<input name="password" type="password" autoComplete={register?'new-password':'current-password'} placeholder={register?'至少 8 位':'输入密码'} minLength={8} maxLength={128} required/></label>
    {register && <label>团队邀请码{policy?.inviteRequired ? '' : '（选填）'}<input name="inviteCode" autoComplete="off" placeholder={policy?.inviteRequired ? '输入管理员提供的邀请码' : '开启邀请制时必填'} maxLength={120} required={Boolean(policy?.inviteRequired)}/></label>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <Button disabled={busy}>{busy?'正在处理…':register?'加入并登录':'登录'}</Button>
    <button className="account-switch" type="button" onClick={changeMode} disabled={busy}>{register?'已有账号？去登录':policy?.inviteRequired?'持有邀请码？创建成员账号':'首次使用？创建账号'}<ArrowUpRight size={13}/></button>
  </form>
}

function Profile({ user, showActivity, showTeam, onSignedOut }) {
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  return <div className="account-profile"><div className="account-profile-person"><span className="account-avatar">{user.name.slice(-2)}</span><div><strong>{user.name}</strong><p>{user.username}</p></div></div>
    <Button variant="outline" onClick={showActivity}><History size={16}/>操作记录</Button>
    <Button variant="outline" onClick={showTeam}><ShieldCheck size={16}/>团队权限与邀请</Button>
    <Button variant="ghost" disabled={busy} onClick={async()=>{setBusy(true);setError('');try {await accountAction('account.signOut');onSignedOut()}catch(failure){setError(failure.message)}finally{setBusy(false)}}}><LogOut size={16}/>{busy?'正在退出…':'退出登录'}</Button>
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>
}

function TeamAccessPanel({ currentUser, onBack }) {
  const [state, setState] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function load() {
    setBusy(true); setError('')
    try {
      const res = await fetch('/api/workbench?teamAccess=1')
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '无法读取团队成员列表')
      setState(data)
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }
  useEffect(() => { load() }, [])

  async function generateInvite() {
    setBusy(true); setError(''); setNotice('')
    try {
      const { invite } = await accountAction('account.createInvite', {})
      await copyPlainText(invite.code).catch(() => {})
      setNotice(`已生成邀请码并复制：${invite.code}`)
      await load()
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }

  async function toggleMember(member) {
    const nextDisabled = !member.disabled
    if (nextDisabled && !confirm(`确定撤销「${member.name}」的团队访问权限？撤销后其已登录网页和已装 ORCA 插件都无法再读取团队数据。`)) return
    setBusy(true); setError(''); setNotice('')
    try {
      await accountAction('account.setAccess', { accountId: member.id, disabled: nextDisabled })
      setNotice(nextDisabled ? `已撤销 ${member.name} 的访问权限` : `已恢复 ${member.name} 的访问权限`)
      await load()
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }

  return <div className="account-activity">
    <div className="account-activity-toolbar">
      <Button size="sm" variant="ghost" onClick={onBack}>← 返回账号</Button>
      {state?.canManage && <Button size="sm" variant="outline" disabled={busy} onClick={generateInvite}><KeyRound size={14}/>生成邀请码</Button>}
    </div>
    {notice && <p className="footage-notice" role="status">{notice}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="account-activity-list">
      {state?.users?.map(member => <article key={member.id} style={{ alignItems: 'center' }}>
        <span className="account-log-icon"><UserRound size={15}/></span>
        <div>
          <p><strong>{member.name}</strong><span>{member.username}</span></p>
          <small>{member.disabled ? '已撤销访问权限' : `有效成员 · ${member.role === 'admin' ? '管理员' : member.role === 'reviewer' ? '审核人' : '成员'}`}</small>
        </div>
        {state.canManage && member.id !== currentUser.id && (
          <Button size="xs" variant={member.disabled ? 'outline' : 'ghost'} disabled={busy} onClick={() => toggleMember(member)}>
            {member.disabled ? '恢复权限' : '撤销权限'}
          </Button>
        )}
      </article>)}
      {state?.invites?.length > 0 && state.invites.map(inv => <article key={inv.id} style={{ alignItems: 'center' }}>
        <span className="account-log-icon"><KeyRound size={14}/></span>
        <div><p><strong>邀请码：{inv.code}</strong></p><small>有效至 {timestamp(inv.expiresAt)}</small></div>
        <Button size="xs" variant="ghost" onClick={() => copyPlainText(inv.code).then(() => setNotice('已复制邀请码'))}><Copy size={12}/>复制</Button>
      </article>)}
    </div>
  </div>
}

function ActivityLog({ user }) {
  const [mine,setMine]=useState(false)
  const [result,setResult]=useState(null)
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  async function load(offset=0, signal) {
    setBusy(true);setError('')
    try {
      const response=await fetch('/api/workbench?activity=1&mine='+(mine?'1':'0')+'&offset='+offset,{signal})
      const next=await response.json()
      if (!response.ok) throw new Error(next.error || '暂时无法读取操作记录')
      setResult(current=>offset ? {...next,items:[...current.items,...next.items]} : next)
    } catch(failure) {if(failure.name!=='AbortError')setError(failure.message)}
    finally {if(!signal?.aborted)setBusy(false)}
  }
  useEffect(()=>{const controller=new AbortController();setResult(null);load(0,controller.signal);return()=>controller.abort()},[mine])
  return <div className="account-activity"><div className="account-activity-toolbar"><div className="tabs"><button aria-pressed={!mine} className={!mine?'active':''} onClick={()=>setMine(false)}>全部成员</button><button aria-pressed={mine} className={mine?'active':''} onClick={()=>setMine(true)}>只看我的</button></div><span>{result?.total ?? '—'} 条</span></div>
    {error && <div role="alert" className="form-error">{error}<Button size="sm" variant="outline" onClick={()=>load()}>重新读取</Button></div>}
    <div className="account-activity-list">{result?.items.map(item=><article key={item.id}><span className="account-log-icon"><History size={15}/></span><div><p><strong>{item.name}</strong><span>{item.username}</span></p><h3>{item.label}</h3>{item.target && <small>{item.target}</small>}</div><time>{timestamp(item.createdAt)}</time></article>)}
      {!result && !error && <p className="account-log-empty">正在读取记录…</p>}{result?.items.length===0 && <p className="account-log-empty">暂无操作记录</p>}
    </div>{result?.nextOffset!=null && <Button variant="outline" disabled={busy} onClick={()=>load(result.nextOffset)}>{busy?'正在读取…':'加载更多'}</Button>}
  </div>
}
