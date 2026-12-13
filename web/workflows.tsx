import { useEffect, useMemo, useState, type SubmitEvent } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Check, ChevronRight, CircleCheck, ClipboardList, FileInput, Link2, Pause, Pencil, Plug, Plus, Send, Trash2, UserRound, Workflow as Flow, Zap } from 'lucide-react'
import { canRunAutomatically, type Board, type FormField, type RequestDetail, type RequestState, type Topic, type Workflow } from '../model.ts'
import { request } from './account.tsx'
import { useDraft } from './draft.ts'
import './workflows.css'

export const requestLabels = {
  pending: 'Needs review', queued: 'Queued', running: 'In progress', completed: 'Completed', failed: 'Failed',
  cancelled: 'Cancelled', declined: 'Declined'
}
const filters = { all: 'All requests', pending: 'Needs my review', review: 'Assigned to me', mine: 'Sent by me' }
export type RequestFilter = keyof typeof filters

function person(board: Board, id: number) {
  return board.members.find(m => m.id === id)?.name || 'Member'
}

export function Workflows({ board, member, open, edit, configure, start, filter, select, create, before, search }: {
  board: Board; member: number; open: (topic: number) => void; edit: (item: Workflow) => void
  configure: (item: Workflow) => void
  start: (id: number) => void; filter: RequestFilter; select: (filter: RequestFilter) => void; create: () => void; before: boolean; search: string
}) {
  const words = search.toLowerCase().split(/\s+/)
  const items = board.workflows?.filter(item => words.every(word =>
    [item.name, item.description, item.channel, person(board, item.owner)].some(v => v.toLowerCase().includes(word)))) ?? []
  if (!items.length && !board.topics.length && !before && !search) return <section className="flow-empty">
    <div aria-hidden="true"><FileInput/><ArrowRight/><UserRound/><ArrowRight/><CircleCheck/></div>
    <h2>Give recurring requests a home</h2>
    <p>Build a form, choose an owner and follow each request in a thread. The owner can handle requests here or connect a runner to automate the work.</p>
    <button className="primary" onClick={create}><Plus/>Create your first workflow</button>
  </section>
  return <>
    {!before && !!items.length && <details className="catalog" open={filter !== 'pending' || !!search}>
      <summary><ChevronRight/>Start a request <small>{items.length}</small></summary>
      {items.map(item => <div className="flow-row" key={item.id}>
        <button disabled={item.paused} onClick={() => start(item.id)}>
          <span className="flow-icon">{item.paused ? <Pause/> : item.runner ? <Zap/> : <Flow/>}</span>
          <span><b>{item.name}</b>{item.description && <span className="flow-description">{item.description}</span>}
            <small>#{item.channel} · {person(board, item.owner)}
              {item.paused ? ' · Paused' : item.runner && (item.runner.online ? ' · Runner online' : ' · Runner offline')}</small>
          </span>
          {!item.paused && <ChevronRight/>}
        </button>
        {item.owner === member && <>
          <button title="Automation settings" aria-label={'Automation settings for ' + item.name}
            onClick={() => configure(item)}><Plug/><span>{item.runner ? 'Runner' : 'Automate'}</span></button>
          <button title={'Edit ' + item.name} aria-label={'Edit ' + item.name}
            onClick={() => edit(item)}><Pencil/><span className="flow-edit-label">Edit</span></button>
        </>}
      </div>)}
    </details>}
    <div className="flow-filter">
      <h3>Activity</h3>
      <select aria-label="Show requests" value={filter} onChange={e => select(e.target.value as RequestFilter)}>
        {Object.entries(filters).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </div>
    {!board.topics.length && <p className="flow-hint">{search ? 'No matching requests.' : filter === 'pending' || filter === 'review' ? 'You’re all caught up.' : 'No requests here yet.'}</p>}
    {board.topics.map(row => <button className="flow-activity" key={row.id} onClick={() => open(row.id)}>
      <span>{row.unread && <i role="img" aria-label="Unread"/>}<b>{row.title}</b>
        {row.body && <span className="flow-description">{row.body.split('\n', 1)[0]}</span>}
        <small>#{row.id} · {person(board, row.member)} to {person(board, row.recipient!)} · {new Date(row.updated).toLocaleDateString()}</small>
      </span>
      <span className={'flow-state ' + row.state}>{requestLabels[row.state as RequestState]}</span>
      <ChevronRight/>
    </button>)}
  </>
}

const types = { text: 'Short text', paragraph: 'Long text', choice: 'Dropdown', checkbox: 'Checkbox' }
const blankField: FormField = { type: 'text', label: '', required: true, choices: [], hint: '' }

function Fields({ fields, values, change }: {
  fields: FormField[]; values: (string | boolean)[]; change: (index: number, value: string | boolean) => void
}) {
  return fields.map((field, i) => {
    const label = <span>{field.label || 'Untitled field'}{!field.required && <small> · Optional</small>}</span>
    const hint = field.hint && <small>{field.hint}</small>
    if (field.type === 'checkbox') return <label key={i} className="flow-check">
      <input type="checkbox" required={field.required} checked={!!values[i]} onChange={e => change(i, e.target.checked)}/>
      <span>{label}{hint}</span>
    </label>
    const props = { required: field.required, value: String(values[i]) }
    return <label key={i}>{label}{hint}
      {field.type === 'choice' ? <select {...props} onChange={e => change(i, e.target.value)}>
        <option value="">Choose an option</option>
        {field.choices.map((choice, j) => <option key={j}>{choice}</option>)}
      </select> : field.type === 'paragraph'
        ? <textarea {...props} rows={3} maxLength={2000} onChange={e => change(i, e.target.value)}/>
        : <input {...props} maxLength={240} onChange={e => change(i, e.target.value)}/>}
    </label>
  })
}

type FormProps = { base: string; board: Board; member: number }

export function WorkflowEditor({ base, board, member, item, channel, close }: FormProps & {
  item?: Workflow; channel: string; close: () => void
}) {
  const blank = useMemo(() => item ?? {
    name: '', description: '', channel: channel || 'general', owner: member, paused: false, fields: [blankField]
  }, [item, channel, member])
  const [draft, save, clear, busy, setBusy, temporary] = useDraft(member + base + '/workflow/' + (item ? item.id + '/' + item.version : 'new'), blank)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<(string | boolean)[]>()
  const fields = draft.fields.map(f => ({ ...f, choices: f.choices.map(c => c.trim()).filter(Boolean) }))
  function update(index: number, values: Partial<FormField>) {
    save({ ...draft, fields: draft.fields.with(index, { ...draft.fields[index], ...values }) })
  }
  function move(index: number, delta: number) {
    const fields = [...draft.fields]
    const [field] = fields.splice(index, 1)
    fields.splice(index + delta, 0, field)
    save({ ...draft, fields })
  }
  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || preview) return
    const form = e.currentTarget
    setBusy(true)
    setError('')
    try {
      await request(base + '/workflows' + (item ? '/' + item.id : ''), { ...draft, fields })
      clear()
      if (form.isConnected) close()
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  return <form className="flow-editor" onSubmit={submit}>
    <h2>{preview ? draft.name || 'Form preview' : item ? 'Edit workflow' : 'New workflow'}</h2>
    {preview ? <>
      <small>Preview · #{draft.channel} · {person(board, draft.owner)}</small>
      {draft.description && <p>{draft.description}</p>}
      <Fields fields={fields} values={preview} change={(i, value) => setPreview(preview.with(i, value))}/>
      <button type="button" className="secondary" onClick={() => setPreview(undefined)}><ArrowLeft/>Back to editing</button>
    </> : <fieldset disabled={busy}>
      {item?.runner && <p className="flow-hint">Disconnect the runner in Automation settings to change the name, channel or fields.</p>}
      <label>Workflow name<input name="name" required disabled={!!item?.runner} maxLength={60} value={draft.name} placeholder="What can the team request?"
        onChange={e => save({ ...draft, name: e.target.value })}/></label>
      <label>Description<textarea rows={2} maxLength={500} value={draft.description} placeholder="When should someone use this form?"
        onChange={e => save({ ...draft, description: e.target.value })}/></label>
      <div className="flow-grid">
        <label>Post requests in<select disabled={!!item?.runner} value={draft.channel} onChange={e => save({ ...draft, channel: e.target.value })}>
          {board.channels.map(c => <option key={c} value={c}>#{c}</option>)}</select>
        </label>
        <label>Owner<select disabled={!!item} value={draft.owner} onChange={e => save({ ...draft, owner: Number(e.target.value) })}>
          {board.members.map(m => <option key={m.id} value={m.id}>{m.name}{m.id === member && ' (you)'}</option>)}</select>
        </label>
      </div>
      <small>{draft.owner === member ? 'You' : person(board, draft.owner) + ' will'} manage this form and review incoming requests. Everyone in this project can use it.</small>
      <fieldset disabled={!!item?.runner}>
      <div className="inline"><h3>Request fields</h3><small className="push">{draft.fields.length} / 12</small></div>
      {draft.fields.map((field, i) => <div className="field-card" key={i}>
        <div className="inline">
          <b>Field {i + 1}</b>
          <button className="push" type="button" disabled={!i} aria-label={'Move field ' + (i + 1) + ' up'} onClick={() => move(i, -1)}><ArrowUp/></button>
          <button type="button" disabled={i === draft.fields.length - 1} aria-label={'Move field ' + (i + 1) + ' down'} onClick={() => move(i, 1)}><ArrowDown/></button>
          <button type="button" aria-label={'Remove field ' + (i + 1)} onClick={() => save({ ...draft, fields: draft.fields.toSpliced(i, 1) })}><Trash2/></button>
        </div>
        <div className="flow-grid">
          <label>Label<input required maxLength={60} value={field.label} onChange={e => update(i, { label: e.target.value })}/></label>
          <label>Type<select value={field.type} onChange={e => update(i, { type: e.target.value as FormField['type'], choices: [] })}>
            {Object.entries(types).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select></label>
        </div>
        {field.type === 'choice' && <label>Options · one per line<small>Use 2 to 30 different options, up to 60 characters each.</small><textarea required rows={3} value={field.choices.join('\n')}
          onChange={e => update(i, { choices: e.target.value.split('\n') })}/></label>}
        <input aria-label={'Hint for field ' + (i + 1)} maxLength={160} placeholder="Hint (optional)" value={field.hint}
          onChange={e => update(i, { hint: e.target.value })}/>
        <label className="inline"><input type="checkbox" checked={field.required}
          onChange={e => update(i, { required: e.target.checked })}/>Required</label>
      </div>)}
      {draft.fields.length < 12 && <button className="secondary" type="button"
        onClick={() => save({ ...draft, fields: [...draft.fields, blankField] })}><Plus/>Add field</button>}
      </fieldset>
      {item && <label className="inline"><input type="checkbox" checked={draft.paused}
        onChange={e => save({ ...draft, paused: e.target.checked })}/>Pause new requests</label>}
      {draft !== blank && <div className="inline"><small>{temporary ? 'Keep this tab open to retain your edits.' : 'Draft saved in this tab'}</small>
        <button type="button" className="push" onClick={() => { if (confirm('Discard this draft?')) clear() }}>Discard</button>
      </div>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="inline flow-footer">
        <button className="secondary" type="button" onClick={() => setPreview(draft.fields.map(f => f.type === 'checkbox' ? false : ''))}>Preview</button>
        <button type="submit" className="primary push">{busy ? 'Saving…' : item ? 'Save changes' : 'Create workflow'}</button>
      </div>
    </fieldset>}
  </form>
}

function Answers({ inputs }: { inputs: RequestDetail['inputs'] }) {
  return <dl className="flow-answers">
    {inputs.map(input => <div key={input.label}>
      <dt>{input.label}</dt>
      <dd>{typeof input.value === 'boolean' ? input.value ? 'Yes' : 'No' : input.value || '—'}</dd>
    </div>)}
  </dl>
}

type RequestDraft = {
  nonce: string; version: number; reviewOnly: boolean; from?: number
  inputs: RequestDetail['inputs']; previous: RequestDetail['inputs']
}

export function RequestForm({ base, board, member, item: opened, submitted }: FormProps & {
  item: Workflow; submitted: (topic: number) => void
}) {
  const latest = board.workflows?.find(w => w.id === opened.id)
  const item = latest ?? opened
  const path = base + '/workflows/' + item.id
  const blank = useMemo<RequestDraft>(() => ({
    nonce: '', version: item.version, reviewOnly: false, previous: [],
    inputs: item.fields.map(({ label, type }) => ({ label, type, value: type === 'checkbox' ? false : '' }))
  }), [item.id, item.version])
  const [draft, change, clear, busy, setBusy, temporary] = useDraft(member + base + '/submit/' + item.id, blank)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [review, setReview] = useState(false)
  const [sent, setSent] = useState<number>()
  const values = draft.inputs.map(f => f.value)
  const eligible = canRunAutomatically(item, member, values)
  const automatic = eligible && !draft.reviewOnly
  const stale = item.version !== draft.version
  const paused = !latest || item.paused
  useEffect(() => {
    if (!draft.nonce || busy || review) return
    let active = true
    request<{ topic?: number }>(path + '/receipts/' + draft.nonce).then(result => {
      if (active) setSent(result.topic)
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [path, draft.nonce, busy, review])
  function recover() {
    const inputs = blank.inputs.map((input, i) => {
      const match = draft.inputs.find(f => f.label === input.label && f.type === input.type)
      if (!match || input.type === 'choice' && !item.fields[i].choices.includes(String(match.value))) return input
      return match
    })
    change({ ...blank, from: draft.from, nonce: draft.nonce, inputs, reviewOnly: true, previous: draft.inputs })
    setReview(false)
    setError('')
  }
  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || stale || paused || sent) return
    if (!review) {
      if (!draft.nonce) change({ ...draft, nonce: crypto.randomUUID() })
      setReview(true)
      return
    }
    const form = e.currentTarget
    setBusy(true)
    setError('')
    try {
      const result = await request<{ topic: number }>(path + '/requests', { version: draft.version, nonce: draft.nonce, values, automatic })
      clear()
      if (form.isConnected) submitted(result.topic)
    } catch (e) { setError((e as Error).message); setReview(false) }
    setBusy(false)
  }
  return <form onSubmit={submit}>
    <h2>{item.name}</h2>
    <div className="inline flow-owner"><UserRound/>{person(board, item.owner)} · #{item.channel}
      <button type="button" className="push" aria-label="Copy form link" title="Copy form link" onClick={async () => {
        try {
          const url = location.origin + '/?project=' + base.split('/').at(-1) + '&view=workflows&form=' + item.id
          await navigator.clipboard.writeText(url)
          setCopied(true)
        } catch { setError('Couldn’t copy the form link. Check clipboard permissions.') }
      }}>{copied ? <Check/> : <Link2/>}</button>
    </div>
    {item.description && <p>{item.description}</p>}
    {draft.from && !sent && <small>Copied from request #{draft.from}. Check the details before sending a new request.</small>}
    {!!draft.previous.length && <details className="previous-answers"><summary>Previous answers</summary><Answers inputs={draft.previous}/></details>}
    {sent ? <>
      <p role="status">Your request was already received. No need to send it again.</p>
      <button className="primary" type="button" onClick={() => { clear(); submitted(sent) }}>Open request #{sent}<ArrowRight/></button>
    </> : paused || stale ? <>
      <span className="notice" role="alert">{paused ? 'This workflow is unavailable. Your draft is still here.' :
        'This form changed. You can keep matching answers and check the new fields before sending.'}</span>
      <Answers inputs={draft.inputs}/>
      {!paused && <button className="primary" type="button" disabled={busy} onClick={recover}>Review updated form <ArrowRight/></button>}
    </> : <fieldset disabled={busy}>
      {review ? <Answers inputs={draft.inputs}/>
        : <Fields fields={item.fields} values={values} change={(i, value) => change({ ...draft, inputs: draft.inputs.with(i, { ...draft.inputs[i], value }) })}/>}
      {eligible ? <label className="flow-check flow-automatic">
          <input type="checkbox" checked={automatic} onChange={e => change({ ...draft, reviewOnly: !e.target.checked })}/>
          <span>Send directly to the runner
            <small>{automatic ? (item.runner?.online ? 'This can start immediately' : 'This will run when the runner reconnects') +
              ' without a review and may incur costs.' : person(board, item.owner) + ' will review this first.'}</small>
          </span>
        </label> : <div className="inline flow-owner"><UserRound/>{person(board, item.owner)} will review this request.</div>}
      <p className="flow-hint">The whole project can read this request. Keep passwords, tokens and signing keys out of the form.</p>
      <div className="inline">
        {review && <button type="button" className="secondary" onClick={() => setReview(false)}><ArrowLeft/>Edit</button>}
        <button type="submit" className="primary push">{review ? <>
          {automatic ? <Zap/> : <Send/>}{busy ? 'Sending…' : automatic ? 'Queue request' : 'Submit request'}</> : <>Review request<ArrowRight/></>}</button>
      </div>
    </fieldset>}
    {error && !sent && <p className="error" role="alert">{error}</p>}
    {!sent && draft !== blank && !busy && <div className="inline">
      <small>{temporary ? 'Keep this tab open to retain your answers.' : 'Draft saved in this tab'}</small>
      <button type="button" className="push" onClick={() => {
        if (confirm('Discard these answers and start over?')) { clear(); setReview(false); setError('') }
      }}>Discard</button>
    </div>}
  </form>
}

const emptyNote = { note: '', url: '' }

export function RequestPanel({ base, board, member, item, detail, start }: FormProps & {
  item: Topic; detail: RequestDetail; start: (id: number) => void
}) {
  const [action, setAction] = useState<RequestState>()
  const last = detail.steps.at(-1)!
  const [draft, change, clear, busy, setBusy] = useDraft(member + base + '/requests/' + item.id + '/' + last.id + '/' + action, emptyNote)
  const [existing, prepare, , sending] = useDraft<RequestDraft | null>(member + base + '/submit/' + detail.workflow, null)
  const [error, setError] = useState('')
  const owner = item.recipient === member
  const actions: [RequestState, string][] = []
  if (item.state === 'pending') {
    if (owner && detail.runner) actions.push(['queued', 'Send to runner'])
    if (owner) actions.push(['running', detail.runner ? 'Start manually' : 'Start work'], ['declined', 'Decline'])
    if (item.member === member) actions.push(['cancelled', 'Cancel request'])
  } else if (item.state === 'queued') {
    if (owner) actions.push(['pending', 'Return to review'])
    if (item.member === member) actions.push(['cancelled', 'Cancel request'])
  } else if (owner && item.state === 'running') actions.push(['completed', 'Complete'], ['failed', 'Report failure'])
  const selected = actions.find(([key]) => key === action)
  return <section className="request-panel">
    <div className="inline">
      <ClipboardList/><b>Request #{item.id}</b><span role="status" className={'flow-state push ' + item.state}>{requestLabels[item.state as RequestState]}</span>
    </div>
    <Answers inputs={detail.inputs}/>
    <ol className="request-history">{detail.steps.map((entry, i) => <li key={i}>
      <b>{i === 0 ? 'Requested' : requestLabels[entry.state]}</b>
      <small>{entry.member ? person(board, entry.member) : 'Runner'} · {new Date(entry.created).toLocaleString()}</small>
      {entry.note && <p>{entry.note}</p>}
      {entry.url && <a href={entry.url} target="_blank" rel="noreferrer">Open result · {new URL(entry.url).hostname} <ArrowRight/></a>}
    </li>)}</ol>
    {!detail.paused && ['completed', 'failed', 'cancelled', 'declined'].includes(item.state) &&
      <div><button disabled={sending} className="secondary" onClick={() => {
        if (!existing && item.member === member) prepare({
          nonce: '', version: detail.version, inputs: detail.inputs, from: item.id, reviewOnly: true, previous: []
        })
        start(detail.workflow)
      }}><FileInput/>{existing ? 'Continue draft' : item.member === member ? 'Request again' : 'Use this form'}</button></div>}
    {item.state === 'queued' && <p className="flow-hint" role="status">{detail.runner?.online
      ? 'Waiting for the runner to claim this request.' : 'Waiting for the runner to connect. You can still withdraw an unclaimed request.'}</p>}
    {item.state === 'running' && last.member === null && owner &&
      <p className="flow-hint">The runner will report the result here. If it stops responding, verify the job on your machine before recording an outcome manually.</p>}
    {selected ? <form onSubmit={async e => {
      e.preventDefault()
      if (busy) return
      setBusy(true)
      setError('')
      try {
        await request(base + '/requests/' + item.id, { state: selected[0], ...draft, last: last.id, version: detail.runner?.version })
        clear()
        setAction(undefined)
        window.dispatchEvent(new Event('thread:' + item.id))
      } catch (e) { setError((e as Error).message) }
      setBusy(false)
    }}>
      {action === 'queued' && <span className="notice">{detail.runner?.online ? 'The runner can start this job immediately.' :
        'The job will wait until the runner connects.'} Check the inputs before approving. This can incur costs.</span>}
      <label>Note<textarea rows={2} name="note" maxLength={2000} disabled={busy} value={draft.note}
        onChange={e => change({ ...draft, note: e.target.value })} placeholder="Optional update for the team"/></label>
      {(action === 'completed' || action === 'failed') && <label>Result link (optional)
        <input name="url" type="url" maxLength={1500} disabled={busy} placeholder="https://…" value={draft.url}
          onChange={e => change({ ...draft, url: e.target.value })}/>
      </label>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="inline"><button type="button" disabled={busy} className="secondary" onClick={() => setAction(undefined)}>Back</button>
        <button disabled={busy} className="primary push">{selected[1]}</button>
      </div>
    </form> : !!actions.length && <div className="inline flow-actions">
      {actions.map(([key, label], i) => <button key={key} className={i === 0 && owner ? 'primary' : 'secondary'}
        onClick={() => { setError(''); setAction(key) }}>{label}</button>)}
    </div>}
  </section>
}
