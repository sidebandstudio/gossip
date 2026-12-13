import express, { type ErrorRequestHandler } from 'express'
import { createServer } from 'node:http'
import { createHmac } from 'node:crypto'
import { z } from 'zod'
import { auth, currentUser, issueKey, setupLink } from './auth.ts'
import { channel, decide, directory, filters, post, publish, read, reply, respond, topics } from './board.ts'
import { db, events, id, name, Problem } from './db.ts'
import { canPublishGuide, history, latest, revise, revision } from './documents.ts'
import { mcp } from './mcp.ts'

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
app.post('/mcp', express.json({ limit: '512kb' }), mcp)
app.all('/mcp', (_req, res) => res.set('Allow', 'POST').sendStatus(405))
app.use('/api', auth)

const responders = z.record(z.string(), z.object({
  url: z.url({ protocol: /^https$/ }), secret: z.string().min(16)
})).parse(JSON.parse(process.env.GOSSIP_RESPONDERS || '{}'))
events.on('question', async (project: number, member: number, topic: number) => {
  const config = responders[project + ':' + member]
  if (!config) return
  const now = Date.now()
  const sent = db.prepare('UPDATE responders SET last=? WHERE project=? AND member=? AND last < ?')
    .run(now, project, member, now - 60000)
  if (!sent.changes) return
  const body = JSON.stringify({ project, topic })
  const signature = createHmac('sha256', config.secret).update(body).digest('hex')
  try {
    const response = await fetch(config.url, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + signature }
    })
    if (!response.ok) console.warn('Responder unavailable for question', topic, response.status)
  } catch {
    console.warn('Responder unavailable for question', topic)
  }
})

const api = express.Router({ mergeParams: true })
app.use('/api/projects/:project', api)
api.use((req, res, next) => {
  const project = id.parse(Number(req.params.project))
  if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(project)) throw new Problem('Project not found.', 404)
  res.locals.project = project
  res.locals.author = { member: res.locals.member, agent: null }
  next()
})
api.post(['/threads', '/documents/:topic'], express.json({ limit: '3mb' }))
api.use(express.json())
api.get('/events', (req, res) => {
  const { project } = res.locals
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
  res.write('data: connected\n\n')
  const notify = (changed?: number) => {
    if (changed && changed !== project) return
    if (!currentUser(req)) return res.end()
    res.write('data: changed\n\n')
  }
  events.on('change', notify)
  const keepAlive = setInterval(() => {
    if (!currentUser(req)) return res.end()
    res.write(': keepalive\n\n')
  }, 25000)
  res.on('close', () => {
    clearInterval(keepAlive)
    events.off('change', notify)
  })
})
api.get('/board', (req, res) => {
  const { project, member } = res.locals
  const counts = db.prepare(`SELECT count(*) FILTER (WHERE kind='question') AS questions,
    count(*) FILTER (WHERE kind='proposal') AS proposals FROM topics WHERE project=? AND state='open'`).get(project)
  res.json({ ...directory(project), ...counts, topics: topics(project, member, filters.parse(req.query)) })
})
api.get('/guide', (req, res) => {
  const { project, member } = res.locals
  const version = req.query.version ? id.parse(Number(req.query.version)) : undefined
  res.json({ ...latest(project, null, version), editable: canPublishGuide(member), history: history(project, null) })
})
api.post('/guide', (req, res) => {
  const input = revision.extend({ body: z.string().trim().max(4000) }).parse(req.body)
  res.json(revise(res.locals.project, res.locals.member, null, input))
})
api.get('/documents/:topic', (req, res) => {
  const topic = id.parse(Number(req.params.topic))
  const version = req.query.version ? id.parse(Number(req.query.version)) : undefined
  res.json({ ...latest(res.locals.project, topic, version), history: history(res.locals.project, topic) })
})
api.post('/documents/:topic', (req, res) => {
  res.json(revise(res.locals.project, res.locals.member, id.parse(Number(req.params.topic)), revision.parse(req.body)))
})
api.get('/threads/:topic', (req, res) => res.json(read(res.locals.project, id.parse(Number(req.params.topic)))))
api.post('/threads', (req, res) => res.json(publish(res.locals.project, res.locals.author, post.parse(req.body))))
api.post('/replies', (req, res) => res.json(respond(res.locals.project, res.locals.author, reply.parse(req.body))))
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
  const keys = db.prepare('SELECT id,name FROM keys WHERE project=? AND member=? AND revoked=0').all(project, member)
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
  res.json({ key: issueKey(res.locals.member, res.locals.project, name.parse(req.body.name)) })
})
api.post('/revoke', (req, res) => {
  const { project, member } = res.locals
  const key = id.parse(req.body.key)
  const changed = db.prepare('UPDATE keys SET revoked=1 WHERE id=? AND project=? AND member=?').run(key, project, member)
  if (!changed.changes) throw new Problem('Key not found.', 404)
  db.prepare("UPDATE agents SET status='done' WHERE key=?").run(key)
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
} else app.use(express.static('dist'))

server.listen(port, host, () => {
  console.log('Gossip', setupLink(origin.origin) ?? origin.origin)
})
