import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { applyAgentOverrides, loadFactory, loadFactoryFile, validateFactory, FactoryDefError, PKG_ROOT } from '../src/factory-def.js'
import { tmp } from './helpers.js'

const feature = () => JSON.parse(readFileSync(join(PKG_ROOT, 'factories/feature.json'), 'utf8'))
const problemsOf = (def) => {
  try {
    validateFactory(def, { root: PKG_ROOT })
    return []
  } catch (e) {
    assert.ok(e instanceof FactoryDefError, e.message)
    return e.problems
  }
}

test('os dois templates embutidos são válidos', () => {
  for (const t of ['feature', 'sustentacao']) {
    const def = loadFactory(t)
    assert.equal(def.id, t)
  }
})

test('defaults: builder e revisores de famílias diferentes', () => {
  for (const t of ['feature', 'sustentacao']) {
    const { roles } = loadFactory(t)
    for (const [id, r] of Object.entries(roles)) {
      if (id.startsWith('reviewer')) assert.notEqual(r.family, roles.builder.family, `${t}: ${id}`)
    }
    assert.notEqual(roles.approver.family, roles.builder.family)
  }
})

test('sustentação exige teste de regressão no gate e entrega a nota de causa raiz', () => {
  const def = loadFactory('sustentacao')
  assert.equal(def.gate.regression.required, true)
  assert.deepEqual(def.outputs.notes, ['root-cause.md'])
  assert.equal(def.roles.reproducer.access, 'tests-only')
})

test('erro claro: campo desconhecido e campo obrigatório ausente', () => {
  const def = feature()
  def.colour = 'blue'
  delete def.gate
  const p = problemsOf(def)
  assert.ok(p.some((x) => /campo desconhecido: "colour"/.test(x)), p.join('\n'))
  assert.ok(p.some((x) => /campo obrigatório ausente: "gate"/.test(x)), p.join('\n'))
})

test('erro claro: kind de etapa inválido', () => {
  const def = feature()
  def.stages[0].kind = 'robot'
  const p = problemsOf(def)
  assert.ok(p.some((x) => /\$\.stages\[0\].*kind "robot" inválido/.test(x)), p.join('\n'))
})

test('erro claro: papel inexistente, veredito fora de values e surface não declarada', () => {
  const def = feature()
  def.stages[1].role = 'ghost'
  def.stages[0].verdict.pass = ['YES']
  def.stages[2].steps[2].reviewers.push({ role: 'reviewer-code', when: 'surface:data' })
  const p = problemsOf(def)
  assert.ok(p.some((x) => /papel "ghost" não existe/.test(x)), p.join('\n'))
  assert.ok(p.some((x) => /"YES" não está em values/.test(x)), p.join('\n'))
  assert.ok(p.some((x) => /superfície "data"/.test(x)), p.join('\n'))
})

test('erro claro: revisor precisa ser somente leitura; loop precisa de builder', () => {
  const def = feature()
  def.roles['reviewer-code'].access = 'write'
  def.roles.builder.access = 'read-only'
  const p = problemsOf(def)
  assert.ok(p.some((x) => /revisor "reviewer-code" precisa de access read-only/.test(x)), p.join('\n'))
  assert.ok(p.some((x) => /papel de access write/.test(x)), p.join('\n'))
})

test('erro claro: agente com caracteres inválidos e prompt inexistente', () => {
  const def = feature()
  def.roles.builder.agent = 'Codex CLI'
  def.roles.spec.prompt = 'roles/nao-existe.md'
  let p = problemsOf(def)
  assert.ok(p.some((x) => /roles\.builder\.agent/.test(x)), p.join('\n'))
  def.roles.builder.agent = 'codex'
  p = problemsOf(def)
  assert.ok(p.some((x) => /arquivo não encontrado: roles\/nao-existe.md/.test(x)), p.join('\n'))
})

test('pr draft sem loop é recusado; fábrica review-only/spike com pr none é aceita', () => {
  const spike = {
    id: 'spike',
    version: 1,
    title: 'Spike',
    roles: { researcher: { prompt: 'roles/spec.md', agent: 'claude', access: 'read-only' } },
    stages: [{ id: 'research', kind: 'agent', role: 'researcher', artifact: 'report.md', verdict: { values: ['DONE'], pass: ['DONE'] } }],
    gate: {},
    outputs: { pr: 'none', notes: ['report.md'] },
  }
  assert.deepEqual(problemsOf(spike), [])
  assert.ok(problemsOf({ ...spike, outputs: { pr: 'draft' } }).some((x) => /exige um loop/.test(x)))
})

test('fábrica do repositório alvo tem precedência e é validada ao carregar', () => {
  const repo = tmp('osf-def-')
  mkdirSync(join(repo, 'factory', 'factories'), { recursive: true })
  mkdirSync(join(repo, 'factory', 'roles'), { recursive: true })
  writeFileSync(join(repo, 'factory', 'roles', 'x.md'), 'papel x\n')
  const bad = { id: 'feature', version: 2 }
  writeFileSync(join(repo, 'factory', 'factories', 'feature.json'), JSON.stringify(bad))
  assert.throws(() => loadFactory('feature', { repo }), /Fábrica inválida[\s\S]*version/)
  writeFileSync(join(repo, 'factory', 'factories', 'broken.json'), '{ nope')
  assert.throws(() => loadFactoryFile(join(repo, 'factory', 'factories', 'broken.json')), /JSON inválido/)
  assert.throws(() => loadFactory('nao-existe'), /Tipo de fábrica desconhecido.*feature.*sustentacao/)
})

test('--agent papel=id[:modelo] troca agente e modelo; o modelo pode conter ":"', () => {
  const def = applyAgentOverrides(loadFactory('feature'), ['builder=claude:opus', 'reviewer-code=pi:openrouter/model:high'])
  assert.deepEqual([def.roles.builder.agent, def.roles.builder.model], ['claude', 'opus'])
  assert.deepEqual([def.roles['reviewer-code'].agent, def.roles['reviewer-code'].model], ['pi', 'openrouter/model:high'])
  assert.throws(() => applyAgentOverrides(def, ['ghost=claude']), /papel "ghost" não existe/)
  assert.throws(() => applyAgentOverrides(def, ['builder']), /Formato: papel=agente/)
})
