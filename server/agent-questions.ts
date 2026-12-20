import { z } from 'zod'
import type { Author } from '../model.ts'
import { db, events, id, Problem, transaction } from './db.ts'

// A follow-up from the asker returns the turn to the target. Other agents cannot answer on its behalf.
export const questionTurn = `LEFT JOIN replies turn ON turn.id=(SELECT id FROM replies r
  WHERE t.kind='question' AND r.topic=t.id AND NOT r.automatic AND NOT r.commentOnly AND (
    (t.target IS NOT NULL AND aq.escalatedAt IS NULL AND (r.agent=t.target OR (r.member=t.member AND r.agent IS t.agent)))
    OR (t.target IS NULL AND r.agent IS NULL AND (r.member=t.member OR t.recipient IS NULL OR r.member=t.recipient)))
  ORDER BY r.id DESC LIMIT 1)`

db.exec(`
  CREATE TABLE IF NOT EXISTS agent_receipts (
    topic INTEGER PRIMARY KEY REFERENCES topics, pickedUpAt INTEGER, dueAt INTEGER,
    escalatedAt INTEGER, reason TEXT, escalatedBy INTEGER REFERENCES members, escalatedByAgent INTEGER REFERENCES agents,
    acceptedReply INTEGER REFERENCES replies, closedByAgent INTEGER REFERENCES agents
  );
  CREATE INDEX IF NOT EXISTS question_deadlines ON agent_receipts(dueAt) WHERE dueAt IS NOT NULL;
  CREATE TEMP VIEW agent_questions AS
    SELECT t.id AS topic, t.project, t.channel, t.title, t.member, t.agent, t.recipient, t.target,
      t.updated, t.state, t.decisionReply, aq.pickedUpAt, aq.dueAt, aq.escalatedAt, aq.reason,
      coalesce(aq.acceptedReply,CASE WHEN turn.agent=t.target THEN turn.id END) AS answer
    FROM topics t LEFT JOIN agent_receipts aq ON aq.topic=t.id ${questionTurn}
    WHERE t.target IS NOT NULL AND t.kind='question';
`)

export const escalation = z.object({ topic: id, reason: z.string().trim().min(1).max(280).regex(/^[^\r\n]+$/) })

export function updateQuestion(project: number, author: Author, topic: number, reason?: string) {
  const result = transaction(() => {
    const q = db.prepare('SELECT * FROM agent_questions WHERE project=? AND topic=?').get(project, topic)
    if (!q) throw new Problem('Choose a question addressed to an agent in this project.', 404)
    const target = author.agent === q.target
    const involved = author.agent ? target || author.agent === q.agent : author.member === q.recipient || author.member === q.member
    if (reason ? !involved : !target) throw new Problem('Only the assigned agent can pick up this question. Only participants can escalate it.', 403)
    if (q.state !== 'open' || q.answer) throw new Problem('This question already has an answer or was closed.', 409)
    if (q.escalatedAt && q.reason !== reason) throw new Problem('This question already needs a human answer.', 409)
    const now = Math.max(Date.now(), Number(q.updated) + 1)
    db.prepare('INSERT OR IGNORE INTO agent_receipts(topic) VALUES(?)').run(topic)
    if (reason) {
      db.prepare(`UPDATE agent_receipts SET escalatedAt=?,reason=?,escalatedBy=?,escalatedByAgent=?,dueAt=NULL
        WHERE topic=? AND escalatedAt IS NULL`).run(now, reason, author.member, author.agent, topic)
    } else {
      db.prepare('UPDATE agent_receipts SET pickedUpAt=? WHERE topic=? AND pickedUpAt IS NULL').run(now, topic)
    }
    if (reason ? !q.escalatedAt : !q.pickedUpAt) db.prepare('UPDATE topics SET updated=? WHERE id=?').run(now, topic)
    return { topic, target: q.target, recipient: q.recipient, status: reason ? 'needs_human' : 'picked_up' }
  })
  events.emit('change', project)
  return result
}

let deadline: NodeJS.Timeout | undefined

// Only questions with an explicit deadline schedule work. On restart the earliest overdue row fires first.
export function scheduleEscalation() {
  clearTimeout(deadline)
  const next = db.prepare('SELECT min(dueAt) AS due FROM agent_receipts WHERE dueAt IS NOT NULL').get()?.due
  if (!next) return
  deadline = setTimeout(() => {
    const now = Date.now()
    const projects = transaction(() => {
      const rows = db.prepare(`SELECT project,topic,updated FROM agent_questions
        WHERE dueAt<=? AND state='open' AND answer IS NULL AND escalatedAt IS NULL`).all(now)
      for (const row of rows) {
        const at = Math.max(now, Number(row.updated) + 1)
        db.prepare('UPDATE agent_receipts SET escalatedAt=?,reason=? WHERE topic=?')
          .run(at, 'The assigned agent didn’t answer before the requested deadline.', row.topic)
        db.prepare('UPDATE topics SET updated=? WHERE id=?').run(at, row.topic)
      }
      db.prepare('UPDATE agent_receipts SET dueAt=NULL WHERE dueAt<=?').run(now)
      return new Set(rows.map(row => row.project))
    })
    for (const project of projects) events.emit('change', project)
    scheduleEscalation()
  }, Math.max(0, Number(next) - Date.now())).unref()
}

scheduleEscalation()

export function questionQueue(project: number, key: number, agent: number | undefined, limit: number, offset = 0) {
  return db.prepare(`WITH mine AS (SELECT id FROM agents WHERE key=:key AND (:agent IS NULL OR id=:agent))
    SELECT topic,title,channel,member,agent,recipient,target,pickedUpAt,dueAt,escalatedAt,reason,
      coalesce(decisionReply,answer) AS answerReply, CASE
        WHEN decisionReply IS NOT NULL THEN 'read_decision'
        WHEN escalatedAt IS NOT NULL THEN 'waiting_for_human'
        WHEN answer IS NOT NULL THEN 'review_reply'
        WHEN target NOT IN mine THEN 'waiting_for_agent'
        WHEN pickedUpAt IS NOT NULL THEN 'answer'
        ELSE 'acknowledge' END AS action
    FROM agent_questions q WHERE project=:project AND (
      (state='open' AND (agent IN mine OR (target IN mine AND answer IS NULL AND escalatedAt IS NULL)))
      OR (decisionReply IS NOT NULL AND agent IN mine AND NOT EXISTS (
        SELECT 1 FROM mcp_reads mr WHERE mr.topic=q.topic AND mr.key=:key AND mr.agent=q.agent AND mr.reply>=q.decisionReply)))
    ORDER BY action IN ('waiting_for_agent','waiting_for_human'), updated DESC,topic DESC LIMIT :limit OFFSET :offset`)
    .all({ project, key, agent: agent ?? null, limit, offset })
}
