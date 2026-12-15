import { z } from 'zod'
import { db, transaction, Problem } from './db.ts'

export const origin = new URL(process.env.GOSSIP_ORIGIN ||
  `http://${process.argv.includes('--dev') ? '127.0.0.1' : process.env.HOST || '127.0.0.1'}:${process.env.PORT || 4310}`)

// A GitHub owner, then a repository name of letters, digits, -, _ and . that is not . or ..
const segment = '[a-z0-9][a-z0-9-]{0,38}/(?!\\.{1,2}(?![a-z0-9_.-]))[a-z0-9_.-]{1,100}'
// Nothing may follow the number except a trailing slash, a query and a fragment.
const github = new RegExp(`^https?://(?:www\\.)?github\\.com/(${segment})/(?:issues|pull)/(\\d{1,9})/?(?:\\?[^#\\s]*)?(?:#\\S*)?$`)
export const repository = z.string().trim().toLowerCase().max(200)
  .transform(s => s.replace(/^https?:\/\/(?:www\.)?github\.com\//, '').replace(/(?:\.git)?\/?$/, ''))
  .pipe(z.string().regex(new RegExp(`^(?:${segment})?$`), 'Use owner/name for the repository, for example acme/app.'))

export function repo(project: number) {
  return (db.prepare('SELECT repo FROM work_repos WHERE project=?').get(project)?.repo ?? null) as string | null
}

function canonical(name: string, number: string) {
  if (!Number(number)) throw new Problem('GitHub issue and pull request numbers start at 1.')
  return name + '#' + Number(number)
}

export function parseRef(input: string, project: number) {
  const text = input.trim().toLowerCase()
  const short = text.match(/^#(\d{1,9})$/)
  if (short) {
    const name = repo(project)
    if (!name) throw new Problem(`Set the project's GitHub repository before using ${text}, or write it as owner/repo${text}.`)
    return canonical(name, short[1])
  }
  const match = text.match(new RegExp(`^(${segment})#(\\d{1,9})$`)) ?? text.match(github)
  if (!match) throw new Problem(`"${input.trim().slice(0, 80)}" is not a GitHub reference. Use #123, owner/repo#123 or an issue or pull request URL.`)
  return canonical(match[1], match[2])
}

export function previews(project: number, sources: number[], replies = false) {
  const rows = db.prepare(`SELECT t.id,t.project,t.channel,t.kind,t.state,w.stage,coalesce(w.title,t.title) AS title,
    substr(CASE WHEN t.kind='document' THEN (SELECT body FROM revisions WHERE project=t.project AND topic=t.id
      ORDER BY version DESC LIMIT 1) WHEN t.kind='transcript' THEN '' ELSE coalesce(w.body,t.body) END,1,200) AS excerpt
    FROM topics t LEFT JOIN work_state w ON w.topic=t.id WHERE t.project=? AND t.id IN (
      SELECT DISTINCT target FROM topic_links WHERE source IN (SELECT value FROM json_each(?))
      ${replies ? '' : 'AND reply=0'} LIMIT 80)`).all(project, JSON.stringify(sources))
  return rows.length ? Object.fromEntries(rows.map(({ id, ...data }) => [String(id), data])) : undefined
}

export function indexLinks(project: number, source: number, body: string, reply = 0) {
  if (!reply) db.prepare('DELETE FROM topic_links WHERE source=? AND reply=0').run(source)
  if (!body.includes('topic=')) return
  const insert = db.prepare(`INSERT OR IGNORE INTO topic_links(source,reply,target)
    SELECT ?,?,id FROM topics WHERE project=? AND id=? AND id!=?`)
  for (const match of body.matchAll(/(?:^|[\s(<])((?:https?:\/\/[^/\s]+)?\/\?[^\s<>()[\]]+)/gi)) {
    const url = URL.parse(match[1].replace(/[.,!?;:]+$/, ''), origin)
    if (!url || url.origin !== origin.origin || url.searchParams.get('project') !== String(project)) continue
    const target = url.searchParams.get('topic')
    if (target && /^\d+$/.test(target)) insert.run(source, reply, project, target, source)
  }
}

if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='topic_links'").get()) {
  transaction(() => {
    db.exec(`CREATE TABLE topic_links (
      source INTEGER REFERENCES topics, reply INTEGER NOT NULL, target INTEGER REFERENCES topics,
      PRIMARY KEY(source,reply,target)
    );
    CREATE INDEX by_target ON topic_links(target);`)
    const existing = db.prepare(`SELECT project,id,body,0 AS reply FROM topics WHERE instr(body,'topic=')
      UNION ALL SELECT t.project,t.id,r.body,r.id FROM replies r JOIN topics t ON t.id=r.topic WHERE instr(r.body,'topic=')
      UNION ALL SELECT r.project,r.topic,r.body,0 FROM revisions r WHERE r.topic IS NOT NULL AND instr(r.body,'topic=')
        AND r.version=(SELECT max(version) FROM revisions WHERE project=r.project AND topic=r.topic)`)
    for (const row of existing.iterate()) indexLinks(Number(row.project), Number(row.id), String(row.body), Number(row.reply))
  })
}
