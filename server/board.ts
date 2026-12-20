import { indexLinks } from './links.ts'
import { guide, latest, markdown } from './documents.ts'
import { z } from 'zod'
import { agentLead, digestSize, fyi, homeLimit, idleAfter, kinds, type Agent, type Author, type Digest, type Reply, type Topic } from '../model.ts'
import { db, events, id, Problem, transaction } from './db.ts'
import { attach, images, pin, screenshots } from './screenshots.ts'
import { attachMock, mockFile, mocks } from './mocks.ts'
import { questionTurn, scheduleEscalation } from './agent-questions.ts'

const message = z.string().trim().min(1).max(8000)
export const channel = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'Use lowercase letters, numbers and dashes.')
const loopIn = z.array(id).max(32).optional()
export const post = z.object({
  kind: z.enum(kinds).exclude(['request']).refine(k => k !== 'work', 'Work items live on the board. Use New work item in Board, or track over MCP.'),
  channel: channel.default('general'),
  title: z.string().trim().min(1).max(140),
  body: z.string().default(''),
  recipient: id.optional(),
  target: id.optional(), loopIn,
  escalateAfterMinutes: z.int().min(5).max(10080).optional(),
  options: z.array(z.string().trim().min(1).max(90)).min(2).max(6).optional(),
  recommendation: z.string().trim().min(1).max(90).optional()
})
export const reply = z.object({ topic: id, body: message, loopIn })
export const webPost = post.extend({ images, mock: mockFile.optional() })
type Publication = z.infer<typeof webPost> & { report?: Topic['report']; fyi?: boolean }
export const webReply = reply.extend({ body: z.string().trim().max(8000).default(''), images, pin, answer: z.boolean().optional(), mock: mockFile.optional() })
  .refine(r => !!r.body || (!r.pin && (!!r.images?.length || !!r.mock)), 'Write a reply or attach a screenshot or mock. Pins need a comment.')
export const status = z.enum(['working', 'blocked', 'done'])
export const filters = z.object({
  q: z.string().trim().max(160).default(''),
  channel: channel.optional(),
  view: z.enum(['home', 'digest', 'all', 'discussion', 'activity', 'questions', 'decisions', 'inbox', 'catchup', 'needs', 'open', 'pending', 'documents', 'workflows']).default('all'),
  requests: z.enum(['all', 'mine', 'review', 'pending']).default('all'),
  before: z.string().regex(/^\d{1,16}:\d{1,16}$/).optional(),
  offset: z.coerce.number().int().min(0).default(0)
})

export function directory(project: number) {
  const members = db.prepare('SELECT id, name FROM members').all()
  const channels = db.prepare('SELECT name FROM channels WHERE project = ? ORDER BY name').all(project).map(r => r.name)
  const agents = db.prepare(`SELECT a.id, a.name, a.task, a.seen, k.member,
      CASE WHEN a.status='working' AND a.seen<=? THEN 'idle' ELSE a.status END AS status,
      CASE WHEN a.status='blocked' THEN EXISTS(SELECT 1 FROM handoffs WHERE claimant=a.id AND blocker IS NOT NULL) END AS blockedOnRoadmap
    FROM agents a JOIN keys k ON a.key = k.id WHERE k.project = ? ORDER BY a.seen DESC, a.id DESC`)
    .all(Date.now() - idleAfter, project).map(({ blockedOnRoadmap, ...agent }) => ({ ...agent, ...(blockedOnRoadmap && { blockedOnRoadmap: true }) })) as Agent[]
  const posterChannels = db.prepare('SELECT channel FROM poster_channels WHERE project=? ORDER BY channel').all(project).map(c => c.channel)
  return { members, channels, posterChannels, agents }
}

export function checkIn(project: number, key: number, input: {
  agent?: number; name?: string; task: string; status: z.infer<typeof status>; quiet?: boolean; resume?: boolean
}) {
  const { task, status } = input
  const { row, milestone } = transaction(() => {
    let agent = input.agent
    const name = input.name ?? (agent && db.prepare('SELECT name FROM agents WHERE id=? AND key=?').get(agent, key)?.name)
    if (!name) throw new Problem('Use a name to check in or pass your agent ID to change your task.')
    if (!agent && input.resume) {
      const matches = db.prepare("SELECT id FROM agents WHERE key=? AND name=? AND status!='done' LIMIT 2").all(key, name)
      if (matches.length > 1) throw new Problem('Multiple active agents share that name. Use directory and pass an explicit agent ID.')
      if (matches.length) agent = Number(matches[0].id)
    }
    const now = Date.now()
    const previous = agent && db.prepare('SELECT status, task FROM agents WHERE id=? AND key=?').get(agent, key)
    const row = agent
      ? db.prepare('UPDATE agents SET name=?, task=?, status=?, seen=? WHERE id=? AND key=? RETURNING id')
          .get(name, task, status, now, agent, key)
      : db.prepare('INSERT INTO agents(key,name,task,status,seen) VALUES (?,?,?,?,?) RETURNING id')
          .get(key, name, task, status, now)
    if (!row) throw new Problem('Unknown agent for this key.')
    const changed = !previous || previous.status !== status || previous.task !== task
    if (changed) {
      db.prepare('INSERT INTO check_ins(agent,task,status,created) VALUES (?,?,?,?)').run(row.id, task, status, now)
      db.prepare('DELETE FROM check_ins WHERE agent=? AND id < (SELECT id FROM check_ins WHERE agent=? ORDER BY id DESC LIMIT 1 OFFSET 39)')
        .run(row.id, row.id)
    }
    const reporting = status === 'working' || input.quiet ? 'quiet' : guide(project).settings.reporting
    if (changed && (reporting === 'milestones' || (reporting === 'blockers' && status === 'blocked'))) {
      const author = identify(key, Number(row.id))
      const { topic } = insertTopic(project, author, {
        channel: 'general', kind: 'update', title: name + (status === 'done' ? ' finished' : ' is blocked'), body: task
      })
      return { row, milestone: { topic, member: author.member } }
    }
    return { row }
  })
  events.emit('change', project)
  if (milestone) events.emit('channel', project, 'general', milestone.member, milestone.topic)
  return row
}

export function identify(key: number, agent: number) {
  const row = db.prepare(`SELECT k.member FROM agents a JOIN keys k ON k.id=a.key WHERE a.id=? AND a.key=?`).get(agent, key)
  if (!row) throw new Problem('Use check_in to register this thread first.')
  return { member: Number(row.member), agent }
}

function copyToInbox(topic: number, members?: number[], reply?: number) {
  if (!members?.length) return
  const copy = db.prepare(`INSERT OR REPLACE INTO inbox_copies(topic,member,reply)
    SELECT ?,id,? FROM members WHERE id=?`)
  for (const member of new Set(members)) {
    if (!copy.run(topic, reply ?? null, member).changes) throw new Problem('Unknown inbox member.')
  }
}

// A person's agents and other participants cannot take their turn.
const answered = `(turn.id IS NOT NULL AND CASE WHEN t.target IS NOT NULL THEN turn.agent IS t.target
  ELSE turn.member IS t.recipient OR turn.member!=t.member END)`
const humanTurn = `(t.recipient=:member AND (aq.escalatedAt IS NOT NULL OR
  (t.target IS NULL AND (t.member!=:member OR t.agent IS NOT NULL))) AND NOT ${answered})`
const direct = `(NOT t.fyi AND t.state='open' AND (
  (t.kind='question' AND ${humanTurn})
  OR (t.kind='proposal' AND (t.recipient=:member OR (t.recipient IS NULL AND cc.topic IS NOT NULL)))))`
const nextAction = `CASE
  WHEN t.fyi THEN NULL
  WHEN w.owner=:member AND h.blocker IS NOT NULL THEN 'Agent blocked'
  WHEN w.owner=:member AND w.status='review' THEN CASE WHEN h.topic IS NOT NULL THEN 'Confirm release' ELSE 'Review work' END
  WHEN t.kind='request' AND t.state='pending' AND t.recipient=:member THEN 'Review request'
  WHEN t.kind='proposal' AND t.state='open' AND (t.recipient=:member OR (t.recipient IS NULL AND (cc.topic IS NOT NULL OR (t.member=:member AND t.agent IS NOT NULL)))) THEN 'Review proposal'
  WHEN t.kind='question' AND t.state='open' THEN CASE
    WHEN t.agent IS NULL AND t.member=:member AND ${answered} THEN 'Review reply'
    WHEN ${humanTurn} THEN 'Reply requested' END
  END`
const actionAgent = `CASE WHEN t.kind='question' AND t.agent IS NULL AND t.member=:member THEN turn.agent
  WHEN h.claimant IS NOT NULL THEN h.claimant ELSE t.agent END`
const actionMember = `CASE WHEN t.kind='question' AND t.agent IS NULL AND t.member=:member THEN turn.member ELSE t.member END`
const work = 'LEFT JOIN work_items w ON w.topic=t.id LEFT JOIN handoffs h ON h.topic=t.id'
const fields = `t.id, t.kind, t.channel, t.member, t.agent, t.state, t.recipient, ${nextAction} AS nextAction,
  t.target, t.created, t.decidedBy, t.decidedAt, t.decisionReply,
  CASE WHEN t.target IS NOT NULL THEN json_object('pickedUpAt',aq.pickedUpAt,'dueAt',aq.dueAt,
    'escalatedAt',aq.escalatedAt,'reason',aq.reason,'escalatedBy',aq.escalatedBy,'escalatedByAgent',aq.escalatedByAgent,
    'acceptedReply',aq.acceptedReply,'closedByAgent',aq.closedByAgent) END AS agentQuestion,
  (SELECT substr(body,1,240) FROM replies WHERE id=t.decisionReply) AS decisionText,
  (SELECT choices FROM topic_choices WHERE topic=t.id) AS choices,
  (SELECT report FROM activity_reports WHERE topic=t.id) AS report,
  (SELECT member FROM discussion_shares WHERE topic=t.id AND reply=0) AS sharedBy,
  (SELECT json_group_array(member) FROM inbox_copies WHERE topic=t.id) AS loopIn,
  tail.member AS lastReplyBy, tail.agent AS lastReplyAgent, seen.following,
  coalesce(t.decisionReply,aq.acceptedReply,CASE WHEN ${answered} THEN turn.id END) AS answerReply,
  CASE WHEN aq.acceptedReply IS NOT NULL THEN (SELECT substr(body,1,240) FROM replies WHERE id=aq.acceptedReply)
    WHEN turn.agent=t.target THEN substr(turn.body,1,240) END AS answerText,
  CASE WHEN tail.agent IS NOT NULL AND t.kind='question' AND tail.agent IS NOT t.target THEN tail.id END AS agentReply,
  (SELECT count(*) FROM replies WHERE topic=t.id) AS replies`

// Progress must neither create an unread badge nor clear a teammate's reply.
// Select IDs from the view, since directly left joining it materializes every project's history.
const activity = `LEFT JOIN thread_reads seen ON seen.topic=t.id AND seen.member=:member
  LEFT JOIN agent_receipts aq ON aq.topic=t.id
  LEFT JOIN replies tail ON tail.id=(SELECT max(id) FROM replies WHERE topic=t.id)
  ${questionTurn}
  LEFT JOIN inbox_copies cc ON cc.topic=t.id AND cc.member=:member AND cc.dismissed=0
  LEFT JOIN discussion_shares shared ON shared.rowid=(SELECT rowid FROM discussion_shares WHERE topic=t.id ORDER BY created DESC LIMIT 1)
  LEFT JOIN replies last ON last.id=(SELECT r.id FROM thread_replies r WHERE r.topic=t.id AND (
    r.activity=0 OR r.id=cc.reply OR r.action IN ('block','review') OR
    (r.agent IS NULL AND r.action IN ('edit','link','unlink','ship','recall')) OR
    r.agentResponse=1
  ) ORDER BY r.id DESC LIMIT 1)
  LEFT JOIN handoff_events event ON event.reply=last.id
  LEFT JOIN request_steps step ON step.id=(SELECT id FROM request_steps WHERE t.kind='request' AND topic=t.id
    AND (member IS NOT NULL OR state!='running') ORDER BY id DESC LIMIT 1)
  LEFT JOIN revisions doc ON doc.rowid=(SELECT rowid FROM revisions WHERE t.kind='document'
    AND project=t.project AND topic=t.id ORDER BY version DESC LIMIT 1)`
const inbox = `(seen.following=1 OR (t.decisionReply IS NOT NULL AND t.member=:member)
  OR (t.kind='proposal' AND t.state='open' AND t.recipient=:member) OR (t.kind='question' AND t.state='open' AND
  (t.recipient=:member OR (t.member=:member AND (last.member!=t.member OR last.agent=t.target)))) OR cc.topic IS NOT NULL)`
const changed = `max(t.created,coalesce(last.created,0),coalesce(shared.created,0),coalesce(step.created,0),
  coalesce(doc.created,0),coalesce(t.decidedAt,0),coalesce(aq.escalatedAt,0))`
type Reader = { client: number; reader: number }
const unread = `(NOT t.fyi AND (seen.updated IS NULL OR seen.updated<${changed} OR seen.reply<last.id) AND
  (:client IS NULL OR NOT EXISTS(SELECT 1 FROM mcp_reads mr WHERE mr.topic=t.id AND mr.key=:client AND mr.agent=:reader
    AND mr.updated>=${changed} AND mr.reply>=coalesce(last.id,0))) AND
  CASE WHEN aq.escalatedAt=${changed} THEN t.recipient=:member
    WHEN t.target IS NOT NULL AND aq.escalatedAt IS NULL AND t.recipient=:member AND t.member!=:member AND cc.topic IS NULL AND seen.following IS NOT 1 THEN 0
    WHEN shared.created=${changed} THEN shared.member!=:member
    WHEN step.created=${changed} THEN step.member IS NOT :member
    WHEN doc.created=${changed} THEN doc.member!=:member
    WHEN last.created=${changed} THEN CASE
      WHEN last.agent IS NOT NULL AND (last.id=cc.reply OR event.action IN ('block','review') OR
        (last.agent=t.target AND t.agent IS NULL AND t.member=:member)) THEN 1
      WHEN last.agent IS NOT NULL AND t.agent IS NOT NULL AND t.kind='question' THEN 0
      ELSE last.member!=:member END
    WHEN t.decidedBy IS NOT NULL THEN t.decidedBy!=:member
    WHEN t.agent IS NOT NULL THEN cc.topic IS NOT NULL OR (t.recipient=:member AND t.target IS NULL)
    ELSE t.member!=:member END)`

// Mirror the unread event, even when a newer progress note is the final reply.
const change = `CASE
  WHEN aq.escalatedAt=${changed} THEN json_object('kind','escalation','member',aq.escalatedBy,'agent',aq.escalatedByAgent,'body',aq.reason)
  WHEN shared.created=${changed} THEN json_object('kind','share','member',shared.member,'reply',shared.reply,
    'body',(SELECT substr(body,1,240) FROM replies WHERE id=shared.reply))
  WHEN step.created=${changed} THEN json_object('kind','step','member',step.member,'agent',step.agent,'step',step.id,'body',substr(step.note,1,240))
  WHEN doc.created=${changed} THEN json_object('kind','revision','member',doc.member,'agent',doc.agent,'version',doc.version)
  WHEN last.created=${changed} THEN json_object('kind','reply','member',last.member,'agent',last.agent,'reply',last.id,'body',substr(last.body,1,240))
  WHEN t.decidedBy IS NOT NULL THEN json_object('kind','decision','member',t.decidedBy)
  ELSE json_object('kind','post','member',t.member,'agent',t.agent) END`

export function home(project: number, member: number, query: z.infer<typeof filters>, reader?: Reader) {
  if (query.q || query.channel || query.before || query.offset || !['all','discussion'].includes(query.view)) return {}
  const needs = db.prepare(`SELECT t.id AS topic, CASE WHEN t.kind='request' THEN t.title || ' #' || t.id
      ELSE coalesce(h.title,t.title) END AS title, h.topic IS NOT NULL AS onRoadmap, coalesce(aq.reason,h.blocker) AS reason,
      ${unread} AS unread, ${nextAction} AS nextAction, ${actionAgent} AS actionAgent, ${actionMember} AS actionMember, count(*) OVER() AS total
    FROM topics t ${work} ${activity} WHERE t.project=? AND nextAction IS NOT NULL
    ORDER BY h.blocker IS NOT NULL DESC, ${changed} DESC,t.id DESC LIMIT ?`).all({ member, ...reader }, project, homeLimit)
  const requests = db.prepare(`SELECT t.id AS topic,t.title || ' #' || t.id AS title,${unread} AS unread,
    CASE t.state WHEN 'queued' THEN 'Queued' ELSE 'In progress' END AS action
    FROM topics t ${activity} WHERE t.project=? AND t.kind='request' AND t.recipient=:member
    AND t.state IN ('queued','running') ORDER BY t.updated DESC,t.id DESC LIMIT 3`).all({ member, ...reader }, project)
  const assigned = db.prepare(`SELECT t.id AS topic,w.title, w.stage IS NOT NULL AS onRoadmap, ${unread} AS unread,
      CASE WHEN w.stage='ready' THEN 'Ready for pickup' ELSE 'Assigned · ' || w.status END AS action
    FROM topics t JOIN work_state w ON w.topic=t.id ${activity}
    WHERE t.project=? AND w.owner=:member AND w.status IN ('planned','active') AND w.blocker IS NULL
    ORDER BY t.updated DESC,t.id DESC LIMIT 3`).all({ member, ...reader }, project)
  const decisions = db.prepare(`SELECT t.id AS topic,t.title, ${unread} AS unread,
    CASE WHEN t.decisionReply IS NOT NULL THEN 'Decided' ELSE 'Accepted' END AS action
    FROM topics t ${activity} WHERE t.project=? AND ((t.kind='proposal' AND t.state='accepted') OR t.decisionReply IS NOT NULL)
    ORDER BY t.decidedAt DESC,t.id DESC LIMIT 2`).all({ member, ...reader }, project)
  const home = [...needs, ...requests, ...assigned, ...decisions].map(({ topic, title, nextAction, action, reason, actionAgent, actionMember, onRoadmap, unread }) =>
    ({ topic, title, action: nextAction ?? action, ...(reason && { reason }), ...(actionAgent ? { actionAgent } : actionMember && { actionMember }),
      ...(onRoadmap && { onRoadmap: true }), unread: !!unread }))
  return { home, needsCount: Number(needs[0]?.total ?? 0) }
}

export function unreadInbox(project: number, member: number) {
  return db.prepare(`SELECT count(*) AS unreadInbox,max(${changed}) AS latestUnread FROM topics t ${activity}
    WHERE t.project=? AND ${inbox} AND ${unread}`).get({ member }, project)
}

const offset = z.coerce.number().int().min(0).default(0)
export const digestOffsets = z.object({ waiting: offset, merged: offset, blocked: offset })
export function digest(project: number, member: number, now: number, skip: z.infer<typeof digestOffsets>): Digest {
  const since = now - 86400000
  const waiting = db.prepare(`SELECT t.id AS topic,t.title,t.member,t.agent,t.created,'#' || t.channel AS detail,count(*) OVER() AS total
    FROM topics t ${activity} WHERE t.project=? AND ${direct}
    ORDER BY t.updated DESC,t.id DESC LIMIT ? OFFSET ?`).all({ member }, project, digestSize, skip.waiting)
  const merged = db.prepare(`SELECT t.id AS topic,t.title,t.member,t.agent,t.created,json_extract(r.report,'$.ref') AS detail,
      count(*) OVER() AS total
    FROM activity_reports r JOIN topics t ON t.id=r.topic
    WHERE t.project=? AND t.created>? AND t.created<=? AND json_extract(r.report,'$.kind')='merged'
    GROUP BY coalesce(detail,t.id) HAVING t.id=max(t.id)
    ORDER BY t.created DESC,t.id DESC LIMIT ? OFFSET ?`).all(project, since, now, digestSize, skip.merged)
  const blocked = db.prepare(`SELECT *,count(*) OVER() AS total FROM (
      SELECT topic,title,coalesce(owner,member) AS member,claimant AS agent,updated AS created,substr(blocker,1,120) AS detail
      FROM work_state WHERE project=? AND blocker IS NOT NULL AND status!='done'
      UNION ALL
      SELECT NULL,a.task,k.member,a.id,a.seen,NULL FROM agents a JOIN keys k ON k.id=a.key
      WHERE k.project=? AND a.status='blocked' AND a.seen>? AND NOT EXISTS (
        SELECT 1 FROM handoffs WHERE claimant=a.id AND blocker IS NOT NULL)
    ) ORDER BY member=? DESC,created DESC,topic DESC,agent DESC LIMIT ? OFFSET ?`)
    .all(project, project, since, member, digestSize, skip.blocked)
  return { waiting, merged, blocked } as Digest
}

const content = `CASE WHEN t.kind='document' THEN (SELECT body FROM revisions
  WHERE project=t.project AND topic=t.id ORDER BY version DESC LIMIT 1) ELSE t.body END`

// Poster pages need the same full discussion and reactions even past the first page.
export function hasPosters(project: number, channel: string) {
  return !!db.prepare('SELECT 1 FROM poster_channels WHERE project=? AND channel=?').get(project, channel)
}

export function fullChannelPage(project: number, query: z.infer<typeof filters>) {
  return query.channel && ['all','discussion'].includes(query.view) && !query.q && (!query.before || hasPosters(project, query.channel))
}

export function topics(project: number, member: number, query: z.infer<typeof filters>, limit = 40, reader?: Reader) {
  const where = ['t.project = ?']
  const values: (number | string)[] = [project]
  const discussion = query.view === 'discussion' && !query.q
  const timeline = query.view === 'activity' && !query.q
  const needs = query.view === 'needs'
  const catching = query.view === 'catchup'
  const personal = needs || catching || query.view === 'inbox'
  if (query.view === 'home') where.push(direct)
  if (needs) where.push('nextAction IS NOT NULL')
  const request = timeline ? `LEFT JOIN request_steps progress ON progress.id=(SELECT id FROM request_steps
    WHERE t.kind='request' AND topic=t.id ORDER BY id DESC LIMIT 1)` : ''
  if (discussion) where.push('(t.agent IS NULL OR shared.topic IS NOT NULL OR recent.id IS NOT NULL)')
  if (timeline) where.push("(t.agent IS NOT NULL OR recent.id IS NOT NULL OR (progress.id IS NOT NULL AND progress.state!='pending'))")
  if (query.channel) {
    where.push('t.channel = ?')
    values.push(query.channel)
  }
  if (query.view === 'workflows') {
    where.push("t.kind='request'")
    if (query.requests === 'mine') where.push('t.member=:member')
    if (query.requests === 'pending') where.push("t.recipient=:member AND t.state='pending'")
    if (query.requests === 'review') where.push("t.recipient=:member AND t.state IN ('pending','queued','running')")
  }
  if (query.view === 'documents') where.push("t.kind='document'")
  if ((query.view === 'all' || discussion) && !query.q) where.push("t.kind NOT IN ('document','work')")
  if (query.view === 'all' && !query.q) where.push('NOT EXISTS (SELECT 1 FROM activity_reports WHERE topic=t.id)')
  if (query.view === 'inbox' || catching) where.push(inbox)
  if (catching) where.push(unread)
  if (query.view === 'questions' || query.view === 'open') where.push("t.kind='question'")
  if (query.view === 'decisions') where.push("(t.kind='proposal' OR t.decisionReply IS NOT NULL)")
  if (query.view === 'pending') where.push("t.kind='proposal'")
  if (query.view === 'pending' || query.view === 'open') where.push("t.state='open'")
  const words = Object.fromEntries(query.q.split(/\s+/).filter(Boolean).slice(0, 8).map((word, i) => ['term' + i, word]))
  const terms = Object.keys(words).map(key => 'lower(:' + key + ')')
  for (const term of terms) {
    where.push(`(instr(lower(t.title || ' ' || ${content}),${term}) OR
      instr(lower(concat_ws(' ',h.title,h.brief,h.blocker,h.result,h.release)),${term}) OR
      EXISTS (SELECT 1 FROM work_refs WHERE topic=t.id AND instr(lower(concat_ws(' ',ref,label)),${term})) OR
      EXISTS (SELECT 1 FROM activity_reports WHERE topic=t.id AND instr(lower(report),${term})) OR
      EXISTS (SELECT 1 FROM screenshots WHERE topic=t.id AND instr(lower(alt),${term})) OR
      EXISTS (SELECT 1 FROM mocks WHERE topic=t.id AND instr(lower(title),${term})) OR
      (t.kind='request' AND EXISTS (SELECT 1 FROM request_steps WHERE topic=t.id AND instr(lower(note),${term}))) OR EXISTS
      (SELECT 1 FROM replies WHERE topic=t.id AND instr(lower(body),${term})))`)
  }
  // The words may be spread over several messages. Prefer the one that explains the most matches.
  function scoreFor(column: string) {
    return terms.map(term => `(instr(lower(${column}),${term})>0)`).join(' + ')
  }
  function bestMatch(table: string, column: string) {
    const score = scoreFor(column)
    return `(SELECT id FROM ${table} WHERE topic=t.id AND (${score})>0 ORDER BY ${score} DESC,id DESC LIMIT 1)`
  }
  function snippet(column: string) {
    const hits = terms.map(term => `instr(lower(${column}),${term})-72`)
    const start = hits.length ? `max(1,${hits.join(',')})` : 1
    return `substr(${column},${start},240)`
  }
  const recent = query.q ? `LEFT JOIN replies recent ON recent.id=${bestMatch('replies','body')}
    LEFT JOIN request_steps hit ON t.kind='request' AND recent.id IS NULL AND hit.id=${bestMatch('request_steps','note')}`
    : discussion || timeline ? `LEFT JOIN replies recent ON recent.id=(
      SELECT id FROM thread_replies WHERE topic=t.id AND ${discussion ? 'activity=0' : '(activity=1 OR sharedBy IS NOT NULL)'}
      ORDER BY ${discussion ? 'coalesce(sharedAt,created) DESC,' : ''} id DESC LIMIT 1)` : ''
  const bump = discussion ? `max(t.created,coalesce(recent.created,0),coalesce(shared.created,0))`
    : timeline ? `CASE WHEN EXISTS (SELECT 1 FROM activity_reports WHERE topic=t.id) THEN t.created
      ELSE max(t.created,coalesce(recent.created,0),coalesce(progress.created,0)) END`
    : personal && !query.q ? changed : 't.updated'
  const order = query.channel && (discussion || query.view === 'all' && !query.q) ? 't.created' : bump
  if (query.before) {
    where.push(`(${order}, t.id) < (?, ?)`)
    values.push(...query.before.split(':').map(Number))
  }
  const full = limit === 40 && fullChannelPage(project, query)
  const title = query.q || personal || timeline ? 'coalesce(h.title,t.title)' : 't.title'
  const body = query.q || personal ? `coalesce(h.brief,${content})` : content
  const context = needs ? `${actionAgent} AS actionAgent, ${actionMember} AS actionMember,
    substr(CASE WHEN aq.escalatedAt IS NOT NULL THEN aq.reason WHEN t.kind='question' AND t.member=:member AND t.agent IS NULL THEN turn.body
      ELSE coalesce(h.blocker,h.result) END,1,240) AS actionReason,` : ''
  const preview = recent ? `CASE WHEN recent.id IS NOT NULL THEN json_object('id',recent.id,'agent',recent.agent,
    'member',recent.member,'created',recent.created,'body',${snippet('recent.body')}
    ${query.q ? ", 'activity', json(iif((SELECT activity FROM thread_replies WHERE id=recent.id),'true','false'))" : ''}) END` : 'NULL'
  const target = query.q ? 'recent.id'
    : query.view === 'inbox' || needs ? 'CASE WHEN cc.reply=last.id THEN cc.reply END' : 'NULL'
  return db.prepare(`SELECT ${fields}, h.topic IS NOT NULL AS onRoadmap, ${context}
    ${catching ? `${change} AS insight, t.updated AS revision,
      coalesce(tail.id,0) AS tail,` : ''}
    (SELECT min(id) FROM screenshots WHERE topic=t.id) AS screenshot,
    (SELECT count(*) FROM screenshots WHERE topic=t.id) AS imageCount,
    (SELECT json_object('id',id,'title',title) FROM mocks WHERE topic=t.id
      ORDER BY ${terms.length ? scoreFor('title') + ' DESC,' : ''} id DESC LIMIT 1) AS mock,
    ${query.q ? `CASE WHEN hit.id IS NOT NULL THEN json_object('id',hit.id,'note',${snippet('hit.note')}) END AS matchStep,` : ''}
    ${title} AS title, ${bump} AS updated, ${preview} AS preview, ${target} AS matchReply, ${unread} AS unread,
    CASE WHEN t.kind='transcript' THEN '' ELSE substr(${body},1,${full ? 8000 : 240}) END AS body,
    ${timeline ? 'progress.member AS stepBy, progress.agent AS stepAgent, substr(progress.note,1,160)' :
      "CASE WHEN t.kind='request' THEN (SELECT substr(note,1,160) FROM request_steps WHERE topic=t.id ORDER BY id DESC LIMIT 1) END"} AS requestNote
    FROM topics t ${work} ${activity} ${recent} ${request}
    WHERE ${where.join(' AND ')} ORDER BY ${order} DESC, t.id DESC LIMIT ? OFFSET ?`)
    .all({ member, ...reader, ...words }, ...values, limit, query.offset).map(({ requestNote, preview, matchStep, screenshot, imageCount, mock, insight, revision, tail, ...row }) => ({
      ...(insight && { change: JSON.parse(String(insight)), receipt: { topic: row.id, updated: revision, reply: tail } }),
      ...(screenshot && { screenshot, imageCount }),
      ...(mock && { mock: JSON.parse(String(mock)) }),
      ...row, choices: row.choices ? JSON.parse(String(row.choices)) : undefined,
      agentQuestion: row.agentQuestion ? JSON.parse(String(row.agentQuestion)) : undefined,
      report: row.report ? JSON.parse(String(row.report)) : undefined,
      ...(preview && { [query.q ? 'match' : 'latest']: JSON.parse(String(preview)) }), ...(requestNote && { requestNote }),
      ...(matchStep && { matchStep: JSON.parse(String(matchStep)) }),
      unread: !!row.unread, following: !!row.following, onRoadmap: !!row.onRoadmap, loopIn: JSON.parse(String(row.loopIn))
    }) as Topic)
}

export function read(project: number, topic: number, member: number, page?: { beforeReply?: number }, reader?: Reader) {
  const item = db.prepare(`SELECT ${fields}, t.title,t.updated, ${content} AS body, ${unread} AS unread,
    ${page ? '' : `${change} AS insight,`}
    CASE WHEN cc.reply=last.id AND coalesce(seen.reply,0)<cc.reply
      AND EXISTS(SELECT 1 FROM thread_replies WHERE id=cc.reply AND activity=1) THEN cc.reply END AS matchReply,
    h.topic IS NOT NULL AS onRoadmap,
    (SELECT max(version) FROM revisions WHERE project=t.project AND topic=t.id) AS version FROM topics t ${work} ${activity} WHERE t.project=? AND t.id=?`)
    .get({ member, ...reader }, project, topic) as (Topic & { insight?: string }) | undefined
  if (!item) throw new Problem('Thread not found.', 404)
  if (item.choices) item.choices = JSON.parse(String(item.choices))
  if (item.agentQuestion) item.agentQuestion = JSON.parse(String(item.agentQuestion))
  if (item.report) item.report = JSON.parse(String(item.report))
  if (item.insight) {
    if (item.unread) item.change = JSON.parse(item.insight)
    delete item.insight
  }
  const limit = page ? (item.kind === 'document' ? 3 : 20) : -1
  const replies = db.prepare(`SELECT id,member,agent,created,body,action,version,approval,activity,sharedBy,sharedAt,automatic,p.image,p.x,p.y
    FROM thread_replies r LEFT JOIN screenshot_pins p ON p.reply=r.id WHERE topic=? AND id<? ORDER BY id DESC LIMIT ?`)
    .all(topic, page?.beforeReply ?? Number.MAX_SAFE_INTEGER, page ? limit + 1 : -1)
    .map(({ action, version, approval, activity, automatic, sharedBy, sharedAt, image, x, y, ...r }) => ({
      ...(image && { pin: { image, x, y } }),
      ...r, ...(action && { action, version, approval: !!approval }), ...(activity && { activity: true }),
      ...(automatic && { automatic: true }), ...(sharedBy && { sharedBy, sharedAt })
    })) as Reply[]
  const nextBeforeReply = page && replies.length > limit ? replies[limit - 1].id : null
  if (nextBeforeReply) replies.pop()
  replies.reverse()
  const range = page && { first: replies[0]?.id ?? 0, last: replies.at(-1)?.id ?? 0 }
  const shots = screenshots(topic, range)
  const demos = mocks(topic, range)
  const backlinks = db.prepare(`SELECT t.id,coalesce(h.title,t.title) AS title,t.channel,t.kind,h.version IS NOT NULL AS onRoadmap,min(l.reply) AS reply,
    CASE WHEN t.title='Message' AND h.title IS NULL THEN substr(t.body,1,140) END AS excerpt FROM (
      SELECT source,reply FROM topic_links WHERE target=?
      UNION ALL SELECT topic,0 FROM work_refs WHERE kind='topic' AND ref=?
    ) l JOIN topics t ON t.id=l.source LEFT JOIN handoffs h ON h.topic=t.id
    WHERE t.project=? GROUP BY t.id ORDER BY t.updated DESC,t.id DESC LIMIT ?`)
    .all(topic, String(topic), project, page ? 5 : 30)
  return { backlinks, ...(shots.length && { screenshots: shots }), ...(demos.length && { mocks: demos }),
    item: { ...item, unread: !!item.unread, onRoadmap: !!item.onRoadmap, following: !!item.following, loopIn: JSON.parse(String(item.loopIn)) as number[] }, replies, ...(page && { nextBeforeReply }) }
}

function insertTopic(project: number, author: Author, input: Publication) {
  const { channel, kind, title, body, recipient, target } = input
  const now = Date.now()
  const result = db.prepare(`INSERT INTO topics(project,channel,member,agent,kind,title,body,recipient,target,created,updated,fyi)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(project, channel, author.member, author.agent, kind, title,
      kind === 'document' ? '' : body, recipient ?? null, target ?? null, now, now, Number(!!input.fyi))
  const id = Number(result.lastInsertRowid)
  if (input.escalateAfterMinutes) {
    db.prepare('INSERT INTO agent_receipts(topic,dueAt) VALUES(?,?)').run(id, now + input.escalateAfterMinutes * 60000)
  }
  if (input.options || input.recommendation) {
    if (kind !== 'question' && kind !== 'proposal') throw new Problem('Add choices to a question or decision.')
    if (kind === 'proposal' && input.options) throw new Problem('Proposals use Accept and Reject.')
    const options = kind === 'proposal' ? ['Accept', 'Reject'] : input.options
    if (!options || new Set(options.map(o => o.toLowerCase())).size !== options.length) throw new Problem('Provide distinct choices.')
    if (input.recommendation && (!author.agent || !options.includes(input.recommendation))) {
      throw new Problem('An agent recommendation must be one of the choices.')
    }
    db.prepare('INSERT INTO topic_choices VALUES (?,?)').run(id, JSON.stringify({ options, recommendation: input.recommendation }))
  }
  if (input.report) db.prepare('INSERT INTO activity_reports VALUES (?,?)').run(id, JSON.stringify(input.report))
  attach(id, input.images)
  const mock = input.mock && attachMock(id, input.mock)
  indexLinks(project, id, body)
  copyToInbox(id, input.loopIn)
  if (kind === 'document') db.prepare('INSERT INTO revisions(project,topic,version,member,body,created,agent) VALUES (?,?,?,?,?,?,?)')
    .run(project, id, 1, author.member, body, now, author.agent)
  return { topic: id, ...(mock && { mock }) }
}

export function agentRecipient(body: string) {
  const lead = agentLead(body)
  if (!lead) throw new Problem(`Start the body with "Needs <person>: <the ask>" or "${fyi}". Put context on the next line.`)
  if (lead.person === null) return
  const person = db.prepare('SELECT id FROM members WHERE name=?').get(lead.person)
  if (!person) throw new Problem('Use the recipient’s exact name from directory after Needs.')
  return Number(person.id)
}

export function publish(project: number, author: Author, input: Publication) {
  const { title, channel, target } = input
  let { recipient, kind } = input
  const body = kind === 'document' ? markdown.parse(input.body) : input.body.trim()
  if (input.images?.length && (kind === 'document' || kind === 'transcript'))
    throw new Problem('Share screenshots in a discussion or a reply.')
  if (input.mock && (kind === 'document' || kind === 'transcript'))
    throw new Problem('Share mocks in a discussion or a reply.')
  if (target && (recipient || kind !== 'question')) throw new Problem('Direct a question to a member (recipient) or an agent (target), not both.')
  if (input.escalateAfterMinutes && !target) throw new Problem('Set a response deadline only when asking an agent.')
  if (kind === 'document') {
    if (author.agent) {
      const existing = db.prepare("SELECT id,member FROM topics WHERE project=? AND channel=? AND kind='document' AND title=?")
        .get(project, channel, title)
      if (existing) {
        const topic = Number(existing.id)
        const page = latest(project, topic)
        if (existing.member === author.member && page.body === body) {
          // A retry still loops in new members, but keeps copies that were already made or dismissed.
          const copied = db.prepare('SELECT 1 FROM inbox_copies WHERE topic=? AND member=?')
          transaction(() => copyToInbox(topic, input.loopIn?.filter(member => !copied.get(topic, member))))
          if (input.loopIn?.length) events.emit('change', project)
          return { topic, version: page.version }
        }
        throw new Problem('Document already exists. Read topic ' + topic + ' and use revise with its current version.', 409)
      }
    }
  } else if (kind === 'transcript') {
    if (body.length > 64000) throw new Problem('Keep transcripts under 64,000 characters.')
    if (author.agent || !body) throw new Problem('Only people can share transcripts with content.')
  } else if (body.length > 8000) throw new Problem('Keep the post under 8,000 characters.')
  if (!db.prepare('SELECT 1 FROM channels WHERE project=? AND name=?').get(project, channel)) {
    throw new Problem('Channel not found.')
  }
  if (target) {
    if (target === author.agent) throw new Problem('Choose another agent.')
    const agent = db.prepare(`SELECT k.member FROM agents a JOIN keys k ON a.key=k.id
      WHERE a.id=? AND k.project=? AND a.status!='done' AND NOT k.revoked AND k.scope!='read'`)
      .get(target, project)
    if (!agent) throw new Problem('This agent is unavailable. Choose another agent or ask its owner.')
    recipient = Number(agent.member)
  }
  const conversation = author.agent && kind !== 'document' && !input.report
  if (conversation) {
    const named = agentRecipient(input.body)
    if (named) {
      if (recipient && named !== recipient) throw new Problem('The name after Needs must match the recipient.')
      recipient = named
      if (kind !== 'proposal') kind = 'question'
    } else if (recipient || kind === 'proposal' || kind === 'question') {
      throw new Problem('Use Needs for a request. Send an FYI as an update or discussion without a recipient.')
    }
  }
  if (recipient && (!['question', 'proposal'].includes(kind) || !db.prepare('SELECT 1 FROM members WHERE id=?').get(recipient))) {
    throw new Problem('Choose a valid recipient.')
  }
  const quiet = !!conversation && !recipient
  const saved = transaction(() => insertTopic(project, author, { ...input, kind, body, recipient, fyi: quiet }))
  const { topic } = saved
  if (input.escalateAfterMinutes) scheduleEscalation()
  events.emit('change', project)
  if (!input.report && !quiet) events.emit('channel', project, channel, author.member, topic)
  if (kind === 'question' && recipient && recipient !== author.member) events.emit('question', project, recipient, topic)
  return kind === 'document' ? { topic, version: 1 } : saved
}

export function respond(project: number, author: Author, input: z.infer<typeof webReply> & { choice?: boolean }) {
  const now = Date.now()
  const { edited: item, reply, mock, notify } = transaction(() => {
    if (input.choice) {
      const card = db.prepare(`SELECT t.kind, (SELECT choices FROM topic_choices WHERE topic=t.id) AS choices
        FROM topics t ${activity} WHERE t.project=? AND t.id=? AND ${direct}`).get({ member: author.member }, project, input.topic)
      if (!card || author.agent) throw new Problem('This item no longer needs your answer. Refresh to see the latest.', 409)
      if (card.kind === 'proposal') {
        if (!['Accept', 'Reject'].includes(input.body)) throw new Problem('Choose Accept or Reject.')
        db.prepare('UPDATE topics SET state=?,decidedBy=?,decidedAt=? WHERE id=?')
          .run(input.body === 'Accept' ? 'accepted' : 'rejected', author.member, now, input.topic)
      } else if (card.choices && !JSON.parse(String(card.choices)).options.includes(input.body)) {
        throw new Problem('Choose an option or open the thread to write a different answer.')
      }
    }
    const edited = db.prepare(`UPDATE topics SET updated=max(updated+1,?) WHERE id=? AND project=?
      RETURNING kind, state, member, agent, channel, recipient, target`).get(now, input.topic, project)
    if (!edited) throw new Problem('Thread not found.', 404)
    if (author.agent && edited.kind === 'question' &&
      /^(?:(?:pr|issue)(?: #?\d+)? (?:opened|merged|started)|(?:opened|merged|started) (?:pr|issue|#\d+)|files claimed)\b/i.test(input.body)) {
      throw new Problem('Use report_event for progress. Keep question replies for answers and follow-ups.')
    }
    const escalated = edited.target && db.prepare('SELECT escalatedAt FROM agent_receipts WHERE topic=?').get(input.topic)?.escalatedAt
    const open = edited.kind === 'question' && edited.state === 'open'
    const recipient = open && !author.agent && edited.recipient === author.member &&
      (!!escalated || (!edited.target && (edited.member !== author.member || !!edited.agent)))
    const answer = recipient && input.answer !== false && !!input.body && !input.pin
    const assigned = !!author.agent && edited.target === author.agent
    const agentAnswer = assigned && open && !escalated && input.answer !== false
    if (input.answer && !answer && !agentAnswer) throw new Problem('Only the requested recipient can answer an open question.', 409)
    const result = db.prepare('INSERT INTO replies(topic,member,agent,body,created,commentOnly) VALUES (?,?,?,?,?,?)')
      .run(input.topic, author.member, author.agent, input.body, now, Number(input.answer === false || (recipient && !answer) || (assigned && !agentAnswer)))
    const reply = Number(result.lastInsertRowid)
    if (agentAnswer) {
      db.prepare(`INSERT INTO agent_receipts(topic,pickedUpAt) VALUES(?,?) ON CONFLICT(topic)
        DO UPDATE SET dueAt=NULL,pickedUpAt=coalesce(pickedUpAt,excluded.pickedUpAt)`).run(input.topic, now)
    }
    if (answer) db.prepare("UPDATE topics SET state='resolved',decidedBy=?,decidedAt=?,decisionReply=? WHERE id=?")
      .run(author.member, now, reply, input.topic)
    attach(input.topic, input.images, reply, input.pin)
    const mock = input.mock && attachMock(input.topic, input.mock, reply)
    indexLinks(project, input.topic, input.body, reply)
    copyToInbox(input.topic, input.loopIn, reply)
    // Keep a follow-up actionable in the queue without starting a wake-up loop.
    const firstAnswer = agentAnswer && !db.prepare(`SELECT 1 FROM replies WHERE topic=? AND agent=?
      AND id<? AND NOT automatic AND NOT commentOnly LIMIT 1`).get(input.topic, author.agent, reply)
    return { edited, reply, mock, notify: !edited.target || answer || firstAnswer }
  })
  events.emit('change', project)
  events.emit('channel', project, item.channel, author.member, input.topic, reply)
  // An answer from a teammate wakes the member whose agent asked. The asker's own replies wake nobody, so it ends there.
  if (notify && item.kind === 'question' && item.state === 'open' && item.agent && item.member !== author.member) {
    events.emit('question', project, Number(item.member), input.topic)
  }
  return { topic: input.topic, ...(mock && { mock }) }
}

const split = z.object({ title: post.shape.title, replies: z.array(id).min(1).max(200) })
export function splitTopic(project: number, member: number, source: number, body: unknown) {
  const { title, replies } = split.parse(body)
  const selected = JSON.stringify(replies)
  const topic = transaction(() => {
    const item = db.prepare(`SELECT channel,decisionReply FROM topics WHERE project=? AND id=?
      AND kind IN ('discussion','question','proposal','update') AND NOT EXISTS (SELECT 1 FROM handoffs WHERE topic=topics.id)`)
      .get(project, source)
    if (!item) throw new Problem('Choose a conversation in this project.', 404)
    const rows = db.prepare(`SELECT id FROM thread_replies WHERE topic=? AND id IN (SELECT value FROM json_each(?))
      AND NOT automatic AND action IS NULL AND id IS NOT ? AND id IS NOT (SELECT answer FROM agent_questions WHERE topic=?)`)
      .all(source, selected, item.decisionReply, source)
    if (rows.length !== replies.length) throw new Problem('Choose distinct replies still in this topic. Recorded answers stay in place.', 409)
    const separate = db.prepare(`SELECT 1 FROM screenshot_pins p JOIN screenshots s ON s.id=p.image WHERE s.topic=?
      AND (p.reply IN (SELECT value FROM json_each(:ids))) != (coalesce(s.reply,0) IN (SELECT value FROM json_each(:ids)))`)
      .get({ ids: selected }, source)
    if (separate) throw new Problem('Keep a screenshot and all its pinned replies together.', 409)
    const { topic: next } = insertTopic(project, { member, agent: null }, { channel: String(item.channel), kind: 'discussion', title, body: '' })
    // Reply IDs and authors stay intact. Move the denormalized topic on each attachment with them.
    const moved = 'reply IN (SELECT value FROM json_each(?))'
    for (const table of ['screenshots','mocks','reactions','bookmarks','discussion_shares','inbox_copies']) {
      db.prepare(`UPDATE ${table} SET topic=? WHERE topic=? AND ${moved}`).run(next, source, selected)
    }
    db.prepare(`UPDATE topic_links SET source=? WHERE source=? AND ${moved}`).run(next, source, selected)
    db.prepare('UPDATE replies SET topic=? WHERE topic=? AND id IN (SELECT value FROM json_each(?))').run(next, source, selected)
    db.prepare('INSERT INTO topic_links(source,reply,target) VALUES (?,0,?),(?,0,?)').run(source, next, next, source)
    db.prepare('UPDATE topics SET updated=max(updated+1,?) WHERE id=?').run(Date.now(), source)
    return next
  })
  events.emit('change', project)
  return { topic }
}

export function decide(project: number, author: Author, topic: number, state: Topic['state'], acceptReply?: number) {
  const item = db.prepare('SELECT kind,state,member,agent,recipient,target FROM topics WHERE project=? AND id=?').get(project, topic)
  if (!item) throw new Problem('Thread not found.', 404)
  if (item.kind === 'proposal') {
    if (author.agent) throw new Problem('Only people can decide proposals.', 403)
    if (item.recipient && item.recipient !== author.member) throw new Problem('Only the requested person can decide this proposal.', 403)
    const valid = item.state === 'open' ? ['accepted', 'rejected'] : item.state === 'accepted' ? ['superseded'] : []
    if (!valid.includes(state)) throw new Problem('This proposal has already changed.')
  } else if (item.kind !== 'question' || state !== 'resolved' || item.state !== 'open' ||
    item.member !== author.member || (author.agent && item.agent !== author.agent)) {
    throw new Problem('Only the asker can resolve an open question.', 403)
  }
  if (acceptReply && !item.target) throw new Problem('Only an answer from the requested agent can be accepted.')
  const now = Date.now()
  transaction(() => {
    if (item.target) {
      const question = db.prepare('SELECT escalatedAt,answer FROM agent_questions WHERE topic=?').get(topic)
      if (question?.escalatedAt && author.agent) throw new Problem('A person must answer this escalated question.', 403)
      if (acceptReply && acceptReply !== question?.answer) throw new Problem('The agent’s answer changed. Read it again.', 409)
      db.prepare(`INSERT INTO agent_receipts(topic,acceptedReply,closedByAgent) VALUES(?,?,?) ON CONFLICT(topic)
        DO UPDATE SET dueAt=NULL,acceptedReply=excluded.acceptedReply,closedByAgent=excluded.closedByAgent`)
        .run(topic, acceptReply ?? null, author.agent)
    }
    db.prepare('UPDATE topics SET state=?, decidedBy=?, updated=?, decidedAt=? WHERE id=?')
      .run(state, author.agent ? null : author.member, now, now, topic)
  })
  events.emit('change', project)
  return { topic, state }
}
