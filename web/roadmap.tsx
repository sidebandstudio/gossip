import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, Bot, Check, ChevronDown, CircleDot, CircleDashed, Copy, ExternalLink, GitPullRequest,
  Image, Link2, MessageCircle, MessagesSquare, Pencil, Plus, Search, Send, UserRound, X } from 'lucide-react'
import type { Board, Reply } from '../model.ts'
import type { Feature, FeatureEvent, FeatureLink } from '../server/roadmap.ts'
import { useDraft } from './draft.ts'
import { request } from './account.tsx'
import './roadmap.css'

const stages = { discuss: 'Discuss', ready: 'Queued', building: 'Building', review: 'Review', shipped: 'Shipped' }
const tabs = ['Board', 'Agent queue', 'Shipped'] as const
type Props = {
  base: string; board: Pick<Board, 'members' | 'agents'>; member: number; version: number
  topic: number; open: (id: number) => void
}
type Change = (input: object, done?: () => void) => void
const github = (ref: string) => 'https://github.com/' + ref.replace('#', '/pull/')
const number = (ref: string) => ref.slice(ref.indexOf('#'))
const featureUrl = (base: string, topic: number) => '?project=' + base.split('/').at(-1) + '&view=roadmap&topic=' + topic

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

function Activity({ base, board, f }: Pick<Props, 'base' | 'board'> & { f: Feature }) {
  const [events, setEvents] = useState<FeatureEvent[]>([])
  const [before, setBefore] = useState<number>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setError('')
    request<FeatureEvent[]>(base + '/roadmap/' + f.topic + '/history' + (before ? '?before=' + before : ''))
      .then(rows => { if (live) setEvents(previous => before ? [...previous, ...rows] : rows) })
      .catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [base, f.topic, before])
  const last = events.at(-1)?.version
  return <>
    {error && <p role="alert">{error}</p>}
    {events.map(event => <div key={event.version}>
      <div className="inline"><Identity {...event} board={board}/><time>{new Date(event.created).toLocaleString()}</time></div>
      <p>{event.detail}</p>
    </div>)}
    {last && last > 1 && <button onClick={() => setBefore(last)}>Older changes</button>}
  </>
}

function PR({ value }: { value: string }) {
  return <a className="rm-pr" title={value} target="_blank" rel="noreferrer" href={github(value)}><GitPullRequest/>{number(value)}</a>
}

function Sheet({ close, children }: { close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = ref.current!
    node.showModal()
    return () => node.close()
  }, [])
  return <dialog className="rm-sheet" ref={ref} aria-labelledby="rm-title" onCancel={close}
    onClick={e => { if (e.target === e.currentTarget) close() }}>
    <div className="rm-inside">
      <button className="close" aria-label="Close feature" onClick={close}><X/></button>{children}
    </div>
  </dialog>
}

function Plan({ board, member, feature, save, cancel }: Pick<Props, 'board' | 'member'> & {
  feature?: Feature; save: Change; cancel: () => void
}) {
  return <form onSubmit={e => {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    save({ title: data.get('title'), body: data.get('body'), owner: Number(data.get('owner')) }, cancel)
  }}>
    <h2 id="rm-title">{feature ? 'Edit brief' : 'New idea'}</h2>
    <label>Feature<input name="title" required autoFocus defaultValue={feature?.title} maxLength={140} placeholder="Daily brief"/></label>
    <label>Brief<textarea name="body" defaultValue={feature?.body} maxLength={8000} rows={5} placeholder="What should someone be able to do? How will we know it works?"/></label>
    <label>Human owner<select name="owner" defaultValue={feature?.owner ?? member}>
      {board.members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
    </select></label>
    {!feature && <p>Start a discussion in #general. You choose when an agent can pick it up.</p>}
    <div className="inline"><button className="primary">{feature ? 'Save brief' : 'Start discussion'}</button>
      <button type="button" className="secondary" onClick={cancel}>Cancel</button></div>
  </form>
}

function LinkPicker({ base, f, save, cancel }: { base: string; f: Feature; save: Change; cancel: () => void }) {
  const [value, setValue] = useState('')
  const [kind, setKind] = useState<FeatureLink['kind']>('issue')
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
  }, [base, query, external, f])
  return <form className="rm-box" onSubmit={e => {
    e.preventDefault()
    const label = new FormData(e.currentTarget).get('label')
    if (target) save({ action: 'link', link: { kind: 'topic', value: target } }, cancel)
    else if (external && !local) save({ action: 'link', link: { kind, value: query, label } }, cancel)
    else if (matches.length === 1) save({ action: 'link', link: { kind: 'topic', value: String(matches[0].id) } }, cancel)
  }}>
    <div className="inline"><input autoFocus aria-label="Find or paste a link" placeholder="Find work or paste a URL or #123" value={value} maxLength={2048}
      onChange={e => {
        const input = e.target.value.trim()
        setValue(e.target.value)
        setFailed(false)
        setMatches([])
        setKind(/^https?:\/\/(www\.)?github\.com\/[^/]+\/[^/]+\/pull\//i.test(input) ? 'pull'
          : /^https?:/i.test(input) && !/github\.com\/[^/]+\/[^/]+\/issues\//i.test(input) ? 'design' : 'issue')
      }}/><button aria-label="Cancel linking" type="button" onClick={cancel}><X/></button></div>
    {local ? target ? <button className="secondary">Link thread #{target}</button> : <p>Choose a thread in this project.</p> : external ? <>
      <div className="inline"><select aria-label="Link type" value={kind} onChange={e => setKind(e.target.value as typeof kind)}>
        <option value="issue">Issue</option><option value="pull">Pull request</option><option value="design">Design</option>
      </select><input name="label" maxLength={140} aria-label="Link name" placeholder="Name (optional)"/></div>
      <button className="secondary">Add link</button>
    </> : failed ? <p role="alert">Couldn’t search. Try again.</p> : matches.length ? matches.slice(0,5).map(r =>
      <button type="button" key={r.id} onClick={() => save({ action: 'link', link: { kind: 'topic', value: String(r.id) } }, cancel)}>
        <Link2/>{r.title}<small className="push">{r.kind}</small></button>) : <p>Search this project by title, or paste a GitHub or design link.</p>}
  </form>
}

function Links({ f, all, base, open, save }: Pick<Props, 'base' | 'open'> & { f: Feature; all: Feature[]; save: Change }) {
  const [adding, setAdding] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const related = all.filter(other => other !== f && other.links.some(l => l.kind === 'topic' && Number(l.value) === f.topic))
  const list = [...f.links].sort((a,b) => Number(b.kind === 'design') - Number(a.kind === 'design'))
  const matches = f.matches?.filter(m => !list.some(l => l.kind === 'topic' && Number(l.value) === m.topic)) ?? []
  const count = list.length + related.length + matches.length
  return <section className="rm-links">
    <div className="inline">
      {!!count && <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><Link2/>{count} {count === 1 ? 'link' : 'links'}<ChevronDown/></button>}
      <button className="push" onClick={() => setAdding(true)}><Plus/>Add link</button>
    </div>
    {adding && <LinkPicker base={base} f={f} save={(input, done) => save(input, () => { done?.(); setExpanded(true) })} cancel={() => setAdding(false)}/>}
    {expanded && list.map(l => {
      const dest = Number(l.value)
      const feature = l.kind === 'topic' && all.find(item => item.topic === dest)
      const Icon = { issue: CircleDot, design: Image, pull: GitPullRequest, topic: Link2 }[l.kind]
      const text = <><Icon/>{l.label && ['issue','pull'].includes(l.kind) && <small>{number(l.value)}</small>}
        <span>{l.label || (l.kind === 'design' ? new URL(l.value).hostname : l.value)}</span></>
      return <div className="rm-link" key={l.id}>
        {feature ? <button onClick={() => open(dest)}>{text}</button> :
          <a href={l.url} target="_blank" rel="noreferrer">{text}<ExternalLink/></a>}
        {l.status && <small>{l.status}</small>}
        <small className="rm-source" title={l.agent ? l.agentName + ' for ' + l.memberName : l.memberName}>
          {l.agent ? <><Bot/>Agent</> : <><UserRound/>Human</>}
        </small>
        {l.kind === 'pull' && l.value === f.pr ? <small>Shipping PR</small> :
          <button aria-label={'Unlink ' + (l.label || l.value)} onClick={() => save({ action: 'unlink', id: l.id })}><X/></button>}
      </div>
    })}
    {expanded && matches.map(m => <div className="rm-link" key={m.topic + m.ref}>
      <a target="_blank" rel="noreferrer" href={'?project=' + base.split('/').at(-1) + '&view=board&topic=' + m.topic}>
        <Link2/><small>Also on {number(m.ref)}</small><span>{m.title}</span><ExternalLink/></a><small>{m.status}</small>
    </div>)}
    {expanded && related.map(r => <button key={r.topic} onClick={() => open(r.topic)}><Link2/>Linked from {r.title}</button>)}
  </section>
}

function NextStep({ f, save, owner }: { f: Feature; save: Change; owner: string }) {
  const [action, select] = useState('')
  const [priority, setPriority] = useState(f.priority || 'normal')
  const [pr, setPr] = useState(f.pr || '')
  const choices = f.links.filter(l => l.kind === 'pull')
  const reviewing = f.stage === 'review'
  const queued = f.stage === 'ready'
  const discuss = f.stage === 'discuss'
  const shipped = f.stage === 'shipped'
  const labels: Record<string,string> = { queue: queued ? 'Save priority' : 'Queue for agent', review: 'Send to review', ship: 'Confirm shipped', recall: 'Return to discussion' }
  if (action) return <form className="rm-box" onSubmit={e => {
    e.preventDefault()
    save({ action, priority, pr, release: new FormData(e.currentTarget).get('release') }, () => select(''))
  }}>
    {action === 'queue' && <>
      <label>Priority<select aria-label="Priority" autoFocus value={priority} onChange={e => setPriority(e.target.value as typeof priority)}>
        <option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option>
      </select></label>
      <p>Only {owner}’s agents can claim this brief. Queuing won’t start a session.</p>
    </>}
    {action === 'review' && <>
      <label>Shipping PR<input required autoFocus placeholder="Paste PR URL or #123" value={pr} onChange={e => setPr(e.target.value)}/></label>
      {choices.map(l => <button type="button" key={l.id} onClick={() => setPr(l.value)}><GitPullRequest/>{number(l.value)} {l.label}</button>)}
    </>}
    {action === 'ship' && <label>Where did {f.pr} ship?<input autoFocus name="release" required pattern=".*\S.*" maxLength={100} placeholder="Release or deployment"/></label>}
    {action === 'recall' && <p>Withdraw the handoff and clear shipping status. Tell any running agent to stop separately.</p>}
    <div className="inline"><button className="primary">{labels[action]}</button>
      <button type="button" className="secondary" onClick={() => select('')}>Cancel</button></div>
  </form>
  return <div className="rm-actions">
    {(discuss || queued) && <button className="primary" disabled={!f.body} onClick={() => select('queue')}><Bot/>{queued ? 'Change priority' : 'Queue for agent'}</button>}
    {reviewing && <button className="primary" onClick={() => select('ship')}><Check/>Mark shipped</button>}
    {!shipped && <button className="secondary" onClick={() => select('review')}><GitPullRequest/>{reviewing ? 'Change PR' : 'Link shipping PR'}</button>}
    {!discuss && <button onClick={() => select('recall')}>{shipped ? 'Reopen' : 'Recall'}</button>}
  </div>
}

function Detail({ f, all, board, base, open, member, version, save, busy, send }: Props & {
  f: Feature; all: Feature[]; save: Change; busy: boolean; send: (body: string, done: () => void) => void
}) {
  const [edit, setEdit] = useState<Feature>()
  const [copy, setCopy] = useState('')
  useEffect(() => { setCopy('') }, [f.version])
  async function copyText(handoff = false) {
    const url = new URL(featureUrl(base, f.topic), location.href).href
    const text = handoff
      ? `Open this Gossip feature: ${url}\nRead roadmap(topic=${f.topic}) and its linked work. Claim only if it is still ready at version ${f.version} and assigned to your member. Check in, then call handoff with action claim before starting. Stop if the claim fails or is recalled. Report blockers via handoff and submit the shipping PR for review.`
      : url
    try { await navigator.clipboard.writeText(text); setCopy(handoff ? 'handoff' : 'link') }
    catch { window.prompt(handoff ? 'Copy agent handoff' : 'Copy feature link', text) }
  }
  const [draft, setDraft, clearDraft] = useDraft(member + base + '/roadmap/' + f.topic, '')
  const [history, setHistory] = useState<Reply[]>([])
  const [read, setRead] = useState<{ updated: number; reply: number }>()
  const [error, setError] = useState('')
  const [more, setMore] = useState(false)
  const [activity, setActivity] = useState(false)
  const owner = board.members.find(m => m.id === f.owner)?.name ?? 'Owner'
  const agent = board.agents.find(a => a.id === f.agent)
  const design = f.links.find(l => l.kind === 'design')
  useEffect(() => {
    let live = true
    request<{ item: { updated: number }; replies: Reply[] }>(base + '/threads/' + f.topic).then(thread => {
      if (!live) return
      setHistory(thread.replies)
      setRead({ updated: thread.item.updated, reply: thread.replies.at(-1)?.id ?? 0 })
      setError('')
    }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [base, f.topic, f.updated, version])
  // Reading the discussion here clears it from the inbox, as opening the thread does.
  useEffect(() => {
    if (!read) return
    function seen() {
      if (document.hidden) return
      document.removeEventListener('visibilitychange', seen)
      request(base + '/seen', { topic: f.topic, ...read }).catch(() => {})
    }
    document.addEventListener('visibilitychange', seen)
    seen()
    return () => document.removeEventListener('visibilitychange', seen)
  }, [base, f.topic, read?.updated, read?.reply])
  if (edit) return <Plan feature={edit} board={board} member={member} cancel={() => setEdit(undefined)} save={(input, done) => save({ ...input, version: edit.version, action: 'edit' }, done)}/>
  return <>
    <div className="rm-crumb">{stages[f.stage]}{f.release && ' · ' + f.release}
      <button onClick={() => copyText()}><Copy/>{copy === 'link' ? 'Copied' : 'Copy link'}</button>
    </div>
    <h2 id="rm-title">{f.title}</h2>
    <div className="rm-people">
      <span><UserRound/>Owner <strong>{owner}</strong></span>
      {agent && <span><Bot/>Agent <strong>{agent.name}</strong></span>}
      {f.creatorAgent && !agent && <span><Bot/>Proposed by agent <strong>{board.agents.find(a => a.id === f.creatorAgent)?.name ?? '#' + f.creatorAgent}</strong></span>}
      {f.stage === 'ready' && <span><Bot/>{f.priority} priority · unclaimed</span>}
      {f.pr && <PR value={f.pr}/>}
      {design && <a className="rm-design" href={design.value} target="_blank" rel="noreferrer"><Image/>View mock</a>}
    </div>
    {agent?.seen && f.stage === 'building' && <small>Last agent check-in · {new Date(agent.seen).toLocaleString()} · {agent.status}</small>}
    {f.blocker && <p className="notice">Blocked · {f.blocker}</p>}
    <div className="rm-brief"><p>{f.body || 'Add a brief before queuing for an agent.'}</p>
      {f.stage === 'discuss' && <button aria-label="Edit brief" onClick={() => setEdit(f)}><Pencil/></button>}</div>
    {f.stage === 'ready' && <button className="rm-handoff" onClick={() => copyText(true)}><Copy/>{copy === 'handoff' ? 'Handoff copied' : 'Copy instructions for agent'}</button>}
    <NextStep key={f.version} f={f} owner={owner} save={save}/>
    <Links f={f} all={all} base={base} open={open} save={save}/>
    <section className="rm-chat">
      <div className="rm-switch">
        <button aria-pressed={!activity} onClick={() => setActivity(false)}>Discussion</button>
        <button aria-pressed={activity} onClick={() => setActivity(true)}>Activity</button>
      </div>
      {activity ? <Activity key={f.version} f={f} base={base} board={board}/> : <>
      {error && <p role="alert">{error}</p>}
      {!error && !history.length && <p>What should we decide before building?</p>}
      {!more && history.length > 4 && <button onClick={() => setMore(true)}>Show {history.length - 4} earlier messages</button>}
      {history.slice(more ? 0 : -4).map(r => <div key={r.id}>
        <div className="inline"><Identity board={board} {...r}/><time>{new Date(r.created).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}</time></div>
        <p>{r.body}</p>
      </div>)}
      <form className="rm-compose" onSubmit={e => { e.preventDefault(); if (draft.trim()) send(draft, clearDraft) }}>
        <textarea rows={2} value={draft} aria-label="Message" placeholder="Discuss this feature…" maxLength={8000}
          onChange={e => setDraft(e.target.value)} onKeyDown={e => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') e.currentTarget.form?.requestSubmit()
          }}/>
        <button className="primary" disabled={busy || !draft.trim()} aria-label="Send message"><Send/></button>
      </form>
      </>}
    </section>
  </>
}

export function Roadmap(props: Props) {
  const { base, board, member, version, open, topic } = props
  const [tab, setTab] = useState<typeof tabs[number]>('Board')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [all, setAll] = useState<Feature[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [refresh, reload] = useState(0)
  const [creating, setCreating] = useState(0)
  const [loadError, setLoadError] = useState('')
  useEffect(() => {
    let live = true
    request<Feature[]>(base + '/roadmap').then(rows => { if (live) { setAll(rows); setCreating(0); setLoadError('') } })
      .catch(e => { if (live) setLoadError(e.message) })
    return () => { live = false }
  }, [base, version, refresh])
  useEffect(() => { setError('') }, [topic])
  const current = all?.find(f => f.topic === topic)
  async function post(path: string, input: object, done?: () => void) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const saved = await request<Feature | { topic: number }>(base + path, input)
      if (path === '/roadmap') { setTab('Board'); setQuery(''); setCreating(saved.topic); open(saved.topic) }
      else {
        // The next action needs this version before the list reloads.
        if ('version' in saved) setAll(rows => rows?.map(f => f.topic === saved.topic ? saved : f))
        done?.()
      }
    } catch (e) { setError((e as Error).message) }
    finally { setBusy(false); reload(n => n + 1) }
  }
  const results = (all ?? []).filter(f => [f.title, f.body, f.pr, f.release, board.members.find(m => m.id === f.owner)?.name,
    board.agents.find(a => a.id === f.agent)?.name, ...f.links.flatMap(l => [l.label,l.value]), ...(f.matches ?? []).map(m => m.title)].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const queue = results.filter(f => f.stage === 'ready' || f.stage === 'building')
  function card(f: Feature) {
    const agent = board.agents.find(a => a.id === f.agent)
    const design = f.links.find(l => l.kind === 'design')
    return <article key={f.topic} className="rm-card">
      <button className="rm-name" onClick={() => open(f.topic)}>{f.title}</button>
      <div className="rm-facts">
        <Person board={board} id={f.owner}/>
        {agent && f.stage === 'building' ? <span className="rm-bot"><Bot/>Agent · {agent.name}</span>
          : f.stage === 'ready' ? <span className="rm-bot"><Bot/>Queued · {f.priority}</span>
          : f.stage === 'discuss' && f.creatorAgent ? <span className="rm-bot"><Bot/>Agent idea</span>
          : f.pr ? <PR value={f.pr}/> : design ? <a href={design.value} target="_blank" rel="noreferrer"><Image/>Mock</a>
          : f.replies > 0 && <span><MessageCircle/>{f.replies}</span>}
      </div>
      {f.blocker && <p className="rm-blocked">Blocked · {f.blocker}</p>}
    </article>
  }
  const close = () => open(0)
  const warning = loadError ? <div className="error" role="alert">{loadError} <button onClick={() => reload(n => n + 1)}>Retry</button></div>
    : error && <div className="error" role="alert">{error}</div>
  const lanes = [
    { label: 'Discuss', icon: MessagesSquare, items: results.filter(f => f.stage === 'discuss'), empty: 'No ideas in discussion' },
    { label: 'Build', icon: CircleDashed, items: queue, empty: 'Nothing queued or building' },
    { label: 'Review', icon: GitPullRequest, items: results.filter(f => f.stage === 'review'), empty: 'No PRs awaiting review' }
  ]
  const list = tab === 'Shipped' ? results.filter(f => f.stage === 'shipped').sort((a,b) => (b.shipped ?? b.updated) - (a.shipped ?? a.updated)) : queue
  return <div className="roadmap">
    <div className="rm-head"><h1>Roadmap</h1>
      <label><Search/><input aria-label="Filter roadmap" placeholder="Search roadmap" value={query} onChange={e => setQuery(e.target.value)} type="search"/></label>
    </div>
    <div className="rm-tabs">{tabs.map(t => <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
      {t === 'Agent queue' && <Bot/>}{t}</button>)}</div>
    {!topic && warning}
    {!all ? !warning && <p>Loading roadmap…</p> : tab === 'Board' ?
      <div className="rm-lanes">{lanes.map(({ label, items, icon: Icon, empty }, i) => <section key={label}>
        <h2><Icon/>{label}<small>{items.length}</small>{!i && <button aria-label="Add idea" onClick={() => open(-1)}><Plus/></button>}</h2>
        {!items.length && <p className="rm-empty">{empty}</p>}
        {items.slice(0, i || expanded || query ? undefined : 3).map(card)}
        {!i && !query && items.length > 3 && <button className="rm-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <ChevronDown/>{expanded ? 'Show less' : (items.length - 3) + ' more ideas'}</button>}
      </section>)}</div> :
      <section className="rm-list">
        {tab === 'Agent queue' && <p>An owner’s agents can claim queued briefs in priority order. Discussion stays off the queue.</p>}
        {!list.length && <p className="rm-empty">{query ? 'No matches' : tab === 'Shipped' ? 'No releases recorded yet' : 'No queued or assigned features'}</p>}
        {list.map(f => <div key={f.topic} className="rm-line">
          <small>{f.release || f.priority}</small>
          <button className="rm-name" onClick={() => open(f.topic)}>{f.title}</button>
          <Person board={board} id={f.owner}/>
          {f.pr ? <PR value={f.pr}/> : <span className="rm-bot"><Bot/>{f.agent ? 'Agent · ' + (board.agents.find(a => a.id === f.agent)?.name ?? f.agent) : 'Awaiting pickup'}</span>}
          {f.blocker && <span className="rm-blocked">Blocked · {f.blocker}</span>}<ArrowRight/>
        </div>)}
      </section>}
    {!!topic && <Sheet key={topic} close={close}>
      {warning}
      <fieldset disabled={busy}>
        {topic === -1 ? <Plan board={board} member={member} save={input => post('/roadmap', input)} cancel={close}/> :
          current && all ? <Detail {...props} f={current} all={all} version={version + refresh} busy={busy}
            save={(input, done) => post('/roadmap/' + topic, { version: current.version, ...input }, done)}
            send={(body, done) => post('/replies', { topic, body }, done)}/> :
            <h2 id="rm-title">{all && !busy && creating !== topic ? 'Feature unavailable' : 'Loading feature…'}</h2>}
      </fieldset>
    </Sheet>}
  </div>
}
