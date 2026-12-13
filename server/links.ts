import { db, transaction } from './db.ts'

export const origin = new URL(process.env.GOSSIP_ORIGIN ||
  `http://${process.argv.includes('--dev') ? '127.0.0.1' : process.env.HOST || '127.0.0.1'}:${process.env.PORT || 4310}`)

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
