import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { Router, type Request } from 'express'
import { z } from 'zod'
import { addProject, db, events, name, Problem, transaction } from './db.ts'
import type { Person } from '../model.ts'

const derive = promisify(scrypt)
const token = () => randomBytes(32).toString('base64url')
const hash = (key: string) => createHash('sha256').update(key).digest('hex')
const day = 86400000
const cookie = 'gossip'
const credentials = z.object({ name, password: z.string().min(10).max(256) })
const setup = token()
export const auth = Router()

function workspace() {
  return db.prepare('SELECT name FROM workspace').get()?.name
}

export function setupLink(origin: string) {
  if (!workspace()) return origin + '/#setup=' + setup
}

function sessionHash(req: Request) {
  return hash(req.headers.cookie?.match(/(?:^|; *)gossip=([\w-]+)/)?.[1] ?? '')
}

export function currentUser(req: Request) {
  return db.prepare(`SELECT id, name FROM members JOIN sessions ON members.id = sessions.member
    WHERE hash = ? AND expires > ?`).get(sessionHash(req), Date.now()) as Person | undefined
}

auth.get('/account', (req, res) => {
  const user = currentUser(req)
  if (!user) return res.json({ setup: !workspace() })
  res.json({ user, workspace: workspace(), projects: db.prepare('SELECT * FROM projects').all() })
})

auth.post('/login', async (req, res) => {
  const { name: username, password, invite, team, project } = credentials.extend({
    invite: z.string().optional(), team: name.optional(), project: name.optional()
  }).parse(req.body)
  let member: number
  if (invite) {
    const salt = token()
    const key = await derive(password, salt, 64) as Buffer
    member = transaction(() => {
      if (!workspace()) {
        if (invite !== setup || !team || !project) throw new Problem('Use the setup link from the server terminal.')
        db.prepare('INSERT INTO workspace VALUES (?)').run(team)
        if (project.toLowerCase() === 'team') throw new Problem('Choose a project name other than Team.')
        addProject(project)
        addProject('Team')
      } else {
        const result = db.prepare('DELETE FROM invites WHERE hash = ? AND expires > ?').run(hash(invite), Date.now())
        if (!result.changes) throw new Problem('Invite is invalid or expired.')
      }
      const result = db.prepare('INSERT OR IGNORE INTO members(name,password) VALUES (?,?)')
        .run(username, salt + '.' + key.toString('hex'))
      if (!result.changes) throw new Problem('Name already taken.')
      return Number(result.lastInsertRowid)
    })
  } else {
    const row = db.prepare('SELECT id,password FROM members WHERE name = ?').get(username)
    const [salt, saved] = String(row?.password ?? 'missing.').split('.')
    const key = await derive(password, salt, 64) as Buffer
    if (!row || !timingSafeEqual(key, Buffer.from(saved, 'hex'))) throw new Problem('Incorrect name or password.', 401)
    member = Number(row.id)
  }
  if (invite) events.emit('change')
  const session = token()
  db.prepare('DELETE FROM sessions WHERE expires <= ? OR hash = ?').run(Date.now(), sessionHash(req))
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(hash(session), member, Date.now() + 30 * day)
  res.cookie(cookie, session, {
    httpOnly: true, sameSite: 'strict', secure: process.env.GOSSIP_ORIGIN?.startsWith('https:'),
    maxAge: 30 * day
  }).json({ ok: true })
})

auth.post('/logout', (req, res) => {
  db.prepare('DELETE FROM sessions WHERE hash = ?').run(sessionHash(req))
  res.clearCookie(cookie).json({ ok: true })
})

auth.use((req, res, next) => {
  const user = currentUser(req)
  if (!user) throw new Problem('Please sign in again.', 401)
  res.locals.member = user.id
  next()
})

auth.post('/invite', (_req, res) => {
  const invite = token()
  db.prepare('DELETE FROM invites WHERE expires <= ?').run(Date.now())
  db.prepare('INSERT INTO invites VALUES (?,?)').run(hash(invite), Date.now() + day)
  res.json({ invite })
})

auth.post('/projects', (req, res) => {
  res.json({ id: transaction(() => addProject(name.parse(req.body.name))) })
})

export function issueKey(member: number, project: number, label: string) {
  const key = token()
  db.prepare('INSERT INTO keys(hash,member,project,name) VALUES (?,?,?,?)').run(hash(key), member, project, label)
  return key
}

export function agentAccess(req: Request) {
  const key = req.headers.authorization?.match(/^Bearer ([\w-]+)$/i)?.[1]
  if (!key) return
  return db.prepare('SELECT id, member, project FROM keys WHERE hash = ? AND revoked = 0')
    .get(hash(key)) as { id: number; member: number; project: number } | undefined
}
