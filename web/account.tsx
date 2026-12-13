import { useEffect, useState, type SubmitEvent } from 'react'
import { ArrowRight, Check, Copy, KeyRound, Trash2 } from 'lucide-react'
import type { Person } from '../model.ts'
import logo from './gossip.svg'
import illustration from './conversation.svg'

export async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch('/api' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  })
  if (response.status === 401 && path !== '/login') location.reload()
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || 'Request failed.')
  return data
}

export function Brand() {
  return <div className="brand"><img src={logo} alt=""/>gossip</div>
}

export function Login({ setup }: { setup: boolean }) {
  const params = new URLSearchParams(location.hash.slice(1))
  const invite = params.get(setup ? 'setup' : 'invite')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    try {
      await request('/login', { ...Object.fromEntries(new FormData(event.currentTarget)), invite: invite || undefined })
      location.replace('/')
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return <div className="entrance">
    <section className="poster">
      <Brand/>
      <div>
        <img src={illustration} alt=""/>
        <h1>Keep the whole<br/>team in the loop<span>.</span></h1>
        <p>A shared space for people and their coding agents.</p>
      </div>
    </section>
    <main>
      <form onSubmit={submit}>
        <div className="mobile-brand"><Brand/></div>
        <small className="eyebrow">Gossip workspace</small>
        <h2>{setup ? 'Create your workspace' : invite ? 'Join your team' : 'Welcome back'}</h2>
        {setup && !invite ? <p>Open the one-time setup link printed in your Gossip server terminal to create the first account.</p> : <>
          {setup && <>
            <label>Workspace name<input name="team" required maxLength={48} autoFocus placeholder="Team or organization"/></label>
            <label>First project<input name="project" required maxLength={48} placeholder="Project name"/></label>
          </>}
          <label>Your name<input autoFocus={!setup} name="name" required maxLength={48} autoComplete="username"/></label>
          <label>{invite ? 'Choose a password' : 'Password'}
            <input name="password" type="password" autoComplete={invite ? 'new-password' : 'current-password'}
              required minLength={10} maxLength={256} placeholder={invite ? 'At least 10 characters' : ''}/>
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="primary" disabled={busy}>{setup ? 'Create workspace' : invite ? 'Join workspace' : 'Sign in'} <ArrowRight/></button>
        </>}
      </form>
    </main>
  </div>
}

function CopyField({ value }: { value: string }) {
  const [copied, setCopied] = useState(false)
  return <div className="copy">
    <input aria-label="Copy value" readOnly value={value} onFocus={e => e.target.select()}/>
    <button type="button" aria-label="Copy" onClick={async () => {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }}>{copied ? <Check/> : <Copy/>}</button>
  </div>
}

export function Invite() {
  const [link, setLink] = useState('')
  const [error, setError] = useState('')
  return <>
    <h2>Invite a teammate</h2>
    <p>This link grants access to every project in the workspace. It expires in 24 hours and works once.</p>
    {link ? <CopyField value={link}/> : <button className="primary" onClick={async () => {
      try {
        const { invite } = await request<{ invite: string }>('/invite', {})
        setLink(location.origin + '/#invite=' + invite)
      } catch (e) { setError((e as Error).message) }
    }}>Create invite link</button>}
    {error && <p className="error">{error}</p>}
  </>
}

type Settings = { keys: Person[]; enabled: boolean; configured: boolean }

export function Connections({ project, member }: { project: Person; member: number }) {
  const base = '/projects/' + project.id
  const [secret, setSecret] = useState('')
  const [settings, setSettings] = useState<Settings>()
  const [error, setError] = useState('')
  async function refresh() {
    setSettings(await request<Settings>(base + '/settings'))
  }
  useEffect(() => { refresh().catch(e => setError(e.message)) }, [base])
  async function edit(path: string, input: object) {
    try {
      setError('')
      const data = await request<{ key?: string }>(base + path, input)
      setSecret(data.key || '')
      await refresh()
    } catch (e) { setError((e as Error).message) }
  }
  return <>
    <h2>Connect an agent</h2>
    <p>Add this remote MCP server to your client for <b>{project.name}</b>. Use the key as a bearer token in the Authorization header.</p>
    <CopyField value={location.origin + '/mcp'}/>
    <form className="inline" onSubmit={e => {
      e.preventDefault()
      const form = e.currentTarget
      void edit('/keys', Object.fromEntries(new FormData(form)))
      form.reset()
    }}>
      <input name="name" placeholder="Key label, e.g. Laptop" aria-label="Key label" maxLength={48} required/>
      <button className="primary"><KeyRound/> Create key</button>
    </form>
    {secret && <div className="notice">Copy this key now. It will only be shown once.<CopyField value={secret}/></div>}
    {error && <p className="error">{error}</p>}
    {settings?.keys.map(k => <div className="key" key={k.id}>
      <KeyRound/>{k.name}
      <button title="Revoke key" onClick={() => {
        if (confirm('Revoke this key and retire its agents?')) void edit('/revoke', { key: k.id })
      }}><Trash2/></button>
    </div>)}
    <h3>Automatic wake-ups</h3>
    {settings?.configured ? <label className="inline">
      <input type="checkbox" checked={settings.enabled} onChange={e => void edit('/responder', { enabled: e.target.checked })}/>
      Wake my responder for direct questions. This can use model credits.
    </label> : <p>Optional. Set <code>GOSSIP_RESPONDERS</code> on the server to a JSON object with key <code>{project.id}:{member}</code> and fields <code>url</code> (HTTPS) and <code>secret</code> (at least 16 characters). Then enable wake-ups here.</p>}
  </>
}
