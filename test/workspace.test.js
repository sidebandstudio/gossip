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

  await t.test('roadmap keeps discussion, handoff and confirmed releases distinct', async () => {
    const api = project + '/roadmap'
    const draft = { title: 'Offline maps', body: 'Keep saved tiles after a restart.', owner: 1 }
    const { topic } = await asker(api, draft)
    const path = api + '/' + topic
    const get = async () => (await asker(api)).find(item => item.topic === topic)
    const change = async (fields, status = 200) => asker(path, { version: (await get()).version, ...fields }, status)
    const keyFor = async (user, scope) => (await user(project + '/keys', { name: 'Builder', scope })).key
    const key = await keyFor(asker, 'participate')
    const other = await keyFor(recipient, 'participate')
    const reader = await keyFor(asker, 'read')
    async function call(token, name, args, failed = false) {
      const res = await request('/mcp', {
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args }
      }, { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream' })
      const { result, error } = await res.json()
      assert.equal(!!(error || result?.isError), failed, JSON.stringify(result || error))
      return failed ? error?.message ?? result.content[0].text : JSON.parse(result.content[0].text)
    }
    const register = async token => (await call(token, 'check_in', { name: 'Atlas', task: 'Maps', quiet: true })).id
    const agent = await register(key)
    const second = await register(key)
    const foreign = await register(other)
    const act = async (action, extra = {}, failed = false) => call(key, 'handoff',
      { topic, agent, version: (await get()).version, action, ...extra }, failed)
    await recipient(project + '/replies', { topic, body: 'Please build this.' })
    assert.deepEqual(await call(reader, 'roadmap', {}), [])
    await act('claim', {}, true)
    await act('queue', {}, true)
    await change({ action: 'ship', release: 'v1' }, 400)
    await change({ action: 'review', pr: 'https://github.com/example/maps/issues/8' }, 400)
    await change({ action: 'link', link: { kind: 'design', value: 'javascript:void(0)' } }, 400)
    await change({ action: 'link', link: { kind: 'design', value: 'https://example.org/mock' } })
    const child = await recipient(project + '/work', { title: 'Cache tiles' })
    const outside = await recipient('/projects/2/threads', { title: 'Other', kind: 'discussion' })
    const link = value => ({ action: 'link', link: { kind: 'topic', value: String(value) } })
    await change(link(outside.topic), 400)
    await change(link(child.topic))
    assert.equal((await asker(project + '/threads/' + child.topic)).features[0].id, topic)
    await asker('/projects/2/roadmap/' + topic, { action: 'recall', version: 3 }, 404)
    const queued = await change({ action: 'queue', priority: 'high' })
    assert.equal(queued.approvedBy, 1)
    assert.equal((await call(reader, 'brief', {})).handoffs[0].topic, topic)
    assert.equal((await call(reader, 'roadmap', {}))[0].topic, topic)
    assert.deepEqual(await call(other, 'roadmap', {}), [])
    assert.equal((await call(reader, 'roadmap', { topic })).feature.links[1].label, 'Cache tiles')
    const claim = { topic, version: queued.version, agent, action: 'claim' }
    await call(other, 'handoff', { ...claim, agent: foreign }, true)
    await call(reader, 'handoff', claim, true)
    await change({ action: 'claim' }, 400)
    const pair = await Promise.all([agent, second].map(id => request('/mcp', {
      jsonrpc: '2.0', id: id, method: 'tools/call', params: { name: 'handoff', arguments: { ...claim, agent: id } }
    }, { authorization: 'Bearer ' + key, accept: 'application/json, text/event-stream' }).then(r => r.json())))
    assert.equal(pair.filter(r => r.result && !r.result.isError).length, 1)
    const winner = (await get()).agent
    await act('block', { agent: winner === agent ? second : agent, reason: 'no' }, true)
    assert.equal((await act('block', { agent: winner, reason: 'Need a tile limit' })).blocker, 'Need a tile limit')
    await act('resume', { agent: winner })
    await change({ action: 'recall', version: queued.version }, 409)
    await change({ action: 'recall' })
    await act('review', { agent: winner, pr: 'example/maps#8' }, true)
    await change({ action: 'queue', priority: 'normal' })
    await act('claim')
    const review = await act('review', { pr: 'https://github.com/example/maps/pull/8' })
    assert.equal(review.pr, 'example/maps#8')
    assert.equal(review.stage, 'review')
    await act('ship', {}, true)
    const shipped = await change({ action: 'ship', release: 'v1' })
    assert.equal(shipped.release, 'v1')
    assert.equal(shipped.stage, 'shipped')
    assert.deepEqual(await call(key, 'roadmap', {}), [])
    const thread = await call(reader, 'read', { topic })
    assert.equal(thread.replies[0].body, 'Please build this.')
    assert.equal(thread.replies.at(-2).agent, agent)
    assert.equal(thread.replies.at(-1).agent, null)
    const details = await call(key, 'roadmap', { topic })
    assert.deepEqual(details.history.slice(0, 2).map(e => [e.action,e.role,e.agent]), [
      ['ship','human',null], ['review','agent',agent]
    ])
    assert.equal(details.feature.links.find(l => l.value === 'example/maps#8').agent, agent)
    assert.equal(details.discussion.replies.at(-1).role, 'human')
    assert.equal(details.discussion.replies.at(-2).role, 'agent')
    assert.equal(details.feature.humanOwner.name, 'Alex')
    assert.equal(details.feature.agentName, 'Atlas')
    assert.equal(details.feature.canClaim, false)
    const history = await asker(path + '/history?before=' + shipped.version)
    assert.equal(history[0].action, 'review')
    assert.deepEqual(await asker('/projects/2/roadmap/' + topic + '/history'), [])
    const idea = { agent, title: 'Forecast tiles', body: 'Show precipitation on the map.', owner: 2,
      priority: 'high', stage: 'ready', role: 'human', links: [{ kind: 'design', value: 'https://example.org/tiles' }] }
    await call(reader, 'suggest_feature', idea, true)
    await call(other, 'suggest_feature', idea, true)
    const hinted = await call(key, 'suggest_feature', idea)
    assert.equal(hinted.stage, 'discuss')
    assert.equal(hinted.humanOwner.member, 1)
    assert.equal(hinted.priority, null)
    const proposed = hinted.topic
    const readFeature = () => call(reader, 'roadmap', { topic: proposed })
    const proposal = await readFeature()
    assert.equal(proposal.feature.creatorAgent, agent)
    assert.equal(proposal.history[0].role, 'agent')
    assert.equal(proposal.discussion.item.agent, agent)
    assert.equal(proposal.feature.links[0].role, 'agent')
    assert.equal((await call(reader, 'roadmap', { view: 'discuss', q: 'forecast' }))[0].topic, proposed)
    const batch = { topic: proposed, agent, version: hinted.version, links: [
      { kind: 'issue', value: 'example/maps#9' }, { kind: 'pull', value: 'https://github.com/Example/maps/pull/10', role: 'human' },
      { kind: 'topic', value: origin + '/?project=1&topic=' + child.topic }
    ] }
    await call(reader, 'link_feature', batch, true)
    await call(other, 'link_feature', { ...batch, agent: foreign }, true)
    await call(key, 'link_feature', { ...batch, links: [...batch.links, { kind: 'topic', value: String(outside.topic) }] }, true)
    assert.equal((await readFeature()).feature.links.length, 1, 'invalid batch rolls back all links')
    const added = await call(key, 'link_feature', batch)
    assert.equal(added.links.length, 4)
    assert.equal(added.links[2].url, 'https://github.com/example/maps/pull/10')
    assert.ok(added.links.every(l => l.role === 'agent' && l.member === 1 && l.agent === agent))
    assert.equal((await call(key, 'roadmap', { view: 'all', ref: 'example/maps#10' }))[0].topic, proposed)
    assert.equal((await call(key, 'link_feature', { ...batch, version: added.version })).version, added.version)
    const remove = { topic: proposed, version: added.version, agent, remove: added.links[0].id }
    await call(key, 'link_feature', { ...remove, agent: second }, true)
    const removed = await call(key, 'link_feature', remove)
    assert.equal(removed.links.length, 3)
    const human = await asker(api + '/' + proposed, { action: 'link', version: removed.version, agent, role: 'agent',
      link: { kind: 'design', value: 'https://example.org/sketch' } })
    assert.equal(human.links.at(-1).role, 'human')
    await call(key, 'link_feature', { ...remove, remove: human.links.at(-1).id, version: human.version }, true)
    const ready = await asker(api + '/' + proposed, { action: 'queue', version: human.version, priority: 'low' })
    const take = { agent, topic: proposed, version: ready.version }
    await call(key, 'link_feature', { ...take, links: batch.links }, true)
    const started = await call(key, 'handoff', { ...take, action: 'claim' })
    const progress = await call(key, 'handoff', { ...take, version: started.version, action: 'progress', message: 'Tile layer is ready.' })
    const during = { ...take, version: progress.version, links: [{ kind: 'pull', value: 'example/maps#12' }] }
    await call(key, 'link_feature', { ...during, agent: second }, true)
    const built = await call(key, 'link_feature', during)
    assert.equal(built.links.at(-1).value, 'example/maps#12')
    assert.equal((await readFeature()).history[1].action, 'progress')
    const review2 = await call(key, 'handoff', { ...take, version: built.version, action: 'review', pr: 'example/maps#12' })
    await call(key, 'link_feature', { ...take, version: review2.version, remove: built.links.at(-1).id }, true)
    assert.equal(review2.links.length, built.links.length, 'submitting the linked PR does not duplicate it')

    const handed = await asker(api, { title: 'Route notes', body: 'Add a note to a saved route.', owner: 1 })
    const route = api + '/' + handed.topic
    const lane = { topic: handed.topic, agent }
    assert.equal(await call(key, 'link_feature', { ...lane, version: 1, links: [{ kind: 'topic', value: 'abc' }] }, true),
      'Choose another thread in this project.')
    const numbered = await call(key, 'link_feature', { ...lane, version: 1, links: [{ kind: 'topic', value: child.topic }] })
    assert.equal(numbered.links[0].value, String(child.topic))
    const waiting = await asker(route, { action: 'queue', version: numbered.version, priority: 'high' })
    const mine = token => call(token, 'roadmap', {}).then(rows => rows.find(row => row.topic === handed.topic))
    assert.deepEqual((await call(key, 'brief', {})).handoffs.find(row => row.topic === handed.topic), await mine(key))
    assert.equal((await mine(key)).canClaim, true)
    assert.equal((await mine(reader)).canClaim, false)
    const later = await asker(api, { title: 'Route colours', body: 'Pick a colour for a route.', owner: 1 })
    await asker(api + '/' + later.topic, { action: 'queue', version: 1, priority: 'high' })
    const order = async () => (await call(key, 'roadmap', { view: 'ready' })).map(row => row.topic)
    assert.equal((await asker(route, { action: 'queue', version: waiting.version, priority: 'high' })).version, waiting.version)
    assert.deepEqual(await order(), [handed.topic, later.topic])
    const lowered = await recipient(route, { action: 'queue', version: waiting.version, priority: 'low' })
    assert.deepEqual(await order(), [later.topic, handed.topic])
    const raised = await asker(route, { action: 'queue', version: lowered.version, priority: 'high' })
    assert.deepEqual(await order(), [handed.topic, later.topic], 'a priority change keeps the place in the queue')
    assert.deepEqual([raised.queued, raised.approvedBy], [waiting.queued, 1])
    const taken = await call(key, 'handoff', { ...lane, version: raised.version, action: 'claim' })
    await asker(route, { action: 'queue', version: taken.version, priority: 'low' }, 400)
    const say = { ...lane, version: taken.version }
    assert.equal(await call(key, 'handoff', { ...say, action: 'progress' }, true), 'Pass message with what changed.')
    assert.equal(await call(key, 'handoff', { ...say, action: 'block', reason: ' ' }, true), 'Pass reason with what you need from a person.')
    await call(key, 'handoff', { ...say, agent: second, action: 'release', reason: 'Not mine.' }, true)
    const back = await call(key, 'handoff', { ...say, action: 'release', reason: 'Needs a Mac.' })
    assert.deepEqual([back.stage, back.agent, back.priority, back.approvedBy, back.canClaim], ['ready', null, 'high', 1, true])
    await call(key, 'handoff', { ...say, version: back.version, action: 'progress', message: 'Still here.' }, true)
    const retaken = await call(key, 'handoff', { ...lane, agent: second, version: back.version, action: 'claim' })
    assert.equal(retaken.agent, second)
    const focus = async user => (await user(project + '/board')).home.filter(row => row.topic === handed.topic).map(row => row.action)
    assert.deepEqual(await focus(asker), [])
    const stuck = await call(key, 'handoff', { ...lane, agent: second, version: retaken.version, action: 'block', reason: 'Need a key.' })
    assert.deepEqual(await focus(asker), ['Agent blocked'])
    assert.deepEqual(await focus(recipient), [])
    await call(key, 'handoff', { ...lane, agent: second, version: stuck.version, action: 'review', pr: 'example/maps#14' })
    assert.deepEqual(await focus(asker), ['Confirm release'])
    assert.equal((await call(key, 'roadmap', { topic: handed.topic })).history.find(e => e.action === 'release').detail,
      'Handed back to the queue: Needs a Mac.')
  })

  await t.test('promoting a discussion preserves authorship and connects work by exact GitHub reference', async () => {
    const api = project + '/roadmap'
    const { topic } = await recipient(project + '/threads', { title: 'Map cache', kind: 'discussion', body: 'First idea.' })
    await asker(project + '/replies', { topic, body: 'Keep this reply.' })
    await asker('/projects/2/roadmap/from-thread', { topic }, 400)
    await asker(api + '/from-thread', { topic })
    await asker(api + '/from-thread', { topic })
    const rows = (await asker(api)).filter(f => f.topic === topic)
    assert.equal(rows.length, 1)
    const path = api + '/' + topic
    const draft = await asker(path, { version: rows[0].version, action: 'edit', title: 'Stored tiles', body: 'Keep 100 tiles.', owner: 2 })
    assert.equal(draft.title, 'Stored tiles')
    assert.equal(draft.body, 'Keep 100 tiles.')
    assert.equal((await asker(project + '/links?q=Stored%20tiles'))[0].id, topic)
    const thread = await recipient(project + '/threads/' + topic)
    assert.equal(thread.item.body, 'First idea.')
    assert.equal(thread.item.member, 2)
    assert.equal(thread.replies[0].body, 'Keep this reply.')
    const work = await asker(project + '/work', { title: 'Cache', refs: ['acme/maps#34'] })
    await asker('/projects/2/work', { title: 'Other project', refs: ['acme/maps#34'] })
    await asker(project + '/work', { title: 'Other repo', refs: ['example/other#34'] })
    const ref = { action: 'link', version: draft.version, link: { kind: 'issue', value: 'https://github.com/ACME/maps/issues/34' } }
    const linked = await asker(path, ref)
    assert.deepEqual(linked.matches.map(m => m.topic), [work.topic])
    const reverse = async () => (await asker(project + '/threads/' + work.topic)).features
    assert.deepEqual(await reverse(), [{ id: topic, title: 'Stored tiles', stage: 'discuss' }])
    await asker(path, { ...ref, version: linked.version }, 400)
    await asker(path, { action: 'unlink', id: linked.links[0].id, version: linked.version })
    assert.deepEqual(await reverse(), [])
    const chat = await recipient(project + '/threads', { title: 'Message', kind: 'discussion', body: 'Let people rename a saved map.\nFrom the trip screen.' })
    await asker(api + '/from-thread', { topic: chat.topic })
    const named = (await asker(api)).find(f => f.topic === chat.topic)
    assert.equal(named.title, 'Let people rename a saved map.')
    assert.equal(named.body, 'Let people rename a saved map.\nFrom the trip screen.')
    assert.equal((await recipient(project + '/threads/' + chat.topic)).item.title, 'Message')
    await asker(api + '/' + chat.topic, { action: 'edit', version: named.version, title: 'Rename a map',
      body: 'See ' + origin + '/?project=1&topic=' + work.topic, owner: 1 })
    assert.equal((await asker(project + '/threads/' + work.topic)).backlinks[0].id, chat.topic)
  })
})
