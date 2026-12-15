import { z } from 'zod'
import { db, events, id, Problem } from './db.ts'
import { filters } from './board.ts'
import type { SavedMessage } from '../model.ts'

db.exec(`
  CREATE TABLE IF NOT EXISTS bookmarks (
    id INTEGER PRIMARY KEY, member INTEGER NOT NULL REFERENCES members, topic INTEGER NOT NULL REFERENCES topics,
    reply INTEGER NOT NULL, saved INTEGER NOT NULL, remindAt INTEGER, UNIQUE(member,topic,reply)
  );
  CREATE INDEX IF NOT EXISTS saved_by_member ON bookmarks(member,saved DESC,id DESC);
  CREATE INDEX IF NOT EXISTS due_by_member ON bookmarks(member,remindAt) WHERE remindAt IS NOT NULL;
`)

const message = z.object({ topic: id, reply: id.or(z.literal(0)), active: z.boolean(), remindAt: id.nullable().optional() })
export function saveMessage(project: number, member: number, body: unknown) {
  const { topic, reply, active, remindAt } = message.parse(body)
  const now = Date.now()
  if (remindAt && (remindAt <= now || remindAt > 8640000000000000)) throw new Problem('Choose a time in the future.')
  if (!db.prepare(`SELECT 1 FROM topics WHERE project=? AND id=?
    AND (?=0 OR EXISTS (SELECT 1 FROM replies WHERE topic=topics.id AND id=?))`).get(project, topic, reply, reply))
    throw new Problem('Message not found.', 404)
  // A delayed save must not clear a reminder. Dismissing a stale reminder must not recreate a removed bookmark.
  const result = !active ? db.prepare('DELETE FROM bookmarks WHERE member=? AND topic=? AND reply=?').run(member, topic, reply)
    : remindAt === null ? db.prepare('UPDATE bookmarks SET remindAt=NULL WHERE member=? AND topic=? AND reply=?').run(member, topic, reply)
    : db.prepare(`INSERT INTO bookmarks(member,topic,reply,saved,remindAt) VALUES (?,?,?,?,?)
      ON CONFLICT(member,topic,reply) DO UPDATE SET remindAt=excluded.remindAt WHERE excluded.remindAt IS NOT NULL`)
      .run(member, topic, reply, now, remindAt ?? null)
  if (result.changes) events.emit('change', project, member)
}

export function reminders(project: number, member: number) {
  const now = Date.now()
  const row = db.prepare(`SELECT count(*) FILTER(WHERE remindAt<=:now) AS due, max(remindAt) FILTER(WHERE remindAt<=:now) AS latestDue,
      min(remindAt) FILTER(WHERE remindAt>:now) AS nextReminder
    FROM bookmarks b JOIN topics t ON t.id=b.topic WHERE b.member=? AND t.project=? AND remindAt IS NOT NULL`)
    .get({ now }, member, project)
  return { ...row, asOf: now }
}

const search = filters.pick({ before: true, q: true })
export function savedMessages(project: number, member: number, query: unknown, due?: number) {
  const { q, before } = search.parse(query)
  const [time, key] = before?.split(':').map(Number) ?? [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]
  return db.prepare(`WITH saved AS (SELECT b.id,b.topic,b.reply,b.saved,b.remindAt,t.channel,t.kind,t.title,
    CASE WHEN b.reply=0 THEN t.member ELSE r.member END AS member,
    CASE WHEN b.reply=0 THEN t.agent ELSE r.agent END AS agent,
    CASE WHEN b.reply!=0 THEN r.body WHEN t.kind='document' THEN (SELECT body FROM revisions
      WHERE project=t.project AND topic=t.id ORDER BY version DESC LIMIT 1) ELSE t.body END AS message,
    (SELECT alt FROM screenshots WHERE topic=t.id AND coalesce(reply,0)=b.reply ORDER BY id LIMIT 1) AS image
    FROM bookmarks b JOIN topics t ON t.id=b.topic LEFT JOIN replies r ON r.id=b.reply AND r.topic=t.id
    WHERE t.project=? AND b.member=? AND (b.saved,b.id)<(?,?) AND (? IS NULL OR b.remindAt<=?))
    SELECT id,topic,reply,saved,remindAt,channel,kind,title,member,agent,image,substr(message,1,260) AS body
    FROM saved WHERE ?='' OR instr(lower(concat_ws(' ',channel,title,message,image)),lower(?))
    ORDER BY saved DESC,id DESC LIMIT 40`).all(project, member, time, key, due ?? null, due ?? null, q, q) as SavedMessage[]
}
