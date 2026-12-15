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

function* references(project: number, body: string) {
  for (const match of body.matchAll(/(?:^|[\s(<])((?:https?:\/\/[^/\s]+)?\/\?[^\s<>()[\]]+)/gi)) {
    const url = URL.parse(match[1].replace(/[.,!?;:]+$/, ''), origin)
    if (!url || url.origin !== origin.origin || url.searchParams.get('project') !== String(project)) continue
    const target = url.searchParams.get('topic')
    if (target && /^\d+$/.test(target)) yield Number(target)
  }
}

export function agentMessage(project: number, body: string, decision?: number, title = '') {
  const text = (title + '\n' + body).normalize('NFKC').replace(/[*_`#]/g, '')
  const role = /^(?:(as|i['’]m|i am|speaking for) (?:the )?)?(?:product|engineering|design|marketing|support|management|leadership|sales|operations|legal|qa|finance|research|editorial)(?: team| lead)?\b(,? +(?:here|speaking|checking in)\b)?/i
  for (const line of text.split('\n')) {
    const intro = role.exec(line.trim().replace(/^Needs .{1,48}?:\s+/, ''))
    if (intro?.[1] || intro?.[2]) throw new Problem('Speak as your registered agent. Omit role introductions such as “Product here”.')
  }
  const claims = [
    ...text.matchAll(/([\p{L}\p{N}'’-]+) +(?:(?:has|just) +)?(?:decided|approved|rejected|chose|picked|selected|signed off|greenlit)\b/giu),
    ...text.matchAll(/\b(?:decision|decided|approved|rejected|chosen|picked|selected|signed off|greenlit) by @?([\p{L}\p{N}'’-]+)/giu)
  ].map(([, who]) => who.toLowerCase())
  const people = claims.length ? db.prepare('SELECT id,name FROM members').all().map(m =>
    ({ id: m.id, name: String(m.name).normalize('NFKC').replace(/[*_`#]/g, '').toLowerCase() })) : []
  const named = claims.map(who => {
    const matches = people.filter(m => m.name.split(/\s+/).includes(who))
    const full = matches.filter(m => text.toLowerCase().includes(m.name))
    return full.length ? full : matches
  }).filter(group => group.length)
  if (!decision && !named.length && !claims.some(who => /^(we|they|team|leadership)$/.test(who) || role.test(who)) &&
    !/^\s*(?:final )?decision\s*[:–—]/im.test(text)) return body
  const recorded = db.prepare("SELECT decidedBy FROM topics WHERE project=? AND id=? AND (kind='proposal' OR decisionReply IS NOT NULL) AND decidedBy IS NOT NULL")
  const deciders = new Set(Array.from(references(project, body), id => recorded.get(project, id)?.decidedBy).filter(Boolean))
  if (decision) {
    const row = recorded.get(project, decision)
    if (!row) throw new Problem('Choose a recorded human decision in this project.')
    deciders.add(row.decidedBy)
  }
  if (!deciders.size || named.some(group => !group.some(m => deciders.has(m.id)))) {
    throw new Problem('Link the decision made by the named person in this project or pass its topic ID as decision.')
  }
  if (!decision) return body
  const cited = (body.trimEnd() + '\n\n[Decision #' + decision + '](/?project=' + project + '&topic=' + decision + ')').trim()
  if (cited.length > 8000) throw new Problem('Leave room for the decision link within 8,000 characters.')
  return cited
}

export function indexLinks(project: number, source: number, body: string, reply = 0) {
  if (!reply) db.prepare('DELETE FROM topic_links WHERE source=? AND reply=0').run(source)
  if (!body.includes('topic=')) return
  const insert = db.prepare(`INSERT OR IGNORE INTO topic_links(source,reply,target)
    SELECT ?,?,id FROM topics WHERE project=? AND id=? AND id!=?`)
  for (const target of references(project, body)) insert.run(source, reply, project, target, source)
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
