import { z } from 'zod'
import { isMockDocument, mockBytes, type Mock, type MockFile } from '../model.ts'
import { db, Problem } from './db.ts'

db.exec(`
  CREATE TABLE IF NOT EXISTS mocks (
    id INTEGER PRIMARY KEY, topic INTEGER NOT NULL REFERENCES topics, reply INTEGER REFERENCES replies,
    title TEXT NOT NULL, bytes INTEGER NOT NULL, html TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mocks_by_topic ON mocks(topic,id);
`)

export const mockTitle = z.string().trim().min(1).max(100).regex(/^[^\r\n\0]+$/)
export const mockFile = z.object({
  title: mockTitle,
  html: z.string().refine(html => Buffer.byteLength(html) <= mockBytes, 'Mocks must fit in 12 MiB.')
    .refine(isMockDocument, 'Choose a standalone HTML document.')
})

export function attachMock(topic: number, file: MockFile, reply?: number) {
  const { title, html } = file
  return Number(db.prepare('INSERT INTO mocks(topic,reply,title,bytes,html) VALUES (?,?,?,?,?)')
    .run(topic, reply ?? null, title, Buffer.byteLength(html), html).lastInsertRowid)
}

export function mocks(topic: number, range?: { first: number; last: number }) {
  return db.prepare(`SELECT id,reply,title,bytes FROM mocks WHERE topic=?
    ${range ? 'AND (reply IS NULL OR reply BETWEEN ? AND ?)' : ''} ORDER BY id`)
    .all(topic, ...range ? [range.first, range.last] : []) as Mock[]
}

export function mockSource(project: number, mock: number) {
  const file = db.prepare(`SELECT m.html FROM mocks m JOIN topics t ON t.id=m.topic WHERE m.id=? AND t.project=?`)
    .get(mock, project)
  if (!file) throw new Problem('Mock not found.', 404)
  return file
}

// Only this fixed player can use inline scripts. The workspace never serves an upload as HTML.
// A sandboxed frame receives a single document from its parent, including for unsent drafts.
export const playerPolicy = [
  "sandbox allow-scripts allow-forms", "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  'img-src data: blob:', 'media-src data: blob:', 'font-src data: blob:', "base-uri 'none'",
  "form-action 'none'", "frame-ancestors 'self'"
].join('; ')
export const player = `<!doctype html><meta charset="utf-8">
<style>iframe{position:absolute;inset:0;width:100%;height:100%;border:0}</style>
<iframe sandbox="allow-scripts allow-forms" title="Interactive mock"></iframe>
<script>
addEventListener('message', function receive(event) {
  if (event.source !== parent || typeof event.data !== 'string') return
  removeEventListener('message', receive)
  const frame = document.querySelector('iframe')
  frame.onload = () => parent.postMessage('mock-loaded', '*')
  frame.srcdoc = event.data
})
</script>`
