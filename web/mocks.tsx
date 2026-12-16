import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AppWindow, Check, ChevronDown, Link2, Maximize, MessageCircle, Monitor, Play, RotateCcw, Smartphone, X } from 'lucide-react'
import { mockAnchor, mockPath, type Board, type Mock, type MockFile, type Reply, type Screenshot, type Topic } from '../model.ts'
import { request } from './account.tsx'
import { PostPreview } from './documents.tsx'
import './mocks.css'

const sizes = {
  fit: { label: 'Fit window', Icon: Maximize, width: 0, height: 0 },
  desktop: { label: 'Desktop', Icon: Monitor, width: 1280, height: 800 },
  phone: { label: 'Phone', Icon: Smartphone, width: 390, height: 844 }
}
type Size = keyof typeof sizes

export function MockCard({ mock, open, count }: { mock: Pick<Mock, 'title'>; open: () => void; count?: number }) {
  return <button type="button" className="mock-card" onClick={open}>
    <span className="mock-icon"><AppWindow/></span>
    <span><strong>{mock.title}</strong><small>{count && count > 1 ? 'Latest of ' + count + ' mocks' : 'Interactive mock'}</small></span>
    <Play aria-label="Open mock" fill="currentColor"/>
  </button>
}

function Stage({ base, id, source, size, title }: { base: string; id?: number; source?: string; size: Size; title: string }) {
  const stage = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const sent = useRef(false)
  const [html, setHtml] = useState(source)
  const [error, setError] = useState('')
  const [ready, setReady] = useState(false)
  const [scale, setScale] = useState(1)
  const { width, height } = sizes[size]
  useLayoutEffect(() => {
    const node = stage.current!
    const resize = () => setScale(width ? Math.min(1, node.clientWidth / width, node.clientHeight / height) : 1)
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(node)
    return () => observer.disconnect()
  }, [width, height])
  useEffect(() => {
    if (!id) return
    let active = true
    request<{ html: string }>(base + '/mocks/' + id).then(file => {
      if (active) setHtml(file.html)
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [base, id])
  useLayoutEffect(() => {
    if (!html) return
    const timeout = window.setTimeout(() => setError('Couldn’t open the mock. Try restarting it.'), 20000)
    function loaded(e: MessageEvent) {
      if (!sent.current || e.source !== frame.current?.contentWindow || e.data !== 'mock-loaded') return
      clearTimeout(timeout)
      setReady(true)
    }
    window.addEventListener('message', loaded)
    return () => {
      clearTimeout(timeout)
      window.removeEventListener('message', loaded)
    }
  }, [html])
  return <div ref={stage} className="mock-stage">
    {error ? <span className="error" role="alert">{error}</span> : <>
      {!ready && <span role="status">Loading mock…</span>}
      {html && <iframe ref={frame} src={'/api' + base + '/mock-player'} title={title} sandbox="allow-scripts allow-forms"
        referrerPolicy="no-referrer" style={{ width: width || '100%', height: height || '100%',
          transform: 'translate(-50%, -50%) scale(' + scale + ')', visibility: ready ? 'visible' : 'hidden' }}
        onLoad={() => {
          if (sent.current) return
          sent.current = true
          frame.current?.contentWindow?.postMessage(html, '*')
        }}/>}
    </>}
  </div>
}

type Thread = { item: Topic; replies: Reply[]; mocks?: Mock[]; screenshots?: Screenshot[] }
type Review = {
  board: Board; thread: Thread; selected: Mock; linked: boolean; size: Size
  reply: (label: string, path: string) => void
}
type Props = { base: string; close: () => void } & ({ draft: MockFile; review?: never } | { draft?: never; review: Review })

export function MockViewer({ base, draft, review, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [chosen, setChosen] = useState(review?.selected.id)
  const [size, setSize] = useState<Size>(review?.size ?? 'fit')
  const [run, setRun] = useState(review?.linked ? 0 : 1)
  const [copied, setCopied] = useState('')
  const [fallback, setFallback] = useState('')
  const list = review?.thread.mocks ?? []
  const mock = list.find(m => m.id === chosen)
  const cover = review?.thread.screenshots?.find(s => s.reply === mock?.reply)
  const title = draft?.title || mock?.title || 'Untitled mock'
  const message = mock?.reply ? review?.thread.replies.find(r => r.id === mock.reply) : review?.thread.item
  const owner = review?.board.members.find(m => m.id === message?.member)?.name
  const agent = review?.board.agents.find(a => a.id === message?.agent)?.name
  const author = agent ? agent + ' · Agent for ' + owner : owner
  const path = review && mock ? mockPath(Number(base.split('/').at(-1)), review.thread.item.id, mock.id)
    + (size === 'fit' ? '' : '-' + size) : ''
  const url = location.origin + path

  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    const initial = node.querySelector<HTMLButtonElement>('.mock-start') ?? node.querySelector<HTMLButtonElement>('.mock-exit')
    initial?.focus()
    return () => node.close()
  }, [])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(''), 1800)
    return () => clearTimeout(timer)
  }, [copied])
  async function copy() {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(url)
      setFallback('')
    } catch { setFallback(url) }
  }
  return createPortal(<dialog className="mock-viewer" ref={dialog} aria-label={'Mock preview · ' + title}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); close() }}
    onKeyDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) close() }}>
    <div className="mock-tools">
      <div className="mock-name">
        <AppWindow/>
        {list.length > 1 ? <label>
          <strong>{title}</strong><ChevronDown/>
          <select value={chosen} aria-label="Choose mock" onChange={e => {
            setChosen(Number(e.target.value))
            if (run) setRun(1)
          }}>
            {list.map((m, i) => <option key={m.id} value={m.id}>{i + 1} · {m.title}</option>)}
          </select>
        </label> : <strong>{title}</strong>}
      </div>
      <div className="mock-sizes" role="group" aria-label="Preview size">
        {(Object.keys(sizes) as Size[]).map(key => {
          const { label, Icon, width, height } = sizes[key]
          return <button key={key} type="button" aria-pressed={size === key} aria-label={label}
            title={label + (width ? ' · ' + width + ' × ' + height : '')} onClick={() => setSize(key)}><Icon/></button>
        })}
      </div>
      <div className="mock-actions">
        <button type="button" title="Restart mock" aria-label="Restart mock" disabled={!run} onClick={() => setRun(run + 1)}><RotateCcw/></button>
        {review && <>
          <button type="button" aria-label={copied === url ? 'Copied' : 'Copy mock link'} title="Copy mock link" onClick={copy}>
            {copied === url ? <Check/> : <Link2/>}<span aria-live="polite">{copied === url ? 'Copied' : 'Copy link'}</span>
          </button>
          <button type="button" aria-label="Reply in thread" title="Reply in thread" onClick={() => {
            review.reply(title + (size === 'fit' ? '' : ' · ' + sizes[size].label), path)
          }}><MessageCircle/><span>Reply</span></button>
        </>}
      </div>
      <button type="button" className="mock-exit" aria-label="Close mock" title="Close mock" onClick={close}><X/></button>
    </div>
    {run ? <Stage key={chosen + '/' + run} base={base} id={chosen} source={draft?.html} title={title} size={size}/> :
      <div className="mock-stage mock-intro">
        <div>
          {cover ? <img className="mock-cover" src={'/api' + base + '/screenshots/' + cover.id} alt={cover.alt}/> : <AppWindow/>}
          <h2>{title}</h2>
          <small>Shared by {author}</small>
          {message?.body && <p><PostPreview body={message.body}/></p>}
          <button type="button" className="primary mock-start" onClick={() => setRun(1)}><Play fill="currentColor"/>Play mock</button>
        </div>
      </div>}
    {fallback === url && <input autoFocus readOnly aria-label="Copy this mock link" value={url} onFocus={e => e.target.select()}/>}
    <div className="mock-caption"><span>{draft ? 'Draft preview · Only you' : author}</span>
      <span>{size === 'fit' ? 'Fit window' : sizes[size].width + ' × ' + sizes[size].height}</span>
      <span>Sandboxed HTML</span>
    </div>
  </dialog>, document.body)
}

export function useMockReview(base: string, thread: Thread | undefined, board: Board, anchor: string,
  dismiss: () => void, respond: Review['reply']) {
  const [opened, setOpened] = useState<number>()
  const match = anchor.match(mockAnchor)
  const mocks = thread?.mocks ?? []
  const selected = mocks.find(m => m.id === (opened ?? Number(match?.[1])))
  const latest = mocks.at(-1)
  function close() {
    setOpened(undefined)
    if (match) dismiss()
  }
  const viewer = thread && selected && <MockViewer key={selected.id + anchor} base={base} close={close}
    review={{ thread, board, selected, linked: !opened, size: (match?.[2] ?? 'fit') as Size,
      reply(label, path) { close(); respond(label, path) } }}/>
  const collection = latest && <MockCard mock={latest} count={mocks.length} open={() => setOpened(latest.id)}/>
  const byReply = new Map(mocks.map(m => [m.reply, m]))
  function attachment(reply: number) {
    const mock = byReply.get(reply)
    return mock && <MockCard mock={mock} open={() => setOpened(mock.id)}/>
  }
  return { viewer, collection, attachment }
}
