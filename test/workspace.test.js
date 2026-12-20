import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { backup, DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { authorLabel } from '../model.ts'
import { excerpt } from '../server/excerpt.ts'

test('search keeps matches crossing the excerpt boundary after Unicode case expansion', () => {
  const text = 'İ test' + 'x'.repeat(3992) + 'test'
  const first = excerpt(text, 'test', 0)
  assert.equal(first.nextOffset, 3998)
  assert.equal(excerpt(text, 'test', first.nextOffset).match, 3998)
})

test('a private workspace', { timeout: 45000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gossip-'))
  const host = '127.0.0.1'
  const socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  const origin = 'http://' + host + ':' + port
  const launch = data => spawn(process.execPath, ['server/index.ts'], {
    env: { HOST: host, PORT: String(port), GOSSIP_DATA: data, GOSSIP_ORIGIN: origin, GOSSIP_RESPONDERS: '{}' },
    stdio: ['ignore', 'pipe', 'inherit']
  })
  let server = launch(dir)
  t.after(async () => {
    if (server.kill()) await once(server, 'exit')
    await rm(dir, { recursive: true, force: true })
  })
  let setup
  for await (const line of createInterface({ input: server.stdout })) {
    if (!line.startsWith(origin)) continue
    setup = new URLSearchParams(new URL(line).hash.slice(1)).get('setup')
    break
  }
  assert.ok(setup, 'build the app before running the HTTP tests')

  async function request(path, body, headers = {}, status = 200) {
    const res = await fetch(origin + path, {
      method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body)
    })
    assert.equal(res.status, status, path)
    return res
  }
  async function joinTeam(name, invite) {
    const res = await request('/api/login', { name, invite, team: 'Example', project: 'Demo', password: 'example-password' })
    assert.equal((await res.json()).joined, true)
    const cookie = res.headers.get('set-cookie').split(';')[0]
    return async (path, body, status, headers) => (await request('/api' + path, body, { cookie, ...headers }, status)).json()
  }
  const asker = await joinTeam('Alex', setup)
  const { invite } = await asker('/invite', {})
  const recipient = await joinTeam('Sam', invite)
  const project = '/projects/1'
  const inbox = project + '/board?view=inbox'
  const needs = async (member, topic) => (await member(project + '/board?view=needs')).topics.find(t => t.id === topic)

  await t.test('invites are single-use and stale tabs cannot write as another member', async () => {
    assert.equal((await asker('/check-invite', { invite })).valid, false)
    await request('/api/login', { name: 'Jo', invite, password: 'example-password' }, {}, 401)
    await recipient(project + '/threads', { kind: 'discussion', title: 'Wrong account' }, 409, { 'X-Gossip-Member': '1' })
    assert.deepEqual((await asker(project + '/board')).topics, [])
    assert.deepEqual(await asker('/invites'), [])
    const pending = await asker('/invite', { label: 'New teammate' })
    const [row] = await asker('/invites')
    assert.equal(row.id, pending.id)
    assert.equal(row.label, 'New teammate')
    assert.deepEqual(Object.keys(row).sort(), ['expires', 'id', 'label'])
    assert.deepEqual(await recipient('/invites'), [])
    await recipient('/invites/revoke', { id: pending.id }, 404)
    assert.equal((await asker('/check-invite', { invite: pending.invite })).valid, true)
    await asker('/invites/revoke', { id: pending.id })
    assert.equal((await asker('/check-invite', { invite: pending.invite })).valid, false)
  })

  await t.test('project starters preserve general and reject invalid channel sets atomically', async () => {
    const { projects } = await asker('/account')
    assert.deepEqual(projects.map(p => p.name), ['Demo', 'Team'])
    await asker('/projects', { name: 'Study', channels: 'sources, bad/name' }, 400)
    const { id } = await asker('/projects', { name: 'Study', channels: '#Sources, findings, sources, general' })
    assert.deepEqual((await asker('/projects/' + id + '/board')).channels, ['findings', 'general', 'sources'])
    assert.deepEqual((await asker(project + '/board')).channels, ['general'])
  })

  await t.test('a follow-up notifies the asker and keeps the decision with the recipient', async () => {
    const { topic } = await asker(project + '/threads', { kind: 'question', title: 'Ready?', recipient: 2 })
    const question = (await recipient(inbox)).topics[0]
    assert.equal(question.unread, true)
    assert.deepEqual((await recipient(project + '/board')).home, [{ topic, title: 'Ready?', action: 'Reply requested', actionMember: 1, unread: true }])
    await recipient(project + '/replies', { topic, body: 'Which version?', answer: false })
    const { item, replies } = await asker(project + '/threads/' + topic)
    assert.equal(item.state, 'open')
    assert.equal((await recipient(project + '/board')).home[0].action, 'Reply requested')
    assert.deepEqual((await asker(project + '/board')).home, [])
    assert.equal((await asker(inbox)).latestUnread, replies[0].created)
    assert.equal((await asker(inbox)).unreadInbox, 1)
    await asker(project + '/seen', { topic, updated: question.updated, reply: 0 })
    assert.equal((await asker(inbox)).unreadInbox, 1)
    await asker(project + '/seen', { topic, updated: item.updated, reply: replies[0].id })
    assert.equal((await asker(inbox)).unreadInbox, 0)
    assert.equal((await asker(inbox)).latestUnread, null)
    const { key } = await asker(project + '/keys', { name: 'Reader', scope: 'read' })
    const res = await request('/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brief', arguments: { view: 'inbox' } }
    }, { authorization: 'Bearer ' + key, accept: 'application/json, text/event-stream' })
    const brief = JSON.parse((await res.json()).result.content[0].text)
    assert.equal(brief.threads[0].action, 'Awaiting reply')
    await recipient(project + '/decide', { topic, state: 'resolved' }, 403)
    await asker(project + '/decide', { topic, state: 'resolved' })
    assert.deepEqual((await recipient(inbox)).topics, [])
  })

  await t.test('following and reactions stay scoped and do not bump the thread', async () => {
    const { topic } = await asker(project + '/threads', { kind: 'discussion', title: 'Notes' })
    const follow = { topic, following: true }
    await recipient('/projects/2/follow', follow, 404)
    await recipient(project + '/follow', follow)
    const before = (await recipient(inbox)).topics[0]
    assert.equal(before.following, true)
    const reaction = { topic, reply: 0, kind: 'Love', active: true }
    await recipient('/projects/2/reactions', reaction, 404)
    await recipient(project + '/reactions', reaction)
    await recipient(project + '/reactions', reaction)
    const { item, reactions } = await asker(project + '/threads/' + topic)
    assert.equal(item.updated, before.updated)
    assert.equal(reactions.length, 1)
    const channel = project + '/board?channel=general'
    assert.equal((await asker(channel)).reactions[topic][0].kind, 'Love')
    await recipient(project + '/reactions', { ...reaction, active: false })
    assert.equal((await asker(channel)).reactions[topic], undefined)
    await recipient(project + '/follow', { topic, following: false })
    assert.deepEqual((await recipient(inbox)).topics, [])
  })

  await t.test('poster reactions belong to the numbered discussion and survive paging', async () => {
    const channel = 'retrospectives'
    await asker(project + '/channels', { name: channel })
    const entry = { kind: 'discussion', title: '#007 · The long way home', body: 'a'.repeat(300) + '\nSentence — Walk.' }
    const other = await asker(project + '/threads', entry)
    const { topic } = await asker(project + '/threads', { ...entry, channel })
    const plain = await asker(project + '/threads', { channel, kind: 'discussion', title: 'Notes' })
    await asker(project + '/replies', { topic, body: 'Fair.' })
    const { replies } = await asker(project + '/threads/' + topic)
    const vote = { topic, reply: 0, kind: 'Tomato', active: true }
    await recipient(project + '/reactions', vote, 400)
    assert.deepEqual((await asker(project + '/board')).posterChannels, [])
    const layout = { name: channel, posters: true }
    await asker('/projects/2/channels/layout', layout, 404)
    await asker(project + '/channels/layout', layout)
    assert.deepEqual((await recipient(project + '/board')).posterChannels, [channel])
    await asker('/projects/2/channels', { name: channel })
    assert.deepEqual((await asker('/projects/2/board')).posterChannels, [])
    for (const invalid of [{ topic: other.topic }, { topic: plain.topic }, { reply: replies[0].id }]) {
      await recipient(project + '/reactions', { ...vote, ...invalid }, 400)
    }
    await recipient(project + '/reactions', vote)
    const path = project + '/board?channel=' + channel
    const newest = (await asker(path)).topics[0]
    const older = await asker(path + '&before=' + newest.created + ':' + newest.id)
    assert.equal(older.topics[0].body, entry.body)
    assert.equal(older.reactions[topic][0].kind, vote.kind)
    await asker(project + '/channels/layout', { name: channel, posters: false })
    await recipient(project + '/reactions', vote, 400)
    assert.equal((await asker(project + '/threads/' + topic)).reactions.length, 1)
    await recipient(project + '/reactions', { ...vote, active: false })
    assert.deepEqual((await asker(project + '/threads/' + topic)).reactions, [])
  })

  await t.test('home and activity distinguish assignments, decisions and task changes across projects', async () => {
    const { topic } = await asker(project + '/work', { title: 'Prepare demo', owner: 2 })
    const proposal = await asker(project + '/threads', { kind: 'proposal', title: 'Publish' })
    await asker(project + '/decide', { topic: proposal.topic, state: 'accepted' })
    assert.deepEqual((await recipient(project + '/board')).home.map(r => r.topic), [topic, proposal.topic])
    assert.deepEqual((await asker(project + '/board')).home.map(r => r.topic), [proposal.topic])
    assert.equal((await recipient(inbox)).home, undefined)
    const { key } = await recipient(project + '/keys', { name: 'Reporter', scope: 'participate' })
    async function check(agent, status) {
      const res = await request('/mcp', {
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_in',
          arguments: { name: 'Reporter', task: 'Demo', status, agent, quiet: true } }
      }, { authorization: 'Bearer ' + key, accept: 'application/json, text/event-stream' })
      return JSON.parse((await res.json()).result.content[0].text).id
    }
    const agent = await check(undefined, 'working')
    await check(agent, 'working')
    const db = new DatabaseSync(join(dir, 'gossip.sqlite'))
    db.prepare('UPDATE agents SET seen=? WHERE id=?').run(Date.now() - 4 * 3600000, agent)
    db.close()
    const current = async () => (await tool(key, 'directory', {})).agents.find(a => a.id === agent)
    assert.equal((await current()).status, 'idle')
    await tool(key, 'check_in', { agent, task: 'Finishing the map' })
    const fresh = await current()
    assert.deepEqual([fresh.status, fresh.task, fresh.name], ['working', 'Finishing the map', 'Reporter'])
    await check(agent, 'blocked')
    const path = '/agents/' + agent + '/history'
    assert.deepEqual((await asker(project + path)).history.map(r => r.status), ['blocked', 'working', 'working'])
    await asker('/projects/2' + path, undefined, 404)
  })

  await t.test('links follow revisions, respect project boundaries and open the right reply', async () => {
    const { topic } = await asker(project + '/threads', { kind: 'proposal', title: 'Spacing' })
    const link = '/?project=1&topic=' + topic
    const doc = await asker(project + '/threads', { kind: 'document', title: 'Standards', body: '[Spacing](' + link + ')' })
    const read = () => asker(project + '/threads/' + topic)
    assert.equal((await read()).backlinks[0].id, doc.topic)
    await asker(project + '/documents/' + doc.topic, { version: 1, body: 'Replaced' })
    await asker(project + '/threads', { kind: 'discussion', title: 'Ignore', body: 'https://example.invalid' + link + ' ' + link + '0' })
    await asker('/projects/2/threads', { kind: 'discussion', title: 'Other workspace', body: link })
    assert.deepEqual((await read()).backlinks, [])
    await recipient(project + '/replies', { topic: doc.topic, body: origin + '/?project=1&view=decisions&topic=' + topic + '#reply-5' })
    const { replies } = await asker(project + '/threads/' + doc.topic)
    const [reference] = (await read()).backlinks
    assert.equal(reference.reply, replies[0].id)
    assert.equal((await recipient(project + '/links?q=Standards'))[0].id, doc.topic)
    assert.deepEqual(await recipient('/projects/2/links?q=Standards'), [])
    const share = await recipient(project + '/threads', { kind: 'discussion', title: 'See also',
      body: '[Standards](/?project=1&topic=' + doc.topic + ')\n' + origin + link })
    const channel = () => asker(project + '/board?view=discussion&channel=general')
    const { previews } = await channel()
    assert.equal(previews[doc.topic].excerpt, 'Replaced')
    assert.equal(previews[topic].state, 'open')
    await asker(project + '/documents/' + doc.topic, { version: 2, body: 'Updated text' })
    await asker(project + '/decide', { topic, state: 'accepted' })
    const current = (await recipient(project + '/threads/' + share.topic)).previews
    assert.equal(current[doc.topic].excerpt, 'Updated text')
    assert.equal(current[topic].state, 'accepted')
    assert.equal((await asker('/projects/2/board?view=discussion&channel=general')).previews, undefined)
  })
  const workflows = project + '/workflows'
  const form = {
    name: 'Prepare preview', channel: 'general', owner: 2, description: 'Prepare a version for review.',
    fields: [
      { label: 'Source', type: 'text', required: true },
      { label: 'Audience', type: 'choice', choices: ['Team', 'Partners'], required: true },
      { label: 'Notes', type: 'paragraph', required: false },
      { label: 'Keep a copy', type: 'checkbox', required: false }
    ]
  }
  const submission = () => ({ version: 1, nonce: crypto.randomUUID(), values: ['main', 'Team', '', false] })

  await t.test('a template previews fields without setting an owner, publishing or connecting a runner', async () => {
    const preview = workflows + '/template'
    const template = await asker(preview, {
      ...form, version: 7, paused: true, runner: { rule: { members: [1] } }, inputs: ['private answer']
    })
    assert.deepEqual(template, { name: form.name, description: form.description,
      fields: form.fields.map(field => ({ choices: [], hint: '', ...field })) })
    await asker(preview, { ...form, fields: [...form.fields, form.fields[0]] }, 400)
    await asker(preview, { ...form, fields: [{ ...form.fields[0], type: 'script' }] }, 400)
    assert.deepEqual((await recipient(project + '/board?view=workflows')).workflows, [])
  })

  await t.test('workflow inputs, ownership, snapshots and one request per submission', async () => {
    await asker(workflows, { ...form, fields: [form.fields[0], form.fields[0]] }, 400)
    await asker(workflows, { ...form, owner: 99999 }, 400)
    await asker(workflows, { ...form, channel: 'missing' }, 400)
    const { id } = await asker(workflows, form)
    const path = workflows + '/' + id
    const endpoint = path + '/requests'
    await asker(workflows, form, 409)
    await asker(project + '/threads', { kind: 'request', title: 'Forged' }, 400)
    await asker('/projects/2/workflows/' + id + '/requests', submission(), 404)
    const original = submission()
    const receipt = path + '/receipts/' + original.nonce
    assert.deepEqual(await asker(receipt), {})
    for (const values of [[], ['', 'Team', '', true], ['a', 'Outside', '', false], ['ok', 'Team', '', 'yes']]) {
      await asker(endpoint, { ...original, values }, 400)
    }
    const [{ topic }, again] = await Promise.all([asker(endpoint, original), asker(endpoint, original)])
    assert.equal(again.topic, topic)
    assert.deepEqual(await asker(receipt), { topic })
    assert.deepEqual(await recipient(receipt), {})
    assert.deepEqual(await asker(receipt.replace('/projects/1/', '/projects/2/')), {})
    await recipient(endpoint, original, 409)
    await asker(endpoint, { ...original, values: ['other', 'Team', '', false] }, 409)
    assert.equal((await recipient(inbox)).topics[0].id, topic)
    assert.equal((await recipient(project + '/board')).home.find(r => r.topic === topic).action, 'Review request')
    assert.equal((await needs(recipient, topic)).nextAction, 'Review request')
    assert.equal(await needs(asker, topic), undefined)
    assert.equal((await recipient(project + '/board')).pendingRequests, 1)
    assert.equal((await asker(project + '/board')).pendingRequests, 0)
    assert.equal((await recipient(project + '/board?view=workflows&requests=pending')).topics[0].id, topic)
    assert.equal((await asker(project + '/board?view=workflows&requests=mine')).topics.length, 1)
    assert.equal((await recipient(project + '/board?view=workflows&requests=review')).topics.length, 1)
    const links = '/links?forms=1&q=prepare%20preview'
    const match = { id, title: form.name, kind: 'workflow', channel: form.channel }
    const thread = { ...match, kind: 'request', id: topic, member: 1, agent: null }
    assert.deepEqual(await recipient(project + links), [match, thread])
    assert.deepEqual(await asker(project + '/links?q=prepare%20preview'), [thread])
    assert.deepEqual(await asker('/projects/2' + links), [])
    const changes = { ...form, fields: [], version: 1, paused: true }
    await asker(path, changes, 403)
    await recipient(path, changes)
    assert.deepEqual(await asker(project + links), [thread])
    await recipient(path, changes, 409)
    await asker(endpoint, submission(), 409)
    await asker(endpoint, { ...submission(), version: 2, values: [] }, 409)
    assert.equal((await asker(endpoint, original)).topic, topic)
    assert.deepEqual(await asker(receipt), { topic })
    const status = project + '/requests/' + topic
    await asker(status, { state: 'running' }, 403)
    await recipient(status, { state: 'completed' }, 409)
    await recipient(status, { state: 'running' })
    assert.equal(await needs(recipient, topic), undefined)
    assert.equal((await recipient(project + '/board')).pendingRequests, 0)
    assert.equal((await recipient(project + '/board?view=workflows&requests=pending')).topics.length, 0)
    await asker(status, { state: 'cancelled' }, 409)
    await recipient(status, { state: 'completed', url: 'http://example.com' }, 400)
    await recipient(status, { state: 'completed', url: 'https://example.com/report', note: 'Ready' })
    await recipient(status, { state: 'failed' }, 409)
    const { item, request } = await asker(project + '/threads/' + topic)
    assert.equal(item.state, 'completed')
    assert.equal(request.paused, true)
    assert.deepEqual(request.inputs.map(i => i.value), original.values)
    assert.deepEqual(request.steps.map(s => s.state), ['pending', 'running', 'completed'])
    assert.equal(request.steps.at(-1).url, 'https://example.com/report')
    assert.equal((await asker(inbox)).topics.find(t => t.id === topic).unread, true)
    assert.equal((await recipient(project + '/board?view=workflows&requests=review')).topics.length, 0)
  })

  await t.test('a requester can withdraw and only the owner can decline', async () => {
    const { id } = await recipient(workflows, { ...form, name: 'Review a draft' })
    const submit = () => asker(workflows + '/' + id + '/requests', submission())
    const first = await submit()
    await recipient(project + '/requests/' + first.topic, { state: 'cancelled' }, 403)
    await asker(project + '/requests/' + first.topic, { state: 'cancelled' })
    await recipient(project + '/requests/' + first.topic, { state: 'running' }, 409)
    const second = await submit()
    await asker(project + '/requests/' + second.topic, { state: 'declined' }, 403)
    await recipient(project + '/requests/' + second.topic, { state: 'declined', note: 'Needs more detail' })
    assert.equal((await asker(project + '/threads/' + second.topic)).item.state, 'declined')
  })

  const bearer = key => ({ authorization: 'Bearer ' + key })
  const runnerPath = '/api/runner/requests/'
  async function stream(key) {
    const res = await request('/api/runner/events', undefined, bearer(key))
    assert.match(res.headers.get('content-type'), /text\/event-stream/)
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    async function next() {
      while (!buffer.includes('\n\n')) {
        const { value, done } = await reader.read()
        if (done) return
        buffer += value
      }
      const end = buffer.indexOf('\n\n')
      const event = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      return event
    }
    assert.equal(await next(), ': connected')
    return { next, close: () => reader.cancel() }
  }

  await t.test('the owner controls a single workflow key and explicit approval releases only submitted inputs', async () => {
    const { id } = await asker(workflows, { ...form, name: 'Prepare report' })
    const path = workflows + '/' + id
    const setup = { action: 'connect', version: 1 }
    const before = await asker(path + '/requests', submission())
    await asker(path + '/runner', setup, 403)
    await recipient('/projects/2/workflows/' + id + '/runner', setup, 404)
    const { key, version } = await recipient(path + '/runner', setup)
    const info = await request('/api/runner/info', undefined, bearer(key))
    assert.deepEqual(await info.json(), { project: 1, workflow: id, fields: form.fields.map(f => f.label) })
    await recipient(path + '/runner', setup, 409)
    await recipient(path + '/runner', { ...setup, version }, 409)
    await recipient(path, { ...form, version, paused: false }, 409)
    await asker(path + '/requests', submission(), 409)
    await recipient('/runner/events', undefined, 401)
    const mcp = await recipient(project + '/keys', { name: 'Reviewer', scope: 'read' })
    await request('/api/runner/events', undefined, bearer(mcp.key), 401)
    await request('/mcp', {}, bearer(key), 401)
    await request('/api' + project + '/board', undefined, bearer(key), 401)
    const read = await request('/mcp', {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read', arguments: { topic: before.topic } }
    }, { ...bearer(mcp.key), accept: 'application/json, text/event-stream' })
    const detail = JSON.parse((await read.json()).result.content[0].text)
    assert.equal(detail.request.workflow, id)
    assert.equal(detail.request.predatesRunner, true)
    assert.equal(detail.request.runner, undefined)
    const briefing = await request('/mcp', {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'brief', arguments: { view: 'workflows', requests: 'pending', q: 'report' } }
    }, { ...bearer(mcp.key), accept: 'application/json, text/event-stream' })
    const brief = JSON.parse((await briefing.json()).result.content[0].text)
    assert.deepEqual(brief.forms, [{ workflow: id, name: 'Prepare report', channel: 'general', owner: 2, url: origin + '/?project=1&view=workflows&form=' + id }])
    assert.equal(brief.threads[0].action, 'Review in Gossip')
    assert.equal(brief.threads[0].url, origin + '/?project=1&view=workflows&topic=' + before.topic)
    const approve = { state: 'queued', version, last: detail.request.steps.at(-1).id }
    await recipient(project + '/requests/' + before.topic, approve, 409)
    const events = await stream(key)
    const list = await recipient(project + '/board?view=workflows&channel=general')
    assert.equal(list.hasWorkflows, true)
    assert.equal(list.workflows.find(f => f.id === id).runner.online, true)
    assert(!JSON.stringify(list).includes(key))
    assert.equal((await recipient(project + '/board?view=workflows&channel=other')).workflows.length, 0)
    const data = { ...submission(), version }
    await asker(path + '/requests', { ...data, automatic: true }, 403)
    const { topic } = await asker(path + '/requests', data)
    await asker(project + '/replies', { topic, body: 'This text cannot change the inputs.' })
    const claim = runnerPath + topic + '/claim'
    const finish = runnerPath + topic + '/finish'
    await request(claim, {}, bearer(key), 409)
    const status = project + '/requests/' + topic
    const last = (await recipient(project + '/threads/' + topic)).request.steps.at(-1).id
    await asker(status, { ...approve, last }, 403)
    await recipient(status, approve, 409)
    await recipient(status, { ...approve, last })
    assert.equal(await events.next(), 'event: ready\ndata: ' + JSON.stringify({ topic }))
    await events.close()
    const resumed = await stream(key)
    assert.equal(await resumed.next(), 'event: ready\ndata: ' + JSON.stringify({ topic }))
    const other = await recipient(workflows, { ...form, name: 'Other workflow' })
    const second = await recipient(workflows + '/' + other.id + '/runner', setup)
    await request(claim, {}, bearer(second.key), 404)
    const claimJob = () => fetch(origin + claim, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...bearer(key) }, body: '{}'
    })
    const claims = await Promise.all([claimJob(), claimJob()])
    assert.deepEqual(claims.map(r => r.status).sort(), [200, 409])
    const job = await claims.find(r => r.ok).json()
    assert.deepEqual(Object.keys(job).sort(), ['inputs', 'jobId', 'name', 'project', 'requester', 'topic', 'version', 'workflow'])
    assert.match(job.jobId, /^[0-9a-f]{64}$/)
    assert.deepEqual(job.inputs.map(i => i.value), data.values)
    assert.equal(job.requester, 1)
    assert.equal(job.workflow, id)
    await asker(status, { state: 'cancelled' }, 409)
    const progress = runnerPath + topic + '/progress'
    const update = { sequence: 1, note: 'Collecting sections', jobId: job.jobId }
    await request(progress, update, bearer(second.key), 404)
    await request(progress, { ...update, jobId: '0'.repeat(64) }, bearer(key), 409)
    await request(progress, { ...update, sequence: 2 }, bearer(key), 409)
    await request(progress, { ...update, sequence: 21 }, bearer(key), 400)
    await request(progress, { ...update, note: 'x'.repeat(281) }, bearer(key), 400)
    await request(progress, update, bearer(key))
    await request(progress, { ...update, note: 'Replaced' }, bearer(key), 409)
    const next = { ...update, sequence: 2, note: 'Checking citations' }
    await request(progress, next, bearer(key))
    await request(progress, update, bearer(key))
    const active = (await asker(inbox)).topics.find(t => t.id === topic)
    assert.equal(active.requestNote, next.note)
    assert.equal(active.state, 'running')
    assert.equal(active.unread, true)
    const timeline = (await asker(project + '/board?view=activity')).topics.find(t => t.id === topic)
    assert.equal(timeline.stepBy, null)
    assert.equal(timeline.requestNote, next.note)
    assert.equal(await needs(recipient, topic), undefined)
    const { item: seen, replies: answers } = await asker(project + '/threads/' + topic)
    const latest = answers.at(-1)
    await asker(project + '/seen', { topic, updated: seen.updated, reply: latest.id })
    const lastUpdate = { ...update, sequence: 3, note: 'Preparing report' }
    await request(progress, lastUpdate, bearer(key))
    assert.equal((await asker(inbox)).topics.find(t => t.id === topic).unread, false)
    const hit = (await recipient(project + '/board?view=workflows&q=sections')).topics[0]
    assert.equal(hit.id, topic)
    assert.equal(hit.matchStep.note, update.note)
    assert.equal(hit.requestNote, lastUpdate.note)
    const result = { jobId: job.jobId, state: 'completed', url: 'https://example.com/report', note: 'Report ready' }
    await request(finish, result, bearer(second.key), 404)
    await request(finish, { ...result, jobId: undefined }, bearer(key), 400)
    await request(finish, { ...result, jobId: '0'.repeat(64) }, bearer(key), 409)
    await request(finish, { ...result, url: 'https://user@example.com' }, bearer(key), 400)
    await request(finish, { ...result, state: 'pending' }, bearer(key), 400)
    await request(finish, result, bearer(key))
    await request(finish, result, bearer(key))
    await request(progress, { ...update, sequence: 4 }, bearer(key), 409)
    await request(finish, { ...result, note: 'Changed' }, bearer(key), 409)
    const history = (await asker(project + '/threads/' + topic)).request.steps
    assert.deepEqual(history.map(s => s.state), ['pending', 'queued', 'running', 'running', 'running', 'running', 'completed'])
    assert.deepEqual(history.map(s => s.member), [1, 2, null, null, null, null, null])
    assert.deepEqual(history.slice(3).map(s => s.note), [update.note, next.note, lastUpdate.note, result.note])
    assert.equal((await recipient(inbox)).topics.find(t => t.id === topic).unread, true)
    await recipient(path + '/runner', { action: 'disconnect', version })
    assert.equal(await resumed.next(), undefined)
    await request('/api/runner/events', undefined, bearer(key), 401)
  })

  await t.test('automatic approval requires the current rule, selected member, matching option and explicit submission', async () => {
    const { id } = await recipient(workflows, { ...form, name: 'Check changes' })
    const path = workflows + '/' + id
    const config = path + '/runner'
    const { key, version } = await recipient(config, { action: 'connect', version: 1 })
    const rule = { action: 'rule', version, members: [1], when: { field: 1, value: 'Team' } }
    await asker(config, rule, 403)
    await recipient(config, { ...rule, members: [999] }, 400)
    await recipient(config, { ...rule, when: { field: 0, value: 'main' } }, 400)
    await recipient(config, { ...rule, when: { field: 1, value: 'Unknown' } }, 400)
    const current = await recipient(config, rule)
    const data = () => ({ ...submission(), version: current.version, automatic: true })
    const submit = path + '/requests'
    await asker(submit, { ...data(), version }, 409)
    await recipient(submit, data(), 403)
    await asker(submit, { ...data(), values: ['main', 'Partners', '', false] }, 403)
    const manual = await asker(submit, { ...data(), automatic: false })
    const status = project + '/requests/'
    await recipient(status + manual.topic, { state: 'running' })
    await request(runnerPath + manual.topic + '/finish', { state: 'failed', jobId: '0'.repeat(64) }, bearer(key), 409)
    const sent = data()
    const { topic } = await asker(submit, sent)
    assert.equal((await asker(submit, sent)).topic, topic)
    const thread = project + '/threads/'
    assert.equal((await asker(thread + topic)).item.state, 'queued')
    await asker(status + topic, { state: 'cancelled' })
    await request(runnerPath + topic + '/claim', {}, bearer(key), 409)
    const waiting = await asker(submit, data())
    const claimed = await asker(submit, data())
    const job = await (await request(runnerPath + claimed.topic + '/claim', {}, bearer(key))).json()
    assert.equal((await asker(thread + claimed.topic)).request.predatesRunner, false)
    const updated = await recipient(config, { action: 'rule', version: current.version, members: [] })
    assert.equal((await asker(thread + waiting.topic)).item.state, 'pending')
    await request(runnerPath + waiting.topic + '/claim', {}, bearer(key), 409)
    const last = (await recipient(thread + waiting.topic)).request.steps.at(-1).id
    await recipient(status + waiting.topic, { state: 'queued', last, version: current.version }, 409)
    await recipient(status + waiting.topic, { state: 'queued', last, version: updated.version })
    const disconnected = await recipient(config, { action: 'disconnect', version: updated.version })
    assert.equal((await asker(thread + waiting.topic)).item.state, 'pending')
    assert.equal((await asker(thread + claimed.topic)).item.state, 'running')
    const replacement = await recipient(config, { action: 'connect', version: disconnected.version })
    const stranded = await recipient(thread + claimed.topic)
    assert.equal(stranded.request.predatesRunner, true)
    assert.equal(stranded.request.runner, undefined)
    await request(runnerPath + claimed.topic + '/finish', { state: 'failed', jobId: job.jobId }, bearer(key), 401)
    await request(runnerPath + claimed.topic + '/finish', { state: 'failed', jobId: job.jobId }, bearer(replacement.key), 404)
    await recipient(status + claimed.topic, { state: 'failed', note: 'Stopped on the original machine.' })
  })

  await t.test('only the same runner attempt can recover a lost claim response', async () => {
    const { id } = await recipient(workflows, { ...form, name: 'Publish a draft' })
    const path = workflows + '/' + id
    const { key, version } = await recipient(path + '/runner', { action: 'connect', version: 1 })
    const policy = await recipient(path + '/runner', { action: 'rule', version, members: [1] })
    const { topic } = await asker(path + '/requests', { ...submission(), version: policy.version, automatic: true })
    const claim = runnerPath + topic + '/claim'
    const attempt = { claimId: crypto.randomUUID() }
    await request(claim, { claimId: 'invalid' }, bearer(key), 400)
    const initial = await (await request(claim, attempt, bearer(key))).json()
    await request(claim, {}, bearer(key), 409)
    await request(claim, { claimId: crypto.randomUUID() }, bearer(key), 409)
    const recovered = await (await request(claim, attempt, bearer(key))).json()
    assert.deepEqual(recovered, initial)
    await recipient(path, { ...form, name: 'Publish a draft', version: policy.version, paused: true })
    const thread = await asker(project + '/threads/' + topic)
    assert.equal(thread.request.paused, true)
    assert.equal(thread.request.runner.version, policy.version + 1)
    assert.equal(thread.request.steps.filter(s => s.state === 'running').length, 1)
    assert(!JSON.stringify(thread).includes(attempt.claimId))
    await request(runnerPath + topic + '/finish', { jobId: recovered.jobId, state: 'completed' }, bearer(key))
    await request(claim, attempt, bearer(key), 409)
  })

  await t.test('the daily digest pages direct decisions and limits merges and check-ins to the last day', async () => {
    const { id } = await asker('/projects', { name: 'Publication' })
    const base = '/projects/' + id
    const path = base + '/board?view=digest'
    const { key } = await asker(base + '/keys', { name: 'Edits', scope: 'participate' })
    const reader = await recipient(base + '/keys', { name: 'Review', scope: 'read' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Press', task: 'Waiting for ink', status: 'blocked', quiet: true })
    const old = await tool(key, 'report_event', { agent, kind: 'merged', title: 'First draft' })
    const db = new DatabaseSync(join(dir, 'gossip.sqlite'))
    db.prepare('UPDATE topics SET created=? WHERE id=?').run(Date.now() - 90000000, old.topic)
    await tool(key, 'report_event', { agent, kind: 'pr_opened', title: 'More edits' })
    const merge = { agent, kind: 'merged', title: 'Print cover', ref: 'example/maps#24' }
    await tool(key, 'report_event', merge)
    const current = await tool(key, 'report_event', { ...merge, ref: 'https://github.com/example/maps/pull/24' })
    const questions = []
    for (let i = 0; i < 4; i++) {
      const q = await asker(base + '/threads', { kind: 'question', recipient: 2, title: 'Edition ' + i, body: 'Thread body' })
      questions.unshift(q.topic)
    }
    const { topics, digest } = await recipient(path)
    assert.deepEqual(topics, [])
    assert.equal(digest.waiting[0].total, 4)
    assert.deepEqual(digest.waiting.map(r => r.topic), questions.slice(0, 3))
    assert.deepEqual((await asker(path)).digest.waiting, [])
    assert.deepEqual(digest.merged.map(r => r.topic), [current.topic])
    assert.deepEqual(digest.blocked.map(r => r.agent), [agent])
    assert.ok(!JSON.stringify(digest).includes('Thread body'))
    const next = (await recipient(path + '&waiting=3')).digest
    assert.deepEqual(next.waiting.map(r => r.topic), questions.slice(3))
    assert.deepEqual(next.merged, digest.merged)
    assert.deepEqual((await tool(reader.key, 'brief', { view: 'digest' })).waiting, digest.waiting)
    await recipient(base + '/answers', { topic: questions[0], body: 'Approved' })
    db.prepare('UPDATE agents SET seen=? WHERE id=?').run(Date.now() - 90000000, agent)
    db.close()
    const refreshed = (await recipient(path)).digest
    assert.deepEqual(refreshed.waiting.map(r => r.topic), questions.slice(1))
    assert.deepEqual(refreshed.blocked, [])
    assert.deepEqual((await asker('/projects/2/board?view=digest')).digest.merged, [])
  })

  const snapshot = await mkdtemp(join(dir, 'restored-'))
  await t.test('a snapshot preserves job identity and a reused topic cannot accept the old result', async () => {
    const { id } = await recipient(workflows, { ...form, name: 'Export snapshot' })
    const path = workflows + '/' + id
    const { key, version } = await recipient(path + '/runner', { action: 'connect', version: 1 })
    const policy = await recipient(path + '/runner', { action: 'rule', version, members: [1] })
    const data = () => ({ ...submission(), version: policy.version, automatic: true })
    const claim = async topic => (await request(runnerPath + topic + '/claim', {}, bearer(key))).json()
    const finish = (job, status) => request(runnerPath + job.topic + '/finish',
      { state: 'completed', jobId: job.jobId }, bearer(key), status)
    const submit = path + '/requests'
    const waiting = await asker(submit, data())
    const database = new DatabaseSync(join(dir, 'gossip.sqlite'), { readOnly: true })
    try { await backup(database, join(snapshot, 'gossip.sqlite')) }
    finally { database.close() }
    const first = await claim(waiting.topic)
    await finish(first)
    const later = data()
    const old = await claim((await asker(submit, later)).topic)
    await finish(old)

    const exited = once(server, 'exit')
    server.kill()
    await exited
    server = launch(snapshot)
    const [message] = await once(server.stdout, 'data')
    assert.equal(String(message).trim(), 'Gossip ' + origin)
    const replay = await claim(waiting.topic)
    assert.equal(replay.jobId, first.jobId)
    await finish(first)
    const edited = await asker(submit, { ...later, values: ['changed', 'Team', '', false] })
    assert.equal(edited.topic, old.topic)
    const current = await claim(edited.topic)
    assert.notEqual(current.jobId, old.jobId)
    await finish(old, 409)
    await finish(current)
  })

  async function tool(key, name, args, fails = false) {
    const res = await request('/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args }
    }, { authorization: 'Bearer ' + key, accept: 'application/json, text/event-stream' })
    const { result, error } = await res.json()
    const text = error?.message || result.content[0].text
    assert.equal(!!(error || result.isError), fails, text)
    return fails ? text : JSON.parse(text)
  }

  await t.test('agent authors are distinct and relayed decisions link to a human record in this project', async () => {
    const { key } = await asker(project + '/keys', { name: 'Art', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Ink', task: 'Check legibility', quiet: true })
    const team = await asker(project + '/board')
    assert.equal(authorLabel(team, { member: 1 }), 'Alex')
    assert.equal(authorLabel(team, { member: 1, agent }), 'Alex’s agent · Ink')
    const source = { kind: 'proposal', title: 'Use a larger label' }
    const { topic } = await recipient(project + '/threads', source)
    const post = { agent, kind: 'update', title: 'Map labels', body: 'FYI, nothing needed' }
    await tool(key, 'check_in', { agent, name: 'Engineering here', task: 'Map labels' }, true)
    await tool(key, 'post', { ...post, title: 'Product here' }, true)
    await tool(key, 'reply', { agent, topic, body: '**Engineering here.**' }, true)
    await tool(key, 'reply', { agent, topic, body: 'Which proof was approved?' })
    const relay = { ...post, body: 'FYI, nothing needed\nSam approved the larger label.' }
    await tool(key, 'post', relay, true)
    await tool(key, 'post', { ...relay, decision: topic }, true)
    const other = await recipient('/projects/2/threads', source)
    await recipient('/projects/2/decide', { ...other, state: 'accepted' })
    await tool(key, 'post', { ...relay, decision: other.topic }, true)
    await recipient(project + '/decide', { topic, state: 'accepted' })
    await tool(key, 'post', { ...post, body: 'FYI, nothing needed\nAlex chose the larger label.', decision: topic }, true)
    await tool(key, 'reply', { agent, topic, body: 'The label was approved by Alex.', decision: topic }, true)
    await tool(key, 'reply', { agent, topic, body: 'Approved by Sam. /?project=1&topic=' + topic })
    const news = await tool(key, 'post', { ...relay, decision: topic })
    const { item } = await tool(key, 'read', news)
    assert.equal(authorLabel(team, (await recipient(project + '/links?q=map%20labels'))[0]), 'Alex’s agent · Ink')
    assert.ok(item.body.includes('/?project=1&topic=' + topic))
    assert.equal((await tool(key, 'read', { topic })).backlinks[0].id, news.topic)
  })

  await t.test('agent leads name the recipient and FYIs stay quiet after copying, sharing and following', async () => {
    const { key } = await asker(project + '/keys', { name: 'Field notes', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Field', task: 'Check proofs', quiet: true })
    const post = { kind: 'update', title: 'Field copy', agent }
    const send = (fields, fails = false) => tool(key, 'post', { ...post, ...fields }, fails)
    for (const body of ['', 'Intro\nFYI, nothing needed', 'Needs Sam:', 'Needs Pat: Check this', 'Needs Sam: Product here.']) {
      await send({ body }, true)
    }
    const ask = 'Needs Sam: Pick a route.\n\nThe shorter one is accessible.'
    await send({ body: ask, recipient: 1 }, true)
    const q = await send({ body: ask })
    assert.equal((await needs(recipient, q.topic)).nextAction, 'Reply requested')
    assert.equal(await needs(asker, q.topic), undefined)
    await recipient(project + '/answers', { ...q, body: 'Shorter' })
    const body = 'FYI, nothing needed\n\nA **quiet** milestone.'
    await send({ body, kind: 'question', recipient: 2 }, true)
    const before = (await recipient(inbox)).unreadInbox
    const note = await send({ body, loopIn: [2] })
    await recipient(project + '/follow', { ...note, following: true })
    await asker(project + '/share', { ...note, reply: 0, active: true })
    const copy = await recipient(inbox)
    assert.equal(copy.unreadInbox, before)
    assert.equal(copy.topics.find(t => t.id === note.topic).unread, false)
    assert.equal((await recipient(project + '/threads/' + note.topic)).item.body, body)
    const other = await recipient(project + '/keys', { name: 'Brief', scope: 'read' })
    for (const view of ['needs','home','catchup']) {
      assert.ok(!(await tool(other.key, 'brief', { view, q: 'Field copy' })).threads.some(t => t.topic === note.topic))
    }
    const human = await asker(project + '/threads', { kind: 'update', title: 'New edition', body, loopIn: [2] })
    assert.equal((await recipient(project + '/threads/' + human.topic)).item.unread, true)
  })

  await t.test('Home only offers my open choices and a click is one human reply', async () => {
    const { key } = await asker(project + '/keys', { name: 'Print', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Press', task: 'Proof', quiet: true })
    const prompt = { kind: 'question', title: 'Which stock?', body: 'Needs Sam: Which stock?', agent, recipient: 2, options: ['Linen', 'Matte'] }
    await tool(key, 'post', { ...prompt, recommendation: 'Gloss' }, true)
    await tool(key, 'post', { ...prompt, options: ['Linen', ' linen '] }, true)
    const q = await tool(key, 'post', { ...prompt, recommendation: 'Matte' })
    const p = await asker(project + '/threads', { kind: 'proposal', title: 'Print a sample', recipient: 2 })
    const other = await recipient(project + '/threads', { kind: 'question', title: 'Which ink?', recipient: 1 })
    const home = async who => (await who(project + '/board?view=home')).topics
    const mine = await home(recipient)
    assert.deepEqual(mine.map(r => r.id), [p.topic, q.topic])
    assert.deepEqual(mine[1].choices, { options: prompt.options, recommendation: 'Matte' })
    assert.ok(!(await home(asker)).some(t => t.id === q.topic))
    const path = project + '/answers'
    await recipient(path, { ...other, body: 'Black' }, 409)
    await recipient(path, { ...q, body: 'Gloss' }, 400)
    await recipient(path, { ...q, body: 'Matte' })
    await recipient(path, { ...q, body: 'Linen' }, 409)
    const { replies, item } = await tool(key, 'read', q)
    assert.deepEqual(replies.map(r => [r.body, r.member, r.agent]), [['Matte', 2, null]])
    assert.deepEqual([item.state, item.decidedBy, item.decisionReply, item.decidedAt], ['resolved', 2, replies[0].id, replies[0].created])
    await asker(project + '/decide', { ...p, state: 'accepted' }, 403)
    await recipient(path, { ...p, body: 'Accept' })
    const recorded = await tool(key, 'read', p)
    assert.equal(recorded.item.state, 'accepted')
    assert.equal(recorded.replies[0].member, 2)
    assert.deepEqual(await home(recipient), [])
  })

  await t.test('milestones and file claims go to activity without replying or changing the inbox', async () => {
    const { key } = await asker(project + '/keys', { name: 'Activity', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Guide', task: 'Publish maps', quiet: true })
    const q = await recipient(project + '/threads', { kind: 'question', title: 'Is the western loop mapped?', recipient: 1 })
    const before = (await recipient(inbox)).unreadInbox
    const report = { agent, title: 'Western loop', kind: 'merged', ref: 'https://github.com/example/map/pull/7' }
    await tool(key, 'report_event', { ...report, ...q }, true)
    await tool(key, 'reply', { ...q, body: 'Published', agent, event: 'merged' }, true)
    assert.match(await tool(key, 'reply', { ...q, body: 'PR #7 merged', agent }, true), /report_event/)
    await tool(key, 'report_event', { ...report, kind: 'files_claimed' }, true)
    await tool(key, 'report_event', { ...report, ref: 'not a link' }, true)
    const merged = await tool(key, 'report_event', report)
    const files = ['maps/west.svg', 'maps/east.svg']
    const claim = await tool(key, 'report_event', { agent, kind: 'files_claimed', title: 'Proofs', files })
    const { threads } = await tool(key, 'brief', { view: 'activity' })
    assert.deepEqual(threads[0].report, { kind: 'files_claimed', files })
    assert.deepEqual(threads[1].report, { kind: 'merged', ref: 'example/map#7' })
    assert.equal((await tool(key, 'read', q)).item.replies, 0)
    assert.equal((await recipient(inbox)).unreadInbox, before)
    for (const view of ['home', 'all', 'discussion', 'inbox']) {
      assert.ok(!(await recipient(project + '/board?view=' + view)).topics.some(t => t.report))
    }
    assert.equal((await recipient(project + '/board?q=west.svg')).topics[0].id, claim.topic)
    assert.equal((await recipient(project + '/board?view=activity')).topics[1].id, merged.topic)
    assert.ok(!(await recipient('/projects/2/board?view=activity')).topics.some(t => t.report))
  })

  await t.test('answers stay on record when a side conversation moves with its metadata', async () => {
    const { key } = await asker(project + '/keys', { name: 'Review', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Index', task: 'Prepare print', quiet: true })
    const q = await asker(project + '/threads', { kind: 'question', title: 'Which cover?', recipient: 2 })
    const url = project + '/threads/' + q.topic
    await asker(project + '/replies', { ...q, body: 'Blue', answer: true }, 409)
    await tool(key, 'reply', { ...q, agent, body: 'Check map size', loopIn: [2] })
    const mock = { title: 'Paper options', html: '<html>Print options</html>' }
    await recipient(project + '/replies', { ...q, mock })
    assert.equal((await asker(url)).item.state, 'open')
    await recipient(project + '/replies', { ...q, body: 'Green', answer: true })
    await recipient(project + '/replies', { ...q, body: 'Later note' })
    const { replies, item } = await asker(url)
    assert.deepEqual([item.state, item.decisionText, item.decidedBy, item.decisionReply], ['resolved', 'Green', 2, replies[2].id])
    assert.equal((await tool(key, 'brief', { view: 'decisions' })).threads[0].answer, 'Green')
    assert.ok(!(await asker(project + '/board?view=pending')).topics.some(t => t.id === q.topic))
    await tool(key, 'reply', { ...q, agent, body: 'Sam chose green.', decision: q.topic })
    const record = { ...q, reply: replies[0].id, active: true }
    await recipient(project + '/share', record)
    await recipient(project + '/saved', record)
    await recipient(project + '/reactions', { ...record, kind: 'Like' })
    const move = { replies: replies.slice(0, 2).map(r => r.id), title: 'Paper size' }
    const split = url + '/split'
    await asker('/projects/2/threads/' + q.topic + '/split', move, 404)
    await asker(split, { ...move, replies: [replies[0].id, item.decisionReply] }, 409)
    await asker(split, { ...move, replies: [replies[0].id, replies[0].id] }, 409)
    const original = await asker(url)
    const moved = await asker(split, move)
    await asker(split, move, 409)
    const after = await asker(url + '?reply=' + record.reply)
    const branch = await recipient(project + '/threads/' + moved.topic)
    assert.equal(after.moved.id, moved.topic)
    assert.equal(after.mocks, undefined)
    assert.deepEqual(branch.mocks, original.mocks)
    assert.equal((await asker(url + '?mock=' + original.mocks[0].id)).moved.id, moved.topic)
    assert.equal(after.item.decisionReply, item.decisionReply)
    assert.equal(after.item.replies, original.item.replies - 2)
    assert.deepEqual(branch.replies, original.replies.slice(0, 2))
    assert.equal(branch.bookmarks[0].reply, record.reply)
    assert.equal(branch.reactions[0].reply, record.reply)
    assert.deepEqual(branch.item.loopIn, [2])
    assert.equal(branch.backlinks[0].id, q.topic)
    assert.equal(after.backlinks[0].id, moved.topic)
    await recipient(project + '/saved', { ...moved, reply: record.reply, active: false })
  })

  await t.test('screenshots stay in the project and pins follow the original reply into a handoff', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const file = { alt: 'Winter trailhead',
      png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAADnRFWHRBdXRob3IARXhhbXBsZU/rMKoAAAALSURBVHjaY2T4DwABBQEBJxjjZgAAAABJRU5ErkJggg==' }
    const post = { kind: 'discussion', title: 'Message', body: 'Check the **label**.' }
    for (const images of [[{ png: 'PHN2Zy8+' }], [{ png: png.slice(0, -4) }], Array(5).fill(file)]) {
      await asker(project + '/threads', { ...post, images }, 400)
    }
    const { topic } = await asker(project + '/threads', { ...post, images: [file] })
    const read = () => recipient(project + '/threads/' + topic)
    const { screenshots: [shot] } = await read()
    const image = shot.id
    const path = '/screenshots/' + image
    await request('/api' + project + path, undefined, {}, 401)
    await recipient('/projects/2' + path, undefined, 404)
    const login = await request('/api/login', { name: 'Sam', password: 'example-password' })
    const res = await request('/api' + project + path, undefined, { cookie: login.headers.get('set-cookie').split(';')[0] })
    assert.match(res.headers.get('content-type'), /^image\/png/)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(Buffer.from(await res.arrayBuffer()).toString('base64'), png)
    const pin = { image, x: 0, y: 0.8 }
    const reply = { topic, pin, body: 'Increase the contrast.', images: [file] }
    const other = await asker(project + '/threads', post)
    await recipient(project + '/replies', { ...reply, topic: other.topic }, 404)
    const unchanged = await asker(project + '/threads/' + other.topic)
    assert.equal(unchanged.item.replies, 0)
    assert.equal(unchanged.screenshots, undefined)
    await recipient(project + '/replies', { ...reply, pin: { ...pin, x: 1.2 } }, 400)
    await recipient(project + '/replies', { ...reply, body: ' ' }, 400)
    await recipient(project + '/replies', reply)
    await recipient(project + '/replies', { topic, images: [file] })
    const { screenshots, replies } = await read()
    assert.deepEqual(replies[0].pin, pin)
    assert.equal(screenshots[0].pins, 1)
    assert.deepEqual(screenshots.map(s => s.reply), [null, replies[0].id, replies[1].id])
    await asker(project + '/threads/' + topic + '/split', { title: 'Other images', replies: [replies[0].id] }, 409)
    const [row] = (await asker(project + '/board?q=trailhead')).topics
    assert.deepEqual([row.screenshot, row.imageCount], [image, 3])
    await asker(project + '/work/' + topic + '/roadmap', {})
    const { key } = await asker(project + '/keys', { name: 'Proofreader', scope: 'read' })
    const outside = await asker('/projects/2/keys', { name: 'Outside', scope: 'read' })
    await tool(outside.key, 'screenshot', { image }, true)
    const { discussion, feature } = await tool(key, 'roadmap', { topic })
    assert.equal(feature.stage, 'discuss')
    assert.equal(feature.title, file.alt)
    assert.equal(discussion.item.body, post.body)
    assert.deepEqual(discussion.screenshots, screenshots)
    assert.ok(!JSON.stringify(discussion).includes(png))
    const inspected = await request('/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'screenshot', arguments: { image } }
    }, { authorization: 'Bearer ' + key, accept: 'application/json, text/event-stream' })
    const [context, pixels] = (await inspected.json()).result.content
    assert.equal(JSON.parse(context.text).pins[0].reply, replies[0].id)
    assert.deepEqual(pixels, { type: 'image', mimeType: 'image/png', data: png })
    const later = await tool(key, 'screenshot', { image, offset: 1 })
    assert.deepEqual(later.pins, [])
  })

  await t.test('interactive mocks keep their own links in a discussion and its roadmap', async () => {
    const mock = { title: 'Compass controls', html: '<!doctype html><button>private sample 🧭</button>' }
    const post = { kind: 'discussion', title: 'Message', body: 'Try the phone layout.', mock }
    for (const bad of [{ ...mock, html: 'other file' }, { ...mock, title: '  ' }, { ...mock, html: '<html>\0' }]) {
      await asker(project + '/threads', { ...post, mock: bad }, 400)
    }
    for (const kind of ['document', 'transcript']) await asker(project + '/threads', { ...post, kind }, 400)
    const { topic, mock: first } = await asker(project + '/threads', post)
    const path = '/mocks/' + first
    await request('/api' + project + path, undefined, {}, 401)
    await recipient('/projects/2' + path, undefined, 404)
    const login = await request('/api/login', { name: 'Sam', password: 'example-password' })
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const response = await request('/api' + project + path, undefined, { cookie })
    assert.match(response.headers.get('content-type'), /^application\/json/)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), { html: mock.html })
    const player = await request('/api' + project + '/mock-player', undefined, { cookie })
    const policy = player.headers.get('content-security-policy')
    assert.match(policy, /sandbox allow-scripts/)
    assert.doesNotMatch(policy, /allow-same-origin|allow-top-navigation|allow-popups/)
    assert.match(policy, /default-src 'none'/)
    assert.match(policy, /form-action 'none'/)
    assert.ok(!(await player.text()).includes(mock.html))
    const second = { title: 'Waypoint picker', html: '<html><body>second</body></html>' }
    const { mock: next } = await recipient(project + '/replies', { topic, mock: second, loopIn: [1] })
    await recipient(project + '/replies', { topic, mock, loopIn: [999999] }, 400)
    const { topics: [row] } = await asker(project + '/board?q=waypoint')
    assert.deepEqual(row.mock, { id: next, title: second.title })
    const original = await asker(project + '/board?q=compass+controls')
    assert.equal(original.topics[0].mock.id, first)
    assert.ok(!JSON.stringify(row).includes(second.html))
    const thread = await asker(project + '/threads/' + topic)
    assert.equal(thread.replies.length, 1)
    assert.deepEqual(thread.mocks, [
      { id: first, title: mock.title, reply: null, bytes: Buffer.byteLength(mock.html) },
      { id: next, title: second.title, reply: thread.replies[0].id, bytes: Buffer.byteLength(second.html) }
    ])
    await asker(project + '/work/' + topic + '/roadmap', {})
    const { key } = await asker(project + '/keys', { name: 'Reader', scope: 'read' })
    const { discussion, feature } = await tool(key, 'roadmap', { topic })
    assert.equal(feature.title, mock.title)
    const links = thread.mocks.map(m => ({ ...m, url: origin + '/?project=1&topic=' + topic + '#mock-' + m.id }))
    assert.deepEqual(discussion.mocks, links)
    assert.ok(!JSON.stringify(discussion).includes('private sample'))
    assert.deepEqual((await tool(key, 'read', { topic, beforeReply: thread.replies[0].id })).mocks, links.slice(0, 1))
    assert.deepEqual(await recipient(project + path), { html: mock.html })
  })

  await t.test('an agent can share only the prepared mock and destination, once, while its key is active', async () => {
    const { key } = await asker(project + '/keys', { name: 'Designer', scope: 'participate' })
    const reader = await recipient(project + '/keys', { name: 'Viewer', scope: 'read' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Sketch', task: 'Map controls' })
    const html = '<!doctype html><p>Offline map</p>' + ' '.repeat(10 * 1024 * 1024)
    const sha256 = createHash('sha256').update(html).digest('hex')
    const data = { agent, sha256, title: 'Recenter', body: 'Try the compass.', loopIn: [2] }
    const input = { ...data, channel: 'general', body: 'Needs Sam: Try the compass.' }
    await tool(key, 'prepare_mock', { ...data, channel: 'general' }, true)
    await tool(key, 'prepare_mock', { ...input, body: 'Needs Pat: Try the compass.' }, true)
    await tool(reader.key, 'prepare_mock', input, true)
    await tool(key, 'prepare_mock', { ...input, title: 'Design here' }, true)
    await tool(key, 'prepare_mock', { ...input, topic: 1 }, true)
    const outside = await asker('/projects/2/threads', { kind: 'discussion', title: 'Elsewhere' })
    await tool(key, 'prepare_mock', { ...data, topic: outside.topic }, true)
    const { uploadUrl } = await tool(key, 'prepare_mock', input)
    const send = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/html' }, body })
    assert.equal((await send(uploadUrl, '<html>changed</html>')).status, 400)
    assert.equal((await asker(project + '/board?q=recenter')).topics.length, 0)
    const published = await send(uploadUrl, html)
    assert.equal(published.status, 200)
    const { topic, mock, url } = await published.json()
    assert.equal(url, origin + '/?project=1&topic=' + topic + '#mock-' + mock)
    assert.equal((await send(uploadUrl, 'again')).status, 404)
    const thread = await recipient(project + '/threads/' + topic)
    assert.equal(thread.item.agent, agent)
    assert.deepEqual(thread.item.loopIn, [2])
    assert.equal(thread.mocks[0].bytes, Buffer.byteLength(html))
    assert.equal(thread.item.recipient, 2)
    const brief = await tool(reader.key, 'brief', { q: 'recenter' })
    assert.equal(brief.threads[0].mock.url, url)
    const note = { ...data, topic, title: 'New controls' }
    const reply = await tool(key, 'prepare_mock', note)
    const added = await (await send(reply.uploadUrl, html)).json()
    assert.equal(added.topic, topic)
    assert.notEqual(added.mock, mock)
    const pending = await tool(key, 'prepare_mock', note)
    const { id } = (await asker(project + '/settings')).keys.find(k => k.name === 'Designer')
    await asker(project + '/revoke', { key: id })
    assert.equal((await send(pending.uploadUrl, 'withdrawn')).status, 403)
    const result = await tool(reader.key, 'read', { topic })
    assert.equal(result.replies.length, 1)
    assert.equal(result.replies[0].agent, agent)
    assert.equal(result.mocks[1].reply, result.replies[0].id)
  })

  await t.test('handoffs share Board ownership, collision warnings and the existing thread', async () => {
    const keyFor = async (member, scope) => (await member(project + '/keys', { name: 'Map maker', scope })).key
    const key = await keyFor(asker, 'participate')
    const other = await keyFor(recipient, 'participate')
    const reader = await keyFor(asker, 'read')
    const register = async (token, name) => (await tool(token, 'check_in', { name, task: 'Maps', quiet: true })).id
    const agents = [await register(key, 'Atlas'), await register(key, 'Scout')]
    const foreign = await register(other, 'North')
    const ref = 'example/maps#34'
    const draft = { title: 'Offline maps', body: 'Keep the last map.', agent: agents[0], owner: 2,
      stage: 'ready', links: [{ kind: 'issue', value: ref }] }
    const idea = await tool(key, 'suggest_feature', draft)
    const { topic } = idea
    const path = project + '/work/' + topic
    const change = (fields, status) => asker(path + '/handoff', fields, status)
    const detail = () => tool(reader, 'roadmap', { topic })
    assert.deepEqual([idea.stage, idea.owner, idea.version], ['discuss', 1, 1])
    await tool(reader, 'suggest_feature', draft, true)
    await tool(key, 'track', { topic, agent: agents[0], status: 'done' }, true)
    await asker(path, { status: 'done' }, 409)
    await recipient(path + '/handoff', { action: 'queue', priority: 'normal', version: 1 }, 403)
    await change({ action: 'claim', version: 1 }, 400)
    const queued = await change({ action: 'queue', priority: 'normal', version: 1 })
    const raised = await change({ action: 'queue', priority: 'high', version: queued.version })
    assert.equal(raised.queued, queued.queued)
    assert.equal((await tool(reader, 'roadmap', {}))[0].canClaim, false)
    assert.equal((await tool(key, 'brief', {})).handoffs[0].canClaim, true)
    const take = { topic, action: 'claim', version: raised.version }
    await tool(key, 'handoff', { ...take, version: queued.version, agent: agents[0] }, true)
    await tool(other, 'handoff', { ...take, agent: foreign }, true)
    await tool(reader, 'handoff', { ...take, agent: agents[0] }, true)
    const race = await Promise.all(agents.map(agent => request('/mcp', {
      jsonrpc: '2.0', id: agent, method: 'tools/call', params: { name: 'handoff', arguments: { ...take, agent } }
    }, { authorization: 'Bearer ' + key, accept: 'application/json, text/event-stream' }).then(r => r.json())))
    assert.equal(race.filter(r => r.result && !r.result.isError).length, 1)
    const { feature } = await detail()
    const agent = feature.claimant
    const loser = agents.find(id => id !== agent)
    const act = (action, version, extra = {}, fails = false) => tool(key, 'handoff', { action, version, topic, agent, ...extra }, fails)
    await act('block', feature.version, { agent: loser, reason: 'Wrong agent' }, true)
    const found = (await tool(other, 'board', { ref })).items
    assert.deepEqual(found.map(r => [r.topic, r.status, r.claimant]), [[topic, 'active', agent]])
    const warned = await tool(other, 'check_in', { name: 'North', task: 'Picking up ' + ref, agent: foreign, quiet: true })
    assert.equal(warned.overlaps[0].topic, topic)
    const tracked = await tool(other, 'track', { title: 'Cache tiles', refs: [ref], agent: foreign })
    assert.equal(tracked.overlaps[0].topic, topic)
    assert.equal((await detail()).matches[0].topic, tracked.topic)
    assert.equal((await asker(project + '/work/' + tracked.topic)).matches[0].topic, topic)
    const blocked = await act('block', feature.version, { reason: 'Choose a tile budget' })
    for (let i = 0; i < 6; i++) {
      const item = await asker(project + '/work', { title: 'Priority ' + i, body: 'Plan', roadmap: true })
      await asker(project + '/work/' + item.topic + '/handoff', { action: 'queue', version: 1, priority: 'high' })
    }
    const brief = await tool(key, 'brief', {})
    assert.equal(brief.handoffs.length, 5)
    assert.equal(brief.handoffs[0].blocker, blocked.blocker)
    assert.equal(brief.home.find(row => row.topic === topic).action, 'Agent blocked')
    assert.deepEqual(brief.home, (await asker(project + '/board')).home)
    assert.equal((await needs(asker, topic)).actionReason, blocked.blocker)
    assert.equal(await needs(recipient, topic), undefined)
    await tool(key, 'check_in', { name: 'Maps', task: 'Choose a tile budget', agent, status: 'blocked', quiet: true })
    const { digest } = await asker(project + '/board?view=digest')
    assert.deepEqual(digest.blocked.filter(row => row.agent === agent).map(row => row.topic), [topic])
    const attention = await tool(key, 'brief', { view: 'needs' })
    assert.equal(attention.threads.find(t => t.topic === topic).action, 'Agent blocked')
    assert.ok(!attention.work.some(a => a.agent === agent))
    const active = await act('resume', blocked.version)
    assert.equal(await needs(asker, topic), undefined)
    assert.ok((await tool(key, 'brief', { view: 'needs' })).work.some(a => a.agent === agent))
    await tool(key, 'check_in', { name: 'Maps', task: 'Setting tile budget', agent, status: 'working', quiet: true })
    const returned = await act('release', active.version, { reason: 'Switch machines' })
    assert.deepEqual([returned.claimant, returned.stage, returned.queued], [null, 'ready', queued.queued])
    const claimed = await act('claim', returned.version, { agent: loser })
    await act('review', claimed.version, { pr: ref }, true)
    const review = await act('review', claimed.version, { agent: loser, result: 'Offline tested on a train' })
    assert.equal((await needs(asker, topic)).nextAction, 'Confirm release')
    await act('ship', review.version, { agent: loser, release: 'V1' }, true)
    await change({ action: 'ship', version: claimed.version, release: 'V1' }, 409)
    await recipient(path + '/handoff', { action: 'ship', version: review.version, release: 'V1' }, 403)
    const delivered = await change({ action: 'ship', version: review.version, release: 'V1' })
    assert.equal(delivered.stage, 'shipped')
    assert.equal(await needs(asker, topic), undefined)
    assert.equal((await asker(path)).status, 'done')
    const final = await detail()
    assert.equal(final.history[0].action, 'ship')
    assert.equal(final.discussion.replies.at(-2).agent, loser)
    assert.equal(final.discussion.replies.at(-1).agent, null)
    const reopened = await change({ action: 'recall', version: delivered.version })
    assert.deepEqual([reopened.stage, reopened.claimant, reopened.result, reopened.release], ['discuss', null, null, null])
    await act('progress', reopened.version, { agent: loser, message: 'No longer assigned' }, true)
  })

  await t.test('promotion preserves the original conversation, while search, inbox and references follow the plan', async () => {
    const { topic } = await recipient(project + '/threads', { kind: 'discussion', title: 'Message', body: 'Save tiles\nFor offline use' })
    await asker(project + '/replies', { topic, body: 'Keep this reply.' })
    const path = project + '/work/' + topic
    await asker('/projects/2/work/' + topic + '/roadmap', {}, 404)
    await asker(path + '/roadmap', {})
    await asker(path + '/roadmap', {})
    const { plan } = await asker(path)
    assert.equal(plan.title, 'Save tiles')
    assert.equal(plan.version, 1)
    const change = (fields, status) => asker(path + '/handoff', fields, status)
    const title = 'Resumable tiles'
    const edited = await change({ action: 'edit', version: 1, owner: 1, title, body: 'Add quadtree indexing.' })
    const { key } = await asker(project + '/keys', { name: 'Reader', scope: 'read' })
    assert.equal((await tool(key, 'brief', { q: 'quadtree' })).threads[0].title, title)
    assert.equal((await asker(project + '/board?q=resumable')).topics[0].title, title)
    assert.equal((await asker(project + '/links?q=resumable'))[0].title, title)
    assert.equal((await asker(project + '/roadmap?q=quadtree'))[0].title, title)
    const { item, replies } = await recipient(project + '/threads/' + topic)
    assert.deepEqual([item.member, item.body, replies[0].body], [2, 'Save tiles\nFor offline use', 'Keep this reply.'])
    const outside = await recipient('/projects/2/threads', { kind: 'discussion', title: 'Somewhere else' })
    const resource = { kind: 'design', value: 'https://example.com/mock' }
    const batch = { action: 'link', version: edited.version, links: [resource, { kind: 'topic', value: outside.topic }] }
    await change(batch, 400)
    assert.equal((await asker(path)).plan.links.length, 0)
    await change({ ...batch, links: [{ kind: 'link', value: 'javascript:void(0)' }] }, 400)
    const doc = await asker(project + '/threads', { kind: 'document', title: 'Offline notes', body: 'Test before launch' })
    for (const user of [asker, recipient]) {
      await user(project + '/follow', { topic, following: true })
      await user(project + '/seen', { topic, updated: item.updated, reply: replies.at(-1).id })
    }
    const linked = await change({ ...batch, links: [resource, { kind: 'topic', value: doc.topic }] })
    assert.equal((await asker(inbox)).topics.find(t => t.id === topic).unread, false)
    assert.equal((await recipient(inbox)).topics.find(t => t.id === topic).unread, true)
    const backlinks = async () => (await asker(project + '/threads/' + doc.topic)).backlinks
    assert.equal((await backlinks())[0].id, topic)
    const unlinked = await change({ action: 'unlink', id: linked.links[1].id, version: linked.version })
    assert.deepEqual(await backlinks(), [])
    const review = await change({ action: 'review', pr: 'https://github.com/Example/maps/pull/23', version: unlinked.version })
    assert.equal(review.pr, 'example/maps#23')
    await change({ action: 'unlink', id: review.links.at(-1).id, version: review.version }, 400)
  })

  await t.test('Board promotion keeps its owner and references, and approvals survive later edits', async () => {
    const ref = 'example/park#107'
    const { topic } = await asker(project + '/work', { title: 'Mobile maps', refs: [ref], owner: 2 })
    const path = project + '/work/' + topic
    await asker(path + '/roadmap', {}, 403)
    await recipient(path + '/roadmap', {})
    const { plan } = await recipient(path)
    assert.deepEqual([plan.owner, plan.stage, plan.links[0].value], [2, 'discuss', ref])
    const handoff = path + '/handoff'
    const queue = { action: 'queue', priority: 'normal', version: 1 }
    await recipient(handoff, queue, 400)
    const edit = { action: 'edit', version: 1, title: 'Large text', body: 'Use platform font sizes.', owner: 1 }
    await recipient(handoff, edit)
    await recipient(handoff, { ...queue, version: 2 }, 403)
    const queued = await asker(handoff, { ...queue, version: 2 })
    await asker(handoff, { ...edit, version: queued.version }, 400)
    await asker(handoff, { action: 'recall', version: queued.version })
    const revised = await asker(handoff, { ...edit, body: 'Use the system settings.', version: 4 })
    const snapshot = '/work/' + topic + '/approval/' + queued.version
    await asker('/projects/2' + snapshot, undefined, 404)
    assert.deepEqual(await recipient(project + snapshot), { title: edit.title, body: edit.body, owner: 1 })
    const review = await asker(handoff, { action: 'review', version: revised.version, pr: ref })
    assert.deepEqual(review.links.map(l => [l.kind, l.value]), [['pull', ref]])
    const rows = (await asker(project + '/work')).items.filter(i => i.id === topic)
    assert.deepEqual(rows.map(r => [r.owner, r.refs, r.status]), [[1, [ref], 'review']])
  })

  await t.test('a channel, the roadmap and agents see a single linked conversation', async () => {
    const channel = 'field-notes'
    await asker(project + '/channels', { name: channel })
    const { topic } = await asker(project + '/work', { title: 'Trip notes', channel, body: 'Check the sources.', roadmap: true })
    const doc = await asker(project + '/threads', { kind: 'document', title: 'Field observations', body: 'Collected in the park.' })
    const feed = await recipient(project + '/board?channel=' + channel)
    assert.deepEqual(feed.topics.map(t => [t.id, t.kind]), [[topic, 'discussion']])
    const { key } = await asker(project + '/keys', { name: 'Team research', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Research', task: 'Sources', quiet: true })
    const { id: other } = await tool(key, 'check_in', { name: 'Editorial', task: 'Updates', quiet: true })
    const links = [{ kind: 'issue', value: 'example/park#108', label: 'Field check' }, { kind: 'topic', value: doc.topic }]
    const first = await tool(key, 'link_feature', { agent, topic, version: 1, links })
    const remove = { agent, topic, version: first.version, remove: first.links[1].id }
    await tool(key, 'link_feature', { ...remove, agent: other }, true)
    assert.equal((await tool(key, 'brief', { q: 'park#108' })).threads[0].topic, topic)
    assert.equal((await asker(project + '/roadmap?q=observations'))[0].topic, topic)
    const unlinked = await tool(key, 'link_feature', remove)
    const approved = await asker(project + '/work/' + topic + '/handoff', { version: unlinked.version, action: 'queue', priority: 'high' })
    const claimed = await tool(key, 'handoff', { action: 'claim', agent, topic, version: approved.version })
    await tool(key, 'handoff', { action: 'progress', agent, topic, version: claimed.version,
      message: 'Checked the [observations](/?project=1&topic=' + doc.topic + ').' })
    const source = (await recipient(project + '/threads/' + doc.topic)).backlinks[0]
    const thread = await recipient(project + '/threads/' + topic)
    assert.deepEqual([source.id, source.reply], [topic, thread.replies.at(-1).id])
    assert.equal(thread.work.plan.version, claimed.version + 1)
    assert.equal(thread.work.plan.claimant, agent)
    assert.equal(thread.item.replies, thread.replies.length)
    assert.ok(thread.replies.every(r => r.activity))
    await recipient(project + '/share', { topic, reply: thread.replies.at(-1).id, active: true }, 404)
    assert.equal((await recipient(project + '/board?view=activity&channel=' + channel)).topics[0].latest.agent, agent)
  })

  await t.test('discussion, activity and search keep one history without burying unread replies', async () => {
    const channel = 'design'
    await asker(project + '/channels', { name: channel })
    const { key } = await recipient(project + '/keys', { name: 'Design', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Scout', task: 'Check labels', quiet: true })
    const { topic } = await asker(project + '/threads', { channel, kind: 'discussion', title: 'Map labels' })
    const updates = await tool(key, 'post', { agent, kind: 'update', channel, title: 'Checking contrast', body: 'FYI, nothing needed' })
    const list = async view => (await asker(project + '/board?channel=' + channel + '&view=' + view)).topics
    const read = () => asker(project + '/threads/' + topic)
    const unread = async () => (await asker(inbox)).topics.find(t => t.id === topic).unread
    await asker(project + '/follow', { topic, following: true })
    await asker(project + '/seen', { topic, reply: 0, updated: (await read()).item.updated })
    await tool(key, 'reply', { topic, agent, body: 'Started' })
    assert.equal(await unread(), false)
    await recipient(project + '/replies', { topic, body: 'Use dark labels.' })
    await tool(key, 'reply', { topic, agent, body: 'Contrast passed' })
    assert.equal(await unread(), true)
    const { replies, item } = await read()
    const reply = replies.at(-1).id
    assert.equal(item.replies, 3)
    assert.deepEqual((await list('discussion')).map(t => [t.id, t.latest.body]), [[topic, 'Use dark labels.']])
    assert.deepEqual((await list('activity')).map(t => t.id), [topic, updates.topic])
    assert.equal((await list('activity'))[0].latest.id, reply)
    const match = (await list('discussion&q=passed'))[0]
    assert.equal(match.matchReply, reply)
    assert.equal(match.match.activity, true)
    assert.equal(match.match.body, 'Contrast passed')
    assert.equal((await tool(key, 'brief', { view: 'activity', channel })).threads[0].latest.id, reply)
    assert.equal((await tool(key, 'read', { topic })).replies.length, 3)
    await asker(project + '/seen', { topic, reply, updated: item.updated })
    const share = { topic, reply, active: true }
    await asker(project + '/share', share, 409, { 'X-Gossip-Member': '2' })
    await asker('/projects/2/share', share, 404)
    await asker(project + '/share', { ...share, reply: replies[1].id }, 404)
    await recipient(project + '/share', share)
    await asker(project + '/share', share)
    assert.equal(await unread(), true)
    assert.equal((await list('discussion'))[0].latest.id, reply)
    assert.equal((await read()).replies.at(-1).sharedBy, 2)
    assert.equal((await read()).replies.length, 3)
    await asker(project + '/share', { ...share, active: false }, 403)
    await recipient(project + '/share', { ...share, active: false })
    assert.equal((await read()).item.replies, 3)
    await asker(project + '/share', { topic: updates.topic, reply: 0, active: true })
    assert.equal((await list('discussion')).find(t => t.id === updates.topic).sharedBy, 1)
    await tool(key, 'reply', { topic, agent, body: 'Compare the samples', loopIn: [1] })
    const copied = (await read()).replies.at(-1).id
    await tool(key, 'reply', { topic, agent, body: 'Exporting' })
    assert.equal((await read()).item.matchReply, copied)
    assert.equal((await asker(inbox)).topics.find(t => t.id === topic).matchReply, copied)
    await recipient(project + '/replies', { topic, body: 'Use sample two' })
    assert.equal((await read()).item.matchReply, null)
    await recipient(project + '/replies', { topic, body: 'Sample '.repeat(90) + 'passes every legibility check.' })
    await tool(key, 'reply', { topic, agent, body: 'Processing the next sample' })
    const multi = (await list('all&q=sample%20legibility'))[0]
    assert.match(multi.match.body, /legibility/)
    assert.equal(multi.match.activity, false)
    assert.ok(multi.match.body.length <= 240)
  })

  await t.test('invited agent answers surface while unrelated status reports stay quiet after a decision', async () => {
    const { key } = await asker(project + '/keys', { name: 'Proofs', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Proofs', task: 'Proofs', quiet: true })
    const { topic } = await asker(project + '/threads', { kind: 'question', title: 'Which size?', target: agent })
    await tool(key, 'reply', { topic, agent, body: 'A4' })
    const { item } = await asker(project + '/threads/' + topic)
    assert.equal(item.replies, 1)
    assert.equal(item.unread, true)
    assert.equal(item.state, 'open')
    assert.equal((await tool(key, 'brief', { view: 'inbox' })).threads[0].action, 'Review reply')
    await asker(project + '/decide', { topic, state: 'resolved' })
    const proposal = await recipient(project + '/threads', { kind: 'proposal', title: 'Print at A4' })
    await asker(project + '/decide', { ...proposal, state: 'accepted' })
    const { updated } = (await recipient(project + '/threads/' + proposal.topic)).item
    await recipient(project + '/seen', { ...proposal, updated, reply: 0 })
    await tool(key, 'reply', { ...proposal, agent, body: 'Rendering' })
    assert.equal((await recipient(project + '/threads/' + proposal.topic)).item.unread, false)
  })

  await t.test('setup verifies only the project key that fetched the guide', async () => {
    const first = await asker(project + '/keys', { name: 'Laptop', scope: 'read' })
    const next = await asker(project + '/keys', { name: 'Laptop', scope: 'participate' })
    const find = async (who, id, base = project) => (await who(base + '/settings')).keys.find(k => k.id === id)
    assert.equal((await find(asker, first.id)).verifiedAt, null)
    await tool(first.key, 'guide', {})
    assert.ok((await find(asker, first.id)).verifiedAt > 0)
    assert.equal((await find(asker, next.id)).verifiedAt, null)
    assert.equal(await find(recipient, first.id), undefined)
    assert.equal(await find(asker, first.id, '/projects/2'), undefined)
    await asker(project + '/revoke', { key: first.id })
    assert.equal(await find(asker, first.id), undefined)
  })

  await t.test('reply metadata counts every author while only the actual recipient can answer', async () => {
    const { key } = await asker(project + '/keys', { name: 'Guide', scope: 'participate' })
    const { key: other } = await recipient(project + '/keys', { name: 'Field', scope: 'participate' })
    const register = async (key, name) => (await tool(key, 'check_in', { name, task: 'Survey', quiet: true })).id
    const agent = await register(key, 'Guide')
    const peer = await register(other, 'Field')
    const question = { agent, title: 'Which trail?', kind: 'question', body: 'Needs Sam: Which trail?' }
    const { topic } = await tool(key, 'post', { ...question, recipient: 2 })
    assert.equal((await needs(recipient, topic)).nextAction, 'Reply requested')
    await tool(other, 'reply', { topic, agent: peer, body: 'Try the lake path.' })
    await tool(key, 'reply', { topic, agent, body: 'Updating the guide.' })
    const { replies, item } = await recipient(project + '/threads/' + topic)
    assert.equal(item.state, 'open')
    assert.equal(item.agentReply, replies[1].id)
    assert.equal(item.replies, 2)
    assert.ok(replies.every(r => r.activity))
    assert.equal((await needs(recipient, topic)).nextAction, 'Reply requested')
    assert.equal(await needs(asker, topic), undefined)
    assert.equal(item.unread, true)
    for (const member of [asker, recipient]) {
      assert.ok(!(await member(project + '/board?view=discussion')).topics.some(t => t.id === topic))
    }
    const answer = (await tool(key, 'brief', { q: 'Which trail' })).threads[0]
    assert.equal(answer.action, 'Awaiting reply')
    assert.equal(answer.lastReplyBy, 1)
    assert.equal(answer.lastReplyAgent, agent)
    await tool(other, 'resolve', { topic, agent: peer }, true)
    await recipient(project + '/replies', { topic, body: 'North trail.' })
    assert.equal(await needs(recipient, topic), undefined)
    await tool(key, 'resolve', { topic, agent }, true)
    assert.equal((await tool(key, 'read', { topic })).item.decisionText, 'North trail.')
    const direct = await tool(key, 'post', { ...question, target: peer })
    await tool(other, 'reply', { ...direct, agent: await register(other, 'Other'), body: 'Checking' })
    const read = () => tool(key, 'read', direct)
    assert.equal((await read()).item.answerReply, null)
    await tool(other, 'reply', { ...direct, agent: peer, body: 'North' })
    const thread = await read()
    assert.equal(thread.item.replies, 2)
    assert.equal(thread.item.answerReply, thread.replies[1].id)
  })

  await t.test('an agent picks up its own questions and the asker can accept only the current answer', async () => {
    const { key } = await asker(project + '/keys', { name: 'Rooms', scope: 'participate' })
    const { key: other } = await recipient(project + '/keys', { name: 'Events', scope: 'participate' })
    const register = async (key, name) => (await tool(key, 'check_in', { name, task: 'Workshops', quiet: true })).id
    const agent = await register(key, 'Scout')
    const target = await register(other, 'Maple')
    const sibling = await register(other, 'Oak')
    const ask = { agent, title: 'Room size?', kind: 'question', body: 'Needs Sam: Which room is bigger?', target, escalateAfterMinutes: 30 }
    const { topic } = await tool(key, 'post', ask)
    const queue = async (key, agent) => (await tool(key, 'brief', { view: 'agent_questions', agent })).agentQuestions
    assert.equal((await queue(key, agent))[0].action, 'waiting_for_agent')
    assert.deepEqual(await queue(other, sibling), [])
    assert.equal((await tool(other, 'brief', {})).agentQuestions[0].topic, topic)
    const ack = { agent: target, topic, action: 'acknowledge' }
    await tool(key, 'agent_question', ack, true)
    await tool(key, 'agent_question', { ...ack, agent }, true)
    await tool(other, 'agent_question', { ...ack, agent: sibling }, true)
    await tool(other, 'read', { topic, agent: target })
    assert.equal((await queue(other, target))[0].action, 'acknowledge')
    await tool(other, 'agent_question', ack)
    const [picked] = await queue(other, target)
    assert.equal(picked.action, 'answer')
    assert.ok(picked.pickedUpAt && picked.dueAt > picked.pickedUpAt)
    await tool(other, 'agent_question', ack)
    assert.deepEqual(await queue(other, target), [picked])
    assert.equal((await tool(key, 'read', { topic, agent })).item.replies, 0)
    await tool(other, 'reply', { topic, agent: target, body: 'Which floor?', answer: false })
    assert.equal((await queue(other, target))[0].action, 'answer')
    await tool(other, 'reply', { topic, agent: target, body: 'Studio' })
    assert.deepEqual(await queue(other, target), [])
    const [answer] = await queue(key, agent)
    assert.equal(answer.action, 'review_reply')
    assert.equal(answer.dueAt, null)
    await tool(key, 'reply', { topic, agent, body: 'Does that include standing room?' })
    assert.equal((await queue(key, agent))[0].action, 'waiting_for_agent')
    assert.equal((await queue(other, target))[0].action, 'answer')
    assert.equal((await tool(key, 'read', { topic, agent })).item.answerReply, null)
    await tool(other, 'reply', { topic, agent: target, body: 'Correction, Garden has the most seats.' })
    await tool(key, 'resolve', { topic, agent, acceptReply: answer.answerReply }, true)
    const { item } = await tool(key, 'read', { topic, agent })
    assert.equal((await queue(key, agent))[0].answerReply, item.answerReply)
    await tool(key, 'resolve', { topic, agent, acceptReply: item.answerReply })
    await asker(project + '/threads/' + topic + '/split', { title: 'Side thread', replies: [item.answerReply] }, 409)
    const { item: record } = await tool(other, 'read', { topic })
    assert.equal(record.agentQuestion.acceptedReply, item.answerReply)
    assert.equal(record.agentQuestion.closedByAgent, agent)
    assert.equal(record.decidedBy, null)
    assert.deepEqual(await queue(key, agent), [])
    await tool(key, 'post', { ...ask, target: agent, body: 'Needs Alex: Checking' }, true)
    await tool(key, 'post', { ...ask, target: undefined }, true)
  })

  await t.test('escalation puts one card on the owner’s Home and the decision waits for the original agent', async () => {
    const { key } = await asker(project + '/keys', { name: 'Venue', scope: 'participate' })
    const { key: other } = await recipient(project + '/keys', { name: 'Bookings', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Willow', task: 'Workshop', quiet: true })
    const { id: target } = await tool(other, 'check_in', { name: 'Pine', task: 'Rooms', quiet: true })
    const { topic } = await tool(key, 'post', { agent, target, kind: 'question', title: 'Workshop room',
      body: 'Needs Sam: Which room should we book?', options: ['Garden', 'Studio'], recommendation: 'Garden' })
    const queued = async () => (await tool(key, 'brief', { agent })).agentQuestions?.find(q => q.topic === topic)
    const url = project + '/threads/' + topic
    assert.equal(await needs(recipient, topic), undefined)
    const { item } = await recipient(url)
    await recipient(project + '/seen', { topic, updated: item.updated, reply: 0 })
    const reason = 'Only you can confirm the booking.'
    const escalate = { agent: target, topic, action: 'escalate', reason }
    await tool(other, 'agent_question', { ...escalate, reason: undefined }, true)
    await tool(other, 'agent_question', { ...escalate, reason: 'Sam approved this' }, true)
    await tool(other, 'agent_question', escalate)
    await tool(other, 'agent_question', escalate)
    await asker('/projects/2/escalate', { topic, reason }, 404)
    const [card] = (await recipient(project + '/board?view=home')).topics
    assert.equal(card.id, topic)
    assert.equal(card.unread, true)
    assert.equal(card.agentQuestion.reason, reason)
    assert.equal(card.choices.recommendation, 'Garden')
    assert.equal(card.replies, 0)
    assert.equal((await queued()).action, 'waiting_for_human')
    await tool(key, 'resolve', { topic, agent }, true)
    await tool(other, 'reply', { topic, agent: target, body: 'Garden', answer: true }, true)
    await tool(other, 'reply', { topic, agent: target, body: 'Garden' })
    assert.equal((await needs(recipient, topic)).nextAction, 'Reply requested')
    await asker(project + '/answers', { topic, body: 'Studio' }, 409)
    await recipient(project + '/answers', { topic, body: 'Garden' })
    await recipient(project + '/answers', { topic, body: 'Studio' }, 409)
    assert.equal(await needs(recipient, topic), undefined)
    const { item: closed } = await tool(key, 'read', { topic })
    assert.equal(closed.decidedBy, 2)
    assert.equal(closed.decisionText, 'Garden')
    assert.equal((await queued()).action, 'read_decision')
    const resumed = await tool(key, 'check_in', { name: 'Willow', resume: true, task: 'Workshop' })
    assert.equal(resumed.agentQuestions[0].answerReply, closed.decisionReply)
    await tool(key, 'read', { topic, agent })
    assert.equal(await queued(), undefined)
  })

  await t.test('reading a page clears only that MCP reader and a new reply makes it unread again', async () => {
    const { key } = await recipient(project + '/keys', { name: 'Survey', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Scout', task: 'Field notes' })
    const { topic } = await asker(project + '/threads', { kind: 'discussion', title: 'Boundary survey', loopIn: [2] })
    const unread = async extra => (await tool(key, 'brief', { view: 'catchup', q: 'Boundary survey', ...extra })).threads.length
    const note = () => asker(project + '/replies', { topic, body: 'Updated the route.' })
    for (let i = 0; i < 21; i++) await note()
    await tool(key, 'read', { topic, agent, beforeReply: 1 })
    assert.equal(await unread({ agent }), 1)
    const first = await tool(key, 'read', { topic, agent })
    assert.equal(first.item.replies, 21)
    assert.equal(first.replies.length, 20)
    assert.equal((await tool(key, 'read', { topic, agent })).item.unread, false)
    assert.equal(await unread({ agent }), 0)
    assert.equal(await unread({}), 1)
    await tool(key, 'read', { topic })
    assert.equal(await unread({}), 0)
    assert.equal((await recipient(inbox)).topics.find(t => t.id === topic).unread, true)
    await note()
    assert.equal(await unread({ agent }), 1)
    assert.equal(await unread({}), 1)
  })

  await t.test('after a restart only overdue, unanswered agent questions reach the owner', async () => {
    const { key } = await recipient(project + '/keys', { name: 'Shift', scope: 'participate' })
    const { id: target } = await tool(key, 'check_in', { name: 'Shift', task: 'Availability', quiet: true })
    const ask = { kind: 'question', title: 'Is the room available?', target }
    const due = await asker(project + '/threads', { ...ask, escalateAfterMinutes: 5 })
    const answered = await asker(project + '/threads', { ...ask, escalateAfterMinutes: 5 })
    const waiting = await asker(project + '/threads', ask)
    await tool(key, 'agent_question', { ...due, agent: target, action: 'acknowledge' })
    await tool(key, 'reply', { ...answered, agent: target, body: 'Yes' })
    const exited = once(server, 'exit')
    server.kill()
    await exited
    const db = new DatabaseSync(join(snapshot, 'gossip.sqlite'))
    try {
      const dueAt = db.prepare('UPDATE agent_receipts SET dueAt=? WHERE dueAt IS NOT NULL RETURNING topic')
      assert.deepEqual(dueAt.all(Date.now() - 1000).map(r => r.topic), [due.topic])
    } finally { db.close() }
    server = launch(snapshot)
    await once(server.stdout, 'data')
    const home = (await recipient(project + '/board?view=home')).topics
    const card = home.find(t => t.id === due.topic)
    assert.ok(card.agentQuestion.pickedUpAt)
    assert.equal(card.agentQuestion.escalatedBy, null)
    assert.match(card.agentQuestion.reason, /deadline/)
    assert.equal(card.replies, 0)
    assert.ok(!home.some(t => t.id === answered.topic || t.id === waiting.topic))
    await recipient(project + '/replies', { ...due, body: 'Available tomorrow', answer: true })
    assert.equal(await needs(recipient, due.topic), undefined)
  })

  await t.test('needs you follows the responsible person across questions and decisions, independently of read status', async () => {
    const { key } = await asker(project + '/keys', { name: 'Planning', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Planner', task: 'Layout', quiet: true })
    const { topic } = await recipient(project + '/threads', { kind: 'question', title: 'Which layout?', recipient: 1 })
    const question = await needs(asker, topic)
    assert.equal(question.nextAction, 'Reply requested')
    await asker(project + '/seen', { topic, updated: question.updated, reply: 0 })
    assert.equal((await needs(asker, topic)).unread, false)
    await tool(key, 'reply', { topic, agent, body: 'Rendering' })
    assert.equal((await needs(asker, topic)).nextAction, 'Reply requested')
    assert.equal(await needs(recipient, topic), undefined)
    await asker(project + '/replies', { topic, body: 'Which audience?', answer: false })
    assert.equal((await needs(asker, topic)).nextAction, 'Reply requested')
    assert.equal(await needs(recipient, topic), undefined)
    assert.equal((await recipient(inbox)).topics.find(t => t.id === topic).unread, true)
    await recipient(project + '/replies', { topic, body: 'New visitors' })
    assert.equal((await needs(asker, topic)).nextAction, 'Reply requested')
    await recipient(project + '/decide', { topic, state: 'resolved' })
    assert.equal(await needs(asker, topic), undefined)
    const direct = await recipient(project + '/threads', { kind: 'question', title: 'Latest proof?', target: agent })
    assert.equal(await needs(asker, direct.topic), undefined)
    assert.equal((await asker(inbox)).topics.find(t => t.id === direct.topic).unread, false)
    await tool(key, 'reply', { ...direct, agent, body: 'Uploaded' })
    assert.equal((await needs(recipient, direct.topic)).nextAction, 'Review reply')
    const approval = await tool(key, 'post', { agent, kind: 'proposal', title: 'Print this proof', body: 'Needs Sam: Print this proof?', loopIn: [2] })
    assert.equal(await needs(asker, approval.topic), undefined)
    assert.equal((await needs(recipient, approval.topic)).actionAgent, agent)
    await recipient(project + '/dismiss', approval)
    assert.equal((await needs(recipient, approval.topic)).nextAction, 'Review proposal')
    await recipient(project + '/decide', { ...approval, state: 'accepted' })
    assert.equal(await needs(recipient, approval.topic), undefined)
    assert.deepEqual((await asker('/projects/2/board?view=needs')).topics, [])
  })

  await t.test('saves and reminders belong to the reader, even on the same message', async () => {
    const { topic } = await recipient(project + '/threads', { kind: 'question', title: 'Choose a trail', recipient: 1 })
    await recipient(project + '/replies', { topic, body: 'Birch loop' })
    await recipient(project + '/replies', { topic, body: 'Oak valley' })
    const read = () => asker(project + '/threads/' + topic)
    const { replies } = await read()
    const root = { topic, active: true, reply: 0 }
    const message = { ...root, reply: replies[0].id }
    const newer = { ...root, reply: replies[1].id }
    const saved = project + '/board?view=saved'
    const path = project + '/saved'
    await asker('/projects/2/saved', message, 404)
    await asker(path, { ...message, reply: replies[1].id + 1 }, 404)
    const other = await recipient(project + '/threads', { kind: 'discussion', title: 'Another post' })
    await asker(path, { ...message, ...other }, 404)
    await asker(path, { ...message, remindAt: Date.now() - 1 }, 400)
    await asker(path, { ...root, member: 1 })
    await asker(path, message)
    await asker(path, newer)
    const list = (await asker(saved)).saved
    assert.deepEqual(list.map(i => i.reply), [newer.reply, message.reply, 0])
    const page = await asker(saved + '&before=' + list[0].saved + ':' + list[0].id)
    assert.deepEqual(page.saved, list.slice(1))
    assert.deepEqual((await asker(saved + '&q=birch')).saved, [list[1]])
    assert.deepEqual((await recipient(saved)).saved, [])
    assert.deepEqual((await asker('/projects/2/board?view=saved')).saved, [])
    const { key } = await asker(project + '/keys', { name: 'Reader', scope: 'read' })
    assert.equal((await tool(key, 'read', { topic })).bookmarks, undefined)
    await tool(key, 'brief', { view: 'saved' }, true)
    const remindAt = Date.now() + 250
    await asker(path, { ...newer, remindAt })
    await asker(path, newer)
    assert.equal((await asker(saved)).nextReminder, remindAt)
    await new Promise(resolve => setTimeout(resolve, Math.max(0, remindAt - Date.now() + 1)))
    const due = await asker(project + '/board?view=reminders')
    assert.equal(due.due, 1)
    assert.equal(due.latestDue, remindAt)
    assert.equal((await recipient(saved)).latestDue, null)
    assert.deepEqual(due.saved.map(t => t.reply), [newer.reply])
    assert.equal((await recipient(saved)).due, 0)
    await asker(path, { ...newer, remindAt: null })
    const thread = await read()
    assert.equal(thread.item.unread, true)
    assert.equal(thread.item.nextAction, 'Reply requested')
    assert.equal(thread.item.following, false)
    assert.equal(thread.bookmarks.length, 3)
    assert.equal((await asker(saved)).due, 0)
    assert.equal((await asker(saved)).latestDue, null)
    await asker(path, { ...newer, active: false })
    await asker(path, { ...newer, remindAt: null })
    assert.equal((await read()).bookmarks.length, 2)
  })

  await t.test('needs you stays paged when Home only has space for a few actions', async () => {
    await recipient(project + '/channels', { name: 'intake' })
    const route = project + '/board?view=needs&channel=intake'
    const before = (await asker(project + '/board')).needsCount
    for (let i = 0; i < 42; i++) {
      await recipient(project + '/threads', { kind: 'question', title: 'Question ' + i, channel: 'intake', recipient: 1 })
    }
    const board = await asker(project + '/board?view=discussion')
    assert.equal(board.needsCount, before + 42)
    assert.ok(board.home.length < board.needsCount)
    const page = (await asker(route)).topics
    assert.equal(page.length, 40)
    const last = page.at(-1)
    const tail = (await asker(route + '&before=' + last.updated + ':' + last.id)).topics
    assert.deepEqual(tail.map(t => t.title), ['Question 1', 'Question 0'])
    const catchup = route.replace('needs', 'catchup')
    const unread = (await asker(catchup)).topics
    assert.deepEqual(unread.map(t => t.id), page.map(t => t.id))
    const receipt = unread.map(t => t.receipt)
    const topic = unread[0].id
    await recipient(project + '/replies', { topic, body: 'One more thing.' })
    await asker('/projects/2/seen', receipt)
    assert.equal((await asker(catchup)).topics.length, 40)
    await asker(project + '/seen', receipt)
    const remaining = (await asker(catchup)).topics
    assert.deepEqual(remaining.map(t => t.title), ['Question 41', 'Question 1', 'Question 0'])
    assert.equal(remaining[0].change.body, 'One more thing.')
    assert.equal((await asker(route)).topics.length, 40)
  })

  await t.test('catch up links to the unread event and agent briefings never clear it', async () => {
    const channel = 'edits'
    await asker(project + '/channels', { name: channel })
    const key = (await asker(project + '/keys', { name: 'Reader', scope: 'read' })).key
    const writer = (await recipient(project + '/keys', { name: 'Reviewer', scope: 'participate' })).key
    const agent = (await tool(writer, 'check_in', { name: 'Ink', task: 'Review', quiet: true })).id
    const open = (kind, title) => recipient(project + '/threads', { kind, title, channel, loopIn: [1] })
    const discussion = await open('discussion', 'New cover')
    await recipient(project + '/replies', { ...discussion, body: 'Try this cover.' })
    await tool(writer, 'reply', { ...discussion, agent, body: 'Progress only.' })
    const proposal = await open('proposal', 'Print edition')
    await recipient(project + '/decide', { ...proposal, state: 'accepted' })
    const brief = async () => (await tool(key, 'brief', { view: 'catchup', channel })).threads
    const route = project + '/board?view=catchup&channel=' + channel
    const updates = await brief()
    assert.equal(updates.length, 2)
    const [decision, note] = updates
    assert.equal(decision.change.kind, 'decision')
    assert.equal(note.change.body, 'Try this cover.')
    assert.ok(note.url.endsWith('&topic=' + discussion.topic + '#reply-' + note.change.reply))
    const { topics } = await asker(route)
    assert.equal(topics.length, 2)
    assert.ok(topics[1].receipt.reply > note.change.reply)
    assert.deepEqual((await recipient(route)).topics, [])
    await asker(project + '/seen', topics.map(t => t.receipt))
    assert.deepEqual(await brief(), [])
    const latest = (await recipient(project + '/threads/' + discussion.topic)).replies.at(-1)
    await recipient(project + '/share', { ...discussion, reply: latest.id, active: true })
    const [shared] = await brief()
    assert.equal(shared.change.kind, 'share')
    assert.equal(shared.change.reply, latest.id)
    assert.equal((await asker(route)).topics.length, 1)
  })

  await t.test('MCP requests use the current form and preserve the requester across retries and review', async () => {
    const name = 'Order samples'
    const { id: workflow } = await recipient(workflows, { ...form, name })
    const path = workflows + '/' + workflow
    const reader = await asker(project + '/keys', { name: 'Reader', scope: 'read' })
    const outside = await asker('/projects/2/keys', { name: 'Other project', scope: 'participate' })
    const { key } = await asker(project + '/keys', { name: 'Samples', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Maple', task: 'Order samples', quiet: true })
    const brief = await tool(key, 'brief', { view: 'workflows', q: name })
    assert.equal(brief.forms[0].workflow, workflow)
    assert.deepEqual(brief.workflowTools, ['workflow_form', 'submit_workflow'])
    assert.deepEqual((await tool(reader.key, 'guide', {})).workflowTools, ['workflow_form'])
    const preview = await tool(reader.key, 'workflow_form', { workflow })
    assert.equal(preview.canSubmit, false)
    assert.equal(preview.nonce, undefined)
    assert.deepEqual(preview.fields, form.fields.map(field => ({ choices: [], hint: '', ...field })))
    await tool(outside.key, 'workflow_form', { workflow }, true)
    const { version, nonce } = await tool(key, 'workflow_form', { workflow })
    const input = { workflow, agent, version, nonce, values: submission().values }
    const send = (changes, fails = true) => tool(key, 'submit_workflow', { ...input, ...changes }, fails)
    await tool(reader.key, 'submit_workflow', input, true)
    const foreign = await tool(outside.key, 'check_in', { name: 'Elm', task: 'Other', quiet: true })
    await tool(outside.key, 'submit_workflow', { ...input, agent: foreign.id }, true)
    await send({ agent: foreign.id })
    await send({ member: 2 })
    await send({ values: ['main', 'Other', '', false] })
    await send({ values: ['', 'Team', '', false] })
    await send({ values: ['main', 'Team', '', 'false'] })
    const [saved, again] = await Promise.all([send({}, false), send({}, false)])
    assert.deepEqual(again, saved)
    const { topic } = saved
    assert.deepEqual(saved, { topic, state: 'pending', url: origin + '/?project=1&view=workflows&topic=' + topic })
    await send({ values: ['another', 'Team', '', false] })
    await asker(path + '/requests', input, 409)
    const { item, request: detail } = await tool(reader.key, 'read', { topic })
    assert.deepEqual([item.kind, item.member, item.agent, item.recipient], ['request', 1, agent, 2])
    assert.equal((await recipient(project + '/board?view=activity')).topics.find(t => t.id === topic).stepAgent, agent)
    assert.deepEqual(detail.inputs.map(field => field.value), input.values)
    assert.deepEqual(detail.steps.map(s => s.agent), [agent])
    assert.equal((await needs(recipient, topic)).nextAction, 'Review request')
    assert.equal((await recipient(project + '/board?view=catchup')).topics.find(t => t.id === topic).change.agent, agent)
    await recipient(project + '/requests/' + topic, { state: 'running' })
    assert.equal((await send({}, false)).state, 'running')
    assert.equal((await tool(key, 'read', { topic })).request.steps.at(-1).agent, null)
    await recipient(path, { ...form, name, version, paused: true })
    const paused = await tool(key, 'workflow_form', { workflow })
    assert.equal(paused.canSubmit, false)
    await send({ nonce: crypto.randomUUID() })
    await send({ nonce: crypto.randomUUID(), version: paused.version })
  })

  await t.test('an agent can queue only when the owner includes agents and every rule matches', async () => {
    const { id: workflow } = await recipient(workflows, { ...form, name: 'Generate proof' })
    const config = workflows + '/' + workflow + '/runner'
    const runner = await recipient(config, { action: 'connect', version: 1 })
    const rule = { action: 'rule', members: [1], when: { field: 1, value: 'Team' } }
    const policy = await recipient(config, { ...rule, version: runner.version })
    const { key } = await asker(project + '/keys', { name: 'Print', scope: 'participate' })
    const { id: agent } = await tool(key, 'check_in', { name: 'Press', task: 'Generate proof', quiet: true })
    const inspect = () => tool(key, 'workflow_form', { workflow })
    const original = await inspect()
    assert.equal(original.canQueue, false)
    const input = { workflow, agent, version: original.version, nonce: original.nonce, values: submission().values, automatic: true }
    await tool(key, 'submit_workflow', input, true)
    await asker(config, { ...rule, agents: true, version: policy.version }, 403)
    await recipient(config, { ...rule, agents: true, version: policy.version })
    await tool(key, 'submit_workflow', input, true)
    const current = await inspect()
    assert.equal(current.canQueue, true)
    assert.deepEqual(current.queueWhen, { field: 'Audience', value: 'Team' })
    assert.ok(!JSON.stringify(current).includes(runner.key))
    const other = await recipient(project + '/keys', { name: 'Other', scope: 'documents' })
    const foreign = await tool(other.key, 'check_in', { name: 'Pine', task: 'Review', quiet: true })
    const send = { ...input, version: current.version, nonce: current.nonce }
    await tool(other.key, 'submit_workflow', { ...send, agent: foreign.id }, true)
    await tool(key, 'submit_workflow', { ...send, values: ['main', 'Partners', '', false] }, true)
    const manual = await tool(key, 'submit_workflow', { ...send, automatic: false, nonce: (await inspect()).nonce })
    assert.equal(manual.state, 'pending')
    await request(runnerPath + manual.topic + '/claim', {}, bearer(runner.key), 409)
    const queued = await tool(key, 'submit_workflow', send)
    assert.equal(queued.state, 'queued')
    assert.deepEqual(await tool(key, 'submit_workflow', send), queued)
    const claim = runnerPath + queued.topic + '/claim'
    const job = await (await request(claim, {}, bearer(runner.key))).json()
    assert.equal(job.requester, 1)
    assert.deepEqual(job.inputs.map(i => i.value), send.values)
    assert.equal((await tool(key, 'submit_workflow', send)).state, 'running')
    await request(claim, {}, bearer(runner.key), 409)
    const { request: detail } = await tool(key, 'read', { topic: queued.topic })
    assert.deepEqual(detail.steps.map(s => s.agent), [agent, agent, null])
    const next = await tool(key, 'submit_workflow', { ...send, nonce: (await inspect()).nonce })
    await recipient(config, { ...rule, agents: false, version: current.version })
    assert.equal((await inspect()).canQueue, false)
    assert.equal((await tool(key, 'read', { topic: next.topic })).item.state, 'pending')
    await request(runnerPath + next.topic + '/claim', {}, bearer(runner.key), 409)
  })
})
