import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

function runLocal(command, args, job, timeout) {
  const dir = mkdtempSync(join(tmpdir(), 'gossip-job-'))
  const file = join(dir, 'result.json')
  const env = { ...process.env, GOSSIP_RESULT: file }
  const result = new Promise(resolve => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'inherit', 'inherit'] })
    child.stdin.on('error', () => {}) // A command such as a fixed test suite may decline stdin.
    child.stdin.end(JSON.stringify(job) + '\n')
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
    child.once('error', () => {
      clearTimeout(timer)
      resolve({ state: 'failed', note: 'Could not start the approved program. Check the runner.' })
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (signal) return resolve(null)
      const outcome = { state: code === 0 ? 'completed' : 'failed', note: 'Program exited with status ' + code + '.' }
      if (!existsSync(file)) return resolve(outcome)
      try {
        if (statSync(file).size > 16384) throw new Error()
        const { note, url } = JSON.parse(readFileSync(file, 'utf8'))
        if (note && typeof note === 'string' && note.length <= 2000) outcome.note = note
        if (url && typeof url === 'string' && url.length <= 1500) {
          const parsed = new URL(url)
          if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) outcome.url = url
        }
      } catch { console.warn('Ignored invalid result file for request ' + job.topic + '.') }
      resolve(outcome)
    })
  })
  return result.finally(() => rmSync(dir, { recursive: true, force: true }))
}

export function executor([mode, command, ...args], fields, stop) {
  const timeout = Number(process.env.GOSSIP_JOB_TIMEOUT_SECONDS ?? 7200) * 1000
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 86400000) throw new Error('Use a timeout of 1 to 86400 seconds.')
  if (mode === '--' && isAbsolute(command || '')) {
    accessSync(command, constants.X_OK)
    if (!statSync(command).isFile()) throw new Error('Choose an executable file.')
    return (job, run) => run ? null : runLocal(command, args, job, timeout)
  }
  if (mode !== '--github') throw new Error('Choose -- followed by an absolute program path, or --github. See --help.')
  const [file, ref] = args
  if (!/^[\w-]+\/[\w][\w.-]*$/.test(command) || args.length !== 2 || !/^[\w.-]+\.ya?ml$/.test(file) || !ref) {
    throw new Error('Use --github owner/repo workflow.yml branch.')
  }
  if (!process.env.GH_TOKEN) throw new Error('Set GH_TOKEN on the runner for the approved repository.')
  if (!fields.every(label => /^[a-zA-Z_][\w-]*$/.test(label))) throw new Error('Match field labels to GitHub workflow input IDs.')
  const api = 'https://api.github.com/repos/' + command + '/actions/'
  const headers = { Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2026-03-10', 'Content-Type': 'application/json' }
  return async (job, run, onRun) => {
    if (!run) {
      if (job.inputs.length !== fields.length || !job.inputs.every((input, i) => input.label === fields[i])) {
        return { state: 'failed', note: 'Workflow fields changed. Check the runner configuration.' }
      }
      const inputs = Object.fromEntries(job.inputs.filter(f => f.value !== '').map(f => [f.label, String(f.value)]))
      // A lost POST response may mean GitHub already dispatched the workflow. Never repeat it.
      const sent = await fetch(api + 'workflows/' + file + '/dispatches', {
        method: 'POST', headers, body: JSON.stringify({ ref, inputs }), signal: AbortSignal.timeout(30000), redirect: 'error'
      }).catch(() => null)
      if (!sent || sent.status >= 500) return null
      if (!sent.ok) return { state: 'failed', note: 'GitHub rejected the dispatch (HTTP ' + sent.status + ').' }
      run = (await sent.json().catch(() => null))?.workflow_run_id
      if (!Number.isSafeInteger(run) || run <= 0) return null
    }
    await onRun(run)
    const url = 'https://github.com/' + command + '/actions/runs/' + run
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      stop?.throwIfAborted()
      const response = await fetch(api + 'runs/' + run, { headers, signal: AbortSignal.timeout(15000), redirect: 'error' }).catch(() => null)
      if (response?.ok) {
        const status = await response.json().catch(() => null)
        if (status?.status === 'completed' && status.id === run) {
          return { state: status.conclusion === 'success' ? 'completed' : 'failed',
            note: 'GitHub Actions run #' + run + ' finished (' + status.conclusion + ').', url }
        }
      } else if (response && response.status < 500 && response.status !== 429) return null
      await sleep(Math.min(30000, Math.max(0, deadline - Date.now())), undefined, { signal: stop })
    }
    return null
  }
}
