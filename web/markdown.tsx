import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, CircleDot, FileText, GitPullRequest, Globe, MessageCircle, SquareKanban } from 'lucide-react'
import type { Root, Element as HtmlElement } from 'hast'
import { mockAnchor, type LinkPreviews } from '../model.ts'
import Markdown, { type Components } from 'react-markdown'
import { unified } from 'unified'
import parse from 'remark-parse'
import gfm from 'remark-gfm'

const components: Components = {
  img: ({ alt }) => <span>{alt}</span>,
  a: Link
}

type Node = { type: string; value?: string; children?: Node[] }

// Show a single newline inside a paragraph as a line break, as chat messages expect.
function lineBreaks() {
  return function walk(node: Node) {
    if (node.children) node.children = node.children.flatMap(child => {
      if (child.type !== 'text' || !child.value?.includes('\n')) {
        walk(child)
        return [child]
      }
      return child.value.split(/\r?\n/).flatMap((value, i) => [...(i ? [{ type: 'break' }] : []), { type: 'text', value }])
    })
  }
}

// Keep inline references inline. Only an isolated link on its own line gets a card.
function standaloneLinks() {
  return (tree: Root) => {
    let remaining = 3
    for (const paragraph of tree.children) {
      if (paragraph.type !== 'element' || paragraph.tagName !== 'p') continue
      const parts = paragraph.children.filter(part => part.type !== 'text' || part.value.trim())
      const boundary = (part?: HtmlElement['children'][number]) => !part || part.type === 'element' && part.tagName === 'br'
      for (const [i, part] of parts.entries()) {
        if (part.type === 'element' && part.tagName === 'a' && boundary(parts[i - 1]) && boundary(parts[i + 1])) {
          part.properties['data-preview'] = 'true'
          if (!--remaining) return
        }
      }
    }
  }
}

const projectLink = /^\/\?project=\d+&(?:topic=\d+(#[\w-]+)?|view=workflows&form=\d+)$/

function Link({ node, href, children, previews }: React.ComponentProps<'a'> & { node?: HtmlElement; previews?: LinkPreviews }) {
  if (!href) return <span>{children}</span>
  if (/^\/\?(?:welcome=1|guide=1|view=workflows|view=whats-new)$/.test(href)) {
    const project = new URLSearchParams(location.search).get('project')
    return <a href={project ? href + '&project=' + encodeURIComponent(project) : href}>{children}</a>
  }
  if (!/^https?:\/\//i.test(href)) {
    const link = href.match(projectLink)
    if (!link || (link[1] && !/^#(reply|screenshot)-\d+$/.test(link[1]) && !mockAnchor.test(link[1]))) return <span>{children}</span>
  }
  let url: URL
  try { url = new URL(href, location.origin) } catch { return <span>{children}</span> }
  if (url.username || url.password) return <span>{children}</span>
  const local = url.origin === location.origin
  const target = local ? {} : { target: '_blank', rel: 'noreferrer' }
  const params = url.searchParams
  const topic = previews?.[Number(params.get('topic'))]
  const linked = local && url.pathname === '/' && topic && params.get('project') === String(topic.project) ? topic : undefined
  if (!node?.properties['data-preview'] || (local && !linked)) return <a href={href} {...target}>{children}</a>
  const ref = /^(www\.)?github\.com$/.test(url.hostname) && url.pathname.match(/^\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)\/?$/)
  const pull = ref && ref[3] === 'pull'
  const Icon = linked ? linked.stage ? SquareKanban : linked.kind === 'document' ? FileText : MessageCircle :
    ref ? pull ? GitPullRequest : CircleDot : Globe
  const source = linked ? '#' + linked.channel + ' · ' + (linked.stage ? 'Roadmap' : linked.kind)
    : ref ? ref[1] + '/' + ref[2] : url.host
  const label = typeof children === 'string' && (children === href || 'https://' + children === href || 'http://' + children === href)
    ? null : children
  const message = linked?.title === 'Message' && linked.kind === 'discussion'
  return <a className={'link-card' + (linked ? ' local' : ref ? ' repo' : '')} href={href} {...target}>
    <Icon/><span>
      <small>{source}
        {linked && (linked.stage || linked.state !== 'open') && <em>{linked.stage || linked.state}</em>}
        {ref && label && <em>{pull ? 'Pull request' : 'Issue'} #{ref[4]}</em>}
      </small>
      <b>{message ? <Preview body={linked.excerpt}/> : linked?.title || label ||
        (ref ? (pull ? 'Pull request' : 'Issue') + ' #' + ref[4] : url.pathname === '/' ? 'Visit ' + url.host : url.pathname)}</b>
      {!message && linked?.excerpt && <span><Preview body={linked.excerpt}/></span>}
    </span><ArrowUpRight/>
  </a>
}

export const Post = memo(function Post({ body, previews }: { body: string; previews?: LinkPreviews }) {
  return <div className="markdown post">
    <Markdown skipHtml remarkPlugins={[gfm, lineBreaks]} rehypePlugins={[standaloneLinks]}
      components={{ ...components, a: props => <Link {...props} previews={previews}/> }}>{body}</Markdown>
  </div>
})

// The feed preview: the text the thread view shows for the same body, from the same parser. Every element is
// unwrapped, so only text remains. An image keeps its alt text, as in a post, and the newlines that separate blocks
// are kept single so blank lines do not use up the four-line clamp. No other character is added or removed.
type Element = { type: string; value?: string; tagName?: string; properties?: { alt?: unknown }; children?: Element[] }

function previewText() {
  return (tree: Element) => {
    const texts: Element[] = []
    const walk = (node: Element) => node.children?.forEach((child, i) => {
      if (child.tagName === 'img') child = node.children![i] = { type: 'text', value: String(child.properties?.alt ?? '') }
      if (child.type === 'text') texts.push(child)
      else walk(child)
    })
    walk(tree)
    let last = '\n'
    for (const text of texts) {
      let value = ''
      for (const c of text.value!) if (c !== '\n' || last !== '\n') value += last = c
      text.value = value
    }
    for (const text of texts.reverse()) if ((text.value = text.value!.replace(/\n+$/, ''))) break
  }
}

export const Preview = memo(function Preview({ body }: { body: string }) {
  return <Markdown skipHtml remarkPlugins={[gfm]} rehypePlugins={[previewText]} allowedElements={[]} unwrapDisallowed>{body}</Markdown>
})

const parser = unified().use(parse).use(gfm)

function section(body: string) {
  // Look past the page edge so a partial fence or table delimiter cannot become a break.
  for (let size = 32000; body.length > 30000; size *= 2) {
    const end = body.indexOf('\n', size)
    const blocks = parser.parse(end < 0 ? body : body.slice(0, end + 1)).children
    let heading = 0
    let boundary = 0
    for (const block of blocks) {
      const offset = block.position!.start.offset!
      if (offset > 30000) return body.slice(0, heading || boundary || offset)
      if (block.type === 'heading' && block.depth === 2 && offset > 5000) heading = offset
      boundary = offset
    }
    if (heading || boundary) return body.slice(0, heading || boundary)
    if (end < 0) break
  }
  return body
}

function outline(text: string, offset = 0) {
  function label(node: Node): string {
    return node.value ?? node.children?.map(label).join('') ?? ''
  }
  const headings: string[] = []
  function visit(node: Node) {
    if (node.type === 'heading') headings.push(label(node).slice(0, 100) || 'Untitled heading')
    else node.children?.forEach(visit)
  }
  visit(parser.parse(text))
  return { text, headings, offset, lines: text.split(/\r\n?|\n/).length - 1 }
}

export type Reader = {
  body: string
  discuss?: (text: string, line: number) => void
  notes: { id: number; line: number; name: string; text: string }[]
}

export default memo(function Document({ body, discuss, notes }: Reader) {
  const reader = useRef<HTMLDivElement>(null)
  const [selection, setSelection] = useState<{ text: string; line: number }>()
  const [heading, setHeading] = useState<number>()
  useEffect(() => {
    setSelection(undefined)
    function select() {
      const selection = window.getSelection()
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null
      if (!range || range.collapsed || !reader.current?.contains(range.commonAncestorContainer)) {
        setSelection(undefined)
        return
      }
      const start = range.startContainer
      const el = start instanceof HTMLElement ? start : start.parentElement
      const line = Number(el?.closest<HTMLElement>('[data-line]')?.dataset.line)
      const text = range.toString().trim()
      setSelection(line && text ? { text, line } : undefined)
    }
    document.addEventListener('selectionchange', select)
    return () => document.removeEventListener('selectionchange', select)
  }, [body])
  const [page, setPage] = useState(0)
  const first = useMemo(() => outline(section(body)), [body])
  const [rest, setRest] = useState<ReturnType<typeof outline>[]>([])
  useEffect(() => {
    setPage(0)
    setRest([])
    let offset = first.lines
    let start = first.text.length
    function next() {
      const part = section(body.slice(start))
      const page = outline(part, offset)
      offset += page.lines
      setRest(parts => [...parts, page])
      start += part.length
      if (start < body.length) timer = setTimeout(next, 0)
    }
    let timer: ReturnType<typeof setTimeout>
    if (start < body.length) timer = setTimeout(next, 0)
    return () => clearTimeout(timer)
  }, [body, first])
  const pages = [first, ...rest]
  const index = Math.min(page, pages.length - 1)
  const { text, offset } = pages[index]
  useEffect(() => {
    const el = reader.current!
    const target = heading === undefined ? null : el.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')[heading]
    el.scrollTop = target ? target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop : 0
  }, [index, heading, text])
  const content = useMemo(() => {
    const byLine = Object.groupBy(notes, n => n.line)
    function passages() {
      return (root: Root) => {
        root.children = root.children.flatMap(block => {
          if (block.type !== 'element' || !block.position) return [block]
          const line = offset + block.position.start.line
          block.properties.dataLine = line
          if (!byLine[line]) return [block]
          return [block, { type: 'element', tagName: 'section', properties: { dataNotes: line }, children: [] }]
        })
      }
    }
    return <Markdown skipHtml remarkPlugins={[gfm]} rehypePlugins={[passages]} components={{ ...components,
      section: ({ node }) => <section className="passage-notes">
        {byLine[Number(node?.properties.dataNotes)]?.map(note => <button key={note.id} onClick={() => {
          const reply = document.getElementById('reply-' + note.id)
          if (!reply) location.hash = 'reply-' + note.id
          reply?.focus({ preventScroll: true })
          reply?.scrollIntoView({ block: 'center' })
        }}><strong>{note.name}</strong><span>{note.text || 'View discussion'}</span></button>)}
      </section>
    }}>{text}</Markdown>
  }, [text, offset, notes])
  return <>
    <div className="reader-tools">
      {(pages.length > 1 || first.headings.length > 0) && <select aria-label="Document section"
        value={index + ':' + (heading ?? '')} onChange={e => {
          const [page, offset] = e.target.value.split(':')
          setPage(Number(page))
          setHeading(offset ? Number(offset) : undefined)
        }}>
        {pages.map(({ headings }, i) => <optgroup key={i} label={'Section ' + (i + 1)}>
          <option value={i + ':'}>{pages.length === 1 ? 'Contents' : 'Section ' + (i + 1) + ' of ' + pages.length}</option>
          {headings.map((name, j) => <option key={j} value={i + ':' + j}>{name}</option>)}
        </optgroup>)}
      </select>}
      {discuss && <button className="secondary" disabled={!selection} onMouseDown={e => e.preventDefault()}
        onClick={() => selection && discuss(selection.text, selection.line)}>{selection ? 'Discuss selection' : 'Select text to discuss'}</button>}
    </div>
    <div ref={reader} className="markdown" tabIndex={0}>{content}</div>
  </>
})
