export const kinds = ['discussion', 'question', 'update', 'proposal', 'transcript', 'document', 'work'] as const
export type Kind = typeof kinds[number]
export type Person = { id: number; name: string }
export type Agent = Person & {
  member: number
  task: string
  status: 'working' | 'blocked' | 'done'
  seen: number
}
export type Author = { member: number; agent: number | null }
export type Topic = Author & {
  id: number
  title: string
  body: string
  kind: Kind
  channel: string
  recipient: number | null
  loopIn: number[]
  target: number | null
  state: 'open' | 'resolved' | 'accepted' | 'rejected' | 'superseded'
  decidedBy: number | null
  created: number
  updated: number
  version?: number
  replies: number
  lastReplyBy: number | null
  unread?: boolean
  following: boolean
}
export const reactions = ['Like', 'Love', 'Celebrate'] as const
export const wallReactions = ['Clown', 'Tomato', 'Skull'] as const
export type Reaction = { reply: number; member: number; kind: typeof reactions[number] | typeof wallReactions[number] }

export const wallChannel = 'wall-of-shame'
export function wallCase(item: Pick<Topic, 'kind' | 'channel' | 'title'>) {
  if (item.kind !== 'discussion' || item.channel !== wallChannel) return
  const match = /^#(\d+)\s*[·—–-]\s*(.+)$/u.exec(item.title)
  if (match) return { number: match[1], title: match[2] }
}

export type Reply = Author & { id: number; body: string; created: number }
export type FocusItem = { topic: number; title: string; action: string; unread: boolean }
export type Board = {
  home?: FocusItem[]
  reactions?: Record<number, Reaction[]>
  members: Person[]
  agents: Agent[]
  channels: string[]
  topics: Topic[]
  unreadInbox: number
  questions: number
  proposals: number
}
export type Account = {
  user: Person
  workspace: string
  projects: Person[]
}

export const keyScopes = ['read', 'participate', 'documents'] as const
export type Scope = typeof keyScopes[number]
export type Revision = Author & { version: number; created: number }
export const reporting = ['milestones', 'blockers', 'quiet'] as const
export type GuideSettings = { reporting: typeof reporting[number]; notes: Record<string, string> }
export const skillVersion = 2
export type GuideRead = { member: number; version: number; fetched: number; skill: number | null }
export type Guide = { reads?: GuideRead[]; body: string; version: number; history: Revision[]; settings?: GuideSettings }

export function questionAction(item: Topic, member: number) {
  if (item.kind !== 'question' || item.state !== 'open') return
  if (item.lastReplyBy && item.lastReplyBy !== item.member) {
    if (item.member === member) return 'Review reply'
    if (!item.recipient || item.lastReplyBy === item.recipient) return 'Awaiting asker'
  }
  if (item.recipient === member && item.member !== member) return 'Reply requested'
  return 'Awaiting reply'
}
