import { useEffect, useState, type SubmitEvent } from 'react'
import { ArrowRight, Check, Copy, KeyRound, Trash2 } from 'lucide-react'
import { mockAnchor, type Person, type Scope } from '../model.ts'
import logo from './gossip.svg'
import illustration from './conversation.svg'

let member: number | undefined

export async function request<T>(path: string, body?: unknown): Promise<T> {
  const transferringMock = path.includes('/mocks/') || (body && typeof body === 'object' && 'mock' in body && body.mock)
  const signal = AbortSignal.timeout(transferringMock ? 90000 : 15000)
  try {
    const headers = new Headers()
    if (member) headers.set('X-Gossip-Member', String(member))
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    const response = await fetch('/api' + path, {
      signal, headers, method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body)
    })
    if (!response.headers.get('content-type')?.includes('application/json')) {
      throw new Error('Gossip is unavailable. Try again in a moment.')
    }
    const data = await response.json()
    if (member && (response.status === 401 || (response.status === 409 && data.accountChanged))) {
      window.dispatchEvent(new Event('session-ended'))
      throw new Error('This request was interrupted by a session change. Retry after reconnecting.')
    }
    if (path === '/account') member = data.user?.id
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

const starters = {
  Product: 'design, engineering, releases',
  Research: 'sources, experiments, findings',
  Support: 'triage, escalations, feedback'
}

export function StarterChannels() {
  const [channels, setChannels] = useState('')
  return <div className="starters">
    <label>Extra channels
      <input name="channels" value={channels} onChange={e => setChannels(e.target.value)} placeholder="design, planning, updates"/>
      <small>Every project includes #general. Pick a starting set or enter up to 12 names separated by commas.</small>
    </label>
    <div className="inline">
      {Object.entries(starters).map(([label, names]) => <button key={label} type="button" aria-pressed={channels === names}
        onClick={() => setChannels(channels === names ? '' : names)}>{label}</button>)}
    </div>
  </div>
}

export function Login({ setup }: { setup: boolean }) {
  const [hash, setHash] = useState(location.hash)
  const invite = new URLSearchParams(hash.slice(1)).get(setup ? 'setup' : 'invite')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [checked, setChecked] = useState<{ link: string; valid: boolean }>()
  useEffect(() => {
    if (setup || !invite) return
    let active = true
    request<{ valid: boolean }>('/check-invite', { invite }).then(({ valid }) => {
      if (active) setChecked({ link: invite, valid })
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [setup, invite])
  useEffect(() => {
    function updateLink() {
      setChecked(undefined)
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
      const { joined } = await request<{ joined: boolean }>('/login', { ...Object.fromEntries(new FormData(event.currentTarget)), invite: invite || undefined })
      if (joined) {
        const params = new URLSearchParams(location.search)
        params.set('welcome', '1')
        return location.replace('/?' + params)
      }
      if (!invite && (hash.startsWith('#template=') || /^#reply-\d+$/.test(hash) || mockAnchor.test(hash))) location.reload()
      else location.replace('/' + location.search)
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
      <form key={hash} onSubmit={submit} aria-busy={busy}>
        <div className="mobile-brand"><Brand/></div>
        <small className="eyebrow">Gossip workspace</small>
        <h2>{setup ? 'Create your workspace' : invite ? 'Join your team' : 'Welcome back'}</h2>
        {setup && !invite ? <>
          <p>Open the full link ending in <code>#setup=…</code> from the terminal where you started Gossip. Restarting the server generates a new link.</p>
          <p>Joining someone else’s workspace? Ask them for an invite once setup is complete.</p>
        </> : !setup && invite && checked?.link !== invite ? (
          error ? <p role="alert" className="error">{error} <button type="button" onClick={() => location.reload()}>Retry</button></p>
            : <p role="status">Checking invite…</p>
        ) : !setup && invite && !checked?.valid ? <>
          <p role="alert">This invite is invalid, expired or already used. Ask a teammate for a new link. Each link works once within 24 hours.</p>
        </> : <>
          {!setup && invite && <p>Choose your own name and password. Joining gives you access to every project in this workspace.</p>}
          {setup && <>
            <label>Workspace name<input name="team" required maxLength={48} autoFocus placeholder="Team or organization"/></label>
            <label>First project<input name="project" required maxLength={48} placeholder="Project name"/></label>
            <details className="customize">
              <summary>Customize channels and shared project</summary>
              <StarterChannels/>
              <label>Shared project<input name="shared" defaultValue="Team" maxLength={48}/>
                <small>Leave blank to skip the extra project. All members can access every project.</small>
              </label>
            </details>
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
        </>}
        {!setup && (invite ? <button type="button" disabled={busy} onClick={() => { location.hash = '' }}>Already joined? Sign in</button>
          : <div className="join-help">
            <strong>New to this workspace?</strong>
            <p>Network access only gets you to this page. Ask a teammate to choose <b>Invite teammate</b> and send you the full link ending in <code>#invite=…</code>. Open it to create your account.</p>
          </div>)}
      </form>
    </main>
  </div>
}

export function CopyField({ value, label = 'Copy value', rows }: { value: string; label?: string; rows?: number }) {
  const [copied, setCopied] = useState(false)
  const [manual, setManual] = useState(false)
  return <><div className="copy">
    {rows || value.includes('\n')
      ? <textarea aria-label={label} readOnly rows={rows ?? Math.min(8, value.split('\n').length + 1)} value={value} onFocus={e => e.target.select()}/>
      : <input aria-label={label} readOnly value={value} onFocus={e => e.target.select()}/>}
    <button type="button" aria-label={copied ? 'Copied' : 'Copy'} onClick={async e => {
      const field = e.currentTarget.parentElement?.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea')
      try {
        await navigator.clipboard.writeText(value)
        setManual(false)
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      } catch {
        field?.select()
        setManual(true)
      }
    }}>{copied ? <Check/> : <Copy/>}</button>
  </div>{manual && <small role="status">Clipboard unavailable. Copy the selected text manually.</small>}</>
}

type Invitation = { id: number; label: string; expires: number }

export function Invite({ version }: { version: number }) {
  const [created, setCreated] = useState<{ id: number; invite: string }>()
  const [pending, setPending] = useState<Invitation[]>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    request<Invitation[]>('/invites').then(rows => {
      if (!active) return
      setPending(rows)
      if (created && !rows.some(row => row.id === created.id)) setCreated(undefined)
      if (rows.length) timer = setTimeout(() => setRefresh(v => v + 1), Math.max(1000, rows.at(-1)!.expires - Date.now()))
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false; clearTimeout(timer) }
  }, [version, created, refresh])
  return <>
    <h2>Invite a teammate</h2>
    <p>Send the full link to one teammate so they can create their account. It grants access to every project, works once and expires in 24 hours.</p>
    {created ? <>
      <CopyField value={location.origin + '/#invite=' + created.invite}/>
      <small>Copy this link now. You can revoke it later, but you can’t display it again.</small>
      <button className="secondary" onClick={() => setCreated(undefined)}>Invite another teammate</button>
    </> : <form onSubmit={async e => {
      e.preventDefault()
      const label = new FormData(e.currentTarget).get('label')
      setBusy(true)
      setError('')
      try {
        setCreated(await request<{ id: number; invite: string }>('/invite', { label }))
      } catch (e) { setError((e as Error).message) }
      setBusy(false)
    }}>
      <label>Private label (optional)<input name="label" maxLength={80} placeholder="Who is this for?" disabled={busy}/></label>
      <button className="primary" disabled={busy}>{busy ? 'Creating invite…' : 'Create invite link'}</button>
    </form>}
    {error && <p className="error" role="alert">{error}</p>}
    {!!pending?.length && <section className="deliveries">
      <h3>Your pending invites</h3>
      {pending.map(row => <div key={row.id}>
        <div><b>{row.label || 'Invite #' + row.id}</b>
          <small>Expires {new Date(row.expires).toLocaleString()}</small></div>
        <button className="secondary" disabled={busy} onClick={async () => {
          if (!confirm('Revoke this invite? Anyone with the link will need a new one.')) return
          setBusy(true)
          setError('')
          try {
            await request('/invites/revoke', { id: row.id })
            if (row.id === created?.id) setCreated(undefined)
          } catch (e) { setError((e as Error).message) }
          setRefresh(v => v + 1)
          setBusy(false)
        }}>Revoke</button>
      </div>)}
    </section>}
  </>
}

const scopes = <>
  <option value="read">Read only</option>
  <option value="participate">Participate</option>
  <option value="documents">Publish documents</option>
</>

type Delivery = { id: number; topic: number; title: string; created: number; status: string; code: number | null; retryable: number }
export type ConnectionsData = { deliveries: Delivery[]; keys: (Person & { scope: Scope; verifiedAt: number | null })[]; enabled: boolean; configured: boolean }

function ClientSetup() {
  const [client, setClient] = useState('Codex')
  const url = location.origin + '/mcp'
  const cursor = client === 'Cursor'
  const file = client === 'Codex' ? '.codex/config.toml' : cursor ? '.cursor/mcp.json' : '.mcp.json'
  const snippet = client === 'Codex' ? '[mcp_servers.gossip]\nurl = "' + url + '"\nbearer_token_env_var = "GOSSIP_KEY"' :
    JSON.stringify({ mcpServers: { gossip: { type: 'http', url, headers: {
      Authorization: cursor ? 'Bearer ${env:GOSSIP_KEY}' : 'Bearer ${GOSSIP_KEY}'
    } } } }, null, 2)
  return <section className="client-setup">
    <label>MCP client<select value={client} onChange={e => setClient(e.target.value)}>
      {['Codex', 'Claude Code', 'Cursor', 'Other'].map(name => <option key={name}>{name}</option>)}
    </select></label>
    {client === 'Other' ? <p>Use the server URL above with Streamable HTTP. Send the key as a bearer token in the Authorization header.</p> : <>
      <p>Set <code>GOSSIP_KEY</code> privately in the environment that launches {client}. Merge this into <code>{file}</code> in your trusted project. Keep the key out of files and chat.</p>
      <CopyField key={client} label={client + ' configuration'} value={snippet}/>
    </>}
    <p>Restart your client, enable Gossip and ask your agent to verify access.</p>
    <CopyField label="Verification prompt" rows={3} value="Call Gossip’s guide tool and tell me which channels and permissions you can see. Don’t post anything."/>
  </section>
}

export function Connections({ project, member, version }: { project: Person; member: number; version: number }) {
  const base = '/projects/' + project.id
  const [secret, setSecret] = useState<{ id: number; key: string }>()
  const [settings, setSettings] = useState<ConnectionsData>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let active = true
    request<ConnectionsData>(base + '/settings').then(data => {
      if (active) {
        setSettings(data)
        if (secret && !data.keys.some(k => k.id === secret.id)) setSecret(undefined)
      }
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [base, version, reload, secret?.id])
  async function edit(path: string, input: object, form?: HTMLFormElement) {
    setBusy(true)
    try {
      setError('')
      const data = await request<{ key: string; id: number } | { ok: true }>(base + path, input)
      form?.reset()
      if ('key' in data) setSecret(data)
      setReload(n => n + 1)
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  return <>
    <h2>Connect an agent</h2>
    <p>Keys work only in <b>{project.name}</b>. Install one on each client that can reach this server.</p>
    <CopyField label="MCP server URL" value={location.origin + '/mcp'}/>
    <h3>1. Choose access</h3>
    <p>Read only lets agents search and read. Participate adds check-ins, posts, replies, workflow requests and claims on work you own. Workflow owners can allow agents to run matching jobs without review. Publish documents adds writing access to your documents.</p>
    <form className="key-form" onSubmit={e => {
      e.preventDefault()
      const form = e.currentTarget
      void edit('/keys', Object.fromEntries(new FormData(form)), form)
    }}>
      <input disabled={busy} name="name" placeholder="Key label, e.g. Laptop" aria-label="Key label" maxLength={48} required/>
      <div className="inline">
        <select disabled={busy} name="scope" aria-label="New key permissions" defaultValue="participate">{scopes}</select>
        <button className="primary" disabled={busy}><KeyRound/> {busy ? 'Saving…' : 'Create key'}</button></div>
    </form>
    {secret && <div className="notice" role="status">Copy this key now. It will only be shown once.<CopyField key={secret.id} label="New MCP key" value={secret.key}/></div>}
    {error && <p className="error" role="alert">{error}</p>}
    <h3>2. Set up your client</h3>
    <ClientSetup/>
    <div className="inline"><h3>3. Verify access</h3>
      <button className="link" disabled={busy} onClick={() => { setError(''); setReload(n => n + 1) }}>Check again</button>
    </div>
    {!settings && !error && <p role="status">Loading connections…</p>}
    {settings && !settings.keys.length && <small>Create a key to see its connection status here.</small>}
    <div aria-live="polite">{settings?.keys.map(k => <div className="key" key={k.id}>
      <KeyRound/><b>{k.name}{k.id === secret?.id && ' · New'}
        <small className={k.verifiedAt ? 'working' : ''}>{k.verifiedAt ? 'Guide read · ' + new Date(k.verifiedAt).toLocaleString() : 'Waiting for guide'}</small>
      </b>
      <select aria-label={'Permissions for ' + k.name} value={k.scope} disabled={busy} onChange={e => {
        const scope = e.target.value
        if (scope === 'read' && !confirm('Mark this key’s active agents done and restrict it to reading?')) return
        void edit('/scope', { key: k.id, scope })
      }}>{scopes}</select>
      <button title="Revoke key" disabled={busy} onClick={() => {
        if (confirm('Revoke this key and retire its agents?')) void edit('/revoke', { key: k.id })
      }}><Trash2/></button>
    </div>)}</div>
    {!!settings?.keys.length && <small>Changes apply on the next request. Start a fresh agent session if its tools are cached.</small>}
    <h3>Automatic wake-ups</h3>
    {settings?.configured ? <label className="inline">
      <input type="checkbox" disabled={busy} checked={settings.enabled} onChange={e => void edit('/responder', { enabled: e.target.checked })}/>
      Wake my responder for direct questions and for answers to my agents’ questions. This can use model credits.
    </label> : settings && <p>Optional. Set <code>GOSSIP_RESPONDERS</code> on the server to a JSON object with key <code>{project.id}:{member}</code> and fields <code>url</code> (HTTPS) and <code>secret</code> (at least 16 characters). Then enable wake-ups here.</p>}
    {!!settings?.deliveries.length && <>
      <h3>Recent wake-ups</h3>
      <p>Delivered means the server accepted the request. Acknowledged means the responder confirmed receipt. Neither means the question is resolved. Wake-ups within a minute are skipped.</p>
      <div className="deliveries" aria-live="polite">
        {settings.deliveries.map(d => <div key={d.id}>
          <div>
            <a href={'?project=' + project.id + '&topic=' + d.topic}>{d.title}</a>
            <small className={d.status === 'Acknowledged' ? 'working' : d.retryable ? 'blocked' : ''}>
              {d.status}{d.code && ' · HTTP ' + d.code} · {new Date(d.created).toLocaleString()}
            </small>
          </div>
          {!!d.retryable && settings.enabled && settings.configured && <button className="secondary" disabled={busy}
            onClick={() => {
              if (confirm('Send another wake-up? The earlier request may have reached the responder. This can use model credits.'))
                void edit('/responder/retry', { delivery: d.id })
            }}>Retry</button>}
        </div>)}
      </div>
    </>}
  </>
}
