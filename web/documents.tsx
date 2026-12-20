import { lazy, Suspense, useEffect, useState, type ComponentType } from 'react'
import { ChevronRight, Download, History } from 'lucide-react'
import { agentLead, authorLabel, skillVersion, type Guide, type GuideSettings, type LinkPreviews, type Person } from '../model.ts'
import skill from '../skills/gossip/SKILL.md?raw'
import type { Reader } from './markdown.tsx'
import { useDraft } from './draft.ts'
import { request } from './account.tsx'

const Markdown = lazy(() => import('./markdown.tsx'))
// If the Markdown chunk fails to load, posts and previews stay as their raw text instead of taking the feed down.
type Content = { body: string; previews?: LinkPreviews }
type Body = ComponentType<Content>
const loading = <span className="copy-loading" aria-busy="true"/>
const RawPost: Body = ({ body }) => <p className="pending">{body}</p>
const RawPreview: Body = ({ body }) => body
const Post = lazy<Body>(() => import('./markdown.tsx').then(m => ({ default: m.Post }), () => ({ default: RawPost })))
const Preview = lazy<Body>(() => import('./markdown.tsx').then(m => ({ default: m.Preview }), () => ({ default: RawPreview })))

export function DocumentBody(props: Reader) {
  return <Suspense fallback={<p>Loading Markdown…</p>}><Markdown {...props}/></Suspense>
}

export function PostBody({ agent, body, previews, toAgent }: Content & { agent?: number | null; toAgent?: boolean }) {
  const lead = agent && agentLead(body)
  if (!lead) return <Suspense fallback={loading}><Post body={body} previews={previews}/></Suspense>
  const rest = body.slice(lead.line.length).trimStart()
  const first = <span className={lead.person && !toAgent ? 'ask-line' : 'fyi-line'}>{toAgent && lead.ask || lead.line}</span>
  if (!rest) return first
  return <details className="agent-context">
    <summary><ChevronRight/>{first}</summary>
    <Suspense fallback={loading}><Post body={rest} previews={previews}/></Suspense>
  </details>
}

export function PostPreview({ body, agent, toAgent }: { body: string; agent?: number | null; toAgent?: boolean }) {
  const lead = agent ? agentLead(body) : undefined
  const line = toAgent && lead?.ask || lead?.line
  return <Suspense fallback={loading}><Preview body={line ?? body}/></Suspense>
}

type Edit = { version: number; base: number; body: string; settings?: GuideSettings }

export function Editor({ path, member, members, agents, channels, topic, close }: {
  path: string; member: number; members: Person[]; agents: Person[]; channels: string[]; topic?: number; close: () => void
}) {
  const [data, setData] = useState<Guide>()
  const [saved, save, clear, sending, setSending, temporary] = useDraft<Edit | undefined>(member + path + '/edit', undefined)
  const editing = saved && saved.version === data?.version
  const draft = editing ? saved.body : data?.body ?? ''
  const settings = editing ? saved.settings : data?.settings
  const [channel, setChannel] = useState('')
  const selected = channel || channels[0]
  const [loading, setLoading] = useState(false)
  const busy = loading || sending
  const [error, setError] = useState('')
  const [comparison, setComparison] = useState<{ from: number; to: number; changes: import('diff').Change[] }>()
  async function compare() {
    if (!data) return
    setLoading(true)
    setError('')
    try {
      const other = data.version === current ? current - 1 : current
      const [{ diffLines }, revision] = await Promise.all([import('diff'), request<Guide>(path + '?version=' + other)])
      const [from, to] = other < data.version ? [revision, data] : [data, revision]
      const changes = diffLines(from.body, to.body, { timeout: 150, maxEditLength: 3000 })
      if (changes) setComparison({ from: from.version, to: to.version, changes })
      else setError('Too many changes for an inline comparison. Use the revision menu to read each version.')
    } catch (e) { setError((e as Error).message) }
    setLoading(false)
  }
  async function load(version?: number) {
    setLoading(true)
    setError('')
    try {
      const value = await request<Guide>(path + (version ? '?version=' + version : ''))
      setComparison(undefined)
      setData(version === 0 ? { ...value, version: 0, body: '', settings: { reporting: 'milestones', notes: {} } } : value)
    } catch (e) { setError((e as Error).message) }
    setLoading(false)
  }
  useEffect(() => { void load() }, [path])
  const current = data?.history[0]?.version ?? 0
  const stale = !!saved && saved.base !== current
  const locked = busy || (!!saved && !editing)
  function update(body: string, next = settings) {
    if (body === data!.body && JSON.stringify(next) === JSON.stringify(data!.settings)) clear()
    else save({ version: data!.version, base: saved?.base ?? current, body, settings: next })
  }
  return <>
    <h2>{topic ? 'Edit document' : 'Agent guide'}</h2>
    {!topic && <>
      <p>Everyone in the workspace can publish. Agents get this project’s latest version when they call <code>guide</code> at the start of shared work.</p>
      <details className="install">
        <summary>Skill v{skillVersion} · Install and check team access</summary>
        <p>Connect Gossip MCP, then save this file as <code>gossip/SKILL.md</code> in your agent’s skills folder. Ask your agent to fetch the guide to verify setup. Guide edits need no reinstall.</p>
        <a className="download" download="SKILL.md" href={'data:text/markdown;charset=utf-8,' + encodeURIComponent(skill)}><Download/>Download skill</a>
        <h3>Last guide fetch</h3>
        <p>Each row shows the most recent request from an active key. Skill versions are reported by agents.</p>
        {members.map(m => {
          const read = data?.reads?.find(r => r.member === m.id)
          return <div className="fetch" key={m.id}><b>{m.name}</b>
            <small>{read ? <>Guide v{read.version}{read.version < current && ' · refresh needed'} · {read.skill ? 'skill v' + read.skill : 'skill unknown'}
              <br/>{new Date(read.fetched).toLocaleString()}</> : 'No fetch recorded'}</small>
          </div>
        })}
      </details>
    </>}
    {data && <>
      {data.history.length > 0 && <label className="inline"><History/>
        <select aria-label="Revision" value={data.version} disabled={busy} onChange={e => {
          void load(Number(e.target.value))
        }}>
          {data.version === 0 && <option value={0}>Before first publication</option>}
          {data.history.map(r => <option key={r.version} value={r.version}>
            v{r.version}{r.version === current ? ' (current)' : ''} · {authorLabel({ members, agents }, r)} · {new Date(r.created).toLocaleString()}
          </option>)}
        </select>
      </label>}
      {saved && <div className="edit-draft">
        <small>{temporary ? 'Draft held in memory · keep this tab open' : 'Draft saved in this tab'} · v{saved.version}</small>
        {stale && <p>A newer version was published. Compare it with your starting version before using your draft.</p>}
        <div className="inline">
          {!editing && <button className="secondary" disabled={busy} onClick={() => void load(saved.version)}>Return to draft</button>}
          {editing && stale && <button className="secondary" disabled={busy} onClick={() => {
            if (confirm('Use your draft as the next version? Review your changes before publishing.')) save({ ...saved, base: current })
          }}>Keep my changes</button>}
          <button disabled={busy} onClick={() => { if (confirm('Discard unpublished edits?')) clear() }}>Discard draft</button>
        </div>
      </div>}
      {(current > 1 || data.version < current) && <button className="secondary" disabled={busy} aria-expanded={!!comparison}
        onClick={() => comparison ? setComparison(undefined) : void compare()}>
        {comparison ? 'Hide comparison' : 'Compare with v' + (data.version === current ? current - 1 : current)}
      </button>}
      {comparison && <section className="comparison">
        <b>Published text · v{comparison.from} → v{comparison.to}</b>
        {!comparison.changes.some(c => c.added || c.removed) ? <p>No text changes.</p> :
          <pre tabIndex={0}>{comparison.changes.map((change, i) => {
            if (change.added) return <ins key={i}>{change.value}</ins>
            if (change.removed) return <del key={i}>{change.value}</del>
            const lines = change.value.split('\n')
            return lines.length > 8 ? lines.slice(0, 3).join('\n') + '\n… ' + (lines.length - 6) + ' unchanged lines …\n' + lines.slice(-3).join('\n') : change.value
          })}</pre>}
      </section>}
      <form onSubmit={async e => {
        e.preventDefault()
        if (locked || stale) return
        const form = e.currentTarget
        setSending(true)
        setError('')
        try {
          await request(path, { version: current, body: draft, settings })
          clear()
          if (form.isConnected) close()
        } catch (e) {
          setError((e as Error).message)
        } finally { setSending(false) }
      }}>
        <label>{topic ? 'Markdown' : 'Project guidance'}
        <textarea aria-label={topic ? 'Markdown' : 'Project guidance'} rows={topic ? 16 : 6} value={draft}
          maxLength={topic ? 1500000 : 4000} required={!!topic} disabled={locked}
          placeholder="Which channels and references should agents check? When should they post?"
          onChange={e => update(e.target.value)}/>
        </label>
        {settings && <>
          {selected && <div className="guide-notes">
            <label>Channel guidance
              <select value={selected} disabled={locked} onChange={e => setChannel(e.target.value)}>
                {channels.map(c => <option key={c} value={c}>#{c}{settings.notes[c] ? ' · configured' : ''}</option>)}
              </select>
            </label>
            <textarea rows={2} aria-label="Channel instructions" disabled={locked} maxLength={400}
              placeholder="When should agents check or post in this channel?"
              value={Object.hasOwn(settings.notes, selected) ? settings.notes[selected] : ''} onChange={e => {
                const notes = { ...settings.notes }
                if (e.target.value.trim()) notes[selected] = e.target.value
                else delete notes[selected]
                update(draft, { ...settings, notes })
              }}/>
          </div>}
          <label>Automatic check-in posts
            <select value={settings.reporting} disabled={locked}
              onChange={e => update(draft, { ...settings, reporting: e.target.value as GuideSettings['reporting'] })}>
              <option value="milestones">Blockers and completions</option>
              <option value="blockers">Blockers only</option>
              <option value="quiet">None · update activity only</option>
            </select>
          </label>
        </>}
        <div className="inline">
          <small>{topic ? 'Markdown' : draft.length + ' / 4,000 · Visible to connected agents'}</small>
          <button className="primary push" disabled={locked || stale || (current === data.version && !editing)}>
            {busy ? 'Saving…' : current === data.version ? 'Publish' : 'Publish as new version'}
          </button>
        </div>
      </form>
    </>}
    {busy && !data && <p>Loading…</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </>
}
