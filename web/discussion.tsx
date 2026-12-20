import { lazy, Suspense, useEffect, useMemo, useRef, useState, type SubmitEvent } from 'react'
import { ArrowLeft, Bold, Workflow, Code, Eye, Italic, List, Bell, BellRing, Bot, Check, ChevronRight, CircleHelp, FileText, Heart, History, GitMerge, GitPullRequest, Files, CircleDot, Lightbulb, Link2, MessageCircle, MoreHorizontal, PartyPopper, Quote, Radio, Send, SmilePlus, SquareKanban, ThumbsUp, X } from 'lucide-react'
import { agentLead, authorLabel, kinds, questionAction, reactions, posterCase, wallReactions, type RequestDetail, type RequestState, type Reaction, type Author, type Board, type Kind, type Person, type Reply, type Topic, type Pin, type Screenshot, type Mock, type Bookmark } from '../model.ts'
import { Modal } from './modal.tsx'
import { useAttachments } from './capture.tsx'
import { MockCard, useMockReview } from './mocks.tsx'
import { useReview } from './screenshots.tsx'
import { SaveButtons } from './saved.tsx'
import { DocumentBody, PostBody, PostPreview } from './documents.tsx'
import { request } from './account.tsx'
import { useDraft } from './draft.ts'
import { formPath, RequestHistory, RequestPanel, requestLabels } from './workflows.tsx'
import { OverlapNotice, Ref, RelatedWork, WorkControls } from './board.tsx'
import { ApprovedBrief, FeatureDetail, Promote, type Backlink, type PlanWork } from './roadmap.tsx'

const Poster = lazy(() => import('./wall.tsx').then(module => ({ default: module.Poster })))

const icons = { discussion: MessageCircle, question: CircleHelp, proposal: Lightbulb, update: Radio, transcript: FileText, document: FileText, work: SquareKanban, request: Workflow }

export function Avatar({ label, bot = false }: { label: string; bot?: boolean }) {
  return <span className={bot ? 'avatar bot' : 'avatar tint' + (label.charCodeAt(0) % 5)}>{bot ? <Bot/> : label.charAt(0).toUpperCase()}</span>
}

export function Time({ value }: { value: number }) {
  const minutes = Math.max(0, Math.floor((Date.now() - value) / 60000))
  return <time title={new Date(value).toLocaleString()}>{minutes < 1 ? 'now' : minutes < 60 ? minutes + 'm' :
    minutes < 1440 ? Math.floor(minutes / 60) + 'h' : new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</time>
}

function Byline({ author, board, time, compact }: { author: Author; board: Board; time: number; compact?: boolean }) {
  const label = authorLabel(board, author)
  if (compact) return <div className="inline">
    {author.agent ? <span className="rm-bot"><Bot/>{label}</span>
      : <span className="rm-person"><Avatar label={label}/>{label}</span>}
    <time title={new Date(time).toLocaleString()}>{new Date(time).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}</time>
  </div>
  return <div className="byline">
    <Avatar label={label} bot={!!author.agent}/>
    <strong>{label}</strong>
    <Time value={time}/>
  </div>
}

function Answer({ item, board, detail }: { item: Topic; board: Board; detail?: boolean }) {
  const agreement = item.agentQuestion?.acceptedReply
  if (agreement) return <div className="answer-record">
    <small><Check/>Reply accepted by {authorLabel(board, { member: item.member, agent: item.agentQuestion?.closedByAgent ?? null })}
      {item.decidedAt && <Time value={item.decidedAt}/>}</small>
    {item.answerText && <strong><PostPreview body={item.answerText}/></strong>}
    {detail && <a href={'#reply-' + agreement}>See agreed reply</a>}
  </div>
  if (!item.decisionReply) return null
  return <div className="answer-record">
    <small><Check/>Decided by {board.members.find(m => m.id === item.decidedBy)?.name}
      {item.decidedAt && <Time value={item.decidedAt}/>}</small>
    <strong><PostPreview body={item.decisionText!}/></strong>
    {detail && <a href={'#reply-' + item.decisionReply}>See answer</a>}
  </div>
}

function AgentQuestion({ item, board, member, busy, escalate, accept }: {
  item: Topic; board: Board; member: number; busy: boolean; escalate: (reason: string) => void; accept: (reply: number) => void
}) {
  const q = item.agentQuestion!
  const owner = board.members.find(m => m.id === item.recipient)?.name
  const name = board.agents.find(a => a.id === item.target)?.name
  const reply = item.answerReply
  return <section className="question-status" aria-label="Agent handoff" aria-live="polite">
    {q.escalatedAt ? <>
      <b><CircleHelp/>{item.recipient === member ? 'Your answer is needed' : 'Waiting for ' + owner}</b>
      <span>{q.escalatedBy ? authorLabel(board, { member: q.escalatedBy, agent: q.escalatedByAgent }) : 'Response deadline'} · {q.reason}</span>
    </> : reply ? <>
      <b><Bot/>{name} answered</b>
      {item.answerText && <PostPreview body={item.answerText}/>}
      <div className="inline">
        <a className="link" href={'#reply-' + reply}>Read full reply</a>
        {member === item.member && <button className="secondary push" disabled={busy} onClick={() => accept(reply)}><Check/>Accept reply</button>}
      </div>
    </> : <>
      <b><Bot/>{q.pickedUpAt ? <>{name} picked this up <Time value={q.pickedUpAt}/></> : 'Waiting for ' + name + ' to pick this up'}</b>
      {q.dueAt && <span>No answer by {new Date(q.dueAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}? This goes to {owner}’s Home.</span>}
      {(member === item.member || member === item.recipient) && <details>
        <summary>{member === item.recipient ? 'Take over from my agent' : 'Ask ' + owner + ' to step in'}</summary>
        <form onSubmit={event => {
          event.preventDefault()
          if (!busy) escalate(String(new FormData(event.currentTarget).get('reason')))
        }}>
          <label>Why does this need a person?
            <input name="reason" required pattern=".*\S.*" maxLength={280} disabled={busy} placeholder="Give a short reason for the team"/>
          </label>
          <button className="secondary" disabled={busy}>{member === item.recipient ? 'Send to my Home' : 'Send to ' + owner + '’s Home'}</button>
        </form>
      </details>}
    </>}
  </section>
}

function Meta({ item, board, detail }: { item: Topic; board: Board; detail?: boolean }) {
  const action = questionAction(item)
  const Icon = icons[item.kind]
  const target = item.agentQuestion?.escalatedAt ? null : item.target
  const to = board.agents.find(a => a.id === target) ?? board.members.find(m => m.id === item.recipient)
  return <div className="meta">
    <span className={'kind ' + item.kind}><Icon/>{item.kind}{!detail && item.kind === 'request' && ' #' + item.id}</span>
    <span>#{item.channel}</span>
    {to && <span className="to"><ChevronRight/>{target ? <><Bot aria-label="Agent"/>{authorLabel(board, { member: item.recipient, agent: target })}</> : to.name}</span>}
    {item.loopIn.length > 0 && <span>CC {board.members.filter(m => item.loopIn.includes(m.id)).map(m => m.name).join(', ')}</span>}
    {action && <strong className={action === 'Review reply' || action === 'Reply requested' ? 'attention' : 'waiting'}>{action}</strong>}
    {!detail && item.following && <span className="to"><Bell/>Following</span>}
    {item.kind === 'request' ? !detail && <span className={'flow-state ' + item.state}>{requestLabels[item.state as RequestState]}</span>
      : item.state !== 'open' && <strong>{item.state}</strong>}
  </div>
}

const reports = {
  pr_opened: [GitPullRequest, 'PR opened'], merged: [GitMerge, 'Merged'],
  issue_started: [CircleDot, 'Issue started'], files_claimed: [Files, 'Files claimed']
} as const

function Report({ report }: { report: NonNullable<Topic['report']> }) {
  const [Icon, label] = reports[report.kind]
  return <div className="report">
    <strong className={report.kind}><Icon/>{label}</strong>
    {report.ref && <Ref value={report.ref} repository={null}/>}
    {report.files?.map(file => <code key={file}>{file}</code>)}
  </div>
}

export function Row({ base, item, board, member, open, inspect, selected, previous, channel, regroup, posters, timeline }: {
  inspect: (mock?: number) => void
  base: string; regroup?: boolean; posters?: boolean; timeline?: boolean
  item: Topic; board: Board; member: number; open: () => void; selected: boolean; previous?: Topic; channel?: boolean
}) {
  const entry = posterCase(item, board.posterChannels.includes(item.channel))
  if (posters && entry) return <Suspense fallback={<p>{item.title}</p>}>
    <Poster item={item} entry={entry} board={board}>
      <PosterActions base={base} board={board} member={member} item={item} open={open}/>
    </Poster>
  </Suspense>
  const simple = channel && item.kind === 'discussion' && !item.loopIn.length && !item.following
  const day = new Date(item.created)
  const divider = channel && (!previous || day.toDateString() !== new Date(previous.created).toDateString())
  const grouped = !divider && !regroup && simple && !item.agent && previous?.kind === 'discussion' && previous.member === item.member &&
    previous.agent === item.agent && item.created - previous.created < 300000 && !previous.loopIn.length
  const author = grouped && (board.agents.find(a => a.id === item.agent) ?? board.members.find(m => m.id === item.member))
  const message = item.kind === 'discussion' && item.title === 'Message' && item.body
  const subject = message ? <PostPreview body={message.split('\n', 1)[0].slice(0, 240)}/> : linkTitle(item)
  const review = item.kind === 'request' && item.state === 'pending' && item.recipient === member
  const latest = item.match ?? item.latest
  const step = item.kind === 'request' && (!latest || latest.created < item.updated)
  if (timeline) return <div className="row activity-row" data-agent={!step && (latest ?? item).agent || undefined}>
    {step && !item.stepBy ? <div className="byline"><Avatar label="Runner" bot/><strong>Workflow runner</strong><Time value={item.updated}/></div>
      : <Byline author={step && item.stepBy ? { member: item.stepBy, agent: item.stepAgent ?? null } : latest ?? item} board={board} time={item.updated}/>}
    <div className="meta"><span>#{item.channel}</span>{(!message || latest) && <><ChevronRight/><b>{subject}</b></>}</div>
    {item.report && <Report report={item.report}/>}
    {(!item.report || latest) && <div className="preview">{step ? item.requestNote || requestLabels[item.state as RequestState] : <PostPreview body={latest?.body || item.body} agent={(latest ?? item).agent} toAgent={!latest && !!item.target}/>}</div>}
    <button className="replies" aria-current={selected ? 'true' : undefined} onClick={open}>
      <History/>View activity<span className="sr-only"> for {subject}</span>
    </button>
  </div>
  return <>
    {divider && <div className="day"><time dateTime={day.toISOString()}>
      {day.toDateString() === new Date().toDateString() ? 'Today' : day.toLocaleDateString(undefined, { dateStyle: 'medium' })}
    </time></div>}
    <div data-agent={item.agent || undefined} className={'row' + (grouped ? ' grouped' : '') + (simple && !item.replies ? ' chat' : '') + (item.agent && latest && !item.sharedBy ? ' context' : '')}>
      {grouped ? <time title={new Date(item.created).toLocaleString()}>{new Date(item.created).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', hour12: false })}</time> : <Byline author={item} board={board} time={item.created}/>}
      {item.unread && <span className="unread" aria-label="Unread" role="img"/>}
      {!simple && <Meta board={board} item={item}/>}
      {!message && (!item.agent || agentLead(item.body)?.ask !== item.title) && <h3>{item.title}</h3>}
      <Answer item={item} board={board}/>
      {item.report && <Report report={item.report}/>}
      {item.body && (item.kind === 'request' ? <div className="preview">{item.body}</div> : channel && (!item.agent || item.sharedBy) ? <PostBody body={item.body} agent={item.agent} previews={board.previews} toAgent={!!item.target}/> : <div className="preview"><PostPreview body={item.body} agent={item.agent} toAgent={!!item.target}/></div>)}
      {item.mock && <MockCard mock={item.mock} open={() => inspect(item.mock?.id)}/>}
      {item.screenshot && <button className="shot-preview" onClick={() => inspect()} aria-label="Open screenshot">
        {channel && <img loading="lazy" src={'/api' + base + '/screenshots/' + item.screenshot} alt=""/>}
        <small>{item.imageCount} {item.imageCount === 1 ? 'screenshot' : 'screenshots'}</small>
      </button>}
      {item.sharedBy && <small>Shared by {board.members.find(m => m.id === item.sharedBy)?.name}</small>}
      {latest && (!channel || item.agent) && <div data-agent={latest.agent || undefined} className={item.match ? 'latest-reply matched' : 'latest-reply'}>
        {item.match && <span className="hit">{latest.activity ? <><History/>Activity</> : <><MessageCircle/>Reply</>}</span>}
        {latest.agent && <Bot aria-label="Agent"/>}
        <b>{authorLabel(board, latest)}</b>
        <span><PostPreview body={latest.body} agent={latest.agent}/></span>
      </div>}
      {item.matchStep ? <div className="latest-reply matched"><span className="hit"><History/>Activity</span><span>{item.matchStep.note}</span></div>
        : item.requestNote && item.state !== 'running' && <span className="flow-update">{item.requestNote}</span>}
      <button className="replies" title="Open thread" aria-current={selected ? 'true' : undefined} onClick={open}>
        {item.match || item.matchStep ? <>View match<ChevronRight/></> : <>
          {review ? <><Workflow/>Review request</> : <MessageCircle/>}
          {item.replies ? item.replies + (item.replies === 1 ? ' reply' : ' replies') : !review && 'Reply'}
          {item.lastReplyBy && <span className="reply-author">{item.lastReplyAgent && <Bot aria-label="Agent"/>}
            {authorLabel(board, { member: item.lastReplyBy, agent: item.lastReplyAgent })}</span>}
          {item.replies > 0 && <Time value={item.updated}/>}
        </>}
        <span className="sr-only"> Open thread: {subject}{author && ' by ' + author.name}</span>
      </button>
      {channel && <QuickReactions base={base} board={board} member={member} topic={item.id} wall={!!entry}/>}
    </div>
  </>
}

function sendShortcut(event: React.KeyboardEvent<HTMLFormElement>) {
  if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing) return
  event.preventDefault()
  if (!event.repeat && !event.currentTarget.querySelector('button[type=submit]:disabled')) event.currentTarget.requestSubmit()
}

type Draft = { text: string; mentions: number[]; copies?: number[]; pin?: Pin; replyOnly?: boolean }
const empty: Draft = { text: '', mentions: [] }

type Reference = Pick<Topic, 'id' | 'title' | 'kind' | 'channel' | 'member' | 'agent'>
export type LinkTarget = Reference | (Pick<Reference, 'id' | 'title' | 'channel'> & { kind: 'workflow' })

export function linkTitle(row: LinkTarget) {
  return row.kind === 'request' ? '#' + row.id + ' · ' + row.title : row.title
}

function MessageInput({ base, board, member, draft, change, busy, channel, feature, attachments }: {
  attachments: ReturnType<typeof useAttachments>
  base: string; board: Board; member: number; draft: Draft; change: (value: Draft) => void; busy: boolean; channel?: string; feature?: boolean
}) {
  const field = useRef<HTMLTextAreaElement>(null)
  const [cursor, setCursor] = useState(0)
  const [highlight, setHighlight] = useState(0)
  const { text, mentions } = draft
  const [previewText, setPreviewText] = useState<string>()
  const preview = !!text && previewText === text
  useEffect(() => setPreviewText(undefined), [draft.pin?.image, draft.pin?.x, draft.pin?.y])
  const [query, setQuery] = useState<string>()
  const [results, setResults] = useState<LinkTarget[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!text) setPreviewText(undefined)
  }, [text])
  useEffect(() => {
    if (query === undefined) return
    let active = true
    const timer = setTimeout(() => {
      request<LinkTarget[]>(base + '/links?forms=1&q=' + encodeURIComponent(query)).then(rows => {
        if (active) setResults(rows)
      }).catch(e => { if (active) setError(e.message) })
    }, 120)
    return () => { active = false; clearTimeout(timer) }
  }, [query, base])
  function insert(before: string, after = '', fallback = '') {
    const el = field.current!
    const { selectionStart: start, selectionEnd: end } = el
    const value = text.slice(start, end) || fallback
    const next = text.slice(0, start) + before + value + after + text.slice(end)
    if (next.length > el.maxLength) return setError('Keep the message under 8,000 characters.')
    setError('')
    setQuery(undefined)
    change({ ...draft, text: next, mentions })
    el.focus()
    requestAnimationFrame(() => {
      if (el.value === next) el.setSelectionRange(start + before.length, start + before.length + value.length)
    })
  }
  const formatting = [
    { name: 'Bold', Icon: Bold, marker: '**', placeholder: 'bold text' },
    { name: 'Italic', Icon: Italic, marker: '_', placeholder: 'italic text' },
    { name: 'Inline code', Icon: Code, marker: '`', placeholder: 'code' }
  ]
  const match = text.slice(0, cursor).match(/(?:^|\s)@([^@\s]{0,48})$/)
  const choices = match ? board.members.filter(m => m.id !== member && m.name.toLowerCase().startsWith(match[1].toLowerCase())).slice(0, 5) : []
  const label = channel ? 'Message #' + channel : draft.pin ? 'Comment on this pin…' : feature ? 'Discuss this feature…' : 'Write a reply…'
  const list = channel ? 'channel-mentions' : 'reply-mentions'
  function mention(person: Person) {
    const el = field.current!
    const start = cursor - match![1].length
    const next = text.slice(0, start) + person.name + ' ' + text.slice(cursor)
    if (next.length > el.maxLength) return
    change({ ...draft, text: next, mentions: [...new Set([...mentions, person.id])] })
    setCursor(0)
    el.focus()
    requestAnimationFrame(() => {
      if (el.value === next) el.selectionStart = el.selectionEnd = start + person.name.length + 1
    })
  }
  return <>
    <div className="entry">
      <div className="format" role="group" aria-label="Format message">
        {formatting.map(({ name, Icon, marker, placeholder }) => <button type="button" key={name} disabled={busy || preview}
          aria-label={name} title={name} onClick={() => insert(marker, marker, placeholder)}><Icon/></button>)}
        <button type="button" disabled={busy || preview} aria-label="Bullet list" title="Bullet list" onClick={() => {
          const el = field.current!
          const prefix = el.selectionStart && text[el.selectionStart - 1] !== '\n' ? '\n- ' : '- '
          insert(prefix, '', 'List item')
        }}><List/></button>
        <button type="button" disabled={busy || preview} aria-label="Link a thread, document or form" title="Link a thread, document or form"
          aria-expanded={query !== undefined} onClick={() => { setError(''); setResults(undefined); setQuery(query === undefined ? '' : undefined) }}><Link2/></button>
        {attachments.button}
        <button type="button" className="push" aria-pressed={preview} disabled={!text || busy} onClick={() => {
          setQuery(undefined)
          setPreviewText(preview ? undefined : text)
          if (preview) requestAnimationFrame(() => field.current?.focus())
        }}><Eye/>{preview ? 'Write' : 'Preview'}</button>
      </div>
      {attachments.preview}
      {query !== undefined && <div className="link-menu" onKeyDown={e => {
        e.stopPropagation()
        if (e.key === 'Escape') { e.preventDefault(); setQuery(undefined); field.current?.focus() }
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
          e.preventDefault()
          e.currentTarget.querySelector('button')?.click()
        }
      }}>
        <input autoFocus aria-label="Find a thread, document or form" placeholder="Search titles or forms…" value={query} maxLength={140}
          onChange={e => { setQuery(e.target.value); setResults(undefined); setError('') }}/>
        {!results && !error && <small>Searching…</small>}
        {results?.length === 0 && <small>No matching titles</small>}
        {results?.map(row => <button key={row.kind + row.id} type="button" disabled={busy} onClick={() => {
          const href = row.kind === 'workflow' ? formPath(base, row.id) : '/?project=' + base.split('/').at(-1) + '&topic=' + row.id
          insert('[', '](' + href + ')', linkTitle(row).replace(/[\[\]\\]/g, '\\$&'))
        }}><span>{linkTitle(row)}</span><small>{row.kind === 'workflow' ? 'Request form' : authorLabel(board, row)} · #{row.channel}</small></button>)}
      </div>}
      {error && <small className="error" role="alert">{error}</small>}
      {preview && <div className="draft-preview" tabIndex={0}><PostBody body={text}/></div>}
      {!!choices.length && <div className="suggestions" id={list} role="listbox" aria-label="Mention a teammate">
        <small>Send a silent inbox copy</small>
        {choices.map((m, i) => <button key={m.id} type="button" id={list + m.id} role="option" tabIndex={-1}
          aria-selected={i === highlight} onMouseDown={e => e.preventDefault()} onClick={() => mention(m)}>
          <Avatar label={m.name}/>{m.name}
        </button>)}
      </div>}
      <textarea hidden={preview} ref={field} name="body" required={!!draft.pin || !attachments.attached} rows={channel || feature ? 2 : 3} value={text} readOnly={busy} maxLength={8000}
        aria-label={label} placeholder={label} aria-autocomplete="list" aria-controls={choices.length ? list : undefined}
        aria-activedescendant={choices[highlight] ? list + choices[highlight].id : undefined}
        onChange={e => {
          const value = e.target.value
          change(!value && !draft.copies?.length && !draft.pin ? empty : { ...draft, text: value, mentions: mentions.filter(id => board.members.some(m => m.id === id && value.includes('@' + m.name))) })
          setCursor(e.target.selectionStart)
          setHighlight(0)
        }}
        onBlur={() => setCursor(0)} onSelect={e => { if (e.currentTarget.selectionStart !== cursor) setCursor(0) }}
        onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing && !busy && ['b', 'i'].includes(e.key.toLowerCase())) {
            e.preventDefault()
            const { marker, placeholder } = formatting[e.key.toLowerCase() === 'b' ? 0 : 1]
            insert(marker, marker, placeholder)
            return
          }
          if (!choices.length || e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.shiftKey) return
          if (e.key === 'Escape') { e.preventDefault(); setCursor(0) }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            setHighlight((highlight + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length)
          }
          if (e.key === 'Enter' && choices[highlight]) {
            e.preventDefault()
            mention(choices[highlight])
          }
        }}/>
    </div>
    {!!mentions.length && <div className="mentions">
      {board.members.filter(m => mentions.includes(m.id)).map(m =>
        <button type="button" key={m.id} className="mention" disabled={busy} aria-label={'Remove inbox copy for ' + m.name}
          onClick={() => change({ ...draft, text, mentions: mentions.filter(id => id !== m.id) })}>
          Inbox · {m.name}<X/>
        </button>)}
    </div>}
  </>
}

export function MessageBox({ base, channel, member, board, sent }: {
  base: string; channel: string; member: number; board: Board; sent: () => void
}) {
  const path = member + base + '/channels/' + channel
  const [draft, setDraft, clear, busy, setBusy, temporary] = useDraft(path, empty)
  const attachments = useAttachments(base, path, busy)
  const disabled = busy || attachments.busy || (!draft.text.trim() && !attachments.attached)
  const [error, setError] = useState('')
  return <form className="messagebox" {...attachments.input} onKeyDown={sendShortcut} onSubmit={async e => {
    e.preventDefault()
    if (disabled) return
    const form = e.currentTarget
    const message = draft.text.trim()
    // Splitting off a title can break the first list item or opening code fence.
    const standalone = !attachments.attached && message.length <= 140 && /^[\p{L}\p{N} ,.!?'’–-]+$/u.test(message)
    setBusy(true)
    setError('')
    try {
      await request(base + '/threads', {
        loopIn: draft.mentions, ...attachments.files, kind: 'discussion', channel,
        title: standalone ? message : message ? 'Message' : attachments.title, body: standalone ? '' : message
      })
      clear()
      attachments.clear()
      if (form.isConnected) sent()
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }}>
    <MessageInput base={base} board={board} member={member} draft={draft} change={setDraft} busy={busy} channel={channel} attachments={attachments}/>
    {temporary && <small className="notice">Draft only in memory. Keep this tab open.</small>}
    {error && <p className="error">{error}</p>}
    <div className="inline"><small>⌘ Enter or Ctrl Enter to send</small>
      <button type="submit" className="primary push" disabled={disabled}><Send/>{busy ? 'Sending…' : 'Send'}</button>
    </div>
  </form>
}

function LoopIn({ board, selected = [], change, busy }: {
  board: Board; selected?: number[]; change: (members: number[]) => void; busy: boolean
}) {
  return <details className="loop-in">
    <summary>Loop in teammates{selected.length ? ' · ' + selected.length : ''}</summary>
    <small>Copy this thread to their inbox without waking their agents.</small>
    {board.members.map(m => <label className="inline" key={m.id}>
      <input type="checkbox" name="loopIn" value={m.id} disabled={busy} checked={selected.includes(m.id)}
        onChange={e => change(e.target.checked ? [...selected, m.id] : selected.filter(id => id !== m.id))}/>{m.name}
    </label>)}
  </details>
}

export function Compose({ base, member, board, channel, initial, to, onPost }: {
  base: string; member: number; board: Board; channel: string; initial: Kind; to: string; onPost: (topic: number) => void
}) {
  const blank = useMemo(() => ({ kind: initial, channel: channel || 'general', to, title: '', body: '', choices: '', deadline: '', copies: [] as number[] }), [initial, channel, to])
  const path = member + base + '/compose/' + [channel, initial, to].join('/')
  const [draft, change, clear, busy, setBusy, temporary] = useDraft(path, blank)
  const attachments = useAttachments(base, path, busy)
  const { kind } = draft
  const attachable = kind !== 'document' && kind !== 'transcript'
  const [error, setError] = useState('')
  const target = kind === 'question' && board.agents.find(a => 'target:' + a.id === draft.to && a.status !== 'done')
  const retired = kind === 'question' && draft.to.startsWith('target:') && !target
  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || attachments.busy) return
    const form = e.currentTarget
    const data = new FormData(form)
    if (kind === 'question' && retired) return setError('Select an active recipient before posting.')
    const [type, key] = String(data.get('to') || '').split(':')
    data.delete('to')
    setBusy(true)
    try {
      const result = await request<{ topic: number }>(base + '/threads', {
        ...Object.fromEntries(data),
        escalateAfterMinutes: target && draft.deadline ? Number(draft.deadline) : undefined,
        options: kind === 'question' && draft.choices?.trim() ? draft.choices.split(/\r?\n/).map(o => o.trim()).filter(Boolean) : undefined,
        loopIn: data.getAll('loopIn').map(Number), kind, ...attachments.files, ...(key && { [type]: Number(key) })
      })
      clear()
      attachments.clear()
      setBusy(false)
      if (form.isConnected) onPost(result.topic)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return <form onKeyDown={sendShortcut} onSubmit={submit} {...attachable && attachments.input}>
    <fieldset disabled={busy}>
      <h2>{kind === 'document' ? 'New document' : 'New post'}</h2>
      <div className="inline">
        <select aria-label="Post type" value={kind} onChange={e => change({ ...draft, kind: e.target.value as Kind, deadline: '', to: target ? '' : draft.to })}>
          {kinds.filter(k => k !== 'work' && k !== 'request').map(k => <option key={k} value={k}
            disabled={(attachments.busy || attachments.attached) && (k === 'document' || k === 'transcript')}>{k[0].toUpperCase() + k.slice(1)}</option>)}
        </select>
        <select name="channel" aria-label="Channel" value={draft.channel} onChange={e => change({ ...draft, channel: e.target.value })}>
          {board.channels.map(c => <option key={c} value={c}>#{c}</option>)}
        </select>
      </div>
      {(kind === 'question' || kind === 'proposal') && <select aria-label={kind === 'proposal' ? 'Decision requested from' : 'Ask'} name="to" value={draft.to} onChange={e => change({ ...draft, to: e.target.value, deadline: '' })}>
        {retired && <option value={draft.to} disabled>Agent unavailable · choose a recipient</option>}
        <option value="">{kind === 'proposal' ? 'Decision open to everyone' : 'Ask the whole project'}</option>
        {board.members.map(m => <optgroup key={m.id} label={m.name}>
          <option value={'recipient:' + m.id}>{m.name}</option>
          {kind === 'question' && board.agents.filter(a => a.member === m.id && a.status !== 'done').map(a =>
            <option key={a.id} value={'target:' + a.id}>{m.name} / {a.name} · {a.task}</option>)}
        </optgroup>)}
      </select>}
      {target && <label>If {target.name} hasn’t answered
        <select value={draft.deadline ?? ''} onChange={e => change({ ...draft, deadline: e.target.value })}>
          <option value="">Keep waiting</option>
          {[[30, '30 minutes'], [240, '4 hours'], [1440, '1 day']].map(([time, label]) =>
            <option key={time} value={time}>Ask {board.members.find(m => m.id === target.member)?.name} after {label}</option>)}
        </select>
      </label>}
      <input autoFocus name="title" value={draft.title} onChange={e => change({ ...draft, title: e.target.value })} placeholder={kind === 'question' ? 'What do you need to know?' : 'Title'} required maxLength={140}/>
      {kind === 'question' && <label>Answer options (optional)
        <textarea rows={2} value={draft.choices ?? ''} maxLength={546} placeholder="One per line, up to six options"
          onChange={e => change({ ...draft, choices: e.target.value })}/>
      </label>}
      {kind === 'document' && <label>Import Markdown<input type="file" accept=".md,.markdown,text/markdown" onChange={async e => {
        const file = e.target.files?.[0]
        if (!file) return
        // UTF-8 needs at most three bytes per UTF-16 code unit, plus an optional BOM.
        if (file.size > 3 * 1500000 + 3) return setError('Choose a smaller Markdown file.')
        setBusy(true)
        let text
        try {
          text = await file.text()
        } catch {
          return setError('Could not read this file.')
        } finally {
          setBusy(false)
        }
        if (text.length > 1500000) return setError('Keep documents under 1,500,000 characters.')
        if (draft.body && !confirm('Replace the draft with this file?')) return
        change({ ...draft, title: draft.title || file.name.slice(0, 140), body: text })
        setError('')
      }}/></label>}
      <textarea name="body" value={draft.body} onChange={e => change({ ...draft, body: e.target.value })} rows={6} placeholder={kind === 'transcript' ? 'Paste a transcript you have reviewed' : 'Add context…'}
        maxLength={kind === 'document' ? 1500000 : kind === 'transcript' ? 64000 : 8000} required={kind === 'transcript' || kind === 'document'}/>
      {kind === 'transcript' && <label className="inline"><input type="checkbox" required/>I removed private details and approve sharing this transcript with the team.</label>}
      {attachable && <div><div className="format">{attachments.button}<small>Screenshots or an HTML mock</small></div>{attachments.preview}</div>}
      {error && <span className="error">{error}</span>}
      <LoopIn board={board} selected={draft.copies} busy={busy} change={copies => change({ ...draft, copies })}/>
      {(draft.title || draft.body || attachments.attached) && <div className="inline">
        <small>{temporary ? 'Only held in memory · keep this tab open' : 'Draft saved in this tab'}</small>
        <button className="push" type="button" disabled={attachments.busy} onClick={e => {
          if (!confirm('Discard this draft?')) return
          e.currentTarget.form?.reset()
          setError('')
          clear()
          attachments.clear()
        }}>Discard</button>
      </div>}
      <div className="inline"><small>Visible to the whole team</small><button type="submit" className="primary push" title="Send (⌘Enter or Ctrl+Enter)" disabled={busy || attachments.busy}>{busy ? 'Posting…' : 'Post'} <Send/></button></div>
    </fieldset>
  </form>
}

function OriginalContext({ path, version, line }: { path: string; version: number; line: number }) {
  const [body, setBody] = useState<string>()
  const [error, setError] = useState('')
  return <details className="past-passage" onToggle={async e => {
    if (!e.currentTarget.open || body !== undefined) return
    setError('')
    try {
      const value = await request<{ body: string }>(path + '?version=' + version)
      const lines = value.body.split(/\r\n?|\n/)
      setBody(lines.slice(Math.max(0, line - 4), line + 3).join('\n').slice(0, 8000))
    } catch (e) { setError((e as Error).message) }
  }}>
    <summary>Original context · v{version}, line {line}</summary>
    {error ? <p className="error">{error}</p> : body === undefined ? <p>Loading…</p> : <PostBody body={body}/>}
  </details>
}

const reactionIcons = { Like: ThumbsUp, Love: Heart, Celebrate: PartyPopper, Clown: '🤡', Tomato: '🍅', Skull: '💀' }
const allReactions = [...reactions, ...wallReactions]

type ReactionTarget = { base: string; board: Board; topic: number; member: number }

function ReactionButtons({ base, board, topic, member, reply, list, fail, refresh, kinds = reactions }: ReactionTarget & {
  kinds?: readonly Reaction['kind'][]
  reply: number; list?: Reaction[]; fail: (error: string) => void; refresh: () => void
}) {
  return kinds.map(kind => {
    const Icon = reactionIcons[kind]
    const people = list?.filter(r => r.kind === kind) || []
    const active = people.some(r => r.member === member)
    const names = people.map(r => board.members.find(m => m.id === r.member)?.name).join(', ')
    const label = names ? kind + ' · ' + names : kind
    return <button type="button" key={kind} data-count={people.length} title={label} aria-label={label} aria-pressed={active}
      onClick={async () => {
        try {
          await request(base + '/reactions', { topic, reply, kind, active: !active })
          refresh()
        } catch (e) { fail((e as Error).message) }
      }}>{typeof Icon === 'string' ? <span className="reaction-emoji">{Icon}</span> : <Icon/>}{people.length || null}</button>
  })
}

function PosterActions({ item, open, ...props }: Omit<ReactionTarget, 'topic'> & { item: Topic; open: () => void }) {
  const [error, setError] = useState('')
  return <div className="reactions">
    <ReactionButtons {...props} topic={item.id} reply={0} kinds={wallReactions} list={props.board.reactions?.[item.id]}
      fail={setError} refresh={() => setError('')}/>
    <button className="push" onClick={open}>
      {item.unread && <i aria-label="Unread" role="img"/>}<MessageCircle/>
      {item.replies ? item.replies + (item.replies === 1 ? ' reply' : ' replies') : 'Reply'}
    </button>
    {error && <small role="alert" className="error">{error}</small>}
  </div>
}

function QuickReactions({ wall, ...props }: ReactionTarget & { wall: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState('')
  const list = props.board.reactions?.[props.topic]
  return <div className={'quick reactions' + (expanded ? ' expanded' : '')}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setExpanded(false) }}
    onKeyDown={e => { if (e.key === 'Escape') { e.currentTarget.querySelector('button')?.focus(); setExpanded(false) } }}>
    <button title="React" aria-label="React" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><SmilePlus/></button>
    <SaveButtons quick base={props.base} topic={props.topic} time={props.board.savedTopics?.includes(props.topic) ? null : undefined}/>
    <ReactionButtons {...props} reply={0} kinds={wall ? allReactions : reactions} list={list} fail={setError} refresh={() => setError('')}/>
    {error && <small role="alert" className="error">{error}</small>}
  </div>
}

function SplitReplies({ path, item, board, replies, open }: {
  path: string; item: Topic; board: Board; replies: Reply[]; open: (topic: number) => void
}) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const eligible = replies.filter(r => !r.automatic && !r.action && r.id !== item.decisionReply && !(item.target && r.id === item.answerReply))
  if (!eligible.length) return null
  return <>
    <button className="link" onClick={() => { setError(''); setExpanded(true) }}>Split replies into a new topic</button>
    {expanded && <Modal close={busy ? undefined : () => setExpanded(false)}>
      <h2>Split replies</h2>
      <form className="split-replies" onSubmit={async e => {
        e.preventDefault()
        const form = new FormData(e.currentTarget)
        const ids = form.getAll('reply').map(Number)
        if (!ids.length || ids.length > 200) return setError('Select between 1 and 200 replies.')
        setBusy(true)
        try {
          const result = await request<{ topic: number }>(path + '/split', { title: form.get('title'), replies: ids })
          open(result.topic)
        } catch (e) { setError((e as Error).message) }
        finally { setBusy(false) }
      }}>
        <label>New topic title<input name="title" required maxLength={140} disabled={busy}/></label>
        <small>Selected replies will move to this topic in #{item.channel}. Authors and dates stay the same.</small>
        <div>{eligible.map(r => <label key={r.id} data-agent={r.agent || undefined}>
          <input type="checkbox" name="reply" value={r.id} disabled={busy}/>
          <span><b><Avatar label={authorLabel(board, r)} bot={!!r.agent}/>{authorLabel(board, r)} <Time value={r.created}/></b>
            <span>{r.body || 'Attachment'}</span></span>
        </label>)}</div>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>Move selected replies</button>
      </form>
    </Modal>}
  </>
}

export function Thread({ base, board, id, member, live, back, backLabel, edit, startRequest, inbox, posters, focusReply, planning, openFeature, showActivity, open }: {
  open: (topic: number) => void
  planning: boolean; openFeature: (id: number) => void; showActivity: boolean
  posters: boolean; focusReply: boolean
  base: string; board: Board; id: number; member: number; live: number; inbox: boolean
  back: () => void; backLabel: string; edit: () => void; startRequest: (workflow: number) => void
}) {
  const path = member + base + '/threads/' + id
  const [draft, setDraft, clear, busy, setBusy, temporary] = useDraft(path, empty)
  const attachments = useAttachments(base, path, busy)
  const [thread, setThread] = useState<{ item: Topic; moved?: { id: number; title: string }; request?: RequestDetail; work?: PlanWork; replies: Reply[]; reactions: Reaction[]; bookmarks: Bookmark[]; backlinks: Backlink[]; screenshots?: Screenshot[]; mocks?: Mock[]; previews?: Board['previews'] }>()
  const [retry, setRetry] = useState(0)
  const [copied, setCopied] = useState<number>()
  const composer = useRef<HTMLFormElement>(null)
  const [anchor, setAnchor] = useState(location.hash)
  const [activity, setActivity] = useState<boolean>()
  const [earlier, setEarlier] = useState(false)
  const [limit, setLimit] = useState(20)
  const [newer, setNewer] = useState(0)
  const [writing, setWriting] = useState(false)
  const linked = anchor.match(/^#(reply|screenshot|mock)-(\d+)(?:-|$)/)
  const lookup = linked ? '?' + linked[1] + '=' + linked[2] : ''
  const target = Number(anchor.match(/^#reply-(\d+)$/)?.[1])
  const step = Number(anchor.match(/^#step-(\d+)$/)?.[1])
  const messages = thread?.replies.filter(r => !r.activity).sort((a,b) => (a.sharedAt ?? a.created) - (b.sharedAt ?? b.created)) ?? []
  const events = thread?.replies.filter(r => r.activity || r.sharedBy).reverse() ?? []
  const steps = thread?.request?.steps
  const total = events.length + (steps?.length ?? 0)
  const log = activity ?? (target ? events.some(r => r.id === target && r.activity) : !!total && (showActivity || !!step))
  const fold = planning && !target && !earlier && messages.length > 4
  const offset = target ? Math.max(0, events.findIndex(r => r.id === target) - 9 - newer) : 0
  const rows = log ? events.slice(offset, offset + limit) : fold ? messages.slice(-4) : messages
  const loaded = !!thread
  useEffect(() => {
    function outside(event: MouseEvent) {
      const menu = document.querySelector<HTMLDetailsElement>('.rm-tools[open]')
      if (menu && !menu.contains(event.target as Node)) menu.open = false
    }
    document.addEventListener('click', outside, true)
    return () => document.removeEventListener('click', outside, true)
  }, [])
  function switchTab(next: boolean) {
    const hash = next && thread?.item.matchReply ? '#reply-' + thread.item.matchReply : ''
    history.replaceState(history.state, '', location.pathname + location.search + hash)
    setAnchor(hash)
    setActivity(next)
  }
  const mocks = useMockReview(base, thread, board, anchor, () => switchTab(false), (label, path) => {
    const link = '[Mock · ' + label.replace(/[\[\]\\]/g, '\\$&') + '](' + path + ')'
    const text = (draft.text ? draft.text + '\n\n' : '') + link + '\n'
    if (text.length > 8000) return setError('Shorten the draft before adding a mock link.')
    switchTab(false)
    setDraft({ ...draft, text })
    requestAnimationFrame(() => {
      const field = composer.current?.querySelector('textarea')
      field?.focus()
      field?.setSelectionRange(text.length, text.length)
    })
  })
  const review = useReview({ base, board, thread, busy, draft: draft.pin,
    linked: Number(anchor.match(/^#screenshot-(\d+)$/)?.[1]), dismiss: () => switchTab(false),
    select(pin) {
      switchTab(false)
      setDraft({ ...draft, pin })
      requestAnimationFrame(() => composer.current?.querySelector('textarea')?.focus())
    },
    jump(reply) {
      const hash = '#reply-' + reply
      setActivity(false)
      if (anchor !== hash) location.hash = hash
      else {
        const row = document.getElementById(hash.slice(1))
        row?.focus()
        row?.scrollIntoView({ block: 'center' })
      }
    }
  })
  useEffect(() => {
    function jump() { setAnchor(location.hash); setActivity(undefined) }
    window.addEventListener('hashchange', jump)
    return () => window.removeEventListener('hashchange', jump)
  }, [])
  useEffect(() => {
    if (!loaded) return
    const target = document.getElementById(anchor.slice(1))
    if (target?.matches('.reply, .request-history li')) {
      target.focus({ preventScroll: true })
      target.scrollIntoView({ block: 'center' })
    } else if (focusReply) {
      composer.current?.querySelector('textarea')?.focus()
    }
  }, [loaded, focusReply, anchor])
  async function copyLink(reply: number) {
    const link = new URL(location.href)
    link.hash = reply ? 'reply-' + reply : ''
    try {
      await navigator.clipboard.writeText(link.href)
      setCopied(reply)
      setTimeout(() => setCopied(value => value === reply ? undefined : value), 1800)
    } catch { setError('Couldn’t copy the link. Check clipboard permissions and try again.') }
  }
  function quote(label: string, body: string) {
    const text = (draft.text && draft.text + '\n\n') + '> **' + label + '**\n> ' + body.trim().replaceAll('\n', '\n> ') + '\n\n'
    if (text.length > 8000) {
      setError('This quote would exceed 8,000 characters. Copy a shorter passage into your reply.')
      return
    }
    setError('')
    switchTab(false)
    setDraft({ ...draft, text })
    requestAnimationFrame(() => {
      const field = composer.current?.querySelector('textarea')
      field?.focus()
      if (field?.value === text) field.setSelectionRange(text.length, text.length)
      if (field) field.scrollTop = field.scrollHeight
    })
  }
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    function refresh() { setRetry(r => r + 1) }
    window.addEventListener('thread:' + id, refresh)
    return () => window.removeEventListener('thread:' + id, refresh)
  }, [id])
  useEffect(() => {
    let active = true
    setLoadError('')
    request<NonNullable<typeof thread>>(base + '/threads/' + id + lookup).then(t => {
      if (active) setThread(t)
    }).catch(e => { if (active) setLoadError(e.message) })
    return () => { active = false }
  }, [base, id, retry, live, lookup])
  async function send(data: { state: string; acceptReply?: number } | { reason: string } | { body: string; loopIn: number[]; answer?: boolean }, form?: HTMLFormElement) {
    setBusy(true)
    setError('')
    try {
      await request(base + ('state' in data ? '/decide' : 'reason' in data ? '/escalate' : '/replies'), {
        topic: id, ...data, ...('body' in data && { ...attachments.files, pin: draft.pin })
      })
      if (form) {
        clear()
        attachments.clear()
        form.reset()
      }
      window.dispatchEvent(new Event('thread:' + id))
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  const byReply = Object.groupBy(thread?.reactions ?? [], r => r.reply)
  const bookmarks = new Map(thread?.bookmarks.map(b => [b.reply, b.remindAt]))
  function reactionBar(reply: number, message: Author & { body: string }) {
    const bar = <div className="reactions">
      <ReactionButtons base={base} board={board} topic={id} member={member} reply={reply} list={byReply[reply]}
        kinds={!reply && entry ? allReactions : reactions}
        fail={setError} refresh={() => setRetry(r => r + 1)}/>
      {message.body && !(reply === 0 && thread?.item.kind === 'document') && <button type="button" disabled={busy}
        onClick={e => {
          const menu = e.currentTarget.closest('details')
          if (menu) menu.open = false
          quote(authorLabel(board, message), message.body)
        }}>
        <Quote/>Quote</button>}
      {!!reply && <button type="button" title="Copy reply link" aria-label={copied === reply ? 'Copied' : 'Copy reply link'}
        onClick={() => void copyLink(reply)}>{copied === reply ? <Check/> : <Link2/>}</button>}
      <SaveButtons base={base} topic={id} reply={reply} time={bookmarks.get(reply)}/>
    </div>
    if (!planning && !(log && reply)) return bar
    return <details className="rm-tools" name="message-actions" onKeyDown={e => {
      if (e.key !== 'Escape' || !e.currentTarget.open) return
      e.preventDefault()
      e.currentTarget.open = false
      e.currentTarget.querySelector('summary')?.focus()
    }}>
      <summary aria-label={reply ? 'Message actions' : 'Feature actions'} title={reply ? 'Message actions' : 'Feature actions'}>
        {byReply[reply]?.length ? <><SmilePlus/>{byReply[reply].length}</> : <MoreHorizontal/>}
      </summary>
      {bar}
    </details>
  }
  const item = thread?.item
  const work = thread?.work
  const plan = work?.plan
  const original = plan && (plan.body !== item?.body || plan.title !== item?.title && item?.title !== 'Message')
  const refresh = () => setRetry(r => r + 1)
  const entry = item && posterCase(item, board.posterChannels.includes(item.channel))
  const poster = posters && entry
  const passages = useMemo(() => {
    if (!thread || thread.item.kind !== 'document') return []
    return thread.replies.flatMap(reply => {
      const match = reply.body.match(/(?:^|\n)> \*\*Document v(\d+) · line (\d+)\*\*\n(?:> [^\n]*\n?)+/)
      if (!match) return []
      const name = authorLabel(board, reply)
      return [{ id: reply.id, name, version: Number(match[1]), line: Number(match[2]), text: reply.body.replace(match[0], '').trim().slice(0, 140) }]
    })
  }, [thread, board.agents, board.members])
  const byId = useMemo(() => new Map(passages.map(p => [p.id, p])), [passages])
  const notes = useMemo(() => passages.filter(p => p.version === item?.version), [passages, item?.version])
  const updated = item?.updated
  const last = thread?.replies.at(-1)?.id ?? 0
  const reading = item?.unread && (item.matchReply ? rows.some(r => r.id === item.matchReply)
    : !log || !messages.length || item.change?.reply === target || item.change?.step === step)
  useEffect(() => {
    if (!updated || !reading) return
    function seen() {
      if (document.hidden) return
      document.removeEventListener('visibilitychange', seen)
      request(base + '/seen', { topic: id, updated, reply: last }).catch(e => setError(e.message))
    }
    document.addEventListener('visibilitychange', seen)
    seen()
    return () => document.removeEventListener('visibilitychange', seen)
  }, [base, id, updated, last, reading])
  function share(reply: number, sharedBy?: number) {
    const change = async () => {
      setBusy(true)
      setError('')
      try {
        await request(base + '/share', { topic: id, reply, active: !sharedBy })
        refresh()
      } catch (e) { setError((e as Error).message) }
      finally { setBusy(false) }
    }
    return <div className="shared-message">
      {sharedBy ? <><Check/>Shared by {board.members.find(m => m.id === sharedBy)?.name}
        {sharedBy === member && <button type="button" disabled={busy} onClick={change}>Undo</button>}</>
        : <button type="button" disabled={busy} onClick={change} title="Show this message in the team's discussion with its original author">
          <MessageCircle/>Share to discussion</button>}
    </div>
  }
  const follow = item && <button className="push" aria-label={item.following ? 'Following' : 'Follow'} aria-pressed={item.following} disabled={busy}
    title={item.following ? 'Stop following this thread' : 'Keep this thread in your inbox without waking agents'}
    onClick={async () => {
      setBusy(true)
      try {
        await request(base + '/follow', { topic: id, following: !item.following })
        setRetry(r => r + 1)
      } catch (e) { setError((e as Error).message) }
      setBusy(false)
    }}>{item.following ? <><BellRing/>{!planning && 'Following'}</> : <><Bell/>{!planning && 'Follow'}</>}</button>
  const disabled = busy || attachments.busy || (!draft.text.trim() && (!!draft.pin || !attachments.attached))
  const addressed = item?.kind === 'question' && item.nextAction === 'Reply requested' && !draft.pin
  const answering = addressed && !draft.replyOnly && (!!draft.text.trim() || !attachments.attached)
  const replyForm = <form ref={composer} {...attachments.input} className={planning ? 'rm-compose' + (writing || draft.pin || attachments.attached ? ' writing' : '') : 'reply'}
    onFocus={planning ? () => setWriting(true) : undefined} onKeyDown={sendShortcut} onSubmit={e => {
    e.preventDefault()
    if (disabled) return
    const data = new FormData(e.currentTarget)
    const loopIn = [...new Set([...draft.mentions, ...data.getAll('loopIn').map(Number)])]
    void send({ body: draft.text, loopIn, answer: addressed ? answering : undefined }, e.currentTarget)
  }}>
    {review.chip}
    <MessageInput feature={planning} base={base} board={board} member={member} draft={draft} change={setDraft} busy={busy} attachments={attachments}/>
    {temporary && <small className="notice">Draft only in memory. Keep this tab open.</small>}
    {addressed && <label className="inline answer-toggle">
      <input type="checkbox" checked={answering} disabled={busy || !draft.text.trim() && attachments.attached}
        onChange={e => setDraft({ ...draft, replyOnly: !e.target.checked })}/>Record my answer and close this question
    </label>}
    <LoopIn board={board} selected={draft.copies} busy={busy} change={copies => setDraft({ ...draft, copies })}/>
    <button type="submit" className="primary push" aria-label={planning ? 'Send message' : undefined} title="Send (⌘Enter or Ctrl+Enter)" disabled={disabled}><Send/>{!planning && (busy ? 'Saving…' : answering ? 'Answer' : 'Reply')}</button>
  </form>
  const source = item && original && <details className="plan-original" data-agent={item.agent || undefined}>
    <summary>Original post</summary>
    <Byline author={item} board={board} time={item.created}/>
    {item.title !== 'Message' && <b>{item.title}</b>}
    <PostBody body={item.body} agent={item.agent} previews={thread?.previews}/>
  </details>
  const notices = <>
    {loadError && <p className="error" role="alert">{loadError} <button onClick={() => setRetry(r => r + 1)}>Retry</button></p>}
    {!item && !loadError && <p role="status">Loading discussion…</p>}
    {error && <p className="error">{error}</p>}
  </>
  const conversation = <>
    {mocks.viewer}
    {mocks.collection}
    {review.viewer}
    {planning && review.gallery()}
    {(planning || !!total) && <div className="rm-switch" role="group" aria-label="Thread view">
      <button aria-pressed={!log} onClick={() => switchTab(false)}>Discussion <small aria-hidden="true">{messages.length}</small></button>
      <button aria-pressed={log} onClick={() => switchTab(true)}>Activity <small aria-hidden="true">{total}</small>
        {!log && item?.matchReply && <i aria-label="Mention" role="img"/>}</button>
    </div>}
    {log && !total && <p>No activity yet. Handoffs and agent updates will appear here.</p>}
    {log && steps && <RequestHistory key={step || 0} board={board} steps={steps} showAll={!!step}/>}
    {log && offset > 0 && <button className="link" onClick={() => { setNewer(n => n + 20); setLimit(n => n + 20) }}>Newer changes</button>}
    {!log && !messages.length && planning && <p>Start the discussion.</p>}
    {!log && fold && <button onClick={() => setEarlier(true)}>
      Show {messages.length - 4} earlier {messages.length === 5 ? 'message' : 'messages'}</button>}
    {rows.map(r => {
      const passage = byId.get(r.id)
      return <div data-agent={r.agent || undefined} className={'reply' + (planning ? ' rm-message' : '') + (log ? ' event' : '')} id={'reply-' + r.id} key={r.id} tabIndex={-1}>
        <Byline author={r} board={board} time={r.created} compact={planning}/>
        {review.marker(r)}
        {r.body && <PostBody body={r.body} agent={r.agent} previews={thread?.previews}/>}
        {mocks.attachment(r.id)}
        {review.gallery(r.id)}
        {r.approval && <ApprovedBrief path={base + '/work/' + id + '/approval/' + r.version}/>}
        {passage && passage.version !== item?.version &&
          <OriginalContext path={base + '/documents/' + id} version={passage.version} line={passage.line}/>}
        {r.agent && !r.action && !r.automatic && (log || r.sharedBy) && share(r.id, r.sharedBy)}
        {reactionBar(r.id, r)}
      </div>
    })}
    {log && offset + rows.length < events.length && <button className="link" onClick={() => setLimit(n => n + 20)}>Older changes</button>}
    {log ? <button className="secondary resume-discussion" onClick={() => {
      switchTab(false)
      requestAnimationFrame(() => composer.current?.querySelector('textarea')?.focus())
    }}><MessageCircle/>{draft.text || draft.pin || attachments.attached ? 'Continue draft' : 'Reply in discussion'}</button> : replyForm}
  </>
  if (planning) return <>
    {notices}
    {thread && (work && item ? <FeatureDetail base={base} board={board} member={member} open={openFeature}
      work={work} backlinks={thread.backlinks} refresh={refresh} warnings={<OverlapNotice overlaps={work.overlaps}/>}
      follow={<>{follow}{reactionBar(0, item.body ? item : { ...item, body: item.title })}</>}>
      {source || (item.member !== work.plan.owner && !item.agent &&
        <small>Discussion started by {board.members.find(m => m.id === item.member)?.name} in #{item.channel}</small>)}
      <section className="rm-chat">{conversation}</section>
    </FeatureDetail> : <h2 id="rm-title">Feature unavailable</h2>)}
  </>
  return <article data-agent={item?.agent || undefined} className={poster ? 'wall-thread' : undefined}>
    <div className="back">
      <button onClick={back} aria-label={backLabel}><ArrowLeft/>Back</button>
      {follow}
      <button aria-live="polite" onClick={() => void copyLink(0)}>{copied === 0 ? <Check/> : <Link2/>}{copied === 0 ? 'Copied' : 'Copy link'}</button>
    </div>
    {notices}
    {item && <>
      <Meta detail item={item} board={board}/>
      {thread?.moved && <a className="link" href={'?project=' + base.split('/').at(-1) + '&topic=' + thread.moved.id + anchor}>
        View this {linked?.[1]} in {thread.moved.title}<ChevronRight/>
      </a>}
      {inbox && item.loopIn.includes(member) && item.recipient !== member &&
        <button className="secondary" onClick={async () => {
          try {
            await request(base + '/dismiss', { topic: id })
            back()
          } catch (e) { setError((e as Error).message) }
        }}>Dismiss inbox copy</button>}
      {poster ? <Suspense fallback={<h1>{item.title}</h1>}><Poster item={item} entry={poster} board={board}/></Suspense>
        : <h1>{plan?.title ?? (item.kind === 'discussion' && item.title === 'Message' && item.body ? 'Thread in #' + item.channel : item.title)}</h1>}
      {!original && <Byline author={item} board={board} time={item.created}/>}
      <Answer item={item} board={board} detail/>
      {item.agentQuestion && item.state === 'open' && <AgentQuestion item={item} board={board} member={member}
        busy={busy} escalate={reason => send({ reason })} accept={acceptReply => send({ state: 'resolved', acceptReply })}/>}
      {item.report && <Report report={item.report}/>}
      {work && plan ? <>
        <button className="feature-back" onClick={() => openFeature(id)}><Link2/>Open on roadmap</button>
        {plan.body && <PostBody body={plan.body} previews={thread?.previews}/>}
        <small>{plan.ownerName} · {plan.blocker ? 'Blocked · ' + plan.blocker : plan.stage}</small>
        <RelatedWork base={base} detail={work}/>
        {source}
      </> : item.kind === 'work' ? <WorkControls base={base} board={board} id={id} version={live} member={member} openFeature={openFeature}/>
        : item.kind === 'discussion' && !poster && <Promote base={base} topic={id} open={openFeature}/>}
      {thread?.request ? <RequestPanel key={item.state} base={base} board={board} member={member}
        item={item} detail={thread.request} start={startRequest} activity={log}/>
        : item.kind === 'document' ? <>
        <div className="inline">
          <button className="secondary edit" onClick={edit}>Edit & history · v{item.version}</button>
          <button className="secondary" onClick={() => {
            const link = document.createElement('a')
            link.href = URL.createObjectURL(new Blob([item.body], { type: 'text/markdown' }))
            link.download = item.title.replace(/\.md$/i, '').split('/').pop() + '.md'
            link.click()
            setTimeout(() => URL.revokeObjectURL(link.href), 1000)
          }}>Download Markdown</button>
        </div>
        <DocumentBody body={item.body} notes={notes}
          discuss={busy ? undefined : (text, line) => quote('Document v' + item.version + ' · line ' + line, text)}/>
      </> : item.kind === 'transcript' ? <p>{item.body}</p> : !plan && !poster && item.body && <PostBody body={item.body} agent={item.agent} previews={thread?.previews} toAgent={!!item.target}/>}
      {item.choices && <div className="review">
        {item.choices.options.join(' · ')}
        {item.choices.recommendation && <p>Agent recommendation · {item.choices.recommendation}</p>}
      </div>}
      {review.gallery()}
      {reactionBar(0, item.body ? item : { ...item, body: item.title })}
      {item.agent && ['discussion','update','question','proposal'].includes(item.kind) && share(0, item.sharedBy)}
      {!!thread?.backlinks.length && <details className="backlinks" open>
        <summary>Linked from · {thread.backlinks.length}</summary>
        {thread.backlinks.map(link => <a key={link.id}
          href={'?project=' + base.split('/').at(-1) + (link.onRoadmap ? '&view=roadmap' : '') + '&topic=' + link.id + (link.reply ? '#reply-' + link.reply : '')}>
          <Link2/><span>{link.excerpt ? <PostPreview body={link.excerpt}/> : link.title}</span><small>#{link.channel}</small>
        </a>)}
      </details>}
      {item.decidedBy && !item.decisionReply && <small>{item.state} by {board.members.find(m => m.id === item.decidedBy)?.name}</small>}
      {thread && !plan && ['question','discussion','proposal','update'].includes(item.kind) &&
        <SplitReplies path={base + '/threads/' + id} board={board} item={item} replies={thread.replies} open={open}/>}
      <div className="inline">
        {item.kind === 'proposal' && item.state === 'open' && (!item.recipient || item.recipient === member) && <>
          <button className="secondary" disabled={busy} onClick={() => send({ state: 'accepted' })}><Check/>Accept proposal</button>
          <button className="secondary" disabled={busy} onClick={() => send({ state: 'rejected' })}>Reject</button>
        </>}
        {item.state === 'accepted' && <button className="secondary" disabled={busy} onClick={() => send({ state: 'superseded' })}>Mark superseded</button>}
        {item.kind === 'question' && item.member === member && item.state === 'open' && !(item.target && item.answerReply) &&
          <button className="secondary" disabled={busy} onClick={() => send({ state: 'resolved' })}><Check/>Resolve question</button>}
      </div>
      {!item.target && questionAction(item) === 'Review reply' && <p className="review">Review the replies below. Resolve the question if you have what you need, or reply to follow up.</p>}
      {!log && item.agentReply && events.some(r => r.id === item.agentReply && r.activity) &&
        <a className="link" href={'#reply-' + item.agentReply}>View agent reply in Activity</a>}
      {conversation}
    </>}
  </article>
}
