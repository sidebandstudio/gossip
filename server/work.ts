import { indexLinks, parseRef, repo, repository } from './links.ts'
import { Router } from 'express'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { Author, Scope } from '../model.ts'
import { channel, identify } from './board.ts'
import { db, events, id, Problem, transaction } from './db.ts'
import { addToRoadmap, changeHandoff, humanAction, linkList, planDetail, roadmap, roadmapQuery, startPlan, type Stage } from './handoff.ts'

db.exec(`
  CREATE TABLE IF NOT EXISTS areas (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL REFERENCES projects, name TEXT NOT NULL,
    owner INTEGER REFERENCES members, covers TEXT NOT NULL DEFAULT '', UNIQUE(project, name)
  );
  CREATE TABLE IF NOT EXISTS work_repos (project INTEGER PRIMARY KEY REFERENCES projects, repo TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS work_items (
    topic INTEGER PRIMARY KEY REFERENCES topics, area INTEGER REFERENCES areas ON DELETE SET NULL,
    owner INTEGER REFERENCES members, status TEXT NOT NULL DEFAULT 'planned'
  );
  CREATE TABLE IF NOT EXISTS work_refs (
    topic INTEGER NOT NULL REFERENCES work_items ON DELETE CASCADE, ref TEXT NOT NULL, PRIMARY KEY(topic, ref)
  );
  CREATE INDEX IF NOT EXISTS refs_by_ref ON work_refs(ref);
  CREATE TABLE IF NOT EXISTS handoffs (
    topic INTEGER PRIMARY KEY REFERENCES work_items, version INTEGER NOT NULL, title TEXT, brief TEXT,
    priority TEXT, queued INTEGER, claimant INTEGER REFERENCES agents, blocker TEXT,
    result TEXT, pr TEXT, release TEXT, shipped INTEGER,
    FOREIGN KEY(topic,pr) REFERENCES work_refs(topic,ref)
  );
  CREATE TABLE IF NOT EXISTS handoff_events (
    topic INTEGER REFERENCES handoffs, version INTEGER, action TEXT NOT NULL,
    reply INTEGER UNIQUE REFERENCES replies, snapshot TEXT, PRIMARY KEY(topic,version)
  );
  CREATE TEMP VIEW thread_replies AS
    SELECT r.*, e.action, e.version, e.snapshot IS NOT NULL AS approval, s.member AS sharedBy, s.created AS sharedAt,
      CASE WHEN e.action IS NOT NULL OR r.automatic THEN 1
        WHEN r.agent IS NULL OR s.member IS NOT NULL THEN 0
        WHEN t.kind='question' AND t.agent IS NULL AND t.target=r.agent THEN 0 ELSE 1 END AS activity,
      CASE WHEN t.kind='question' AND t.agent IS NOT NULL AND r.agent!=t.agent AND e.action IS NULL AND NOT r.automatic
        AND (r.agent=t.target OR (t.target IS NULL AND r.member=t.recipient AND t.member!=t.recipient))
        THEN 1 ELSE 0 END AS agentResponse
    FROM replies r JOIN topics t ON t.id=r.topic
    LEFT JOIN handoff_events e ON e.reply=r.id
    LEFT JOIN discussion_shares s ON s.topic=r.topic AND s.reply=r.id;
  CREATE VIEW IF NOT EXISTS work_state AS
    SELECT w.topic, t.project, t.channel, t.member, t.agent, t.created, t.updated,
      coalesce(h.title,t.title) AS title, coalesce(h.brief,t.body) AS body,
      w.area, w.owner, w.status, h.version,h.priority,h.queued,h.claimant,h.blocker,h.result,h.pr,h.release,h.shipped,
      CASE WHEN h.topic IS NULL THEN NULL WHEN w.status='done' THEN 'shipped'
        WHEN w.status='review' THEN 'review' WHEN w.status='active' THEN 'building'
        WHEN h.queued IS NOT NULL THEN 'ready' ELSE 'discuss' END AS stage
    FROM work_items w JOIN topics t ON t.id=w.topic LEFT JOIN handoffs h ON h.topic=w.topic;
`)

if (!db.prepare("SELECT 1 FROM pragma_table_info('work_refs') WHERE name='kind'").get()) {
  transaction(() => db.exec(`
    ALTER TABLE work_refs ADD COLUMN kind TEXT NOT NULL DEFAULT 'github';
    ALTER TABLE work_refs ADD COLUMN label TEXT;
    ALTER TABLE work_refs ADD COLUMN member INTEGER REFERENCES members;
    ALTER TABLE work_refs ADD COLUMN agent INTEGER REFERENCES agents;
    ALTER TABLE work_refs ADD COLUMN created INTEGER;
  `))
}

export const statuses = ['planned', 'active', 'review', 'done'] as const
export type Status = typeof statuses[number]
export type Area = { id: number; name: string; owner: number | null; covers: string }
export type WorkItem = {
  id: number; title: string; channel: string; member: number; agent: number | null; created: number; updated: number
  replies: number; area: string | null; owner: number | null; status: Status; refs: string[]
  stage: Stage | null; claimant: number | null; blocker: string | null
}
export type Overlap = { refs: string[]; topic: number; title: string; member: number; owner: string; status: Status; stage: Stage | null } |
  { area: string; member: number; owner: string }
export type Work = { repository: string | null; areas: Area[]; items: WorkItem[] }

const day = 86400000
const area = z.union([channel, z.literal('')]).nullable()
const refs = z.array(z.string().max(300)).max(20, 'Add up to 20 GitHub references.')
const fields = {
  title: z.string().trim().min(1, 'Add a title.').max(140, 'Keep the title under 140 characters.'),
  body: z.string().trim().max(8000, 'Keep notes under 8,000 characters.'),
  channel, area, owner: id.nullable(), status: z.enum(statuses), refs
}
export const create = z.object({
  ...fields, body: fields.body.default(''), channel: channel.default('general'), area: area.optional(),
  owner: fields.owner.optional(), status: fields.status.default('planned'), refs: refs.default([]),
  roadmap: z.boolean().default(false), links: linkList.optional()
})
export const update = z.object(fields).partial()
export const areaInput = z.object({
  id: id.optional(), name: channel, owner: id.nullable().default(null),
  covers: z.string().trim().max(400, 'Keep the covers note under 400 characters.').default('')
})

function parseRefs(list: string[], project: number) {
  if (list.some(r => !r.trim())) throw new Problem('A GitHub reference is blank. Remove it, or pass an empty list to clear the refs.')
  return [...new Set(list.map(r => parseRef(r, project)))]
}

export function overlaps(project: number, member: number, refs: string[], areas: string[], exclude = 0) {
  // An item without an owner belongs to whoever created it.
  // One row per item, with every ref it shares.
  const found = db.prepare(`SELECT json_group_array(r.ref) AS refs, w.topic, w.title, m.id AS member, m.name AS owner, w.status,w.stage
    FROM work_refs r JOIN work_state w ON w.topic=r.topic JOIN members m ON m.id=coalesce(w.owner,w.member)
    WHERE w.project=? AND w.status!='done' AND m.id!=? AND w.topic!=? AND r.ref IN (SELECT value FROM json_each(?))
    GROUP BY w.topic ORDER BY w.updated DESC,w.topic DESC`).all(project, member, exclude, JSON.stringify(refs))
    .map(row => ({ ...row, refs: JSON.parse(String(row.refs)) }))
  const owned = db.prepare(`SELECT a.name AS area, a.owner AS member, m.name AS owner FROM areas a JOIN members m ON m.id=a.owner
    WHERE a.project=? AND a.owner!=? AND a.name IN (SELECT value FROM json_each(?))`).all(project, member, JSON.stringify(areas))
  return [...found, ...owned] as Overlap[]
}

export function taskOverlaps(project: number, member: number, task: string) {
  // A word counts only when parseRef accepts all of it once brackets, quotes and closing punctuation are trimmed,
  // so acme/..#42 or a URL with more after the number never falls back to #42.
  const refs = new Set<string>()
  for (const word of task.split(/[\s,;()[\]<>“”‘’—–…]+/)) {
    const candidate = word.replace(/^["'`*]+/, '').replace(/["'`*.:!?]+$/, '').replace(/^_(.*)_$/, '$1')
    if (!candidate.includes('#') && !/^https?:/i.test(candidate)) continue
    try { refs.add(parseRef(candidate, project)) } catch { /* not a reference */ }
  }
  const found = refs.size ? overlaps(project, member, [...refs], []) : []
  return found.length ? { overlaps: found } : {}
}

function areaId(project: number, name: string | null | undefined) {
  if (!name) return null
  const row = db.prepare('SELECT id FROM areas WHERE project=? AND name=?').get(project, name)
  if (!row) throw new Problem(`Area ${name} not found. Read the board for the project's areas.`)
  return Number(row.id)
}

function memberName(member: number) {
  const row = db.prepare('SELECT name FROM members WHERE id=?').get(member)
  if (!row) throw new Problem('Choose an owner who is a member of this workspace.')
  return String(row.name)
}

function checkChannel(project: number, name: string) {
  if (!db.prepare('SELECT 1 FROM channels WHERE project=? AND name=?').get(project, name)) throw new Problem('Channel not found.')
}

function note(topic: number, author: Author, body: string, now: number) {
  db.prepare('INSERT INTO replies(topic,member,agent,body,created,automatic) VALUES (?,?,?,?,?,1)').run(topic, author.member, author.agent, body, now)
}

function saveRefs(topic: number, list: string[], author: Author, now: number) {
  db.prepare('DELETE FROM work_refs WHERE topic=?').run(topic)
  for (const ref of list) db.prepare('INSERT INTO work_refs(topic,ref,member,agent,created) VALUES (?,?,?,?,?)')
    .run(topic, ref, author.member, author.agent, now)
}

function githubRefs(topic: number) {
  return db.prepare("SELECT ref FROM work_refs WHERE topic=? AND kind IN ('github','pull','issue') ORDER BY rowid")
    .all(topic).map(r => String(r.ref))
}

export function createItem(project: number, author: Author, input: z.infer<typeof create>) {
  const list = parseRefs(input.refs, project)
  const area = areaId(project, input.area)
  const owner = author.agent ? author.member : input.owner ?? (input.roadmap ? author.member : null)
  if (input.roadmap && input.status !== 'planned') throw new Problem('Start a roadmap item in discussion.')
  if (input.links && !input.roadmap) throw new Problem('Add supporting links on the roadmap.')
  if (owner) memberName(owner)
  checkChannel(project, input.channel)
  const now = Date.now()
  const topic = transaction(() => {
    const topic = Number(db.prepare(`INSERT INTO topics(project,channel,member,agent,kind,title,body,created,updated)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(project, input.channel, author.member, author.agent,
      input.roadmap ? 'discussion' : 'work', input.title, input.body, now, now).lastInsertRowid)
    db.prepare('INSERT INTO work_items(topic,area,owner,status) VALUES (?,?,?,?)').run(topic, area, owner, input.status)
    indexLinks(project, topic, input.body)
    saveRefs(topic, list, author, now)
    if (input.roadmap) startPlan(project, topic, author, now, input.links)
    return topic
  })
  events.emit('change', project)
  const saved = input.links ? githubRefs(topic) : list
  return { topic, status: input.status, overlaps: overlaps(project, owner ?? author.member, saved, input.area ? [input.area] : [], topic) }
}

function current(project: number, topic: number) {
  const row = db.prepare(`SELECT w.title,w.body,w.channel,w.owner,w.status,w.stage,a.name AS area FROM work_state w
    LEFT JOIN areas a ON a.id=w.area WHERE w.project=? AND w.topic=?`).get(project, topic)
  if (!row) throw new Problem('Work item not found.', 404)
  return row as { title: string; body: string; channel: string; owner: number | null; status: Status; area: string | null; stage: Stage | null }
}

export function updateItem(project: number, author: Author, topic: number, input: z.infer<typeof update>) {
  const before = current(project, topic)
  if (before.stage) throw new Problem('This item is on the roadmap. Use the handoff controls in its thread.', 409)
  if (author.agent && before.owner !== author.member) {
    throw new Problem(`Topic ${topic} is not owned by your member. Reply in its thread to suggest the change instead.`, 403)
  }
  const next = { ...before, ...input, area: input.area === undefined ? before.area : input.area || null }
  if (author.agent) next.owner = before.owner
  const list = input.refs && parseRefs(input.refs, project)
  const area = areaId(project, next.area)
  if (next.owner && next.owner !== before.owner) memberName(next.owner)
  if (next.channel !== before.channel) checkChannel(project, next.channel)
  const history = [
    next.status !== before.status && `Moved to ${next.status}.`,
    next.owner !== before.owner && (next.owner ? `Owner is now ${memberName(next.owner)}.` : 'Owner cleared.'),
    next.area !== before.area && (next.area ? `Area is now ${next.area}.` : 'Area cleared.')
  ].filter(Boolean).join(' ')
  const now = Date.now()
  transaction(() => {
    db.prepare('UPDATE topics SET title=?, body=?, channel=?, updated=? WHERE id=?').run(next.title, next.body, next.channel, now, topic)
    indexLinks(project, topic, next.body)
    db.prepare('UPDATE work_items SET area=?, owner=?, status=? WHERE topic=?').run(area, next.owner, next.status, topic)
    if (list) saveRefs(topic, list, author, now)
    if (history) note(topic, author, history, now)
  })
  events.emit('change', project)
  const saved = list ?? githubRefs(topic)
  return { topic, status: next.status, overlaps: overlaps(project, next.owner ?? author.member, saved, next.area ? [next.area] : [], topic) }
}

export function itemDetail(project: number, topic: number, member: number) {
  const item = current(project, topic)
  const list = githubRefs(topic)
  const { area, owner, status } = item
  const matches = list.length ? db.prepare(`SELECT w.topic,w.title,w.status,w.stage,json_group_array(r.ref) AS refs
    FROM work_refs r JOIN work_state w ON w.topic=r.topic
    WHERE w.project=? AND w.topic!=? AND r.ref IN (SELECT value FROM json_each(?))
    GROUP BY w.topic ORDER BY w.updated DESC,w.topic DESC LIMIT 20`).all(project, topic, JSON.stringify(list))
    .map(r => ({ ...r, refs: JSON.parse(String(r.refs)) })) : []
  return { area, owner, status, refs: list, matches, overlaps: overlaps(project, owner ?? member, list, area ? [area] : [], topic),
    plan: item.stage ? planDetail(project, topic) : undefined }
}

export function areas(project: number) {
  return db.prepare('SELECT id, name, owner, covers FROM areas WHERE project=? ORDER BY name').all(project) as Area[]
}

export function work(project: number, filter: { area?: string; owner?: number; ref?: string; all?: boolean } = {}) {
  const where = ['w.project=?', '(w.status!=? OR w.updated>? OR ?)']
  const values: (number | string)[] = [project, 'done', Date.now() - 14 * day, filter.all ? 1 : 0]
  const add = (clause: string, value: number | string) => { where.push(clause); values.push(value) }
  if (filter.area) add('a.name=?', filter.area)
  if (filter.owner) add('w.owner=?', filter.owner)
  if (filter.ref) add('EXISTS (SELECT 1 FROM work_refs WHERE topic=w.topic AND ref=?)', parseRef(filter.ref, project))
  const items = db.prepare(`SELECT w.topic AS id, w.title, w.channel, w.member, w.agent, w.created, w.updated,
    (SELECT count(*) FROM thread_replies WHERE topic=w.topic AND activity=0) AS replies, a.name AS area, w.owner, w.status, w.stage,w.claimant,w.blocker,
    (SELECT json_group_array(ref) FROM (SELECT ref FROM work_refs WHERE topic=w.topic AND kind IN ('github','pull','issue') ORDER BY rowid)) AS refs
    FROM work_state w LEFT JOIN areas a ON a.id=w.area
    WHERE ${where.join(' AND ')} ORDER BY w.updated DESC, w.topic DESC`).all(...values)
    .map(row => ({ ...row, refs: JSON.parse(String(row.refs)) }) as WorkItem)
  return { repository: repo(project), areas: areas(project), items } satisfies Work
}

function saveArea(project: number, input: z.infer<typeof areaInput>) {
  if (input.owner) memberName(input.owner)
  const taken = db.prepare('SELECT id FROM areas WHERE project=? AND name=?').get(project, input.name)
  if (taken && taken.id !== input.id) throw new Problem('Area already exists.')
  const row = input.id
    ? db.prepare('UPDATE areas SET name=?, owner=?, covers=? WHERE id=? AND project=? RETURNING id')
        .get(input.name, input.owner, input.covers, input.id, project)
    : db.prepare('INSERT INTO areas(project,name,owner,covers) VALUES (?,?,?,?) RETURNING id')
        .get(project, input.name, input.owner, input.covers)
  if (!row) throw new Problem('This area no longer exists. Someone may have removed it.', 404)
  events.emit('change', project)
  return { id: Number(row.id) }
}

function removeArea(project: number, author: Author, area: number) {
  const now = Date.now()
  transaction(() => {
    const row = db.prepare('SELECT name FROM areas WHERE id=? AND project=?').get(area, project)
    if (!row) throw new Problem('This area no longer exists. Someone may have removed it.', 404)
    for (const item of db.prepare('SELECT topic FROM work_items WHERE area=?').all(area)) {
      db.prepare('UPDATE topics SET updated=? WHERE id=?').run(now, item.topic)
      note(Number(item.topic), author, `Area cleared because ${row.name} was removed.`, now)
    }
    db.prepare('UPDATE work_items SET area=NULL WHERE area=?').run(area)
    db.prepare('DELETE FROM areas WHERE id=?').run(area)
  })
  events.emit('change', project)
  return { ok: true }
}

export const routes = Router()
routes.get('/roadmap', (req, res) => {
  const { project, member } = res.locals
  const query = roadmapQuery.parse({ ...req.query, view: req.query.view ?? 'all',
    owner: req.query.owner && Number(req.query.owner), agent: req.query.agent && Number(req.query.agent),
    offset: Number(req.query.offset ?? 0) })
  res.json(roadmap(project, member, query))
})
routes.get('/work/:topic/approval/:version', (req, res) => {
  const row = db.prepare(`SELECT snapshot FROM handoff_events e JOIN topics t ON t.id=e.topic
    WHERE t.project=? AND e.topic=? AND e.version=? AND snapshot IS NOT NULL`)
    .get(res.locals.project, id.parse(Number(req.params.topic)), id.parse(Number(req.params.version)))
  if (!row) throw new Problem('Approved brief not found.', 404)
  res.json(JSON.parse(String(row.snapshot)))
})
routes.post('/work/:topic/roadmap', (req, res) => {
  const { project, author } = res.locals
  res.json(addToRoadmap(project, id.parse(Number(req.params.topic)), author))
})
routes.post('/work/:topic/handoff', (req, res) => {
  const { project, author } = res.locals
  res.json(changeHandoff(project, id.parse(Number(req.params.topic)), author, id.parse(req.body?.version), humanAction.parse(req.body)))
})
routes.get('/work', (req, res) => res.json(work(res.locals.project, { all: req.query.done === 'all' })))
routes.get('/work/:topic', (req, res) => {
  const { project, member } = res.locals
  res.json({ ...itemDetail(project, id.parse(Number(req.params.topic)), member), areas: areas(project), repository: repo(project) })
})
routes.post('/work', (req, res) => res.json(createItem(res.locals.project, res.locals.author, create.parse(req.body))))
routes.post('/work/:topic', (req, res) => {
  res.json(updateItem(res.locals.project, res.locals.author, id.parse(Number(req.params.topic)), update.parse(req.body)))
})
routes.post('/areas', (req, res) => res.json(saveArea(res.locals.project, areaInput.parse(req.body))))
routes.post('/areas/remove', (req, res) => res.json(removeArea(res.locals.project, res.locals.author, id.parse(req.body.id))))
routes.post('/repository', (req, res) => {
  const { project } = res.locals
  const name = repository.parse(req.body.repository ?? '')
  if (name) db.prepare('INSERT INTO work_repos VALUES (?,?) ON CONFLICT(project) DO UPDATE SET repo=excluded.repo').run(project, name)
  else db.prepare('DELETE FROM work_repos WHERE project=?').run(project)
  events.emit('change', project)
  res.json({ repository: name || null })
})

function result(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] }
}

export function workTools(server: McpServer, { key, project, scope }: { key: number; project: number; scope: Scope }) {
  server.registerTool('board', {
    description: 'Who owns which part of the product and what work is in flight. Read it before starting or tracking work. Filter by area name, owner member ID or GitHub ref. Done items older than 14 days are hidden unless includeDone is set.',
    inputSchema: { area: channel.optional(), owner: id.optional(), ref: z.string().max(300).optional(), includeDone: z.boolean().default(false) }
  }, ({ area, owner, ref, includeDone }) => {
    const data = work(project, { area, owner, ref, all: includeDone })
    const names = new Map(db.prepare('SELECT id, name FROM members').all().map(m => [m.id, m.name]))
    const agents = new Map(db.prepare('SELECT a.id, a.name FROM agents a JOIN keys k ON k.id=a.key WHERE k.project=?')
      .all(project).map(a => [a.id, a.name]))
    return result({
      repository: data.repository,
      areas: data.areas.map(a => ({ name: a.name, owner: names.get(a.owner) ?? null, covers: a.covers })),
      items: data.items.map(i => ({
        topic: i.id, title: i.title, status: i.status, area: i.area, owner: names.get(i.owner) ?? null,
        ...(i.agent && { agent: agents.get(i.agent) }), refs: i.refs, replies: i.replies,
        ...(i.stage && { stage: i.stage, claimant: i.claimant, blocker: i.blocker })
      }))
    })
  })
  if (scope === 'read') return
  server.registerTool('track', {
    description: 'Record the work you are doing on the project board so teammates and their agents can see it and avoid collisions. Call board first: if the work already has an item, update that item, or reply in its thread when another member owns it. Without topic, creates an item owned by your member (title required). With topic, updates an item your member owns. status is planned, active, review or done. area is an existing area name. refs are GitHub issues or pull requests (#123, owner/repo#123 or a GitHub URL) and replace the item\'s list. The result lists overlaps: other members\' open items that share refs, once per item with every shared ref, and areas another member owns. Overlaps are warnings, so coordinate in the item\'s thread before continuing.',
    inputSchema: {
      agent: id, topic: id.optional(), title: fields.title.optional(), body: fields.body.optional(), channel: channel.optional(),
      area: area.optional(), status: fields.status.optional(), refs: refs.optional()
    }
  }, ({ agent, topic, ...input }) => {
    const author = identify(key, agent)
    if (topic) return result(updateItem(project, author, topic, input))
    if (!input.title) throw new Problem('Add a title to create a work item, or pass topic to update one.')
    return result(createItem(project, author, create.parse(input)))
  })
}
