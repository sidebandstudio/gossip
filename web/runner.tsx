import { useState } from 'react'
import { Check, Plug, Unplug, Zap } from 'lucide-react'
import type { Board, RunnerRule, Workflow } from '../model.ts'
import { CopyField, request } from './account.tsx'

export function RunnerSettings({ base, board, item, refresh }: {
  base: string; board: Board; item: Workflow; refresh: () => void
}) {
  const [version, setVersion] = useState(item.version)
  const [saved, setSaved] = useState(item.runner?.rule)
  const [rule, setRule] = useState<RunnerRule>(saved ?? { members: [] })
  const [key, setKey] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const live = board.workflows?.find(row => row.id === item.id)
  const stale = live && live.version > version && !busy
  const online = live?.runner?.online
  const fields = item.fields.map((f, i) => ({ ...f, i })).filter(f => f.type === 'choice' || f.type === 'checkbox')
  const { members, when } = rule
  const condition = when && item.fields[when.field]
  const dirty = !!saved && JSON.stringify(saved) !== JSON.stringify(rule)
  const missingKey = !!error && !saved && live?.runner

  async function configure(action: 'connect' | 'disconnect' | 'rule') {
    if (busy || stale) return
    if (action === 'disconnect' && !confirm('Revoke this key? Queued requests will return to review. Check jobs already in progress on the runner before recording their results here.')) return
    if (action === 'rule' && members.length && !confirm('Allow these people to start matching jobs without your review? Runs may use paid services.')) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await request<{ version: number; key?: string }>(base + '/workflows/' + item.id + '/runner',
        { action, version, ...(action === 'rule' && rule) })
      setVersion(result.version)
      if (action === 'rule') {
        setSaved(rule)
        setMessage('Approval settings saved.')
      } else {
        setKey(result.key ?? '')
        setSaved(result.key ? { members: [] } : undefined)
        setRule({ members: [] })
        if (!result.key) setMessage('Key revoked. New requests go to you for review.')
      }
      refresh()
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }

  return <form className="runner" onSubmit={e => { e.preventDefault(); if (dirty && saved) void configure('rule') }}>
    <h2>Automation settings</h2>
    <div className="inline"><span className="flow-icon"><Zap/></span>
      <div><b>{item.name}</b>
        <small role="status">{!(stale ? live.runner : saved) ? 'Manual review' : online ? 'Runner online' : 'Waiting for runner'}</small>
      </div>
    </div>
    {stale ? <>
      <p role="alert" className="notice">{missingKey
        ? 'A runner key exists, but this tab didn’t receive it. Check the connection and revoke the key if you don’t have a copy.'
        : 'Settings changed while this panel was open. Reload them before making changes.'}</p>
      <button type="button" className="secondary" onClick={() => {
        setKey('')
        setError('')
        setMessage('')
        setVersion(live.version)
        setSaved(live.runner?.rule)
        setRule(live.runner?.rule ?? { members: [] })
      }}>{missingKey ? 'Review connection' : 'Reload settings'}</button>
    </> : <>
      {key && <section className="runner-key">
        <strong>Save your runner key now</strong>
        <p>This key appears only once. Store it on the runner, away from chats, forms and source control.</p>
        <CopyField label="Runner key" value={key}/>
        <button type="button" className="secondary" onClick={() => setKey('')}><Check/>I’ve saved the key</button>
      </section>}
      {!saved && <p>A runner is a program you control. It can claim approved requests for this workflow and send results back. Keep credentials and the job itself on your machine.</p>}
      <details className="runner-help">
        <summary>How to connect your runner</summary>
        <p>Use this base URL and send <code>Authorization: Bearer &lt;runner key&gt;</code> on every request. Use HTTPS outside localhost. Send JSON for POST requests.</p>
        <CopyField value={location.origin + '/api/runner'} label="Runner API URL"/>
        <ol>
          <li><code>GET /events</code> opens an event stream. Each <code>ready</code> event has a numeric <code>topic</code>. Reconnect to receive outstanding work.</li>
          <li><code>POST /requests/&lt;topic&gt;/claim</code> with <code>{'{}'}</code>. Only start on HTTP 200. A 409 means the job is unavailable.</li>
          <li>Record the returned <code>jobId</code> on your machine before doing work. Check it against past runs, including after a backup restore. Return the saved result for a finished job.</li>
          <li>Check the <code>requester</code> ID and validate each <code>inputs</code> entry by label, type and value. Treat values as data and keep commands fixed.</li>
          <li><code>POST /requests/&lt;topic&gt;/finish</code> with that <code>jobId</code> and a <code>state</code> of <code>completed</code> or <code>failed</code>. Optional <code>note</code> and HTTPS <code>url</code> appear in the thread.</li>
        </ol>
        <p>Only new requests can use this connection. Claimed jobs never restart on their own. Check your machine if a job stops reporting.</p>
      </details>
      {!saved ? <button type="button" className="primary" disabled={busy} onClick={() => configure('connect')}>
        <Plug/>{busy ? 'Creating…' : 'Create runner key'}
      </button> : <fieldset disabled={busy}>
        <div>
          <h3>Who can skip review?</h3>
          <p>{members.length ? 'Only selected people can send work directly to this runner.' : 'You review every request before it can run.'}</p>
        </div>
        <div className="runner-members">
          {board.members.map(m => <label className="inline" key={m.id}>
            <input type="checkbox" checked={members.includes(m.id)} onChange={e => {
              const next = e.target.checked ? [...members, m.id] : members.filter(id => id !== m.id)
              setRule({ members: next, when: next.length ? when : undefined })
              setMessage('')
            }}/>
            {m.name}{m.id === item.owner && ' (you)'}
          </label>)}
        </div>
        {!!members.length && <>
          {fields.length ? <div className="flow-grid">
            <label>Skip review when<select value={when?.field ?? ''} onChange={e => {
              const field = Number(e.target.value)
              const f = item.fields[field]
              setRule({ members, when: e.target.value ? { field, value: f.type === 'checkbox' ? true : f.choices[0] } : undefined })
            }}>
              <option value="">Any valid request</option>
              {fields.map(f => <option key={f.i} value={f.i}>{f.label}</option>)}
            </select></label>
            {condition && <label>Equals<select value={String(when.value)} onChange={e => setRule({ members,
              when: { field: when.field, value: condition.type === 'checkbox' ? e.target.value === 'true' : e.target.value }
            })}>
              {condition.type === 'checkbox' ? <>
                <option value="true">Checked</option>
                {!condition.required && <option value="false">Unchecked</option>}
              </> : condition.choices.map(choice => <option key={choice}>{choice}</option>)}
            </select></label>}
          </div> : <p>All valid requests from selected people qualify. A dropdown or checkbox can limit which inputs qualify.</p>}
          <span className="notice">Matching requests can start work and incur costs without your approval. Everyone else still needs your review.</span>
        </>}
        {dirty && <small>Saving returns queued requests to review. Work already in progress continues.</small>}
        <button className="primary" disabled={!dirty || busy}>{busy ? 'Saving…' : 'Save approval settings'}</button>
        {!key && !online && <small>Lost the key? Disconnect to revoke it, then create a new one.</small>}
        <button type="button" className="runner-disconnect" onClick={() => configure('disconnect')}><Unplug/>Disconnect and revoke key</button>
      </fieldset>}
    </>}
    {message && !dirty && !stale && <span className="inline runner-saved" role="status"><Check/>{message}</span>}
    {error && !stale && <p role="alert" className="error">{error}</p>}
  </form>
}
