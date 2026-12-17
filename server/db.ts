import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { z } from 'zod'

export const dir = process.env.GOSSIP_DATA || 'data'
mkdirSync(dir, { recursive: true, mode: 0o700 })
export const db = new DatabaseSync(dir + '/gossip.sqlite')
export const events = new EventEmitter().setMaxListeners(0)
export const name = z.string().trim().min(1).max(48)
export const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)

export class Problem extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS workspace (name TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE, password TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    hash TEXT PRIMARY KEY, member INTEGER REFERENCES members, expires INTEGER
  );
  CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, expires INTEGER);
  CREATE TABLE IF NOT EXISTS invite_owners (
    id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT UNIQUE NOT NULL REFERENCES invites(hash) ON DELETE CASCADE,
    member INTEGER NOT NULL REFERENCES members, label TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS projects (id INTEGER PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE);
  CREATE TABLE IF NOT EXISTS responders (
    project INTEGER REFERENCES projects, member INTEGER REFERENCES members,
    last INTEGER DEFAULT 0, PRIMARY KEY(project,member)
  );
  CREATE TABLE IF NOT EXISTS channels (
    project INTEGER REFERENCES projects, name TEXT, PRIMARY KEY(project, name)
  );
  CREATE TABLE IF NOT EXISTS poster_channels (
    project INTEGER, channel TEXT, PRIMARY KEY(project,channel),
    FOREIGN KEY(project,channel) REFERENCES channels(project,name) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT UNIQUE, member INTEGER REFERENCES members,
    project INTEGER REFERENCES projects, name TEXT, revoked INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS agents (
    id INTEGER PRIMARY KEY, key INTEGER REFERENCES keys, name TEXT, task TEXT, status TEXT, seen INTEGER
  );
  CREATE TABLE IF NOT EXISTS check_ins (
    id INTEGER PRIMARY KEY, agent INTEGER NOT NULL REFERENCES agents, task TEXT, status TEXT, created INTEGER
  );
  CREATE INDEX IF NOT EXISTS check_ins_by_agent ON check_ins(agent, id);
  CREATE TABLE IF NOT EXISTS topics (
    id INTEGER PRIMARY KEY, project INTEGER, channel TEXT, member INTEGER REFERENCES members,
    agent INTEGER REFERENCES agents, kind TEXT, title TEXT, body TEXT, state TEXT DEFAULT 'open',
    decidedBy INTEGER REFERENCES members, recipient INTEGER REFERENCES members, target INTEGER REFERENCES agents,
    created INTEGER, updated INTEGER, FOREIGN KEY(project, channel) REFERENCES channels(project, name)
  );
  CREATE INDEX IF NOT EXISTS by_project ON topics(project, updated DESC);
  CREATE TABLE IF NOT EXISTS topic_choices (
    topic INTEGER PRIMARY KEY REFERENCES topics, choices TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS activity_reports (
    topic INTEGER PRIMARY KEY REFERENCES topics, report TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS replies (
    id INTEGER PRIMARY KEY, topic INTEGER REFERENCES topics, member INTEGER REFERENCES members,
    agent INTEGER REFERENCES agents, body TEXT, created INTEGER
  );
  CREATE TABLE IF NOT EXISTS revisions (
    project INTEGER NOT NULL REFERENCES projects, topic INTEGER REFERENCES topics,
    version INTEGER NOT NULL, member INTEGER NOT NULL REFERENCES members,
    body TEXT NOT NULL, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS inbox_copies (
    topic INTEGER REFERENCES topics, member INTEGER REFERENCES members, reply INTEGER REFERENCES replies,
    dismissed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(topic,member)
  );
  CREATE TABLE IF NOT EXISTS reactions (
    topic INTEGER REFERENCES topics, reply INTEGER NOT NULL, member INTEGER REFERENCES members, kind TEXT,
    PRIMARY KEY(topic,reply,member,kind)
  );
  CREATE TABLE IF NOT EXISTS thread_reads (
    topic INTEGER REFERENCES topics, member INTEGER REFERENCES members, updated INTEGER, reply INTEGER, following INTEGER DEFAULT 0,
    PRIMARY KEY(topic,member)
  );
  CREATE TABLE IF NOT EXISTS mcp_reads (
    topic INTEGER REFERENCES topics, key INTEGER REFERENCES keys ON DELETE CASCADE, agent INTEGER NOT NULL,
    updated INTEGER NOT NULL, reply INTEGER NOT NULL, PRIMARY KEY(topic,key,agent)
  );
  CREATE TABLE IF NOT EXISTS discussion_shares (
    topic INTEGER REFERENCES topics, reply INTEGER NOT NULL, member INTEGER NOT NULL REFERENCES members,
    created INTEGER NOT NULL, PRIMARY KEY(topic,reply)
  );
  CREATE TABLE IF NOT EXISTS guide_reads (
    key INTEGER PRIMARY KEY REFERENCES keys ON DELETE CASCADE, version INTEGER NOT NULL,
    fetched INTEGER NOT NULL, skill INTEGER
  );
  CREATE TABLE IF NOT EXISTS guide_settings (
    project INTEGER REFERENCES projects, version INTEGER, reporting TEXT NOT NULL, notes TEXT NOT NULL,
    PRIMARY KEY(project,version)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS by_version ON revisions(project,topic,version);
  CREATE UNIQUE INDEX IF NOT EXISTS guide_versions ON revisions(project,version) WHERE topic IS NULL;
  CREATE INDEX IF NOT EXISTS by_topic ON replies(topic, id);
`)

if (db.prepare('PRAGMA user_version').get()?.user_version === 0) {
  db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE keys ADD COLUMN scope TEXT NOT NULL DEFAULT 'participate';
    ALTER TABLE revisions ADD COLUMN agent INTEGER REFERENCES agents;
    PRAGMA user_version = 1;
    COMMIT;`)
}

// Workflow tables advance user_version independently when their module loads.
if (!db.prepare("SELECT 1 FROM pragma_table_info('replies') WHERE name='automatic'").get()) {
  db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE replies ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE topics ADD COLUMN decidedAt INTEGER;
    UPDATE topics SET decidedAt=updated WHERE decidedBy IS NOT NULL;
    COMMIT;`)
}

if (!db.prepare("SELECT 1 FROM pragma_table_info('topics') WHERE name='decisionReply'").get()) {
  db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE topics ADD COLUMN decisionReply INTEGER REFERENCES replies;
    ALTER TABLE replies ADD COLUMN commentOnly INTEGER NOT NULL DEFAULT 0;
    COMMIT;`)
}

if (!db.prepare("SELECT 1 FROM pragma_table_info('topics') WHERE name='fyi'").get()) {
  db.exec('ALTER TABLE topics ADD COLUMN fyi INTEGER NOT NULL DEFAULT 0')
}

export function transaction<T>(work: () => T) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function addProject(title: string, channels: string[] = []) {
  const result = db.prepare('INSERT OR IGNORE INTO projects(name) VALUES (?)').run(title)
  if (!result.changes) throw new Problem('Project already exists.')
  const insert = db.prepare('INSERT INTO channels VALUES (?,?)')
  for (const channel of new Set(['general', ...channels])) insert.run(result.lastInsertRowid, channel)
  return Number(result.lastInsertRowid)
}
