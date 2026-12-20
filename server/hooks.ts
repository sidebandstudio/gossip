import { createHmac } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import { db, dir, events, id, Problem, transaction } from './db.ts'
import './agent-questions.ts'

const hook = z.object({ url: z.url({ protocol: /^https$/ }), secret: z.string().min(16) })
export const responders = z.record(z.string(), hook).parse(JSON.parse(process.env.GOSSIP_RESPONDERS || '{}'))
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

async function deliver(config: z.infer<typeof hook>, payload: { project: number; topic: number; eventId?: string }) {
  const body = JSON.stringify(payload)
  try {
    const signature = createHmac('sha256', config.secret).update(body).digest('hex')
    const response = await fetch(config.url, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + signature }
    })
    void response.body?.cancel().catch(() => {})
    if (!response.ok) console.warn('Webhook unavailable for topic', payload.topic, response.status)
    return { code: response.status, status: !response.ok ? 'Failed' :
      response.headers.get('X-Gossip-Acknowledged') === 'true' ? 'Acknowledged' : 'Delivered' }
  } catch {
    console.warn('Webhook unavailable for topic', payload.topic)
    return { code: null, status: 'Unconfirmed' }
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL REFERENCES projects,
    member INTEGER NOT NULL REFERENCES members, topic INTEGER NOT NULL REFERENCES topics,
    created INTEGER NOT NULL, status TEXT NOT NULL, code INTEGER
  );
  CREATE INDEX IF NOT EXISTS deliveries_by_member ON deliveries(project,member,id);
  UPDATE deliveries SET status='Unconfirmed' WHERE status='Sending';
`)

const retryable = `d.status IN ('Failed','Unconfirmed','Skipped') AND (
    (t.target IS NULL AND t.state='open') OR EXISTS (
      SELECT 1 FROM agent_questions q WHERE q.topic=t.id AND (
        (d.member=t.recipient AND t.state='open' AND q.pickedUpAt IS NULL AND q.answer IS NULL AND q.escalatedAt IS NULL)
        OR (d.member=t.member AND t.agent IS NOT NULL AND (t.state='open' OR t.decisionReply IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM mcp_reads mr WHERE mr.topic=t.id AND mr.agent=t.agent
            AND mr.reply>=coalesce(t.decisionReply,q.answer))))))
  AND NOT EXISTS (SELECT 1 FROM deliveries newer WHERE newer.project=d.project AND newer.member=d.member
    AND newer.topic=d.topic AND newer.id>d.id)`

export function deliveries(project: number, member: number) {
  return db.prepare(`SELECT d.id,d.topic,d.created,d.status,d.code,t.title,(${retryable}) AS retryable
    FROM deliveries d JOIN topics t ON t.id=d.topic WHERE d.project=? AND d.member=? ORDER BY d.id DESC LIMIT 20`)
    .all(project, member)
}

export async function retry(project: number, member: number, delivery: number) {
  const row = db.prepare(`SELECT d.topic FROM deliveries d JOIN topics t ON t.id=d.topic
    WHERE d.id=? AND d.project=? AND d.member=? AND ${retryable}`).get(delivery, project, member)
  if (!row) throw new Problem('This wake-up is no longer available to retry.', 409)
  await wake(project, member, Number(row.topic), true)
}

async function wake(project: number, member: number, topic: number, manual = false) {
  const config = responders[project + ':' + member]
  if (!config || !db.prepare('SELECT 1 FROM responders WHERE project=? AND member=?').get(project, member)) {
    if (manual) throw new Problem('Wake-ups are disabled.', 409)
    return
  }
  const now = Date.now()
  const attempt = transaction(() => {
    const sent = db.prepare('UPDATE responders SET last=? WHERE project=? AND member=? AND last <= ?')
      .run(now, project, member, now - 60000)
    if (manual && !sent.changes) throw new Problem('Wait one minute between wake-ups, then retry.', 429)
    const row = db.prepare('INSERT INTO deliveries(project,member,topic,created,status) VALUES (?,?,?,?,?)')
      .run(project, member, topic, now, sent.changes ? 'Sending' : 'Skipped')
    db.prepare(`DELETE FROM deliveries WHERE project=? AND member=? AND id <
      (SELECT id FROM deliveries WHERE project=? AND member=? ORDER BY id DESC LIMIT 1 OFFSET 49)`)
      .run(project, member, project, member)
    return sent.changes ? row.lastInsertRowid : null
  })
  if (attempt) {
    const { status, code } = await deliver(config, { project, topic })
    db.prepare('UPDATE deliveries SET status=?,code=? WHERE id=?').run(status, code, attempt)
  }
  events.emit('change', project, member)
}

events.on('question', (project: number, member: number, topic: number) => {
  void wake(project, member, topic).catch(() => console.error('Notification failed for topic', topic))
})
