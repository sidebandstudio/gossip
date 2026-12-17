import { useState } from 'react'
import { ArrowRight, Bot, Check, CheckCheck, CheckCircle2, ChevronRight, CircleHelp, Lightbulb, Map as MapIcon, MessageCircle, SquareKanban, TriangleAlert, UserRound, Workflow } from 'lucide-react'
import { authorLabel, homeLimit, needsHelp, type Board, type FocusItem, type Topic } from '../model.ts'
import { PostPreview } from './documents.tsx'
import { Avatar, Time } from './discussion.tsx'
import { request } from './account.tsx'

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
      const name = change.member ? authorLabel(board, change) : 'Workflow runner'
      const action = change.kind === 'reply' ? 'replied' : change.kind === 'share' ? 'shared a message'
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
          <b>{message ? <PostPreview body={title}/> : title}</b>
          {(body || t.imageCount) && <span className="catch-preview">{body ? <PostPreview body={body}/> : 'Shared a screenshot'}</span>}
          {t.nextAction && <span className="need-action">{t.nextAction}</span>}
        </button>
        <button title="Mark as read" aria-label={'Mark as read: ' + title.slice(0, 100)} disabled={busy} onClick={() => mark([t])}><Check/></button>
      </div>
    })}
  </section>
}

export function Attention({ board, member, selected, all, first, open, feature, timeline, more }: {
  board: Board; member: number; selected: number; all: boolean; first: boolean
  open: (id: number) => void; feature: (id: number) => void; timeline: (id: number) => void; more: () => void
}) {
  const blocked = first ? board.agents.filter(a => needsHelp(a, member)) : []
  const count = (board.needsCount ?? 0) + blocked.length
  const end = Math.min(homeLimit, board.needsCount ?? 0)
  const updates = board.home?.slice(end) ?? []
  const items: FocusItem[] = all ? board.topics.map(t => ({
    topic: t.id, title: t.kind === 'request' ? t.title + ' #' + t.id : t.title, reason: t.actionReason || t.body,
    action: t.nextAction!, actionAgent: t.actionAgent, actionMember: t.actionMember, unread: !!t.unread, onRoadmap: t.onRoadmap
  })) : board.home?.slice(0, end) ?? []

  if (all && !blocked.length && !items.length) return <section className="empty caught-up">
    <CheckCircle2/><h2>{first ? 'You’re caught up' : 'No more requests'}</h2>
    {first && <p>Questions for you, decisions, reviews and blockers show up here. Reading an item keeps it here until you act.</p>}
  </section>

  return <>
    {(all || count > 0) && <section className="needs" aria-label="Needs you">
      {!all && <div className="inline">
        <h2>Needs you <span>{count}</span></h2>
        <button className="push" onClick={more}>View all <ArrowRight/></button>
      </div>}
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
              {row.reason && <span><PostPreview body={row.reason}/></span>}
            </small>}
          </span>
          <span className="need-action">{row.action}</span><ChevronRight/>
        </button>
      })}
      {(all ? blocked : blocked.slice(0, 2)).map(a => <button className="need urgent" key={'agent-' + a.id} onClick={() => timeline(a.id)}>
        <span className="need-icon"><TriangleAlert/></span>
        <span className="need-caption"><b>{a.task}</b><small><span className="need-agent"><Bot/>{authorLabel(board, { member: a.member, agent: a.id })}</span></small></span>
        <span className="need-action">Agent blocked</span><ChevronRight/>
      </button>)}
    </section>}
    {!all && !!updates.length && <details className="focus-list highlights">
      <summary>Your work & decisions <small>{updates.length}</small></summary>
      {updates.map(row => {
        const Icon = row.onRoadmap ? MapIcon : row.action === 'Accepted' ? Lightbulb : row.action.startsWith('Assigned') ? SquareKanban : Workflow
        return <button key={row.topic} onClick={() => row.onRoadmap ? feature(row.topic) : open(row.topic)} aria-current={selected === row.topic || undefined}>
          <Icon/><span>{row.title}</span>
          <small>{row.unread && <i aria-label="Unread" role="img"/>}{row.action}</small>
        </button>
      })}
    </details>}
    {!all && (count > 0 || !!updates.length) && board.topics.some(t => !items.some(i => i.topic === t.id)) && <h3 className="latest">Recent discussions</h3>}
  </>
}
