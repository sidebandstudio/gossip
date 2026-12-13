import { memo, useMemo, useState } from 'react'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'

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
    <Markdown skipHtml remarkPlugins={[gfm]} components={{
      img: ({ alt }) => <span>{alt}</span>,
      a: ({ href, children }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} rel="noreferrer" target="_blank">{children}</a> : <span>{children}</span>
    }}>{pages[index]}</Markdown>
  </div>
})
