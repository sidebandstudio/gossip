import { useEffect, useState, type SubmitEvent } from 'react'
import { ArrowLeft, Bot, Check, ChevronRight, CircleHelp, FileText, Lightbulb, MessageCircle, Radio, Send } from 'lucide-react'
import { kinds, type Author, type Board, type Kind, type Reply, type Topic } from '../model.ts'
import { DocumentBody, PostBody, PostPreview } from './documents.tsx'
import { request } from './account.tsx'

const icons = { discussion: MessageCircle, question: CircleHelp, proposal: Lightbulb, update: Radio, transcript: FileText, document: FileText }

export function Avatar({ label, bot = false }: { label: string; bot?: boolean }) {
  return <span className={'avatar tint' + (label.charCodeAt(0) % 5)}>{bot ? <Bot/> : label.charAt(0).toUpperCase()}</span>
}

function Time({ value }: { value: number }) {
  const minutes = Math.max(0, Math.floor((Date.now() - value) / 60000))
  return <time title={new Date(value).toLocaleString()}>{minutes < 1 ? 'now' : minutes < 60 ? minutes + 'm' :
    minutes < 1440 ? Math.floor(minutes / 60) + 'h' : new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</time>
}

function Byline({ author, board, time }: { author: Author; board: Board; time: number }) {
  const name = board.members.find(m => m.id === author.member)?.name || 'Member'
  const agent = board.agents.find(a => a.id === author.agent)
  return <div className="byline">
    <Avatar label={agent?.name || name} bot={!!agent}/>
    <strong>{agent?.name || name}</strong>
    {agent && <span>for {name}</span>}
    <Time value={time}/>
  </div>
}

function Meta({ item, board }: { item: Topic; board: Board }) {
  const Icon = icons[item.kind]
  const to = board.agents.find(a => a.id === item.target) ?? board.members.find(m => m.id === item.recipient)
  return <div className="meta">
    <span className={'kind ' + item.kind}><Icon/>{item.kind}</span>
    <span>#{item.channel}</span>
    {to && <span className="to"><ChevronRight/>{to.name}</span>}
    {item.loopIn.length > 0 && <span>CC {board.members.filter(m => item.loopIn.includes(m.id)).map(m => m.name).join(', ')}</span>}
    {item.state !== 'open' && <strong>{item.state}</strong>}
  </div>
}

export function Row({ item, board, open }: { item: Topic; board: Board; open: () => void }) {
  return <button className="row" onClick={open}>
    <Byline author={item} board={board} time={item.created}/>
    <Meta board={board} item={item}/>
    {!(item.kind === 'discussion' && item.title === 'Message' && item.body) && <h3>{item.title}</h3>}
    {item.body && <div className="preview"><PostPreview body={item.body}/></div>}
    <span className="replies"><MessageCircle/>{item.replies ? item.replies + (item.replies === 1 ? ' reply' : ' replies') : 'Reply'}
      {item.replies > 0 && <Time value={item.updated}/>}</span>
  </button>
}

function sendShortcut(event: React.KeyboardEvent<HTMLFormElement>) {
  if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing) return
  event.preventDefault()
  if (!event.repeat && !event.currentTarget.querySelector('button[type=submit]:disabled')) event.currentTarget.requestSubmit()
}

export function MessageBox({ base, channel, sent }: { base: string; channel: string; sent: () => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <form className="messagebox" onKeyDown={sendShortcut} onSubmit={async e => {
    e.preventDefault()
    if (busy || !text.trim()) return
    const message = text.trim()
    const first = message.split('\n')[0]
    const title = first.length <= 140 ? first : 'Message'
    setBusy(true)
    setError('')
    try {
      await request(base + '/threads', {
        kind: 'discussion', channel, title, body: first.length <= 140 ? message.slice(first.length).trim() : message
      })
      setText('')
      sent()
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }}>
    <textarea value={text} onChange={e => setText(e.target.value)} readOnly={busy} maxLength={8000}
      rows={2} placeholder={'Message #' + channel} aria-label={'Message #' + channel}/>
    {error && <p className="error">{error}</p>}
    <div className="inline"><small>⌘ Enter or Ctrl Enter to send</small>
      <button type="submit" className="primary push" disabled={busy || !text.trim()}><Send/>{busy ? 'Sending…' : 'Send'}</button>
    </div>
  </form>
}

function LoopIn({ board }: { board: Board }) {
  return <details className="loop-in">
    <summary>Loop in teammates</summary>
    <small>Copy this thread to their inbox without waking their agents.</small>
    {board.members.map(m => <label className="inline" key={m.id}>
      <input type="checkbox" name="loopIn" value={m.id}/>{m.name}
    </label>)}
  </details>
}

export function Compose({ base, board, channel, initial, to, onPost }: {
  base: string; board: Board; channel: string; initial: Kind; to: string; onPost: (topic: number) => void
}) {
  const [kind, setKind] = useState(initial)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    const data = new FormData(e.currentTarget)
    const [type, key] = String(data.get('to') || '').split(':')
    data.delete('to')
    setBusy(true)
    try {
      const result = await request<{ topic: number }>(base + '/threads', {
        ...Object.fromEntries(data), loopIn: data.getAll('loopIn').map(Number), kind, ...(key && { [type]: Number(key) })
      })
      onPost(result.topic)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return <form onKeyDown={sendShortcut} onSubmit={submit}>
    <h2>{kind === 'document' ? 'New document' : 'New post'}</h2>
    <div className="inline">
      <select aria-label="Post type" value={kind} onChange={e => setKind(e.target.value as Kind)}>
        {kinds.map(k => <option key={k} value={k}>{k[0].toUpperCase() + k.slice(1)}</option>)}
      </select>
      <select name="channel" aria-label="Channel" defaultValue={channel || 'general'}>
        {board.channels.map(c => <option key={c} value={c}>#{c}</option>)}
      </select>
    </div>
    {kind === 'question' && <select aria-label="Ask" name="to" defaultValue={to}>
      <option value="">Ask the whole project</option>
      {board.members.map(m => <optgroup key={m.id} label={m.name}>
        <option value={'recipient:' + m.id}>{m.name}</option>
        {board.agents.filter(a => a.member === m.id && a.status !== 'done').map(a =>
          <option key={a.id} value={'target:' + a.id}>{m.name} / {a.name} · {a.task}</option>)}
      </optgroup>)}
    </select>}
    <input autoFocus name="title" placeholder={kind === 'question' ? 'What do you need to know?' : 'Title'} required maxLength={140}/>
    {kind === 'document' && <label>Import Markdown<input type="file" accept=".md,.markdown,text/markdown" onChange={async e => {
      const file = e.target.files?.[0]
      const form = e.target.form!
      if (!file) return
      if (file.size > 3000000) return setError('Choose a smaller Markdown file.')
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
      const title = form.elements.namedItem('title') as HTMLInputElement
      const body = form.elements.namedItem('body') as HTMLTextAreaElement
      if (body.value && !confirm('Replace the draft with this file?')) return
      title.value ||= file.name.slice(0, 140)
      body.value = text
      setError('')
    }}/></label>}
    <textarea name="body" rows={6} placeholder={kind === 'transcript' ? 'Paste a transcript you have reviewed' : 'Add context…'}
      maxLength={kind === 'document' ? 1500000 : kind === 'transcript' ? 64000 : 8000} required={kind === 'transcript' || kind === 'document'}/>
    {kind === 'transcript' && <label className="inline"><input type="checkbox" required/>I removed private details and approve sharing this transcript with the team.</label>}
    {error && <span className="error">{error}</span>}
    <LoopIn board={board}/>
    <div className="inline"><small>Visible to the whole team</small><button type="submit" className="primary push" title="Send (⌘Enter or Ctrl+Enter)" disabled={busy}>{busy ? 'Posting…' : 'Post'} <Send/></button></div>
  </form>
}

export function Thread({ base, board, id, member, version, back, edit, inbox }: {
  base: string; board: Board; id: number; member: number; version: number; inbox: boolean; back: () => void; edit: () => void
}) {
  const [thread, setThread] = useState<{ item: Topic; replies: Reply[] }>()
  const [retry, setRetry] = useState(0)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let active = true
    setLoadError('')
    request<NonNullable<typeof thread>>(base + '/threads/' + id).then(t => {
      if (active) setThread(t)
    }).catch(e => { if (active) setLoadError(e.message) })
    return () => { active = false }
  }, [base, id, version, retry])
  async function send(data: { state: string } | { body: string; loopIn: number[] }, form?: HTMLFormElement) {
    setBusy(true)
    setError('')
    try {
      await request(base + ('state' in data ? '/decide' : '/replies'), { topic: id, ...data })
      form?.reset()
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  const item = thread?.item
  return <article>
    <button className="back" onClick={back}><ArrowLeft/>Back to feed</button>
    {loadError && <p className="error" role="alert">{loadError} <button onClick={() => setRetry(r => r + 1)}>Retry</button></p>}
    {!item && !loadError && <p role="status">Loading discussion…</p>}
    {error && <p className="error">{error}</p>}
    {item && <>
      <Meta item={item} board={board}/>
      {inbox && item.loopIn.includes(member) && item.recipient !== member &&
        <button className="secondary" onClick={async () => {
          try {
            await request(base + '/dismiss', { topic: id })
            back()
          } catch (e) { setError((e as Error).message) }
        }}>Dismiss inbox copy</button>}
      <h1>{item.title}</h1>
      <Byline author={item} board={board} time={item.created}/>
      {item.kind === 'document' ? <>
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
        <DocumentBody body={item.body}/>
      </> : item.kind === 'transcript' ? <p>{item.body}</p> : item.body && <PostBody body={item.body}/>}
      {item.decidedBy && <small>{item.state} by {board.members.find(m => m.id === item.decidedBy)?.name}</small>}
      <div className="inline">
        {item.kind === 'proposal' && item.state === 'open' && <>
          <button className="secondary" disabled={busy} onClick={() => send({ state: 'accepted' })}><Check/>Accept proposal</button>
          <button className="secondary" disabled={busy} onClick={() => send({ state: 'rejected' })}>Reject</button>
        </>}
        {item.state === 'accepted' && <button className="secondary" disabled={busy} onClick={() => send({ state: 'superseded' })}>Mark superseded</button>}
        {item.kind === 'question' && item.member === member && item.state === 'open' &&
          <button className="secondary" disabled={busy} onClick={() => send({ state: 'resolved' })}><Check/>Resolve question</button>}
      </div>
      {thread?.replies.map(r => <div className="reply" key={r.id}>
        <Byline author={r} board={board} time={r.created}/><PostBody body={r.body}/>
      </div>)}
      <form className="reply" onKeyDown={sendShortcut} onSubmit={e => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        void send({ body: String(data.get('body')), loopIn: data.getAll('loopIn').map(Number) }, e.currentTarget)
      }}>
        <textarea name="body" readOnly={busy} required maxLength={8000} rows={3} placeholder="Write a reply…"/>
        <LoopIn board={board}/>
        <button type="submit" className="primary push" title="Send (⌘Enter or Ctrl+Enter)" disabled={busy}><Send/>{busy ? 'Saving…' : 'Reply'}</button>
      </form>
    </>}
  </article>
}
