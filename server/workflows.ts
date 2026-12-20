import { Router } from 'express'
import { z } from 'zod'
import { canRunAutomatically, type Author, type RequestDetail, type RequestState, type Workflow } from '../model.ts'
import { hash, token } from './auth.ts'
import { channel } from './board.ts'
import { db, events, id, Problem, transaction } from './db.ts'

db.exec(`
  CREATE TABLE IF NOT EXISTS workflows (
    id INTEGER PRIMARY KEY, project INTEGER NOT NULL, channel TEXT NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE, description TEXT NOT NULL, owner INTEGER NOT NULL REFERENCES members,
    creator INTEGER NOT NULL REFERENCES members, fields TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
    paused INTEGER NOT NULL DEFAULT 0, UNIQUE(project,name),
    FOREIGN KEY(project,channel) REFERENCES channels(project,name)
  );
  CREATE TABLE IF NOT EXISTS requests (
    topic INTEGER PRIMARY KEY REFERENCES topics, workflow INTEGER NOT NULL REFERENCES workflows,
    version INTEGER NOT NULL, name TEXT NOT NULL, inputs TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE
  );
  CREATE TABLE IF NOT EXISTS request_steps (
    id INTEGER PRIMARY KEY, topic INTEGER NOT NULL REFERENCES requests, member INTEGER REFERENCES members,
    state TEXT NOT NULL, note TEXT NOT NULL, url TEXT NOT NULL, created INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS steps_by_request ON request_steps(topic,id);
  CREATE INDEX IF NOT EXISTS requests_by_workflow ON requests(workflow,topic);
  CREATE TABLE IF NOT EXISTS workflow_runners (
    workflow INTEGER PRIMARY KEY REFERENCES workflows, hash TEXT NOT NULL UNIQUE,
    since INTEGER NOT NULL, rule TEXT NOT NULL DEFAULT '{"members":[]}'
  );
`)

if (db.prepare('PRAGMA user_version').get()?.user_version === 1) {
  db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE requests ADD COLUMN claim TEXT;
    PRAGMA user_version = 2;
    COMMIT;`)
}
if (db.prepare('PRAGMA user_version').get()?.user_version === 2) {
  db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE request_steps ADD COLUMN agent INTEGER REFERENCES agents;
    PRAGMA user_version = 3;
    COMMIT;`)
}

const label = z.string().trim().min(1, 'Fill in each name and field label.').max(60, 'Use up to 60 characters for each name or option.').regex(/^[^\r\n]+$/, 'Use one line for each name.')
const field = z.object({
  label, type: z.enum(['text', 'paragraph', 'choice', 'checkbox']),
  required: z.boolean(), hint: z.string().trim().max(160).default(''),
  choices: z.array(label).max(30).default([])
}).refine(f => f.type === 'choice'
  ? f.choices.length >= 2 && new Set(f.choices).size === f.choices.length
  : !f.choices.length, 'Give each dropdown at least two distinct options.')
const form = z.object({
  name: label, channel, description: z.string().trim().max(500).default(''),
  fields: z.array(field).max(12).refine(fields =>
    new Set(fields.map(f => f.label.toLowerCase())).size === fields.length, 'Use distinct field names.')
})
export const submission = z.object({
  version: id, nonce: z.uuid(), values: z.array(z.union([z.string().trim().max(2000), z.boolean()])).max(12),
  automatic: z.boolean().default(false)
})

const columns = `id,name,description,channel,owner,creator,version,fields,paused,
  (SELECT rule FROM workflow_runners WHERE workflow=workflows.id) AS rule`

function decode({ rule, ...row }: Record<string, unknown>) {
  const runner = rule ? { online: events.listenerCount('runner:' + row.id) > 0, rule: JSON.parse(String(rule)) } : undefined
  return { ...row, fields: JSON.parse(String(row.fields)), paused: !!row.paused, runner } as Workflow
}

export function workflows(project: number, member: number, room?: string) {
  return db.prepare(`SELECT ${columns} FROM workflows WHERE project=? AND (?='' OR channel=?) ORDER BY paused,name`)
    .all(project, room || '', room || '').map(row => {
      const item = decode(row)
      if (item.runner && item.owner !== member) {
        const { rule } = item.runner
        item.runner.rule = rule.members.includes(member) ? { ...rule, members: [member] } : { members: [] }
      }
      return item
    })
}

export function workflow(project: number, key: number) {
  const row = db.prepare(`SELECT ${columns} FROM workflows WHERE id=? AND project=?`).get(key, project)
  if (!row) throw new Problem('Workflow not found.', 404)
  return decode(row)
}

function owned(project: number, member: number, key: number, version: number) {
  const item = workflow(project, key)
  if (member !== item.owner) throw new Problem('Only the workflow owner can change it.', 403)
  if (version !== item.version) throw new Problem('The workflow changed. Reopen it before saving.', 409)
  return item
}

function save(project: number, member: number, key: number | undefined, body: unknown) {
  const input = key ? form.extend({ version: id, paused: z.boolean() }).parse(body) : form.extend({ owner: id }).parse(body)
  if (!db.prepare('SELECT 1 FROM channels WHERE project=? AND name=?').get(project, input.channel)) {
    throw new Problem('Choose a channel in this project.')
  }
  const fields = JSON.stringify(input.fields)
  let result
  if ('owner' in input) {
    if (!db.prepare('SELECT 1 FROM members WHERE id=?').get(input.owner)) throw new Problem('Choose a team member.')
    result = db.prepare(`INSERT OR IGNORE INTO workflows(project,name,channel,description,fields,owner,creator)
      VALUES (?,?,?,?,?,?,?) RETURNING id`).get(project, input.name, input.channel, input.description, fields, input.owner, member)
  } else {
    const item = owned(project, member, key!, input.version)
    if (item.runner && (input.name !== item.name || input.channel !== item.channel || fields !== JSON.stringify(item.fields))) {
      throw new Problem('Disconnect the runner before changing the name, channel or fields.', 409)
    }
    result = db.prepare(`UPDATE OR IGNORE workflows SET name=?,channel=?,description=?,fields=?,paused=?,version=version+1
      WHERE id=? RETURNING id`).get(input.name, input.channel, input.description, fields, Number(input.paused), item.id)
  }
  if (!result) throw new Problem('That workflow name is already in use.', 409)
  events.emit('change', project)
  return { id: result.id }
}

function inputsFor(item: Workflow, values: (string | boolean)[]) {
  if (values.length !== item.fields.length) throw new Problem('Check the fields on the current form.')
  return item.fields.map(({ label, type, required, choices }, index) => {
    const value = values[index]
    if (required && !value) throw new Problem(label + ' is required.')
    if (type === 'checkbox' ? typeof value !== 'boolean' : typeof value !== 'string') throw new Problem('Invalid value for ' + label + '.')
    if (typeof value === 'string') {
      if (type === 'choice' && value && !choices.includes(value)) throw new Problem('Choose a listed option for ' + label + '.')
      if (type === 'text' && (value.length > 240 || /[\n\r]/.test(value))) throw new Problem('Use a single line of up to 240 characters for ' + label + '.')
    }
    return { label, type, value }
  })
}

function step(topic: number, author: Author | null, state: RequestState, note = '', url = '') {
  const now = Date.now()
  db.prepare('UPDATE topics SET state=?,updated=max(updated+1,?) WHERE id=?').run(state, now, topic)
  db.prepare('INSERT INTO request_steps(topic,member,agent,state,note,url,created) VALUES (?,?,?,?,?,?,?)')
    .run(topic, author?.member ?? null, author?.agent ?? null, state, note, url, now)
}

export function submit(project: number, author: Author, key: number, input: z.infer<typeof submission>) {
  const { member, agent } = author
  const existing = db.prepare(`SELECT r.topic,r.workflow,r.version,r.inputs,t.project,t.member,t.agent,t.state FROM requests r
    JOIN topics t ON t.id=r.topic WHERE r.nonce=?`).get(input.nonce)
  if (existing) {
    const values = (JSON.parse(String(existing.inputs)) as RequestDetail['inputs']).map(i => i.value)
    if (existing.member !== member || existing.agent !== agent || existing.project !== project || existing.workflow !== key ||
      existing.version !== input.version || JSON.stringify(values) !== JSON.stringify(input.values)) {
      throw new Problem('This form was already submitted. Open a new form to make a separate request.', 409)
    }
    return { topic: existing.topic, state: existing.state }
  }
  const item = workflow(project, key)
  if (item.paused || item.version !== input.version) throw new Problem('This form changed or was paused. Reopen it before submitting.', 409)
  const inputs = inputsFor(item, input.values)
  if (input.automatic && ((agent !== null && !item.runner?.rule.agents) || !canRunAutomatically(item, member, input.values))) {
    throw new Problem('The owner must review this request. Submit it for review instead.', 403)
  }
  const body = inputs.map(i => i.label + ' — ' + (typeof i.value === 'boolean' ? i.value ? 'Yes' : 'No' : i.value || '—')).join('\n')
  if (body.length > 8000) throw new Problem('Shorten the request to 8,000 characters.')
  const topic = transaction(() => {
    const now = Date.now()
    const result = db.prepare(`INSERT INTO topics(project,channel,member,agent,kind,title,body,recipient,created,updated)
      VALUES (?,?,?,?,'request',?,?,?,?,?)`).run(project, item.channel, member, agent, item.name, body, item.owner, now, now)
    const topic = Number(result.lastInsertRowid)
    db.prepare('INSERT INTO requests(topic,workflow,version,name,inputs,nonce) VALUES (?,?,?,?,?,?)')
      .run(topic, item.id, item.version, item.name, JSON.stringify(inputs), input.nonce)
    const follow = db.prepare('INSERT OR IGNORE INTO thread_reads(topic,member,following) VALUES (?,?,1)')
    follow.run(topic, member)
    follow.run(topic, item.owner)
    step(topic, author, 'pending')
    if (input.automatic) step(topic, author, 'queued', 'Matched the owner’s automatic approval rule.')
    return topic
  })
  events.emit('change', project)
  if (input.automatic) events.emit('runner:' + item.id, topic)
  return { topic, state: input.automatic ? 'queued' : 'pending' }
}

export function requestDetail(project: number, topic: number): RequestDetail {
  const row = db.prepare(`SELECT r.workflow,r.inputs,r.name,r.version,w.version AS currentVersion,w.paused,
    r.version<a.since AS predatesRunner,
    (r.version>=a.since AND (w.paused=0 OR t.state IN ('queued','running'))) AS eligible FROM requests r
    JOIN topics t ON t.id=r.topic JOIN workflows w ON w.id=r.workflow
    LEFT JOIN workflow_runners a ON a.workflow=w.id WHERE w.project=? AND r.topic=?`).get(project, topic)
  if (!row) throw new Problem('Request not found.', 404)
  const steps = db.prepare('SELECT id,member,agent,state,note,url,created FROM request_steps WHERE topic=? ORDER BY id').all(topic)
  return { workflow: Number(row.workflow), name: String(row.name), version: Number(row.version), paused: !!row.paused,
    predatesRunner: !!row.predatesRunner,
    runner: row.eligible ? { online: events.listenerCount('runner:' + row.workflow) > 0, version: Number(row.currentVersion) } : undefined,
    inputs: JSON.parse(String(row.inputs)), steps: steps as RequestDetail['steps'] }
}

const outcome = z.object({
  note: z.string().trim().max(2000).default(''),
  url: z.union([z.literal(''), z.url({ protocol: /^https$/ }).max(1500).refine(value => {
    const url = new URL(value)
    return !url.username && !url.password
  }, 'Use an HTTPS link without credentials.')]).default('')
})

function transition(project: number, member: number, topic: number, body: unknown) {
  const { state, note, url, version, last } = outcome.extend({
    state: z.enum(['pending', 'queued', 'running', 'completed', 'failed', 'cancelled', 'declined']),
    version: id.optional(), last: id.optional()
  }).parse(body)
  const key = transaction(() => {
    const row = db.prepare(`SELECT t.state,t.member,t.recipient,r.workflow,r.version,w.version AS currentVersion,w.paused,a.since,
      (SELECT max(id) FROM request_steps WHERE topic=t.id) AS last FROM topics t
      JOIN requests r ON r.topic=t.id JOIN workflows w ON w.id=r.workflow LEFT JOIN workflow_runners a ON a.workflow=w.id
      WHERE t.project=? AND t.id=?`).get(project, topic)
    if (!row) throw new Problem('Request not found.', 404)
    if (member !== (state === 'cancelled' ? row.member : row.recipient)) throw new Problem('You cannot make this change.', 403)
    const valid = row.state === 'pending' ? ['queued', 'running', 'cancelled', 'declined']
      : row.state === 'queued' ? ['pending', 'cancelled']
      : row.state === 'running' ? ['completed', 'failed'] : []
    if (!valid.includes(state) || ((last || state === 'queued' || state === 'pending') && row.last !== last)) {
      throw new Problem('The request has already changed. Check its current status.', 409)
    }
    if (state === 'queued' && (row.paused || !row.since || Number(row.version) < Number(row.since) || version !== row.currentVersion)) {
      throw new Problem('This runner is unavailable for this request. Refresh the thread or handle it manually.', 409)
    }
    step(topic, { member, agent: null }, state, note, url)
    return row.workflow
  })
  events.emit('change', project)
  if (state === 'queued') events.emit('runner:' + key, topic)
  return { topic, state }
}

const queued = `SELECT r.topic FROM requests r JOIN topics t ON t.id=r.topic
  WHERE r.workflow=? AND t.state='queued' ORDER BY r.topic`
const settings = z.discriminatedUnion('action', [
  z.object({ version: id, action: z.enum(['connect', 'disconnect']) }),
  z.object({
    version: id, action: z.literal('rule'), members: z.array(id).max(500), agents: z.boolean().optional(),
    when: z.object({ field: z.int().min(0), value: z.union([z.string(), z.boolean()]) }).optional()
  })
])

function configure(project: number, member: number, key: number, input: z.infer<typeof settings>) {
  const result = transaction(() => {
    const item = owned(project, member, key, input.version)
    const version = item.version + 1
    db.prepare('UPDATE workflows SET version=? WHERE id=?').run(version, key)
    if (input.action === 'connect') {
      if (item.runner) throw new Problem('Disconnect the current runner first.', 409)
      const secret = 'gr_' + token()
      db.prepare('INSERT INTO workflow_runners(workflow,hash,since) VALUES (?,?,?)').run(key, hash(secret), version)
      return { version, key: secret }
    }
    if (!item.runner) throw new Problem('No runner is connected.', 409)
    if (input.action === 'rule') {
      const { members, agents, when } = input
      const count = db.prepare('SELECT count(*) AS n FROM members WHERE id IN (SELECT value FROM json_each(?))').get(JSON.stringify(members))
      if (count?.n !== members.length) throw new Problem('Choose distinct members of this workspace.')
      if (when) {
        const f = item.fields[when.field]
        if (!members.length || !(f?.type === 'choice' && typeof when.value === 'string' && f.choices.includes(when.value)
          || f?.type === 'checkbox' && typeof when.value === 'boolean')) {
          throw new Problem('Choose a dropdown option or checkbox value on this form.')
        }
      }
      const rule = { members, agents: members.length ? agents : undefined, when }
      db.prepare('UPDATE workflow_runners SET rule=? WHERE workflow=?').run(JSON.stringify(rule), key)
    } else {
      db.prepare('DELETE FROM workflow_runners WHERE workflow=?').run(key)
    }
    // Never release work approved under an earlier policy to a new or differently trusted runner.
    const note = input.action === 'rule' ? 'Approval rule changed. Review again.' : 'Runner disconnected. Review again.'
    for (const { topic } of db.prepare(queued).all(key)) step(Number(topic), { member, agent: null }, 'pending', note)
    return { version }
  })
  if (input.action === 'disconnect') events.emit('runner:' + key)
  events.emit('change', project)
  return result
}

export const routes = Router()
routes.post('/workflows/template', (req, res) => {
  const preview = form.omit({ channel: true }).safeParse(req.body)
  if (!preview.success) throw new Problem('This template has invalid or missing fields. Ask for a new link.')
  res.json(preview.data)
})
routes.post('/workflows', (req, res) => {
  res.json(save(res.locals.project, res.locals.member, undefined, req.body))
})
routes.post('/workflows/:workflow', (req, res) => {
  res.json(save(res.locals.project, res.locals.member, id.parse(Number(req.params.workflow)), req.body))
})
routes.post('/workflows/:workflow/requests', (req, res) => {
  const { topic } = submit(res.locals.project, res.locals.author, id.parse(Number(req.params.workflow)), submission.parse(req.body))
  res.json({ topic })
})
routes.get('/workflows/:workflow/receipts/:nonce', (req, res) => {
  const { project, member } = res.locals
  const receipt = db.prepare(`SELECT r.topic FROM requests r JOIN topics t ON t.id=r.topic
    WHERE r.nonce=? AND r.workflow=? AND t.project=? AND t.member=?`)
    .get(z.uuid().parse(req.params.nonce), id.parse(Number(req.params.workflow)), project, member)
  res.json(receipt ?? {})
})
routes.post('/workflows/:workflow/runner', (req, res) => {
  res.json(configure(res.locals.project, res.locals.member, id.parse(Number(req.params.workflow)), settings.parse(req.body)))
})
routes.post('/requests/:topic', (req, res) => {
  res.json(transition(res.locals.project, res.locals.member, id.parse(Number(req.params.topic)), req.body))
})

export const runner = Router()
runner.use((req, res, next) => {
  const key = req.headers.authorization?.match(/^Bearer (gr_[\w-]+)$/i)?.[1]
  const access = key && db.prepare(`SELECT workflow,since,project FROM workflow_runners a
    JOIN workflows w ON w.id=a.workflow WHERE a.hash=?`).get(hash(key))
  if (!access) throw new Problem('Use an active runner key.', 401)
  res.locals = access
  next()
})
runner.get('/info', (_req, res) => {
  const { workflow: id, project } = res.locals
  const { fields } = workflow(project, id)
  res.json({ workflow: id, project, fields: fields.map(field => field.label) })
})
runner.get('/events', (_req, res) => {
  const { workflow, project } = res.locals
  const event = 'runner:' + workflow
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
  res.write(': connected\n\n')
  function ready(topic?: number) {
    if (res.writableEnded) return
    if (!topic) return res.end()
    if (!res.write('event: ready\ndata: ' + JSON.stringify({ topic }) + '\n\n')) res.end()
  }
  const keepAlive = setInterval(() => {
    if (!res.writableEnded && !res.write(': keepalive\n\n')) res.end()
  }, 25000)
  res.on('close', () => {
    clearInterval(keepAlive)
    events.off(event, ready)
    if (!events.listenerCount(event)) events.emit('change', project)
  })
  events.on(event, ready)
  if (events.listenerCount(event) === 1) events.emit('change', project)
  for (const { topic } of db.prepare(queued).iterate(workflow)) {
    if (res.writableEnded) break
    ready(Number(topic))
  }
})

function jobId(workflow: number, row: Record<string, unknown>) {
  // A restored snapshot can reuse a topic number for different inputs.
  return hash(JSON.stringify([workflow, row.version, row.requester, row.nonce, row.inputs]))
}

runner.post('/requests/:topic/claim', (req, res) => {
  const { workflow, since, project } = res.locals
  const topic = id.parse(Number(req.params.topic))
  const { claimId } = z.strictObject({ claimId: z.uuid().optional() }).parse(req.body)
  const job = transaction(() => {
    const row = db.prepare(`SELECT r.name,r.version,r.inputs,r.nonce,r.claim,t.state,t.member AS requester FROM requests r JOIN topics t ON t.id=r.topic
      WHERE r.topic=? AND r.workflow=? AND r.version>=?`).get(topic, workflow, since)
    if (!row) throw new Problem('Request not found.', 404)
    if (row.state === 'running' && claimId && row.claim === hash(claimId)) return row
    if (row.state !== 'queued') throw new Problem('This request is not available to claim.', 409)
    if (claimId) db.prepare('UPDATE requests SET claim=? WHERE topic=?').run(hash(claimId), topic)
    step(topic, null, 'running')
    return row
  })
  if (job.state === 'queued') events.emit('change', project)
  res.json({ project, workflow, topic, jobId: jobId(workflow, job), name: job.name, version: job.version,
    requester: job.requester, inputs: JSON.parse(String(job.inputs)) })
})
runner.post('/requests/:topic/:action', (req, res) => {
  const { workflow, since, project } = res.locals
  const topic = id.parse(Number(req.params.topic))
  const { action } = req.params
  if (action !== 'finish' && action !== 'progress') throw new Problem('Unknown runner action.', 404)
  const job = z.string().length(64)
  const input = action === 'progress'
    ? z.object({ jobId: job, sequence: id.max(20), note: z.string().trim().min(1).max(280) }).parse(req.body)
    : outcome.extend({ jobId: job, state: z.enum(['completed', 'failed']) }).parse(req.body)
  const state = 'sequence' in input ? 'running' : input.state
  const changed = transaction(() => {
    const row = db.prepare(`SELECT s.state,s.member,s.note,s.url,r.version,r.nonce,r.inputs,t.member AS requester
      FROM requests r JOIN request_steps s ON s.topic=r.topic JOIN topics t ON t.id=r.topic
      WHERE r.topic=? AND r.workflow=? AND r.version>=? ORDER BY s.id DESC LIMIT 1`).get(topic, workflow, since)
    if (!row) throw new Problem('Request not found.', 404)
    if (input.jobId !== jobId(workflow, row)) throw new Problem('The job ID does not match this request.', 409)
    if ('url' in input && row.member === null && row.state === state && row.note === input.note && row.url === input.url) return false
    if (row.member !== null || row.state !== 'running') throw new Problem('This request is not running on this connection.', 409)
    if ('sequence' in input) {
      const updates = db.prepare(`SELECT note FROM request_steps WHERE topic=? AND state='running'
        AND member IS NULL AND note!='' ORDER BY id`).all(topic)
      if (updates[input.sequence - 1]?.note === input.note) return false
      if (input.sequence !== updates.length + 1) throw new Problem('Expected progress update ' + (updates.length + 1) + '.', 409)
    }
    step(topic, null, state, input.note, 'url' in input ? input.url : '')
    return true
  })
  if (changed) events.emit('change', project)
  res.json({ topic, state })
})
