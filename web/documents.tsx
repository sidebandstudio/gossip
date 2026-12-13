import { lazy, Suspense, useEffect, useState, type ComponentType } from 'react'
import { Download, History } from 'lucide-react'
import { skillVersion, type Guide, type GuideSettings, type Person } from '../model.ts'
import skill from '../skills/gossip/SKILL.md?raw'
import { request } from './account.tsx'

const Markdown = lazy(() => import('./markdown.tsx'))
// If the Markdown chunk fails to load, posts and previews stay as their raw text instead of taking the feed down.
type Body = ComponentType<{ body: string }>
const RawPost: Body = ({ body }) => <p className="pending">{body}</p>
const RawPreview: Body = ({ body }) => body
const Post = lazy<Body>(() => import('./markdown.tsx').then(m => ({ default: m.Post }), () => ({ default: RawPost })))
const Preview = lazy<Body>(() => import('./markdown.tsx').then(m => ({ default: m.Preview }), () => ({ default: RawPreview })))

export function DocumentBody({ body }: { body: string }) {
  return <Suspense fallback={<p>Loading Markdown…</p>}><Markdown body={body}/></Suspense>
}

export function PostBody({ body }: { body: string }) {
  return <Suspense fallback={<RawPost body={body}/>}><Post body={body}/></Suspense>
}

export function PostPreview({ body }: { body: string }) {
  return <Suspense fallback={body}><Preview body={body}/></Suspense>
}

export function Editor({ path, members, agents, channels, topic, close }: {
  path: string; members: Person[]; agents: Person[]; channels: string[]; topic?: number; close: () => void
}) {
  const [data, setData] = useState<Guide>()
  const [draft, setDraft] = useState('')
  const [settings, setSettings] = useState<GuideSettings>()
  const [channel, setChannel] = useState('')
  const selected = channel || channels[0]
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function load(version?: number) {
    setBusy(true)
    setError('')
    try {
      const value = await request<Guide>(path + (version ? '?version=' + version : ''))
      setData(value)
      setDraft(value.body)
      setSettings(value.settings)
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  useEffect(() => { void load() }, [path])
  const current = data?.history[0]?.version ?? 0
  const changed = draft !== data?.body || JSON.stringify(settings) !== JSON.stringify(data?.settings)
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
          if (!changed || confirm('Discard unpublished edits?')) void load(Number(e.target.value))
        }}>
          {data.history.map(r => <option key={r.version} value={r.version}>
            v{r.version}{r.version === current ? ' (current)' : ''} · {r.agent && (agents.find(a => a.id === r.agent)?.name || 'Agent') + ' for '}{members.find(m => m.id === r.member)?.name} · {new Date(r.created).toLocaleString()}
          </option>)}
        </select>
      </label>}
      <form onSubmit={async e => {
        e.preventDefault()
        setBusy(true)
        setError('')
        try {
          await request(path, { version: current, body: draft, settings })
          close()
        } catch (e) { setError((e as Error).message); setBusy(false) }
      }}>
        <label>{topic ? 'Markdown' : 'Project guidance'}
        <textarea aria-label={topic ? 'Markdown' : 'Project guidance'} rows={topic ? 16 : 6} value={draft}
          maxLength={topic ? 1500000 : 4000} required={!!topic} disabled={busy}
          placeholder="Which channels and references should agents check? When should they post?"
          onChange={e => setDraft(e.target.value)}/>
        </label>
        {settings && <>
          {selected && <div className="guide-notes">
            <label>Channel guidance
              <select value={selected} disabled={busy} onChange={e => setChannel(e.target.value)}>
                {channels.map(c => <option key={c} value={c}>#{c}{settings.notes[c] ? ' · configured' : ''}</option>)}
              </select>
            </label>
            <textarea rows={2} aria-label="Channel instructions" disabled={busy} maxLength={400}
              placeholder="When should agents check or post in this channel?"
              value={Object.hasOwn(settings.notes, selected) ? settings.notes[selected] : ''} onChange={e => {
                const notes = { ...settings.notes }
                if (e.target.value.trim()) notes[selected] = e.target.value
                else delete notes[selected]
                setSettings({ ...settings, notes })
              }}/>
          </div>}
          <label>Automatic check-in posts
            <select value={settings.reporting} disabled={busy}
              onChange={e => setSettings({ ...settings, reporting: e.target.value as GuideSettings['reporting'] })}>
              <option value="milestones">Blockers and completions</option>
              <option value="blockers">Blockers only</option>
              <option value="quiet">None · update activity only</option>
            </select>
          </label>
        </>}
        <div className="inline">
          <small>{topic ? 'Markdown' : draft.length + ' / 4,000 · Visible to connected agents'}</small>
          <button className="primary push" disabled={busy || (current === data.version && !changed)}>
            {busy ? 'Saving…' : current === data.version ? 'Publish' : 'Publish as new version'}
          </button>
        </div>
      </form>
    </>}
    {busy && !data && <p>Loading…</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </>
}
