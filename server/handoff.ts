import { z } from 'zod'
import type { Author } from '../model.ts'
import { db, events, id, Problem, transaction } from './db.ts'
import { indexLinks, origin, parseRef } from './links.ts'

const stage = z.enum(['discuss', 'ready', 'building', 'review', 'shipped'])
export type Stage = z.infer<typeof stage>
const priority = z.enum(['high', 'normal', 'low'])
const text = (max: number) => z.string().trim().min(1).max(max)
const link = z.object({
  kind: z.enum(['issue', 'pull', 'design', 'link', 'topic']), value: z.union([text(2048), id]),
  label: z.string().trim().max(140).default('')
})
export const linkList = z.array(link).min(1).max(20)
const attach = z.object({ action: z.literal('link'), links: linkList })
const remove = z.object({ action: z.literal('unlink'), id })
const review = z.object({ action: z.literal('review'), pr: text(300).optional(), result: text(1000).optional() })
export const humanAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('edit'), title: text(140), body: z.string().trim().max(8000), owner: id, area: id.nullable().optional() }),
  z.object({ action: z.literal('queue'), priority }),
  z.object({ action: z.literal('recall') }),
  z.object({ action: z.literal('ship'), release: text(140) }),
  attach, remove, review
])
export const agentAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim') }),
  z.object({ action: z.literal('progress'), message: text(1000) }),
  z.object({ action: z.literal('block'), reason: text(500) }),
  z.object({ action: z.literal('resume') }),
  z.object({ action: z.literal('release'), reason: text(500) }),
  attach, remove, review
])
export const roadmapQuery = z.object({
  view: z.enum(['all', 'open', 'mine', 'queue', 'blocked', ...stage.options]).default('mine'),
  q: z.string().trim().max(160).optional(), ref: text(300).optional(),
  owner: id.optional(), agent: id.optional(), offset: z.number().int().min(0).default(0)
})

export type Plan = {
  topic: number; title: string; owner: number; ownerName: string; area: string | null; version: number; creatorAgent: number | null
  stage: Stage; claimant: number | null; agentName: string | null; priority: z.infer<typeof priority> | null
  queued: number | null; blocker: string | null; result: string | null; pr: string | null
  shipped: number | null; release: string | null; updated: number; url: string
}
type Resource = {
  id: number; kind: z.infer<typeof link>['kind'] | 'github'; value: string; url: string; label: string
  member: number | null; agent: number | null; created: number | null; stage: Stage | null; status: string | null
}

const summary = `SELECT w.topic,w.title,w.owner,m.name AS ownerName,a.name AS area,w.stage,w.version,w.agent AS creatorAgent,
  w.claimant,c.name AS agentName,w.priority,w.queued,w.blocker,w.result,w.pr,w.release,w.shipped,w.updated`
const source = `FROM work_state w JOIN members m ON m.id=w.owner LEFT JOIN agents c ON c.id=w.claimant
  LEFT JOIN areas a ON a.id=w.area WHERE w.project=? AND w.version IS NOT NULL`
const address = (project: number, topic: number) => origin.origin + '/?project=' + project + '&view=roadmap&topic=' + topic

export function roadmap(project: number, member: number, query: z.infer<typeof roadmapQuery>, limit = 40) {
  const where = [source]
  const values: (string | number)[] = [project]
  const { view, owner, agent, ref, q, offset } = query
  if (view === 'mine') {
    where.push("w.owner=? AND w.status!='done' AND w.stage IN ('ready','building','review')")
    values.push(member)
  } else if (view === 'queue') where.push("w.status IN ('planned','active') AND w.stage IN ('ready','building')")
  else if (view === 'open') where.push("w.status!='done'")
  else if (view === 'blocked') where.push('w.blocker IS NOT NULL')
  else if (view !== 'all') { where.push('w.stage=?'); values.push(view) }
  if (owner) { where.push('w.owner=?'); values.push(owner) }
  if (agent) { where.push('w.claimant=?'); values.push(agent) }
  if (ref) {
    where.push('EXISTS (SELECT 1 FROM work_refs WHERE topic=w.topic AND ref=?)')
    values.push(parseRef(ref, project))
  }
  for (const word of q?.split(/\s+/).filter(Boolean).slice(0, 8) ?? []) {
    where.push(`(instr(lower(concat_ws(' ',w.title,w.body,m.name,c.name,a.name,w.release,w.result,w.blocker)),lower(?))
      OR EXISTS (SELECT 1 FROM work_refs r LEFT JOIN topics d ON r.kind='topic' AND d.id=r.ref AND d.project=w.project
        LEFT JOIN handoffs h ON h.topic=d.id WHERE r.topic=w.topic
        AND instr(lower(concat_ws(' ',r.ref,r.label,coalesce(h.title,d.title))),lower(?))))`)
    values.push(word, word)
  }
  const order = view === 'shipped' ? 'w.shipped DESC' : `${view === 'mine' ? "w.blocker IS NOT NULL DESC,w.stage='review' DESC," : ''}
    CASE w.priority WHEN 'high' THEN 1 WHEN 'normal' THEN 2 WHEN 'low' THEN 3 ELSE 4 END,w.queued,w.updated DESC`
  const rows = db.prepare(`${summary},count(*) OVER () AS total,
      (SELECT ref FROM work_refs WHERE topic=w.topic AND kind='design' ORDER BY rowid LIMIT 1) AS design,
      (SELECT count(*) FROM thread_replies WHERE topic=w.topic AND activity=0) AS replies
    ${where.join(' AND ')} ORDER BY ${order},w.topic DESC LIMIT ? OFFSET ?`)
    .all(...values, limit, offset)
  return rows.map(row => ({ ...row, url: address(project, Number(row.topic)) })) as (Plan & {
    total: number; design: string | null; replies: number
  })[]
}

function current(project: number, topic: number) {
  const row = db.prepare(`${summary},w.body,w.status ${source} AND w.topic=?`).get(project, topic)
  if (!row) throw new Problem('Roadmap item not found.', 404)
  return row as Omit<Plan, 'url'> & { body: string; status: string }
}

export function planDetail(project: number, topic: number) {
  const row = current(project, topic)
  const links = db.prepare(`SELECT r.rowid AS id,r.kind,r.ref AS value,r.member,r.agent,r.created,
      coalesce(w.title,d.title,r.label,'') AS label,w.stage,w.status
    FROM work_refs r LEFT JOIN topics d ON r.kind='topic' AND d.id=r.ref AND d.project=?
    LEFT JOIN work_state w ON w.topic=d.id WHERE r.topic=? ORDER BY r.rowid`).all(project, topic).map(r => {
    const value = String(r.value)
    const url = r.kind === 'topic' ? r.stage ? address(project, Number(value)) : origin.origin + '/?project=' + project + '&topic=' + value
      : r.kind === 'link' || r.kind === 'design' ? value : 'https://github.com/' + value.replace('#', r.kind === 'pull' ? '/pull/' : '/issues/')
    return { ...r, url }
  }) as Resource[]
  return { ...row, url: address(project, topic), links }
}
export type PlanDetail = ReturnType<typeof planDetail>

function github(project: number, value: string, kind: 'pull' | 'issue') {
  const url = URL.parse(value)
  if (url && url.pathname.split('/')[3]?.toLowerCase() !== (kind === 'pull' ? 'pull' : 'issues')) {
    throw new Problem(kind === 'pull' ? 'Use a pull request URL.' : 'Use an issue URL.')
  }
  return parseRef(value, project)
}

function addLink(project: number, topic: number, author: Author, input: z.infer<typeof link>, now: number) {
  const { kind, label } = input
  let ref = String(input.value)
  const url = URL.parse(ref)
  if (kind === 'topic') {
    if (url) {
      if (url.origin !== origin.origin || url.searchParams.get('project') !== String(project)) throw new Problem('Choose a thread in this project.')
      ref = url.searchParams.get('topic') ?? ''
    }
    const dest = Number(ref)
    if (!Number.isSafeInteger(dest) || dest === topic || !db.prepare('SELECT 1 FROM topics WHERE project=? AND id=?').get(project, dest)) {
      throw new Problem('Choose another thread in this project.')
    }
    ref = String(dest)
  } else if (kind === 'design' || kind === 'link') {
    if (!url || url.protocol !== 'https:' || url.username || url.password) throw new Problem('Use an HTTPS link without credentials.')
    ref = url.href
  } else ref = github(project, ref, kind)
  const saved = db.prepare(`INSERT OR IGNORE INTO work_refs(topic,ref,kind,label,member,agent,created)
    VALUES (?,?,?,?,?,?,?)`).run(topic, ref, kind, label, author.member, author.agent, now)
  if (!saved.changes) return null
  if (label) return label
  if (kind === 'link' || kind === 'design') return new URL(ref).hostname
  return kind === 'topic' ? 'thread #' + ref : ref
}

function record(project: number, topic: number, version: number, author: Author, action: string, body: string, now: number, snapshot?: object) {
  db.prepare('UPDATE topics SET updated=? WHERE id=?').run(now, topic)
  const reply = db.prepare('INSERT INTO replies(topic,member,agent,body,created) VALUES (?,?,?,?,?)')
    .run(topic, author.member, author.agent, body, now).lastInsertRowid
  db.prepare('INSERT INTO handoff_events(topic,version,action,reply,snapshot) VALUES (?,?,?,?,?)')
    .run(topic, version, action, reply, snapshot ? JSON.stringify(snapshot) : null)
  indexLinks(project, topic, body, Number(reply))
}

export function startPlan(project: number, topic: number, author: Author, now: number, links: z.infer<typeof linkList> = []) {
  const item = db.prepare(`SELECT title,body,coalesce((SELECT title FROM mocks WHERE topic=topics.id AND reply IS NULL),
    (SELECT alt FROM screenshots WHERE topic=topics.id AND reply IS NULL AND alt!='' ORDER BY id LIMIT 1))
    AS caption FROM topics WHERE id=? AND project=?`).get(topic, project)!
  const title = item.title === 'Message' ? String(item.caption || item.body).split('\n')[0].slice(0, 140) || null : null
  db.prepare('INSERT INTO handoffs(topic,version,title) VALUES (?,1,?)').run(topic, title)
  for (const l of links) addLink(project, topic, author, l, now)
  record(project, topic, 1, author, 'suggest', 'Added to the roadmap for discussion.', now)
}

export function addToRoadmap(project: number, topic: number, author: Author) {
  transaction(() => {
    const t = db.prepare(`SELECT t.kind,w.owner,w.status,h.version FROM topics t LEFT JOIN work_items w ON w.topic=t.id
      LEFT JOIN handoffs h ON h.topic=t.id WHERE t.project=? AND t.id=? AND t.kind IN ('discussion','work')`).get(project, topic)
    if (!t) throw new Problem('Choose a discussion or a Board item in this project.', 404)
    if (t.version) return
    if (t.owner && t.owner !== author.member) throw new Problem('Only the owner can add this work to the roadmap.', 403)
    if (t.status && t.status !== 'planned') throw new Problem('Move this item to Planned before adding it to the roadmap.')
    db.prepare(`INSERT INTO work_items(topic,owner) VALUES (?,?) ON CONFLICT(topic) DO UPDATE SET owner=excluded.owner`)
      .run(topic, author.member)
    startPlan(project, topic, author, Date.now())
  })
  events.emit('change', project)
  return { topic }
}

export function changeHandoff(project: number, topic: number, author: Author, version: number,
  input: z.infer<typeof humanAction> | z.infer<typeof agentAction>) {
  const saved = transaction(() => {
    const row = current(project, topic)
    if (row.version !== version) throw new Problem('This handoff changed. Review the latest version before trying again.', 409)
    if (row.owner !== author.member) throw new Problem('Only the owner or their assigned agent can change this handoff.', 403)
    const { stage } = row
    if (author.agent) {
      const linking = input.action === 'link' || input.action === 'unlink'
      const claimed = author.agent === row.claimant && (stage === 'building' || (linking && stage === 'review'))
      if (input.action !== 'claim' && !(linking && stage === 'discuss') && !claimed) {
        throw new Problem('Use the agent that claimed this handoff.', 403)
      }
    }
    const now = Date.now()
    let note: string
    let snapshot
    switch (input.action) {
      case 'edit': {
        if (stage !== 'discuss') throw new Problem('Recall the handoff before editing the brief.')
        const owner = db.prepare('SELECT name FROM members WHERE id=?').get(input.owner)
        if (!owner) throw new Problem('Choose a workspace member.')
        if (input.area !== undefined) {
          if (input.area && !db.prepare('SELECT 1 FROM areas WHERE id=? AND project=?').get(input.area, project)) throw new Problem('Choose an area in this project.')
          db.prepare('UPDATE work_items SET area=? WHERE topic=?').run(input.area, topic)
        }
        db.prepare('UPDATE handoffs SET title=?,brief=? WHERE topic=?').run(input.title, input.body, topic)
        // The original discussion remains intact and keeps its backlinks.
        const original = db.prepare('SELECT body FROM topics WHERE id=?').get(topic)!
        indexLinks(project, topic, original.body + '\n' + input.body)
        note = 'Updated the brief.' + (input.owner === row.owner ? '' : ' Owner is now ' + owner.name + '.')
        row.owner = input.owner
        break
      }
      case 'queue':
        if (stage !== 'discuss' && stage !== 'ready') throw new Problem('This handoff is no longer available to queue.')
        if (!row.body.trim()) throw new Problem('Write a brief before queuing this item.')
        if (row.priority === input.priority) return planDetail(project, topic)
        if (stage === 'discuss') {
          row.queued = now
          snapshot = { title: row.title, body: row.body, owner: row.owner }
          note = 'Queued for an agent at ' + input.priority + ' priority.'
        } else note = 'Changed priority to ' + input.priority + '.'
        row.priority = input.priority
        break
      case 'claim':
        if (stage !== 'ready') throw new Problem('Only queued work can be claimed.', 409)
        row.status = 'active'
        row.claimant = author.agent
        note = 'Claimed the handoff.'
        break
      case 'progress':
        note = input.message
        break
      case 'block':
        row.blocker = input.reason
        note = 'Blocked · ' + input.reason
        break
      case 'resume':
        if (!row.blocker) throw new Problem('This handoff is already in progress.')
        row.blocker = null
        note = 'Resumed work.'
        break
      case 'release':
        row.claimant = row.blocker = null
        row.status = 'planned'
        note = 'Returned to the queue · ' + input.reason
        break
      case 'link': {
        const added = input.links.map(l => addLink(project, topic, author, l, now)).filter(Boolean)
        if (!added.length) return planDetail(project, topic)
        note = 'Linked ' + added.join(', ') + '.'
        break
      }
      case 'unlink': {
        const entry = db.prepare('SELECT ref,agent,kind,label FROM work_refs WHERE topic=? AND rowid=?').get(topic, input.id)
        if (!entry) throw new Problem('Link not found.', 404)
        if (author.agent && entry.agent !== author.agent) throw new Problem('Only remove links you added.', 403)
        if (entry.ref === row.pr) throw new Problem('Change the review result or recall this handoff first.')
        db.prepare('DELETE FROM work_refs WHERE topic=? AND rowid=?').run(topic, input.id)
        note = 'Removed ' + (entry.label || (entry.kind === 'topic' ? 'thread #' : '') + entry.ref) + '.'
        break
      }
      case 'review':
        if (stage === 'shipped') throw new Problem('Reopen this release first.')
        if (!input.pr && !input.result) throw new Problem('Include a result, link or pull request for review.')
        row.pr = input.pr ? github(project, input.pr, 'pull') : null
        if (row.pr) {
          addLink(project, topic, author, { kind: 'pull', value: row.pr, label: '' }, now)
          db.prepare("UPDATE work_refs SET kind='pull' WHERE topic=? AND ref=?").run(topic, row.pr)
        }
        row.result = input.result ?? null
        row.status = 'review'
        row.blocker = null
        note = 'Ready for review · ' + [row.pr, row.result].filter(Boolean).join(' · ')
        break
      case 'ship':
        if (stage !== 'review') throw new Problem('Submit a result for review first.')
        row.status = 'done'
        row.release = input.release
        row.shipped = now
        note = 'Confirmed delivery · ' + row.release
        break
      case 'recall':
        if (stage === 'discuss') throw new Problem('Already in discussion.')
        row.status = 'planned'
        row.claimant = row.queued = row.shipped = null
        row.priority = row.blocker = row.result = row.pr = row.release = null
        note = stage === 'shipped' ? 'Reopened for discussion.' : 'Recalled the handoff and returned to discussion.'
        break
    }
    db.prepare('UPDATE work_items SET status=?,owner=? WHERE topic=?').run(row.status, row.owner, topic)
    db.prepare(`UPDATE handoffs SET priority=?,queued=?,claimant=?,blocker=?,result=?,pr=?,release=?,shipped=?,
      version=version+1 WHERE topic=?`).run(row.priority, row.queued, row.claimant, row.blocker, row.result, row.pr, row.release, row.shipped, topic)
    record(project, topic, version + 1, author, input.action, note, now, snapshot)
    return planDetail(project, topic)
  })
  events.emit('change', project)
  return saved
}
