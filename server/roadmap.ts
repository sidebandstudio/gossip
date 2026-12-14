import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Router } from 'express'
import { z } from 'zod'
import type { Author, FocusItem, Scope } from '../model.ts'
import { identify, read } from './board.ts'
import { db, events, id, Problem, transaction } from './db.ts'
import { indexLinks, origin } from './links.ts'
import { parseRef } from './work.ts'

// A feature is a discussion. The plan and its handoff live separately from chat,
// so a message, an agent check-in or an ordinary work item cannot authorize work.
db.exec(`
  CREATE TABLE IF NOT EXISTS features (
    topic INTEGER PRIMARY KEY REFERENCES topics, owner INTEGER NOT NULL REFERENCES members,
    stage TEXT NOT NULL DEFAULT 'discuss', priority TEXT, agent INTEGER REFERENCES agents,
    pr TEXT, release TEXT, approvedBy INTEGER REFERENCES members, queued INTEGER,
    title TEXT, body TEXT, blocker TEXT, shipped INTEGER, version INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS feature_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT, topic INTEGER NOT NULL REFERENCES features,
    kind TEXT NOT NULL, value TEXT NOT NULL, label TEXT NOT NULL,
    member INTEGER NOT NULL REFERENCES members, agent INTEGER REFERENCES agents, created INTEGER NOT NULL,
    UNIQUE(topic,kind,value)
  );
  CREATE TABLE IF NOT EXISTS feature_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, topic INTEGER NOT NULL REFERENCES features,
    version INTEGER NOT NULL, member INTEGER NOT NULL REFERENCES members, agent INTEGER REFERENCES agents,
    action TEXT NOT NULL, detail TEXT NOT NULL, created INTEGER NOT NULL, reply INTEGER REFERENCES replies,
    UNIQUE(topic,version)
  );
  CREATE INDEX IF NOT EXISTS feature_targets ON feature_links(kind,value);
  CREATE VIEW IF NOT EXISTS feature_refs AS
    SELECT topic,pr AS ref FROM features WHERE pr IS NOT NULL
    UNION SELECT topic,value FROM feature_links WHERE kind IN ('issue','pull');
`)

const plan = z.object({ title: z.string().trim().min(1).max(140), body: z.string().trim().max(8000), owner: id })
const priority = z.enum(['high', 'normal', 'low'])
const ref = z.string().trim().min(1).max(300)
const link = z.object({
  kind: z.enum(['issue', 'pull', 'design', 'topic']), value: z.union([z.string().trim().min(1).max(2048), id]),
  label: z.string().trim().max(140).default('')
})
const links = z.array(link).min(1).max(20)
const change = z.discriminatedUnion('action', [
  plan.extend({ action: z.literal('edit') }),
  z.object({ action: z.literal('queue'), priority }),
  z.object({ action: z.literal('recall') }),
  z.object({ action: z.literal('link'), link }),
  z.object({ action: z.literal('unlink'), id }),
  z.object({ action: z.literal('review'), pr: ref }),
  z.object({ action: z.literal('ship'), release: z.string().trim().min(1).max(100) })
])
const needed = (error: string, max: number) => z.string({ error }).trim().min(1, error).max(max)
const agentChange = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim') }),
  z.object({ action: z.literal('progress'), message: needed('Pass message with what changed.', 1000) }),
  z.object({ action: z.literal('attach'), links }),
  z.object({ action: z.literal('unlink'), id }),
  z.object({ action: z.literal('block'), reason: needed('Pass reason with what you need from a person.', 500) }),
  z.object({ action: z.literal('resume') }),
  z.object({ action: z.literal('release'), reason: needed('Pass reason with why you are handing this back.', 500) }),
  z.object({ action: z.literal('review'), pr: needed('Pass pr with the shipping pull request.', 300) })
])

export type Actor = Author & { role: 'human' | 'agent'; memberName: string; agentName: string | null }
export type FeatureLink = z.infer<typeof link> & Actor & { value: string; id: number; created: number; url: string; status?: string }
export type FeatureEvent = Actor & {
  version: number; action: string; detail: string; created: number; reply: number | null
}
export type Feature = z.infer<typeof plan> & {
  ownerName: string; agentName: string | null; creator: number; creatorAgent: number | null
  topic: number; version: number; updated: number; stage: 'discuss' | 'ready' | 'building' | 'review' | 'shipped'
  priority: z.infer<typeof priority> | null; agent: number | null; approvedBy: number | null
  queued: number | null; shipped: number | null; blocker: string | null; pr: string | null; release: string | null
  links: FeatureLink[]; matches: { topic: number; title: string; status: string; ref: string }[]; replies: number
}

function checkOwner(owner: number) {
  if (!db.prepare('SELECT 1 FROM members WHERE id=?').get(owner)) throw new Problem('Choose a workspace member.')
}

function record(topic: number, version: number, author: Author, action: string, detail: string, now: number, reply?: number) {
  db.prepare(`INSERT INTO feature_events(topic,version,member,agent,action,detail,created,reply)
    VALUES (?,?,?,?,?,?,?,?)`).run(topic, version, author.member, author.agent, action, detail, now, reply ?? null)
}

// Trust the session or identified MCP key, never a role/name supplied by the caller.
const actorFields = `x.member,x.agent,m.name AS memberName,a.name AS agentName,
  CASE WHEN x.agent IS NULL THEN 'human' ELSE 'agent' END AS role`
const actorTables = 'JOIN members m ON m.id=x.member LEFT JOIN agents a ON a.id=x.agent'

export function featureHistory(project: number, topic: number, before?: number) {
  return db.prepare(`SELECT ${actorFields},x.version,x.action,x.detail,x.created,x.reply
    FROM feature_events x ${actorTables} JOIN topics t ON t.id=x.topic
    WHERE t.project=? AND x.topic=? AND x.version<? ORDER BY x.version DESC LIMIT 50`)
    .all(project, topic, before ?? Number.MAX_SAFE_INTEGER) as FeatureEvent[]
}

function create(project: number, author: Author, input: z.infer<typeof plan>, initial: z.infer<typeof link>[] = []) {
  checkOwner(input.owner)
  const now = Date.now()
  const topic = transaction(() => {
    const topic = Number(db.prepare(`INSERT INTO topics(project,channel,member,agent,kind,title,body,created,updated)
      VALUES (?,'general',?,?,'discussion',?,?,?,?)`).run(project, author.member, author.agent, input.title, input.body, now, now).lastInsertRowid)
    db.prepare('INSERT INTO features(topic,owner) VALUES (?,?)').run(topic, input.owner)
    for (const l of initial) attach(project, topic, l, author, now)
    record(topic, 1, author, 'suggest', 'Proposed ' + input.title, now)
    indexLinks(project, topic, input.body)
    return topic
  })
  events.emit('change', project)
  return { topic }
}

export function roadmap(project: number, topic?: number) {
  const rows = db.prepare(`SELECT f.topic,f.owner,f.stage,f.priority,f.agent,f.pr,f.release,f.approvedBy,f.queued,
    f.blocker,f.shipped,f.version,coalesce(f.title,t.title) AS title,coalesce(f.body,t.body) AS body,t.updated,
    m.name AS ownerName,a.name AS agentName,t.member AS creator,t.agent AS creatorAgent,(SELECT count(*) FROM replies WHERE topic=f.topic) AS replies
    FROM features f JOIN topics t ON t.id=f.topic JOIN members m ON m.id=f.owner LEFT JOIN agents a ON a.id=f.agent
    WHERE t.project=? AND (? IS NULL OR f.topic=?)
    ORDER BY CASE f.priority WHEN 'high' THEN 1 WHEN 'normal' THEN 2 WHEN 'low' THEN 3 ELSE 4 END,
    f.queued, t.updated DESC,f.topic DESC`).all(project, topic ?? null, topic ?? null) as unknown as Feature[]
  const links = db.prepare(`SELECT x.id,x.topic,x.kind,x.value,x.created,${actorFields},coalesce(f.title,dest.title,x.label) AS label,
      coalesce(f.stage,w.status) AS status,dest.kind AS topicKind
    FROM feature_links x ${actorTables} JOIN topics t ON t.id=x.topic
    LEFT JOIN topics dest ON x.kind='topic' AND dest.id=x.value AND dest.project=t.project
    LEFT JOIN features f ON f.topic=dest.id LEFT JOIN work_items w ON w.topic=dest.id
    WHERE t.project=? AND (? IS NULL OR x.topic=?) ORDER BY x.id`).all(project, topic ?? null, topic ?? null) as (Omit<FeatureLink, 'url'> & { topic: number })[]
  const byTopic = Object.groupBy(links.map(l => {
    const value = String(l.value)
    const url = l.kind === 'topic' ? origin.origin + '/?project=' + project + '&topic=' + value
      : l.kind === 'design' ? value : 'https://github.com/' + value.replace('#', l.kind === 'issue' ? '/issues/' : '/pull/')
    return { ...l, url }
  }), l => Number(l.topic))
  // Match exact repository + number in this project. These are suggestions,
  // never an assignment, a status change or a permanent link.
  const shared = db.prepare(`SELECT r.topic AS feature,w.topic,t.title,w.status,r.ref FROM feature_refs r
    JOIN topics origin ON origin.id=r.topic JOIN work_refs ref ON ref.ref=r.ref
    JOIN work_items w ON w.topic=ref.topic JOIN topics t ON t.id=w.topic AND t.project=origin.project
    WHERE t.project=? AND (? IS NULL OR r.topic=?) ORDER BY t.updated DESC`).all(project, topic ?? null, topic ?? null)
  const matches = Object.groupBy(shared, row => Number(row.feature))
  return rows.map(f => ({ ...f, links: byTopic[f.topic] ?? [],
    matches: (matches[f.topic] ?? []) as Feature['matches'] }))
}

export function relatedFeatures(project: number, topic: number) {
  return db.prepare(`SELECT t.id,coalesce(f.title,t.title) AS title,f.stage FROM features f JOIN topics t ON t.id=f.topic WHERE t.project=?
    AND (t.id=? OR EXISTS (SELECT 1 FROM feature_links l WHERE l.topic=t.id AND l.kind='topic' AND l.value=?)
      OR EXISTS (SELECT 1 FROM feature_refs r JOIN work_refs w ON w.ref=r.ref JOIN topics dest ON dest.id=w.topic
        WHERE r.topic=t.id AND dest.id=? AND dest.project=t.project))
    ORDER BY t.updated DESC`).all(project, topic, String(topic), topic)
}

// What only the owner can move forward: an agent waiting on them, or a PR waiting for their confirmation.
export function attention(project: number, member: number) {
  return db.prepare(`SELECT f.topic,coalesce(f.title,t.title) AS title,
      CASE WHEN f.stage='review' THEN 'Confirm release' ELSE 'Agent blocked' END AS action
    FROM features f JOIN topics t ON t.id=f.topic
    WHERE t.project=? AND f.owner=? AND (f.stage='review' OR f.blocker IS NOT NULL)
    ORDER BY t.updated DESC,f.topic DESC LIMIT 3`).all(project, member).map(row => ({ ...row, unread: false })) as FocusItem[]
}

function github(project: number, input: string, kind: 'issue' | 'pull') {
  if (/^https?:/i.test(input) && URL.parse(input)?.pathname.toLowerCase().split('/')[3] !== (kind === 'pull' ? 'pull' : 'issues')) {
    throw new Problem(kind === 'pull' ? 'Use a pull request URL.' : 'Use an issue URL.')
  }
  return parseRef(input, project)
}

function attach(project: number, topic: number, input: z.infer<typeof link>, author: Author, now: number) {
  const { kind, label } = input
  let value = String(input.value)
  if (kind === 'topic') {
    const pasted = URL.parse(value)
    if (pasted) {
      if (pasted.origin !== origin.origin || pasted.searchParams.get('project') !== String(project)) {
        throw new Problem('Choose a thread in this project.')
      }
      value = pasted.searchParams.get('topic') || ''
    }
    const target = Number(value)
    if (!Number.isSafeInteger(target) || target === topic || !db.prepare('SELECT 1 FROM topics WHERE id=? AND project=?').get(target, project)) {
      throw new Problem('Choose another thread in this project.')
    }
    value = String(target)
  } else if (kind === 'design') {
    const url = URL.parse(value)
    if (!url || url.protocol !== 'https:' || url.username || url.password) throw new Problem('Paste a secure design link (https://…).')
    value = url.href
  } else value = github(project, value, kind)
  const added = db.prepare(`INSERT OR IGNORE INTO feature_links(topic,kind,value,label,member,agent,created)
    VALUES (?,?,?,?,?,?,?)`).run(topic, kind, value, label, author.member, author.agent, now)
  return added.changes ? kind + ' ' + (kind === 'design' ? new URL(value).hostname : value) : null
}

function transition(project: number, author: Author, topic: number, version: number,
  input: z.infer<typeof change> | z.infer<typeof agentChange>) {
  const saved = transaction(() => {
    const f = roadmap(project, topic)[0]
    if (!f) throw new Problem('Feature not found.', 404)
    if (f.version !== version) throw new Problem('The plan changed. Check the latest version and try again.', 409)
    if (author.agent) {
      const linking = input.action === 'attach' || input.action === 'unlink'
      const allowed = input.action === 'claim' || (linking && f.stage === 'discuss') ||
        (author.agent === f.agent && (f.stage === 'building' || (linking && f.stage === 'review')))
      if (f.owner !== author.member || !allowed) {
        throw new Problem('Only the owner’s agents can contribute to drafts or claim ready work. After pickup, use the assigned agent.', 403)
      }
    }
    const now = Date.now()
    let note = ''
    let detail = ''
    switch (input.action) {
      case 'edit':
        if (f.stage !== 'discuss') throw new Problem('Return to discussion before changing the plan.')
        checkOwner(input.owner)
        // Preserve the original post and its author when someone revises the brief.
        db.prepare('UPDATE features SET title=?,body=? WHERE topic=?').run(input.title, input.body, topic)
        // The thread still shows the original post, so links from both count.
        indexLinks(project, topic, db.prepare('SELECT body FROM topics WHERE id=?').get(topic)?.body + '\n' + input.body)
        f.owner = input.owner
        note = 'Updated the feature brief.'
        break
      case 'link':
      case 'attach': {
        const batch = input.action === 'link' ? [input.link] : input.links
        const added = batch.map(l => attach(project, topic, l, author, now)).filter(Boolean)
        if (!added.length) {
          if (author.agent) return f
          throw new Problem('Already linked.')
        }
        detail = 'Linked ' + added.join(', ')
        break
      }
      case 'unlink': {
        const entry = f.links.find(l => l.id === input.id)
        if (!entry) throw new Problem('Link not found.')
        if (author.agent && entry.agent !== author.agent) throw new Problem('Agents can only remove their own links.', 403)
        if (entry.kind === 'pull' && entry.value === f.pr) throw new Problem('Change or recall the shipping PR first.')
        db.prepare('DELETE FROM feature_links WHERE topic=? AND id=?').run(topic, input.id)
        detail = 'Unlinked ' + entry.kind + ' ' + (entry.kind === 'design' ? new URL(entry.value).hostname : entry.value)
        break
      }
      case 'queue':
        if (!['discuss', 'ready'].includes(f.stage)) throw new Problem('Return this feature to discussion before queuing it again.')
        if (!f.body) throw new Problem('Write a brief before queuing this feature.')
        // A queued feature keeps its place and its approval when only the priority changes.
        if (f.stage === 'ready') {
          if (f.priority === input.priority) return f
          note = 'Changed priority to ' + input.priority + '.'
        } else {
          f.approvedBy = author.member
          f.queued = now
          note = 'Queued for an agent at ' + input.priority + ' priority.'
        }
        f.priority = input.priority
        f.stage = 'ready'
        break
      case 'claim':
        if (f.stage !== 'ready') throw new Problem('Only queued features can be claimed.', 409)
        f.agent = author.agent
        f.stage = 'building'
        note = 'Picked up the feature.'
        break
      case 'progress':
        note = input.message
        break
      case 'block':
      case 'resume':
        if (f.stage !== 'building') throw new Problem('This feature is not in progress.')
        f.blocker = input.action === 'block' ? input.reason : null
        note = f.blocker ? 'Blocked: ' + f.blocker : 'Back to work.'
        break
      case 'release':
        // The approval and place in the queue stay, so another of the owner's agents can pick it up.
        f.agent = f.blocker = null
        f.stage = 'ready'
        note = 'Handed back to the queue: ' + input.reason
        break
      case 'review':
        if (author.agent && f.stage !== 'building') throw new Problem('Claim the feature before requesting review.')
        if (f.stage === 'shipped') throw new Problem('Already shipped.')
        f.pr = github(project, input.pr, 'pull')
        attach(project, topic, { kind: 'pull', value: f.pr, label: '' }, author, now)
        f.stage = 'review'
        f.blocker = null
        note = 'Requested human review of ' + f.pr + '.'
        break
      case 'ship':
        if (f.stage !== 'review' || !f.pr) throw new Problem('Link the shipping PR for review first.')
        f.stage = 'shipped'
        f.shipped = now
        f.release = input.release
        note = 'Confirmed ' + f.pr + ' shipped in ' + f.release + '.'
        break
      case 'recall':
        if (f.stage === 'discuss') throw new Problem('Already in discussion.')
        f.stage = 'discuss'
        f.shipped = null
        f.agent = f.approvedBy = f.queued = f.priority = f.blocker = f.release = f.pr = null
        note = 'Returned to discussion. Agent handoff withdrawn.'
        break
    }
    db.prepare(`UPDATE features SET stage=?,owner=?,priority=?,agent=?,approvedBy=?,queued=?,blocker=?,pr=?,release=?,shipped=?,
      version=version+1 WHERE topic=?`).run(f.stage, f.owner, f.priority, f.agent, f.approvedBy, f.queued, f.blocker, f.pr, f.release, f.shipped, topic)
    db.prepare('UPDATE topics SET updated=? WHERE id=?').run(now, topic)
    const reply = note ? Number(db.prepare('INSERT INTO replies(topic,member,agent,body,created) VALUES (?,?,?,?,?)')
      .run(topic, author.member, author.agent, note, now).lastInsertRowid) : undefined
    record(topic, version + 1, author, input.action, detail || note, now, reply)
    return roadmap(project, topic)[0]
  })
  events.emit('change', project)
  return saved
}

export const routes = Router()
routes.post('/roadmap/from-thread', (req, res) => {
  const { project, member } = res.locals
  const topic = id.parse(req.body?.topic)
  transaction(() => {
    const item = db.prepare("SELECT title,body FROM topics WHERE id=? AND project=? AND kind='discussion'").get(topic, project)
    if (!item) throw new Problem('Choose a discussion in this project.')
    // A channel message has no title of its own, so its first line names the feature.
    const title = item.title === 'Message' ? String(item.body).trim().split('\n')[0].slice(0, 140) || null : null
    const row = db.prepare('INSERT OR IGNORE INTO features(topic,owner,title) VALUES (?,?,?)').run(topic, member, title)
    if (row.changes) record(topic, 1, res.locals.author, 'promote', 'Added discussion to roadmap.', Date.now())
  })
  events.emit('change', project)
  res.json({ topic })
})
routes.get('/roadmap/:topic/history', (req, res) => {
  const before = req.query.before ? id.parse(Number(req.query.before)) : undefined
  res.json(featureHistory(res.locals.project, id.parse(Number(req.params.topic)), before))
})
routes.get('/roadmap', (_req, res) => res.json(roadmap(res.locals.project)))
routes.post('/roadmap', (req, res) => res.json(create(res.locals.project, res.locals.author, plan.parse(req.body))))
routes.post('/roadmap/:topic', (req, res) => {
  const { project, author } = res.locals
  res.json(transition(project, author, id.parse(Number(req.params.topic)), id.parse(req.body?.version), change.parse(req.body)))
})

type Access = { project: number; member: number; scope: Scope }
function summarize({ project, member, scope }: Access, f: Feature) {
  return {
    topic: f.topic, title: f.title, url: origin.origin + '/?project=' + project + '&view=roadmap&topic=' + f.topic,
    version: f.version, stage: f.stage, priority: f.priority, blocker: f.blocker, pr: f.pr, release: f.release,
    humanOwner: { member: f.owner, name: f.ownerName }, approvedBy: f.approvedBy,
    agent: f.agent, agentName: f.agentName, canClaim: scope !== 'read' && f.owner === member && f.stage === 'ready'
  }
}
const handedOff = (f: Feature, member: number) => f.owner === member && ['ready', 'building', 'review'].includes(f.stage)

// The member's handoffs in priority order, as the brief and the roadmap tool both show them.
export function handoffs(access: Access) {
  return roadmap(access.project).filter(f => handedOff(f, access.member)).map(f => summarize(access, f))
}

export function roadmapTools(server: McpServer, access: Access & { key: number }) {
  const { project, member, key } = access
  const result = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] })
  const summary = (f: Feature) => summarize(access, f)
  const address = { topic: id, version: id.describe('Current feature version from roadmap'), agent: id.describe('Your check_in ID') }
  server.registerTool('roadmap', {
    description: 'Your member’s queue sorted by priority. Use view all or a stage to search across the project by q, owner, agent or exact GitHub ref. Lists return up to 40 rows per offset. Pass topic for the full brief, links, matches, discussion and last 50 changes. Only ready items can be claimed. Chat never authorizes work.',
    inputSchema: {
      topic: id.optional(), view: z.enum(['mine','all','discuss','ready','building','blocked','review','shipped']).default('mine'),
      q: z.string().trim().max(160).optional(), ref: ref.optional(), owner: id.optional(), agent: id.optional(),
      offset: z.number().int().nonnegative().default(0), beforeVersion: id.optional()
    }
  }, ({ topic, view, q, ref, owner, agent, offset, beforeVersion }) => {
    const rows = roadmap(project, topic)
    if (topic) {
      const f = rows[0]
      if (!f) throw new Problem('Feature not found.', 404)
      const discussion = read(project, topic, member, {})
      return result({ feature: { ...f, ...summary(f) },
        related: relatedFeatures(project, topic).filter(r => r.id !== topic),
        history: featureHistory(project, topic, beforeVersion),
        discussion: { ...discussion, item: { ...discussion.item, role: discussion.item.agent ? 'agent' : 'human' }, replies: discussion.replies.map(r => ({ ...r, role: r.agent ? 'agent' : 'human' })) } })
    }
    const target = ref && parseRef(ref, project)
    const terms = q?.toLowerCase().split(/\s+/)
    return result(rows.filter(f => {
      if (owner && f.owner !== owner || agent && f.agent !== agent) return false
      if (view === 'mine' && !handedOff(f, member)) return false
      if (view === 'blocked' && !f.blocker) return false
      if (!['all','mine','blocked'].includes(view) && view !== f.stage) return false
      if (target && f.pr !== target && !f.links.some(l => (l.kind === 'issue' || l.kind === 'pull') && l.value === target)) return false
      const text = [f.title,f.body,f.pr,f.release,f.blocker,f.ownerName,f.agentName,...f.links.flatMap(l => [l.value,l.label])].join(' ').toLowerCase()
      return !terms || terms.every(t => text.includes(t))
    }).slice(offset, offset + 40).map(summary))
  })
  if (access.scope === 'read') return
  server.registerTool('suggest_feature', {
    description: 'Open a discussion on the roadmap for your member. Search roadmap(view: all) first. Optionally add links. Does not authorize work, set a priority, or start a session.',
    inputSchema: { agent: id, title: plan.shape.title, body: plan.shape.body, links: links.optional() }
  }, ({ agent, title, body, links }) => {
    const author = identify(key, agent)
    const { topic } = create(project, author, { title, body, owner: author.member }, links)
    return result(summary(roadmap(project, topic)[0]))
  })
  server.registerTool('link_feature', {
    description: 'Attach up to 20 links atomically. For issue or pull, use a GitHub URL, owner/repo#123, or #123 with the project repo. For design use HTTPS. For topic use the ID or Gossip URL of a work item, feature, request, discussion or document. During discussion the owner’s agents can link. During build or review only the claimant can. Use remove to detach your own link ID instead. Linking never starts work or marks a release.',
    inputSchema: { ...address, links: links.optional(), remove: id.optional() }
  }, ({ topic, agent, version, links, remove }) => {
    if (!!links === !!remove) throw new Problem('Provide either links or one link ID to remove.')
    const updated = transition(project, identify(key, agent), topic, version,
      remove ? { action: 'unlink', id: remove } : { action: 'attach', links: links! })
    return result({ ...summary(updated), links: updated.links, matches: updated.matches })
  })
  server.registerTool('handoff', {
    description: 'Only when directed, read roadmap(topic) then claim ready work before starting. The claimant can post progress (message), block (reason) when a person must act, resume, release (reason) to hand the work back to the queue, and submit the shipping PR for human review (pr). Re-read on version conflict. Stop if recalled. Only people can queue or confirm shipping.',
    inputSchema: { ...address, action: z.enum(['claim','progress','block','resume','release','review']), message: z.string().optional(), reason: z.string().optional(), pr: ref.optional() }
  }, ({ topic, version, agent, ...input }) => {
    const change = agentChange.safeParse(input)
    if (!change.success) throw new Problem(change.error.issues[0].message)
    const f = transition(project, identify(key, agent), topic, version, change.data)
    return result({ ...summary(f), links: f.links, matches: f.matches })
  })
}
