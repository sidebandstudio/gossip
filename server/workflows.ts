import { Router } from 'express'
import { z } from 'zod'
import type { RequestDetail, RequestState, Workflow } from '../model.ts'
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
`)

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
const submission = z.object({
  version: id, nonce: z.uuid(), values: z.array(z.union([z.string().trim().max(2000), z.boolean()])).max(12)
})

const columns = 'id,name,description,channel,owner,creator,version,fields,paused'

function decode(row: Record<string, unknown>) {
  return { ...row, fields: JSON.parse(String(row.fields)), paused: !!row.paused } as Workflow
}

export function workflows(project: number, room?: string) {
  return db.prepare(`SELECT ${columns} FROM workflows WHERE project=? AND (?='' OR channel=?) ORDER BY paused,name`)
    .all(project, room || '', room || '').map(decode)
}

function workflow(project: number, key: number) {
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

function step(topic: number, member: number | null, state: RequestState, note = '', url = '') {
  const now = Date.now()
  db.prepare('UPDATE topics SET state=?,updated=max(updated+1,?) WHERE id=?').run(state, now, topic)
  db.prepare('INSERT INTO request_steps(topic,member,state,note,url,created) VALUES (?,?,?,?,?,?)')
    .run(topic, member, state, note, url, now)
}

function submit(project: number, member: number, key: number, input: z.infer<typeof submission>) {
  const existing = db.prepare(`SELECT r.topic,r.workflow,r.version,r.inputs,t.project,t.member FROM requests r
    JOIN topics t ON t.id=r.topic WHERE r.nonce=?`).get(input.nonce)
  if (existing) {
    const values = (JSON.parse(String(existing.inputs)) as RequestDetail['inputs']).map(i => i.value)
    if (existing.member !== member || existing.project !== project || existing.workflow !== key ||
      existing.version !== input.version || JSON.stringify(values) !== JSON.stringify(input.values)) {
      throw new Problem('This form was already submitted. Open a new form to make a separate request.', 409)
    }
    return { topic: existing.topic }
  }
  const item = workflow(project, key)
  if (item.paused || item.version !== input.version) throw new Problem('This form changed or was paused. Reopen it before submitting.', 409)
  const inputs = inputsFor(item, input.values)
  const body = inputs.map(i => i.label + ' — ' + (typeof i.value === 'boolean' ? i.value ? 'Yes' : 'No' : i.value || '—')).join('\n')
  if (body.length > 8000) throw new Problem('Shorten the request to 8,000 characters.')
  const topic = transaction(() => {
    const now = Date.now()
    const result = db.prepare(`INSERT INTO topics(project,channel,member,kind,title,body,recipient,created,updated)
      VALUES (?,?,?,'request',?,?,?,?,?)`).run(project, item.channel, member, item.name, body, item.owner, now, now)
    const topic = Number(result.lastInsertRowid)
    db.prepare('INSERT INTO requests(topic,workflow,version,name,inputs,nonce) VALUES (?,?,?,?,?,?)')
      .run(topic, item.id, item.version, item.name, JSON.stringify(inputs), input.nonce)
    const follow = db.prepare('INSERT OR IGNORE INTO thread_reads(topic,member,following) VALUES (?,?,1)')
    follow.run(topic, member)
    follow.run(topic, item.owner)
    step(topic, member, 'pending')
    return topic
  })
  events.emit('change', project)
  return { topic }
}

export function requestDetail(project: number, topic: number): RequestDetail {
  const row = db.prepare(`SELECT r.workflow,r.inputs,r.name,r.version FROM requests r
    JOIN workflows w ON w.id=r.workflow WHERE w.project=? AND r.topic=?`).get(project, topic)
  if (!row) throw new Problem('Request not found.', 404)
  const steps = db.prepare('SELECT member,state,note,url,created FROM request_steps WHERE topic=? ORDER BY id').all(topic)
  return { workflow: Number(row.workflow), name: String(row.name), version: Number(row.version),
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
  const { state, note, url } = outcome.extend({
    state: z.enum(['running', 'completed', 'failed', 'cancelled', 'declined'])
  }).parse(body)
  transaction(() => {
    const row = db.prepare(`SELECT state,member,recipient FROM topics WHERE project=? AND id=? AND kind='request'`).get(project, topic)
    if (!row) throw new Problem('Request not found.', 404)
    if (member !== (state === 'cancelled' ? row.member : row.recipient)) throw new Problem('You cannot make this change.', 403)
    const valid = row.state === 'pending' ? ['running', 'cancelled', 'declined']
      : row.state === 'running' ? ['completed', 'failed'] : []
    if (!valid.includes(state)) throw new Problem('The request has already changed. Check its current status.', 409)
    step(topic, member, state, note, url)
  })
  events.emit('change', project)
  return { topic, state }
}

export const routes = Router()
routes.post('/workflows', (req, res) => {
  res.json(save(res.locals.project, res.locals.member, undefined, req.body))
})
routes.post('/workflows/:workflow', (req, res) => {
  res.json(save(res.locals.project, res.locals.member, id.parse(Number(req.params.workflow)), req.body))
})
routes.post('/workflows/:workflow/requests', (req, res) => {
  res.json(submit(res.locals.project, res.locals.member, id.parse(Number(req.params.workflow)), submission.parse(req.body)))
})
routes.post('/requests/:topic', (req, res) => {
  res.json(transition(res.locals.project, res.locals.member, id.parse(Number(req.params.topic)), req.body))
})
