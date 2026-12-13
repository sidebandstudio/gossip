import { indexLinks } from './links.ts'
import { z } from 'zod'
import { reporting, type Author, type GuideSettings } from '../model.ts'
import { db, events, Problem, transaction } from './db.ts'

export const markdown = z.string().max(1_500_000).refine(s => s.trim(), 'A document needs content.')
export const guideRevision = z.object({
  version: z.number().int().nonnegative(), body: z.string().trim().max(4000),
  settings: z.object({
    reporting: z.enum(reporting),
    notes: z.record(z.string(), z.string().trim().min(1).max(400))
      .refine(notes => Object.values(notes).join('').length <= 4000, 'Keep all channel notes under 4,000 characters.')
  }).optional()
})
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
  return db.prepare(`SELECT version,member,agent,created FROM revisions WHERE project=? AND topic IS ?
    ORDER BY version DESC`).all(project, topic)
}

export function guide(project: number, version?: number) {
  const page = latest(project, null, version)
  const row = db.prepare('SELECT reporting,notes FROM guide_settings WHERE project=? AND version=?')
    .get(project, page.version)
  const settings: GuideSettings = row
    ? { reporting: row.reporting as GuideSettings['reporting'], notes: JSON.parse(String(row.notes)) }
    : { reporting: 'milestones', notes: {} }
  return { ...page, settings }
}

export function revise(project: number, { member, agent }: Author, topic: number | null, input: z.infer<typeof guideRevision>) {
  if (agent && (!topic || !db.prepare("SELECT 1 FROM topics WHERE project=? AND id=? AND kind='document' AND member=?").get(project, topic, member))) {
    throw new Problem('Agents may only revise their own member’s documents. Suggest other changes in a reply.', 403)
  }
  const version = transaction(() => {
    const current = latest(project, topic)
    if (current.version !== input.version) throw new Problem('A newer version was published. Copy your edits before reloading.', 409)
    if (topic === null) {
      const settings = input.settings ?? guide(project).settings
      for (const channel of Object.keys(settings.notes)) {
        if (!db.prepare('SELECT 1 FROM channels WHERE project=? AND name=?').get(project, channel)) {
          throw new Problem('Choose an existing project channel.')
        }
      }
      db.prepare('INSERT INTO guide_settings VALUES (?,?,?,?)')
        .run(project, current.version + 1, settings.reporting, JSON.stringify(settings.notes))
    }
    const now = Date.now()
    db.prepare('INSERT INTO revisions(project,topic,version,member,body,created,agent) VALUES (?,?,?,?,?,?,?)')
      .run(project, topic, current.version + 1, member, input.body, now, agent)
    if (topic) {
      indexLinks(project, topic, input.body)
      db.prepare('UPDATE topics SET updated=? WHERE project=? AND id=?').run(now, project, topic)
    }
    return current.version + 1
  })
  events.emit('change', project)
  return { version }
}
