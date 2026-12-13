import { memo, useEffect, useMemo, useState } from 'react'
import Markdown, { type Components } from 'react-markdown'
import { unified } from 'unified'
import parse from 'remark-parse'
import gfm from 'remark-gfm'

const components: Components = {
  img: ({ alt }) => <span>{alt}</span>,
  a: ({ href, children }) => href && /^https?:\/\//i.test(href)
    ? <a href={href} rel="noreferrer" target="_blank">{children}</a> : <span>{children}</span>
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

export const Post = memo(function Post({ body }: { body: string }) {
  return <div className="markdown post">
    <Markdown skipHtml remarkPlugins={[gfm, lineBreaks]} components={components}>{body}</Markdown>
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

export default memo(function Document({ body }: { body: string }) {
  const [page, setPage] = useState(0)
  const first = useMemo(() => section(body), [body])
  const [rest, setRest] = useState<string[]>([])
  useEffect(() => {
    setPage(0)
    setRest([])
    let start = first.length
    function next() {
      const part = section(body.slice(start))
      setRest(parts => [...parts, part])
      start += part.length
      if (start < body.length) timer = setTimeout(next, 0)
    }
    let timer: ReturnType<typeof setTimeout>
    if (start < body.length) timer = setTimeout(next, 0)
    return () => clearTimeout(timer)
  }, [body, first])
  const pages = [first, ...rest]
  const index = Math.min(page, pages.length - 1)
  const text = pages[index]
  const content = useMemo(() => <Markdown skipHtml remarkPlugins={[gfm]} components={components}>{text}</Markdown>, [text])
  return <div className="markdown">
    {pages.length > 1 && <select aria-label="Document section" value={index} onChange={e => setPage(Number(e.target.value))}>
      {pages.map((text, i) => <option key={i} value={i}>{i + 1} / {pages.length} · {text.match(/^#+ (.+)/m)?.[1] || text.slice(0, 60)}</option>)}
    </select>}
    {content}
  </div>
})
