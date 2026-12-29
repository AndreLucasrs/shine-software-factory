// factory resume: o job parado continua de onde parou, na mesma Run e na mesma worktree.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { loadFactory } from '../src/factory-def.js'
import { planResume, resumeJob, runJob } from '../src/engine.js'
import { ROOT, FAKE_ORCA, FAKE_ORCA_DIR, callsOf, fakeOrca, featureRepo, flagOf, git } from './helpers.js'

const CARD = 'Exportar relatório em CSV\n\nComo analista, quero exportar o relatório em CSV.'
const BUILD_OK = { verdict: 'DONE', files: { 'feature.txt': 'csv\n' }, commitMessage: 'feat: exporta csv' }

// Um Orca falso para o run e o resume (os contadores do cenário continuam entre os dois).
function session(scenario) {
  const fake = fakeOrca(scenario)
  const repo = featureRepo()
  const def = loadFactory('feature')
  const logs = []
  const common = { def, repo, orca: fake.orca, log: (m) => logs.push(m), stageTimeoutMs: 5000 }
  return {
    fake, repo, logs,
    run: () => runJob({ ...common, card: CARD }),
    resume: (jobId, o = {}) => resumeJob({ ...common, jobId, ...o }),
  }
}

test('needs_info → resume --info: recomeça do intake com o card completado, na mesma Run', async () => {
  const s = session({ roles: { intake: [{ verdict: 'NEEDS_INFO', fields: { QUESTION: 'Qual separador?' } }, { verdict: 'ACCEPT' }], builder: [BUILD_OK] } })
  const first = await s.run()
  assert.equal(first.status, 'needs_info')
  const job = await s.resume(first.id, { info: 'Separador ponto e vírgula.' })
  assert.equal(job.status, 'approved', job.reason)
  assert.match(job.card, /## Additional information .*\n\nSeparador ponto e vírgula\./)
  assert.equal(callsOf(s.fake.calls(), 'run-create').length, 1, 'a retomada usa a mesma Run')
  const intakeSpecs = callsOf(s.fake.calls(), 'task-create').filter((c) => /Intake/.test(flagOf(c, '--task-title'))).map((c) => readFileSync(flagOf(c, '--spec-file'), 'utf8'))
  assert.equal(intakeSpecs.length, 2)
  assert.match(intakeSpecs[1], /Separador ponto e vírgula/)
  assert.equal(job.resumes.length, 1)
  assert.equal(job.resumes[0].from, 'needs_info')
})

test('rodadas esgotadas → resume --answer another-round: rodada 4 com as pendências, depois aprova', async () => {
  const changes = { verdict: 'CHANGES', findings: ['[high] src/export.js:10 não trata lista vazia'] }
  const s = session({ roles: { builder: [BUILD_OK], 'reviewer-code': [changes, changes, changes, { verdict: 'PASS' }] } })
  const first = await s.run()
  assert.equal(first.status, 'escalated')
  assert.equal(first.pending.kind, 'decision')
  assert.deepEqual(first.pending.options, ['approve', 'reject', 'another-round'])
  const job = await s.resume(first.id, { answer: 'another-round', info: 'Trate a lista vazia devolvendo só o cabeçalho.' })
  assert.equal(job.status, 'approved', job.reason)
  assert.equal(job.rounds, 4)
  assert.equal(job.extraRounds, 1)
  const builds = callsOf(s.fake.calls(), 'task-create').filter((c) => /Build/.test(flagOf(c, '--task-title')))
  assert.equal(builds.length, 4)
  const spec4 = readFileSync(flagOf(builds[3], '--spec-file'), 'utf8')
  assert.match(spec4, /Human answer: Trate a lista vazia/)
  assert.match(spec4, /não trata lista vazia/, 'as pendências da rodada 3 também vão para o builder')
  const resolves = callsOf(s.fake.calls(), 'gate-resolve')
  assert.equal(resolves.length, 1)
  assert.equal(flagOf(resolves[0], '--resolution'), 'another-round')
  assert.deepEqual(job.orca.gates, [])
  assert.equal(job.orca.resolvedGates[0].resolution, 'another-round')
})

test('decisão humana approve: termina aprovado sem chamar agente; reject: rejeitado', async () => {
  const changes = { verdict: 'CHANGES', findings: ['[low] nome de variável'] }
  const s = session({ roles: { builder: [BUILD_OK], 'reviewer-code': [changes] } })
  const first = await s.run()
  assert.equal(first.status, 'escalated')
  const before = callsOf(s.fake.calls(), 'worker-start').length
  const job = await s.resume(first.id, { answer: 'APPROVE' })
  assert.equal(job.status, 'approved')
  assert.equal(job.approvedBy, 'human')
  assert.equal(callsOf(s.fake.calls(), 'worker-start').length, before)
  await assert.rejects(s.resume(first.id, { answer: 'reject' }), /já terminou/)
})

test('a resposta pode vir do decision gate resolvido no Orca (sem --answer)', async () => {
  const s = session({ roles: { builder: [BUILD_OK], 'reviewer-code': [{ verdict: 'CHANGES' }] } })
  const first = await s.run()
  const gate = first.orca.gates[0]
  assert.ok(gate?.id)
  spawnSync(FAKE_ORCA, ['orchestration', 'gate-resolve', '--id', gate.id, '--resolution', 'reject', '--json'], { env: s.fake.env })
  const job = await s.resume(first.id)
  assert.equal(job.status, 'rejected')
  assert.match(job.reason, /rejeitado na decisão humana/)
})

test('violação: resume --answer discard guarda a mudança num stash e roda a revisão de novo', async () => {
  const s = session({ roles: { builder: [BUILD_OK], 'reviewer-code': [{ verdict: 'PASS', mutate: true }, { verdict: 'PASS' }] } })
  const first = await s.run()
  assert.equal(first.status, 'escalated')
  assert.equal(first.pending.kind, 'violation')
  assert.ok(existsSync(join(first.worktree, 'stray-change.txt')))
  const job = await s.resume(first.id, { answer: 'discard' })
  assert.equal(job.status, 'approved', job.reason)
  assert.ok(!existsSync(join(first.worktree, 'stray-change.txt')), 'a mudança indevida saiu da worktree')
  assert.ok(existsSync(join(job.jobDir, 'discarded', '1', 'stray-change.txt')), 'a mudança indevida tem cópia na pasta do job')
  assert.equal(callsOf(s.fake.calls(), 'task-create').filter((c) => /Build/.test(flagOf(c, '--task-title'))).length, 1, 'não refaz o build')
})

test('failed: resume recomeça da etapa que falhou (o intake não roda de novo)', async () => {
  const s = session({ roles: { builder: [{ exit: true }, BUILD_OK] } })
  const first = await s.run()
  assert.equal(first.status, 'failed')
  assert.deepEqual(first.cursor, { stage: 2, round: 1, step: 0, stageId: 'rounds' })
  const job = await s.resume(first.id)
  assert.equal(job.status, 'approved', job.reason)
  const titles = callsOf(s.fake.calls(), 'task-create').map((c) => flagOf(c, '--task-title'))
  assert.equal(titles.filter((t) => /Intake/.test(t)).length, 1)
  assert.equal(titles.filter((t) => /Build/.test(t)).length, 2)
})

test('planResume: mensagens claras para o que não dá para retomar', () => {
  const def = loadFactory('feature')
  assert.throws(() => planResume({ status: 'approved' }, def), /já terminou/)
  assert.throws(() => planResume({ status: 'running', cursor: { stage: 1 } }, def), /--force/)
  assert.deepEqual(planResume({ status: 'running', cursor: { stage: 1 } }, def, { force: true }).start, { stage: 1 })
  assert.throws(() => planResume({ status: 'needs_info' }, def), /--info/)
  const esc = { status: 'escalated', rounds: 3, pending: { kind: 'decision', question: 'Aprovar?', options: ['approve', 'reject', 'another-round'], cursor: { stage: 3 } } }
  assert.throws(() => planResume(esc, def), /Aprovar\?\nResponda com --answer <approve\|reject\|another-round>/)
  assert.throws(() => planResume(esc, def, { answer: 'talvez' }), /não é uma das opções/)
  const stage = { status: 'escalated', pending: { kind: 'stage', question: 'Qual API?', options: ['continue', 'reject'], cursor: { stage: 1 } } }
  assert.equal(planResume(esc, def, { answer: 'approve, pode seguir' }).start.finish, 'approved')
  assert.throws(() => planResume(esc, def, { answer: 'approved' }), /não é uma das opções/)
  const p = planResume(stage, def, { answer: 'continue', info: 'Use a v2.' })
  assert.deepEqual(p.start, { stage: 1 })
  assert.equal(p.feedback, 'Human answer: Use a v2.')
})

test('CLI: list --json e resume com o orca falso no PATH', () => {
  const repo = featureRepo()
  const fake = fakeOrca({ roles: { intake: [{ verdict: 'NEEDS_INFO' }, { verdict: 'ACCEPT' }], builder: [BUILD_OK] } })
  const env = { ...fake.env, PATH: `${FAKE_ORCA_DIR}${delimiter}${process.env.PATH}` }
  const cli = (...a) => spawnSync(process.execPath, [join(ROOT, 'bin/factory.js'), ...a], { cwd: repo, encoding: 'utf8', env })
  let r = cli('run', '--type', 'feature', '--card', CARD, '--id', 'csv', '--agent', 'builder=claude:opus')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Para continuar: factory resume csv --info/)
  r = cli('list', '--json')
  const listed = JSON.parse(r.stdout)
  assert.deepEqual(listed.factories.map((f) => f.type).sort(), ['feature', 'sustentacao'])
  assert.equal(listed.jobs[0].id, 'csv')
  assert.equal(listed.jobs[0].status, 'needs_info')
  r = cli('resume', 'csv', '--info', 'mais detalhes')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Status: approved/)
  const builder = callsOf(fake.calls(), 'worker-start').find((c) => flagOf(c, '--model') === 'opus')
  assert.ok(builder, 'o resume manteve o --agent do run original')
})

test('resume de outro terminal (o do painel): assume a Run com run-use antes de mexer nela', async () => {
  const { OrcaCli } = await import('../src/orca-adapter.js')
  const s = session({ roles: { builder: [BUILD_OK], 'reviewer-code': [{ verdict: 'CHANGES' }] } })
  const first = await s.run()
  assert.equal(first.status, 'escalated')
  // A resposta foi dada no kanban do Orca, em texto livre.
  spawnSync(FAKE_ORCA, ['orchestration', 'gate-resolve', '--id', first.orca.gates[0].id, '--resolution', 'Approve, pode seguir', '--json'], { env: s.fake.env })
  const panel = new OrcaCli({ bin: FAKE_ORCA, env: { ...s.fake.env, ORCA_TERMINAL_HANDLE: 'term_painel' }, pollMs: 5 })
  const job = await resumeJob({ def: loadFactory('feature'), repo: s.repo, orca: panel, jobId: first.id, log: () => {}, stageTimeoutMs: 5000 })
  assert.equal(job.status, 'approved', job.reason)
  assert.equal(job.approvedBy, 'human')
  const calls = s.fake.calls()
  assert.equal(callsOf(calls, 'run-use').length, 1)
  assert.ok(callsOf(calls, 'gate-list').every((c) => c.includes('--full')), 'só o --full traz a resolution')
  const closed = callsOf(calls, 'task-update').find((c) => flagOf(c, '--id') === first.orca.gates[0].taskId)
  assert.equal(flagOf(closed, '--status'), 'completed', 'a Task da decisão humana não fica pendurada na Run')
})

test('sem run-use o Orca falso recusa (consumer_fenced), como o real', () => {
  const fake = fakeOrca({})
  const r1 = spawnSync(FAKE_ORCA, ['orchestration', 'run-create', '--objective', 'x', '--json'], { env: fake.env, encoding: 'utf8' })
  const runId = JSON.parse(r1.stdout).result.runId
  const other = { ...fake.env, ORCA_TERMINAL_HANDLE: 'term_outro' }
  const r2 = spawnSync(FAKE_ORCA, ['orchestration', 'task-create', '--run', runId, '--spec-file', FAKE_ORCA, '--task-title', 't', '--display-name', 't', '--json'], { env: other, encoding: 'utf8' })
  assert.match(r2.stderr, /consumer_fenced/)
})

test('worker que estoura o tempo é parado (worker-stop) e a Task é marcada failed', async () => {
  const s = session({ roles: { intake: [{ verdict: 'ACCEPT', pendingPolls: 100000 }] } })
  const fake = s.fake
  const job = await runJob({ def: loadFactory('feature'), repo: s.repo, card: CARD, orca: fake.orca, log: () => {}, stageTimeoutMs: 300 })
  assert.equal(job.status, 'failed')
  assert.match(job.reason, /timeout/)
  assert.equal(callsOf(fake.calls(), 'worker-stop').length, 1)
  assert.ok(callsOf(fake.calls(), 'task-update').some((c) => flagOf(c, '--status') === 'failed'))
})

test('discard desfaz só o que o revisor mexeu: o trabalho do builder (sem commit) continua e vai num commit', async () => {
  const BUILD_UNCOMMITTED = { verdict: 'DONE', files: { 'feature.txt': 'csv\n' }, commit: false }
  const s = session({ roles: { builder: [BUILD_UNCOMMITTED], 'reviewer-code': [{ verdict: 'PASS', mutate: true }, { verdict: 'PASS' }] } })
  const first = await s.run()
  assert.equal(first.pending?.kind, 'violation', first.reason)
  assert.deepEqual(first.pending.files, ['stray-change.txt'])
  const job = await s.resume(first.id, { answer: 'discard' })
  assert.equal(job.status, 'approved', job.reason)
  assert.equal(readFileSync(join(first.worktree, 'feature.txt'), 'utf8'), 'csv\n')
  assert.ok(!existsSync(join(first.worktree, 'stray-change.txt')))
  assert.match(git(first.worktree, 'log', '--format=%s', '-1', '--', 'feature.txt'), /factory: builder left uncommitted changes/)
  assert.equal(git(first.worktree, 'status', '--porcelain'), '')
})

test('job antigo sem lang: o resume fixa o idioma de quem retoma (não cai no inglês dos prompts)', async () => {
  const s = session({ roles: { intake: [{ verdict: 'NEEDS_INFO' }, { verdict: 'ACCEPT' }], builder: [BUILD_OK] } })
  const first = await s.run()
  const { writeJob, readJob } = await import('../src/job.js')
  writeJob(s.repo, { ...readJob(s.repo, first.id), lang: null })
  const job = await s.resume(first.id, { info: 'mais contexto' })
  assert.equal(job.lang, 'pt-BR')
})
