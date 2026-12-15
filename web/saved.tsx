import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlarmClock, BellRing, Bookmark, BookmarkCheck, Bot, Check, Clock3, Moon, Sunrise } from 'lucide-react'
import type { Board } from '../model.ts'
import { PostPreview } from './documents.tsx'
import { Modal } from './modal.tsx'
import { request } from './account.tsx'
import './saved.css'

export function useReminders(board: Board | undefined, refresh: () => void) {
  const next = board?.nextReminder
  const asOf = board?.asOf
  useEffect(() => {
    window.addEventListener('bookmarks', refresh)
    return () => window.removeEventListener('bookmarks', refresh)
  }, [refresh])
  useEffect(() => {
    if (!next || !asOf) return
    const delay = next - asOf
    const timer = setTimeout(refresh, Math.min(delay + 50, 2147483647))
    return () => clearTimeout(timer)
  }, [next, asOf, refresh])
}

const date = (value: number) => new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

function Reminder({ time, close, save, busy, error }: {
  time?: number | null; close: () => void; save: (when: number | null) => void; busy: boolean; error: string
}) {
  const now = new Date()
  const morning = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9).getTime()
  const options = [
    { Icon: Clock3, label: 'In an hour', when: now.getTime() + 3600000 },
    { Icon: Sunrise, label: 'Tomorrow morning', when: morning(1) },
    { Icon: Moon, label: 'Next Monday', when: morning(8 - (now.getDay() || 7)) }
  ]
  return createPortal(<Modal close={close}>
    <h2>{time ? 'Change reminder' : 'Remind me'}</h2>
    <p>Only you can see this reminder. When it’s due, it appears on Home and in your inbox.</p>
    <form className="reminder" onSubmit={e => {
      e.preventDefault()
      save(new Date(String(new FormData(e.currentTarget).get('time'))).getTime())
    }}>
      <fieldset disabled={busy}>
        {options.map(({ Icon, label, when }) => <button type="button" key={label} onClick={() => save(when)}>
          <Icon/>{label}<small className="push">{date(when)}</small></button>)}
        <label>Choose a date and time<input type="datetime-local" name="time" required/></label>
        {error && <small className="error" role="alert">{error}</small>}
        <div className="inline">
          {time && <button type="button" onClick={() => save(null)}>Remove reminder</button>}
          <button className="primary push" type="submit">Set reminder</button>
        </div>
      </fieldset>
    </form>
  </Modal>, document.body)
}

export function SaveButtons({ base, topic, reply = 0, time, quick, due }: {
  base: string; topic: number; reply?: number; time?: number | null; quick?: boolean; due?: boolean
}) {
  const [picker, setPicker] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const saved = time !== undefined
  const action = saved ? 'Remove from Saved' : 'Save for later'
  async function save(active: boolean, remindAt?: number | null) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await request(base + '/saved', { topic, reply, active, remindAt })
      setPicker(false)
      window.dispatchEvent(new Event('bookmarks'))
    } catch (e) { setError((e as Error).message) }
    finally { setBusy(false) }
  }
  return <>
    <button type="button" disabled={busy} className="save-toggle" title={action} aria-label={action} aria-pressed={saved}
      onClick={() => save(!saved)}>{saved ? <BookmarkCheck/> : <Bookmark/>}</button>
    {!quick && <button type="button" disabled={busy} title={time ? 'Reminder · ' + date(time) : 'Remind me'}
      aria-label={due ? 'Snooze reminder' : time ? 'Change reminder' : 'Remind me'} aria-haspopup="dialog"
      onClick={() => { setError(''); setPicker(true) }}>{time ? <BellRing/> : <AlarmClock/>}{due && 'Snooze'}</button>}
    {due && <button type="button" disabled={busy} onClick={() => save(true, null)}><Check/>Done</button>}
    {picker ? <Reminder busy={busy} error={error} time={time} close={() => { setPicker(false); setError('') }}
      save={value => save(true, value)}/> : error && <small className="error" role="alert">{error}</small>}
  </>
}

export function Saved({ board, base, due, toggle, open, first, search }: {
  board: Board; base: string; due: boolean; toggle: () => void; open: (id: number, reply: number) => void; first: boolean; search: string
}) {
  return <section className="bookmarks" aria-label="Saved messages">
    <div className="inline">
      <small>Only visible to you</small>
      {(due || !!board.due) && <button className="push" aria-pressed={due} onClick={toggle}>
        <BellRing/>{due ? 'Show all saved' : 'Due now · ' + board.due}</button>}
    </div>
    {!board.saved?.length && <div className="empty">
      <Bookmark/><h2>{search ? 'No matching saves' : !first ? 'No older saves' : due ? 'No reminders due' : 'Save something for later'}</h2>
      {first && !search && <p>Use the bookmark on a message to keep it here. The clock adds a personal reminder.</p>}
    </div>}
    {board.saved?.map(item => {
      const author = item.agent ? board.agents.find(a => a.id === item.agent) : board.members.find(m => m.id === item.member)
      const ready = !!item.remindAt && item.remindAt <= board.asOf
      const message = item.kind === 'discussion' && item.title === 'Message'
      return <div className="saved-message" key={item.id}>
        <button onClick={() => open(item.topic, item.reply)}>
          <span className="saved-meta">
            {item.agent && <Bot aria-label="Agent"/>}
            <strong>{author?.name}</strong> {item.reply ? 'replied in' : 'in'} #{item.channel}
          </span>
          {!message && <b>{item.title}</b>}
          {item.body && <span className="catch-preview"><PostPreview body={item.body}/></span>}
          {item.image !== null && <small>Screenshot{item.image && ' · ' + item.image}</small>}
        </button>
        <div className="saved-tools">
          <small className={ready ? 'due' : ''}>{item.remindAt ?
            <><BellRing/>{ready ? 'Due' : 'Reminder'} · {date(item.remindAt)}</> : 'Saved ' + date(item.saved)}</small>
          <SaveButtons base={base} topic={item.topic} reply={item.reply} time={item.remindAt} due={ready}/>
        </div>
      </div>
    })}
  </section>
}
