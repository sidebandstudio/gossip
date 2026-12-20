import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import express, { Router, type Request } from 'express'
import { z } from 'zod'
import { channel } from './board.ts'
import { addProject, db, events, id, name, Problem, transaction } from './db.ts'
import type { Person, Scope } from '../model.ts'

const hashPassword = promisify(scrypt)
let deriving = 0

async function derive(password: string, salt: string) {
  // Bound scrypt memory and queued work when the host is under load.
  if (deriving >= 4) throw new Problem('Sign-in is busy. Try again shortly.', 429)
  deriving++
  try {
    return await hashPassword(password, salt, 64) as Buffer
  } finally {
    deriving--
  }
}

export const token = () => randomBytes(32).toString('base64url')
export const hash = (key: string) => createHash('sha256').update(key).digest('hex')
const day = 86400000
const cookie = 'gossip'
const credentials = z.object({ name, password: z.string().min(10).max(256) })
const starterChannels = z.string().default('').transform(value =>
  value.toLowerCase().split(/[\s,]+/).filter(Boolean).map(c => c.replace(/^#/, ''))
).pipe(z.array(channel).max(12, 'Start with up to 12 extra channels.'))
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

auth.post('/check-invite', express.json({ limit: '8kb' }), (req, res) => {
  const invite = z.string().parse(req.body.invite)
  const valid = db.prepare('SELECT 1 FROM invites WHERE hash=? AND expires>?').get(hash(invite), Date.now())
  res.json({ valid: !!valid })
})

auth.post('/login', express.json({ limit: '8kb' }), async (req, res) => {
  const { name: username, password, invite, team, project, channels, shared } = credentials.extend({
    invite: z.string().optional(), team: name.optional(), project: name.optional(),
    channels: starterChannels, shared: z.string().trim().max(48).default('Team')
  }).parse(req.body)
  const lookup = db.prepare('SELECT id,password FROM members WHERE name = ?')
  let account = lookup.get(username)
  const salt = account ? String(account.password).split('.')[0] : token()
  let key = await derive(password, salt)
  // An earlier submission can finish creating the account while scrypt runs.
  if (!account && invite) {
    account = lookup.get(username)
    if (account) key = await derive(password, String(account.password).split('.')[0])
  }

  const invalidInvite = 'Couldn’t join. Try a different display name or ask for a fresh invite. If you already joined, sign in.'
  let member: number
  if (account || !invite) {
    if (!account || !timingSafeEqual(key, Buffer.from(String(account.password).split('.')[1], 'hex'))) {
      throw new Problem(invite ? invalidInvite : 'Incorrect name or password.', 401)
    }
    member = Number(account.id)
  } else {
    member = transaction(() => {
      if (!workspace()) {
        if (invite !== setup || !team || !project) throw new Problem('Use the setup link from the server terminal.')
        db.prepare('INSERT INTO workspace VALUES (?)').run(team)
        if (project.toLowerCase() === shared.toLowerCase()) throw new Problem('Choose different names for the first and shared projects.')
        addProject(project, channels)
        if (shared) addProject(shared)
      } else {
        const result = db.prepare('DELETE FROM invites WHERE hash = ? AND expires > ?').run(hash(invite), Date.now())
        if (!result.changes) throw new Problem(invalidInvite, 401)
      }
      const result = db.prepare('INSERT INTO members(name,password) VALUES (?,?)')
        .run(username, salt + '.' + key.toString('hex'))
      return Number(result.lastInsertRowid)
    })
    events.emit('change')
  }
  const session = token()
  transaction(() => {
    db.prepare('DELETE FROM sessions WHERE expires <= ? OR hash = ?').run(Date.now(), sessionHash(req))
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(hash(session), member, Date.now() + 30 * day)
  })
  res.cookie(cookie, session, {
    httpOnly: true, sameSite: 'strict', secure: process.env.GOSSIP_ORIGIN?.startsWith('https:'),
    maxAge: 30 * day
  }).json({ ok: true, joined: !account })
})

auth.use((req, res, next) => {
  const user = currentUser(req)
  if (!user) throw new Problem('Please sign in again.', 401)
  if (req.headers['x-gossip-member'] && req.headers['x-gossip-member'] !== String(user.id)) {
    return res.status(409).json({ accountChanged: true, error: 'The account changed in another tab. Sign back in to continue.' })
  }
  res.locals.member = user.id
  next()
})

auth.post('/logout', (req, res) => {
  db.prepare('DELETE FROM sessions WHERE hash = ?').run(sessionHash(req))
  res.clearCookie(cookie).json({ ok: true })
})

auth.get('/invites', (_req, res) => {
  res.json(db.prepare(`SELECT o.id,o.label,i.expires FROM invite_owners o JOIN invites i ON o.hash=i.hash
    WHERE o.member=? AND i.expires>? ORDER BY o.id DESC`).all(res.locals.member, Date.now()))
})

auth.post('/invite', express.json({ limit: '8kb' }), (req, res) => {
  const label = z.string().trim().max(80).default('').parse(req.body?.label)
  const invite = token()
  const expires = Date.now() + day
  const result = transaction(() => {
    db.prepare('DELETE FROM invites WHERE expires <= ?').run(Date.now())
    db.prepare('INSERT INTO invites(hash,expires) VALUES (?,?)').run(hash(invite), expires)
    return db.prepare('INSERT INTO invite_owners(hash,member,label) VALUES (?,?,?)').run(hash(invite), res.locals.member, label)
  })
  events.emit('change', undefined, res.locals.member)
  res.json({ invite, id: Number(result.lastInsertRowid) })
})

auth.post('/invites/revoke', express.json({ limit: '8kb' }), (req, res) => {
  const result = db.prepare('DELETE FROM invites WHERE hash=(SELECT hash FROM invite_owners WHERE id=? AND member=?)')
    .run(id.parse(req.body.id), res.locals.member)
  if (!result.changes) throw new Problem('This invite is no longer available.', 404)
  events.emit('change', undefined, res.locals.member)
  res.json({ ok: true })
})

auth.post('/projects', express.json(), (req, res) => {
  const title = name.parse(req.body.name)
  const channels = starterChannels.parse(req.body.channels)
  res.json({ id: transaction(() => addProject(title, channels)) })
})

export function issueKey(member: number, project: number, label: string, scope: Scope = 'participate') {
  const key = token()
  const row = db.prepare('INSERT INTO keys(hash,member,project,name,scope) VALUES (?,?,?,?,?)').run(hash(key), member, project, label, scope)
  return { id: Number(row.lastInsertRowid), key }
}

export function agentAccess(req: Request) {
  const key = req.headers.authorization?.match(/^Bearer ([\w-]+)$/i)?.[1]
  if (!key) return
  return db.prepare('SELECT id, member, project, scope FROM keys WHERE hash = ? AND revoked = 0')
    .get(hash(key)) as { id: number; member: number; project: number; scope: Scope } | undefined
}
