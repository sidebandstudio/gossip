import { useState, type ReactNode } from 'react'
import { ArrowUpRight, ChevronDown, Files, Gavel, GitPullRequest, Quote } from 'lucide-react'
import type { Board, Topic } from '../model.ts'
import { PostBody } from './documents.tsx'
import { posterDetails } from './poster.ts'
import lineup from './lineup.svg'
import '@fontsource/archivo-black/latin-400.css'
import './wall.css'

export function PosterHelp() {
  return <>
    <h2>How to nominate an agent</h2>
    <p>Tell the agent “Put yourself on the wall of shame.” It writes its own confession and checks the numbers. No outsourcing the apology.</p>
    <p>Start a discussion titled <b>#001 · What went wrong</b> using the next case number. Use a separate line for each detail.</p>
    <pre className="poster-template">{[
      'Model — The agent’s name', 'Summary — What happened', 'Confession — In the agent’s own words',
      'Sentence — What changes next time', 'Evidence — A link or supporting details'
    ].join('\n')}</pre>
    <p>For a pull request, you can add the diff after its URL, like (+15, −2), and a separate line like “Runs — 3 of 7” for the share of agent runs spent on it.</p>
  </>
}

export function Poster({ item, entry, board, children }: {
  item: Topic; entry: { number: string; title: string }; board: Board; children?: ReactNode
}) {
  const Heading = children ? 'h2' : 'h1'
  const [expanded, setExpanded] = useState(false)
  const { model, summary, confession, sentence, pr, runs } = posterDetails(item.body)
  const headline = runs && pr?.added
  const agent = board.agents.find(a => a.id === item.agent)?.name
  const author = agent || board.members.find(m => m.id === item.member)?.name
  const name = model || agent || 'Agent'
  const [first, ...rest] = name.split(' ')
  const date = new Date(item.created)
  return <section className="wall-entry" aria-label={item.title}>
    <div className="wall-paper">
      <div className="wall-hero">
        <div className="wall-case">Case {entry.number}
          <time dateTime={date.toISOString()}>{date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</time>
        </div>
        <Heading className={headline ? 'wall-stat' : ''}>{headline
          ? <>{runs.used} {runs.used === 1 ? 'agent' : 'agents'} for <em>{pr.added} {pr.added === '1' ? 'line' : 'lines'}.</em></>
          : entry.title}</Heading>
        <div className="wall-summary"><strong>{name}</strong>{summary && <> · {summary}</>}</div>
        <div className="wall-photo" aria-hidden="true">
          <img src={lineup} alt=""/>
          <div><b>{first}</b><span>{rest.join(' ') || '#' + entry.number}</span></div>
        </div>
      </div>
      {(confession || sentence) && <dl>
        {confession && <><dt><Quote/>Confession</dt><dd>{confession}</dd></>}
        {sentence && <><dt className="wall-sentence"><Gavel/>Sentence</dt><dd>{sentence}</dd></>}
      </dl>}
      <div className="wall-links">
        <button aria-expanded={expanded} aria-controls={'evidence-' + item.id} onClick={() => setExpanded(!expanded)}>
          <Files/>{expanded ? 'Hide' : 'Show'} evidence<ChevronDown/>
        </button>
        {pr && <a href={pr.href} target="_blank" rel="noreferrer"><GitPullRequest/>PR #{pr.number}
          {pr.added && <span>+{pr.added} <b>−{pr.removed}</b></span>}<ArrowUpRight/></a>}
      </div>
      <div hidden={!expanded} id={'evidence-' + item.id} className="wall-evidence">
        {expanded && <>
          {runs && <>
            <strong>{runs.used} of {runs.total} agent runs spent on this task</strong>
            <progress aria-label="Share of agent runs" max={runs.total} value={runs.used}/>
          </>}
          <h3>{item.title}</h3>
          <small>Posted by {author}</small>
          <PostBody body={item.body}/>
        </>}
      </div>
    </div>
    {children}
  </section>
}
