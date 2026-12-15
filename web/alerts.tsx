import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { Bell } from 'lucide-react'
import type { Board } from '../model.ts'

export function AlertSettings({ name, value, project }: { name: string; value: string; project: string }) {
  const [permission, setPermission] = useState(window.Notification?.permission)
  const [asking, setAsking] = useState(false)
  const [failed, setFailed] = useState(false)
  async function allow() {
    setAsking(true)
    try { setPermission(await Notification.requestPermission()) }
    catch { setFailed(true) }
    setAsking(false)
  }
  return <div className="alert-settings">
    <b><Bell/>Browser alerts · {project}</b>
    {permission === 'granted' ? <label>Notify me about
      <select name={name} defaultValue={value}>
        <option value="">Nothing</option>
        <option value="catchup">New Inbox activity</option>
        <option value="reminders">Due reminders</option>
        <option value="both">Inbox activity and reminders</option>
      </select>
    </label> : permission === 'default' && !failed ?
      <button className="secondary" type="button" disabled={asking} onClick={allow}>Allow browser alerts</button> :
      <p>{permission === 'denied' ? 'Alerts are blocked in site settings.' : 'This browser can’t show alerts.'} You can still catch up in Inbox.</p>}
    {(permission === 'granted' || permission === 'default' && !failed) &&
      <p>While this project is open in the background. Message text and names stay private.</p>}
  </div>
}

type Destination = 'catchup' | 'reminders'
export function useAlert(board: Board | undefined, key: string, mode: string, view: Destination, open: (view: Destination) => void) {
  const enabled = mode === 'both' || mode === view
  const asOf = board?.asOf
  const time = view === 'catchup' ? board?.latestUnread : board?.latestDue
  const previous = useRef(0)
  const follow = useEffectEvent(open)
  useEffect(() => {
    if (!enabled || !time || !previous.current || time <= previous.current || window.Notification?.permission !== 'granted') return
    const tag = key + ':' + view
    let alert: Notification | undefined
    let cancelled = false
    const deliver = () => {
      if (cancelled || Notification.permission !== 'granted') return
      try {
        if (Number(localStorage.getItem(tag)) >= time) return
        localStorage.setItem(tag, String(time))
        if (!document.hidden && document.hasFocus()) return
        const body = view === 'catchup' ? 'New activity in your inbox.' : 'You have a reminder due.'
        alert = new Notification('Gossip', { body, tag })
        alert.onclick = () => {
          alert?.close()
          window.focus()
          if (!document.querySelector('dialog[open]')) follow(view)
        }
      } catch { /* Some browsers expose permission but require a service worker to display alerts. */ }
    }
    // A focused tab can consume the event immediately. Other tabs may see stale storage
    // even after a lock changes hands, so skip contenders while the write propagates.
    const settle = 350
    const timer = setTimeout(() => {
      if (!navigator.locks) return deliver()
      void navigator.locks.request(tag + ':' + time, { ifAvailable: true }, async lock => {
        if (!lock) return
        deliver()
        await new Promise(resolve => setTimeout(resolve, settle))
      }).catch(() => {})
    }, document.hidden || !document.hasFocus() ? settle : 0)
    return () => {
      cancelled = true
      clearTimeout(timer)
      alert?.close()
    }
  }, [key, time, enabled, view])

  // Compare to the preceding server snapshot so startup, read receipts and old threads stay quiet.
  useEffect(() => { if (asOf) previous.current = asOf }, [asOf])
}
