export const kinds = ['discussion', 'question', 'update', 'proposal', 'transcript', 'document'] as const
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
}
export type Reply = Author & { id: number; body: string; created: number }
export type Board = {
  members: Person[]
  agents: Agent[]
  channels: string[]
  topics: Topic[]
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
