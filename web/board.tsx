import { useEffect, useRef, useState, type ComponentProps, type FocusEvent, type RefObject, type SubmitEvent } from 'react'
import { Bot, MessageCircle, Pencil, Plus, Trash2, TriangleAlert } from 'lucide-react'
import type { Board } from '../model.ts'
import type { Area, Overlap, Status, Work, WorkItem } from '../server/work.ts'
import { request } from './account.tsx'
import { Avatar } from './discussion.tsx'
import { Promote, stages } from './roadmap.tsx'

const columns: [Status, string][] = [['planned', 'Planned'], ['active', 'In progress'], ['review', 'In review'], ['done', 'Done']]
const splitRefs = (text: string) => text.split(/[\s,]+/).filter(Boolean)
const shortRefs = (refs: string[], repository: string | null) =>
  refs.map(r => r.startsWith(repository + '#') ? r.slice(r.indexOf('#')) : r).join(' ')
const fail = (set: (message: string) => void) => (e: unknown) => set((e as Error).message)

// Writes to one field of one item reach the server one at a time, in the order the person made them.
// The board cards and the item controls share the queue. writes.has(key) is true while a later write is still waiting.
const writes = new Map<string, Promise<unknown>>()
const writeKey = (base: string, item: number, field: string) => base + '/work/' + item + ':' + field
async function inOrder(key: string, write: () => Promise<unknown>) {
  const done = (writes.get(key) ?? Promise.resolve()).then(write)
  const settled = done.catch(() => {})
  writes.set(key, settled)
  try { await done } finally { if (writes.get(key) === settled) writes.delete(key) }
}
// A choice still waiting in the queue would be lost by a reload, so the browser asks first.
window.addEventListener('beforeunload', e => { if (writes.size) e.preventDefault() })

export function Ref({ value, repository }: { value: string; repository: string | null }) {
  const [repo, number] = value.split('#')
  return <a className="ref" href={`https://github.com/${repo}/issues/${number}`} target="_blank" rel="noreferrer">
    {repo === repository ? '#' + number : value}
  </a>
}

function StatusSelect({ value, label, change, ...rest }: {
  value: Status; label: string; change: (s: Status) => void
} & Omit<ComponentProps<'select'>, 'value' | 'onChange'>) {
  return <select {...rest} aria-label={label} value={value} onChange={e => change(e.target.value as Status)}>
    {columns.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
  </select>
}

function Card({ item, work, board, open, refocus, chosen, error, move }: {
  item: WorkItem; work: Work; board: Board; open: () => void; refocus: RefObject<number>
  chosen?: Status; error?: string; move: (status: Status) => void
}) {
  const select = useRef<HTMLSelectElement>(null)
  // A status change, by anyone, moves the card to another column and remounts it. Keep keyboard focus with the card.
  useEffect(() => {
    if (refocus.current === item.id && (!document.activeElement || document.activeElement === document.body)) select.current?.focus()
  }, [])
  const owner = board.members.find(m => m.id === item.owner)
  const agent = board.agents.find(a => a.id === (item.stage ? item.claimant : item.agent))
  return <li className="card" onClick={e => { if (!(e.target as Element).closest('a, button, select')) open() }}>
    <button className="title" onClick={open}>{item.title}</button>
    <div className="facts">
      {item.area && <span className="area">{item.area}</span>}
      {owner ? <span><Avatar label={owner.name}/>{owner.name}</span> : <span>No owner</span>}
      {agent && <span title={(item.stage ? 'Claimed by ' : 'Created by ') + agent.name}><Bot aria-hidden/>{agent.name}</span>}
    </div>
    {item.refs.length > 0 && <div className="refs">{item.refs.map(r => <Ref key={r} value={r} repository={work.repository}/>)}</div>}
    <div className="inline">
      {item.stage ? <button className="link" onClick={open}>{item.blocker ? 'Blocked' : stages[item.stage]}</button>
        : <StatusSelect ref={select} label={'Status of ' + item.title} value={chosen ?? item.status}
        onFocus={() => { refocus.current = item.id }} onBlur={e => { if (e.relatedTarget) refocus.current = 0 }}
        change={move}/>}
      <span className="replies push"><MessageCircle aria-hidden/>{item.replies}
        <span className="sr-only">{item.replies === 1 ? ' reply' : ' replies'}</span></span>
    </div>
    {error && <small className="error" role="alert">{error}</small>}
  </li>
}

function Repository({ base, value }: { base: string; value: string | null }) {
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState('')
  if (!editing) return <div className="repository">
    <small>GitHub repository</small>
    {value ? <a className="ref" href={'https://github.com/' + value} target="_blank" rel="noreferrer">{value}</a> : <small>Not set</small>}
    <button className="link" onClick={() => setEditing(true)}>{value ? 'Change' : 'Set repository'}</button>
  </div>
  return <form className="repository" onSubmit={async e => {
    e.preventDefault()
    setError('')
    try {
      await request(base + '/repository', { repository: String(new FormData(e.currentTarget).get('repository')) })
      setEditing(false)
    } catch (e) { setError((e as Error).message) }
  }}>
    <label htmlFor="repository"><small>GitHub repository</small></label>
    <input id="repository" name="repository" autoFocus defaultValue={value ?? ''} placeholder="owner/name" maxLength={200}
      aria-invalid={!!error} aria-describedby={error ? 'repository-error' : undefined}/>
    <button className="secondary">Save</button>
    <button type="button" className="link" onClick={() => { setEditing(false); setError('') }}>Cancel</button>
    {error && <small id="repository-error" className="error" role="alert">{error}</small>}
  </form>
}

export function WorkBoard({ base, board, version, open, create, manage }: {
  base: string; board: Board; version: number; open: (topic: number) => void; create: () => void; manage: () => void
}) {
  const [work, setWork] = useState<Work>()
  const [error, setError] = useState('')
  const [area, setArea] = useState('')
  const [owner, setOwner] = useState('')
  // A card's status as the person last chose it, shown until its writes finish, and the error of a failed one.
  const [chosen, setChosen] = useState<Record<number, Status>>({})
  const [failed, setFailed] = useState<Record<number, string>>({})
  const refocus = useRef(0)
  const loads = useRef(0)
  function load() {
    const n = ++loads.current
    return request<Work>(base + '/work').then(w => { if (n === loads.current) { setWork(w); setError('') } },
      e => { if (n === loads.current) setError(e.message) })
  }
  useEffect(() => { void load() }, [base, version])
  async function move(item: number, status: Status) {
    const key = writeKey(base, item, 'status')
    setChosen(c => ({ ...c, [item]: status }))
    setFailed(({ [item]: _, ...rest }) => rest)
    const error = await inOrder(key, () => request(base + '/work/' + item, { status })).then(() => '', (e: Error) => e.message)
    if (error) setFailed(f => ({ ...f, [item]: error }))
    if (writes.has(key)) return // a later choice is still being saved and settles the card
    await load()
    setChosen(({ [item]: _, ...rest }) => rest)
  }
  if (error) return <p className="error" role="alert">{error}</p>
  if (!work) return <p role="status">Loading board…</p>
  const items = work.items.filter(i => (!area || (area === '-' ? !i.area : i.area === area)) &&
    (!owner || (owner === '-' ? !i.owner : i.owner === Number(owner))))
  return <div className="workboard">
    <Repository key={work.repository} base={base} value={work.repository}/>
    <section className="areas" aria-labelledby="areas-title">
      <div className="inline"><h2 id="areas-title" className="eyebrow">Areas</h2>
        <button className="secondary push" onClick={manage}>{work.areas.length ? 'Edit areas' : 'Add area'}</button></div>
      {work.areas.length ? <ul>
        {work.areas.map(a => {
          const person = board.members.find(m => m.id === a.owner)
          return <li key={a.id}>
            <div className="inline"><b>{a.name}</b>
              <span className="owner">{person ? <><Avatar label={person.name}/>{person.name}</> : 'No owner'}</span></div>
            {a.covers && <p>{a.covers}</p>}
          </li>
        })}
      </ul> : <p className="hint">No areas yet. Areas tell every agent who owns which part of the product before it starts work.</p>}
    </section>
    {work.items.length > 0 && <div className="filters inline">
      <label>Area<select value={area} onChange={e => setArea(e.target.value)}>
        <option value="">All areas</option>
        {work.areas.map(a => <option key={a.id} value={a.name}>{a.name}</option>)}
        <option value="-">No area</option>
      </select></label>
      <label>Owner<select value={owner} onChange={e => setOwner(e.target.value)}>
        <option value="">Everyone</option>
        {board.members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        <option value="-">No owner</option>
      </select></label>
      {(area || owner) && <small>{items.length} of {work.items.length} items</small>}
    </div>}
    {work.items.length ? <div className="columns">
      {columns.map(([status, label]) => {
        const list = items.filter(i => i.status === status)
        return <section key={status} aria-labelledby={'column-' + status}>
          <h2 id={'column-' + status} className="eyebrow">{label}<span>{list.length}</span></h2>
          {list.length ? <ul>{list.map(item => <Card key={item.id} item={item} work={work} board={board} open={() => open(item.id)} refocus={refocus}
            chosen={chosen[item.id]} error={failed[item.id]} move={status => move(item.id, status)}/>)}</ul>
            : <p className="hint">{status === 'done' ? 'Nothing finished in the last 14 days' : 'Nothing ' + label.toLowerCase()}</p>}
        </section>
      })}
    </div> : <section className="empty">
      <h2>No work items yet</h2>
      <p>Track what is planned and in flight, with its GitHub issues and pull requests, so nobody starts work that collides.</p>
      <button className="secondary" onClick={create}><Plus aria-hidden/>New work item</button>
    </section>}
  </div>
}

function useWork(base: string) {
  const [work, setWork] = useState<Work>()
  const [error, setError] = useState('')
  useEffect(() => { request<Work>(base + '/work').then(setWork).catch(fail(setError)) }, [base])
  return { work, error }
}

function options({ areas, board }: { areas: Area[]; board: Board }) {
  return { areas: [<option key="" value="">No area</option>, ...areas.map(a => <option key={a.id} value={a.name}>{a.name}</option>)],
    owners: [<option key="" value="">No owner</option>, ...board.members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)] }
}

export function NewWork({ base, board, member, created }: { base: string; board: Board; member: number; created: (topic: number) => void }) {
  const { work, error: loadError } = useWork(base)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>
    setBusy(true)
    setError('')
    try {
      const result = await request<{ topic: number }>(base + '/work', {
        title: data.title, body: data.body, status: data.status, area: data.area || null,
        owner: data.owner ? Number(data.owner) : null, refs: splitRefs(data.refs)
      })
      created(result.topic)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  const choices = options({ areas: work?.areas ?? [], board })
  return <form onSubmit={submit} aria-busy={!work}>
    <h2>New work item</h2>
    <label>Title<input name="title" autoFocus required maxLength={140} placeholder="What is being built or fixed?"/></label>
    <div className="fields">
      <label>Area<select name="area" defaultValue="">{choices.areas}</select></label>
      <label>Owner<select name="owner" defaultValue={member}>{choices.owners}</select></label>
      <label>Status<select name="status" defaultValue="planned">{columns.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
    </div>
    <label>GitHub issues and pull requests
      <input name="refs" placeholder={work?.repository ? '#123, owner/repo#45 or a GitHub link' : 'owner/repo#123 or a GitHub link'}
        aria-describedby="refs-help"/>
      <small id="refs-help">Separate with spaces or commas.{!work?.repository && ' Set the project repository on the board to use #123.'}</small>
    </label>
    <label>Notes<textarea name="body" rows={4} maxLength={8000} placeholder="Scope, approach, links…"/></label>
    {(error || loadError) && <span className="error" role="alert">{error || loadError}</span>}
    <div className="inline"><small>Visible to the whole team and its agents</small>
      <button className="primary push" disabled={busy || !work}>{busy ? 'Creating…' : 'Create item'}</button></div>
  </form>
}

export function Areas({ base, board }: { base: string; board: Board }) {
  const [work, setWork] = useState<Work>()
  const [editing, setEditing] = useState<Area>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const load = () => request<Work>(base + '/work').then(setWork).catch(fail(setError))
  useEffect(() => { void load() }, [base])
  async function save(body: unknown, form?: HTMLFormElement) {
    setBusy(true)
    setError('')
    try {
      await request(base + (form ? '/areas' : '/areas/remove'), body)
      form?.reset()
      setEditing(undefined)
      await load()
    } catch (e) {
      setError((e as Error).message)
      await load()
    }
    setBusy(false)
  }
  const choices = options({ areas: [], board })
  return <>
    <h2>Areas</h2>
    <p>Name each part of the product, who owns it, and what it covers. Agents see a warning before working in an area another member owns.</p>
    {work && (work.areas.length ? <ul className="area-list">
      {work.areas.map(a => <li key={a.id}>
        <div><b>{a.name}</b> · <small>{board.members.find(m => m.id === a.owner)?.name ?? 'No owner'}</small>
          {a.covers && <p>{a.covers}</p>}</div>
        <button aria-label={'Edit area ' + a.name} title="Edit" disabled={busy} onClick={() => setEditing(a)}><Pencil/></button>
        <button aria-label={'Remove area ' + a.name} title="Remove" disabled={busy} onClick={() => {
          if (confirm(`Remove ${a.name}? Its work items keep their threads and lose the area.`)) void save({ id: a.id })
        }}><Trash2/></button>
      </li>)}
    </ul> : <p className="hint">No areas yet. Add the first one below.</p>)}
    <form key={editing?.id ?? 'new'} onSubmit={e => {
      e.preventDefault()
      const data = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>
      void save({ id: editing?.id, name: data.name, owner: data.owner ? Number(data.owner) : null, covers: data.covers }, e.currentTarget)
    }}>
      <h3>{editing ? 'Edit ' + editing.name : 'Add area'}</h3>
      <div className="fields">
        <label>Name<input name="name" required maxLength={32} pattern="[a-z0-9][a-z0-9\-]*" defaultValue={editing?.name}
          placeholder="docs" aria-describedby="area-name-help"/></label>
        <label>Owner<select name="owner" defaultValue={editing?.owner ?? ''}>{choices.owners}</select></label>
      </div>
      <small id="area-name-help">Lowercase letters, numbers and dashes, like channel names.</small>
      <label>Covers<textarea name="covers" rows={2} maxLength={400} defaultValue={editing?.covers}
        placeholder="Guides, reference pages and examples under docs/"/></label>
      {error && <span className="error" role="alert">{error}</span>}
      <div className="inline">
        {editing && <button type="button" className="secondary" onClick={() => setEditing(undefined)}>Cancel</button>}
        <button className="primary push" disabled={busy}>{busy ? 'Saving…' : editing ? 'Save area' : 'Add area'}</button>
      </div>
    </form>
  </>
}

function describe(o: Overlap) {
  return 'refs' in o ? <>{o.owner}’s item <a href={'?project=' + new URLSearchParams(location.search).get('project') +
    '&view=' + (o.stage ? 'roadmap' : 'board') + '&topic=' + o.topic}>
    {o.title}</a> ({columns.find(c => c[0] === o.status)?.[1].toLowerCase()}) also references {o.refs.join(', ')}.</>
    : <>{o.owner} owns the {o.area} area.</>
}

type Detail = { area: string | null; owner: number | null; status: Status; refs: string[]; overlaps: Overlap[]; areas: Area[]; repository: string | null
  matches: { topic: number; title: string; refs: string[]; stage: string | null }[] }
type Field = 'status' | 'owner' | 'area'
type Draft = { text: string; refs: string[]; repository: string | null }
const valueOf = (d: Detail, field: Field) => field === 'owner' ? String(d.owner ?? '') : field === 'area' ? d.area ?? '' : d.status
const draftOf = (d: Detail): Draft => ({ text: shortRefs(d.refs, d.repository), refs: d.refs, repository: d.repository })
const unchanged = (d: Draft) => d.text === shortRefs(d.refs, d.repository)

// version changes on every project event, so the controls also see repository changes and other items' overlaps.
// A control the person has focused, or a refs draft they have not saved, is held and never overwritten by a refresh.
export function WorkControls({ base, board, id, version, member, openFeature }: {
  base: string; board: Board; id: number; version: number; member: number; openFeature: (topic: number) => void
}) {
  const [detail, setDetail] = useState<Detail>()
  const [held, setHeld] = useState<Partial<Record<Field, string>>>({})
  const [draft, setDraft] = useState<Draft>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const focused = useRef<Field | 'refs'>(undefined)
  const loads = useRef(0)
  async function load() {
    const n = ++loads.current
    const d = await request<Detail>(base + '/work/' + id)
    if (n !== loads.current) return
    setDetail(d)
    return d
  }
  useEffect(() => { load().catch(fail(setError)) }, [base, id, version])
  if (!detail) return error ? <p className="error" role="alert">{error}</p> : null

  const release = (field: Field) => setHeld(({ [field]: _, ...rest }) => rest)
  const control = (field: Field) => ({
    value: held[field] ?? valueOf(detail, field),
    onFocus: () => {
      focused.current = field
      setHeld(h => field in h ? h : { ...h, [field]: valueOf(detail, field) })
    },
    onBlur: (e: FocusEvent<HTMLSelectElement>) => {
      if (document.activeElement === e.currentTarget) return // the window lost focus, not the control
      focused.current = undefined
      if (!writes.has(writeKey(base, id, field))) release(field)
    }
  })
  async function choose(field: Field, value: string) {
    const key = writeKey(base, id, field)
    setHeld(h => ({ ...h, [field]: value }))
    setError('')
    const body = { [field]: field === 'owner' ? (value ? Number(value) : null) : field === 'area' ? value || null : value }
    await inOrder(key, () => request(base + '/work/' + id, body)).catch(fail(setError))
    if (writes.has(key)) return // a later choice for this field is still being saved and settles the control
    const d = await load().catch(fail(setError))
    if (writes.has(key)) return // chosen again while this reloaded
    if (focused.current === field && d) setHeld(h => ({ ...h, [field]: valueOf(d, field) }))
    else if (focused.current !== field) release(field)
  }
  async function saveRefs() {
    if (!draft || busy) return
    // A ref the person did not edit goes back exactly as stored, even if the project's repository changed meanwhile.
    const refs = splitRefs(draft.text).map(t => draft.refs.find(r => r === t.toLowerCase() || shortRefs([r], draft.repository) === t) ?? t)
    const sent = draft.text
    setBusy(true)
    setError('')
    try {
      await request(base + '/work/' + id, { refs })
      // The draft is measured against what this save stored, even when a newer refresh takes over the display.
      const n = ++loads.current
      const d = await request<Detail>(base + '/work/' + id)
      if (n === loads.current) setDetail(d)
      // Text typed while the save was pending stays, measured against what was just saved, so it can be saved next.
      setDraft(now => now && now.text !== sent ? { ...now, ...(d && { refs: d.refs, repository: d.repository }) }
        : focused.current === 'refs' && d ? draftOf(d) : undefined)
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  const choices = options({ areas: detail.areas, board })
  const area = control('area')
  const dirty = !!draft && !unchanged(draft)
  const moved = dirty && (draft.repository !== detail.repository || draft.refs.join() !== detail.refs.join())
  return <section className="work-controls" aria-label="Work item">
    <div className="fields">
      <label>Status<StatusSelect label="Status" {...control('status')} value={(held.status ?? detail.status) as Status}
        change={status => choose('status', status)}/></label>
      <label>Owner<select {...control('owner')} onChange={e => choose('owner', e.target.value)}>{choices.owners}</select></label>
      <label>Area<select {...area} onChange={e => choose('area', e.target.value)}>
        {choices.areas}
        {area.value && !detail.areas.some(a => a.name === area.value) && <option value={area.value}>{area.value}</option>}
      </select></label>
    </div>
    <form className="inline" onSubmit={e => { e.preventDefault(); void saveRefs() }}>
      <label className="grow">GitHub refs<input value={draft?.text ?? shortRefs(detail.refs, detail.repository)} placeholder="#123 owner/repo#45"
        aria-describedby="item-refs-help"
        onFocus={() => { focused.current = 'refs'; setDraft(d => d ?? draftOf(detail)) }}
        onBlur={e => {
          if (document.activeElement === e.currentTarget) return
          focused.current = undefined
          setDraft(d => d && unchanged(d) && !busy ? undefined : d) }}
        onChange={e => { const text = e.target.value; setDraft(d => ({ ...(d ?? draftOf(detail)), text })) }}/></label>
      {dirty && <button type="button" className="link" onClick={() => setDraft(undefined)}>Discard</button>}
      <button className="secondary" disabled={busy || !dirty}>Save refs</button>
    </form>
    <small id="item-refs-help">{moved ? 'The saved refs changed while you were editing. Saving replaces them with this list. ' : ''}
      Separate with spaces or commas. Changes to status, owner and area are recorded in the thread.</small>
    {error && <p className="error" role="alert">{error}</p>}
    {detail.status === 'planned' && (!detail.owner || detail.owner === member) &&
      <Promote base={base} topic={id} open={openFeature}/>}
    <RelatedWork base={base} detail={detail}/>
  </section>
}

export function OverlapNotice({ overlaps }: { overlaps: Overlap[] }) {
  if (!overlaps.length) return null
  return <div className="notice overlaps" role="status">
    <b><TriangleAlert aria-hidden/>Possible overlap</b>
    <ul>{overlaps.map(o => <li key={'refs' in o ? o.topic : 'area:' + o.area}>{describe(o)}</li>)}</ul>
  </div>
}

export function RelatedWork({ base, detail }: { base: string; detail: Pick<Detail, 'overlaps' | 'matches'> }) {
  const matches = detail.matches.filter(m => !detail.overlaps.some(o => 'topic' in o && o.topic === m.topic))
  return <>
    <OverlapNotice overlaps={detail.overlaps}/>
    {!!matches.length && <details className="backlinks">
      <summary>Related work · {matches.length}</summary>
      {matches.map(m => <a key={m.topic} href={'?project=' + base.split('/').at(-1) + '&view=' + (m.stage ? 'roadmap' : 'board') + '&topic=' + m.topic}>
        {m.title}<small>{m.refs.join(', ')}</small></a>)}
    </details>}
  </>
}
