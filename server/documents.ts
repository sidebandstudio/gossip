import { z } from 'zod'
import { db, events, Problem, transaction } from './db.ts'

export const markdown = z.string().max(1_500_000).refine(s => s.trim(), 'A document needs content.')
export const revision = z.object({ version: z.number().int().nonnegative(), body: markdown })

// A null topic is the project's published agent guide, separate from channel content.
export function latest(project: number, topic: number | null, version?: number) {
  const row = db.prepare(`SELECT version,body FROM revisions WHERE project=? AND topic IS ?
    AND (? IS NULL OR version=?) ORDER BY version DESC LIMIT 1`)
    .get(project, topic, version ?? null, version ?? null) as { version: number; body: string } | undefined
  if (!row && (topic || version)) throw new Problem('Revision not found.', 404)
  return row ?? { version: 0, body: '' }
}

export function history(project: number, topic: number | null) {
  return db.prepare(`SELECT version,member,created FROM revisions WHERE project=? AND topic IS ?
    ORDER BY version DESC`).all(project, topic)
}

export function canPublishGuide(member: number) {
  return db.prepare('SELECT min(id) AS owner FROM members').get()?.owner === member
}

export function revise(project: number, member: number, topic: number | null, input: z.infer<typeof revision>) {
  if (!topic && !canPublishGuide(member)) throw new Problem('Only the workspace creator can publish the agent guide.', 403)
  const version = transaction(() => {
    const current = latest(project, topic)
    if (current.version !== input.version) throw new Problem('A newer version was published. Copy your edits before reloading.', 409)
    const now = Date.now()
    db.prepare('INSERT INTO revisions VALUES (?,?,?,?,?,?)')
      .run(project, topic, current.version + 1, member, input.body, now)
    if (topic) db.prepare('UPDATE topics SET updated=? WHERE project=? AND id=?').run(now, project, topic)
    return current.version + 1
  })
  events.emit('change', project)
  return { version }
}
