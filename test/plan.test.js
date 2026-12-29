import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { applyAgentOverrides, loadFactory } from '../src/factory-def.js'
import { buildPlan, formatPlan } from '../src/plan.js'
import { ROOT, flagOf } from './helpers.js'

const cmds = (plan) => plan.steps.flatMap((s) => s.commands)
const orcaCmds = (plan, sub) => cmds(plan).filter((c) => c[0] === 'orca' && c[2] === sub)

test('plan feature: worktree, Run, uma Task + worker por etapa, gate pelo engine, decision gate', () => {
  const plan = buildPlan({ def: loadFactory('feature'), card: 'Exportar relatório em CSV\n\nCritérios: ...', repo: '/repo', base: 'main' })
  assert.equal(plan.jobId, 'exportar-relatorio-em-csv')
  assert.equal(orcaCmds(plan, 'run-create').length, 1)
  const wc = cmds(plan).find((c) => c[1] === 'worktree')
  assert.deepEqual(wc.slice(0, 3), ['orca', 'worktree', 'create'])
  assert.equal(flagOf(wc, '--branch'), 'factory/exportar-relatorio-em-csv')
  assert.equal(flagOf(wc, '--base-branch'), 'main')

  const starts = orcaCmds(plan, 'worker-start')
  assert.deepEqual(
    starts.map((c) => flagOf(c, '--agent')),
    ['claude', 'claude', 'codex', 'antigravity', 'antigravity', 'antigravity', 'claude'],
  )
  for (const s of starts) {
    assert.equal(flagOf(s, '--worktree'), 'branch:factory/exportar-relatorio-em-csv')
    assert.equal(flagOf(s, '--environment'), 'local')
    assert.ok(!s.includes('--model'), 'sem modelo explícito por padrão')
  }
  // spec depende do intake
  const tc = orcaCmds(plan, 'task-create')
  assert.deepEqual(JSON.parse(flagOf(tc[1], '--deps')), ['<task:intake>'])
  // gate é script do base, não worker
  const gate = plan.steps.find((s) => s.kind === 'gate')
  assert.deepEqual(gate.commands[0].slice(0, 5), ['git', '-C', '/repo', 'show', 'main:factory/checks.sh'])
  assert.ok(gate.commands[1].includes('FACTORY_REGRESSION=0'))
  assert.equal(orcaCmds(plan, 'gate-create').length, 1)
  assert.match(formatPlan(plan), /em paralelo/)
})

test('plan sustentação: triagem → reprodução → causa raiz → correção → gate com regressão', () => {
  const plan = buildPlan({ def: loadFactory('sustentacao'), card: 'Bug: soma devolve valor errado', repo: '/repo', base: 'main' })
  const agents = plan.steps.filter((s) => s.kind === 'agent').map((s) => s.role)
  assert.deepEqual(agents, ['triage', 'reproducer', 'root-cause', 'builder', 'reviewer-code', 'reviewer-security', 'approver'])
  const gate = plan.steps.find((s) => s.kind === 'gate')
  assert.ok(gate.commands[1].includes('FACTORY_REGRESSION=1'))
  const repro = plan.steps.find((s) => s.role === 'reproducer')
  assert.equal(repro.access, 'tests-only')
  assert.equal(repro.artifact, 'repro.md')
  assert.match(plan.steps.at(-1).notes.join('\n'), /root-cause.md/)
})

test('plan aplica --agent papel=id:modelo e passa --model ao worker-start', () => {
  const def = applyAgentOverrides(loadFactory('feature'), ['builder=claude:opus-x', 'reviewer-code=codex'])
  const plan = buildPlan({ def, card: 'x', repo: '/repo', base: 'main' })
  const build = orcaCmds(plan, 'worker-start')[2]
  assert.equal(flagOf(build, '--agent'), 'claude')
  assert.equal(flagOf(build, '--model'), 'opus-x')
  assert.equal(flagOf(orcaCmds(plan, 'worker-start')[3], '--agent'), 'codex')
})

test('CLI: factory plan imprime o plano e não chama o orca', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'bin/factory.js'), 'plan', '--type', 'sustentacao', '--card', 'Bug no login'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: '/usr/bin:/bin', ORCA_TERMINAL_HANDLE: 'term_1' }, // sem orca no PATH; num terminal do Orca o motor é o orca
  })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Plano \(dry run\) — fábrica sustentacao/)
  assert.match(r.stdout, /orca orchestration worker-start/)
})

test('CLI: erro claro para tipo desconhecido e --agent inválido', () => {
  const run = (...a) => spawnSync(process.execPath, [join(ROOT, 'bin/factory.js'), ...a], { encoding: 'utf8' })
  let r = run('plan', '--type', 'nope', '--card', 'x')
  assert.equal(r.status, 2)
  assert.match(r.stderr, /Tipo de fábrica desconhecido/)
  r = run('plan', '--type', 'feature', '--card', 'x', '--agent', 'builder')
  assert.match(r.stderr, /--agent inválido/)
})
