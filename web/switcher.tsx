import { useEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDown, ArrowUp, Bot, CircleHelp, Command, CornerDownLeft, FileText, Hash, History, Lightbulb, Search, SquareKanban, Star, UserRound, Workflow, X, type LucideIcon } from 'lucide-react'
import { authorLabel, type Board } from '../model.ts'
import { request } from './account.tsx'
import { linkTitle, type LinkTarget } from './discussion.tsx'
import { Modal } from './modal.tsx'
import './switcher.css'

export type Shortcut = { Icon: LucideIcon; label: string; detail?: string; run: () => void }
const icons: Partial<Record<LinkTarget['kind'], LucideIcon>> = {
  workflow: Workflow, request: Workflow, document: FileText, work: SquareKanban, proposal: Lightbulb, question: CircleHelp
}
const words = (s: string) => s.toLowerCase().replace(/['’\s-]/g, '')

export function Switcher({ shortcut, base, search, change, board, member, channels, favorites, jump, ask, commands, pages }: {
  shortcut: RefObject<HTMLButtonElement | null>; base: string; search: string; change: (value: string, projectWide?: boolean) => void
  board?: Board; member: number; channels: string[]; favorites: string[]; jump: (target: LinkTarget | string) => void
  ask: (target: string) => void; commands: Shortcut[]; pages: Shortcut[]
}) {
  const [inline, setInline] = useState(false)
  const [query, setQuery] = useState<string>()
  const [result, setResult] = useState<{ query: string; items: LinkTarget[] }>()
  const [highlight, setHighlight] = useState(0)
  const field = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const palette = query !== undefined
  const active = palette || inline
  const text = (query ?? search).trim()
  const recent = result?.query === text ? result.items : []
  const filter = palette && /^[#@>]/.test(text) ? text[0] : text.startsWith('#') ? '#' : ''
  const term = text.slice(filter.length).trim().toLowerCase()
  const list = useRef<HTMLDivElement>(null)
  function open() {
    setInline(false)
    setQuery('')
    setHighlight(0)
  }
  function close() {
    setInline(false)
    setQuery(undefined)
    setHighlight(0)
  }
  useEffect(() => {
    const focus = (e: KeyboardEvent) => {
      if (e.isComposing || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return
      if (document.querySelector('dialog[open]') && !field.current) return
      e.preventDefault()
      if (field.current) field.current.select()
      else open()
    }
    window.addEventListener('keydown', focus)
    window.addEventListener('popstate', close)
    window.addEventListener('session-ended', close)
    return () => {
      window.removeEventListener('keydown', focus)
      window.removeEventListener('popstate', close)
      window.removeEventListener('session-ended', close)
    }
  }, [])

  useEffect(() => {
    if (!active) return setResult(undefined)
    if (filter || !board) return
    let current = true
    const timer = setTimeout(() => {
      request<LinkTarget[]>(base + '/links?forms=1&q=' + encodeURIComponent(text.slice(0, 140))).then(items => {
        if (current) setResult({ query: text, items })
      }).catch(() => {})
    }, text ? 160 : 0)
    return () => { current = false; clearTimeout(timer) }
  }, [active, filter, text, base, !!board])

  const groups: { name: string; items: Shortcut[] }[] = []
  function group(name: string, items: Shortcut[]) {
    if (items.length) groups.push({ name, items })
  }
  if (active && board) {
    if (palette && (!filter || filter === '>')) {
      const keyword = words(term)
      const match = (item: Shortcut) => words(item.label).includes(keyword)
      const matchingPages = text ? pages.filter(match) : pages.slice(0, 3)
      const openFirst = keyword && matchingPages.some(page => words(page.label).startsWith(keyword))
      if (openFirst) group('Go to', matchingPages)
      group('Quick actions', commands.filter(match).slice(0, text ? undefined : 3))
      if (!openFirst) group('Go to', matchingPages)
    }
    if (!filter || filter === '#') {
      group('Channels', channels.filter(room => room.includes(term)).slice(0, filter ? undefined : palette ? 3 : 5)
        .map(room => ({ label: room, Icon: favorites.includes(room) ? Star : Hash, run: () => jump(room) })))
    }
    if (palette && (filter === '@' || !filter && term)) {
      const match = ({ name }: { name: string }) => name.toLowerCase().includes(term)
      group('Ask a teammate', board.members.filter(m => m.id !== member && match(m))
        .map(m => ({ label: m.name, Icon: UserRound, detail: 'Person', run: () => ask('recipient:' + m.id) })))
      group('Ask an agent', board.agents.filter(a => a.status !== 'done' && match(a))
        .map(a => ({ label: a.name, Icon: Bot, detail: 'Agent · ' + board.members.find(m => m.id === a.member)!.name, run: () => ask('target:' + a.id) })))
    }
    if (!filter) group(text ? 'Threads and forms' : 'Recent activity', recent.filter(item => item.kind === 'workflow' || item.title !== 'Message')
      .slice(0, 5).map(item => ({
        label: linkTitle(item), Icon: item.kind !== 'workflow' && item.agent ? Bot : icons[item.kind] ?? History,
        detail: (item.kind === 'workflow' ? 'Form' : authorLabel(board, item)) + ' · #' + item.channel, run: () => jump(item)
      })))
    if (palette && term) group('Search', [{ Icon: Search, label: 'Search project for “' + text + '”', run: () => change(text, true) }])
  }
  const choices = groups.flatMap(g => g.items)
  const selected = highlight < choices.length ? highlight : 0
  function run(item: Shortcut) {
    close()
    input.current?.blur()
    item.run()
  }
  function type(value: string) {
    setHighlight(0)
    if (list.current) list.current.scrollTop = 0
    if (palette) setQuery(value)
    else { setInline(true); change(value) }
  }
  function keys(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape' && !palette) return close()
    if (!choices.length) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = (selected + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length
      setHighlight(next)
      document.getElementById('jump-' + next)?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'Enter') {
      e.preventDefault()
      run(choices[selected])
    }
  }
  let index = 0
  const results = !!choices.length && <div className="suggestions switcher" ref={list} id="jump-list" role="listbox" aria-label="Jump to">
    {groups.map(group => <div role="group" key={group.name} aria-label={group.name}>
      <small aria-hidden="true">{group.name}</small>
      {group.items.map(item => {
        const i = index++
        return <button key={i} id={'jump-' + i} role="option" tabIndex={-1} aria-selected={i === selected}
          onMouseDown={e => e.preventDefault()} onClick={() => run(item)}>
          <item.Icon/><span>{item.label}</span>{item.detail && <small>{item.detail}</small>}
          {palette && i === selected && <CornerDownLeft className="jump-enter"/>}
        </button>
      })}
    </div>)}
  </div>
  const combo = {
    role: 'combobox', 'aria-expanded': !!choices.length, 'aria-controls': choices.length ? 'jump-list' : undefined,
    'aria-autocomplete': 'list' as const, 'aria-activedescendant': choices.length ? 'jump-' + selected : undefined,
    onKeyDown: keys
  }
  return <>
    <div className="search" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setInline(false) }}>
      <Search/>
      <input ref={input} value={search} maxLength={160} aria-label="Search or jump to a channel, thread, document or form"
        placeholder="Search or jump…" {...!palette && combo} onFocus={() => { setHighlight(0); setInline(true) }} onChange={e => type(e.target.value)}/>
      {search && <button aria-label="Clear search" onClick={() => { change(''); input.current?.focus() }}><X/></button>}
      <button ref={shortcut} className="shortcut" aria-label="Open command palette" aria-keyshortcuts="Meta+k Control+k" onClick={open}>
        <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'} K</kbd><Command/>
      </button>
      {!palette && results}
    </div>
    {palette && createPortal(<Modal close={close}>
      <div className="palette">
        <h2 className="sr-only">Command palette</h2>
        <div className="palette-query"><Search/>
          <input ref={field} value={query} aria-label="Find a page, action or conversation" maxLength={160}
            {...combo} placeholder="Find a page, action or conversation…" onChange={e => type(e.target.value)}/>
        </div>
        <div className="palette-filters">
          {([['>', 'Actions'], ['#', 'Channels'], ['@', 'People & agents']] as const).map(([key, name]) =>
            <button key={key} aria-pressed={filter === key} type="button" onClick={() => {
              type((key === filter ? '' : key) + query.trimStart().slice(filter.length))
              field.current?.focus()
            }}><b>{key}</b>{name}</button>)}
        </div>
        {results || <p role="status">{board ? 'No teammates or active agents to ask yet.' : 'Loading workspace…'}</p>}
        <div className="palette-help" aria-hidden="true"><ArrowUp/><ArrowDown/> Navigate <CornerDownLeft/> Open <kbd>Esc</kbd> Close</div>
      </div>
    </Modal>, document.body)}
  </>
}
