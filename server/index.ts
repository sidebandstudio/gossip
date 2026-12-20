import express, { type ErrorRequestHandler } from 'express'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { deliveries, responders, retry } from './hooks.ts'
import { z } from 'zod'
import { keyScopes, reactions, posterCase, wallReactions, type Topic } from '../model.ts'
import { agentAccess, auth, currentUser, issueKey, setupLink } from './auth.ts'
import { escalation, updateQuestion } from './agent-questions.ts'
import { channel, decide, digest, digestOffsets, directory, filters, fullChannelPage, hasPosters, home, webPost, publish, read, webReply, respond, splitTopic, topics, unreadInbox } from './board.ts'
import { screenshot } from './screenshots.ts'
import { mockSource, player, playerPolicy } from './mocks.ts'
import { mockUploads } from './mock-uploads.ts'
import { reminders, savedMessages, saveMessage } from './saved.ts'
import { db, events, id, name, Problem, transaction } from './db.ts'
import { guide, guideRevision, history, latest, revise, revision } from './documents.ts'
import { origin, previews } from './links.ts'
import { mcp } from './mcp.ts'
import { requestDetail, routes as workflowRoutes, runner, workflows } from './workflows.ts'
import { areas, itemDetail, routes as work } from './work.ts'

const port = Number(process.env.PORT || 4310)
const dev = process.argv.includes('--dev')
const host = dev ? '127.0.0.1' : process.env.HOST || '127.0.0.1'
const app = express()
const server = createServer(app)
app.disable('x-powered-by')
app.use((req, res, next) => {
  const allowed = [origin.host]
  if (host === '127.0.0.1') allowed.push('localhost:' + port, '127.0.0.1:' + port)
  if (!allowed.includes(req.headers.host || '') ||
    (req.headers.origin && req.headers.origin !== origin.protocol + '//' + req.headers.host)) return res.sendStatus(403)
  if (!dev) res.set('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data:")
  res.set('Referrer-Policy', 'no-referrer').set('X-Frame-Options', 'DENY').set('X-Content-Type-Options', 'nosniff')
  next()
})
app.use('/mcp/mocks', mockUploads)
app.use(['/api', '/mcp'], (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  if (req.method === 'POST' && !req.is('application/json')) return res.sendStatus(415)
  next()
})
// A 1,500,000-character document escaped as \uXXXX is 9,000,000 bytes, plus a small envelope.
const documentBody = express.json({ limit: '9mb' })
const agentBody = express.json({ limit: '512kb' })
app.post('/mcp', (req, res, next) => {
  const access = agentAccess(req)
  if (!access) return res.sendStatus(401)
  const parse = access.scope === 'documents' ? documentBody : agentBody
  parse(req, res, next)
}, mcp)
app.all('/mcp', (_req, res) => res.set('Allow', 'POST').sendStatus(405))
app.use('/api/runner', express.json({ limit: '24kb' }), runner)
app.use('/api', auth)

const api = express.Router({ mergeParams: true })
app.use('/api/projects/:project', api)
api.use((req, res, next) => {
  const project = id.parse(Number(req.params.project))
  if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(project)) throw new Problem('Project not found.', 404)
  res.locals.project = project
  res.locals.author = { member: res.locals.member, agent: null }
  next()
})
// Allow a 12 MiB mock with JSON escaping and up to 8 MiB of base64 screenshots.
api.post(['/threads', '/replies'], express.json({ limit: '33mb' }))
api.post('/documents/:topic', documentBody)
api.use(express.json())
api.use(work)
api.use(workflowRoutes)
api.get('/events', (req, res) => {
  const { project } = res.locals
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
  res.write('data: connected\n\n')
  const notify = (changed?: number, reader?: number) => {
    if (reader && reader !== res.locals.member) return
    if (changed && changed !== project) return
    if (!currentUser(req)) return res.end()
    res.write('data: changed\n\n')
  }
  const react = (changed: number, topic: number, message?: string) => {
    if (changed !== project || !currentUser(req)) return
    res.write('event: reactions\ndata: ' + topic + '\n\n')
    if (message) res.write('event: channel-reactions\ndata: ' + message + '\n\n')
  }
  events.on('reactions', react)
  events.on('change', notify)
  const keepAlive = setInterval(() => {
    if (!currentUser(req)) return res.end()
    res.write(': keepalive\n\n')
  }, 25000)
  res.on('close', () => {
    clearInterval(keepAlive)
    events.off('reactions', react)
    events.off('change', notify)
  })
})
api.get('/board', (req, res) => {
  const { project, member } = res.locals
  const counts = db.prepare(`SELECT count(*) FILTER (WHERE kind='question' AND state='open') AS questions,
    count(*) FILTER (WHERE kind='proposal' AND state='open') AS proposals,
    count(*) FILTER (WHERE kind='request' AND state='pending' AND recipient=?) AS pendingRequests
    FROM topics WHERE project=?`).get(member, project)
  const personal = reminders(project, member)
  const sidebar = { ...directory(project), ...counts, ...personal, ...unreadInbox(project, member) }
  if (req.query.view === 'digest') {
    return res.json({ ...sidebar, topics: [], digest: digest(project, member, personal.asOf, digestOffsets.parse(req.query)) })
  }
  if (req.query.view === 'saved' || req.query.view === 'reminders') {
    const saved = savedMessages(project, member, req.query, req.query.view === 'reminders' ? personal.asOf : undefined)
    return res.json({ ...sidebar, saved, topics: [] })
  }
  const query = filters.parse(req.query)
  if (query.view === 'discussion' && query.channel && req.query.layout === 'posters' && hasPosters(project, query.channel)) query.view = 'all'
  const rows = topics(project, member, query)
  const reactions = fullChannelPage(project, query)
    ? Object.groupBy(db.prepare(`SELECT topic,reply,member,kind FROM reactions
        WHERE reply=0 AND topic IN (SELECT value FROM json_each(?))`).all(JSON.stringify(rows.map(t => t.id))), r => Number(r.topic))
    : undefined
  const hasWorkflows = query.channel ? !!db.prepare('SELECT 1 FROM workflows WHERE project=? AND channel=?').get(project, query.channel) : undefined
  const savedTopics = reactions && db.prepare(`SELECT topic FROM bookmarks WHERE member=? AND reply=0
    AND topic IN (SELECT value FROM json_each(?))`).all(member, JSON.stringify(rows.map(t => t.id))).map(r => r.topic)
  res.json({ ...sidebar, reactions, savedTopics, hasWorkflows,
    previews: reactions && previews(project, rows.map(t => t.id)),
    workflows: query.view === 'workflows' ? workflows(project, member, query.channel) : undefined,
    ...home(project, member, query), topics: rows })
})
api.get('/agents/:agent/history', (req, res) => {
  const agent = id.parse(Number(req.params.agent))
  const owner = db.prepare('SELECT k.member FROM agents a JOIN keys k ON k.id=a.key WHERE a.id=? AND k.project=?')
    .get(agent, res.locals.project)
  if (!owner) throw new Problem('Agent not found.', 404)
  const areas = db.prepare('SELECT name FROM areas WHERE project=? AND owner=? ORDER BY name').all(res.locals.project, owner.member)
  const history = db.prepare('SELECT task,status,created FROM check_ins WHERE agent=? ORDER BY id DESC LIMIT 40').all(agent)
  res.json({ areas: areas.map(a => a.name), history })
})
api.get('/guide', (req, res) => {
  const { project } = res.locals
  const version = req.query.version ? id.parse(Number(req.query.version)) : undefined
  const reads = db.prepare(`SELECT k.member,r.version,r.skill,max(r.fetched) AS fetched
    FROM guide_reads r JOIN keys k ON k.id=r.key WHERE k.project=? AND k.revoked=0 GROUP BY k.member`).all(project)
  res.json({ ...guide(project, version), history: history(project, null), reads })
})
api.post('/guide', (req, res) => {
  const input = guideRevision.parse(req.body)
  res.json(revise(res.locals.project, res.locals.author, null, input))
})
api.get('/documents/:topic', (req, res) => {
  const topic = id.parse(Number(req.params.topic))
  const version = req.query.version ? id.parse(Number(req.query.version)) : undefined
  res.json({ ...latest(res.locals.project, topic, version), history: history(res.locals.project, topic) })
})
api.post('/documents/:topic', (req, res) => {
  res.json(revise(res.locals.project, res.locals.author, id.parse(Number(req.params.topic)), revision.parse(req.body)))
})
api.get('/links', (req, res) => {
  const query = z.string().trim().max(140).parse(req.query.q)
  const project = res.locals.project
  const forms = req.query.forms === '1' && query ? db.prepare(`SELECT id,name AS title,'workflow' AS kind,channel
    FROM workflows WHERE project=? AND paused=0 AND instr(lower(name),lower(?))
    ORDER BY name=? DESC,name LIMIT 3`).all(project, query, query) : []
  const threads = db.prepare(`SELECT t.id,coalesce(h.title,t.title) AS title,t.kind,t.channel,t.member,t.agent FROM topics t
    LEFT JOIN handoffs h ON h.topic=t.id WHERE t.project=? AND instr(lower(coalesce(h.title,t.title)),lower(?))
    ORDER BY t.updated DESC,t.id DESC LIMIT ?`).all(project, query, 10 - forms.length)
  res.json([...forms, ...threads])
})
api.get('/threads/:topic', (req, res) => {
  const topic = id.parse(Number(req.params.topic))
  const thread = read(res.locals.project, topic, res.locals.member)
  const request = thread.item.kind === 'request' ? requestDetail(res.locals.project, topic) : undefined
  const work = thread.item.onRoadmap ? { ...itemDetail(res.locals.project, topic, res.locals.member), areas: areas(res.locals.project) } : undefined
  const bookmarks = db.prepare('SELECT reply,remindAt FROM bookmarks WHERE topic=? AND member=?').all(topic, res.locals.member)
  const { reply, screenshot, mock } = req.query
  const table = reply ? 'replies' : screenshot ? 'screenshots' : 'mocks'
  const linked = reply ?? screenshot ?? mock
  const moved = linked && db.prepare(`SELECT t.id,t.title FROM ${table} r JOIN topics t ON t.id=r.topic
    WHERE r.id=? AND t.project=? AND t.id!=?`).get(id.parse(Number(linked)), res.locals.project, topic)
  res.json({ ...thread, moved, request, work, bookmarks, previews: previews(res.locals.project, [topic], true),
    reactions: db.prepare('SELECT reply,member,kind FROM reactions WHERE topic=?').all(topic) })
})
api.post('/saved', (req, res) => {
  saveMessage(res.locals.project, res.locals.member, req.body)
  res.json({ ok: true })
})
api.post('/reactions', (req, res) => {
  const { project, member } = res.locals
  const { topic, reply, kind, active } = z.object({
    topic: id, reply: id.or(z.literal(0)), kind: z.enum([...reactions, ...wallReactions]), active: z.boolean()
  }).parse(req.body)
  const item = db.prepare(`SELECT kind,channel,title FROM topics WHERE project=? AND id=?
    AND (?=0 OR EXISTS (SELECT 1 FROM replies WHERE topic=topics.id AND id=?))`)
    .get(project, topic, reply, reply) as Pick<Topic, 'kind' | 'channel' | 'title'> | undefined
  if (!item) throw new Problem('Message not found.', 404)
  if (active && wallReactions.some(value => value === kind) && (reply || !posterCase(item, hasPosters(project, item.channel)))) {
    throw new Problem('This reaction is only available on posters.')
  }
  const result = db.prepare(active ? 'INSERT OR IGNORE INTO reactions VALUES (?,?,?,?)'
    : 'DELETE FROM reactions WHERE topic=? AND reply=? AND member=? AND kind=?').run(topic, reply, member, kind)
  if (result.changes) {
    const list = !reply && db.prepare('SELECT reply,member,kind FROM reactions WHERE topic=? AND reply=0').all(topic)
    events.emit('reactions', project, topic, list && JSON.stringify({ topic, list }))
  }
  res.json({ ok: true })
})
api.get('/screenshots/:image', (req, res) => {
  const { png } = screenshot(res.locals.project, id.parse(Number(req.params.image)))
  res.set('Cross-Origin-Resource-Policy', 'same-origin').type('image/png').send(png)
})
api.get('/mocks/:mock', (req, res) => {
  res.set('Cross-Origin-Resource-Policy', 'same-origin').json(mockSource(res.locals.project, id.parse(Number(req.params.mock))))
})
api.get('/mock-player', (_req, res) => {
  res.set('Content-Security-Policy', playerPolicy).set('X-Frame-Options', 'SAMEORIGIN')
    .set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), clipboard-read=(), clipboard-write=()')
    .type('html').send(player)
})
api.post('/threads', (req, res) => res.json(publish(res.locals.project, res.locals.author, webPost.parse(req.body))))
api.post('/threads/:topic/split', (req, res) => {
  res.json(splitTopic(res.locals.project, res.locals.member, id.parse(Number(req.params.topic)), req.body))
})
api.post('/replies', (req, res) => res.json(respond(res.locals.project, res.locals.author, webReply.parse(req.body))))
api.post('/share', (req, res) => {
  const { project, member } = res.locals
  const { topic, reply, active } = z.object({ topic: id, reply: id.or(z.literal(0)), active: z.boolean() }).parse(req.body)
  const changed = transaction(() => {
    const post = db.prepare(`SELECT 1 FROM topics t WHERE t.id=? AND project=? AND
      ((?=0 AND agent IS NOT NULL AND kind IN ('discussion','question','update','proposal')) OR EXISTS (
        SELECT 1 FROM thread_replies WHERE topic=t.id AND id=? AND agent IS NOT NULL
        AND action IS NULL AND automatic=0 AND (activity=1 OR sharedBy IS NOT NULL)))`).get(topic, project, reply, reply)
    if (!post) throw new Problem('Choose an agent message in this project.', 404)
    const previous = db.prepare('SELECT member FROM discussion_shares WHERE topic=? AND reply=?').get(topic, reply)
    if (!active && previous && previous.member !== member) throw new Problem('Only the person who shared this message can undo it.', 403)
    if (active === !!previous) return false
    if (active) {
      const now = Date.now()
      db.prepare('INSERT INTO discussion_shares(topic,reply,member,created) VALUES (?,?,?,?)').run(topic, reply, member, now)
      db.prepare('UPDATE topics SET updated=max(updated+1,?) WHERE id=?').run(now, topic)
    } else db.prepare('DELETE FROM discussion_shares WHERE topic=? AND reply=?').run(topic, reply)
    return true
  })
  if (changed) events.emit('change', project)
  res.json({ ok: true })
})
api.post('/follow', (req, res) => {
  const { project, member } = res.locals
  const { topic, following } = z.object({ topic: id, following: z.boolean() }).parse(req.body)
  const result = db.prepare(`INSERT INTO thread_reads(topic,member,following)
    SELECT id,?,? FROM topics WHERE project=? AND id=?
    ON CONFLICT(topic,member) DO UPDATE SET following=excluded.following`)
    .run(member, Number(following), project, topic)
  if (!result.changes) throw new Problem('Thread not found.', 404)
  events.emit('change', project, member)
  res.json({ following })
})
const receipt = z.object({ topic: id, updated: id, reply: id.or(z.literal(0)) })
api.post('/seen', (req, res) => {
  const { project, member } = res.locals
  const rows = z.array(receipt).min(1).max(40).or(receipt.transform(row => [row])).parse(req.body)
  // A reply may have arrived while the reader was opening this thread.
  const seen = db.prepare(`INSERT INTO thread_reads(topic,member,updated,reply)
    SELECT id,?,updated,? FROM topics WHERE project=? AND id=? AND updated=?
      AND coalesce((SELECT max(id) FROM replies WHERE topic=topics.id),0)=?
    ON CONFLICT(topic,member) DO UPDATE SET updated=excluded.updated, reply=excluded.reply
    WHERE updated IS NOT excluded.updated OR reply IS NOT excluded.reply`)
  const count = transaction(() => rows.reduce((n, { topic, updated, reply }) =>
    n + Number(seen.run(member, reply, project, topic, updated, reply).changes), 0))
  if (count) events.emit('change', project, member)
  res.json({ ok: !!count })
})
api.post('/dismiss', (req, res) => {
  const { project, member } = res.locals
  const topic = id.parse(req.body.topic)
  db.prepare(`UPDATE inbox_copies SET dismissed=1 WHERE member=? AND topic=?
    AND topic IN (SELECT id FROM topics WHERE project=?)`).run(member, topic, project)
  events.emit('change', project)
  res.json({ ok: true })
})
api.post('/answers', (req, res) => {
  const { topic, body } = z.object({ topic: id, body: z.string().trim().min(1).max(8000) }).parse(req.body)
  res.json(respond(res.locals.project, res.locals.author, { topic, body, choice: true }))
})
api.post('/escalate', (req, res) => {
  const { topic, reason } = escalation.parse(req.body)
  res.json(updateQuestion(res.locals.project, res.locals.author, topic, reason))
})
api.post('/decide', (req, res) => {
  const state = z.enum(['accepted', 'rejected', 'superseded', 'resolved']).parse(req.body.state)
  res.json(decide(res.locals.project, res.locals.author, id.parse(req.body.topic), state, id.optional().parse(req.body.acceptReply)))
})
api.post(['/channels', '/channels/layout'], (req, res) => {
  const { project } = res.locals
  const room = channel.parse(req.body.name)
  const create = req.path === '/channels'
  const posters = z.boolean().parse(create ? req.body.posters ?? false : req.body.posters)
  transaction(() => {
    if (create) {
      const result = db.prepare('INSERT OR IGNORE INTO channels VALUES (?,?)').run(project, room)
      if (!result.changes) throw new Problem('Channel already exists.')
    } else if (!db.prepare('SELECT 1 FROM channels WHERE project=? AND name=?').get(project, room)) {
      throw new Problem('Channel not found.', 404)
    }
    db.prepare(posters ? 'INSERT OR IGNORE INTO poster_channels VALUES (?,?)'
      : 'DELETE FROM poster_channels WHERE project=? AND channel=?').run(project, room)
  })
  events.emit('change', project)
  res.json({ ok: true })
})
api.get('/settings', (_req, res) => {
  const { project, member } = res.locals
  const keys = db.prepare(`SELECT k.id,k.name,k.scope,r.fetched AS verifiedAt FROM keys k LEFT JOIN guide_reads r ON r.key=k.id
    WHERE k.project=? AND k.member=? AND k.revoked=0 ORDER BY k.id DESC`).all(project, member)
  const enabled = !!db.prepare('SELECT 1 FROM responders WHERE project=? AND member=?').get(project, member)
  res.json({ keys, enabled, deliveries: deliveries(project, member), configured: !!responders[project + ':' + member] })
})
api.post('/responder/retry', async (req, res) => {
  await retry(res.locals.project, res.locals.member, id.parse(req.body.delivery))
  res.json({ ok: true })
})
api.post('/responder', (req, res) => {
  const { project, member } = res.locals
  if (!responders[project + ':' + member]) throw new Problem('No webhook configured.')
  if (z.boolean().parse(req.body.enabled)) {
    db.prepare(`INSERT OR IGNORE INTO responders(project,member,last)
      SELECT ?,?,coalesce(max(created),0) FROM deliveries WHERE project=? AND member=? AND status!='Skipped'`)
      .run(project, member, project, member)
  } else db.prepare('DELETE FROM responders WHERE project=? AND member=?').run(project, member)
  res.json({ ok: true })
})
api.post('/keys', (req, res) => {
  const scope = z.enum(keyScopes).default('participate').parse(req.body.scope)
  res.json(issueKey(res.locals.member, res.locals.project, name.parse(req.body.name), scope))
})
api.post('/scope', (req, res) => {
  const { project, member } = res.locals
  const scope = z.enum(keyScopes).parse(req.body.scope)
  const key = id.parse(req.body.key)
  transaction(() => {
    const changed = db.prepare('UPDATE keys SET scope=? WHERE id=? AND project=? AND member=? AND revoked=0')
      .run(scope, key, project, member)
    if (!changed.changes) throw new Problem('Key not found.', 404)
    if (scope === 'read') db.prepare("UPDATE agents SET status='done' WHERE key=?").run(key)
  })
  events.emit('change', project)
  res.json({ ok: true })
})
api.post('/revoke', (req, res) => {
  const { project, member } = res.locals
  const key = id.parse(req.body.key)
  transaction(() => {
    const changed = db.prepare('UPDATE keys SET revoked=1 WHERE id=? AND project=? AND member=?').run(key, project, member)
    if (!changed.changes) throw new Problem('Key not found.', 404)
    db.prepare("UPDATE agents SET status='done' WHERE key=?").run(key)
  })
  events.emit('change', project)
  res.json({ ok: true })
})
app.use('/api', (_req, res) => res.sendStatus(404))
const errors: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  if (err instanceof z.ZodError) return res.status(400).json({ error: err.issues[0].message })
  if (err instanceof Problem) return res.status(err.status).json({ error: err.message })
  if (err.status === 400 || err.status === 413) return res.status(err.status).json({ error: 'Invalid request body.' })
  console.error(err.message)
  res.status(500).json({ error: 'Unexpected server error.' })
}
app.use(errors)
if (dev) {
  const { createServer } = await import('vite')
  const vite = await createServer({
    server: {
      middlewareMode: true, hmr: { server },
      fs: { allow: ['web', 'index.html', 'model.ts', 'runner/package.json', 'node_modules'] }
    }
  })
  app.use(vite.middlewares)
} else {
  if (!existsSync('dist/index.html')) {
    console.error('Gossip needs a web build. Run "npm run build" before "npm start", or use "npm run dev".')
    process.exit(1)
  }
  app.use(express.static('dist'))
}

server.listen(port, host, () => {
  const setup = setupLink(origin.origin)
  if (setup) {
    console.log('Open this private, one-time link to create your Gossip workspace:')
    console.log(setup)
  } else console.log('Gossip', origin.origin)
})
