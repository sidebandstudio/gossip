import { useMemo, useSyncExternalStore } from 'react'

const sending = new Set<string>()
const drafts = new Map<string, string>()
const prefix = 'gossip:draft:'

export function tabDrafts(member: number) {
  const own = (key: string) => key.startsWith(prefix + member + '/')
  const busy = [...sending].some(own)
  const temporary = [...drafts].some(([key, value]) => value && own(key))
  let stored: string[] = []
  try { stored = Object.keys(sessionStorage).filter(own) } catch {}
  return {
    busy, temporary, saved: stored.length > 0,
    clear() { for (const key of stored) sessionStorage.removeItem(key) }
  }
}

export function useDraft<T>(path: string, empty: T) {
  const key = prefix + path
  function subscribe(notify: () => void) {
    window.addEventListener(key, notify)
    return () => window.removeEventListener(key, notify)
  }
  const busy = useSyncExternalStore(subscribe, () => sending.has(key))
  function setBusy(value: boolean) {
    if (value) sending.add(key)
    else sending.delete(key)
    window.dispatchEvent(new Event(key))
  }
  function read() {
    try { return drafts.get(key) ?? sessionStorage.getItem(key) ?? '' }
    catch { return drafts.get(key) || '' }
  }
  const value = useSyncExternalStore(subscribe, read)
  const draft = useMemo<T>(() => {
    if (!value) return empty
    try { return JSON.parse(value) }
    catch { return empty }
  }, [value, empty])
  function change(next: T) {
    const value = next === empty ? '' : JSON.stringify(next)
    try {
      if (value) sessionStorage.setItem(key, value)
      else sessionStorage.removeItem(key)
      drafts.delete(key)
    } catch {
      // A quota failure must not resurrect the last successful save on reload.
      try { sessionStorage.removeItem(key) } catch {}
      drafts.set(key, value)
    }
    window.dispatchEvent(new Event(key))
  }
  function sent() {
    if (read() === value) change(empty)
  }
  return [draft, change, sent, busy, setBusy, drafts.has(key)] as const
}
