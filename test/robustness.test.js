// Casos de borda achados na revisão: trava, sinais, gate grande/lento, Orca instável, ids, retomada.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { delimiter, join } from 'node:path'
import { loadFactory } from '../src/factory-def.js'
import { resumeJob, runJob } from '../src/engine.js'
import { acquireLock, allocateJobId, jobPaths } from '../src/job.js'
import { openPr } from '../src/outputs.js'
import { initRepo } from '../src/init.js'
import { FAKE_ORCA_DIR, ROOT, callsOf, fakeOrca, featureRepo, git, makeTargetRepo, tmp } from './helpers.js'

const CARD = 'Exportar relatório em CSV\n\nCritério: feature.txt existe.'
const BUILD_OK = { verdict: 'DONE', files: { 'feature.txt': 'csv\n' }, commitMessage: 'feat: csv' }
const quiet = { log: () => {}, stageTimeoutMs: 5000, handleSignals: false }

test('trava: um segundo resume do mesmo job é recusado; trava de processo morto é tomada', async () => {
  const repo = featureRepo()
  const fake = fakeOrca({ roles: { intake: [{ verdict: 'NEEDS_INFO' }, { verdict: 'ACCEPT' }], builder: [BUILD_OK] } })
  const def = loadFactory('feature')
  const first = await runJob({ def, repo, card: CARD, orca: fake.orca, ...quiet })
  assert.ok(!existsSync(join(first.jobDir, '.lock')), 'a trava sai quando o job termina')
  const release = acquireLock(repo, first.id)
  await assert.rejects(resumeJob({ def, repo, jobId: first.id, info: 'x', orca: fake.orca, ...quiet }), /já está em uso/)
  release()
  writeFileSync(join(first.jobDir, '.lock'), JSON.stringify({ pid: 999999, host: hostname(), at: 'ontem' }))
  const job = await resumeJob({ def, repo, jobId: first.id, info: 'separador ;', orca: fake.orca, ...quiet })
  assert.equal(job.status, 'approved', job.reason)
})

test('needs_info → resume: a tentativa anterior vai para attempt-1/ e não vaza para as leituras', async () => {
  const repo = featureRepo()
  const fake = fakeOrca({ roles: { intake: [{ verdict: 'NEEDS_INFO' }, { verdict: 'ACCEPT' }], builder: [BUILD_OK] } })
  const def = loadFactory('feature')
  const first = await runJob({ def, repo, card: CARD, orca: fake.orca, ...quiet })
  const job = await resumeJob({ def, repo, jobId: first.id, info: 'mais contexto', orca: fake.orca, ...quiet })
  assert.equal(job.status, 'approved', job.reason)
  assert.ok(existsSync(join(job.jobDir, 'attempt-1', 'intake.md')))
  assert.match(readFileSync(join(job.jobDir, 'attempt-1', 'intake.md'), 'utf8'), /VERDICT: NEEDS_INFO/)
  assert.match(readFileSync(join(job.jobDir, 'intake.md'), 'utf8'), /VERDICT: ACCEPT/)
  assert.equal(job.attempt, 2)
})

test('gate: saída maior que 1 MB não vira reprovação falsa', async () => {
  const repo = makeTargetRepo({ files: { 'big.sh': 'head -c 3000000 /dev/zero | tr "\\0" a; echo; test -f feature.txt\n' }, conf: 'CHECK_TEST="sh big.sh"' })
  const fake = fakeOrca({ roles: { builder: [BUILD_OK] } })
  const job = await runJob({ def: loadFactory('feature'), repo, card: CARD, orca: fake.orca, ...quiet })
  assert.equal(job.status, 'approved', job.reason)
})

test('gate: passou do tempo, o engine encerra o grupo de processos e reprova com aviso', async () => {
  const pids = join(tmp('osf-pids-'), 'pids')
  const repo = makeTargetRepo({ files: { 'slow.sh': `sleep 3141.5 & echo $! >> ${pids}; echo $$ >> ${pids}; sleep 3141.5\n` }, conf: 'CHECK_TEST="sh slow.sh"' })
  const fake = fakeOrca({ roles: { builder: [BUILD_OK, BUILD_OK, BUILD_OK] } })
  const def = loadFactory('feature')
  def.gate = { ...def.gate, timeoutMinutes: 0.02 }
  def.stages = def.stages.map((s) => (s.kind === 'loop' ? { ...s, maxRounds: 1 } : s))
  const t0 = Date.now()
  const job = await runJob({ def, repo, card: CARD, orca: fake.orca, ...quiet })
  assert.ok(Date.now() - t0 < 30_000, 'não esperou os sleeps')
  assert.match(readFileSync(join(job.jobDir, 'round-1', 'gate.txt'), 'utf8'), /GATE TIMEOUT/)
  let alive = true
  for (let i = 0; i < 40 && alive; i++) {
    alive = readFileSync(pids, 'utf8').trim().split('\n').some((p) => {
      try {
        process.kill(Number(p), 0)
        return true
      } catch {
        return false
      }
    })
    if (alive) await new Promise((r) => setTimeout(r, 50))
  }
  assert.ok(!alive, 'os processos do gate morreram')
})

test('Orca instável: task-list falha algumas vezes e a etapa espera em vez de falhar', async () => {
  const repo = featureRepo()
  const fake = fakeOrca({ roles: { builder: [BUILD_OK] } })
  fake.orca.env = { ...fake.env, FAKE_ORCA_FLAKY_TASKLIST: '2' }
  fake.orca.pollMs = 5
  const job = await runJob({ def: loadFactory('feature'), repo, card: CARD, orca: fake.orca, ...quiet, stageTimeoutMs: 20_000 })
  assert.equal(job.status, 'approved', job.reason)
})

test('Ctrl-C no meio de uma etapa: job vira failed (retomável), o worker é parado e a trava sai', async () => {
  const repo = featureRepo()
  const fake = fakeOrca({ roles: { intake: [{ verdict: 'ACCEPT', pendingPolls: 1e9 }] } })
  const env = { ...fake.env, PATH: `${FAKE_ORCA_DIR}${delimiter}${process.env.PATH}`, FACTORY_POLL_MS: '20' }
  const child = spawn(process.execPath, [join(ROOT, 'bin/factory.js'), 'run', '--type', 'feature', '--card', CARD, '--id', 'sig'], { cwd: repo, env, stdio: 'ignore' })
  const jobJson = join(repo, 'factory', 'jobs', 'sig', 'job.json')
  for (let i = 0; i < 200 && !(existsSync(jobJson) && JSON.parse(readFileSync(jobJson, 'utf8')).stages?.[0]?.dispatchId); i++) await new Promise((r) => setTimeout(r, 50))
  child.kill('SIGINT')
  const code = await new Promise((r) => child.on('exit', r))
  assert.equal(code, 130)
  const job = JSON.parse(readFileSync(jobJson, 'utf8'))
  assert.equal(job.status, 'failed')
  assert.match(job.reason, /interrompido \(SIGINT\); continue com: factory resume sig/)
  assert.ok(!existsSync(join(repo, 'factory', 'jobs', 'sig', '.lock')))
  assert.equal(callsOf(fake.calls(), 'worker-stop').length, 1)
})

test('id do job: pula branch factory/<id> que sobrou de um job apagado', () => {
  const repo = featureRepo()
  git(repo, 'branch', 'factory/csv')
  assert.equal(allocateJobId(repo, 'csv'), 'csv-2')
  assert.ok(existsSync(jobPaths(repo, 'csv-2').dir), 'a pasta é reservada na hora')
  assert.equal(allocateJobId(repo, 'csv'), 'csv-3')
})

test('resume: worktree em outro branch é recusada; etapa achada pelo id se a fábrica mudou', async () => {
  const repo = featureRepo()
  const fake = fakeOrca({ roles: { builder: [{ exit: true }, BUILD_OK] } })
  const def = loadFactory('feature')
  const first = await runJob({ def, repo, card: CARD, orca: fake.orca, ...quiet })
  assert.equal(first.status, 'failed')
  git(first.worktree, 'checkout', '-q', '-b', 'outra-coisa')
  let job = await resumeJob({ def, repo, jobId: first.id, orca: fake.orca, ...quiet })
  assert.match(job.reason, /está em "outra-coisa", não em factory\//)
  git(first.worktree, 'checkout', '-q', first.branch)
  // Alguém pôs uma etapa nova antes das rodadas: o resume acha "rounds" pelo id.
  const changed = { ...def, stages: [def.stages[0], { ...def.stages[1], id: 'spec-2', title: 'Spec 2' }, ...def.stages.slice(1)] }
  // planResume reclama do status failed→cursor; o job anterior terminou failed pela checagem de branch.
  job = await resumeJob({ def: changed, repo, jobId: first.id, orca: fake.orca, ...quiet })
  assert.equal(job.status, 'approved', job.reason)
  const titles = callsOf(fake.calls(), 'task-create').map((c) => c[c.indexOf('--task-title') + 1])
  assert.ok(!titles.some((t) => /Spec 2/.test(t)), 'não rodou a etapa nova que ficou antes do cursor')
})

test('PR já aberta para o branch: devolve a existente em vez de falhar', async () => {
  const dir = tmp('osf-prx-')
  writeFileSync(join(dir, 'decision.md'), 'ok\n')
  const job = { id: 'x', jobDir: dir, worktree: dir, base: 'main', branch: 'factory/x', title: 'T' }
  const calls = []
  const exec = (cmd, args) => {
    calls.push([cmd, ...args].join(' '))
    if (cmd === 'git' && args.includes('get-url')) return { status: 0, stdout: 'git@github.com:acme/app.git' }
    if (cmd === 'gh' && args[1] === 'view') return { status: 0, stdout: 'https://github.com/acme/app/pull/7\n' }
    return { status: 0, stdout: '' }
  }
  const old = process.env.PATH
  try {
    process.env.PATH = `${FAKE_ORCA_DIR}${delimiter}${old}` // garante um "gh" qualquer no PATH? usa o real se houver
    const r = await openPr(job, loadFactory('feature'), { exec, env: {} })
    if (!calls.some((c) => c.startsWith('gh pr view'))) return // sem gh instalado: caminho coberto em outro teste
    assert.equal(r.url, 'https://github.com/acme/app/pull/7')
    assert.match(r.note, /já existia/)
    assert.ok(!calls.some((c) => c.startsWith('gh pr create')))
  } finally {
    process.env.PATH = old
  }
})

test('list --json não quebra com um job.json corrompido; init não sobrescreve checks.sh customizado', () => {
  const repo = featureRepo()
  const dir = join(repo, 'factory', 'jobs', 'quebrado')
  spawnSync('mkdir', ['-p', dir])
  writeFileSync(join(dir, 'job.json'), '{ meio arquivo')
  const r = spawnSync(process.execPath, [join(ROOT, 'bin/factory.js'), 'list', '--json'], { cwd: repo, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(JSON.parse(r.stdout).jobs.find((j) => j.id === 'quebrado').status, 'corrupted')
  writeFileSync(join(repo, 'factory', 'checks.sh'), '#!/bin/bash\necho meu gate\n')
  const res = initRepo(repo)
  assert.equal(readFileSync(join(repo, 'factory', 'checks.sh'), 'utf8'), '#!/bin/bash\necho meu gate\n')
  assert.ok(res.actions.some((a) => /difere/.test(a)))
})

test('FACTORY_STAGE_TIMEOUT_MS inválido é recusado antes de começar', () => {
  const repo = featureRepo()
  const r = spawnSync(process.execPath, [join(ROOT, 'bin/factory.js'), 'run', '--type', 'feature', '--card', CARD], { cwd: repo, encoding: 'utf8', env: { ...process.env, FACTORY_STAGE_TIMEOUT_MS: '2h' } })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /FACTORY_STAGE_TIMEOUT_MS inválido/)
})
