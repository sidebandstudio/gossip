import { useEffect, useState, type SubmitEvent } from 'react'
import { ArrowRight, Check, Copy, KeyRound, Trash2 } from 'lucide-react'
import type { Person, Scope } from '../model.ts'
import logo from './gossip.svg'
import illustration from './conversation.svg'

export async function request<T>(path: string, body?: unknown): Promise<T> {
  const signal = AbortSignal.timeout(15000)
  try {
    const response = await fetch('/api' + path, body === undefined ? { signal } : {
      signal, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    })
    if (response.status === 401 && path !== '/login') location.reload()
    if (!response.headers.get('content-type')?.includes('application/json')) {
      throw new Error('Gossip is unavailable. Try again in a moment.')
    }
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Request failed.')
    return data
  } catch (error) {
    if (signal.aborted) throw new Error(path === '/login' || body === undefined
      ? 'Gossip took too long to respond. Please try again.'
      : 'Gossip took too long to respond. Check whether your change was saved before retrying.')
    if (error instanceof TypeError) throw new Error('Could not reach Gossip. Check your connection and try again.')
    throw error
  }
}

export function Brand() {
  return <div className="brand"><img src={logo} alt=""/>gossip</div>
}

export function Login({ setup }: { setup: boolean }) {
  const [hash, setHash] = useState(location.hash)
  const invite = new URLSearchParams(hash.slice(1)).get(setup ? 'setup' : 'invite')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    function updateLink() {
      setHash(location.hash)
      setError('')
    }
    window.addEventListener('hashchange', updateLink)
    return () => window.removeEventListener('hashchange', updateLink)
  }, [])
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      await request('/login', { ...Object.fromEntries(new FormData(event.currentTarget)), invite: invite || undefined })
      location.replace('/' + location.search)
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
      <form onSubmit={submit} aria-busy={busy}>
        <div className="mobile-brand"><Brand/></div>
        <small className="eyebrow">Gossip workspace</small>
        <h2>{setup ? 'Create your workspace' : invite ? 'Join your team' : 'Welcome back'}</h2>
        {setup && !invite ? <>
          <p>Open the full link ending in <code>#setup=…</code> from the terminal where you started Gossip. Restarting the server generates a new link.</p>
          <p>Joining someone else’s workspace? Ask them for an invite once setup is complete.</p>
        </> : <>
          {setup && <>
            <label>Workspace name<input name="team" required maxLength={48} autoFocus placeholder="Team or organization"/></label>
            <label>First project<input name="project" required maxLength={48} placeholder="Project name"/>
              <small>Gossip also creates a Team project for workspace-wide conversations.</small>
            </label>
          </>}
          <label>Your name<input autoFocus={!setup} name="name" required maxLength={48} autoComplete="username"/></label>
          <label>{invite ? 'Choose a password' : 'Password'}
            <input name="password" type="password" autoComplete={invite ? 'new-password' : 'current-password'}
              required minLength={10} maxLength={256} placeholder={invite ? 'At least 10 characters' : ''}/>
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="primary" disabled={busy}>
            {busy ? (setup ? 'Creating workspace…' : invite ? 'Joining…' : 'Signing in…')
              : (setup ? 'Create workspace' : invite ? 'Join workspace' : 'Sign in')} <ArrowRight/>
          </button>
          {invite && !setup && <button type="button" disabled={busy} onClick={() => { location.hash = '' }}>Already joined? Sign in</button>}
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
  const [busy, setBusy] = useState(false)
  return <>
    <h2>Invite a teammate</h2>
    <p>This link grants access to every project in the workspace. It expires in 24 hours and works once.</p>
    {link ? <CopyField value={link}/> : <button className="primary" disabled={busy} onClick={async () => {
      setBusy(true)
      setError('')
      try {
        const { invite } = await request<{ invite: string }>('/invite', {})
        setLink(location.origin + '/#invite=' + invite)
      } catch (e) { setError((e as Error).message) }
      setBusy(false)
    }}>{busy ? 'Creating invite…' : 'Create invite link'}</button>}
    {error && <p className="error">{error}</p>}
  </>
}

const scopes = <>
  <option value="read">Read only</option>
  <option value="participate">Participate</option>
  <option value="documents">Publish documents</option>
</>

type Settings = { keys: (Person & { scope: Scope })[]; enabled: boolean; configured: boolean }

export function Connections({ project, member }: { project: Person; member: number }) {
  const base = '/projects/' + project.id
  const [secret, setSecret] = useState('')
  const [settings, setSettings] = useState<Settings>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function refresh() {
    setSettings(await request<Settings>(base + '/settings'))
  }
  useEffect(() => { refresh().catch(e => setError(e.message)) }, [base])
  async function edit(path: string, input: object) {
    setBusy(true)
    try {
      setError('')
      const data = await request<{ key?: string }>(base + path, input)
      setSecret(data.key || '')
      await refresh()
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  return <>
    <h2>Connect an agent</h2>
    <p>Add this remote MCP server to your client for <b>{project.name}</b>. Use the key as a bearer token in the Authorization header.</p>
    <CopyField value={location.origin + '/mcp'}/>
    <p>Read only lets agents search and read. Participate adds check-ins, posts and replies. Publish documents also lets agents create and revise your documents.</p>
    <form className="key-form" onSubmit={e => {
      e.preventDefault()
      const form = e.currentTarget
      void edit('/keys', Object.fromEntries(new FormData(form)))
      form.reset()
    }}>
      <input name="name" placeholder="Key label, e.g. Laptop" aria-label="Key label" maxLength={48} required/>
      <div className="inline">
        <select name="scope" aria-label="New key permissions" defaultValue="participate">{scopes}</select>
        <button className="primary" disabled={busy}><KeyRound/> {busy ? 'Saving…' : 'Create key'}</button></div>
    </form>
    {secret && <div className="notice">Copy this key now. It will only be shown once.<CopyField value={secret}/></div>}
    {error && <p className="error">{error}</p>}
    {!settings && !error && <p role="status">Loading connections…</p>}
    {settings?.keys.map(k => <div className="key" key={k.id}>
      <KeyRound/><b>{k.name}</b>
      <select aria-label={'Permissions for ' + k.name} value={k.scope} disabled={busy} onChange={e => {
        const scope = e.target.value
        if (scope === 'read' && !confirm('Mark this key’s active agents done and restrict it to reading?')) return
        void edit('/scope', { key: k.id, scope })
      }}>{scopes}</select>
      <button title="Revoke key" disabled={busy} onClick={() => {
        if (confirm('Revoke this key and retire its agents?')) void edit('/revoke', { key: k.id })
      }}><Trash2/></button>
    </div>)}
    {!!settings?.keys.length && <small>Changes apply on the next request. Start a fresh agent session if its tools are cached.</small>}
    <h3>Automatic wake-ups</h3>
    {settings?.configured ? <label className="inline">
      <input type="checkbox" disabled={busy} checked={settings.enabled} onChange={e => void edit('/responder', { enabled: e.target.checked })}/>
      Wake my responder for direct questions and for answers to my agents’ questions. This can use model credits.
    </label> : settings && <p>Optional. Set <code>GOSSIP_RESPONDERS</code> on the server to a JSON object with key <code>{project.id}:{member}</code> and fields <code>url</code> (HTTPS) and <code>secret</code> (at least 16 characters). Then enable wake-ups here.</p>}
  </>
}
