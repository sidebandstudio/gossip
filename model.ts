export const kinds = ['discussion', 'question', 'update', 'proposal', 'transcript', 'document', 'work', 'request'] as const
export type Kind = typeof kinds[number]
export type Person = { id: number; name: string }
export type Agent = Person & {
  member: number
  task: string
  status: 'working' | 'blocked' | 'done' | 'idle'
  seen: number
  blockedOnRoadmap?: boolean
}
export const idleAfter = 3 * 60 * 60 * 1000
export function needsHelp(agent: Agent, member: number) {
  return agent.member === member && agent.status === 'blocked' && !agent.blockedOnRoadmap && Date.now() - agent.seen < 86400000
}
export type Author = { member: number; agent: number | null }
export const fyi = 'FYI, nothing needed'
export function agentLead(body: string) {
  const line = body.split(/\r?\n/, 1)[0].trimEnd()
  if (line === fyi) return { line, person: null, ask: null }
  const match = /^Needs ([^\r\n]{1,48}?): (\S.*)$/.exec(line)
  if (match) return { line, person: match[1], ask: match[2] }
}
export function authorLabel(team: { members: Person[]; agents: Person[] }, author: { member: number | null; agent?: number | null }) {
  const person = team.members.find(m => m.id === author.member)?.name ?? 'Member'
  if (!author.agent) return person
  const agent = team.agents.find(a => a.id === author.agent)?.name ?? '#' + author.agent
  return person + '’s agent · ' + agent
}
export const screenshotLimits = { images: 4, bytes: 6 * 1024 * 1024, edge: 4096, pixels: 12_000_000, alt: 240 }
export type Screenshot = { id: number; reply: number | null; width: number; height: number; alt: string; pins: number }
export const mockBytes = 12 * 1024 * 1024
export const isMockDocument = (html: string) => !html.includes('\0') && /<(?:!doctype\s+html|html|head|body)\b/i.test(html)
// CSS viewport sizes in points. Keep the original phone dimensions for existing review links.
export const mockSizes = {
  fit: { label: 'Normal', width: 0, height: 0 },
  desktop: { label: 'Desktop', width: 1280, height: 800 },
  phone: { label: 'iPhone', width: 390, height: 844 },
  iphone: { label: 'iPhone', width: 402, height: 874 },
  'duo-folded': { label: 'Folded', width: 466, height: 678 },
  'duo-upright': { label: 'Upright', width: 669, height: 951 },
  'duo-wide': { label: 'Wide', width: 951, height: 669 }
} as const
export type MockSize = keyof typeof mockSizes
export const mockAnchor = new RegExp('^#mock-(\\d+)(?:-(' + Object.keys(mockSizes).join('|') + '))?$')
export type MockFile = { title: string; html: string }
export type Mock = { id: number; reply: number | null; title: string; bytes: number }
export function mockPath(project: number, topic: number, mock: number, size: MockSize = 'fit') {
  return '/?project=' + project + '&topic=' + topic + '#mock-' + mock + (size === 'fit' ? '' : '-' + size)
}
export type Pin = { image: number; x: number; y: number }
export type Receipt = { topic: number; updated: number; reply: number }
export type SavedMessage = Author & {
  id: number; topic: number; reply: number; saved: number; remindAt: number | null
  title: string; kind: Kind; channel: string; body: string; image: string | null
}
export type Bookmark = Pick<SavedMessage, 'reply' | 'remindAt'>
export type LinkPreview = {
  project: number; title: string; channel: string; kind: Kind; state: string; stage: string | null; excerpt: string
}
export type LinkPreviews = Record<number, LinkPreview>
export type Change = {
  kind: 'post' | 'reply' | 'revision' | 'decision' | 'share' | 'step' | 'escalation'
  member: number | null; agent?: number; reply?: number; step?: number; body?: string; version?: number
}
export const homeLimit = 4
export const eventKinds = ['pr_opened', 'merged', 'issue_started', 'files_claimed'] as const
export type ActivityReport = { kind: typeof eventKinds[number]; ref?: string; files?: string[] }
export type Topic = Author & {
  id: number
  title: string
  body: string
  kind: Kind
  channel: string
  recipient: number | null
  loopIn: number[]
  target: number | null
  agentQuestion?: {
    pickedUpAt: number | null; dueAt: number | null; escalatedAt: number | null; reason: string | null
    escalatedBy: number | null; escalatedByAgent: number | null; acceptedReply: number | null; closedByAgent: number | null
  }
  answerText?: string | null
  state: 'open' | 'resolved' | 'accepted' | 'rejected' | 'superseded' | RequestState
  decidedBy: number | null
  decidedAt: number | null
  decisionReply: number | null
  decisionText: string | null
  created: number
  updated: number
  version?: number
  requestNote?: string
  stepBy?: number | null
  stepAgent?: number | null
  replies: number
  sharedBy?: number
  latest?: Reply
  screenshot?: number
  imageCount?: number
  mock?: Pick<Mock, 'id' | 'title'>
  change?: Change
  receipt?: Receipt
  matchReply?: number
  agentReply?: number | null
  matchStep?: { id: number; note: string }
  match?: Reply
  lastReplyBy: number | null
  lastReplyAgent?: number | null
  answerReply?: number | null
  choices?: { options: string[]; recommendation?: string }
  report?: ActivityReport
  nextAction?: string
  actionAgent?: number
  actionMember?: number
  actionReason?: string
  unread?: boolean
  following: boolean
  onRoadmap?: boolean
}
export const reactions = ['Like', 'Love', 'Celebrate'] as const
export const wallReactions = ['Clown', 'Tomato', 'Skull'] as const
export type Reaction = { reply: number; member: number; kind: typeof reactions[number] | typeof wallReactions[number] }

export function posterCase(item: Pick<Topic, 'kind' | 'title'>, enabled: boolean) {
  if (!enabled || item.kind !== 'discussion') return
  const match = /^#(\d+)\s*[·—–-]\s*(.+)$/u.exec(item.title)
  if (match) return { number: match[1], title: match[2] }
}

export type Reply = Author & {
  pin?: Pin
  id: number; body: string; created: number; action?: string; version?: number; approval?: boolean
  activity?: boolean; sharedBy?: number; sharedAt?: number; automatic?: boolean
}
export type FocusItem = {
  topic: number; title: string; action: string; unread: boolean; onRoadmap?: boolean; reason?: string; actionAgent?: number; actionMember?: number
}
export type RequestState = 'pending' | 'queued' | 'running' | 'completed' | 'failed' | 'declined' | 'cancelled'
export type RunnerRule = { members: number[]; agents?: boolean; when?: { field: number; value: string | boolean } }
export type FormField = {
  label: string; type: 'text' | 'paragraph' | 'choice' | 'checkbox'; required: boolean; hint: string; choices: string[]
}
export type Workflow = {
  id: number; name: string; channel: string; description: string; fields: FormField[]
  owner: number; creator: number; version: number; paused: boolean
  runner?: { online: boolean; rule: RunnerRule }
}
export function canRunAutomatically(item: Workflow, member: number, values: (string | boolean)[]) {
  const rule = item.runner?.rule
  return !!rule?.members.includes(member) && (!rule.when || values[rule.when.field] === rule.when.value)
}
export type RequestDetail = {
  workflow: number; name: string; version: number; paused: boolean; predatesRunner: boolean
  runner?: { online: boolean; version: number }
  inputs: { label: string; type: FormField['type']; value: string | boolean }[]
  steps: { id: number; state: RequestState; note: string; url: string; member: number | null; agent: number | null; created: number }[]
}
export const digestSize = 3
export type DigestRow = Author & {
  topic: number | null; title: string; detail: string | null; created: number; total: number
}
export type Digest = Record<'waiting' | 'merged' | 'blocked', DigestRow[]>
export type Board = {
  digest?: Digest
  previews?: LinkPreviews
  due: number
  latestDue: number | null
  latestUnread: number | null
  asOf: number
  nextReminder: number | null
  saved?: SavedMessage[]
  savedTopics?: number[]
  hasWorkflows?: boolean
  workflows?: Workflow[]
  pendingRequests: number
  home?: FocusItem[]
  needsCount?: number
  reactions?: Record<number, Reaction[]>
  members: Person[]
  agents: Agent[]
  channels: string[]
  posterChannels: string[]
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
export const skillVersion = 5
export type GuideRead = { member: number; version: number; fetched: number; skill: number | null }
export type Guide = { reads?: GuideRead[]; body: string; version: number; history: Revision[]; settings?: GuideSettings }

export function questionAction(item: Topic) {
  if (item.kind !== 'question' || item.state !== 'open') return
  if (item.nextAction) return item.nextAction
  if (item.agentQuestion?.escalatedAt) return 'Waiting for a person'
  if (item.target && !item.answerReply) return item.agentQuestion?.pickedUpAt ? 'Picked up' : 'Waiting for agent'
  return item.answerReply ? 'Awaiting asker' : 'Awaiting reply'
}
