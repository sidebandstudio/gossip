#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { DatabaseSync } from 'node:sqlite'
import { Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { executor } from './execute.mjs'

const [mode, address, id, ...args] = process.argv.slice(2)
const usage = [
  'gossip-runner check <origin> <workflow-id>',
  'gossip-runner connect <origin> <workflow-id> -- /absolute/program [fixed arguments]',
  'gossip-runner connect <origin> <workflow-id> --github owner/repo workflow.yml branch',
  '',
  'Paste the runner key at the hidden prompt or supply GOSSIP_RUNNER_KEY privately.',
  'Check verifies access without claiming work. Connect runs approved jobs, one at a time.',
  'Use a dedicated account. Local programs receive job JSON on stdin. Set GH_TOKEN only for GitHub.',
  'Keep the journal in ~/.gossip-runner or set GOSSIP_RUNNER_DIR to a persistent private directory.'
].join('\n')

async function readKey() {
  if (process.env.GOSSIP_RUNNER_KEY) return process.env.GOSSIP_RUNNER_KEY
  if (!process.stdin.isTTY) throw new Error('Set GOSSIP_RUNNER_KEY in the runner environment.')
  process.stderr.write('Runner key (hidden): ')
  const prompt = createInterface({ input: process.stdin, output: new Writable({ write(_, __, done) { done() } }), terminal: true })
  prompt.on('SIGINT', () => prompt.close())
  try { return (await prompt.question('')).trim() }
  finally { prompt.close(); process.stderr.write('\n') }
}

async function main() {
  if (!mode || mode === '--help') return console.log(usage)
  if (!['check', 'connect'].includes(mode) || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)) ||
    (mode === 'check' ? args.length : !args.length)) throw new Error(usage)
  const url = new URL(address)
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.href !== url.origin + '/') {
    throw new Error('Use the HTTPS origin alone. Only loopback may use HTTP.')
  }
  const key = await readKey()
  delete process.env.GOSSIP_RUNNER_KEY
  if (!/^gr_[\w-]+$/.test(key)) throw new Error('Use the key from Workflows → Automate.')
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }
  const stop = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop.abort())

  async function request(path, body, signal = AbortSignal.timeout(15000)) {
    let response
    try {
      response = await fetch(url.origin + '/api/runner' + path, {
        headers, signal, redirect: 'error', method: body ? 'POST' : 'GET', body: JSON.stringify(body)
      })
    } catch { throw new Error('Cannot reach Gossip.', { cause: 'retry' }) }
    if (response.ok) return response
    await response.body?.cancel()
    const code = response.status
    if (code === 401) throw new Error('Runner access rejected. Check the key in Workflows.')
    if ((code === 404 || code === 409) && path.startsWith('/requests/')) return null
    throw new Error('Gossip returned HTTP ' + code, { cause: code >= 500 || code === 429 ? 'retry' : code })
  }

  let info
  while (!info) {
    try { info = await (await request('/info')).json() }
    catch (error) {
      if (mode === 'check' || error.cause !== 'retry') throw error
      console.warn('Cannot reach Gossip. Reconnecting in 10s.')
      await sleep(10000, undefined, { signal: stop.signal }).catch(() => {})
    }
    if (stop.signal.aborted) return
  }
  if (info.workflow !== Number(id)) throw new Error('This key belongs to a different workflow.')
  console.log('Verified project ' + info.project + ', workflow ' + id + '.')
  if (mode === 'check') return
  const execute = executor(args, info.fields, stop.signal)
  const dir = process.env.GOSSIP_RUNNER_DIR || join(homedir(), '.gossip-runner')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = createHash('sha256').update(url.origin + '/' + id).digest('hex')
  const db = new DatabaseSync(join(dir, file + '.sqlite'))
  // One process owns the journal, including recovery of an interrupted claim.
  db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;' +
    'CREATE TABLE IF NOT EXISTS pending(topic INTEGER PRIMARY KEY, claim TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, run INTEGER, result TEXT); COMMIT;')

  async function processTopic(topic) {
    const path = '/requests/' + topic
    db.prepare('INSERT OR IGNORE INTO pending VALUES(?,?)').run(topic, randomUUID())
    const { claim } = db.prepare('SELECT claim FROM pending WHERE topic=?').get(topic)
    const response = await request(path + '/claim', { claimId: claim })
    if (response) {
      const job = await response.json()
      const { jobId } = job
      if (job.workflow !== info.workflow || job.project !== info.project || job.topic !== topic ||
        !/^[a-f0-9]{64}$/.test(jobId) || !Number.isSafeInteger(job.requester) || !Array.isArray(job.inputs)) {
        throw new Error('Unexpected job. Check request ' + topic + ' in Gossip.')
      }
      if (stop.signal.aborted) return
      const fresh = db.prepare('INSERT OR IGNORE INTO jobs(id) VALUES(?)').run(jobId).changes
      const { run, result } = db.prepare('SELECT run,result FROM jobs WHERE id=?').get(jobId)
      console.log('Claimed request ' + topic + '.')
      let outcome = result && JSON.parse(result)
      if (!outcome && (fresh || run)) {
        outcome = await execute(job, run, async runId => {
          db.prepare('UPDATE jobs SET run=? WHERE id=?').run(runId, jobId)
          await request(path + '/progress', { jobId, sequence: 1, note: 'Following GitHub Actions run #' + runId + '.' })
        })
        if (outcome) db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(outcome), jobId)
      }
      if (outcome) {
        const finished = await request(path + '/finish', { ...outcome, jobId })
        console.log('Request ' + topic + (finished ? ' ' + outcome.state + '.' : ' already changed in Gossip.'))
      } else {
        // The program may still have side effects. Only a person can reconcile an unknown result.
        const note = 'Outcome unknown. Check the original job before recording the result manually. It will not restart.'
        const row = db.prepare('SELECT run FROM jobs WHERE id=?').get(jobId)
        await request(path + '/progress', { jobId, sequence: row.run ? 2 : 1, note })
        console.warn('Request ' + topic + ': ' + note)
      }
    }
    db.prepare('DELETE FROM pending WHERE topic=?').run(topic)
  }

  let delay = 1000
  while (!stop.signal.aborted) {
    const stream = new AbortController()
    let timer
    try {
      for (const { topic } of db.prepare('SELECT topic FROM pending').all()) {
        if (stop.signal.aborted) return
        await processTopic(topic)
      }
      const reset = () => {
        clearTimeout(timer)
        timer = setTimeout(() => stream.abort(), 75000)
      }
      reset()
      const response = await request('/events', undefined, AbortSignal.any([stream.signal, stop.signal]))
      console.log('Listening for approved requests.')
      let buffer = ''
      const reader = response.body.pipeThrough(new TextDecoderStream())
      for await (const chunk of reader) {
        reset()
        const frames = (buffer + chunk).split(/\r?\n\r?\n/)
        buffer = frames.pop()
        if (buffer.length > 4096) throw new Error('Invalid runner event.')
        for (const frame of frames) {
          if (stop.signal.aborted) return
          const event = frame.match(/^event: ready\r?\ndata: (.+)$/)
          if (!event) continue
          const { topic } = JSON.parse(event[1])
          if (!Number.isSafeInteger(topic) || topic <= 0) throw new Error('Invalid request number.')
          clearTimeout(timer)
          await processTopic(topic)
          reset()
          delay = 1000
        }
      }
    } catch (error) {
      if (stop.signal.aborted) break
      if (!stream.signal.aborted && error.cause !== 'retry' && error.name !== 'TypeError') throw error
    } finally {
      clearTimeout(timer)
      stream.abort()
    }
    if (!stop.signal.aborted) {
      console.warn('Disconnected. Reconnecting in ' + delay / 1000 + 's.')
      await sleep(delay, undefined, { signal: stop.signal }).catch(() => {})
      delay = Math.min(30000, delay * 2)
    }
  }
  db.close()
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
