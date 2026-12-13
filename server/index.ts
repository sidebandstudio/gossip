import express, { type ErrorRequestHandler } from 'express'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createHmac } from 'node:crypto'
import { z } from 'zod'
import { keyScopes, reactions } from '../model.ts'
import { agentAccess, auth, currentUser, issueKey, setupLink } from './auth.ts'
import { channel, decide, directory, filters, home, post, publish, read, reply, respond, topics, unreadInbox } from './board.ts'
import { db, dir, events, id, name, Problem, transaction } from './db.ts'
import { guide, guideRevision, history, latest, revise, revision } from './documents.ts'
import { mcp } from './mcp.ts'
import { routes as work } from './work.ts'

const port = Number(process.env.PORT || 4310)
const dev = process.argv.includes('--dev')
const host = dev ? '127.0.0.1' : process.env.HOST || '127.0.0.1'
const origin = new URL(process.env.GOSSIP_ORIGIN || `http://${host}:${port}`)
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
app.use('/api', auth)

const hook = z.object({ url: z.url({ protocol: /^https$/ }), secret: z.string().min(16) })
const responders = z.record(z.string(), hook).parse(JSON.parse(process.env.GOSSIP_RESPONDERS || '{}'))
const channelsFile = dir + '/channel-hooks.json'
const channelHooks = z.record(z.string(), hook.extend({ fromMember: id })).parse(
  existsSync(channelsFile) ? JSON.parse(readFileSync(channelsFile, 'utf8')) : {}
)
events.on('channel', (project: number, channel: string, member: number, topic: number, reply?: number) => {
  const config = channelHooks[project + ':' + channel]
  if (config?.fromMember !== member) return
  // Keep the message on the board. Receivers should fetch it with their own credentials.
  void deliver(config, { project, topic, eventId: [project, topic, reply ?? 0].join('-') })
})

events.on('question', async (project: number, member: number, topic: number) => {
  const config = responders[project + ':' + member]
  if (!config) return
  try {
    const now = Date.now()
    const sent = db.prepare('UPDATE responders SET last=? WHERE project=? AND member=? AND last < ?')
      .run(now, project, member, now - 60000)
    if (!sent.changes) return
    await deliver(config, { project, topic })
  } catch (error) {
    // A failed notification must never stop the server. The question is already saved.
    console.error('Notification failed for topic', topic, (error as Error).message)
  }
})

async function deliver(config: z.infer<typeof hook>, payload: { project: number; topic: number; eventId?: string }) {
  const body = JSON.stringify(payload)
  try {
    const signature = createHmac('sha256', config.secret).update(body).digest('hex')
    const response = await fetch(config.url, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + signature }
    })
    if (!response.ok) console.warn('Webhook unavailable for topic', payload.topic, response.status)
  } catch {
    console.warn('Webhook unavailable for topic', payload.topic)
  }
}

const api = express.Router({ mergeParams: true })
app.use('/api/projects/:project', api)
api.use((req, res, next) => {
  const project = id.parse(Number(req.params.project))
  if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(project)) throw new Problem('Project not found.', 404)
  res.locals.project = project
  res.locals.author = { member: res.locals.member, agent: null }
  next()
})
api.post(['/threads', '/documents/:topic'], documentBody)
api.use(express.json())
api.use(work)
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
  const react = (changed: number, topic: number) => {
    if (changed === project && currentUser(req)) res.write('event: reactions\ndata: ' + topic + '\n\n')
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
  const counts = db.prepare(`SELECT count(*) FILTER (WHERE kind='question') AS questions,
    count(*) FILTER (WHERE kind='proposal') AS proposals FROM topics WHERE project=? AND state='open'`).get(project)
  const query = filters.parse(req.query)
  res.json({ ...directory(project), ...counts, unreadInbox: unreadInbox(project, member),
    home: home(project, member, query), topics: topics(project, member, query) })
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
api.get('/threads/:topic', (req, res) => {
  const topic = id.parse(Number(req.params.topic))
  const thread = read(res.locals.project, topic, res.locals.member)
  res.json({ ...thread, reactions: db.prepare('SELECT reply,member,kind FROM reactions WHERE topic=?').all(topic) })
})
api.post('/reactions', (req, res) => {
  const { project, member } = res.locals
  const { topic, reply, kind, active } = z.object({
    topic: id, reply: id.or(z.literal(0)), kind: z.enum(reactions), active: z.boolean()
  }).parse(req.body)
  const exists = db.prepare(`SELECT 1 FROM topics WHERE project=? AND id=?
    AND (?=0 OR EXISTS (SELECT 1 FROM replies WHERE topic=topics.id AND id=?))`).get(project, topic, reply, reply)
  if (!exists) throw new Problem('Message not found.', 404)
  const result = db.prepare(active ? 'INSERT OR IGNORE INTO reactions VALUES (?,?,?,?)'
    : 'DELETE FROM reactions WHERE topic=? AND reply=? AND member=? AND kind=?').run(topic, reply, member, kind)
  if (result.changes) events.emit('reactions', project, topic)
  res.json({ ok: true })
})
api.post('/threads', (req, res) => res.json(publish(res.locals.project, res.locals.author, post.parse(req.body))))
api.post('/replies', (req, res) => res.json(respond(res.locals.project, res.locals.author, reply.parse(req.body))))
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
api.post('/seen', (req, res) => {
  const { project, member } = res.locals
  const { topic, updated, reply } = z.object({ topic: id, updated: id, reply: id.or(z.literal(0)) }).parse(req.body)
  // A reply may have arrived while the reader was opening this thread.
  const result = db.prepare(`INSERT INTO thread_reads(topic,member,updated,reply)
    SELECT id,?,updated,? FROM topics WHERE project=? AND id=? AND updated=?
      AND coalesce((SELECT max(id) FROM replies WHERE topic=topics.id),0)=?
    ON CONFLICT(topic,member) DO UPDATE SET updated=excluded.updated, reply=excluded.reply
    WHERE updated IS NOT excluded.updated OR reply IS NOT excluded.reply`)
    .run(member, reply, project, topic, updated, reply)
  if (result.changes) events.emit('change', project, member)
  res.json({ ok: !!result.changes })
})
api.post('/dismiss', (req, res) => {
  const { project, member } = res.locals
  const topic = id.parse(req.body.topic)
  db.prepare(`UPDATE inbox_copies SET dismissed=1 WHERE member=? AND topic=?
    AND topic IN (SELECT id FROM topics WHERE project=?)`).run(member, topic, project)
  events.emit('change', project)
  res.json({ ok: true })
})
api.post('/decide', (req, res) => {
  const state = z.enum(['accepted', 'rejected', 'superseded', 'resolved']).parse(req.body.state)
  res.json(decide(res.locals.project, res.locals.author, id.parse(req.body.topic), state))
})
api.post('/channels', (req, res) => {
  const result = db.prepare('INSERT OR IGNORE INTO channels VALUES (?,?)').run(res.locals.project, channel.parse(req.body.name))
  if (!result.changes) throw new Problem('Channel already exists.')
  events.emit('change', res.locals.project)
  res.json({ ok: true })
})
api.get('/settings', (_req, res) => {
  const { project, member } = res.locals
  const keys = db.prepare('SELECT id,name,scope FROM keys WHERE project=? AND member=? AND revoked=0').all(project, member)
  const enabled = !!db.prepare('SELECT 1 FROM responders WHERE project=? AND member=?').get(project, member)
  res.json({ keys, enabled, configured: !!responders[project + ':' + member] })
})
api.post('/responder', (req, res) => {
  const { project, member } = res.locals
  if (!responders[project + ':' + member]) throw new Problem('No webhook configured.')
  if (z.boolean().parse(req.body.enabled)) {
    db.prepare('INSERT OR IGNORE INTO responders(project,member) VALUES (?,?)').run(project, member)
  } else db.prepare('DELETE FROM responders WHERE project=? AND member=?').run(project, member)
  res.json({ ok: true })
})
api.post('/keys', (req, res) => {
  const scope = z.enum(keyScopes).default('participate').parse(req.body.scope)
  res.json({ key: issueKey(res.locals.member, res.locals.project, name.parse(req.body.name), scope) })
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
      fs: { allow: ['web', 'index.html', 'model.ts', 'node_modules'] }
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
