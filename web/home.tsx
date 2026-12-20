import { useEffect, useState, type ReactNode } from 'react'
import { ArrowRight, Bot, Check, CheckCheck, CheckCircle2, ChevronLeft, ChevronRight, CircleHelp, GitMerge, History, Lightbulb, Map as MapIcon, MessageCircle, SquareKanban, TriangleAlert, UserRound, Workflow } from 'lucide-react'
import { agentLead, authorLabel, digestSize, homeLimit, needsHelp, type Board, type Digest, type FocusItem, type Topic } from '../model.ts'
import { PostPreview } from './documents.tsx'
import { Avatar, Time } from './discussion.tsx'
import illustration from './conversation.svg'
import { request } from './account.tsx'

export function NeedsYou({ board, base, open, selected, first, refresh }: {
  board: Board; base: string; open: (id: number) => void; selected: number; first: boolean; refresh: () => void
}) {
  const [sending, setSending] = useState(0)
  const [error, setError] = useState('')
  const [sent, setSent] = useState<{ topic: number; body: string }>()
  useEffect(() => {
    if (!sent) return
    const timer = setTimeout(() => setSent(undefined), 6000)
    return () => clearTimeout(timer)
  }, [sent])
  async function answer(topic: number, body: string) {
    if (sending) return
    setSending(topic)
    setError('')
    try {
      await request(base + '/answers', { topic, body })
      setSent({ topic, body })
      refresh()
    } catch (e) { setError((e as Error).message) }
    finally { setSending(0) }
  }
  return <section className="direct" aria-label="Needs you">
    {error && <p role="alert" className="error">{error}</p>}
    {sent && <p role="status" className="direct-sent"><CheckCircle2/>Replied · {sent.body}
      <button className="link" onClick={() => open(sent.topic)}>View thread</button>
    </p>}
    {!board.topics.length && <div className="empty">
      <img src={illustration} alt=""/>
      <h2>{first ? 'You’re all caught up' : 'No older questions'}</h2>
      <p>Questions and decisions addressed to you will appear here.</p>
    </div>}
    {board.topics.map(item => {
      const proposal = item.kind === 'proposal'
      const choices = proposal ? ['Accept', 'Reject'] : item.choices?.options
      const label = authorLabel(board, item)
      const pick = item.choices?.recommendation
      const ask = item.agent && agentLead(item.body)?.ask || item.title
      return <div className="direct-item" key={item.id} data-agent={item.agent || undefined}>
        <div className="direct-by">
          <Avatar label={label} bot={!!item.agent}/><b>{label}</b>
          <span>#{item.channel}</span><Time value={item.created}/>
          {proposal ? <span className="proposal"><Lightbulb/>Decision</span> : <span className="question"><CircleHelp/>Question</span>}
        </div>
        <button className="direct-title" title={ask} aria-current={item.id === selected || undefined} onClick={() => open(item.id)}>
          <span>{ask}</span><ChevronRight/>
        </button>
        {item.agentQuestion?.reason && <p><CircleHelp/>{item.agentQuestion.escalatedBy ?
          authorLabel(board, { member: item.agentQuestion.escalatedBy, agent: item.agentQuestion.escalatedByAgent }) :
          'Response deadline'} · {item.agentQuestion.reason}</p>}
        {pick && <p><Bot/>{board.agents.find(a => a.id === item.agent)?.name} recommends <strong>{pick}</strong></p>}
        <div className="direct-actions" role="group" aria-label={ask}>
          {choices ? choices.map(choice => <button key={choice} disabled={!!sending} className="secondary"
            onClick={() => answer(item.id, choice)}>{choice}</button>) :
            <button className="secondary" onClick={() => open(item.id)}><MessageCircle/>Write a reply</button>}
          {sending === item.id && <small role="status">Sending…</small>}
        </div>
      </div>
    })}
  </section>
}

const sections = {
  waiting: [CircleHelp, 'Waiting for you', 'No decisions waiting'],
  merged: [GitMerge, 'Merged', 'No merges reported in the last 24 hours'],
  blocked: [TriangleAlert, 'Blocked', 'No current blockers']
} as const

export function DailyDigest({ board, data, pages, selected, page, open, feature, timeline }: {
  board: Board; data: Digest; pages: Partial<Record<keyof Digest, number>>; selected: number
  page: (key: keyof Digest, start: number) => void; open: (id: number) => void; feature: (id: number) => void; timeline: (id: number) => void
}) {
  return <div className="digest">
    <header><h2>Daily digest</h2><time>{new Date(board.asOf).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</time></header>
    {(['waiting','merged','blocked'] as const).map(key => {
      const [Icon, label, empty] = sections[key]
      const rows = data[key]
      const total = rows[0]?.total ?? 0
      const start = pages[key] ?? 0
      return <section key={key} aria-label={label}>
        <header>
          <Icon className={key}/><h3>{label}</h3><b>{total}</b>
          {key === 'merged' && <small>Last 24 hours</small>}
          {total > digestSize && <span className="push">
            <small aria-live="polite">{start + 1}–{start + rows.length}</small>
            <button aria-label={'Previous · ' + label} disabled={!start} onClick={() => page(key, start - digestSize)}><ChevronLeft/></button>
            <button aria-label={'Next · ' + label} disabled={start + rows.length >= total} onClick={() => page(key, start + digestSize)}><ChevronRight/></button>
          </span>}
        </header>
        {!rows.length && <p>{empty}</p>}
        {rows.map(row => {
          const by = authorLabel(board, row)
          return <button className={'digest-item' + (key === 'blocked' && row.topic ? ' with-reason' : '')}
            key={row.topic || 'agent-' + row.agent} data-agent={row.agent || undefined}
            aria-current={selected === row.topic || undefined} onClick={() => row.topic ?
              key === 'blocked' ? feature(row.topic) : open(row.topic) : timeline(row.agent!)}>
            <span title={row.title}>{row.title}</span>
            <small><Avatar label={by} bot={!!row.agent}/><span title={by}>{by}</span></small>
            <small className="digest-detail" title={row.detail ?? undefined}>{row.detail || <Time value={row.created}/>}</small>
            <ChevronRight/>
          </button>
        })}
      </section>
    })}
  </div>
}

export function Activity({ board, checkIns, timeline, team, render }: {
  board: Board; checkIns: boolean; timeline: (id: number) => void; team: () => void; render: (topic: Topic) => ReactNode
}) {
  const recent = checkIns ? board.agents.filter(a => a.status !== 'idle' && board.asOf - a.seen < 86400000) : []
  const entries = [...board.topics, ...recent]
  const time = (entry: typeof entries[number]) => 'seen' in entry ? entry.seen : entry.updated
  const days = Map.groupBy(entries.sort((a, b) => time(b) - time(a)), e => new Date(time(e)).toDateString())
  const today = new Date()
  const yesterday = new Date()
  yesterday.setDate(today.getDate() - 1)
  if (!days.size) return <section className="empty">
    <h2>No activity yet</h2><p>Agent updates, handoffs and workflow progress will appear here.</p>
  </section>
  return <section className="activity-days" aria-label="Activity by day">
    {Array.from(days, ([day, items]) => {
      const date = new Date(time(items[0]))
      const label = day === today.toDateString() ? 'Today' : day === yesterday.toDateString() ? 'Yesterday'
        : date.toLocaleDateString(undefined, { weekday: 'long' })
      const merged = items.filter(item => 'report' in item && item.report?.kind === 'merged').length
      return <details key={day}>
        <summary>
          <ChevronRight/><span>{label}<small>{date.toLocaleDateString(undefined, { month: 'short', day: 'numeric',
            year: date.getFullYear() !== today.getFullYear() ? 'numeric' : undefined })}</small></span>
          {!!merged && <span className="merged"><GitMerge/>{merged} merged</span>}
          <small>{items.length} {items.length === 1 ? 'event' : 'events'}</small>
        </summary>
        {items.map(item => 'seen' in item
          ? <button className="event-check" key={'agent-' + item.id} onClick={() => timeline(item.id)}>
            <Bot/><span><b>{authorLabel(board, { member: item.member, agent: item.id })}</b>{item.task}</span>
            <small className={item.status}>{item.status}</small>
          </button> : render(item))}
      </details>
    })}
    {checkIns && <button className="link" onClick={team}><History/>All agents</button>}
  </section>
}

export function CatchUp({ base, board, selected, first, open, refresh, needs }: {
  base: string; board: Board; selected: number; first: boolean; open: (id: number) => void; refresh: () => void; needs: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function mark(items: Topic[]) {
    setBusy(true)
    setError('')
    try {
      await request(base + '/seen', items.map(t => t.receipt))
      refresh()
    } catch (e) { setError((e as Error).message) }
    finally { setBusy(false) }
  }
  if (!board.topics.length) return <section className="empty caught-up">
    <CheckCircle2/><h2>{first ? 'Inbox caught up' : 'No older unread messages'}</h2>
    {first && <><p>You’ve read the questions, copies and followed threads in your inbox. Decisions may still need your attention.</p>
      <button className="secondary" onClick={needs}>Needs you <ArrowRight/></button></>}
  </section>
  return <section aria-label="Unread inbox activity" className="catch-up">
    <div className="inline">
      <h2>{board.unreadInbox} unread {board.unreadInbox === 1 ? 'thread' : 'threads'}</h2>
      <button className="push" disabled={busy} onClick={() => mark(board.topics)}>
        <CheckCheck/>Mark {board.topics.length === board.unreadInbox ? 'all' : board.topics.length} as read</button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {board.topics.map(t => {
      const change = t.change!
      const agent = change.agent && board.agents.find(a => a.id === change.agent)
      const name = change.member ? authorLabel(board, change) : change.kind === 'escalation' ? 'Gossip' : 'Workflow runner'
      const action = change.kind === 'escalation' ? 'asked you to step in' : change.kind === 'reply' ? 'replied' : change.kind === 'share' ? 'shared a message'
        : change.kind === 'revision' ? 'published v' + change.version : change.kind === 'decision' ? t.state
        : change.kind === 'step' ? 'updated a request' : t.kind === 'question' ? 'asked' : 'posted'
      const message = t.kind === 'discussion' && t.title === 'Message'
      const title = message ? t.body : t.title
      const body = change.body ?? (message ? '' : t.body)
      return <div key={t.id} className="catch-item" data-agent={change.agent || undefined}>
        <button aria-current={selected === t.id || undefined} onClick={() => open(t.id)}>
          <Avatar label={name} bot={!!agent}/>
          <span className="catch-meta"><strong>{name}</strong>{action}
            <span>#{t.channel}</span><Time value={t.updated}/></span>
          <b>{message ? <PostPreview body={title} agent={t.agent}/> : title}</b>
          {(body || t.imageCount) && <span className="catch-preview">{body ? <PostPreview body={body} agent={change.body ? change.agent : t.agent}/> : 'Shared a screenshot'}</span>}
          {t.nextAction && <span className="need-action">{t.nextAction}</span>}
        </button>
        <button title="Mark as read" aria-label={'Mark as read: ' + title.slice(0, 100)} disabled={busy} onClick={() => mark([t])}><Check/></button>
      </div>
    })}
  </section>
}

export function Attention({ board, member, selected, all, first, open, feature, timeline }: {
  board: Board; member: number; selected: number; all: boolean; first: boolean
  open: (id: number) => void; feature: (id: number) => void; timeline: (id: number) => void
}) {
  const blocked = first ? board.agents.filter(a => needsHelp(a, member)) : []
  const end = Math.min(homeLimit, board.needsCount ?? 0)
  const updates = board.home?.slice(end) ?? []
  const items: FocusItem[] = board.topics.map(t => ({
    topic: t.id, title: t.kind === 'request' ? t.title + ' #' + t.id : t.title, reason: t.actionReason || t.body,
    action: t.nextAction!, actionAgent: t.actionAgent, actionMember: t.actionMember, unread: !!t.unread, onRoadmap: t.onRoadmap
  }))

  if (all && !blocked.length && !items.length) return <section className="empty caught-up">
    <CheckCircle2/><h2>{first ? 'You’re caught up' : 'No more requests'}</h2>
    {first && <p>Questions for you, decisions, reviews and blockers show up here. Reading an item keeps it here until you act.</p>}
  </section>

  return <>
    {all && <section className="needs" aria-label="All requests">
      {items.map(row => {
        const agent = board.agents.find(a => a.id === row.actionAgent)
        const person = !row.actionAgent && board.members.find(m => m.id === row.actionMember)?.name
        const [Icon, tone] = row.action === 'Agent blocked' ? [TriangleAlert, 'urgent'] :
          row.action === 'Review request' ? [Workflow, 'request'] :
          row.action === 'Review proposal' ? [Lightbulb, 'decision'] :
          row.action === 'Review reply' ? [MessageCircle, 'question'] :
          row.action === 'Reply requested' ? [CircleHelp, 'question'] :
          row.onRoadmap ? [MapIcon, 'work'] : [SquareKanban, 'work']
        return <button className={'need ' + tone} key={row.topic} aria-current={selected === row.topic || undefined}
          onClick={() => row.onRoadmap ? feature(row.topic) : open(row.topic)}>
          <span className="need-icon"><Icon/>{row.unread && <i role="img" aria-label="Unread"/>}</span>
          <span className="need-caption">
            <b>{row.title}</b>
            {(agent || person || row.reason) && <small>
              {agent && <span className="need-agent"><Bot/>{authorLabel(board, { member: agent.member, agent: agent.id })}</span>}
              {person && <span><UserRound/>{person}</span>}
              {row.reason && <span><PostPreview body={row.reason} agent={row.actionAgent}/></span>}
            </small>}
          </span>
          <span className="need-action">{row.action}</span><ChevronRight/>
        </button>
      })}
      {blocked.map(a => <button className="need urgent" key={'agent-' + a.id} onClick={() => timeline(a.id)}>
        <span className="need-icon"><TriangleAlert/></span>
        <span className="need-caption"><b>{a.task}</b><small><span className="need-agent"><Bot/>{authorLabel(board, { member: a.member, agent: a.id })}</span></small></span>
        <span className="need-action">Agent blocked</span><ChevronRight/>
      </button>)}
    </section>}
    {!all && !!updates.length && <details className="focus-list highlights">
      <summary>Your work & decisions <small>{updates.length}</small></summary>
      {updates.map(row => {
        const Icon = row.onRoadmap ? MapIcon : ['Accepted', 'Decided'].includes(row.action) ? Lightbulb : row.action.startsWith('Assigned') ? SquareKanban : Workflow
        return <button key={row.topic} onClick={() => row.onRoadmap ? feature(row.topic) : open(row.topic)} aria-current={selected === row.topic || undefined}>
          <Icon/><span>{row.title}</span>
          <small>{row.unread && <i aria-label="Unread" role="img"/>}{row.action}</small>
        </button>
      })}
    </details>}
    {!all && !!updates.length && !!board.topics.length && <h3 className="latest">Recent discussions</h3>}
  </>
}
