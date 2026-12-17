import { useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { AppWindow, ImagePlus, Play, X } from 'lucide-react'
import { isMockDocument, mockBytes, screenshotLimits as limits } from '../model.ts'
import { MockViewer } from './mocks.tsx'
import { useDraft } from './draft.ts'
import './capture.css'

type Capture = { png: string; alt: string; bytes: number; note: string }
const empty: Capture[] = []
const formats = ['image/png', 'image/jpeg', 'image/webp']
const unsupported = 'Choose PNG, JPEG or WebP images.'

async function capture(blob: Blob, note: string): Promise<Capture> {
  const png = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve((reader.result as string).split(',')[1])
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
  return { png, alt: '', bytes: blob.size, note }
}

async function convert(file: File, budget: number): Promise<Capture> {
  const header = String.fromCharCode(...new Uint8Array(await file.slice(0, 12).arrayBuffer()))
  const png = header.startsWith('\x89PNG\r\n\x1a\n')
  if (!png && !header.startsWith('\xff\xd8\xff') && !(header.startsWith('RIFF') && header.endsWith('WEBP')))
    throw new Error(unsupported)
  const image = await createImageBitmap(file)
  const { width, height } = image
  const canvas = document.createElement('canvas')
  let scale = Math.min(1, limits.edge / Math.max(width, height), Math.sqrt(limits.pixels / (width * height)))
  try {
    if (png && scale === 1 && file.size <= budget) return capture(file, '')
    for (let attempt = 0; attempt < 4; attempt++) {
      canvas.width = Math.max(1, Math.floor(width * scale))
      canvas.height = Math.max(1, Math.floor(height * scale))
      const context = canvas.getContext('2d')!
      context.imageSmoothingQuality = 'high'
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(data => data ? resolve(data) : reject()))
      if (blob.size <= budget) {
        return capture(blob, scale < 1 ? 'Resized to ' + canvas.width + ' × ' + canvas.height + ' PNG' : 'Converted to PNG')
      }
      // Redraw from the original and avoid shrinking a screenshot to a few pixels to use up the last bytes.
      scale *= Math.max(.5, .95 * Math.sqrt(budget / blob.size))
    }
    throw new Error('Screenshots must fit in 6 MiB total. Remove an image or choose a smaller one.')
  } finally {
    image.close()
    canvas.width = 0
  }
}

export function useAttachments(base: string, path: string, disabled: boolean) {
  const [draft, change, sent, busy, setBusy, temporary] = useDraft(path + '/screenshots', empty)
  const [html, setHtml, clearHtml, , , unsaved] = useDraft(path + '/mock', '')
  const [title, setTitle, clearTitle] = useDraft(path + '/mock-title', '')
  const [playing, play] = useState(false)
  const mockPicker = useRef<HTMLInputElement>(null)
  const mockButton = useRef<HTMLButtonElement>(null)
  const mock = html ? { title: title.trim() || 'Untitled mock', html } : undefined
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const attach = useRef<HTMLButtonElement>(null)
  const locked = busy || disabled
  function clear() {
    sent()
    clearHtml()
    clearTitle()
    play(false)
    setError('')
  }
  async function add(files: File[]) {
    if (locked || !files.length) return
    const isMock = (f: File) => /\.html?$/i.test(f.name) || f.type === 'text/html'
    const mocks = files.filter(isMock)
    const file = mocks[0]
    if (mocks.length > 1 || (file && mock)) return setError('Attach one HTML mock per message.')
    if (file && file.size > mockBytes) return setError('Choose a standalone HTML file up to 12 MiB.')
    files = files.filter(f => !isMock(f))
    if (draft.length + files.length > limits.images) return setError('Attach up to ' + limits.images + ' screenshots per message.')
    if (files.some(file => file.type && !formats.includes(file.type))) return setError(unsupported)
    setError('')
    setBusy(true)
    try {
      const source = file && new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      if (file && !isMockDocument(source)) throw new Error('Choose a standalone HTML document.')
      let remaining = limits.bytes - draft.reduce((sum, image) => sum + image.bytes, 0)
      const next = [...draft]
      // Let small screenshots keep their resolution and leave the rest of the budget for larger ones.
      const order = files.map((file, index) => ({ file, index })).sort((a, b) => a.file.size - b.file.size)
      for (const [i, { file, index }] of order.entries()) {
        const image = await convert(file, remaining / (order.length - i))
        next[draft.length + index] = image
        remaining -= image.bytes
      }
      if (files.length) change(next)
      if (file) {
        setTitle(file.name.replace(/\.html?$/i, '').replace(/[_-]+/g, ' ').trim().slice(0, 100))
        setHtml(source)
      }
    } catch (e) {
      setError(e instanceof Error && e.name === 'Error' ? e.message : file ? 'Choose a UTF-8 HTML file.' : 'Couldn’t read this image. Try a smaller PNG, JPEG or WebP.')
    } finally { setBusy(false) }
  }
  const input = {
    onPaste(e: ClipboardEvent) {
      if (!e.clipboardData.files.length) return
      e.preventDefault()
      void add(Array.from(e.clipboardData.files))
    },
    onDragOver(e: DragEvent) {
      if (!e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      e.dataTransfer.dropEffect = locked ? 'none' : 'copy'
      setDragging(!locked)
    },
    onDragLeave(e: DragEvent) {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false)
    },
    onDrop(e: DragEvent) {
      setDragging(false)
      if (!e.dataTransfer.files.length) return
      e.preventDefault()
      void add(Array.from(e.dataTransfer.files))
    }
  }
  const button = <>
    <button ref={attach} type="button" title="Attach screenshots" aria-label="Attach screenshots"
      disabled={locked || draft.length === limits.images} onClick={() => picker.current?.click()}><ImagePlus/></button>
    <button ref={mockButton} type="button" title="Attach HTML mock" aria-label="Attach HTML mock"
      disabled={locked || !!mock} onClick={() => mockPicker.current?.click()}><AppWindow/>Mock</button>
  </>
  const preview = <>
    <input ref={mockPicker} type="file" hidden accept=".html,.htm,text/html" disabled={locked} onChange={e => {
      void add(Array.from(e.target.files!))
      e.target.value = ''
    }}/>
    <input key={path} ref={picker} hidden type="file" multiple accept={formats.join(',')} disabled={locked}
      className={dragging ? 'capture-drag' : undefined} onChange={e => {
        void add(Array.from(e.target.files!))
        e.target.value = ''
      }}/>
    {(!!draft.length || !!mock || busy || error) && <div className="capture">
      {(busy || !!draft.length) && <small role="status">{busy ? 'Preparing attachments…' :
        <>{draft.length} / {limits.images} · Shared with your workspace and project agents when sent.</>}</small>}
      {mock && <>
        <div className="capture-row mock-draft">
          <button type="button" title="Preview mock" aria-label="Preview mock" onClick={() => play(true)}><Play fill="currentColor"/></button>
          <input value={title} placeholder="Untitled mock" aria-label="Mock title" maxLength={100} disabled={locked}
            onChange={e => setTitle(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) e.preventDefault() }}/>
          <button type="button" title="Remove mock" aria-label="Remove mock" disabled={locked} onClick={() => {
            clearHtml(); clearTitle(); setError('')
            requestAnimationFrame(() => mockButton.current?.focus())
          }}><X/></button>
        </div>
        <small>Use sample data only. {draft.length ? 'The first screenshot will be the cover.' : 'Attach a screenshot for a cover.'}</small>
        {unsaved && <small className="notice">Mock only in memory. Keep this tab open.</small>}
        {playing && <MockViewer base={base} draft={mock} close={() => play(false)}/>}
      </>}
      {temporary && !!draft.length && <small className="notice">Screenshots are only in memory. Keep this tab open and avoid reloading.</small>}
      {error && <small className="error" role="alert">{error}</small>}
      {!!draft.length && <div className="capture-list">
        {draft.map((image, i) => <div key={i} className="capture-row">
          <img src={'data:image/png;base64,' + image.png} alt={image.alt || 'Screenshot ' + (i + 1)} draggable={false}/>
          <label>
            <input aria-label={'Alt text for screenshot ' + (i + 1)} value={image.alt} disabled={locked} maxLength={limits.alt}
              placeholder="Alt text (optional)" onChange={e => change(draft.with(i, { ...image, alt: e.target.value }))}
              onKeyDown={e => { if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) e.preventDefault() }}/>
            {image.note && <small>{image.note}</small>}
          </label>
          <button type="button" title="Remove screenshot" aria-label={'Remove screenshot ' + (i + 1)} disabled={locked}
            onClick={() => {
              if (draft.length === 1) { sent(); setError('') }
              else { change(draft.toSpliced(i, 1)); setError('') }
              if (i === draft.length - 1) requestAnimationFrame(() => {
                if (document.activeElement === document.body) attach.current?.focus()
              })
            }}><X/></button>
        </div>)}
      </div>}
    </div>}
  </>
  return { files: { images: draft.map(({ png, alt }) => ({ png, alt })), mock }, attached: !!draft.length || !!mock,
    title: mock?.title || draft[0]?.alt.trim().slice(0, 140) || 'Screenshot', clear, busy, input, button, preview }
}
