// O engine dirigindo um `orca` FALSO (test/fake-orca/orca) que grava as chamadas e simula
// workers (artefato com veredito, commits na worktree, worker_done).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { applyAgentOverrides, loadFactory } from '../src/factory-def.js'
import { reportJob, resumeJob, runJob, isTestFile } from '../src/engine.js'
import { REGRESSION_TEST, ROOT, FAKE_ORCA_DIR, bugRepo, callsOf, fakeOrca, featureRepo, flagOf, git } from './helpers.js'

const CARD = 'Exportar relatório em CSV\n\nComo analista, quero exportar o relatório em CSV.\nCritério: o arquivo feature.txt existe.'
const BUILD_OK = { verdict: 'DONE', files: { 'feature.txt': 'csv\n' }, commitMessage: 'feat: exporta csv' }

async function run(type, scenario, { repo = featureRepo(), card = CARD, agents = [], ...rest } = {}) {
  const fake = fakeOrca(scenario)
  const logs = []
  const def = applyAgentOverrides(loadFactory(type), agents)
  const job = await runJob({ def, repo, card, orca: fake.orca, log: (m) => logs.push(m), stageTimeoutMs: 5000, ...rest })
  const read = (f) => readFileSync(join(job.jobDir, f), 'utf8')
  return { job, repo, calls: fake.calls(), read, logs, exists: (f) => existsSync(join(job.jobDir, f)) }
}

test('feature, caminho feliz: APPROVE com os artefatos do contrato', async () => {
  const { job, calls, read, exists } = await run('feature', { roles: { builder: [BUILD_OK] } })
  assert.equal(job.status, 'approved', job.reason)
  assert.equal(job.rounds, 1)
  assert.equal(job.id, 'exportar-relatorio-em-csv')
  for (const f of ['job.json', 'intake.md', 'spec.md', 'round-1/build.md', 'round-1/gate.txt', 'round-1/review-reviewer-code.md', 'decision.md']) {
    assert.ok(exists(f), `falta ${f}`)
  }
  assert.ok(!exists('round-1/review-reviewer-ux.md'), 'ux só roda com a superfície ui')
  const saved = JSON.parse(read('job.json'))
  for (const k of ['id', 'type', 'title', 'card', 'base', 'head', 'status', 'rounds']) assert.ok(k in saved, `job.json sem ${k}`)
  assert.deepEqual([saved.type, saved.base, saved.head, saved.status], ['feature', 'main', 'factory/exportar-relatorio-em-csv', 'approved'])
  assert.match(read('round-1/gate.txt'), /GATE_RESULT: PASS/)

  assert.equal(callsOf(calls, 'run-create').length, 1)
  const starts = callsOf(calls, 'worker-start')
  assert.deepEqual(starts.map((c) => flagOf(c, '--agent')), ['claude', 'claude', 'codex', 'antigravity', 'claude'])
  // cada worker recebe uma Task criada antes, na mesma Run
  const runId = flagOf(starts[0], '--run')
  assert.ok(starts.every((c) => flagOf(c, '--run') === runId))
  assert.equal(job.pr.status, 'not_opened', 'PR só com --open-pr')
  assert.ok(!calls.some((c) => c[1] === 'gate-create'))
})

test('feature: superfícies ui + security disparam os três revisores em paralelo', async () => {
  const { job, calls, exists } = await run('feature', {
    roles: { intake: [{ verdict: 'ACCEPT', fields: { RISK: 'medium', SURFACES: 'ui, security' } }], builder: [BUILD_OK] },
  })
  assert.equal(job.status, 'approved', job.reason)
  for (const r of ['code', 'security', 'ux']) assert.ok(exists(`round-1/review-reviewer-${r}.md`))
  const reviewTasks = callsOf(calls, 'task-create').filter((c) => /Review/.test(flagOf(c, '--task-title')))
  const deps = new Set(reviewTasks.map((c) => flagOf(c, '--deps')))
  assert.equal(reviewTasks.length, 3)
  assert.equal(deps.size, 1, 'os três revisores dependem da mesma Task (o gate)')
})

test('feature: gate falha na rodada 1, builder recebe a saída, passa na rodada 2', async () => {
  const { job, read, calls } = await run('feature', {
    roles: { builder: [{ verdict: 'DONE', files: { 'other.txt': 'x\n' } }, BUILD_OK] },
  })
  assert.equal(job.status, 'approved', job.reason)
  assert.equal(job.rounds, 2)
  assert.match(read('round-1/gate.txt'), /GATE_RESULT: FAIL/)
  assert.match(read('round-2/gate.txt'), /GATE_RESULT: PASS/)
  assert.equal(readdirSync(join(job.jobDir, 'round-1')).filter((f) => f.startsWith('review-')).length, 0, 'nenhum revisor sobre build quebrado')
  const secondBuildSpec = readFileSync(flagOf(callsOf(calls, 'task-create').filter((c) => /Build/.test(flagOf(c, '--task-title')))[1], '--spec-file'), 'utf8')
  assert.match(secondBuildSpec, /The gate failed in round 1/)
  assert.match(secondBuildSpec, /falta feature.txt/)
  // a etapa gate aparece na Run como Task atualizada pelo engine
  assert.ok(callsOf(calls, 'task-update').some((c) => flagOf(c, '--status') === 'failed'))
})

test('feature: rodadas esgotadas → ESCALATE com decision gate (APPROVE do aprovador não vale)', async () => {
  const { job, read, calls } = await run('feature', {
    roles: {
      builder: [BUILD_OK],
      'reviewer-code': [{ verdict: 'CHANGES', findings: ['[high] src/export.js:10 não trata lista vazia'] }],
      approver: [{ verdict: 'APPROVE' }],
    },
  })
  assert.equal(job.status, 'escalated')
  assert.equal(job.rounds, 3)
  assert.match(job.reason, /rodadas esgotadas/)
  const gates = calls.filter((c) => c[1] === 'gate-create')
  assert.equal(gates.length, 1)
  assert.deepEqual(JSON.parse(flagOf(gates[0], '--options')), ['approve', 'reject', 'another-round'])
  assert.equal(job.orca.gates.length, 1)
  assert.match(read('decision.md'), /Engine note/)
  // achados do revisor chegam ao builder da rodada seguinte
  const builds = callsOf(calls, 'task-create').filter((c) => /Build/.test(flagOf(c, '--task-title')))
  assert.equal(builds.length, 3)
  assert.match(readFileSync(flagOf(builds[1], '--spec-file'), 'utf8'), /\[high\] src\/export.js:10 não trata lista vazia/)
})

test('feature: intake NEEDS_INFO para o job antes da spec', async () => {
  const { job, calls, exists } = await run('feature', {
    roles: { intake: [{ verdict: 'NEEDS_INFO', fields: { RISK: 'low', SURFACES: 'none' } }] },
  })
  assert.equal(job.status, 'needs_info')
  assert.equal(callsOf(calls, 'worker-start').length, 1)
  assert.ok(exists('intake.md'))
  assert.ok(!exists('spec.md'))
})

test('feature: revisor que muda a árvore é pego (somente leitura) e o job escala', async () => {
  const { job } = await run('feature', { roles: { builder: [BUILD_OK], 'reviewer-code': [{ verdict: 'PASS', mutate: true }] } })
  assert.equal(job.status, 'escalated')
  assert.match(job.reason, /somente leitura e mudou a worktree: stray-change.txt/)
})

test('feature: worker que sai sem worker_done falha o job (escalation lida com check --peek)', async () => {
  const { job, calls } = await run('feature', { roles: { intake: [{ exit: true }] } })
  assert.equal(job.status, 'failed')
  assert.match(job.reason, /escalation/)
  const peek = callsOf(calls, 'check')
  assert.ok(peek.length >= 1)
  assert.ok(peek[0].includes('--peek') && peek[0].includes('--wait'), 'o engine nunca consome a caixa do coordenador')
})

test('feature: engine espera a Task assentar (worker demora algumas consultas)', async () => {
  const { job, calls } = await run('feature', { roles: { intake: [{ verdict: 'ACCEPT', pendingPolls: 3 }], builder: [BUILD_OK] } })
  assert.equal(job.status, 'approved', job.reason)
  assert.ok(callsOf(calls, 'task-list').length >= 4)
})

test('feature: artefato sem VERDICT válido falha com mensagem clara', async () => {
  const { job } = await run('feature', { roles: { spec: [{ verdict: 'MAYBE' }] } })
  assert.equal(job.status, 'failed')
  assert.match(job.reason, /VERDICT ausente ou inválido em spec.md/)
})

test('feature: --agent troca o agente e o modelo do builder', async () => {
  const { job, calls } = await run('feature', { roles: { builder: [BUILD_OK] } }, { agents: ['builder=claude:opus-x'] })
  assert.equal(job.status, 'approved', job.reason)
  const build = callsOf(calls, 'worker-start')[2]
  assert.deepEqual([flagOf(build, '--agent'), flagOf(build, '--model')], ['claude', 'opus-x'])
})

test('feature: sem o gate commitado no base, o job falha antes de chamar o Orca', async () => {
  const repo = featureRepo()
  git(repo, 'rm', '-q', 'factory/checks.sh')
  git(repo, 'commit', '-q', '-m', 'chore: remove gate')
  const { job, calls } = await run('feature', {}, { repo })
  assert.equal(job.status, 'failed')
  assert.match(job.reason, /factory init/)
  assert.equal(calls.length, 0)
})

test('sustentação, caminho feliz: teste de regressão falha no base e passa com a correção', async () => {
  const { job, read, exists } = await run(
    'sustentacao',
    {
      roles: {
        triage: [{ verdict: 'ACCEPT', fields: { SEVERITY: 'sev2', RISK: 'low', SURFACES: 'none' } }],
        reproducer: [{ verdict: 'REPRODUCED', files: { 'tests/sum_test.sh': REGRESSION_TEST }, fields: { TEST_FILES: 'tests/sum_test.sh', TEST_COMMAND: 'sh tests/sum_test.sh' } }],
        builder: [{ verdict: 'DONE', files: { 'src/sum.sh': 'echo $(( $1 + $2 ))\n' }, commitMessage: 'fix: soma' }],
      },
    },
    { repo: bugRepo(), card: 'Bug: soma de 2 e 3 devolve -1\n\nEsperado: 5.' },
  )
  assert.equal(job.status, 'approved', job.reason)
  for (const f of ['triage.md', 'repro.md', 'root-cause.md', 'round-1/build.md', 'round-1/gate.txt', 'round-1/review-reviewer-code.md', 'decision.md']) {
    assert.ok(exists(f), `falta ${f}`)
  }
  const gate = read('round-1/gate.txt')
  assert.match(gate, /failed on the base/)
  assert.match(gate, /passed on the job branch/)
  assert.equal(job.fields.SEVERITY, 'sev2')
})

test('sustentação: correção que não tem teste que falha no base não passa o gate e escala', async () => {
  const { job, read } = await run(
    'sustentacao',
    {
      roles: {
        reproducer: [{ verdict: 'REPRODUCED', files: { 'tests/noop_test.sh': 'exit 0\n' }, fields: { TEST_COMMAND: 'sh tests/noop_test.sh' } }],
        builder: [{ verdict: 'DONE', files: { 'src/sum.sh': 'echo $(( $1 + $2 ))\n' } }],
      },
    },
    { repo: bugRepo(), card: 'Bug: soma errada' },
  )
  assert.equal(job.status, 'escalated')
  assert.equal(job.rounds, 3)
  assert.match(read('round-1/gate.txt'), /PASSES on the base/)
})

test('sustentação: reprodutor que mexe em código de produção é barrado (tests-only)', async () => {
  const { job } = await run(
    'sustentacao',
    { roles: { reproducer: [{ verdict: 'REPRODUCED', files: { 'src/sum.sh': 'echo 5\n', 'tests/sum_test.sh': REGRESSION_TEST } }] } },
    { repo: bugRepo(), card: 'Bug: soma errada' },
  )
  assert.equal(job.status, 'escalated')
  assert.match(job.reason, /só pode mudar testes e mudou: src\/sum.sh/)
})

test('sustentação: NOT_REPRODUCED termina sem correção', async () => {
  const { job, calls } = await run('sustentacao', { roles: { reproducer: [{ verdict: 'NOT_REPRODUCED' }] } }, { repo: bugRepo(), card: 'Bug: às vezes falha' })
  assert.equal(job.status, 'not_reproduced')
  assert.equal(callsOf(calls, 'worker-start').length, 2)
})

test('CLI: factory run com o orca falso no PATH, depois factory status', () => {
  const repo = featureRepo()
  const fake = fakeOrca({ roles: { builder: [BUILD_OK] } })
  const env = { ...fake.env, PATH: `${FAKE_ORCA_DIR}${delimiter}${process.env.PATH}` }
  const cli = (...a) => spawnSync(process.execPath, [join(ROOT, 'bin/factory.js'), ...a], { cwd: repo, encoding: 'utf8', env })
  let r = cli('run', '--type', 'feature', '--card', CARD, '--id', 'CARD-7 csv')
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /Status: approved/)
  assert.match(r.stderr, /\[factory\] → Intake/)
  r = cli('status', 'card-7-csv')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Job card-7-csv \(feature\)/)
  assert.match(r.stdout, /round-1\/gate.txt/)
  assert.match(r.stdout, /Tasks no Orca:/)
  assert.ok(fake.calls().length > 0)
})

test('isTestFile reconhece convenções comuns e recusa código de produção, CI e utilitários', () => {
  for (const f of ['tests/a.sh', 'src/__tests__/x.js', 'a.test.ts', 'b_spec.rb', 'test_c.py', 'FooTest.java', 'spec/models/user_spec.rb', 'tests/fixtures/data.json']) assert.ok(isTestFile(f), f)
  for (const f of ['src/sum.sh', 'latest.js', 'inspect.go', 'README.md', '.github/workflows/test.yml', 'config/test.env', 'src/test-utils.ts', '.gitlab-ci.yml', 'tests/../.github/workflows/x.yml']) assert.ok(!isTestFile(f), f)
})

test('tracker recebe início, cada etapa e o fim; falha do tracker não derruba o job', async () => {
  const events = []
  const tracker = {
    name: 'memoria',
    async comment(job, e) {
      events.push(`${e.kind}:${e.stage}:${e.verdict ?? job.status}`)
      if (e.stage === 'spec') throw new Error('tracker fora do ar')
    },
  }
  const { job, logs } = await run('feature', { roles: { builder: [BUILD_OK] } }, { tracker })
  assert.equal(job.status, 'approved', job.reason)
  assert.deepEqual(events, [
    'start:start:running', 'stage:intake:ACCEPT', 'stage:spec:READY', 'stage:build:DONE',
    'stage:gate:PASS', 'stage:review:PASS', 'stage:approve:APPROVE', 'end:end:approved',
  ])
  assert.ok(logs.some((l) => /tracker fora do ar/.test(l)))
})

// O delivery-lens real, se estiver ao lado (ou em DELIVERY_LENS_BIN): o narrador escreve
// narrative.json e o relatório sai com os fluxos dele.
const LENS_BIN = process.env.DELIVERY_LENS_BIN ?? join(ROOT, '..', 'delivery-lens', 'bin', 'delivery-lens.js')
const withLens = async (fn) => {
  const { mkdtempSync, symlinkSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const bin = mkdtempSync(join(tmpdir(), 'osf-lens-bin-'))
  symlinkSync(LENS_BIN, join(bin, 'delivery-lens'))
  const old = process.env.PATH
  process.env.PATH = `${bin}${delimiter}${old}`
  try {
    return await fn()
  } finally {
    process.env.PATH = old
  }
}
const NARRATIVE = {
  version: '1',
  agent: { name: 'fake-narrator' },
  summary: { requested: 'Exportar o relatório em CSV.', delivered: 'Cria feature.txt com o CSV.' },
  flows: [{
    id: 'export-csv',
    title: 'Exportar CSV',
    participants: [{ id: 'u', label: 'Analista', kind: 'actor' }, { id: 'app', label: 'App' }],
    steps: [{ from: 'u', to: 'app', message: 'exportar CSV', changed: true, files: ['feature.txt'] }],
  }],
}

test('relatório: o narrador escreve narrative.json e o render usa a narrativa', { skip: !existsSync(LENS_BIN) && 'delivery-lens não encontrado' }, async () => {
  const { job, calls, read, exists } = await withLens(() =>
    run('feature', { roles: { builder: [BUILD_OK], narrator: [{ verdict: 'DONE', jobFiles: { 'narrative.json': NARRATIVE } }] } }),
  )
  assert.equal(job.status, 'approved', job.reason)
  assert.equal(job.report, 'report.html')
  assert.equal(job.reportNarrative, 'narrative.json')
  assert.ok(exists('narrative.md') && exists('narrative.json') && exists('lens.json'))
  assert.match(read('report.html'), /Exportar CSV/)
  const starts = callsOf(calls, 'worker-start')
  assert.equal(starts.length, 6, 'intake, spec, builder, revisor, aprovador e narrador')
  assert.equal(flagOf(starts.at(-1), '--agent'), 'claude')
})

test('relatório: narrativa inválida não derruba o relatório, que sai só com o extraído', { skip: !existsSync(LENS_BIN) && 'delivery-lens não encontrado' }, async () => {
  const bad = { ...NARRATIVE, flows: [{ ...NARRATIVE.flows[0], steps: [{ from: 'u', to: 'ninguem', message: 'x' }] }] }
  const { job, logs, exists } = await withLens(() =>
    run('feature', { roles: { builder: [BUILD_OK], narrator: [{ verdict: 'DONE', jobFiles: { 'narrative.json': bad } }] } }),
  )
  assert.equal(job.report, 'report.html')
  assert.equal(job.reportNarrative, null)
  assert.ok(exists('report.html'))
  assert.ok(logs.some((l) => /narrativa inválida/.test(l)))
})

test('relatório: job que não chegou ao código não chama o narrador', { skip: !existsSync(LENS_BIN) && 'delivery-lens não encontrado' }, async () => {
  const { job, calls } = await withLens(() => run('feature', { roles: { intake: [{ verdict: 'NEEDS_INFO' }] } }))
  assert.equal(job.status, 'needs_info')
  assert.equal(callsOf(calls, 'worker-start').length, 1, 'só o intake rodou; sem narrador')
})

test('relatório: approve na decisão humana roda o narrador sem quebrar; factory report refaz o relatório', { skip: !existsSync(LENS_BIN) && 'delivery-lens não encontrado' }, async () => {
  const fake = fakeOrca({ roles: { builder: [BUILD_OK], approver: [{ verdict: 'ESCALATE', fields: { QUESTION: 'Aprova?' } }], narrator: [{ verdict: 'DONE', jobFiles: { 'narrative.json': NARRATIVE } }] } })
  const repo = featureRepo()
  const def = loadFactory('feature')
  const common = { def, repo, orca: fake.orca, log: () => {}, stageTimeoutMs: 5000 }
  await withLens(async () => {
    const first = await runJob({ ...common, card: CARD })
    assert.equal(first.status, 'escalated')
    const job = await resumeJob({ ...common, jobId: first.id, answer: 'approve' })
    assert.equal(job.status, 'approved', job.reason)
    assert.equal(job.report, 'report.html')
    assert.equal(job.reportNarrative, 'narrative.json')
    const again = await reportJob({ ...common, jobId: first.id })
    assert.equal(again.status, 'approved')
    assert.equal(again.report, 'report.html')
  })
})
