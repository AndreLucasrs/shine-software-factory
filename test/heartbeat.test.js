// Heartbeat: a running job refreshes job.process.heartbeatAt; status and list call it dead when it is stale.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { loadFactory } from '../src/factory-def.js'
import { runJob } from '../src/engine.js'
import { HEARTBEAT_STALE_MS, jobAlive, jobPaths, writeJob } from '../src/job.js'
import { formatStatus } from '../src/cli.js'
import { ROOT, fakeOrca, featureRepo, git, tmp } from './helpers.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('heartbeat: refreshed in job.json while the job runs (FACTORY_HEARTBEAT_MS), stopped when it ends', async () => {
  const old = process.env.FACTORY_HEARTBEAT_MS
  process.env.FACTORY_HEARTBEAT_MS = '20'
  try {
    const fake = fakeOrca({ roles: { builder: [{ verdict: 'DONE', files: { 'feature.txt': 'x\n' }, pendingPolls: 40 }] } })
    const repo = featureRepo()
    const seen = new Set()
    let jobId = null
    const watch = setInterval(() => {
      try {
        const dir = join(repo, 'factory', 'jobs')
        jobId ??= spawnSync('ls', [dir], { encoding: 'utf8' }).stdout.trim().split('\n')[0] || null
        if (!jobId) return
        const j = JSON.parse(readFileSync(jobPaths(repo, jobId).json, 'utf8'))
        if (j.status === 'running' && j.process?.heartbeatAt) seen.add(j.process.heartbeatAt)
      } catch {}
    }, 5)
    const job = await runJob({ def: loadFactory('feature'), repo, orca: fake.orca, card: 'Card\n\ncorpo', stageTimeoutMs: 20_000, handleSignals: false })
    clearInterval(watch)
    assert.equal(job.status, 'approved', job.reason)
    assert.ok(seen.size >= 3, `heartbeatAt values seen while running: ${seen.size}`)
    const after = readFileSync(jobPaths(repo, job.id).json, 'utf8')
    await sleep(100)
    assert.equal(readFileSync(jobPaths(repo, job.id).json, 'utf8'), after, 'no writes after the job ended')
  } finally {
    if (old === undefined) delete process.env.FACTORY_HEARTBEAT_MS
    else process.env.FACTORY_HEARTBEAT_MS = old
  }
})

test('heartbeat: stale means dead on any host; fresh means alive; missing falls back to the pid rule', () => {
  const now = Date.parse('2026-12-01T10:00:00Z')
  const ago = (ms) => new Date(now - ms).toISOString()
  const running = (process) => ({ status: 'running', process })
  assert.equal(jobAlive(running({ pid: process.pid, host: hostname(), heartbeatAt: ago(HEARTBEAT_STALE_MS + 1000) }), now), false, 'stale, even with a live local pid')
  assert.equal(jobAlive(running({ pid: 1, host: 'outra-maquina', heartbeatAt: ago(HEARTBEAT_STALE_MS + 1000) }), now), false, 'stale on another host')
  assert.equal(jobAlive(running({ pid: 999999, host: 'outra-maquina', heartbeatAt: ago(30_000) }), now), true)
  assert.equal(jobAlive(running({ pid: 999999, host: hostname() }), now), false, 'no heartbeat: local pid check')
  assert.equal(jobAlive(running({ pid: 999999, host: 'outra-maquina' }), now), true, 'no heartbeat: another host counts as alive')
  assert.equal(jobAlive({ status: 'approved', process: { heartbeatAt: ago(0) } }, now), null)
  const job = { id: 'j', type: 'feature', title: 't', status: 'running', rounds: 0, base: 'main', head: 'factory/j', stages: [], jobDir: '/nao/existe', process: { pid: process.pid, host: hostname(), heartbeatAt: ago(10 * 60_000) } }
  assert.match(formatStatus(job), /o processo parou; retome com factory resume j --force/)
})

test('heartbeat: list --json and status --json report alive from heartbeatAt', () => {
  const repo = join(tmp('osf-hb-'), 'r')
  git(tmp(), 'init', '-q', '-b', 'main', repo)
  const base = { type: 'feature', title: 't', rounds: 0, base: 'main', head: 'factory/x', stages: [] }
  writeJob(repo, { ...base, id: 'stale', status: 'running', process: { pid: process.pid, host: hostname(), heartbeatAt: new Date(Date.now() - 5 * 60_000).toISOString() } })
  writeJob(repo, { ...base, id: 'fresh', status: 'running', process: { pid: 999999, host: 'outra-maquina', heartbeatAt: new Date().toISOString() } })
  writeJob(repo, { ...base, id: 'old', status: 'running', process: { pid: 999999, host: hostname() } })
  const cli = (...a) => spawnSync(process.execPath, [join(ROOT, 'bin/factory.js'), ...a], { cwd: repo, encoding: 'utf8' })
  const r = cli('list', '--json')
  assert.equal(r.status, 0, r.stderr)
  const alive = Object.fromEntries(JSON.parse(r.stdout).jobs.map((j) => [j.id, j.alive]))
  assert.deepEqual(alive, { stale: false, fresh: true, old: false })
  const st = cli('status', 'stale', '--json', '--no-orca')
  assert.equal(st.status, 0, st.stderr)
  assert.equal(JSON.parse(st.stdout).alive, false)
})
