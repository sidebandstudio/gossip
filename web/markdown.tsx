import { memo, useMemo, useState } from 'react'
import Markdown, { type Components } from 'react-markdown'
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

export default memo(function Document({ body }: { body: string }) {
  const [page, setPage] = useState(0)
  const pages = useMemo(() => {
    if (body.length <= 30000) return [body]
    const parts: string[] = []
    for (let start = 0; start < body.length;) {
      let end = start + 30000
      if (end < body.length) {
        const heading = body.lastIndexOf('\n## ', end)
        const line = body.lastIndexOf('\n', end)
        if (heading > start + 5000) end = heading + 1
        else if (line > start) end = line + 1
      }
      parts.push(body.slice(start, end))
      start = end
    }
    return parts
  }, [body])
  const index = Math.min(page, pages.length - 1)
  return <div className="markdown">
    {pages.length > 1 && <select aria-label="Document section" value={index} onChange={e => setPage(Number(e.target.value))}>
      {pages.map((text, i) => <option key={i} value={i}>{i + 1} / {pages.length} · {text.match(/^#+ (.+)/m)?.[1] || text.slice(0, 60)}</option>)}
    </select>}
    <Markdown skipHtml remarkPlugins={[gfm]} components={components}>{pages[index]}</Markdown>
  </div>
})
