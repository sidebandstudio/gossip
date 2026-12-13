import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { backup, DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { excerpt } from '../server/excerpt.ts'

test('search keeps matches crossing the excerpt boundary after Unicode case expansion', () => {
  const text = 'İ test' + 'x'.repeat(3992) + 'test'
  const first = excerpt(text, 'test', 0)
  assert.equal(first.nextOffset, 3998)
  assert.equal(excerpt(text, 'test', first.nextOffset).match, 3998)
})

test('a private workspace', { timeout: 20000 }, async t => {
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
    const cookie = res.headers.get('set-cookie').split(';')[0]
    return async (path, body, status, headers) => (await request('/api' + path, body, { cookie, ...headers }, status)).json()
  }
  const asker = await joinTeam('Alex', setup)
  const { invite } = await asker('/invite', {})
  const recipient = await joinTeam('Sam', invite)
  const project = '/projects/1'
  const inbox = project + '/board?view=inbox'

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

  await t.test('a reply asks for review and only the asker resolves it', async () => {
    const { topic } = await asker(project + '/threads', { kind: 'question', title: 'Ready?', recipient: 2 })
    const question = (await recipient(inbox)).topics[0]
    assert.equal(question.unread, true)
    assert.deepEqual((await recipient(project + '/board')).home, [{ topic, title: 'Ready?', action: 'Reply requested', unread: true }])
    await recipient(project + '/replies', { topic, body: 'Which version?' })
    const { item, replies } = await asker(project + '/threads/' + topic)
    assert.equal(item.state, 'open')
    assert.deepEqual((await recipient(project + '/board')).home, [])
    assert.equal((await asker(project + '/board')).home[0].action, 'Review reply')
    assert.equal((await asker(inbox)).unreadInbox, 1)
    await asker(project + '/seen', { topic, updated: question.updated, reply: 0 })
    assert.equal((await asker(inbox)).unreadInbox, 1)
    await asker(project + '/seen', { topic, updated: item.updated, reply: replies[0].id })
    assert.equal((await asker(inbox)).unreadInbox, 0)
    const { key } = await asker(project + '/keys', { name: 'Reader', scope: 'read' })
    const res = await request('/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brief', arguments: { view: 'inbox' } }
    }, { authorization: 'Bearer ' + key, accept: 'application/json, text/event-stream' })
    const brief = JSON.parse((await res.json()).result.content[0].text)
    assert.equal(brief.threads[0].action, 'Review reply')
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
    await check(agent, 'blocked')
    const path = '/agents/' + agent + '/history'
    assert.deepEqual((await asker(project + path)).history.map(r => r.status), ['blocked', 'working'])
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
    assert.equal((await recipient(project + '/board')).pendingRequests, 1)
    assert.equal((await asker(project + '/board')).pendingRequests, 0)
    assert.equal((await recipient(project + '/board?view=workflows&requests=pending')).topics[0].id, topic)
    assert.equal((await asker(project + '/board?view=workflows&requests=mine')).topics.length, 1)
    assert.equal((await recipient(project + '/board?view=workflows&requests=review')).topics.length, 1)
    const links = '/links?forms=1&q=prepare%20preview'
    const match = { id, title: form.name, kind: 'workflow', channel: form.channel }
    const thread = { ...match, kind: 'request', id: topic }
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
    assert.deepEqual(brief.forms, [{ name: 'Prepare report', channel: 'general', owner: 2, url: origin + '/?project=1&view=workflows&form=' + id }])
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
    assert.equal((await recipient(project + '/board?view=workflows&q=sections')).topics[0].id, topic)
    const result = { jobId: job.jobId, state: 'completed', url: 'https://example.com/report', note: 'Report ready' }
    await request(finish, result, bearer(second.key), 404)
    await request(finish, { ...result, jobId: undefined }, bearer(key), 400)
    await request(finish, { ...result, jobId: '0'.repeat(64) }, bearer(key), 409)
    await request(finish, { ...result, url: 'https://user@example.com' }, bearer(key), 400)
    await request(finish, { ...result, state: 'pending' }, bearer(key), 400)
    await request(finish, result, bearer(key))
    await request(finish, result, bearer(key))
    await request(progress, { ...update, sequence: 3 }, bearer(key), 409)
    await request(finish, { ...result, note: 'Changed' }, bearer(key), 409)
    const history = (await asker(project + '/threads/' + topic)).request.steps
    assert.deepEqual(history.map(s => s.state), ['pending', 'queued', 'running', 'running', 'running', 'completed'])
    assert.deepEqual(history.map(s => s.member), [1, 2, null, null, null, null])
    assert.deepEqual(history.slice(3).map(s => s.note), [update.note, next.note, result.note])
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
    const snapshot = await mkdtemp(join(dir, 'restored-'))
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
})
