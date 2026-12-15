import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Crosshair, MapPin, Maximize2, Minus, Plus, X } from 'lucide-react'
import type { Board, Pin, Reply, Screenshot } from '../model.ts'
import { PostPreview } from './documents.tsx'
import './screenshots.css'

type Props = {
  linked: number; dismiss: () => void
  base: string; thread?: { screenshots?: Screenshot[]; replies: Reply[] }; board: Board; busy: boolean; draft?: Pin
  select: (pin?: Pin) => void; jump: (reply: number) => void
}
type Note = Reply & { pin: Pin }

const position = ({ x, y }: Pin) => ({ left: x * 100 + '%', top: y * 100 + '%' })
const clamp = (n: number) => Math.max(0, Math.min(1, n))

export function useReview({ base, thread, draft, linked, dismiss, ...props }: Props) {
  const [open, setOpen] = useState<{ id: number; reply?: number; edit?: boolean }>()
  const images = thread?.screenshots ?? []
  // Keep numbering in posting order even when earlier replies are collapsed.
  const notes = useMemo(() => Object.groupBy(thread?.replies.filter((r): r is Note => !!r.pin) ?? [], r => r.pin.image), [thread])
  const groups = useMemo(() => Object.groupBy(thread?.screenshots ?? [], s => s.reply ?? 0), [thread])
  const src = '/api' + base + '/screenshots/'
  const image = images.find(s => s.id === (open?.id ?? linked))
  function gallery(reply = 0) {
    const group = groups[reply]
    if (!group) return null
    const single = group.length === 1
    return <div className="shot-strip" role="group" aria-label="Screenshots">
      {group.map(s => <button key={s.id} type="button" className="shot-thumb" onClick={() => setOpen({ id: s.id })}>
        <span className="shot-frame" style={{ width: 'min(100%, ' + (single ? 224 : 112) * s.width / s.height + 'px)' }}>
          <img src={src + s.id} alt={s.alt} loading="lazy" width={s.width} height={s.height}/>
          {notes[s.id]?.map((r, index) => <b key={r.id} aria-hidden style={position(r.pin)}>{index + 1}</b>)}
        </span>
        <span className="shot-label"><Maximize2/>Screenshot{images.length > 1 && ' ' + (images.indexOf(s) + 1)}
          {!!s.pins && <span>{s.pins} {s.pins === 1 ? 'pin' : 'pins'}</span>}
        </span>
      </button>)}
    </div>
  }
  function marker({ pin, id }: Reply) {
    if (!pin) return null
    const index = notes[pin.image]!.findIndex(r => r.id === id)
    return <button className="shot-pin" onClick={() => setOpen({ id: pin.image, reply: id })}><MapPin/>Pin {index + 1}
      {images.length > 1 && ' · Screenshot ' + (images.findIndex(s => s.id === pin.image) + 1)}</button>
  }
  const selected = draft && images.find(s => s.id === draft.image)
  const chip = draft && selected && <div className="shot-draft">
    <button type="button" disabled={props.busy} onClick={() => setOpen({ id: draft.image, edit: true })}>
      <span className="shot-frame" style={{ width: Math.min(78, 48 * selected.width / selected.height) }}>
        <img src={src + draft.image} alt=""/><i style={position(draft)}/>
      </span>Change pin</button>
    <button type="button" aria-label="Remove pin" disabled={props.busy} onClick={() => props.select()}><X/></button>
  </div>
  const viewer = image && <Viewer key={image.id} {...props} image={image} src={src + image.id} notes={notes[image.id] ?? []}
    draft={open?.edit ? draft : undefined} focus={open?.reply} close={open ? () => setOpen(undefined) : dismiss}/>
  return { gallery, marker, chip, viewer }
}

function Viewer({ image, src, notes, board, busy, focus, select, jump, close, draft }: Pick<Props, 'board' | 'busy' | 'draft' | 'select' | 'jump'> & {
  image: Screenshot; src: string; notes: Note[]; close: () => void; focus?: number
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLDivElement>(null)
  const target = useRef<HTMLButtonElement>(null)
  const drag = useRef<{ x: number; y: number; left: number; top: number; moved: boolean }>(null)
  const center = useRef<Pin | null>(null)
  const [zoom, setZoom] = useState(1)
  const [cursor, setCursor] = useState(draft)
  const [failed, setFailed] = useState(false)
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    const active = node.querySelector<HTMLButtonElement>('.shot-marker[aria-current=true]') ?? target.current
    active?.focus({ preventScroll: true })
    node.querySelector('.shot-index [aria-current=true]')?.scrollIntoView({ block: 'nearest' })
    return () => node.close()
  }, [])
  function dismiss() {
    dialog.current!.close()
    close()
  }
  function point(x: number, y: number): Pin {
    const rect = frame.current!.getBoundingClientRect()
    return { image: image.id, x: clamp((x - rect.left) / rect.width), y: clamp((y - rect.top) / rect.height) }
  }
  function midpoint() {
    const rect = stage.current!.getBoundingClientRect()
    return point(rect.left + rect.width / 2, rect.top + rect.height / 2)
  }
  function resize(next: number) {
    center.current = cursor ?? notes.find(r => r.id === focus)?.pin ?? midpoint()
    setZoom(next)
  }
  useLayoutEffect(() => {
    const pin = center.current
    if (!pin) return
    const view = stage.current!
    const rect = frame.current!.getBoundingClientRect()
    const current = midpoint()
    view.scrollBy((pin.x - current.x) * rect.width, (pin.y - current.y) * rect.height)
  }, [zoom])
  useLayoutEffect(() => {
    if (cursor) frame.current?.querySelector('.shot-cursor')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [cursor])
  function visit(id: number) {
    dismiss()
    jump(id)
  }
  const labels = notes.map(r => (r.agent ? board.agents.find(a => a.id === r.agent)?.name : board.members.find(m => m.id === r.member)?.name)
    ?? (r.agent ? 'Agent' : 'Member'))
  const title = image.alt || 'Screenshot'
  return <dialog ref={dialog} className="shot-viewer" aria-label={title}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); dismiss() }}
    onClick={e => { if (e.target === e.currentTarget) dismiss() }}>
    <div className="shot-tools">
      <strong>{title}</strong>
      <button type="button" aria-label="Zoom out" disabled={zoom === 1} onClick={() => resize(zoom / 2)}><Minus/></button>
      <button type="button" aria-label="Fit screenshot" disabled={zoom === 1} onClick={() => resize(1)}>{zoom === 1 ? 'Fit' : zoom + '×'}</button>
      <button type="button" aria-label="Zoom in" disabled={zoom === 32} onClick={() => resize(zoom * 2)}><Plus/></button>
      <button type="button" aria-label="Close screenshot" onClick={dismiss}><X/></button>
    </div>
    <div className="shot-review">
      <div className="shot-stage" ref={stage}>
        <div className="shot-frame" ref={frame} style={{ width: 'min(' + 100 * zoom + 'cqw, ' + 100 * zoom * image.width / image.height + 'cqh)' }}>
          <img src={src} alt={image.alt} width={image.width} height={image.height} draggable={false} onError={() => setFailed(true)}/>
          <button ref={target} type="button" className="shot-place" disabled={busy || failed}
            aria-label="Add pin. Use arrow keys to position, then Enter to comment."
            onPointerDown={e => {
              drag.current = null
              if (e.pointerType !== 'mouse' || e.button !== 0 || zoom === 1) return
              const view = stage.current!
              drag.current = { x: e.clientX, y: e.clientY, left: view.scrollLeft, top: view.scrollTop, moved: false }
              e.currentTarget.setPointerCapture(e.pointerId)
            }}
            onPointerMove={e => {
              const start = drag.current
              if (!start || !e.currentTarget.hasPointerCapture(e.pointerId)) return
              const dx = start.x - e.clientX, dy = start.y - e.clientY
              if (!start.moved && Math.hypot(dx, dy) < 4) return
              start.moved = true
              stage.current!.scrollTo(start.left + dx, start.top + dy)
            }}
            onKeyDown={e => {
              if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)) return
              e.preventDefault()
              const { x, y } = cursor ?? midpoint()
              const step = (e.shiftKey ? .1 : .01) / zoom
              setCursor({ image: image.id, x: clamp(x + (e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0)),
                y: clamp(y + (e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0)) })
            }}
            onClick={e => {
              if (e.detail && drag.current?.moved) return
              const pin = e.detail ? point(e.clientX, e.clientY) : cursor
              if (!pin) return setCursor(midpoint())
              dismiss()
              select(pin)
            }}/>
          {notes.map((r, i) => <button key={r.id} type="button" className="shot-marker" style={position(r.pin)}
            aria-current={focus === r.id} aria-label={'Go to pin ' + (i + 1) + ' by ' + labels[i]} onClick={() => visit(r.id)}>
            <b>{i + 1}</b>
          </button>)}
          {cursor && <Crosshair className="shot-cursor" aria-hidden style={position(cursor)}/>}
        </div>
      </div>
      {!!notes.length && <section className="shot-index">
        <h3>Pinned comments <span>{notes.length}</span></h3>
        <ol aria-label="Pinned comments">
        {notes.map((r, i) => <li key={r.id}>
          <button type="button" aria-current={focus === r.id} onClick={() => visit(r.id)}>
            <b>{i + 1}</b><span><strong>{labels[i]}</strong><span><PostPreview body={r.body}/></span></span>
          </button>
        </li>)}
        </ol>
      </section>}
    </div>
    <div className="shot-hint" role="status">
      {failed ? 'Couldn’t load this screenshot.' : busy ? 'Sending…' : cursor ?
        <button type="button" onClick={() => { dismiss(); select(cursor) }}>
          <Crosshair/>{Math.round(cursor.x * 100)}% across, {Math.round(cursor.y * 100)}% down · Use pin</button> :
        <button type="button" onClick={() => { target.current?.focus({ preventScroll: true }); setCursor(midpoint()) }}>
          <Crosshair/>Select a point to comment<span> · Arrow keys to position</span>
        </button>}
    </div>
  </dialog>
}
