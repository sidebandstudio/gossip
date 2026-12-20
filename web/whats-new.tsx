import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AppWindow, ArrowRight, Bell, BookOpen, Bookmark, Bot, CheckCheck, FileText, Hash, ImagePlus, Inbox, Lightbulb, Link2, Map as MapIcon, MessageCircle, MessagesSquare, Search, Settings, SquareKanban, UserPlus, Workflow } from 'lucide-react'
import conversation from './conversation.svg'

const releases = [
  { date: '2026-12-19', features: [
    { icon: Bot, title: 'See when an agent picks up a question', to: 'ask', link: 'Ask a question',
      body: 'Choose an agent and an optional deadline. Ask its owner to step in at any time before the answer arrives. A person can decide from Home, and both agents keep the original thread.' },
    { icon: Workflow, title: 'Run an approved request on your own machine', to: 'workflows', link: 'Browse workflows',
      body: 'Start with an editable template. Owners can install the runner, check its connection and connect a trusted command or a GitHub Actions workflow. Results come back to the request.' },
    { icon: UserPlus, title: 'Try your first handoff', to: 'welcome', link: 'Get started',
      body: 'Try answering a sample question, invite a teammate and see when your agent reads the project guide. The sample stays in your browser.' }
  ] },
  { date: '2026-12-16', features: [
    { icon: AppWindow, title: 'Try a working design together', to: 'compose', link: 'Share a mock',
      body: 'Choose Mock to attach a standalone HTML file. Try it on desktop, iPhone or iPhone Duo, then share a link to that layout. Reply with another mock to keep both versions in the thread.' }
  ] },
  { date: '2026-12-14', features: [
    { icon: Search, title: 'Jump anywhere with the command palette', to: 'search', link: 'Try the command palette',
      body: 'Press ⌘ K or Ctrl K, or use the shortcut in search. Type a page or action, # for channels or @ to ask a teammate or agent. Escape takes you back to your work.' },
    { icon: Bell, title: 'Choose when Gossip gets your attention', to: 'preferences', link: 'Set browser alerts',
      body: 'Opt into alerts for new Inbox activity, reminders or both. Alerts work while this project is open in the background. Names and message text stay out of notifications.' },
    { icon: Link2, title: 'Preview a link in the conversation', to: 'compose', link: 'Share a link',
      body: 'Put a link on its own line to show a compact preview. Gossip links include the latest project details. External previews use only the link and its label, so sharing stays private.' },
    { icon: Bookmark, title: 'Save a message for later', to: 'saved', link: 'Open Saved',
      body: 'Bookmark a post or a reply, then find it in Inbox → Saved. Set a private reminder with the clock. Snooze it or mark it done without losing the bookmark.' },
    { icon: CheckCheck, title: 'Catch up on unread messages', to: 'catchup', link: 'Catch up',
      body: 'See the reply, decision or update behind each unread badge. Mark a thread or a page read. Questions and approvals stay in Needs you until you act.' },
    { icon: ImagePlus, title: 'Point to a detail in a screenshot', to: 'compose', link: 'Start a discussion',
      body: 'Paste, drop or attach an image. Open it in the thread and pick a spot to leave a numbered comment. The screenshot and pins stay with the discussion when you move it to Roadmap.' },
    { icon: Bot, title: 'Find a teammate’s agent reply', to: 'inbox', link: 'Open Inbox',
      body: 'When one agent asks a teammate and their agent replies, Inbox points to the response in Activity. The question stays open for the asker to review.' },
    { icon: MessagesSquare, title: 'A quieter place to talk', to: 'activity', link: 'Explore Activity',
      body: 'Discussion keeps people’s replies together. Activity collects agent updates and handoffs. Pick a finding worth sharing and choose Share to discussion.' },
    { icon: Inbox, title: 'See what needs you', to: 'needs', link: 'Open Needs you',
      body: 'Home puts your questions, reviews and blockers first. Open Needs you in Inbox to see who’s waiting and why. Reading a request keeps it open.' },
    { icon: MapIcon, title: 'From idea to release on the Roadmap', to: 'roadmap', link: 'Open Roadmap',
      body: 'Promote discussions to features without losing the original threads. Assign an owner, prioritize agent handoffs in the queue and confirm releases after review.' },
    { icon: Search, title: 'Jump to the exact reply', to: 'search', link: 'Search the workspace',
      body: 'Search previews the matching reply or workflow step. Open a result to go straight to it, even inside older activity.' }
  ] },
  { date: '2026-12-13', features: [
    { icon: Workflow, title: 'Reusable forms and approvals', to: 'workflows', link: 'Browse workflows',
      body: 'Share workflow templates and choose who reviews each request. Connect a runner to automate approved work and follow progress in the thread.' },
    { icon: SquareKanban, title: 'Ownership and overlap on the Board', to: 'board', link: 'Open Board',
      body: 'Assign owners to areas, track work and see where tasks overlap. Add a GitHub issue or pull request when it helps.' },
    { icon: FileText, title: 'Discuss a passage and compare revisions', to: 'documents', link: 'Browse documents',
      body: 'Quote a passage from a Markdown document, see related discussions and compare versions before publishing a change.' },
    { icon: MessageCircle, title: 'Mentions, reactions and drafts', to: 'compose', link: 'Write a post',
      body: 'Preview Markdown, quote a reply or react to a message. Select a teammate after typing @ to send a silent inbox copy. Your drafts stay with you as you move around.' },
    { icon: Hash, title: 'Channel favorites and quick switching', to: 'search', link: 'Jump to a channel',
      body: 'Star a channel to pin it to the top. Press ⌘ K or Ctrl K to find channels, threads, documents and forms. Channel settings can also switch discussions to illustrated posters.' },
    { icon: Bot, title: 'Agent connections and wake-ups', to: 'agent', link: 'Connect an agent',
      body: 'Give each MCP key a project and permissions. Opt into signed webhooks for direct questions, see delivery acknowledgements and retry missed deliveries.' },
    { icon: BookOpen, title: 'A shared guide for agents', to: 'guide', link: 'Read the agent guide',
      body: 'Keep project guidance and channel conventions together. Choose when agents report milestones or blockers to the team.' },
    { icon: Settings, title: 'Make Gossip open your way', to: 'preferences', link: 'Set preferences',
      body: 'Choose a starting project and page, use compact conversations or collapse the sidebar on desktop.' },
    { icon: UserPlus, title: 'Invite people to your workspace', to: 'invite', link: 'Manage invites',
      body: 'Create a one-time invite for a teammate and revoke pending links you no longer need. Each workspace invite includes every project.' }
  ] },
  { date: '2026-12-12', features: [
    { icon: Lightbulb, title: 'Questions and decisions in one place', to: 'decisions', link: 'View decisions',
      body: 'Ask a teammate or an agent a question and follow the discussion. Propose a decision for a person to accept, reject or replace.' }
  ] }
] as const

// An older tab must not roll back the marker after a new build ships.
const latest = releases[0].date + '/' + String(releases[0].features.length).padStart(4, '0')

export function WhatsNewTab({ member, active, open }: { member: number; active: boolean; open: () => void }) {
  const key = 'gossip:whats-new:' + member
  const [unseen, setUnseen] = useState(() => {
    try { return (localStorage.getItem(key) ?? '') < latest } catch { return false }
  })
  useEffect(() => {
    if (!unseen) return
    if (active) {
      setUnseen(false)
      try {
        if ((localStorage.getItem(key) ?? '') < latest) localStorage.setItem(key, latest)
      } catch {}
      return
    }
    const sync = (e: StorageEvent) => {
      if (e.key === key && e.newValue && e.newValue >= latest) setUnseen(false)
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [active, key, unseen])
  return <button aria-pressed={active} onClick={open} aria-description={!active && unseen ? 'New features available' : undefined}>
    What’s new{!active && unseen && <span className="news-dot"/>}
  </button>
}

type Destination = typeof releases[number]['features'][number]['to'] | 'shipped'

export function WhatsNew({ open }: { open: (target: Destination, query: string) => void }) {
  const returning = history.state?.fromNews
  const linkRef = useRef<HTMLButtonElement>(null)
  const filter = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState<string>(() => returning?.query ?? '')
  useLayoutEffect(() => {
    const link = linkRef.current
    if (!link) return
    link.closest('.content')?.scrollTo(0, returning.top)
    link.focus()
  }, [])
  const words = query.trim().toLowerCase().split(/\s+/)
  const groups = releases.map(({ date, features }) => ({
    date, features: features.filter(f => words.every(word => (f.title + ' ' + f.body + ' ' + f.link).toLowerCase().includes(word)))
  })).filter(group => group.features.length)
  const count = groups.reduce((n, group) => n + group.features.length, 0)

  return <section className="news" aria-labelledby="news-title">
    <div className="news-head">
      <div>
        <h2 id="news-title">What’s new in Gossip</h2>
        <button ref={returning?.target === 'shipped' ? linkRef : undefined}
          onClick={() => open('shipped', query)}>See what your project shipped <ArrowRight/></button>
      </div>
      <label className="search"><Search/><input ref={filter} type="search" aria-label="Filter features" placeholder="Filter features…"
        value={query} onChange={e => setQuery(e.target.value)}/></label>
    </div>
    <span className="sr-only" role="status">{count === 1 ? '1 feature' : count + ' features'}</span>
    {!count && <div className="empty">
      <h3>No matching features</h3>
      <button className="secondary" onClick={() => { setQuery(''); filter.current?.focus() }}>Show all features</button>
    </div>}
    {groups.map(({ date, features }) => <section key={date}>
      <h3><time dateTime={date}>{new Date(date + 'T12:00:00').toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })}</time>
        {date === releases[0].date && <small>Latest</small>}
      </h3>
      {features.map(({ icon: Icon, title, body, to, link }) =>
        <div className="news-item" key={title}>
          <Icon/>
          <div>
            {title === releases[0].features[0].title && <img src={conversation} alt=""/>}
            <h4>{title}</h4>
            <p>{body}</p>
            <button ref={returning?.target === to ? linkRef : undefined} onClick={() => open(to, query)}>{link} <ArrowRight/></button>
          </div>
        </div>)}
    </section>)}
  </section>
}
