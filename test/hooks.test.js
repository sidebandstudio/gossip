import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('signed wake-ups are opt-in, rate limited and safe to retry manually', { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gossip-hooks-'))
  const secret = 'test-responder-secret'
  process.env.GOSSIP_DATA = dir
  process.env.GOSSIP_RESPONDERS = JSON.stringify({ '1:1': { url: 'https://example.invalid', secret } })
  const { db, events, addProject } = await import('../server/db.ts')
  t.after(async () => {
    db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const { deliveries, retry } = await import('../server/hooks.ts')
  addProject('Example')
  db.exec(`INSERT INTO members(name,password) VALUES ('Alex','unused');
    INSERT INTO topics(project,channel,kind) VALUES (1,'general','question'),(1,'general','question');`)
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }))
  events.emit('question', 1, 1, 1)
  assert.equal(fetch.mock.callCount(), 0)
  db.exec('INSERT INTO responders(project,member) VALUES (1,1)')
  const change = once(events, 'change')
  events.emit('question', 1, 1, 1)
  assert.deepEqual(await change, [1, 1])
  const { body, headers } = fetch.mock.calls[0].arguments[1]
  assert.deepEqual(JSON.parse(body), { project: 1, topic: 1 })
  assert.equal(headers['X-Hub-Signature-256'], 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'))
  const [failure] = deliveries(1, 1)
  assert.equal(failure.code, 503)
  assert.equal(failure.status, 'Failed')
  assert.deepEqual(deliveries(1, 2), [])
  await assert.rejects(retry(1, 2, failure.id), { status: 409 })
  await assert.rejects(retry(2, 1, failure.id), { status: 409 })
  await assert.rejects(retry(1, 1, failure.id), { status: 429 })
  events.emit('question', 1, 1, 2)
  const [skipped] = deliveries(1, 1)
  assert.equal(skipped.status, 'Skipped')
  assert.equal(fetch.mock.callCount(), 1)
  db.exec('UPDATE responders SET last=0')
  fetch.mock.mockImplementation(async () => new Response(null, { headers: { 'X-Gossip-Acknowledged': 'true' } }))
  await retry(1, 1, failure.id)
  assert.equal(deliveries(1, 1)[0].status, 'Acknowledged')
  await assert.rejects(retry(1, 1, failure.id), { status: 409 })
  db.exec("UPDATE topics SET state='resolved' WHERE id=2")
  await assert.rejects(retry(1, 1, skipped.id), { status: 409 })
  assert.equal(fetch.mock.callCount(), 2)

  db.exec(`INSERT INTO members(name,password) VALUES ('Sam','unused');
    INSERT INTO keys(member,project) VALUES (1,1),(2,1);
    INSERT INTO agents(key,name) VALUES (1,'Scout'),(2,'Maple');
    INSERT INTO topics(project,channel,kind,member,agent,recipient,target) VALUES
      (1,'general','question',2,2,1,1),(1,'general','question',1,1,2,2);
    INSERT INTO replies(topic,member,body) VALUES(4,2,'Garden');
    UPDATE topics SET state='resolved',decisionReply=1,decidedBy=2 WHERE id=4;
    INSERT INTO deliveries(project,member,topic,created,status) VALUES(1,1,3,0,'Skipped'),(1,1,4,0,'Failed');`)
  const [outcome, incoming] = deliveries(1, 1)
  assert.ok(outcome.retryable && incoming.retryable)
  db.exec(`INSERT INTO agent_receipts(topic,pickedUpAt) VALUES(3,1);
    INSERT INTO mcp_reads(topic,key,agent,updated,reply) VALUES(4,1,1,1,1);`)
  await assert.rejects(retry(1, 1, incoming.id), { status: 409 })
  await assert.rejects(retry(1, 1, outcome.id), { status: 409 })
  assert.equal(fetch.mock.callCount(), 2)
})
