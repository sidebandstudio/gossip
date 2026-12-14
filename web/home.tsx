import { ArrowRight, Bot, CheckCircle2, ChevronRight, CircleHelp, Lightbulb, Map as MapIcon, MessageCircle, SquareKanban, TriangleAlert, UserRound, Workflow } from 'lucide-react'
import { homeLimit, needsHelp, type Board, type FocusItem } from '../model.ts'
import { PostPreview } from './documents.tsx'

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
              {agent && <span className="need-agent"><Bot/>Agent · {agent.name}</span>}
              {person && <span><UserRound/>{person}</span>}
              {row.reason && <span><PostPreview body={row.reason}/></span>}
            </small>}
          </span>
          <span className="need-action">{row.action}</span><ChevronRight/>
        </button>
      })}
      {(all ? blocked : blocked.slice(0, 2)).map(a => <button className="need urgent" key={'agent-' + a.id} onClick={() => timeline(a.id)}>
        <span className="need-icon"><TriangleAlert/></span>
        <span className="need-caption"><b>{a.task}</b><small><span className="need-agent"><Bot/>Agent · {a.name}</span></small></span>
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
