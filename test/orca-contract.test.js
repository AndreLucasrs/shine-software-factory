// Adapter contract: the field names confirmed on Orca 1.4.326 (samples in fixtures/orca-1.4.326.js).
// A future rename in Orca only touches src/orca-adapter.js, and this file says where.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { OrcaCli, pickId } from '../src/orca-adapter.js'
import { IDS, SAMPLES } from './fixtures/orca-1.4.326.js'
import { FAKE_ORCA, sh, tmp, write } from './helpers.js'

// An `orca` that prints the recorded stdout for the command it gets.
function recordedOrca() {
  const dir = tmp('osf-contract-')
  const samples = join(dir, 'samples.json')
  writeFileSync(samples, JSON.stringify(SAMPLES))
  const bin = join(dir, 'orca')
  writeFileSync(bin, `#!/usr/bin/env node
const s = require(${JSON.stringify(samples)})
const a = process.argv.slice(2)
const key = a[1] + (a.includes('--full') ? ' --full' : '')
process.stdout.write((s[key] ?? s[a[1]]) + '\\n')
`)
  chmodSync(bin, 0o755)
  return new OrcaCli({ bin, env: process.env, pollMs: 5 })
}

test('contract (Orca 1.4.326): run-create, task-create, worker-start and gate-create ids', async () => {
  const orca = recordedOrca()
  assert.equal(await orca.createRun({ objective: 'x' }), IDS.RUN)
  assert.equal(await orca.createTask({ runId: IDS.RUN, specFile: '/x.md', title: 't', displayName: 't' }), IDS.TASK)
  const started = await orca.startWorker({ runId: IDS.RUN, taskId: IDS.TASK, worktree: 'branch:x', agent: 'codex' })
  assert.equal(started.dispatchId, IDS.DISPATCH)
  assert.equal(started.receipt.state, 'ready')
  assert.equal(await orca.createGate({ taskId: IDS.TASK2, question: 'q', options: ['approve'] }), IDS.GATE)
})

test('contract (Orca 1.4.326): gate-list --full (multi-line) has id, status and resolution; task-list has id and status', async () => {
  const orca = recordedOrca()
  assert.ok(SAMPLES['gate-list --full'].split('\n').length > 5, 'the sample is indented over many lines')
  const [gate] = await orca.listGates(IDS.RUN)
  assert.deepEqual([gate.id, gate.status, gate.resolution], [IDS.GATE, 'resolved', 'approve, go ahead'])
  assert.equal(JSON.parse(SAMPLES['gate-list']).result.gates[0].resolution, undefined, 'the concise view has no resolution')
  const tasks = await orca.listTasks(IDS.RUN)
  assert.deepEqual(tasks.map((t) => [t.id, t.status]), [[IDS.TASK, 'completed'], [IDS.TASK2, 'ready']])
})

test('contract: the confirmed field wins; the old fallbacks still work', () => {
  assert.equal(pickId({ runId: 'run_a', id: 'other', run: { id: 'run_b' } }, 'run'), 'run_a')
  assert.equal(pickId({ dispatchId: 'ctx_a', dispatch: { id: 'dsp_b' } }, 'dispatch'), 'ctx_a')
  assert.equal(pickId({ gate: { id: 'gate_b' } }, 'gate'), 'gate_b')
  assert.equal(pickId({ task_id: 'task_c' }, 'task'), 'task_c')
  assert.equal(pickId({}, 'run'), null)
})

test('contract: the fake orca answers with the same fields as Orca 1.4.326', () => {
  const dir = tmp('osf-fake-contract-')
  const repo = join(dir, 'app')
  sh(dir, 'git', ['init', '-q', '-b', 'main', 'app'])
  write(repo, { 'README.md': 'x\n' })
  const env = { ...process.env, FAKE_ORCA_STATE: join(dir, 'state') }
  const run = (...a) => sh(repo, FAKE_ORCA, a, { env })
  const keys = (out) => Object.keys(JSON.parse(out).result).sort()
  const spec = join(dir, 'spec.md')
  writeFileSync(spec, `Factory-Role: intake\nFactory-Artifact: ${join(dir, 'a.md')}\nFactory-Worktree: ${repo}\n`)

  const runOut = run('orchestration', 'run-create', '--objective', 'x', '--json')
  assert.deepEqual(keys(runOut), keys(SAMPLES['run-create']))
  const runId = JSON.parse(runOut).result.runId
  const taskOut = run('orchestration', 'task-create', '--run', runId, '--spec-file', spec, '--task-title', 't', '--display-name', 'Intake', '--json')
  assert.deepEqual(keys(taskOut), keys(SAMPLES['task-create']))
  const taskId = JSON.parse(taskOut).result.taskId
  const ws = run('orchestration', 'worker-start', '--run', runId, '--task', taskId, '--worktree', 'branch:main', '--agent', 'codex', '--json')
  assert.deepEqual(keys(ws), keys(SAMPLES['worker-start']))
  assert.match(JSON.parse(ws).result.dispatchId, /^ctx_[0-9a-f]{12}$/)
  const gate = run('orchestration', 'gate-create', '--task', taskId, '--question', 'q', '--options', '["approve"]', '--json')
  assert.deepEqual(keys(gate), keys(SAMPLES['gate-create']))
  run('orchestration', 'gate-resolve', '--id', JSON.parse(gate).result.gateId, '--resolution', 'approve', '--json')
  const full = run('orchestration', 'gate-list', '--run', runId, '--json', '--full')
  const real = JSON.parse(SAMPLES['gate-list --full'])
  assert.ok(full.trim().split('\n').length > 5, '--full is multi-line')
  assert.deepEqual(Object.keys(JSON.parse(full)).sort(), Object.keys(real).sort())
  assert.deepEqual(keys(full), Object.keys(real.result).sort())
  assert.deepEqual(Object.keys(JSON.parse(full).result.gates[0]).sort(), Object.keys(real.result.gates[0]).sort())
  const concise = run('orchestration', 'gate-list', '--run', runId, '--json')
  assert.deepEqual(Object.keys(JSON.parse(concise).result.gates[0]).sort(), Object.keys(JSON.parse(SAMPLES['gate-list']).result.gates[0]).sort())
  const list = run('orchestration', 'task-list', '--run', runId, '--json')
  assert.deepEqual(keys(list), keys(SAMPLES['task-list']))
  assert.deepEqual(Object.keys(JSON.parse(list).result.tasks[0]).sort(), ['id', 'status', 'title'])
})
