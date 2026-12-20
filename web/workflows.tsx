import { useEffect, useLayoutEffect, useMemo, useRef, useState, type SubmitEvent } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Check, ChevronRight, CircleCheck, ClipboardList, Eye, FileInput, Link2, Pause, Pencil, Plug, Plus, Send, Trash2, UserRound, Workflow as Flow, Zap } from 'lucide-react'
import { canRunAutomatically, type Board, type FormField, type RequestDetail, type RequestState, type Topic, type Workflow } from '../model.ts'
import { CopyField, request } from './account.tsx'
import { PostPreview } from './documents.tsx'
import { useDraft } from './draft.ts'
import './workflows.css'

export const requestLabels = {
  pending: 'Needs review', queued: 'Queued', running: 'In progress', completed: 'Completed', failed: 'Failed',
  cancelled: 'Cancelled', declined: 'Declined'
}
const filters = { all: 'All requests', pending: 'Needs my review', review: 'Assigned to me', mine: 'Sent by me' }
export type RequestFilter = keyof typeof filters

function person(board: Board, id: number, agent?: number | null) {
  const name = board.members.find(m => m.id === id)?.name || 'Member'
  return agent ? name + '’s agent · ' + (board.agents.find(a => a.id === agent)?.name ?? '#' + agent) : name
}

export function formPath(base: string, id: number) {
  return '/?project=' + base.split('/').at(-1) + '&view=workflows&form=' + id
}

type FormProps = { base: string; board: Board; member: number }

function requestDraftKey(member: number, base: string, workflow: number) {
  return member + base + '/submit/' + workflow
}

function RequestButton({ base, member, board, item, start }: FormProps & { item: Workflow; start: (id: number) => void }) {
  const [draft, , , sending] = useDraft<RequestDraft | null>(requestDraftKey(member, base, item.id), null)
  const disabled = sending || item.paused && !draft
  return <button disabled={disabled} onClick={() => start(item.id)}>
    <span className="flow-icon">{item.paused ? <Pause/> : draft ? <Pencil/> : item.runner ? <Zap/> : <Flow/>}</span>
    <span><b>{item.name}</b>{item.description && <span className="flow-description">{item.description}</span>}
      <small>#{item.channel} · {person(board, item.owner)}
        {item.paused ? ' · Paused' : item.runner && (item.runner.online ? ' · Runner online' : ' · Runner offline')}</small>
      {draft && <small className="flow-draft">{sending ? 'Sending…' : item.paused ? 'View draft' : 'Continue draft'}</small>}
    </span>
    {!disabled && <ChevronRight/>}
  </button>
}

export function Workflows({ base, board, member, open, edit, configure, start, filter, select, create, before, search }: FormProps & {
  open: (topic: number) => void; edit: (item: Workflow) => void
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
        <RequestButton base={base} board={board} member={member} item={item} start={start}/>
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
        {row.match ? <span className="flow-update">{row.match.activity ? 'Activity' : 'Reply'} · <PostPreview body={row.match.body}/></span>
          : row.matchStep ? <span className="flow-update">Activity · {row.matchStep.note}</span>
          : row.requestNote && <span className="flow-update">{row.requestNote}</span>}
        <small>#{row.id} · {person(board, row.member, row.agent)} to {person(board, row.recipient!)} · {new Date(row.updated).toLocaleDateString()}</small>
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

type Template = Pick<Workflow, 'name' | 'description' | 'fields'>

const commit = { ...blankField, label: 'commit_sha', hint: 'Full SHA of a reviewed commit.' }
const starters: Template[] = [
  { name: 'Run tests', description: 'Check a revision before sharing it.', fields: [commit,
    { ...blankField, label: 'suite', type: 'choice', choices: ['smoke', 'full'] }] },
  { name: 'Generate preview', description: 'Create a private preview for review.', fields: [commit] },
  { name: 'Deploy to staging', description: 'Update the staging environment.', fields: [commit] },
  { name: 'TestFlight build', description: 'Build a reviewed commit for internal testing.', fields: [commit,
    { ...blankField, label: 'release_notes', type: 'paragraph', required: false }] },
  { name: 'GitHub Actions', description: 'Run the workflow configured by the owner.', fields: [
    { ...blankField, label: 'revision', hint: 'Revision to include in this run.' }] },
  { name: 'Local script', description: 'Request a fixed program on the owner’s machine.', fields: [
    { ...blankField, label: 'Reason', type: 'paragraph' }] },
  { name: 'Review a document', description: 'Ask a teammate for feedback before publishing.', fields: [
    { ...blankField, label: 'Document link' }, { ...blankField, label: 'What needs a second look?', type: 'paragraph' }] }
]

function TemplateLink({ base, item: { name, description, fields } }: { base: string; item: Workflow }) {
  const data = encodeURIComponent(JSON.stringify({ name, description, fields }))
  const link = location.origin + '/?project=' + base.split('/').at(-1) + '&view=workflows&new=1#template=' + data
  return <details className="template-link">
    <summary>Share as a template</summary>
    <p>This link contains the saved name, description, fields, hints and choices. Anyone with the link can read them. It leaves out answers, owners and runner settings.</p>
    <CopyField label="Template link" value={link}/>
  </details>
}

export function WorkflowEditor({ base, board, member, item, channel, template, close }: FormProps & {
  item?: Workflow; channel: string; template?: string; close: (open?: number) => void
}) {
  const latest = item && board.workflows?.find(w => w.id === item.id)
  const current = latest ?? item
  const blank = useMemo(() => ({
    name: current?.name ?? '', description: current?.description ?? '', channel: current?.channel ?? (channel || 'general'),
    owner: current?.owner ?? member, paused: current?.paused ?? false, fields: current?.fields ?? [blankField],
    version: current?.version
  }), [current?.id, current?.version, channel, member])
  const [draft, save, clear, busy, setBusy, temporary] = useDraft(member + base + '/workflow/' + (item?.id ?? 'new'), blank)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState(false)
  const [incoming, setIncoming] = useState<Template | null | undefined>(template ? undefined : null)
  useEffect(() => {
    if (!template) return
    let data
    try { data = JSON.parse(decodeURIComponent(template)) }
    catch { setError('This template link is incomplete. Ask for a fresh copy.'); return }
    let active = true
    request<Template>(base + '/workflows/template', data).then(result => {
      if (active) setIncoming(result)
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [template, base])
  const editor = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!editor.current?.closest('dialog[open]')) return
    editor.current.querySelector<HTMLElement>(preview || incoming ? 'h2' : 'form :is(input, textarea):enabled')?.focus()
  }, [preview, incoming])
  const [removed, setRemoved] = useState<{ field: FormField; index: number }>()
  const [published, setPublished] = useState<Pick<Workflow, 'id' | 'name' | 'channel' | 'owner'>>()
  const fields = draft.fields.map(f => ({ ...f, choices: f.choices.map(c => c.trim()).filter(Boolean) }))
  const conflict = item && (!latest || draft.version !== latest.version)
  const locked = !!current?.runner
  function focusField(i: number) {
    requestAnimationFrame(() => document.getElementById('field-label-' + i)?.focus())
  }
  function update(index: number, values: Partial<FormField>) {
    save({ ...draft, fields: draft.fields.with(index, { ...draft.fields[index], ...values }) })
  }
  function move(index: number, delta: number) {
    const fields = [...draft.fields]
    const [field] = fields.splice(index, 1)
    fields.splice(index + delta, 0, field)
    save({ ...draft, fields })
    focusField(index + delta)
  }
  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || preview || conflict) return
    const form = e.currentTarget
    setBusy(true)
    setError('')
    try {
      const { id } = await request<{ id: number }>(base + '/workflows' + (item ? '/' + item.id : ''), { ...draft, fields })
      clear()
      if (form.isConnected) {
        if (item) close()
        else setPublished({ id, name: draft.name.trim(), channel: draft.channel, owner: draft.owner })
      }
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  if (incoming !== null) return <div ref={editor} className="template-preview">
    <h2>Workflow template</h2>
    {error ? <p className="error" role="alert">{error}</p> : !incoming ? <p role="status">Checking fields…</p> : <>
      <p>Review the form before using it. You’ll choose the owner and channel. No runner or approval rules will be copied.</p>
      <section className="flow-sample" aria-label="Template preview">
        <h3>{incoming.name}</h3>
        {incoming.description && <p>{incoming.description}</p>}
        <SampleFields fields={incoming.fields}/>
        <small>Preview only. Answers here won’t be saved.</small>
      </section>
      {draft !== blank && <p className="notice">You already have an unpublished workflow in this tab.</p>}
    </>}
    <div className="flow-footer">
      {incoming && <button className={draft === blank ? 'primary' : 'secondary'} disabled={busy} onClick={() => {
        if (draft !== blank && !confirm('Replace your unpublished draft with this template?')) return
        const duplicate = board.workflows?.some(w => w.name.toLowerCase() === incoming.name.toLowerCase())
        save({ ...blank, ...incoming, name: duplicate ? incoming.name.slice(0, 53) + ' (copy)' : incoming.name, owner: 0, channel: '' })
        setRemoved(undefined)
        setIncoming(null)
      }}>{draft === blank ? 'Use template' : 'Replace draft with template'}<ArrowRight/></button>}
      {(error || draft !== blank || incoming) && <button className="secondary" onClick={() => { setIncoming(null); setError('') }}>
        {draft === blank ? 'Start from scratch' : 'Continue my draft'}
      </button>}
    </div>
  </div>
  if (published) return <div className="published-flow">
    <h2>Workflow ready</h2>
    <div className="inline"><CircleCheck/><b>{published.name}</b></div>
    <p>Requests go to #{published.channel}. {published.owner === member
      ? 'You’ll review them. Choose Automate beside the form to connect a runner.'
      : person(board, published.owner) + ' can review them and connect a runner.'}</p>
    <div>
      <b>Share the form</b>
      <CopyField label="Form link" value={location.origin + formPath(base, published.id)}/>
      <small>Teammates sign in to use this link. Opening it never starts a job.</small>
    </div>
    <div className="inline">
      <button className="secondary" onClick={() => close()}>Done</button>
      <button autoFocus className="primary push" onClick={() => close(published.id)}>Open form<ArrowRight/></button>
    </div>
  </div>
  return <div ref={editor} className={'flow-editor' + (preview ? ' trying' : '')}>
    <h2>{preview ? draft.name || 'Form preview' : item ? 'Edit workflow' : 'New workflow'}</h2>
    {!preview && <form onSubmit={submit}>
      {conflict && !busy && <div className="notice form-conflict" role="alert">
        {latest ? <>
          <b>This workflow changed while you were editing.</b>
          <details>
            <summary>Compare with the saved version</summary>
            <p>{latest.name} · #{latest.channel}{latest.paused && ' · Paused'}</p>
            <p>{latest.description}</p>
            {latest.fields.map(f => <p key={f.label}>{f.label} · {types[f.type]}{f.required && ' · Required'}{f.choices.length ? ' · ' + f.choices.join(', ') : ''}</p>)}
          </details>
          <div className="inline">
            <button type="button" className="secondary" onClick={() => {
              if (confirm('Replace your draft with the saved form?')) { clear(); setRemoved(undefined); setError('') }
            }}>Load saved form</button>
            <button type="button" className="secondary" disabled={locked} onClick={() => {
              save({ ...draft, version: latest.version, paused: latest.paused })
              setError('')
            }}>Keep my edits</button>
          </div>
        </> : 'This workflow moved. Open it from Workflows to compare your draft with the latest version.'}
      </div>}
      {locked && <p className="flow-hint">Disconnect the runner in Automation settings to change the name, channel or fields.</p>}
      <fieldset disabled={busy}>
        {!item && <label>Start from a template<select value="" onChange={e => {
          const selected = starters.find(t => t.name === e.target.value)
          if (selected) { setError(''); setIncoming(selected) }
        }}>
          <option value="">Preview a request form…</option>
          {starters.map(t => <option key={t.name}>{t.name}</option>)}
        </select></label>}
        <label>Workflow name<input name="name" required disabled={locked} maxLength={60} value={draft.name} placeholder="What can the team request?"
          onChange={e => save({ ...draft, name: e.target.value })}/></label>
        <label>Description<textarea rows={2} maxLength={500} value={draft.description} placeholder="When should someone use this form?"
          onChange={e => save({ ...draft, description: e.target.value })}/></label>
        <div className="flow-grid">
          <label>Post requests in<select required disabled={locked} value={draft.channel} onChange={e => save({ ...draft, channel: e.target.value })}>
            {!draft.channel && <option value="">Choose a channel</option>}
            {board.channels.map(c => <option key={c} value={c}>#{c}</option>)}</select>
          </label>
          <label>Owner<select required disabled={!!item} value={draft.owner || ''} onChange={e => save({ ...draft, owner: Number(e.target.value) })}>
            {!draft.owner && <option value="">Choose an owner</option>}
            {board.members.map(m => <option key={m.id} value={m.id}>{m.name}{m.id === member && ' (you)'}</option>)}</select>
          </label>
        </div>
        <small>{!draft.owner ? 'The owner will' : draft.owner === member ? 'You' : person(board, draft.owner) + ' will'} manage this form and review incoming requests. Everyone in this project can use it.</small>
        {current && <TemplateLink base={base} item={current}/>}
        <fieldset disabled={locked}>
          <div className="inline"><h3>Request fields</h3><small className="push">{draft.fields.length} / 12</small></div>
          {draft.fields.map((field, i) => <div className="field-card" key={i}>
            <div className="inline">
              <b>Field {i + 1}</b>
              <button className="push" type="button" disabled={!i} aria-label={'Move field ' + (i + 1) + ' up'} onClick={() => move(i, -1)}><ArrowUp/></button>
              <button type="button" disabled={i === draft.fields.length - 1} aria-label={'Move field ' + (i + 1) + ' down'} onClick={() => move(i, 1)}><ArrowDown/></button>
              <button type="button" aria-label={'Remove field ' + (i + 1)} onClick={() => {
                setRemoved({ field, index: i })
                save({ ...draft, fields: draft.fields.toSpliced(i, 1) })
              }}><Trash2/></button>
            </div>
            <div className="flow-grid">
              <label>Label<input id={'field-label-' + i} required maxLength={60} value={field.label} onChange={e => update(i, { label: e.target.value })}/></label>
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
          {removed && draft.fields.length < 12 && <div className="inline" role="status">
            <small>Removed {removed.field.label || 'field ' + (removed.index + 1)}</small>
            <button className="push" type="button" onClick={() => {
              save({ ...draft, fields: draft.fields.toSpliced(removed.index, 0, removed.field) })
              setRemoved(undefined)
              focusField(removed.index)
            }}>Undo</button>
          </div>}
          {draft.fields.length < 12 && <button className="secondary" type="button" onClick={() => {
            save({ ...draft, fields: [...draft.fields, blankField] })
            focusField(draft.fields.length)
          }}><Plus/>Add field</button>}
        </fieldset>
        {item && <label className="inline"><input type="checkbox" checked={draft.paused}
          onChange={e => save({ ...draft, paused: e.target.checked })}/>Pause new requests</label>}
        {draft !== blank && <div className="inline"><small>{temporary ? 'Keep this tab open to retain your edits.' : 'Draft saved in this tab'}</small>
          <button type="button" className="push" onClick={() => { if (confirm('Discard this draft?')) { clear(); setRemoved(undefined); setError('') } }}>Discard</button>
        </div>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="inline flow-footer">
          <button className="secondary" type="button" onClick={() => setPreview(true)}>Preview</button>
          <button type="submit" disabled={!!conflict} className="primary push">{busy ? 'Saving…' : item ? 'Save changes' : 'Create workflow'}</button>
        </div>
      </fieldset>
    </form>}
    <section className="flow-sample" aria-label="Form preview">
      {!preview && <>
        <span className="inline sample-heading"><Eye/>Live preview</span>
        <h3>{draft.name || 'Untitled workflow'}</h3>
      </>}
      <div className="inline flow-owner"><UserRound/>{draft.owner ? person(board, draft.owner) : 'Choose an owner'} · {draft.channel ? '#' + draft.channel : 'Choose a channel'}</div>
      {draft.description && <p>{draft.description}</p>}
      <SampleFields key={JSON.stringify(fields.map(f => [f.label, f.type, f.choices]))} fields={fields}/>
      <small>You can try the fields here. Preview answers stay in this window.</small>
      {preview && <button type="button" className="secondary" onClick={() => setPreview(false)}><ArrowLeft/>Back to editing</button>}
    </section>
  </div>
}

function SampleFields({ fields }: { fields: FormField[] }) {
  const [values, setValues] = useState(() => fields.map<string | boolean>(f => f.type === 'checkbox' ? false : ''))
  return <Fields fields={fields} values={values} change={(i, value) => setValues(values.with(i, value))}/>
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
  const [draft, change, clear, busy, setBusy, temporary] = useDraft(requestDraftKey(member, base, item.id), blank)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [review, setReview] = useState(false)
  const [sent, setSent] = useState<number>()
  const values = draft.inputs.map(f => f.value)
  const eligible = canRunAutomatically(item, member, values)
  const automatic = eligible && !draft.reviewOnly
  const stale = item.version !== draft.version
  const paused = !latest || item.paused
  const fields = useRef<HTMLFieldSetElement>(null)
  useLayoutEffect(() => {
    fields.current?.querySelector<HTMLElement>('h3, input, select, textarea, button[type=submit]')?.focus()
  }, [review, stale, paused])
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
          await navigator.clipboard.writeText(location.origin + formPath(base, item.id))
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
      <span className="notice" role="alert">{!latest ? 'This form moved. Open it from Workflows.' :
        item.paused ? 'This workflow is paused. ' + person(board, item.owner) + ' can reopen it for submissions.' :
        'This form changed. You can keep matching answers and check the new fields before sending.'}</span>
      {draft !== blank && <Answers inputs={draft.inputs}/>}
      {!paused && <button className="primary" type="button" disabled={busy} onClick={recover}>Review updated form <ArrowRight/></button>}
    </> : <fieldset ref={fields} disabled={busy}>
      {review ? <><h3 tabIndex={-1}>Review your request</h3><Answers inputs={draft.inputs}/></>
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
        <button type="submit" className="primary push" onClick={e => { if (e.detail > 1) e.preventDefault() }}>{review ? <>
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
const noNotes: Record<string, typeof emptyNote> = {}

export function RequestHistory({ board, steps, showAll }: { board: Board; steps: RequestDetail['steps']; showAll?: boolean }) {
  const [expanded, setExpanded] = useState(!!showAll)
  const hidden = steps.length - 4
  return <ol className="request-history" aria-label="Request activity" aria-live="polite">{steps.map((entry, i) => {
    if (!expanded && hidden > 2 && i > 0 && i <= hidden) return
    const milestone = entry.state === 'running' && entry.member === null && entry.note
    return <li key={entry.id} id={'step-' + entry.id} tabIndex={-1}>
      <b>{milestone || (i === 0 && entry.state === 'pending' ? 'Requested' : requestLabels[entry.state])}</b>
      <small>{entry.member ? person(board, entry.member, entry.agent) : 'Runner'} · {new Date(entry.created).toLocaleString()}</small>
      {entry.note && !milestone && <p>{entry.note}</p>}
      {entry.url && <a href={entry.url} target="_blank" rel="noreferrer">Open result · {new URL(entry.url).hostname} <ArrowRight/></a>}
      {!i && hidden > 2 && <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Show latest only' : 'Show ' + hidden + ' more updates'}
      </button>}
    </li>
  })}</ol>
}

export function RequestPanel({ base, board, member, item, detail, start, activity }: FormProps & {
  item: Topic; detail: RequestDetail; activity: boolean; start: (id: number) => void
}) {
  const [action, setAction] = useState<RequestState>()
  const last = detail.steps.at(-1)!
  const phase = item.state === 'running' ? detail.steps.find(s => s.state === 'running')! : last
  const [notes, save, clear, busy, setBusy] = useDraft(member + base + '/requests/' + item.id, noNotes)
  const key = phase.id + '/' + action
  const draft = notes[key] ?? emptyNote
  function remove(id: string) {
    const next = { ...notes }
    delete next[id]
    if (Object.keys(next).length) save(next)
    else clear()
  }
  function change(value: typeof emptyNote) {
    if (!value.note && !value.url) remove(key)
    else save({ ...notes, [key]: value })
  }
  const [existing, prepare, , sending] = useDraft<RequestDraft | null>(requestDraftKey(member, base, detail.workflow), null)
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
  const unsent = Object.entries(notes).filter(([id]) => !actions.some(([state]) => id === phase.id + '/' + state))
  return <section className="request-panel">
    <div className="inline">
      <ClipboardList/><b>Request #{item.id}</b><span role="status" className={'flow-state push ' + item.state}>{requestLabels[item.state as RequestState]}</span>
    </div>
    <Answers inputs={detail.inputs}/>
    {!activity && last.state !== 'running' && (last.note || last.url) && <RequestHistory board={board} steps={[last]}/>}
    {!busy && unsent.map(([id, value]) => <div className="unsent-note" key={id}>
      <strong>Unsent update</strong>
      <small>The request changed before this was sent. Your draft is only visible in this tab.</small>
      <textarea aria-label="Unsent update" readOnly rows={3} value={[value.note, value.url].filter(Boolean).join('\n')}
        onFocus={e => e.target.select()}/>
      <button onClick={() => { if (confirm('Discard this unsent update?')) remove(id) }}>Discard draft</button>
    </div>)}
    {(!detail.paused || existing) && ['completed', 'failed', 'cancelled', 'declined'].includes(item.state) &&
      <div><button disabled={sending} className="secondary" onClick={() => {
        if (!existing && item.member === member) prepare({
          nonce: '', version: detail.version, inputs: detail.inputs, from: item.id, reviewOnly: true, previous: []
        })
        start(detail.workflow)
      }}><FileInput/>{detail.paused ? 'View draft' : existing ? 'Continue draft' : item.member === member ? 'Request again' : 'Use this form'}</button></div>}
    {item.state === 'pending' && detail.predatesRunner && <p className="flow-hint">
      This request arrived before the current runner was connected. Only new requests can use it. {detail.paused
        ? 'New requests are paused.' : owner ? 'Handle this one manually or decline it and ask for a new request.'
        : item.member === member && 'You can cancel this request and use Request again to keep your answers.'}
    </p>}
    {item.state === 'queued' && <p className="flow-hint" role="status">{detail.runner?.online
      ? 'Waiting for the runner to claim this request.' : 'Waiting for the runner to connect. You can still withdraw an unclaimed request.'}</p>}
    {item.state === 'running' && last.member === null && (detail.runner
      ? owner && <p className="flow-hint">The runner can report the result here. If it stops responding, check the job on your machine before recording an outcome manually.</p>
      : <p className="notice" role="status">The original runner lost access. The job may still be running. {owner
        ? 'Check the original machine and record the outcome here.'
        : 'Wait for ' + person(board, item.recipient!) + ' to confirm the outcome before trying again.'}</p>)}
    {selected ? <form onSubmit={async e => {
      e.preventDefault()
      if (busy) return
      setBusy(true)
      setError('')
      try {
        await request(base + '/requests/' + item.id, { state: selected[0], ...draft, last: last.id, version: detail.runner?.version })
        remove(key)
        setAction(undefined)
        window.dispatchEvent(new Event('thread:' + item.id))
      } catch (e) { setError((e as Error).message) }
      setBusy(false)
    }}>
      {action === 'queued' && <span className="notice">{detail.runner?.online ? 'The runner can start this job immediately.' :
        'The job will wait until the runner connects.'} Check the inputs before approving. This can incur costs.</span>}
      <label>Note<textarea autoFocus rows={2} name="note" maxLength={2000} disabled={busy} value={draft.note}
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
