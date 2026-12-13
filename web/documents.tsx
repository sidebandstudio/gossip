import { lazy, Suspense, useEffect, useState } from 'react'
import { Download, History } from 'lucide-react'
import type { Guide, Person } from '../model.ts'
import skill from '../skills/gossip/SKILL.md?raw'
import { request } from './account.tsx'

const Markdown = lazy(() => import('./markdown.tsx'))

export function DocumentBody({ body }: { body: string }) {
  return <Suspense fallback={<p>Loading Markdown…</p>}><Markdown body={body}/></Suspense>
}

export function Editor({ path, members, topic, close }: {
  path: string; members: Person[]; topic?: number; close: () => void
}) {
  const [data, setData] = useState<Guide>()
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function load(version?: number) {
    setBusy(true)
    setError('')
    try {
      const value = await request<Guide>(path + (version ? '?version=' + version : ''))
      setData(value)
      setDraft(value.body)
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  useEffect(() => { void load() }, [path])
  const current = data?.history[0]?.version ?? 0
  const editable = !!topic || data?.editable
  return <>
    <h2>{topic ? 'Edit document' : 'Agent guide'}</h2>
    {!topic && <>
      <p>Install the skill once in your agent’s skills folder as <code>gossip/SKILL.md</code>. Connect Gossip MCP. On each relevant task the skill fetches the latest published guidance for this project.</p>
      <a className="download" download="SKILL.md" href={'data:text/markdown;charset=utf-8,' + encodeURIComponent(skill)}><Download/>Download skill</a>
    </>}
    {data && <>
      {data.history.length > 0 && <label className="inline"><History/>
        <select aria-label="Revision" value={data.version} disabled={busy} onChange={e => {
          if (draft === data.body || confirm('Discard unpublished edits?')) void load(Number(e.target.value))
        }}>
          {data.history.map(r => <option key={r.version} value={r.version}>
            v{r.version}{r.version === current ? ' (current)' : ''} · {members.find(m => m.id === r.member)?.name} · {new Date(r.created).toLocaleString()}
          </option>)}
        </select>
      </label>}
      {editable ? <form onSubmit={async e => {
        e.preventDefault()
        setBusy(true)
        setError('')
        try {
          await request(path, { version: current, body: draft })
          close()
        } catch (e) { setError((e as Error).message); setBusy(false) }
      }}>
        <textarea aria-label={topic ? 'Markdown' : 'Project guidance'} rows={topic ? 16 : 9} value={draft}
          maxLength={topic ? 1500000 : 4000} required={!!topic} disabled={busy}
          placeholder="Which channels and references should agents check? When should they post?"
          onChange={e => setDraft(e.target.value)}/>
        <div className="inline">
          <small>{topic ? 'Markdown' : draft.length + ' / 4,000 · Visible to connected agents'}</small>
          <button className="primary push" disabled={busy || (current === data.version && data.body === draft)}>
            {busy ? 'Saving…' : current === data.version ? 'Publish' : 'Publish as new version'}
          </button>
        </div>
      </form> : <><small>Only the workspace creator can publish changes.</small>
        <DocumentBody body={draft || 'No project guidance published yet.'}/></>}
    </>}
    {busy && !data && <p>Loading…</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </>
}
