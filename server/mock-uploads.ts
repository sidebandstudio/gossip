import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import express, { Router } from 'express'
import { z } from 'zod'
import { mockBytes, mockPath } from '../model.ts'
import { token } from './auth.ts'
import { agentRecipient, channel, identify, post, publish, respond } from './board.ts'
import { db, id, Problem } from './db.ts'
import { agentMessage, origin } from './links.ts'
import { mockFile, mockTitle } from './mocks.ts'

// Keep large files out of MCP arguments. The transfer can only complete the exact
// message authorized over MCP, and never needs the caller's persistent key.
export const upload = z.strictObject({
  agent: id, topic: id.optional(), channel: channel.optional(), title: mockTitle,
  body: z.string().trim().min(1).max(8000), loopIn: post.shape.loopIn,
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).toLowerCase()
})
type Pending = { key: number; project: number; input: z.infer<typeof upload>; expires: number }
const pending = new Map<string, Pending>()

export function prepareMock(key: number, project: number, input: Pending['input']) {
  identify(key, input.agent)
  agentMessage(project, input.body, undefined, input.title)
  if (!!input.topic === !!input.channel) throw new Problem('Choose a thread or a channel.')
  if (input.channel) agentRecipient(input.body)
  if (input.topic ? !db.prepare('SELECT 1 FROM topics WHERE id=? AND project=?').get(input.topic, project)
    : !db.prepare('SELECT 1 FROM channels WHERE name=? AND project=?').get(input.channel!, project))
    throw new Problem('Destination not found.', 404)
  const ttl = 10 * 60 * 1000
  const expires = Date.now() + ttl
  const ticket = token()
  if (Array.from(pending.values()).filter(p => p.key === key).length >= 10)
    throw new Problem('Finish a pending upload or wait for it to expire.')
  pending.set(ticket, { key, project, input, expires })
  setTimeout(() => pending.delete(ticket), ttl).unref()
  return { uploadUrl: origin.origin + '/mcp/mocks/' + ticket, expires, maxBytes: mockBytes,
    instructions: 'POST the exact file as text/html to uploadUrl within 10 minutes. This publishes the message. No other headers or credentials needed. Share only the mock URL returned after upload.' }
}

function lookup(ticket: string) {
  const item = pending.get(ticket)
  if (!item || item.expires <= Date.now()) throw new Problem('Upload unavailable or expired.', 404)
  if (!db.prepare("SELECT 1 FROM keys WHERE id=? AND project=? AND revoked=0 AND scope!='read'").get(item.key, item.project))
    throw new Problem('Upload permission withdrawn.', 403)
  return item
}

export const mockUploads = Router()
mockUploads.post('/:ticket', (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  lookup(req.params.ticket)
  if (!req.is('text/html')) throw new Problem('Send one HTML file as text/html.', 415)
  next()
}, express.raw({ type: 'text/html', limit: mockBytes, inflate: false }), (req, res) => {
  // Another transfer, key revocation or expiry may have occurred while reading the body.
  const { project, key, input } = lookup(req.params.ticket)
  if (!Buffer.isBuffer(req.body) || !isUtf8(req.body) || createHash('sha256').update(req.body).digest('hex') !== input.sha256)
    throw new Problem('Send the exact UTF-8 HTML file used to prepare this mock.')
  const { title, body, loopIn } = input
  const mock = mockFile.parse({ title, html: req.body.toString('utf8') })
  const author = identify(key, input.agent)
  const saved = input.topic ? respond(project, author, { topic: input.topic, body, loopIn, mock })
    : publish(project, author, { kind: 'discussion', channel: input.channel!, title, body, loopIn, mock })
  pending.delete(req.params.ticket)
  if (!('mock' in saved) || !saved.mock) throw new Problem('Mock unavailable.', 500)
  res.json({ ...saved, url: origin.origin + mockPath(project, saved.topic, saved.mock) })
})
