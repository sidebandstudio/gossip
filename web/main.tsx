import { createRoot } from 'react-dom/client'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowRight, AlarmClock, Bell, Bookmark, Bot, History, ChevronDown, CircleHelp, BookOpen, FileText, Hash, House, Inbox, Lightbulb, LogOut, MessageCircle, Map as MapIcon, Menu, PanelLeft, Plus, Settings, SquareKanban, Star, UserPlus, Workflow as Flow } from 'lucide-react'
import { digestSize, idleAfter, mockAnchor, type Digest, type Account, type Agent, type Board, type Kind, type Workflow } from '../model.ts'
import { Modal } from './modal.tsx'
import { tabDrafts } from './draft.ts'
import { Switcher, type Shortcut } from './switcher.tsx'
import { Saved, useReminders } from './saved.tsx'
import { AlertSettings, useAlert } from './alerts.tsx'
import { Activity, Attention, CatchUp, DailyDigest, NeedsYou } from './home.tsx'
import { WhatsNew, WhatsNewTab } from './whats-new.tsx'
import { Welcome } from './welcome.tsx'
import { Brand, Connections, Invite, Login, request, StarterChannels } from './account.tsx'
import { Workflows, WorkflowEditor, RequestForm, type RequestFilter } from './workflows.tsx'
import { RunnerSettings } from './runner.tsx'
import { Editor } from './documents.tsx'
import { Avatar, Compose, MessageBox, Row, Thread, type LinkTarget } from './discussion.tsx'
import { Areas, NewWork, WorkBoard } from './board.tsx'
import { Roadmap, type RoadmapTab } from './roadmap.tsx'
import illustration from './conversation.svg'
import '@fontsource-variable/ibm-plex-sans'
import './style.css'

const PosterHelp = lazy(() => import('./wall.tsx').then(module => ({ default: module.PosterHelp })))

const views = {
  home: { label: 'Home', Icon: House },
  all: { label: 'Discussion', Icon: MessageCircle },
  activity: { label: 'Activity', Icon: History },
  digest: { label: 'Daily digest', Icon: BookOpen },
  'whats-new': { label: 'What’s new', Icon: History },
  board: { label: 'Board', Icon: SquareKanban },
  roadmap: { label: 'Roadmap', Icon: MapIcon },
  workflows: { label: 'Workflows', Icon: Flow },
  documents: { label: 'Documents', Icon: FileText },
  inbox: { label: 'Inbox', Icon: Inbox },
  catchup: { label: 'Catch up', Icon: Inbox },
  saved: { label: 'Saved', Icon: Bookmark },
  reminders: { label: 'Reminders', Icon: AlarmClock },
  needs: { label: 'Needs you', Icon: Inbox },
  questions: { label: 'Questions', Icon: CircleHelp },
  decisions: { label: 'Decisions', Icon: Lightbulb },
  open: { label: 'Open questions', Icon: CircleHelp },
  pending: { label: 'Pending decisions', Icon: Lightbulb }
}
type View = keyof typeof views
const quickPages: View[] = ['catchup', 'needs', 'saved']
const destinations = [...quickPages, ...(Object.keys(views) as View[]).filter(key => !quickPages.includes(key))]
type Dialog = 'timeline' | 'preferences' | 'logout' | 'guide' | 'edit' | 'invite' | 'agent' | 'channel' | 'project' | 'compose' | 'team' | 'work' | 'areas' | 'posters' | 'layout' | 'workflow' | 'request' | 'runner' | 'welcome'

const initial = new URLSearchParams(location.search)

function boardFeed(view: View) {
  if (view === 'all' || view === 'whats-new') return 'discussion'
  return view === 'board' || view === 'roadmap' ? 'all' : view
}

function Timeline({ base, agent, owner, version }: { base: string; agent: Agent; owner?: string; version: number }) {
  const [data, setData] = useState<{ areas: string[]; history: { status: string; task: string; created: number }[] }>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    request<NonNullable<typeof data>>(base + '/agents/' + agent.id + '/history').then(value => {
      if (active) { setData(value); setError('') }
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [base, agent.id, version])
  return <>
    <h2>{agent.name}</h2>
    <p>Working for {owner} · Last seen {new Date(agent.seen).toLocaleString()}</p>
    {error && <p role="alert" className="error">{error}</p>}
    {!data && !error && <p role="status">Loading activity…</p>}
    {!!data?.areas.length && <p>{owner} owns {data.areas.join(', ')}</p>}
    {data && <div className="timeline">
      {data.history.length ? data.history.map((entry, i) => <div key={i}>
        <small className={entry.status}>{entry.status}</small> <time>{new Date(entry.created).toLocaleString()}</time>
        <p>{entry.task}</p>
      </div>) : <p>{agent.status} · {agent.task}</p>}
    </div>}
  </>
}

function Workspace({ account }: { account: Account }) {
  const { user, projects } = account
  const preferenceKey = 'gossip:preferences:' + user.id
  const [preferences, setPreferences] = useState(() => {
    try { return new URLSearchParams(localStorage.getItem(preferenceKey) || '') }
    catch { return new URLSearchParams() }
  })
  const start = initial.size ? initial : preferences
  const project = projects.find(p => p.id === Number(start.get('project'))) || projects[0]
  const base = '/projects/' + project.id
  const [board, setBoard] = useState<Board>()
  const [version, setVersion] = useState(0)
  const refresh = useCallback(() => setVersion(v => v + 1), [])
  useReminders(board, refresh)
  useEffect(() => {
    if (!board) return
    let next = Math.min(...board.agents.filter(a => a.status === 'working').map(a => a.seen + idleAfter))
    if (board.digest) {
      const expiring = [...board.digest.merged, ...board.digest.blocked.filter(r => !r.topic)]
      next = Math.min(next, new Date(board.asOf).setHours(24, 0, 0, 0), ...expiring.map(row => row.created + 86400000))
    }
    if (!Number.isFinite(next)) return
    const timer = setTimeout(refresh, Math.max(1000, next - board.asOf))
    return () => clearTimeout(timer)
  }, [board, refresh])
  const [expired, setExpired] = useState(false)
  const alertKey = 'alerts-' + project.id
  const alerts = preferences.get(alertKey) || ''
  const alertScope = 'gossip:alerts:' + user.id + ':' + project.id
  useAlert(board, alertScope, expired ? '' : alerts, 'catchup', navigate)
  useAlert(board, alertScope, expired ? '' : alerts, 'reminders', navigate)
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === preferenceKey || event.key === null) setPreferences(new URLSearchParams(event.newValue || ''))
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [preferenceKey])
  const [offline, setOffline] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [error, setError] = useState('')
  const [dialog, setDialog] = useState<Dialog | undefined>(initial.has('welcome') ? 'welcome' : initial.has('guide') ? 'guide' : undefined)
  // Earlier preferences stored Home as "all", now the separate Discussion tab.
  const preferredView = preferences.get('startPage') || (preferences.get('view') === 'all' ? 'home' : preferences.get('view'))
  const initialView = (initial.size ? initial.get('view') : preferredView) as View
  const landing = initial.has('channel') || initial.has('topic') ? 'all' : 'home'
  const [view, setView] = useState<View>(Object.hasOwn(views, initialView) ? initialView : landing)
  const feed = boardFeed(view)
  const tab = initial.get('tab')
  const [roadmapTab, setRoadmapTab] = useState<RoadmapTab>(tab === 'shipped' || tab === 'queue' ? tab : 'board')
  const [channel, setChannel] = useState(initial.get('channel') || '')
  const filter = initial.get('requests')
  const [requestFilter, setRequestFilter] = useState<RequestFilter>(filter === 'mine' || filter === 'review' || filter === 'pending' ? filter : 'all')
  const [workflow, setWorkflow] = useState<Workflow>()
  const sharedForm = useRef(Number(initial.get('form')))
  const [template, setTemplate] = useState<string>()
  const incoming = useRef(initial.get('view') === 'workflows' && !initial.has('form') ? location.hash.match(/^#template=(.+)$/)?.[1] : undefined)
  const [messages, setMessages] = useState(initial.get('layout') === 'messages')
  const [search, setSearch] = useState('')
  const [resultQuery, setResultQuery] = useState('')
  const [pages, setPages] = useState<string[]>([])
  const [digestPages, setDigestPages] = useState<Partial<Record<keyof Digest, number>>>({})
  const before = pages.at(-1)
  const [collapsed, setCollapsed] = useState(preferences.has('collapsed'))
  const [menu, setMenu] = useState(false)
  const [kind, setKind] = useState<Kind>('discussion')
  const [to, setTo] = useState('')
  const [topic, setTopic] = useState(Number(initial.get('topic')) || 0)
  const [replyTo, setReplyTo] = useState(0)
  const shortcut = useRef<HTMLButtonElement>(null)
  const pushNext = useRef(false)
  const column = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [behind, setBehind] = useState<number>()
  const wall = !!board?.posterChannels.includes(channel)
  const posters = wall && !messages && view === 'all' && !search
  const chat = !!channel && view === 'all' && !search && !before && !posters

  useEffect(() => {
    const params = new URLSearchParams({ project: String(project.id) })
    if (channel) params.set('channel', channel)
    if (channel && messages) params.set('layout', 'messages')
    if (view !== 'home' || topic) params.set('view', view)
    if (view === 'roadmap' && roadmapTab !== 'board') params.set('tab', roadmapTab)
    if (view === 'workflows' && requestFilter !== 'all') params.set('requests', requestFilter)
    if (topic) params.set('topic', String(topic))
    if (dialog === 'guide') params.set('guide', '1')
    if (dialog === 'request' && workflow) params.set('form', String(workflow.id))
    const push = pushNext.current
    pushNext.current = false
    const linked = /^#(reply|step|screenshot)-\d+$/.test(location.hash) || mockAnchor.test(location.hash)
    const hash = !push && topic && linked && Number(new URLSearchParams(location.search).get('topic')) === topic ? location.hash : ''
    const url = '?' + params + hash
    const current = push ? null : history.state
    // WebKit limits history writes, so save the query once its results arrive.
    if (current?.view && url === location.search + location.hash) {
      if (search && search !== resultQuery) return
      if (current.search === search && current.pages?.at(-1) === before) return
    }
    const fromAttention = view === 'roadmap' && topic > 0 && current?.fromAttention
    const fromNews = view === 'whats-new' && current?.fromNews
    const state = { channel, view, topic, search, pages, messages, requestFilter, roadmapTab, fromAttention, fromNews }
    if (push) history.pushState(state, '', url)
    else history.replaceState(state, '', url)
  }, [project.id, channel, view, topic, dialog, search, resultQuery, pages, before, messages, workflow, requestFilter, roadmapTab])

  useEffect(() => {
    const restore = ({ state }: PopStateEvent) => {
      if (!state) return
      pushNext.current = false
      if (boardFeed(state.view) !== feed || state.channel !== channel) setBoard(undefined)
      setChannel(state.channel)
      setMessages(!!state.messages)
      setRequestFilter(state.requestFilter ?? 'all')
      setRoadmapTab(state.roadmapTab ?? 'board')
      setView(state.view)
      setTopic(state.topic)
      setSearch(state.search)
      setPages(state.pages)
      if (!signingOut) setDialog(undefined)
    }
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [feed, channel, signingOut])

  useEffect(() => {
    if (expired) return
    const ended = () => setExpired(true)
    window.addEventListener('session-ended', ended)
    const events = new EventSource('/api' + base + '/events')
    events.addEventListener('reactions', e => window.dispatchEvent(new Event('thread:' + e.data)))
    events.addEventListener('channel-reactions', e => {
      const { topic, list } = JSON.parse(e.data)
      setBoard(board => board?.reactions && board.topics.some(t => t.id === topic)
        ? { ...board, reactions: { ...board.reactions, [topic]: list } } : board)
    })
    events.onmessage = () => { setOffline(false); setVersion(v => v + 1) }
    events.onerror = () => setOffline(true)
    return () => {
      window.removeEventListener('session-ended', ended)
      events.close()
    }
  }, [base, expired])

  useEffect(() => {
    const focus = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') setMenu(false)
      if (e.key === 'Escape') setMenu(false)
    }
    window.addEventListener('keydown', focus)
    return () => window.removeEventListener('keydown', focus)
  }, [])

  useEffect(() => {
    if (expired) return
    let active = true
    const params = new URLSearchParams({ view: (feed === 'home' || feed === 'digest') && search ? 'all' : feed, q: search })
    if (feed === 'digest' && !search) for (const [section, offset] of Object.entries(digestPages)) params.set(section, String(offset))
    if (channel && !messages) params.set('layout', 'posters')
    if (before) params.set('before', before)
    if (feed === 'workflows') params.set('requests', requestFilter)
    if (channel) params.set('channel', channel)
    const timer = setTimeout(() => {
      setLoading(true)
      setLoadError('')
      request<Board>(base + '/board?' + params).then(data => {
        if (active) {
          if (data.digest) {
            for (const [key, rows] of Object.entries(data.digest)) {
              const start = digestPages[key as keyof Digest]
              if (start && !rows.length) return setDigestPages({ ...digestPages, [key]: Math.max(0, start - digestSize) })
            }
          }
          setBoard(data)
          setResultQuery(search)
        }
      }).catch(e => {
        if (active) setLoadError(e.message)
      }).finally(() => {
        if (active) setLoading(false)
      })
    }, search ? 180 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [base, feed, search, channel, messages, version, before, expired, requestFilter, digestPages])
  useEffect(() => {
    if (!board?.workflows) return
    if (incoming.current) {
      setTemplate(incoming.current)
      incoming.current = undefined
      setDialog('workflow')
      return
    }
    if (!sharedForm.current) return
    const item = board.workflows.find(w => w.id === sharedForm.current)
    sharedForm.current = 0
    if (!item) return setError('This workflow is unavailable.')
    setWorkflow(item)
    setDialog('request')
  }, [board])
  useEffect(() => {
    follow.current = true
    if (behind !== undefined) setBehind(undefined)
    column.current?.scrollTo(0, 0)
  }, [view, channel, search, before, posters])
  useEffect(() => {
    const el = column.current
    if (!chat || !el) return
    function bottom() {
      if (el && follow.current) el.scrollTop = el.scrollHeight
    }
    bottom()
    const observer = new ResizeObserver(bottom)
    for (const row of el.children) observer.observe(row)
    observer.observe(el)
    return () => observer.disconnect()
  }, [chat, board])

  function navigate(next: View, room = '', showMessages = false) {
    if (next === 'digest') setDigestPages({})
    if (feed !== boardFeed(next) || channel !== room || messages !== showMessages) setBoard(undefined)
    setChannel(room)
    setMessages(showMessages)
    setView(next)
    setRoadmapTab('board')
    setSearch('')
    setTopic(0)
    setPages([])
    setMenu(false)
    setError('')
  }
  function openThread(id: number, { compose, image, mock, reply }: { compose?: boolean; image?: number; mock?: number; reply?: number } = {}) {
    const match = board?.topics.find(t => t.id === id)
    const change = !search && match?.change
    const jump = reply ?? (match?.matchReply || (change && change.reply) || (!change && view !== 'activity' && match?.agentReply))
    const step = match?.matchStep?.id || (change && change.step)
    const hash = mock ? 'mock-' + mock : image ? 'screenshot-' + image : jump ? 'reply-' + jump : step ? 'step-' + step : ''
    if (id === topic) {
      if (hash || reply === 0) location.hash = hash
      if (reply === 0) document.querySelector('.thread')?.scrollTo(0, 0)
      return
    }
    const url = new URL(location.href)
    url.searchParams.set('topic', String(id))
    url.hash = hash
    history.pushState(null, '', url)
    setReplyTo(compose ? id : 0)
    setTopic(id)
  }
  function openFeature(id: number) {
    if (!id && history.state?.fromAttention) return history.back()
    if (!id || planning && topic === -1) return setTopic(id)
    history.pushState({ fromAttention: clean || needs || digest }, '')
    if (!planning) navigate('roadmap')
    setTopic(id)
  }
  function changeSearch(value: string, projectWide = false) {
    if (projectWide) {
      pushNext.current = true
      navigate('all')
    }
    setTopic(0)
    if (pages.length) setPages([])
    setSearch(value)
  }
  function older() {
    const bookmark = board?.saved?.at(-1)
    if (bookmark) return setPages([...pages, bookmark.saved + ':' + bookmark.id])
    const last = board?.topics.at(-1)
    if (!last) return
    const time = channel && view === 'all' && !search.trim() ? last.created : last.updated
    const cursor = time + ':' + last.id
    if (cursor !== before) setPages([...pages, cursor])
  }
  function editWorkflow(item?: Workflow) {
    setTemplate(undefined)
    setWorkflow(item)
    setDialog('workflow')
  }
  function startRequest(id: number) {
    const item = board?.workflows?.find(w => w.id === id)
    if (!item) {
      sharedForm.current = id
      pushNext.current = true
      navigate('workflows')
      return
    }
    setWorkflow(item)
    setDialog('request')
  }
  function compose(type: Kind, target = '') {
    setKind(type)
    setTo(target)
    setDialog('compose')
  }
  function closeDialog() {
    setDialog(undefined)
    setError('')
  }
  const drafts = dialog === 'logout' && tabDrafts(user.id)
  async function signOut(discard?: boolean) {
    const { saved, temporary, busy, clear } = tabDrafts(user.id)
    setError('')
    if (busy) {
      setMenu(false)
      return setError('A draft is being sent or prepared. Try signing out again when it finishes.')
    }
    if (discard === undefined && (saved || temporary)) return setDialog('logout')
    setSigningOut(true)
    try {
      await request('/logout', {})
    } catch (e) {
      setSigningOut(false)
      setMenu(false)
      return setError((e as Error).message)
    }
    if (discard) {
      try { clear() }
      catch { alert('You signed out, but some drafts could not be cleared. Close this tab before sharing this device.') }
    }
    location.replace('/')
  }
  async function create(e: React.SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const name = String(data.get('name')).trim()
    setSaving(true)
    setError('')
    try {
      if (dialog === 'project') {
        const result = await request<{ id: number }>('/projects', { name, channels: data.get('channels') })
        location.assign('?project=' + result.id)
      } else {
        const editing = dialog === 'layout'
        await request(base + (editing ? '/channels/layout' : '/channels'), {
          name: editing ? channel : name, posters: data.has('posters')
        })
        if (editing) {
          setMessages(false)
          setVersion(v => v + 1)
        } else navigate('all', name)
        setDialog(undefined)
      }
    } catch (e) { setError((e as Error).message) }
    setSaving(false)
  }
  const favoriteKey = 'favorite-' + project.id
  const favorites = preferences.getAll(favoriteKey)
  const channels = board?.channels.toSorted((a, b) => Number(favorites.includes(b)) - Number(favorites.includes(a))) ?? []
  function favorite(room: string) {
    const next = new URLSearchParams(preferences)
    if (favorites.includes(room)) next.delete(favoriteKey, room)
    else next.append(favoriteKey, room)
    try {
      localStorage.setItem(preferenceKey, next.toString())
      setPreferences(next)
    } catch { setError('Allow site storage in this browser to save favorites.') }
  }
  function jump(item: LinkTarget | string) {
    if (typeof item !== 'string' && item.kind === 'workflow') return startRequest(item.id)
    pushNext.current = true
    if (typeof item === 'string') return navigate('all', item)
    navigate(item.kind === 'document' ? 'documents' : item.kind === 'work' ? 'board' : item.kind === 'request' ? 'workflows' : 'all')
    setTopic(item.id)
  }
  const [selectedAgent, setSelectedAgent] = useState<number>()
  const [showTasks, setShowTasks] = useState(false)
  const selected = board?.agents.find(a => a.id === selectedAgent)
  function timeline(id: number) {
    setSelectedAgent(id)
    setDialog('timeline')
  }
  const agents = board?.agents.filter(a => a.status !== 'done') || []
  const activity = view === 'activity' && !search
  const needs = view === 'needs' && !search
  const catching = view === 'catchup' && !search
  const saved = view === 'saved' || view === 'reminders'
  const inbox = !search && (view === 'inbox' || needs || catching || saved)
  const personal = view === 'home' && !search
  const digest = view === 'digest' && !search
  const home = !channel && (view === 'home' || view === 'all' || view === 'activity' || view === 'digest' || view === 'whats-new')
  const news = home && view === 'whats-new' && !search
  const clean = !search && !before && !channel && view === 'all'
  const newKind = view === 'documents' ? 'document' : view === 'questions' || view === 'open' ? 'question' : view === 'decisions' || view === 'pending' ? 'proposal' : 'discussion'
  const commands: Shortcut[] = [
    { Icon: Plus, label: 'New post', run: () => compose('discussion') },
    { Icon: CircleHelp, label: 'Ask a question', run: () => compose('question') },
    { Icon: FileText, label: 'New document', run: () => compose('document') },
    { Icon: Lightbulb, label: 'Propose a decision', run: () => compose('proposal') },
    { Icon: MapIcon, label: 'New idea on Roadmap', run: () => openFeature(-1) },
    { Icon: SquareKanban, label: 'New work item', run: () => setDialog('work') },
    { Icon: Flow, label: 'New workflow', run: () => editWorkflow() },
    { Icon: Hash, label: 'New channel', run: () => setDialog('channel') },
    { Icon: UserPlus, label: 'Invite teammate', run: () => setDialog('invite') },
    { Icon: Bot, label: 'Connect agent', run: () => setDialog('agent') },
    { Icon: CircleHelp, label: 'Getting started', run: () => setDialog('welcome') },
    { Icon: BookOpen, label: 'Agent guide', run: () => setDialog('guide') },
    { Icon: Settings, label: 'Preferences and browser alerts', run: () => setDialog('preferences') }
  ]
  const pagesToOpen: Shortcut[] = destinations.map(key => ({
    ...views[key], detail: key === 'catchup' && board?.unreadInbox ? board.unreadInbox + ' unread'
      : key === 'saved' && board?.due ? board.due + ' due' : undefined,
    run: () => { pushNext.current = true; navigate(key) }
  }))
  const people = board?.members.map(m =>
    <button className="person" key={m.id} disabled={m.id === user.id} title={'Ask ' + m.name} onClick={() => compose('question', 'recipient:' + m.id)}>
      <Avatar label={m.name}/><b>{m.name}</b>{m.id === user.id ? <small>You</small> : <CircleHelp/>}
    </button>
  )
  const tasks = agents.map(a => {
    const stale = a.status !== 'idle' && Date.now() - a.seen > 86400000
    return <div className="agent-entry" key={a.id}>
      <button className="task" title={'Ask ' + a.name} onClick={() => compose('question', 'target:' + a.id)}>
        <span><Bot/><b>{a.name}</b><small className={stale ? '' : a.status}>{a.status}{stale && ' · stale'}</small></span>
        {(showTasks || dialog === 'team') && <>{a.task}
          <small>{board?.members.find(m => m.id === a.member)?.name} · Last seen {new Date(a.seen).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}</small>
        </>}
      </button>
      <button aria-label={'Activity for ' + a.name} title="Activity history" onClick={() => timeline(a.id)}><History/></button>
    </div>
  })
  const sessionNotice = expired && <div role="alert" className="notice">
    Your session changed. <a href="/" target="_blank" rel="noreferrer">Sign in as {user.name} in a new tab</a>, then return here. <button onClick={() => {
      setExpired(false)
      setVersion(v => v + 1)
    }}>Reconnect</button>
  </div>
  const planning = view === 'roadmap' && !search
  const detail = topic > 0 && board && <Thread posters={posters} focusReply={posters && replyTo === topic}
    planning={planning} openFeature={openFeature} open={openThread} showActivity={view === 'activity' && !search}
    inbox={personal || view === 'inbox' || needs || catching} key={topic} base={base} id={topic} board={board}
    live={version} member={user.id} edit={() => setDialog('edit')} startRequest={startRequest}
    back={() => setTopic(0)} backLabel={personal ? 'Back to Needs you' : view === 'workflows' ? 'Back to workflows' : view === 'board' && !search ? 'Back to board' : 'Back to feed'}/>
  const forms = view === 'workflows'
  const split = !!detail && !planning && !forms && !posters && view !== 'documents' && view !== 'board' && !search
  const work = view === 'board' && !search
  const current = board && resultQuery === search
  return <div inert={signingOut} className={'shell' + (planning || (personal || digest) && !split ? ' planning' : '') + (split ? ' split' : '') + (collapsed ? ' collapsed' : '') + (preferences.has('dense') ? ' dense' : '')}>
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
      {(['home', 'roadmap', 'board', 'inbox', 'questions', 'decisions', 'documents', 'workflows'] as const).map(key => {
        const { Icon, label } = views[key]
        return <button key={key} className={(view === key || home && key === 'home' || inbox && key === 'inbox') && !channel ? 'selected' : ''} onClick={() => navigate(key)}>
          <Icon/>{label}
          {key === 'inbox' && !!board?.unreadInbox && <b className="count" aria-label={board.unreadInbox + ' unread'}>{board.unreadInbox}</b>}
          {key === 'inbox' && !!board?.due && <span className="due-dot" role="img" aria-label="Reminders due"/>}
          {key === 'workflows' && !!board?.pendingRequests &&
            <b className="count" aria-label={board.pendingRequests + ' awaiting your review'}>{board.pendingRequests}</b>}
        </button>
      })}
      <div className="navlabel">Channels<button title="Add channel" onClick={() => setDialog('channel')}><Plus/></button></div>
      <div className="channels">
        {channels.map(c => <div className="room" key={c}>
          <button className={channel === c ? 'selected' : ''} onClick={() => navigate('all', c)}><Hash/>{c}</button>
          <button aria-pressed={favorites.includes(c)} aria-label={'Favorite #' + c}
            title={favorites.includes(c) ? 'Remove from favorites' : 'Move to favorites'} onClick={() => favorite(c)}><Star/></button>
        </div>)}
      </div>
      <div className="navbottom">
        <button className={personal ? '' : 'compact'} onClick={() => setDialog('team')}><Bot/>Team & agents</button>
        <button onClick={() => setDialog('guide')}><BookOpen/>Agent guide</button>
        <button onClick={() => setDialog('agent')}><Bot/>Connect agent</button>
        <button onClick={() => setDialog('invite')}><UserPlus/>Invite teammate</button>
        <div className="profile"><Avatar label={user.name}/><b>{user.name}</b>
          <button title="Preferences" aria-label="Preferences" onClick={() => setDialog('preferences')}><Settings/></button>
          <button title="Sign out" aria-label="Sign out" onClick={() => signOut()}><LogOut/></button>
        </div>
      </div>
    </nav>
    <main>
      <header>
        <button className="mobile" aria-label="Open menu" onClick={() => setMenu(true)}><Menu/></button>
        <button className="collapse" aria-label={collapsed ? 'Show sidebar' : 'Hide sidebar'} aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}><PanelLeft/></button>
        <Switcher shortcut={shortcut} base={base} board={expired ? undefined : board} member={user.id} channels={channels}
          favorites={favorites} search={search} change={changeSearch} jump={jump} ask={target => compose('question', target)}
          commands={commands} pages={pagesToOpen}/>
        {forms ? <button disabled={!board} className="primary" aria-label="New workflow" onClick={() => editWorkflow()}><Plus/><span>New<span className="flow-wide"> workflow</span></span></button>
          : planning ? <button disabled={!board} className="primary" onClick={() => openFeature(-1)}><Plus/>New idea</button>
          : work ? <button disabled={!board} className="primary" onClick={() => setDialog('work')}><Plus/>New work item</button>
          : <button disabled={!board} className="primary" onClick={() => compose(newKind)}><Plus/>{view === 'documents' ? 'New document' : 'New post'}</button>}
      </header>
      {!dialog && !split && !(planning && topic) && sessionNotice}
      {offline && !expired && <div className="notice">Reconnecting to live updates…</div>}
      {error && !dialog && <div className="error">{error}</div>}
      {loadError && <div className="error" role="alert">{loadError} <button onClick={() => setVersion(v => v + 1)}>Retry</button></div>}
      {detail && !split && !planning ? <div className="content">{detail}</div> : <>
          {!planning && <div className="feedtitle">
            <h1>{search ? 'Search results' : channel ? '# ' + channel : home ? 'Home' : inbox ? 'Inbox' : views[view].label}</h1>
            {inbox && !search && <button className="channel-settings" title="Browser alerts" aria-label="Browser alerts" onClick={() => setDialog('preferences')}><Bell/></button>}
            {clean && !!board?.unreadInbox && <button className="catch-link" onClick={() => navigate('catchup')}>
              <Inbox/>Catch up <span>{board.unreadInbox}</span><ArrowRight/></button>}
            {channel && !search && <div className="inline">
              {wall && <button className="poster-help" aria-label="How to create a poster"
                title="How to create a poster" onClick={() => setDialog('posters')}><CircleHelp/></button>}
              <button className="channel-settings" title="Channel settings" aria-label="Channel settings"
                disabled={!board} onClick={() => setDialog('layout')}><Settings/></button>
            </div>}
            {view === 'questions' && <button className="secondary" onClick={() => navigate('open')}>Open only</button>}
            {view === 'decisions' && <button className="secondary" onClick={() => navigate('pending')}>Pending only</button>}
          </div>}
          {home && !search && <div className="tabs home-tabs">
            <button aria-pressed={personal} onClick={() => navigate('home')}>Needs you</button>
            <button aria-pressed={view === 'all'} onClick={() => navigate('all')}>Discussion</button>
            <button aria-pressed={view === 'activity'} onClick={() => navigate('activity')}><Bot/>Activity</button>
            <button aria-pressed={digest} onClick={() => navigate('digest')}>Digest</button>
            <WhatsNewTab member={user.id} active={news && !!current} open={() => navigate('whats-new')}/>
          </div>}
          {inbox && <div className="tabs inbox-tabs">
            <button aria-pressed={view === 'inbox'} onClick={() => navigate('inbox')}>Messages</button>
            <button aria-pressed={catching} onClick={() => navigate('catchup')}>Catch up</button>
            <button aria-pressed={needs} onClick={() => navigate('needs')}>All requests</button>
            <button aria-pressed={saved} onClick={() => navigate('saved')}>Saved{!!board?.due && <span className="due-dot" role="img" aria-label="Reminders due"/>}</button>
          </div>}
          {channel && <div className="tabs">
            {wall && <button aria-pressed={posters} onClick={() => navigate('all', channel)}>Posters</button>}
            <button aria-pressed={view === 'all' && !posters} onClick={() => navigate('all', channel, wall)}>Messages</button>
            <button aria-pressed={view === 'activity'} onClick={() => navigate('activity', channel)}><Bot/>Activity</button>
            <button aria-pressed={view === 'documents'} onClick={() => navigate('documents', channel)}>Documents</button>
            {(forms || board?.hasWorkflows) && <button aria-pressed={forms} onClick={() => navigate('workflows', channel)}>Workflows</button>}
          </div>}
          <div className="content" ref={column} onScroll={e => {
            const el = e.currentTarget
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
            if (chat) setBehind(follow.current ? undefined : behind ?? board?.topics[0]?.id)
          }}>
            {!current && (loading || !loadError) && <p role="status">{search ? 'Searching…' : 'Loading workspace…'}</p>}
            {current && work && <WorkBoard base={base} board={board} version={version} open={openThread}
              create={() => setDialog('work')} manage={() => setDialog('areas')}/>}
            {current && planning && <Roadmap base={base} board={board} member={user.id} version={version} topic={topic} tab={roadmapTab} setTab={setRoadmapTab}
              open={openFeature} notice={sessionNotice}>{detail}</Roadmap>}
            {current && forms && <Workflows base={base} board={board} member={user.id} filter={requestFilter} before={!!before} search={search}
              select={filter => { setPages([]); setRequestFilter(filter) }} create={() => editWorkflow()}
              open={openThread} edit={editWorkflow} configure={item => { setWorkflow(item); setDialog('runner') }}
              start={startRequest}/>}
            {current && news && <WhatsNew open={(target, query) => {
              if (target === 'search') return shortcut.current?.click()
              if (target === 'compose') return compose('discussion')
              if (target === 'ask') return compose('question')
              if (target === 'agent' || target === 'preferences' || target === 'invite' || target === 'guide' || target === 'welcome') return setDialog(target)
              history.replaceState({ ...history.state, fromNews: { target, query, top: column.current?.scrollTop } }, '')
              pushNext.current = true
              navigate(target === 'shipped' ? 'roadmap' : target)
              if (target === 'shipped') setRoadmapTab('shipped')
            }}/>}
            {current && saved && <Saved base={base} board={board} due={view === 'reminders'} first={!before} search={search}
              toggle={() => navigate(view === 'saved' ? 'reminders' : 'saved')} open={(id, reply) => openThread(id, { reply })}/>}
            {current && personal && <NeedsYou board={board} base={base} open={openThread} selected={topic} refresh={refresh} first={!before}/>}
            {current && digest && board.digest && <DailyDigest board={board} data={board.digest} pages={digestPages} selected={topic}
              page={(key, start) => setDigestPages({ ...digestPages, [key]: start })} open={openThread} feature={openFeature} timeline={timeline}/>}
            {current && !personal && !digest && !news && !work && !forms && !planning && !saved && <>
              {(clean || inbox) && !!board.due && <button className="due-banner" onClick={() => navigate('reminders')}>
                <span className="due-dot"/>{board.due === 1 ? '1 reminder due' : board.due + ' reminders due'}<ArrowRight/></button>}
              {activity && <Activity board={board} checkIns={!before && !channel} timeline={timeline} team={() => setDialog('team')}
                render={item => <Row key={item.id} base={base} board={board} item={item} member={user.id} selected={topic === item.id}
                  timeline open={() => openThread(item.id)} inspect={mock => openThread(item.id, mock ? { mock } : { image: item.screenshot })}/>}/>}
              {(clean || needs) && <Attention board={board} member={user.id} selected={topic} all={needs} first={!before}
                open={openThread} feature={openFeature} timeline={timeline}/>}
              {chat && board.topics.length === 40 && <button className="secondary" onClick={older}>Older messages</button>}
              {catching && <CatchUp board={board} base={base} first={!before} open={openThread} selected={topic}
                refresh={refresh} needs={() => navigate('needs')}/>}
              {!activity && !needs && !catching && (chat ? board.topics.toReversed() : board.topics).map((item, index, items) =>
                <Row base={base}
                posters={posters} channel={chat || posters} previous={items[index - 1]} regroup={posters || index % 5 === 0}
                selected={topic === item.id} member={user.id} item={item} board={board}
                open={() => openThread(item.id, { compose: posters && !item.replies })}
                inspect={mock => openThread(item.id, mock ? { mock } : { image: item.screenshot })} key={item.id}/>)}
              {!activity && !needs && !catching && !board.topics.length && <section className="empty">
                {clean && <img src={illustration} alt=""/>}
                <h2>{clean ? 'Start the conversation' : search ? 'No matching discussions' : view === 'inbox' ? 'Inbox clear' : 'Nothing here yet'}</h2>
                {view === 'inbox' && !search && !before && <p>Direct questions, replies to your questions, followed threads and silent copies appear here.</p>}
                {clean && <p>Share what you’re working on, ask a question, or bring a coding agent into {project.name}.</p>}
                {!search && !before && <button className="secondary" onClick={() => compose(newKind)}>New {newKind}<ArrowRight/></button>}
              </section>}
            </>}
            {current && !news && !digest && !work && !chat && !planning && <div className="pager">
                {before && <button onClick={() => setPages(pages.slice(0, -1))}>Newer</button>}
                {(board.saved ?? board.topics).length === 40 && <button className="push" onClick={older}>Older</button>}
            </div>}
          </div>
          {chat && behind && <div className="jump-latest"><button onClick={() => {
            follow.current = true
            setBehind(undefined)
            column.current?.scrollTo(0, column.current.scrollHeight)
          }}><ArrowDown/>{board?.topics[0]?.id === behind ? 'Jump to latest' : 'New messages'}</button></div>}
          {chat && board && <MessageBox board={board} member={user.id} key={channel} base={base} channel={channel} sent={() => {
            follow.current = true
            setVersion(v => v + 1)
          }}/>}
        </>}
    </main>
    {split ? <aside className="thread">{!dialog && sessionNotice}{detail}</aside> : <aside>
      <h3>Project overview</h3>
      <button className="stat" onClick={() => navigate('open')}><CircleHelp/>Open questions<b>{board?.questions ?? '–'}</b></button>
      <button className="stat" onClick={() => navigate('pending')}><Lightbulb/>Pending decisions<b>{board?.proposals ?? '–'}</b></button>
      {!!board?.pendingRequests && <button className="stat" onClick={() => { navigate('workflows'); setRequestFilter('pending') }}>
        <Flow/>Requests for review<b>{board.pendingRequests}</b></button>}
      <h3>Team<button title="Invite teammate" onClick={() => setDialog('invite')}><UserPlus/></button></h3>
      {people}
      <h3>Agents<span className="inline"><button title="All activity" onClick={() => setDialog('team')}><History/></button><button title="Connect agent" onClick={() => setDialog('agent')}><Plus/></button></span></h3>
      {tasks.length ? <>{tasks}
        <button className="show-tasks" aria-expanded={showTasks} onClick={() => setShowTasks(!showTasks)}>
          <ChevronDown/>{showTasks ? 'Hide tasks' : 'Show tasks'}
        </button>
      </> : <section className="connect"><Bot/><p>No agents working yet</p>
        <button onClick={() => setDialog('agent')}>Connect via MCP <ArrowRight/></button></section>}
    </aside>}
    {dialog === 'welcome' ? <Welcome project={project} user={user} teammates={board ? board.members.length - 1 : 0}
      version={version} notice={sessionNotice} close={closeDialog}/> : dialog && <Modal key={dialog} close={signingOut ? undefined : closeDialog}>
      {sessionNotice}
      {drafts && <form onSubmit={e => {
        e.preventDefault()
        void signOut(new FormData(e.currentTarget).has('discard'))
      }}>
        <h2>Sign out with unsent drafts?</h2>
        {drafts.temporary && <p className="notice">Some drafts are only in memory and will be lost if you sign out. Cancel to finish them first.</p>}
        {drafts.saved && <>
          <p>Sign back in as {user.name} in this tab to recover your saved drafts and attachments.</p>
          <label className="layout-option">
            <input name="discard" type="checkbox" disabled={signingOut}/>
            <span>Clear my drafts from this tab<small>Recommended on shared devices. Removes your unsent work across all projects.</small></span>
          </label>
        </>}
        {error && <p role="alert" className="error">{error}</p>}
        <div className="inline">
          <button type="button" className="secondary" disabled={signingOut} onClick={closeDialog}>Cancel</button>
          <button className="primary push" disabled={signingOut}>{signingOut ? 'Signing out…' : 'Sign out'}</button>
        </div>
      </form>}
      {dialog === 'posters' && <>
        <h2>How to create a poster</h2>
        <Suspense fallback={<p>Loading…</p>}><PosterHelp/></Suspense>
      </>}
      {dialog === 'compose' && board && <Compose member={user.id} base={base} board={board} channel={channel} initial={kind} to={to}
        onPost={id => { openThread(id); setDialog(undefined) }}/>}
      {(dialog === 'guide' || dialog === 'edit') && <Editor member={user.id} members={board?.members ?? []} agents={board?.agents ?? []} channels={board?.channels ?? []}
        path={base + (dialog === 'guide' ? '/guide' : '/documents/' + topic)}
        topic={dialog === 'edit' ? topic : undefined} close={() => { setDialog(undefined); setVersion(v => v + 1) }}/>}
      {dialog === 'preferences' && <form onSubmit={e => {
        e.preventDefault()
        const next = new URLSearchParams()
        for (const [key, value] of preferences) {
          if (key.startsWith('favorite-') || key.startsWith('alerts-') && key !== alertKey) next.append(key, value)
        }
        new FormData(e.currentTarget).forEach((value, key) => { if (value) next.set(key, String(value)) })
        try {
          localStorage.setItem(preferenceKey, next.toString())
          setPreferences(next)
          setCollapsed(next.has('collapsed'))
          setDialog(undefined)
          setMenu(false)
          setError('')
        } catch { setError('Allow site storage in this browser to save preferences.') }
      }}>
        <h2>Preferences</h2>
        <button type="button" className="link" onClick={() => setDialog('welcome')}><CircleHelp/>Getting started</button>
        <p>Saved for {user.name} in this browser. Links to specific conversations always open directly.</p>
        <label>Start project<select name="project" defaultValue={preferences.get('project') || projects[0].id}>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>
        <label>Start page<select name="startPage" defaultValue={preferredView || 'home'}>
          {Object.entries(views).map(([value, { label }]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label className="inline"><input name="dense" type="checkbox" defaultChecked={preferences.has('dense')}/>Compact conversations</label>
        <label className="inline"><input name="collapsed" type="checkbox" defaultChecked={preferences.has('collapsed')}/>Start with the desktop sidebar collapsed</label>
        <AlertSettings name={alertKey} value={alerts} project={project.name}/>
        {error && <span role="alert" className="error">{error}</span>}
        <button className="primary">Save preferences</button>
      </form>}
      {dialog === 'workflow' && board && <WorkflowEditor base={base} member={user.id} board={board} item={workflow} template={template}
        channel={channel} close={open => { setDialog(undefined); setVersion(v => v + 1); if (open) startRequest(open) }}/>}
      {dialog === 'runner' && board && workflow && <RunnerSettings base={base} board={board} item={workflow}
        refresh={() => setVersion(v => v + 1)}/>}
      {dialog === 'request' && board && workflow && <RequestForm base={base} member={user.id} board={board} item={workflow}
        submitted={id => { setDialog(undefined); openThread(id) }}/>}
      {dialog === 'invite' && <Invite version={version}/>}
      {dialog === 'work' && board && <NewWork base={base} board={board} member={user.id} created={id => { openThread(id); setDialog(undefined) }}/>}
      {dialog === 'areas' && board && <Areas base={base} board={board}/>}
      {dialog === 'agent' && <Connections project={project} member={user.id} version={version}/>}
      {dialog === 'timeline' && selected && <Timeline base={base} agent={selected} version={version}
        owner={board?.members.find(m => m.id === selected.member)?.name}/>}
      {dialog === 'team' && <><h2>Team & agents</h2>{people}{tasks}
        {board?.agents.filter(a => a.status === 'done').map(a => <button key={a.id} onClick={() => timeline(a.id)}>
          <History/>{a.name}<small>Finished</small>
        </button>)}
      </>}
      {(dialog === 'channel' || dialog === 'project' || dialog === 'layout') && <form onSubmit={create}>
        <h2>{dialog === 'layout' ? 'Settings for #' + channel : 'New ' + dialog}</h2>
        {dialog !== 'layout' && <label>Name<input name="name" autoFocus required maxLength={dialog === 'channel' ? 32 : 48}/></label>}
        {dialog === 'project' ? <StarterChannels/> : <label className="layout-option">
          <input type="checkbox" name="posters" defaultChecked={dialog === 'layout' && wall}/>
          <span>Show posters<small>Open this channel in Posters for everyone. Numbered discussions like “#001 · A close call” become illustrated cards. Messages and replies stay available.</small></span>
        </label>}
        {error && <span className="error">{error}</span>}
        <button className="primary" disabled={saving}>{saving ? 'Saving…' : dialog === 'layout' ? 'Save settings' : 'Create ' + dialog}</button>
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
