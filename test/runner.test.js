import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { executor } from '../runner/execute.mjs'

test('an interrupted claim and a restored queue run an approved program only once', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gossip-runner-'))
  const log = join(dir, 'runs')
  const key = 'gr_' + crypto.randomUUID()
  const job = { project: 1, workflow: 4, topic: 7, requester: 2, jobId: 'a'.repeat(64),
    inputs: [{ label: 'Revision', type: 'text', value: 'a b; $(exit 1)' }] }
  const claims = []
  const results = []
  let finish
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + key)
    let raw = ''
    for await (const chunk of req) raw += chunk
    switch (req.url) {
      case '/api/runner/info':
        return res.end(JSON.stringify({ project: 1, workflow: 4, fields: ['Revision'] }))
      case '/api/runner/events':
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(': connected\n\nevent: ready\ndata: {"topic":')
        return res.write('7}\n\n')
      case '/api/runner/requests/7/claim':
        claims.push(JSON.parse(raw).claimId)
        if (claims.length === 1) return res.destroy()
        return res.end(JSON.stringify(job))
      case '/api/runner/requests/7/finish':
        results.push(JSON.parse(raw))
        res.end('{}', finish)
        return
      default:
        assert.fail(req.url)
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  let child
  const env = { GOSSIP_RUNNER_KEY: key, GOSSIP_RUNNER_DIR: dir }
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    if (child?.kill('SIGKILL')) await once(child, 'close')
    await rm(dir, { recursive: true, force: true })
  })
  const cli = (...args) => spawn(process.execPath, ['runner/cli.mjs', ...args], { env })
  for (const [address, id, exit] of [[origin, '4', 0], [origin, '3', 1], ['http://example.org', '4', 1]]) {
    child = cli('check', address, id)
    assert.equal((await once(child, 'close'))[0], exit)
  }
  assert.equal(claims.length, 0)
  const program = [
    'const fs = require("node:fs")',
    'if (process.env.GOSSIP_RUNNER_KEY) process.exit(1)',
    'fs.appendFileSync(process.argv[1], fs.readFileSync(0))',
    'fs.writeFileSync(process.env.GOSSIP_RESULT, JSON.stringify({ note: "Ready", url: "https://example.org/result" }))',
    'console.log("Private output")'
  ].join('\n')
  for (let i = 0; i < 2; i++) {
    const done = new Promise(resolve => { finish = resolve })
    child = cli('connect', origin, '4', '--', process.execPath, '-e', program, log)
    const closed = once(child, 'close')
    await Promise.race([done, closed.then(() => assert.fail('runner quit before returning its result'))])
    child.kill('SIGKILL')
    await closed
  }
  assert.ok(claims[0])
  assert.equal(claims[0], claims[1])
  assert.deepEqual(JSON.parse(await readFile(log, 'utf8')), job)
  assert.deepEqual(results[0], { jobId: job.jobId, state: 'completed', note: 'Ready', url: 'https://example.org/result' })
  assert.deepEqual(results[0], results[1])
})

test('only a fixed executable can run and its private output cannot become the result', async () => {
  assert.throws(() => executor(['--', 'a relative program'], []), /absolute program/)
  const run = executor(['--', process.execPath, '-e', 'process.exit(4)'], [])
  assert.deepEqual(await run({ topic: 2 }), { state: 'failed', note: 'Program exited with status 4.' })
  assert.equal(await run({ topic: 2 }, 32), null)
})

test('GitHub execution binds the approved destination and resumes the recorded run', async t => {
  process.env.GH_TOKEN = crypto.randomUUID()
  t.after(() => { delete process.env.GH_TOKEN })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options])
    return Response.json(options.method === 'POST' ? { workflow_run_id: 42 } :
      { id: 42, status: 'completed', conclusion: 'failure' })
  })
  const args = ['--github', 'team/repo', 'build.yml', 'main']
  const job = { inputs: [{ label: 'ref', value: 'untrusted' }, { label: 'test', value: false }] }
  assert.throws(() => executor(args, ['Choose option']), /input IDs/)
  const run = executor(args, ['ref', 'test'])
  let saved
  const result = await run(job, null, id => { saved = id })
  assert.equal(saved, 42)
  assert.equal(result.state, 'failed')
  assert.equal(result.url, 'https://github.com/team/repo/actions/runs/42')
  assert.deepEqual(await run(job, saved, () => {}), result)
  assert.equal(calls.length, 3)
  assert.equal(calls[0][0], 'https://api.github.com/repos/team/repo/actions/workflows/build.yml/dispatches')
  assert.equal(calls[0][1].redirect, 'error')
  assert.deepEqual(JSON.parse(calls[0][1].body), { ref: 'main', inputs: { ref: 'untrusted', test: 'false' } })
  assert.ok(calls.slice(1).every(([url]) => url.endsWith('/actions/runs/42')))
})
