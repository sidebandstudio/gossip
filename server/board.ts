import { indexLinks } from './links.ts'
import { guide, latest, markdown } from './documents.ts'
import { z } from 'zod'
import { kinds, type Agent, type Author, type Reply, type Topic } from '../model.ts'
import { db, events, id, Problem, transaction } from './db.ts'

const message = z.string().trim().min(1).max(8000)
export const channel = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'Use lowercase letters, numbers and dashes.')
const loopIn = z.array(id).max(32).optional()
export const post = z.object({
  kind: z.enum(kinds).exclude(['request']).refine(k => k !== 'work', 'Work items live on the board. Use New work item in Board, or track over MCP.'),
  channel: channel.default('general'),
  title: z.string().trim().min(1).max(140),
  body: z.string().default(''),
  recipient: id.optional(),
  target: id.optional(), loopIn
})
export const reply = z.object({ topic: id, body: message, loopIn })
export const status = z.enum(['working', 'blocked', 'done'])
export const filters = z.object({
  q: z.string().trim().max(160).default(''),
  channel: channel.optional(),
  view: z.enum(['all', 'questions', 'decisions', 'inbox', 'open', 'pending', 'documents', 'workflows']).default('all'),
  requests: z.enum(['all', 'mine', 'review', 'pending']).default('all'),
  before: z.string().regex(/^\d{1,16}:\d{1,16}$/).optional(),
  offset: z.coerce.number().int().min(0).default(0)
})

export function directory(project: number) {
  const members = db.prepare('SELECT id, name FROM members').all()
  const channels = db.prepare('SELECT name FROM channels WHERE project = ? ORDER BY name').all(project).map(r => r.name)
  const agents = db.prepare(`SELECT a.id, a.name, a.task, a.seen, a.status, k.member
    FROM agents a JOIN keys k ON a.key = k.id WHERE k.project = ? ORDER BY a.seen DESC, a.id DESC`)
    .all(project) as Agent[]
  const posterChannels = db.prepare('SELECT channel FROM poster_channels WHERE project=? ORDER BY channel').all(project).map(c => c.channel)
  return { members, channels, posterChannels, agents }
}

export function checkIn(project: number, key: number, input: {
  agent?: number; name: string; task: string; status: Agent['status']; quiet?: boolean; resume?: boolean
}) {
  const { name, task, status } = input
  const { row, milestone } = transaction(() => {
    let agent = input.agent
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
      const topic = insertTopic(project, author, {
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
  const row = db.prepare(`UPDATE agents SET seen=? WHERE id=? AND key=?
    RETURNING (SELECT member FROM keys WHERE id=?) AS member`).get(Date.now(), agent, key, key)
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

const fields = `t.id, t.kind, t.channel, t.member, t.agent, t.state, t.recipient,
  t.target, t.created, t.updated, t.decidedBy,
  (SELECT json_group_array(member) FROM inbox_copies WHERE topic=t.id) AS loopIn,
  last.member AS lastReplyBy, seen.following,
  (SELECT COUNT(*) FROM replies WHERE topic=t.id) AS replies`

const latestReply = `LEFT JOIN replies last ON last.id=(SELECT max(id) FROM replies WHERE topic=t.id)`
const activity = `${latestReply} LEFT JOIN thread_reads seen ON seen.topic=t.id AND seen.member=:member`
const inbox = `(seen.following=1 OR (t.kind='question' AND t.state='open' AND
  (t.recipient=:member OR (t.member=:member AND last.member!=t.member))) OR EXISTS
  (SELECT 1 FROM inbox_copies WHERE topic=t.id AND member=:member AND dismissed=0))`
const unread = `(CASE WHEN t.kind='request' AND (last.created IS NULL OR last.created<t.updated) THEN
      coalesce((SELECT member FROM request_steps WHERE topic=t.id ORDER BY id DESC LIMIT 1),0)
    WHEN t.decidedBy IS NOT NULL AND (last.created IS NULL OR last.created<t.updated) THEN t.decidedBy
    WHEN t.kind='document' AND (last.created IS NULL OR last.created<t.updated) THEN
      (SELECT member FROM revisions WHERE project=t.project AND topic=t.id ORDER BY version DESC LIMIT 1)
    ELSE coalesce(last.member,t.member) END != :member AND
  (seen.updated IS NULL OR seen.updated<t.updated OR seen.reply<coalesce(last.id,0)))`

export function home(project: number, member: number, query: z.infer<typeof filters>) {
  if (query.q || query.channel || query.before || query.offset || query.view !== 'all') return
  const questions = db.prepare(`SELECT t.id AS topic, t.title, ${unread} AS unread,
    CASE WHEN t.member=:member THEN 'Review reply' ELSE 'Reply requested' END AS action
    FROM topics t ${activity} WHERE t.project=? AND t.kind='question' AND t.state='open' AND
    ((t.member=:member AND last.member!=:member) OR
     (t.recipient=:member AND t.member!=:member AND last.member IS NOT :member))
    ORDER BY unread DESC,t.updated DESC,t.id DESC LIMIT 4`).all({ member }, project)
  const requests = db.prepare(`SELECT t.id AS topic,t.title || ' #' || t.id AS title,${unread} AS unread,
    CASE t.state WHEN 'pending' THEN 'Review request' WHEN 'queued' THEN 'Queued' ELSE 'In progress' END AS action
    FROM topics t ${activity} WHERE t.project=? AND t.kind='request' AND t.recipient=:member
    AND t.state IN ('pending','queued','running') ORDER BY t.state='pending' DESC,t.updated DESC,t.id DESC LIMIT 3`).all({ member }, project)
  const assigned = db.prepare(`SELECT t.id AS topic,w.title, w.stage IS NOT NULL AS onRoadmap, ${unread} AS unread,
      CASE WHEN w.blocker IS NOT NULL THEN 'Agent blocked' WHEN w.stage='review' THEN 'Confirm release'
        WHEN w.stage='ready' THEN 'Ready for pickup' ELSE 'Assigned · ' || w.status END AS action
    FROM topics t JOIN work_state w ON w.topic=t.id ${activity}
    WHERE t.project=? AND w.owner=:member AND w.status!='done'
    ORDER BY w.blocker IS NOT NULL DESC,coalesce(w.stage='review',0) DESC,t.updated DESC,t.id DESC LIMIT 3`).all({ member }, project)
  const decisions = db.prepare(`SELECT t.id AS topic,t.title, ${unread} AS unread,'Accepted' AS action
    FROM topics t ${activity} WHERE t.project=? AND t.kind='proposal' AND t.state='accepted'
    ORDER BY t.updated DESC,t.id DESC LIMIT 2`).all({ member }, project)
  return [...questions, ...requests, ...assigned, ...decisions].map(({ onRoadmap, ...row }) =>
    ({ ...row, ...(onRoadmap && { onRoadmap: true }), unread: !!row.unread }))
}

export function unreadInbox(project: number, member: number) {
  return db.prepare(`SELECT count(*) AS total FROM topics t ${activity}
    WHERE t.project=? AND ${inbox} AND ${unread}`).get({ member }, project)?.total
}

const content = `CASE WHEN t.kind='document' THEN (SELECT body FROM revisions
  WHERE project=t.project AND topic=t.id ORDER BY version DESC LIMIT 1) ELSE t.body END`

// Poster pages need the same full discussion and reactions even past the first page.
export function hasPosters(project: number, channel: string) {
  return !!db.prepare('SELECT 1 FROM poster_channels WHERE project=? AND channel=?').get(project, channel)
}

export function fullChannelPage(project: number, query: z.infer<typeof filters>) {
  return query.channel && query.view === 'all' && !query.q && (!query.before || hasPosters(project, query.channel))
}

export function topics(project: number, member: number, query: z.infer<typeof filters>, limit = 40) {
  const where = ['t.project = ?']
  const values: (number | string)[] = [project]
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
  if (query.view === 'all' && !query.q) where.push("t.kind NOT IN ('document','work')")
  if (query.view === 'inbox') where.push(inbox)
  if (query.view === 'questions' || query.view === 'open') where.push("t.kind='question'")
  if (query.view === 'decisions' || query.view === 'pending') where.push("t.kind='proposal'")
  if (query.view === 'pending' || query.view === 'open') where.push("t.state='open'")
  for (const word of query.q.split(/\s+/).filter(Boolean).slice(0, 8)) {
    where.push(`(instr(lower(t.title || ' ' || ${content}),lower(?)) OR
      instr(lower(concat_ws(' ',h.title,h.brief,h.blocker,h.result,h.release)),lower(?)) OR
      EXISTS (SELECT 1 FROM work_refs WHERE topic=t.id AND instr(lower(concat_ws(' ',ref,label)),lower(?))) OR
      (t.kind='request' AND EXISTS (SELECT 1 FROM request_steps WHERE topic=t.id AND instr(lower(note),lower(?)))) OR EXISTS
      (SELECT 1 FROM replies WHERE topic=t.id AND instr(lower(body),lower(?))))`)
    values.push(word, word, word, word, word)
  }
  const order = query.channel && query.view === 'all' && !query.q ? 't.created' : 't.updated'
  if (query.before) {
    where.push(`(${order}, t.id) < (?, ?)`)
    values.push(...query.before.split(':').map(Number))
  }
  const full = limit === 40 && fullChannelPage(project, query)
  const title = query.q || query.view === 'inbox' ? 'coalesce(h.title,t.title)' : 't.title'
  const body = query.q || query.view === 'inbox' ? `coalesce(h.brief,${content})` : content
  return db.prepare(`SELECT ${fields}, ${title} AS title, ${unread} AS unread, CASE WHEN kind='transcript' THEN '' ELSE substr(${body},1,${full ? 8000 : 240}) END AS body,
    CASE WHEN t.kind='request' THEN (SELECT substr(note,1,160) FROM request_steps WHERE topic=t.id ORDER BY id DESC LIMIT 1) END AS requestNote
    FROM topics t LEFT JOIN handoffs h ON h.topic=t.id ${activity} WHERE ${where.join(' AND ')} ORDER BY ${order} DESC, t.id DESC LIMIT ? OFFSET ?`)
    .all({ member }, ...values, limit, query.offset).map(({ requestNote, ...row }) => ({
      ...row, ...(requestNote && { requestNote }), unread: !!row.unread, following: !!row.following, loopIn: JSON.parse(String(row.loopIn))
    }) as Topic)
}

export function read(project: number, topic: number, member: number, page?: { beforeReply?: number }) {
  const item = db.prepare(`SELECT ${fields}, t.title, ${content} AS body,
    EXISTS (SELECT 1 FROM handoffs WHERE topic=t.id) AS onRoadmap,
    (SELECT max(version) FROM revisions WHERE project=t.project AND topic=t.id) AS version FROM topics t ${activity} WHERE t.project=? AND t.id=?`)
    .get({ member }, project, topic) as Topic | undefined
  if (!item) throw new Problem('Thread not found.', 404)
  const limit = page ? (item.kind === 'document' ? 3 : 20) : -1
  const replies = db.prepare(`SELECT r.id,r.member,r.agent,r.created,r.body,e.action,e.version,e.snapshot IS NOT NULL AS approval FROM replies r
    LEFT JOIN handoff_events e ON e.reply=r.id WHERE r.topic=? AND r.id<? ORDER BY r.id DESC LIMIT ?`)
    .all(topic, page?.beforeReply ?? Number.MAX_SAFE_INTEGER, page ? limit + 1 : -1)
    .map(({ action, version, approval, ...r }) => action ? { ...r, action, version, approval: !!approval } : r) as Reply[]
  const nextBeforeReply = page && replies.length > limit ? replies[limit - 1].id : null
  if (nextBeforeReply) replies.pop()
  replies.reverse()
  const backlinks = db.prepare(`SELECT t.id,coalesce(h.title,t.title) AS title,t.channel,t.kind,h.version IS NOT NULL AS onRoadmap,min(l.reply) AS reply,
    CASE WHEN t.title='Message' AND h.title IS NULL THEN substr(t.body,1,140) END AS excerpt FROM (
      SELECT source,reply FROM topic_links WHERE target=?
      UNION ALL SELECT topic,0 FROM work_refs WHERE kind='topic' AND ref=?
    ) l JOIN topics t ON t.id=l.source LEFT JOIN handoffs h ON h.topic=t.id
    WHERE t.project=? GROUP BY t.id ORDER BY t.updated DESC,t.id DESC LIMIT ?`)
    .all(topic, String(topic), project, page ? 5 : 30)
  return { backlinks, item: { ...item, onRoadmap: !!item.onRoadmap, following: !!item.following, loopIn: JSON.parse(String(item.loopIn)) as number[] }, replies, ...(page && { nextBeforeReply }) }
}

function insertTopic(project: number, author: Author, input: z.infer<typeof post>) {
  const { channel, kind, title, body, recipient, target } = input
  const now = Date.now()
  const result = db.prepare(`INSERT INTO topics(project,channel,member,agent,kind,title,body,recipient,target,created,updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(project, channel, author.member, author.agent, kind, title,
      kind === 'document' ? '' : body, recipient ?? null, target ?? null, now, now)
  const id = Number(result.lastInsertRowid)
  indexLinks(project, id, body)
  copyToInbox(id, input.loopIn)
  if (kind === 'document') db.prepare('INSERT INTO revisions(project,topic,version,member,body,created,agent) VALUES (?,?,?,?,?,?,?)')
    .run(project, id, 1, author.member, body, now, author.agent)
  return id
}

export function publish(project: number, author: Author, input: z.infer<typeof post>) {
  const { title, kind, channel, target } = input
  const body = kind === 'document' ? markdown.parse(input.body) : input.body.trim()
  let { recipient } = input
  if (target && recipient) throw new Problem('Direct a question to a member (recipient) or an agent (target), not both.')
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
    const agent = db.prepare(`SELECT k.member FROM agents a JOIN keys k ON a.key=k.id WHERE a.id=? AND k.project=?`)
      .get(target, project)
    if (!agent) throw new Problem('Unknown agent.')
    recipient = Number(agent.member)
  }
  if (recipient && (kind !== 'question' || !db.prepare('SELECT 1 FROM members WHERE id=?').get(recipient))) {
    throw new Problem('Choose a valid recipient for your question.')
  }
  const topic = transaction(() => insertTopic(project, author, { ...input, body, recipient }))
  events.emit('change', project)
  events.emit('channel', project, channel, author.member, topic)
  if (recipient && recipient !== author.member) events.emit('question', project, recipient, topic)
  return kind === 'document' ? { topic, version: 1 } : { topic }
}

export function respond(project: number, author: Author, input: z.infer<typeof reply>) {
  const now = Date.now()
  const { edited: item, reply } = transaction(() => {
    const edited = db.prepare(`UPDATE topics SET updated=? WHERE id=? AND project=?
      RETURNING kind, state, member, agent, channel`).get(now, input.topic, project)
    if (!edited) throw new Problem('Thread not found.', 404)
    const result = db.prepare('INSERT INTO replies(topic,member,agent,body,created) VALUES (?,?,?,?,?)')
      .run(input.topic, author.member, author.agent, input.body, now)
    indexLinks(project, input.topic, input.body, Number(result.lastInsertRowid))
    copyToInbox(input.topic, input.loopIn, Number(result.lastInsertRowid))
    return { edited, reply: Number(result.lastInsertRowid) }
  })
  events.emit('change', project)
  events.emit('channel', project, item.channel, author.member, input.topic, reply)
  // An answer from a teammate wakes the member whose agent asked. The asker's own replies wake nobody, so it ends there.
  if (item.kind === 'question' && item.state === 'open' && item.agent && item.member !== author.member) {
    events.emit('question', project, Number(item.member), input.topic)
  }
  return { topic: input.topic }
}

export function decide(project: number, author: Author, topic: number, state: Topic['state']) {
  const item = db.prepare('SELECT kind,state,member,agent FROM topics WHERE project=? AND id=?').get(project, topic)
  if (!item) throw new Problem('Thread not found.', 404)
  if (item.kind === 'proposal') {
    if (author.agent) throw new Problem('Only people can decide proposals.', 403)
    const valid = item.state === 'open' ? ['accepted', 'rejected'] : item.state === 'accepted' ? ['superseded'] : []
    if (!valid.includes(state)) throw new Problem('This proposal has already changed.')
  } else if (item.kind !== 'question' || state !== 'resolved' || item.state !== 'open' ||
    item.member !== author.member || (author.agent && item.agent !== author.agent)) {
    throw new Problem('Only the asker can resolve an open question.', 403)
  }
  db.prepare('UPDATE topics SET state=?, decidedBy=?, updated=? WHERE id=?').run(state, author.member, Date.now(), topic)
  events.emit('change', project)
  return { topic, state }
}
