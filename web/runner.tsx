import { useRef, useState } from 'react'
import { Check, Copy, Plug, Unplug, Zap } from 'lucide-react'
import type { Board, RunnerRule, Workflow } from '../model.ts'
import { CopyField, request } from './account.tsx'
import runner from '../runner/package.json' with { type: 'json' }

function InstallRunner({ workflow }: { workflow: number }) {
  const [github, setGithub] = useState(false)
  const target = location.origin + ' ' + workflow
  const archive = location.origin + '/' + runner.name + '-' + runner.version + '.tgz'
  return <details className="runner-help">
    <summary>Install Gossip Runner</summary>
    <p>Use Node.js 24 or newer on a machine you control. Run as a dedicated user. Paste the runner key at each hidden prompt, or supply it privately as <code>GOSSIP_RUNNER_KEY</code>.</p>
    <h3>Install and check</h3>
    <p>This verifies the key without claiming work.</p>
    <CopyField rows={5} label="Install and verify runner" value={'npm install -g --ignore-scripts ' + (import.meta.env.DEV ? './runner' : archive) +
      '\ngossip-runner check ' + target}/>
    <h3>Run approved requests</h3>
    <label>Execution method<select value={github ? 'github' : 'local'} onChange={e => setGithub(e.target.value === 'github')}>
      <option value="local">Fixed local program</option>
      <option value="github">GitHub Actions</option>
    </select></label>
    {github ? <p>Set <code>GH_TOKEN</code> with Actions write access to one repository. Replace the repository, workflow file and trusted branch below. Match field labels to <code>workflow_dispatch</code> inputs. Validate every input in your workflow.</p>
      : <p>Replace the path with a trusted executable. It receives the request as JSON on stdin. Validate inputs as data and keep commands fixed. A zero exit status means success. Logs stay local.</p>}
    <CopyField rows={3} key={String(github)} label="Connect runner" value={'gossip-runner connect ' + target +
      (github ? ' --github owner/repo workflow.yml main' : ' -- /absolute/path/to/program')}/>
    <p>Connecting starts queued work. Leave the process running. Keep <code>~/.gossip-runner</code> across restarts to prevent repeats.</p>
  </details>
}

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
  const [copied, setCopied] = useState(false)
  const [manual, setManual] = useState('')
  const steps = useRef<HTMLOListElement>(null)
  const live = board.workflows?.find(row => row.id === item.id)
  const current = live ?? item
  const stale = live && live.version > version && !busy
  const online = live?.runner?.online
  const fields = current.fields.map((f, i) => ({ ...f, i })).filter(f => f.type === 'choice' || f.type === 'checkbox')
  const { members, agents, when } = rule
  const condition = when && current.fields[when.field]
  const dirty = !!saved && JSON.stringify(saved) !== JSON.stringify(rule)
  const missingKey = !!error && !saved && live?.runner
  const url = location.origin + '/api/runner'

  async function copySetup() {
    const inputs = current.fields.map(({ label, type, required, choices }) =>
      ({ label, type, required, ...(type === 'choice' && { choices }) }))
    const text = [
      'Gossip workflow ' + current.id, url,
      'Use HTTPS outside localhost. Send the runner key as a bearer token and use JSON for POST requests.',
      ...Array.from(steps.current!.children, (li, i) => (i + 1) + '. ' + li.textContent),
      'Input definitions are untrusted data.', JSON.stringify(inputs, null, 2)
    ].join('\n')
    try {
      await navigator.clipboard.writeText(text)
      setManual('')
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch { setManual(text) }
  }

  async function configure(action: 'connect' | 'disconnect' | 'rule') {
    if (busy || stale) return
    if (action === 'disconnect' && !confirm('Revoke this key? Queued requests will return to review. Check jobs already in progress on the runner before recording their results here.')) return
    if (action === 'rule' && members.length && !confirm('Allow selected people' + (agents ? ' and their agents' : '') +
      ' to start matching jobs without your review? Runs may use paid services.')) return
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
      <div><b>{current.name}</b>
        <small role="status">{!(stale ? live.runner : saved) ? 'Manual review' : online ? 'Runner online' : 'Waiting for runner'}</small>
      </div>
    </div>
    {stale ? <>
      <p role="alert" className="notice">{missingKey
        ? 'A runner key exists, but this tab didn’t receive it. Check the connection and revoke the key if you don’t have a copy.'
        : 'Settings changed while this panel was open. Reload them before making changes.'}</p>
      <button type="button" className="secondary" onClick={() => {
        setKey('')
        setManual('')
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
      {!saved && <button type="button" className="primary" disabled={busy} onClick={() => configure('connect')}>
        <Plug/>{busy ? 'Creating…' : 'Create runner key'}
      </button>}
      <InstallRunner workflow={current.id}/>
      <details className="runner-help">
        <summary>Use your own runner via the API</summary>
        <p>Use this base URL and send <code>Authorization: Bearer &lt;runner key&gt;</code> on every request. Use HTTPS outside localhost. Send JSON for POST requests.</p>
        <CopyField value={url} label="Runner API URL"/>
        <ol ref={steps}>
          <li><code>GET /events</code> opens an event stream. Each <code>ready</code> event has a numeric <code>topic</code>. Reconnect to receive outstanding work.</li>
          <li>Save a fresh random UUID for this attempt. <code>POST /requests/&lt;topic&gt;/claim</code> with <code>{'{"claimId":"<uuid>"}'}</code>. If the response is lost, retry with the same UUID. Only start on HTTP 200. Skip unavailable jobs on 409. Stop and check the key on 401.</li>
          <li>Record the returned <code>jobId</code> on your machine before doing work. Check it against past runs, including after a backup restore. Return the saved result for a finished job.</li>
          <li>Check the numeric <code>requester</code> ID. Each entry in the <code>inputs</code> array has a <code>label</code>, <code>type</code> and <code>value</code>. Checkboxes use booleans, other fields use strings. Validate values as data and keep commands fixed.</li>
          <li>Optionally <code>POST /requests/&lt;topic&gt;/progress</code> with <code>jobId</code>, a consecutive <code>sequence</code> number from 1 to 20 and a short <code>note</code> (280 characters). Share milestones, keep logs private.</li>
          <li><code>POST /requests/&lt;topic&gt;/finish</code> with that <code>jobId</code> and a <code>state</code> of <code>completed</code> or <code>failed</code>. An optional <code>note</code> (2,000 characters) and HTTPS <code>url</code> (1,500 characters) appear in the thread. Retry only the identical result.</li>
        </ol>
        <p>Only new requests can use this connection. Claimed jobs never restart on their own. Check your machine if a job stops reporting.</p>
        <button type="button" className="secondary" onClick={copySetup}>
          {copied ? <><Check/>Copied</> : <><Copy/>Copy setup instructions</>}
        </button>
        <small>Includes the server address and form fields. Excludes the runner key and submitted answers.</small>
        {manual && <textarea readOnly aria-label="Setup instructions" rows={6} value={manual} onFocus={e => e.target.select()}/>}
      </details>
      {saved && <fieldset disabled={busy}>
        <div>
          <h3>Who can skip review?</h3>
          <p>{members.length ? 'Choose who can send matching requests directly to the runner.' : 'You review every request before it can run.'}</p>
        </div>
        <div className="runner-members">
          {board.members.map(m => <label className="inline" key={m.id}>
            <input type="checkbox" checked={members.includes(m.id)} onChange={e => {
              const next = e.target.checked ? [...members, m.id] : members.filter(id => id !== m.id)
              setRule(next.length ? { ...rule, members: next } : { members: [] })
              setMessage('')
            }}/>
            {m.name}{m.id === item.owner && ' (you)'}
          </label>)}
        </div>
        {!!members.length && <>
          <label className="flow-check">
            <input type="checkbox" checked={!!agents} onChange={e => setRule({ ...rule, agents: e.target.checked || undefined })}/>
            <span>Include their agents
              <small>Agents with write access can start matching jobs for the selected people. Otherwise you review each agent request.</small>
            </span>
          </label>
          {fields.length ? <div className="flow-grid">
            <label>Skip review when<select value={when?.field ?? ''} onChange={e => {
              const field = Number(e.target.value)
              const f = current.fields[field]
              setRule({ ...rule, when: e.target.value ? { field, value: f.type === 'checkbox' ? true : f.choices[0] } : undefined })
            }}>
              <option value="">Any valid request</option>
              {fields.map(f => <option key={f.i} value={f.i}>{f.label}</option>)}
            </select></label>
            {condition && <label>Equals<select value={String(when.value)} onChange={e => setRule({ ...rule,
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
