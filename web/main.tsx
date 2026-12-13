import { createRoot } from 'react-dom/client'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, Bot, ChevronDown, CircleHelp, BookOpen, FileText, Hash, House, Inbox, Lightbulb, LogOut, Menu, Plus, Search, UserPlus, X } from 'lucide-react'
import type { Account, Board, Kind } from '../model.ts'
import { Brand, Connections, Invite, Login, request } from './account.tsx'
import { Editor } from './documents.tsx'
import { Avatar, Compose, MessageBox, Row, Thread } from './discussion.tsx'
import illustration from './conversation.svg'
import '@fontsource-variable/ibm-plex-sans'
import './style.css'

function Modal({ close, children }: { close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  return <dialog ref={ref} onCancel={close} onClick={e => { if (e.target === e.currentTarget) close() }}>
    <div className="modal">
      <button className="close" aria-label="Close" onClick={close}><X/></button>
      {children}
    </div>
  </dialog>
}

const views = {
  all: { label: 'Home', Icon: House },
  documents: { label: 'Documents', Icon: FileText },
  inbox: { label: 'Inbox', Icon: Inbox },
  questions: { label: 'Questions', Icon: CircleHelp },
  decisions: { label: 'Decisions', Icon: Lightbulb },
  open: { label: 'Open questions', Icon: CircleHelp },
  pending: { label: 'Pending decisions', Icon: Lightbulb }
}
type View = keyof typeof views
type Dialog = 'guide' | 'edit' | 'invite' | 'agent' | 'channel' | 'project' | 'compose' | 'team'

const initial = new URLSearchParams(location.search)

function Workspace({ account }: { account: Account }) {
  const { user, projects } = account
  const project = projects.find(p => p.id === Number(initial.get('project'))) || projects[0]
  const base = '/projects/' + project.id
  const [board, setBoard] = useState<Board>()
  const [version, setVersion] = useState(0)
  const [offline, setOffline] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [dialog, setDialog] = useState<Dialog | undefined>(initial.has('guide') ? 'guide' : undefined)
  const initialView = initial.get('view') as View
  const [view, setView] = useState<View>(Object.hasOwn(views, initialView) ? initialView : 'all')
  const [channel, setChannel] = useState(initial.get('channel') || '')
  const [search, setSearch] = useState('')
  const [pages, setPages] = useState<string[]>([])
  const before = pages.at(-1)
  const [menu, setMenu] = useState(false)
  const [kind, setKind] = useState<Kind>('discussion')
  const [to, setTo] = useState('')
  const [topic, setTopic] = useState(Number(initial.get('topic')) || 0)
  const input = useRef<HTMLInputElement>(null)
  const column = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const chat = !!channel && view === 'all' && !search && !before

  useEffect(() => {
    const params = new URLSearchParams({ project: String(project.id) })
    if (channel) params.set('channel', channel)
    if (view !== 'all') params.set('view', view)
    if (topic) params.set('topic', String(topic))
    if (dialog === 'guide') params.set('guide', '1')
    history.replaceState({ channel, view, topic, search, pages }, '', '?' + params)
  }, [project.id, channel, view, topic, dialog, search, pages])

  useEffect(() => {
    const restore = ({ state }: PopStateEvent) => {
      if (!state) return
      setChannel(state.channel)
      setView(state.view)
      setTopic(state.topic)
      setSearch(state.search)
      setPages(state.pages)
      setDialog(undefined)
    }
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [])

  useEffect(() => {
    const events = new EventSource('/api' + base + '/events')
    events.onmessage = () => { setOffline(false); setVersion(v => v + 1) }
    events.onerror = () => setOffline(true)
    const focus = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); input.current?.focus() }
      if (e.key === 'Escape') setMenu(false)
    }
    window.addEventListener('keydown', focus)
    return () => { events.close(); window.removeEventListener('keydown', focus) }
  }, [base])

  useEffect(() => {
    let active = true
    const params = new URLSearchParams({ view, q: search })
    if (before) params.set('before', before)
    if (channel) params.set('channel', channel)
    const timer = setTimeout(() => {
      setLoading(true)
      setLoadError('')
      request<Board>(base + '/board?' + params).then(data => {
        if (active) setBoard(data)
      }).catch(e => {
        if (active) setLoadError(e.message)
      }).finally(() => {
        if (active) setLoading(false)
      })
    }, search ? 180 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [base, view, search, channel, version, before])
  useEffect(() => {
    follow.current = true
    column.current?.scrollTo(0, 0)
  }, [view, channel, search, before])
  useEffect(() => {
    const el = column.current
    if (chat && el && follow.current) el.scrollTop = el.scrollHeight
  }, [chat, board])

  function navigate(next: View, room = '') {
    if (view !== next || channel !== room) setBoard(undefined)
    setChannel(room)
    setView(next)
    setSearch('')
    setTopic(0)
    setPages([])
    setMenu(false)
    setError('')
  }
  function openThread(id: number) {
    if (id === topic) return
    history.pushState(null, '')
    setTopic(id)
  }
  function changeSearch(value: string) {
    setTopic(0)
    setPages([])
    setSearch(value)
  }
  function older() {
    const last = board?.topics.at(-1)
    if (!last) return
    const time = channel && view === 'all' && !search.trim() ? last.created : last.updated
    const cursor = time + ':' + last.id
    if (cursor !== before) setPages([...pages, cursor])
  }
  function compose(type: Kind, target = '') {
    setKind(type)
    setTo(target)
    setDialog('compose')
  }
  async function create(e: React.SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    const name = String(new FormData(e.currentTarget).get('name')).trim()
    setSaving(true)
    setError('')
    try {
      if (dialog === 'project') {
        const result = await request<{ id: number }>('/projects', { name })
        location.assign('?project=' + result.id)
      } else {
        await request(base + '/channels', { name })
        navigate('all', name)
        setDialog(undefined)
      }
    } catch (e) { setError((e as Error).message) }
    setSaving(false)
  }
  const agents = board?.agents.filter(a => a.status !== 'done') || []
  const clean = !search && !before && !channel && view === 'all'
  const newKind = view === 'documents' ? 'document' : view === 'questions' || view === 'open' ? 'question' : view === 'decisions' || view === 'pending' ? 'proposal' : 'discussion'
  const people = board?.members.map(m =>
    <button className="person" key={m.id} disabled={m.id === user.id} title={'Ask ' + m.name} onClick={() => compose('question', 'recipient:' + m.id)}>
      <Avatar label={m.name}/><b>{m.name}</b>{m.id === user.id ? <small>You</small> : <CircleHelp/>}
    </button>
  )
  const tasks = agents.map(a =>
    <button key={a.id} className="task" title={'Ask ' + a.name} onClick={() => compose('question', 'target:' + a.id)}>
      <span><Bot/><b>{a.name}</b><small className={a.status}>{a.status}</small></span>
      {a.task}
      <small>{board?.members.find(m => m.id === a.member)?.name} · {new Date(a.seen).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}</small>
    </button>
  )
  const detail = topic > 0 && board && <Thread inbox={view === 'inbox'} key={topic} base={base} id={topic} board={board}
    version={board.topics.find(t => t.id === topic)?.updated ?? version} member={user.id} edit={() => setDialog('edit')} back={() => setTopic(0)}/>
  const split = !!detail && view !== 'documents' && !search
  return <div className={split ? 'shell split' : 'shell'}>
    {menu && <button className="scrim" aria-label="Close menu" onClick={() => setMenu(false)}/>}
    <nav className={menu ? 'show' : ''}>
      <Brand/>
      <div className="project">
        <small>{account.workspace}</small>
        <b>{project.name}</b><ChevronDown/>
        <select aria-label="Choose project" value={project.id} onChange={e => {
          if (e.target.value === 'new') setDialog('project')
          else location.assign('?project=' + e.target.value)
        }}>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          <option value="new">+ New project</option>
        </select>
      </div>
      {(['all', 'inbox', 'questions', 'decisions', 'documents'] as const).map(key => {
        const { Icon, label } = views[key]
        return <button key={key} className={view === key && !channel ? 'selected' : ''} onClick={() => navigate(key)}>
          <Icon/>{label}
        </button>
      })}
      <div className="navlabel">Channels<button title="Add channel" onClick={() => setDialog('channel')}><Plus/></button></div>
      <div className="channels">
        {board?.channels.map(c => <button key={c} className={channel === c ? 'selected' : ''} onClick={() => navigate('all', c)}>
          <Hash/>{c}
        </button>)}
      </div>
      <div className="navbottom">
        <button className="compact" onClick={() => setDialog('team')}><Bot/>Team & agents</button>
        <button onClick={() => setDialog('guide')}><BookOpen/>Agent guide</button>
        <button onClick={() => setDialog('agent')}><Bot/>Connect agent</button>
        <button onClick={() => setDialog('invite')}><UserPlus/>Invite teammate</button>
        <div className="profile"><Avatar label={user.name}/><b>{user.name}</b>
          <button title="Sign out" onClick={async () => {
            try {
              await request('/logout', {})
              location.replace('/')
            } catch (e) { setError((e as Error).message) }
          }}><LogOut/></button>
        </div>
      </div>
    </nav>
    <main>
      <header>
        <button className="mobile" aria-label="Open menu" onClick={() => setMenu(true)}><Menu/></button>
        <label className="search"><Search/>
          <input ref={input} value={search} maxLength={160} placeholder="Search messages and documents…" onChange={e => changeSearch(e.target.value)}/>
          {search ? <button aria-label="Clear search" onClick={() => changeSearch('')}><X/></button> : <kbd>⌘ K</kbd>}
        </label>
        <button disabled={!board} className="primary" onClick={() => compose(newKind)}><Plus/>{view === 'documents' ? 'New document' : 'New post'}</button>
      </header>
      {offline && <div className="notice">Reconnecting to live updates…</div>}
      {error && !dialog && <div className="error">{error}</div>}
      {loadError && <div className="error" role="alert">{loadError} <button onClick={() => setVersion(v => v + 1)}>Retry</button></div>}
      {detail && !split ? <div className="content">{detail}</div> : <>
          <div className="feedtitle">
            <h1>{search ? 'Search results' : channel ? '# ' + channel : view === 'all' ? 'Activity' : views[view].label}</h1>
            {view === 'questions' && <button className="secondary" onClick={() => navigate('open')}>Open only</button>}
            {view === 'decisions' && <button className="secondary" onClick={() => navigate('pending')}>Pending only</button>}
          </div>
          {channel && <div className="tabs">
            <button aria-pressed={view === 'all'} onClick={() => navigate('all', channel)}>Messages</button>
            <button aria-pressed={view === 'documents'} onClick={() => navigate('documents', channel)}>Documents</button>
          </div>}
          <div className="content" ref={column} onScroll={e => {
            const el = e.currentTarget
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
          }}>
            {loading && !board && <p role="status">Loading workspace…</p>}
            {board && <>
              {chat && board.topics.length === 40 && <button className="secondary" onClick={older}>Older messages</button>}
              {(chat ? board.topics.toReversed() : board.topics).map(item => <Row item={item} board={board} open={() => openThread(item.id)} key={item.id}/>)}
              {!board.topics.length && <section className="empty">
                {clean && <img src={illustration} alt=""/>}
                <h2>{clean ? 'Start the conversation' : search ? 'No matching discussions' : 'Nothing here yet'}</h2>
                {clean && <p>Share what you’re working on, ask a question, or bring a coding agent into {project.name}.</p>}
                {!search && !before && <button className="secondary" onClick={() => compose(newKind)}>New {newKind}<ArrowRight/></button>}
              </section>}
              {!chat && <div className="pager">
                {before && <button onClick={() => setPages(pages.slice(0, -1))}>Newer</button>}
                {board.topics.length === 40 && <button className="push" onClick={older}>Older</button>}
              </div>}
            </>}
          </div>
          {chat && board && <MessageBox key={channel} base={base} channel={channel} sent={() => {
            follow.current = true
            setVersion(v => v + 1)
          }}/>}
        </>}
    </main>
    {split ? <aside className="thread">{detail}</aside> : <aside>
      <h3>Needs attention</h3>
      <button className="stat" onClick={() => navigate('open')}><CircleHelp/>Open questions<b>{board?.questions ?? '–'}</b></button>
      <button className="stat" onClick={() => navigate('pending')}><Lightbulb/>Pending decisions<b>{board?.proposals ?? '–'}</b></button>
      <h3>Agent activity<button title="Connect agent" onClick={() => setDialog('agent')}><Plus/></button></h3>
      {tasks.length ? tasks : <section className="connect"><Bot/><p>No agents working yet</p>
        <button onClick={() => setDialog('agent')}>Connect via MCP <ArrowRight/></button></section>}
      <h3>Team<button title="Invite teammate" onClick={() => setDialog('invite')}><UserPlus/></button></h3>
      {people}
    </aside>}
    {dialog && <Modal close={() => { setDialog(undefined); setError('') }}>
      {dialog === 'compose' && board && <Compose base={base} board={board} channel={channel} initial={kind} to={to}
        onPost={id => { openThread(id); setDialog(undefined) }}/>}
      {(dialog === 'guide' || dialog === 'edit') && <Editor members={board?.members ?? []} agents={board?.agents ?? []} channels={board?.channels ?? []}
        path={base + (dialog === 'guide' ? '/guide' : '/documents/' + topic)}
        topic={dialog === 'edit' ? topic : undefined} close={() => { setDialog(undefined); setVersion(v => v + 1) }}/>}
      {dialog === 'invite' && <Invite/>}
      {dialog === 'agent' && <Connections project={project} member={user.id}/>}
      {dialog === 'team' && <><h2>Team & agents</h2>{people}{tasks}</>}
      {(dialog === 'channel' || dialog === 'project') && <form onSubmit={create}>
        <h2>New {dialog}</h2>
        <label>Name<input name="name" autoFocus required maxLength={dialog === 'channel' ? 32 : 48}/></label>
        {error && <span className="error">{error}</span>}
        <button className="primary" disabled={saving}>{saving ? 'Creating…' : 'Create ' + dialog}</button>
      </form>}
    </Modal>}
  </div>
}

function App() {
  const [state, setState] = useState<Account | { setup: boolean }>()
  const [error, setError] = useState('')
  useEffect(() => { request<Account | { setup: boolean }>('/account').then(setState).catch(e => setError(e.message)) }, [])
  if (error) return <p className="error" role="alert">{error} <button onClick={() => location.reload()}>Retry</button></p>
  if (!state) return <p role="status">Loading Gossip…</p>
  if ('setup' in state) return <Login setup={state.setup}/>
  return <Workspace account={state}/>
}

createRoot(document.getElementById('root')!).render(<App/>)
