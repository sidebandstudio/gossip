import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Bot, Check, ChevronDown, CircleDot, CircleDashed, ClipboardCheck, Copy, ExternalLink,
  GitPullRequest, Image, Link2, MessageCircle, MessagesSquare, Pencil, Plus, Search, UserRound, X } from 'lucide-react'
import type { Board, Reply, Topic } from '../model.ts'
import type { PlanDetail, roadmap, Stage } from '../server/handoff.ts'
import type { Area, Overlap, Status } from '../server/work.ts'
import { request } from './account.tsx'
import { PostBody } from './documents.tsx'
import { useDraft } from './draft.ts'
import './roadmap.css'

export const stages = { discuss: 'Discuss', ready: 'Queued', building: 'Building', review: 'Review', shipped: 'Shipped' }
const tabs = ['Board', 'Agent queue', 'Shipped'] as const
type Props = {
  base: string; board: Board; member: number; version: number; topic: number; open: (id: number) => void
}
type Feature = ReturnType<typeof roadmap>[number]
export type PlanWork = {
  plan: PlanDetail; areas: Area[]; overlaps: Overlap[]
  matches: { topic: number; title: string; refs: string[]; status: Status; stage: Stage | null }[]
}
export type Backlink = Pick<Topic, 'id' | 'title' | 'channel' | 'kind' | 'onRoadmap'> & { reply: number; excerpt?: string }

const github = (ref: string) => 'https://github.com/' + ref.replace('#', '/pull/')
const number = (ref: string) => ref.slice(ref.indexOf('#'))

function Person({ board, id }: { board: Props['board']; id: number }) {
  const name = board.members.find(m => m.id === id)?.name ?? 'Member ' + id
  return <span className="rm-person"><span aria-hidden className={'avatar tint' + (id % 5)}>{name.slice(0,1).toUpperCase()}</span>{name}</span>
}

function Identity({ board, member, agent }: Pick<Props, 'board' | 'member'> & { agent: number | null }) {
  const human = board.members.find(m => m.id === member)?.name ?? 'Member ' + member
  const bot = board.agents.find(a => a.id === agent)
  return agent ? <span className="rm-bot"><Bot/>Agent · {bot?.name ?? '#' + agent} <small>for {human}</small></span>
    : <span className="rm-person"><UserRound/>Human · {human}</span>
}

function PR({ value }: { value: string }) {
  return <a className="rm-pr" title={value} target="_blank" rel="noreferrer" href={github(value)}><GitPullRequest/>{number(value)}</a>
}

function Sheet({ close, children }: { close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = ref.current!
    node.querySelector('input[name="title"]')?.setAttribute('autofocus', '')
    node.showModal()
    return () => node.close()
  }, [])
  return <dialog className="rm-sheet" ref={ref} aria-labelledby="rm-title" onCancel={close}
    onClickCapture={e => {
      for (const menu of e.currentTarget.querySelectorAll<HTMLDetailsElement>('.rm-tools[open]')) {
        if (!menu.contains(e.target as Node)) menu.open = false
      }
    }}
    onKeyDown={e => {
      const menu = (e.target as Element).closest<HTMLDetailsElement>('.rm-tools[open]')
      if (menu && e.key === 'Escape') {
        e.preventDefault()
        menu.open = false
        menu.querySelector('summary')?.focus()
      }
    }}
    onClick={e => { if (e.target === e.currentTarget) close() }}>
    <div className="rm-inside">
      <button className="close" aria-label="Close feature" onClick={close}><X/></button>{children}
    </div>
  </dialog>
}

const lanes = {
  discuss: { label: 'Discuss', icon: MessagesSquare, empty: 'No ideas in discussion' },
  queue: { label: 'Build', icon: CircleDashed, empty: 'Nothing queued or building' },
  review: { label: 'Review', icon: GitPullRequest, empty: 'Nothing awaiting review' },
  shipped: { label: 'Shipped', icon: Check, empty: 'No releases recorded yet' }
}

function Lane({ base, board, version, open, view, query, list }: Pick<Props, 'base' | 'board' | 'version' | 'open'> & {
  view: keyof typeof lanes; query: string; list?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const lane = useRef<HTMLElement>(null)
  const [requested, setRequested] = useState(0)
  const [page, setPage] = useState<{ rows: Feature[]; offset: number }>()
  const { rows, offset = 0 } = page ?? {}
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let live = true
    const params = new URLSearchParams({ view, offset: String(requested), q: query })
    const timer = setTimeout(() => {
      request<Feature[]>(base + '/roadmap?' + params).then(data => {
        if (!live) return
        if (!data.length && requested) setRequested(requested - 40)
        else setPage({ rows: data, offset: requested })
        setError('')
      }).catch(e => { if (live) setError(e.message) })
    }, query ? 150 : 0)
    return () => { live = false; clearTimeout(timer) }
  }, [base, view, query, requested, version, retry])

  function move(next: number) {
    setRequested(next)
    lane.current?.focus({ preventScroll: true })
    lane.current?.scrollIntoView({ block: 'start' })
  }

  const { label, icon: Icon, empty } = lanes[view]
  const total = rows?.[0]?.total ?? 0
  const fold = view === 'discuss' && !query && !offset && total > 3
  const items = rows?.slice(0, fold && !expanded ? 3 : 40)
  function card(f: Feature) {
    const agent = board.agents.find(a => a.id === f.claimant)
    return <article key={f.topic} className="rm-card">
      <button className="rm-name" onClick={() => open(f.topic)}>{f.title}</button>
      <div className="rm-facts">
        <Person board={board} id={f.owner}/>
        {agent && f.stage === 'building' ? <span className="rm-bot"><Bot/>Agent · {agent.name}</span>
          : f.stage === 'ready' ? <span className="rm-bot"><Bot/>Queued · {f.priority}</span>
          : f.stage === 'discuss' && f.creatorAgent ? <span className="rm-bot"><Bot/>Agent idea</span>
          : f.pr ? <PR value={f.pr}/> : f.design ? <a href={f.design} target="_blank" rel="noreferrer"><Image/>Mock</a>
          : f.stage === 'review' ? <span className="rm-review"><ClipboardCheck/>Result</span>
          : f.replies > 0 && <span><MessageCircle/>{f.replies}</span>}
      </div>
      {f.blocker && <p className="rm-blocked">Blocked · {f.blocker}</p>}
    </article>
  }

  return <section ref={lane} tabIndex={-1} aria-label={list && view === 'queue' ? 'Agent queue' : label}
    aria-busy={requested !== offset && !error} className={list ? 'rm-list' : undefined}>
    {!list && <h2><Icon/>{label}<small>{rows && total}</small>{view === 'discuss' &&
      <button aria-label="Add idea" onClick={() => open(-1)}><Plus/></button>}</h2>}
    {list && view === 'queue' && <p>An owner’s agents can claim queued briefs in priority order. Discussion stays off the queue.</p>}
    {error && <p className="error" role="alert">{error} <button onClick={() => setRetry(n => n + 1)}>Retry</button></p>}
    {!items ? !error && <p role="status">Loading…</p> : !items.length ? <p className="rm-empty">{query ? 'No matches' : empty}</p>
      : !list ? items.map(card) : items.map(f => <div key={f.topic} className="rm-line">
        <small>{f.release || f.priority}</small>
        <button className="rm-name" onClick={() => open(f.topic)}>{f.title}</button>
        <Person board={board} id={f.owner}/>
        {f.pr ? <PR value={f.pr}/> : f.shipped ? <time>{new Date(f.shipped).toLocaleDateString()}</time>
          : <span className="rm-bot"><Bot/>{f.claimant ? 'Agent · ' + (f.agentName ?? f.claimant) : 'Awaiting pickup'}</span>}
        {f.blocker && <span className="rm-blocked">Blocked · {f.blocker}</span>}<ArrowRight/>
      </div>)}
    {fold && <button className="rm-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <ChevronDown/>{expanded ? 'Show less' : Math.min(40, total) - 3 + ' more ' + (total === 4 ? 'idea' : 'ideas')}</button>}
    {(!fold || expanded) && total > 40 && <div className="pager">
      <button disabled={!offset || requested !== offset} onClick={() => move(offset - 40)}><ArrowLeft/>Previous</button>
      <small>{offset + 1}–{Math.min(offset + 40, total)}</small>
      <button disabled={offset + 40 >= total || requested !== offset} onClick={() => move(offset + 40)}>Next<ArrowRight/></button>
    </div>}
  </section>
}

export function Roadmap({ notice, children, ...props }: Props & { notice: ReactNode; children: ReactNode }) {
  const { topic, open } = props
  const [tab, setTab] = useState<typeof tabs[number]>('Board')
  const [query, setQuery] = useState('')
  const close = () => open(0)
  return <div className="roadmap">
    <div className="rm-head"><h1>Roadmap</h1>
      <label><Search/><input aria-label="Filter roadmap" placeholder="Search roadmap" maxLength={160} value={query} onChange={e => setQuery(e.target.value)} type="search"/></label>
    </div>
    <div className="rm-tabs">{tabs.map(t => <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
      {t === 'Agent queue' && <Bot/>}{t}</button>)}</div>
    {tab === 'Board'
      ? <div className="rm-lanes">{(['discuss', 'queue', 'review'] as const).map(view =>
        <Lane key={view + query} {...props} query={query} view={view}/>)}</div>
      : <Lane key={tab + query} {...props} query={query} view={tab === 'Shipped' ? 'shipped' : 'queue'} list/>}
    {!!topic && <Sheet key={topic} close={close}>
      {notice}
      {topic === -1 ? <NewIdea {...props} created={id => { setTab('Board'); setQuery(''); open(id) }} cancel={close}/> : children}
    </Sheet>}
  </div>
}

type Brief = { title: string; body: string; owner: number }

export function ApprovedBrief({ path }: { path: string }) {
  const [brief, setBrief] = useState<Brief>()
  const [error, setError] = useState('')
  return <details className="plan-original" onToggle={e => {
    if (e.currentTarget.open && !brief) request<Brief>(path).then(setBrief).catch(e => setError(e.message))
  }}>
    <summary>View approved brief</summary>
    {brief ? <><b>{brief.title}</b><PostBody body={brief.body}/></> : error || 'Loading…'}
  </details>
}

function BriefFields({ board, draft, change }: { board: Board; draft: Brief; change: (value: Partial<Brief>) => void }) {
  return <>
    <label>Feature<input name="title" required autoFocus maxLength={140} value={draft.title} onChange={e => change({ title: e.target.value })} placeholder="Daily brief"/></label>
    <label>Brief<textarea name="body" rows={5} maxLength={8000} value={draft.body} onChange={e => change({ body: e.target.value })}
      placeholder="What should someone be able to do? How will we know it works?"/></label>
    <label>Human owner<select value={draft.owner} onChange={e => change({ owner: Number(e.target.value) })}>
      {board.members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
  </>
}

type Context = Pick<Props, 'base' | 'member' | 'board'>

function NewIdea({ base, board, member, created, cancel }: Context & { created: (topic: number) => void; cancel: () => void }) {
  const [draft, update, clear, busy, setBusy, temporary] = useDraft(member + base + '/idea', {
    title: '', body: '', owner: member, channel: 'general'
  })
  const [error, setError] = useState('')
  return <form onSubmit={async e => {
    e.preventDefault()
    if (busy) return
    const form = e.currentTarget
    setBusy(true)
    try {
      const { topic } = await request<{ topic: number }>(base + '/work', { ...draft, roadmap: true })
      clear()
      if (form.isConnected) created(topic)
    } catch (e) { setError((e as Error).message) }
    finally { setBusy(false) }
  }}>
    <h2 id="rm-title">New idea</h2>
    <fieldset disabled={busy}>
      <BriefFields board={board} draft={draft} change={data => update({ ...draft, ...data })}/>
      <p>Start a discussion in <select className="rm-channel" aria-label="Channel" value={draft.channel}
        onChange={e => update({ ...draft, channel: e.target.value })}>
        {board.channels.map(c => <option key={c} value={c}>#{c}</option>)}</select>. The owner decides when an agent can pick it up.</p>
      {temporary && <small>Keep this tab open to preserve your draft.</small>}
      {error && <div className="error" role="alert">{error}</div>}
      <div className="inline">
        <button className="primary" disabled={!draft.title.trim()}>{busy ? 'Creating…' : 'Start discussion'}</button>
        <button type="button" className="secondary" onClick={cancel}>Cancel</button>
        {(draft.title || draft.body) && <button className="link push" type="button" onClick={clear}>Discard draft</button>}
      </div>
    </fieldset>
  </form>
}

export function Promote({ base, topic, open }: Pick<Props, 'base' | 'topic' | 'open'>) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <>
    <button className="link" disabled={busy} onClick={async e => {
      const button = e.currentTarget
      setBusy(true)
      try {
        await request(base + '/work/' + topic + '/roadmap', {})
        if (button.isConnected) open(topic)
      } catch (e) { setError((e as Error).message); setBusy(false) }
    }}><Link2/>{busy ? 'Adding…' : 'Add to roadmap'}</button>
    {error && <span role="alert" className="error">{error}</span>}
  </>
}

function LinkPicker({ base, f, save, cancel }: { base: string; f: PlanDetail; save: (link: { kind: string; value: string; label?: string }) => void; cancel: () => void }) {
  const [value, setValue] = useState('')
  const [kind, setKind] = useState('link')
  const [matches, setMatches] = useState<{ id: number; title: string; kind: string }[]>([])
  const [failed, setFailed] = useState(false)
  const query = value.trim()
  const pasted = URL.parse(query, location.href)
  const local = pasted && pasted.origin === location.origin && pasted.searchParams.has('topic')
  const external = /^(?:https?:|#\d|[\w.-]+\/[\w.-]+#)/i.test(query) || local
  const target = local && pasted.searchParams.get('project') === base.split('/').at(-1) && pasted.searchParams.get('topic')
  useEffect(() => {
    if (external) return
    let live = true
    const timer = setTimeout(() => request<typeof matches>(base + '/links?q=' + encodeURIComponent(query.slice(0,140)))
      .then(rows => { if (live) setMatches(rows.filter(r => r.id !== f.topic && !f.links.some(l => l.kind === 'topic' && Number(l.value) === r.id))) })
      .catch(() => { if (live) setFailed(true) }), 140)
    return () => { live = false; clearTimeout(timer) }
  }, [base, query, external, f.topic, f.version])
  return <form className="rm-box" onSubmit={e => {
    e.preventDefault()
    const label = String(new FormData(e.currentTarget).get('label') ?? '')
    if (target) save({ kind: 'topic', value: target })
    else if (external && !local) save({ kind, value: query, label })
    else if (!external && matches.length === 1) save({ kind: 'topic', value: String(matches[0].id) })
  }}>
    <div className="inline"><input autoFocus aria-label="Find or paste a link" placeholder="Find work or paste a URL or #123" value={value} maxLength={2048}
      onChange={e => {
        const input = e.target.value.trim()
        setValue(e.target.value)
        setFailed(false)
        setMatches([])
        setKind(/^https?:\/\/(www\.)?github\.com\/[^/]+\/[^/]+\/pull\//i.test(input) ? 'pull'
          : /^https?:/i.test(input) && !/github\.com\/[^/]+\/[^/]+\/issues\//i.test(input) ? 'link' : 'issue')
      }}/><button aria-label="Cancel linking" type="button" onClick={cancel}><X/></button></div>
    {local ? target ? <button className="secondary">Link thread #{target}</button> : <p>Choose a thread in this project.</p> : external ? <>
      <div className="inline"><select aria-label="Link type" value={kind} onChange={e => setKind(e.target.value)}>
        <option value="link">Web link</option><option value="design">Design</option>
        <option value="issue">Issue</option><option value="pull">Pull request</option>
      </select><input name="label" maxLength={140} aria-label="Link name" placeholder="Name (optional)"/></div>
      <button className="secondary">Add link</button>
    </> : failed ? <p role="alert">Couldn’t search. Try again.</p> : matches.length ? matches.slice(0,5).map(r =>
      <button type="button" key={r.id} onClick={() => save({ kind: 'topic', value: String(r.id) })}>
        <Link2/>{r.title}<small className="push">{r.kind}</small></button>) : <p>Search this project by title, or paste a link.</p>}
  </form>
}

type Save = (input: object, done?: () => void) => void

function Links({ base, board, open, work, backlinks, save }: Pick<Props, 'base' | 'board' | 'open'> & {
  work: PlanWork; backlinks: Backlink[]; save?: Save
}) {
  const { plan: f } = work
  const [adding, setAdding] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const list = [...f.links].sort((a,b) => Number(b.kind === 'design') - Number(a.kind === 'design'))
  const topics = new Set(list.filter(l => l.kind === 'topic').map(l => Number(l.value)))
  const matches = work.matches.filter(m => !topics.has(m.topic))
  const related = backlinks.filter(b => !topics.has(b.id) && !matches.some(m => m.topic === b.id))
  const count = list.length + related.length + matches.length
  if (!count && !save) return null
  return <section className="rm-links">
    <div className="inline">
      {!!count && <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><Link2/>{count} {count === 1 ? 'link' : 'links'}<ChevronDown/></button>}
      {save && <button className="push" onClick={() => setAdding(true)}><Plus/>Add link</button>}
    </div>
    {adding && save && <LinkPicker base={base} f={f} save={link => save({ action: 'link', links: [link] }, () => {
      setAdding(false)
      setExpanded(true)
    })} cancel={() => setAdding(false)}/>}
    {expanded && list.map(l => {
      const Icon = { github: CircleDot, issue: CircleDot, design: Image, pull: GitPullRequest, topic: Link2, link: Link2 }[l.kind]
      const person = board.members.find(m => m.id === l.member)?.name
      const agent = board.agents.find(a => a.id === l.agent)?.name
      const label = l.label || (l.kind === 'design' || l.kind === 'link' ? new URL(l.url).hostname : l.value)
      const text = <><Icon/>{l.label && ['issue','pull'].includes(l.kind) && <small>{number(l.value)}</small>}
        <span>{label}</span></>
      return <div className="rm-link" key={l.id}>
        {l.stage ? <button onClick={() => open(Number(l.value))}>{text}</button> :
          <a href={l.url} target="_blank" rel="noreferrer">{text}<ExternalLink/></a>}
        {l.status && <small>{l.status}</small>}
        {person && <small className="rm-source" title={agent ? agent + ' for ' + person : person}>
          {l.agent ? <><Bot/>Agent</> : <><UserRound/>Human</>}
        </small>}
        {l.kind === 'pull' && l.value === f.pr ? <small>Shipping PR</small> :
          save && <button aria-label={'Unlink ' + label} onClick={() => save({ action: 'unlink', id: l.id })}><X/></button>}
      </div>
    })}
    {expanded && matches.map(m => {
      const text = <><Link2/><small>Also on {m.refs.map(number).join(', ')}</small><span>{m.title}</span></>
      return <div className="rm-link" key={m.topic}>
        {m.stage ? <button onClick={() => open(m.topic)}>{text}</button> :
          <a target="_blank" rel="noreferrer" href={'?project=' + base.split('/').at(-1) + '&view=board&topic=' + m.topic}>
            {text}<ExternalLink/></a>}<small>{m.status}</small>
      </div>
    })}
    {expanded && related.map(r => <div className="rm-link" key={r.id}>
      {r.onRoadmap ? <button onClick={() => open(r.id)}><Link2/>Linked from {r.title}</button> :
        <a target="_blank" rel="noreferrer" href={'?project=' + base.split('/').at(-1) + '&topic=' + r.id + (r.reply ? '#reply-' + r.reply : '')}>
          <Link2/>Linked from {r.excerpt || r.title}<ExternalLink/></a>}
    </div>)}
  </section>
}

type Action = 'queue' | 'review' | 'ship' | 'recall' | 'edit'
type Draft = Brief & { action: Action; version: number; area: number | null; priority: string; result: string; pr: string; release: string }

export function FeatureDetail({ base, board, member, open, work, backlinks, follow, warnings, refresh, children }: Context & {
  open: Props['open']; work: PlanWork; backlinks: Backlink[]; refresh: () => void
  follow: ReactNode; warnings: ReactNode; children: ReactNode
}) {
  const { plan: f, areas } = work
  const path = base + '/work/' + f.topic + '/handoff'
  const [draft, change, clear, busy, setBusy] = useDraft<Draft | undefined>(member + path, undefined)
  const [error, setError] = useState('')
  const [copy, setCopy] = useState('')
  useEffect(() => { setCopy('') }, [f.version])
  const owner = f.owner === member
  const agent = board.agents.find(a => a.id === f.claimant)
  const design = f.links.find(l => l.kind === 'design')
  const choices = f.links.filter(l => l.kind === 'pull')
  const hasGitHubLink = f.links.some(l => l.kind === 'pull' || l.kind === 'github' || l.kind === 'issue')
  const reviewing = f.stage === 'review'
  const queued = f.stage === 'ready'
  const discuss = f.stage === 'discuss'
  const shipped = f.stage === 'shipped'
  const stale = draft && draft.version !== f.version
  function start(action: Action) {
    setError('')
    change({ action, version: f.version, title: f.title, body: f.body, owner: f.owner,
      area: areas.find(a => a.name === f.area)?.id ?? null, priority: f.priority || 'normal',
      result: f.result || '', pr: f.pr || '', release: '' })
  }
  async function save(input: object, done?: () => void) {
    if (busy || stale) return
    setBusy(true)
    setError('')
    try {
      await request(path, { version: f.version, ...input })
      clear()
      done?.()
    } catch (e) { setError((e as Error).message) }
    finally { setBusy(false); refresh() }
  }
  async function copyText(handoff = false) {
    const text = handoff
      ? `Open this Gossip feature: ${f.url}\nRead roadmap(topic=${f.topic}) and its linked work. If still ready at version ${f.version} and assigned to your member, check in and call handoff(action="claim", topic=${f.topic}, version=${f.version}, agent=<your check_in ID>). Only start after a successful claim. Stop on recall or reassignment. Report blockers via handoff and submit the result for human review.`
      : f.url
    try { await navigator.clipboard.writeText(text); setCopy(handoff ? 'handoff' : 'link') }
    catch { window.prompt(handoff ? 'Copy agent handoff' : 'Copy feature link', text) }
  }
  const labels = { edit: 'Save brief', queue: queued ? 'Save priority' : 'Queue for agent',
    review: 'Send to review', ship: 'Confirm shipped', recall: 'Return to discussion' }
  const form = owner && draft && <form className={draft.action === 'edit' ? undefined : 'rm-box'} onSubmit={e => {
    e.preventDefault()
    const { action, title, body, owner, area, priority, release, result, pr } = draft
    if (action === 'review') void save({ action, result: result.trim() || undefined, pr: pr.trim() || undefined })
    else if (action === 'edit') void save({ action, title, body, owner, area })
    else void save({ action, priority, release })
  }}>
    {stale && <div className="notice" role="alert">The handoff changed. Your draft is still here. Review the new version before continuing.
      {draft.action !== 'ship' && draft.action !== 'recall' && <button type="button"
        onClick={() => change({ ...draft, version: f.version })}>Use current version</button>}
    </div>}
    {draft.action === 'edit' && <>
      <h2 id="rm-title">Edit brief</h2>
      <BriefFields board={board} draft={draft} change={fields => change({ ...draft, ...fields })}/>
      {!!areas.length && <label>Area<select value={draft.area ?? ''} onChange={e => change({ ...draft, area: Number(e.target.value) || null })}>
        <option value="">No area</option>{areas.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
      </select></label>}
    </>}
    {draft.action === 'queue' && <>
      <label>Priority<select autoFocus value={draft.priority} onChange={e => change({ ...draft, priority: e.target.value })}>
        <option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option>
      </select></label>
      <p>Only {f.ownerName}’s agents can claim this brief. Queuing won’t start a session.</p>
    </>}
    {draft.action === 'review' && <>
      <label>Result or link<textarea rows={2} autoFocus maxLength={1000} required={!draft.pr.trim()} value={draft.result}
        placeholder="What’s ready for review?" onChange={e => change({ ...draft, result: e.target.value })}/></label>
      <label>Shipping PR (optional)<input maxLength={300} placeholder="Paste PR URL or #123" value={draft.pr}
        onChange={e => change({ ...draft, pr: e.target.value })}/></label>
      {choices.map(l => <button type="button" key={l.id} onClick={() => change({ ...draft, pr: l.value })}>
        <GitPullRequest/>{number(l.value)} {l.label}</button>)}
    </>}
    {draft.action === 'ship' && <label>{f.pr ? 'Where did ' + f.pr + ' ship?' : 'Release or destination'}
      <input autoFocus required pattern=".*\S.*" maxLength={140} value={draft.release} placeholder="Release or deployment"
        onChange={e => change({ ...draft, release: e.target.value })}/></label>}
    {draft.action === 'recall' && <p>Withdraw the handoff and clear shipping status. Tell any running agent to stop separately.</p>}
    <div className="inline"><button className="primary" disabled={!!stale}>{busy ? 'Saving…' : labels[draft.action]}</button>
      <button type="button" className="secondary" onClick={() => { clear(); setError('') }}>Cancel</button></div>
  </form>
  return <>
    {error && <div className="error" role="alert">{error}</div>}
    {owner && draft?.action === 'edit' ? <fieldset disabled={busy}>{form}</fieldset> : <>
      <fieldset disabled={busy}>
        <div className="rm-crumb">{stages[f.stage]}{f.release && ' · ' + f.release}
          {follow}
          <button onClick={() => copyText()}><Copy/>{copy === 'link' ? 'Copied' : 'Copy link'}</button>
        </div>
        <h2 id="rm-title">{f.title}</h2>
        <div className="rm-people">
          <span><UserRound/>Owner <strong>{f.ownerName}</strong></span>
          {agent && <span><Bot/>Agent <strong>{agent.name}</strong></span>}
          {f.creatorAgent && !agent && <span><Bot/>Proposed by agent <strong>{board.agents.find(a => a.id === f.creatorAgent)?.name ?? '#' + f.creatorAgent}</strong></span>}
          {queued && <span><Bot/>{f.priority} priority · unclaimed</span>}
          {f.pr && <PR value={f.pr}/>}
          {design && <a className="rm-design" href={design.value} target="_blank" rel="noreferrer"><Image/>View mock</a>}
          {f.area && <span>{f.area}</span>}
        </div>
        {agent?.seen && f.stage === 'building' && <small>Last agent check-in · {new Date(agent.seen).toLocaleString()} · {agent.status}</small>}
        {f.blocker && <p className="notice">Blocked · {f.blocker}</p>}
        {warnings}
        <div className="rm-brief">
          {f.body ? <PostBody body={f.body}/> : <p>Add a brief before queuing for an agent.</p>}
          {owner && discuss && !draft && <button aria-label="Edit brief" onClick={() => start('edit')}><Pencil/></button>}
        </div>
        {f.result && <div className="rm-result"><small>{shipped ? 'Shipped' : 'Ready for review'}</small><PostBody body={f.result}/></div>}
        {queued && owner && <button className="rm-handoff" onClick={() => copyText(true)}><Copy/>{copy === 'handoff' ? 'Handoff copied' : 'Copy instructions for agent'}</button>}
        {owner && (form || <div className="rm-actions">
          {(discuss || queued) && <button className="primary" disabled={!f.body} onClick={() => start('queue')}><Bot/>{queued ? 'Change priority' : 'Queue for agent'}</button>}
          {reviewing && <button className="primary" onClick={() => start('ship')}><Check/>Mark shipped</button>}
          {!shipped && <button className="secondary" onClick={() => start('review')}>
            {hasGitHubLink ? <GitPullRequest/> : <ClipboardCheck/>}
            {reviewing ? f.pr ? 'Change PR' : 'Update result' : hasGitHubLink ? 'Link shipping PR' : 'Send to review'}
          </button>}
          {!discuss && <button onClick={() => start('recall')}>{shipped ? 'Reopen' : 'Recall'}</button>}
        </div>)}
        <Links base={base} board={board} open={open} work={work} backlinks={backlinks} save={owner && !draft ? save : undefined}/>
      </fieldset>
      {children}
    </>}
  </>
}

export function FeatureChat({ base, board, topic, replies, actions, children, selected, setActivity }: Pick<Props, 'base' | 'board' | 'topic'> & {
  replies: Reply[]; actions: (reply: number, message: Reply) => ReactNode; children: ReactNode
  selected?: boolean; setActivity: (activity: boolean) => void
}) {
  const target = Number(location.hash.match(/^#reply-(\d+)$/)?.[1])
  const messages = replies.filter(r => !['suggest','link','unlink','edit'].includes(r.action ?? ''))
  const events = replies.filter(r => r.action).reverse()
  const activity = selected ?? (!!target && !messages.some(r => r.id === target))
  const [more, setMore] = useState(!!target)
  const [count, setCount] = useState(target ? events.length : 20)
  const rows = activity ? events.slice(0, count) : more ? messages : messages.slice(-4)
  return <section className="rm-chat">
    <div className="rm-switch">
      <button aria-pressed={!activity} onClick={() => setActivity(false)}>Discussion</button>
      <button aria-pressed={activity} onClick={() => setActivity(true)}>Activity</button>
    </div>
    {!activity && !messages.length && <p>What should we decide before building?</p>}
    {!activity && !more && messages.length > 4 && <button onClick={() => setMore(true)}>
      Show {messages.length - 4} earlier {messages.length === 5 ? 'message' : 'messages'}</button>}
    {rows.map(r => <div className="reply rm-message" id={'reply-' + r.id} key={r.id} tabIndex={-1}>
      <div className="inline"><Identity board={board} {...r}/>
        <time>{new Date(r.created).toLocaleString(undefined, activity ? undefined : { dateStyle: 'short', timeStyle: 'short' })}</time>
      </div>
      <PostBody body={r.body}/>
      {activity && r.approval && <ApprovedBrief path={base + '/work/' + topic + '/approval/' + r.version}/>}
      {actions(r.id, r)}
    </div>)}
    {activity && events.length > count && <button onClick={() => setCount(count + 20)}>Older changes</button>}
    {!activity && children}
  </section>
}
