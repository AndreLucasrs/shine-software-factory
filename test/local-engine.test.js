// Motor local: o engine sem Orca, com o CLI de um agente FALSO (test/fake-agent/agent) que lê o spec,
// escreve o artefato com o veredito do cenário, mexe na worktree e sai.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { applyAgentOverrides, loadFactory } from '../src/factory-def.js'
import { resumeJob, runJob } from '../src/engine.js'
import { LocalAgents } from '../src/local-adapter.js'
import { DEFAULT_AGENTS, agentArgv, expandTemplate, loadAgentMap, parseTemplate } from '../src/agents.js'
import { pickEngine } from '../src/cli.js'
import { buildPlan, formatPlan } from '../src/plan.js'
import { ROOT, featureRepo, tmp } from './helpers.js'

const FAKE_AGENT = join(ROOT, 'test', 'fake-agent', 'agent')
const CARD = 'Exportar relatório em CSV\n\nComo analista, quero exportar o relatório em CSV.\nCritério: o arquivo feature.txt existe.'
const BUILD_OK = { verdict: 'DONE', files: { 'feature.txt': 'csv\n' }, commitMessage: 'feat: exporta csv' }
const TEMPLATE = `${FAKE_AGENT} {prompt} [--model {model}]`

function fakeAgent(scenario = {}) {
  const dir = tmp('osf-agent-')
  const log = join(dir, 'calls.jsonl')
  const scen = join(dir, 'scenario.json')
  writeFileSync(scen, JSON.stringify(scenario))
  const env = { ...process.env, FAKE_AGENT_STATE: join(dir, 'state'), FAKE_AGENT_LOG: log, FAKE_AGENT_SCENARIO: scen }
  delete env.ORCA_TERMINAL_HANDLE
  delete env.FACTORY_ENGINE
  const withAgents = { ...env, FACTORY_AGENT_CLAUDE: TEMPLATE, FACTORY_AGENT_CODEX: TEMPLATE, FACTORY_AGENT_ANTIGRAVITY: TEMPLATE }
  return {
    env,
    state: join(dir, 'state'),
    adapter: (repo, extra = {}) => new LocalAgents({ repo, env: { ...withAgents, ...extra }, killGraceMs: 200 }),
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  }
}

function session(scenario, { agents = [], stageTimeoutMs = 20_000 } = {}) {
  const fake = fakeAgent(scenario)
  const repo = featureRepo()
  const def = applyAgentOverrides(loadFactory('feature'), agents)
  const logs = []
  const common = { def, repo, log: (m) => logs.push(m), stageTimeoutMs, handleSignals: false }
  return {
    fake, repo, def, logs,
    run: (o = {}) => runJob({ ...common, card: CARD, orca: fake.adapter(repo), ...o }),
    resume: (jobId, o = {}) => resumeJob({ ...common, jobId, orca: fake.adapter(repo), ...o }),
  }
}

const read = (job, f) => readFileSync(join(job.jobDir, f), 'utf8')
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('local, feature, caminho feliz: aprova sem Orca, worktree ao lado do repo, logs por etapa', async () => {
  const s = session({ roles: { builder: [BUILD_OK] } }, { agents: ['builder=codex:opus-x'] })
  const job = await s.run()
  assert.equal(job.status, 'approved', job.reason)
  assert.equal(job.engine, 'local')
  assert.match(job.orca.runId, /^local_run_/)
  assert.equal(realpathSync(job.worktree), realpathSync(join(dirname(s.repo), `${basename(s.repo)}-factory-${job.id}`)))
  for (const f of ['intake.md', 'spec.md', 'round-1/build.md', 'round-1/gate.txt', 'round-1/review-reviewer-code.md', 'decision.md']) assert.ok(existsSync(join(job.jobDir, f)), `falta ${f}`)
  assert.match(read(job, 'round-1/gate.txt'), /GATE_RESULT: PASS/)
  const calls = s.fake.calls()
  assert.deepEqual(calls.map((c) => c.role), ['intake', 'spec', 'builder', 'reviewer-code', 'approver'])
  assert.ok(calls.every((c) => c.cwd === job.worktree || c.cwd.endsWith(job.worktree)), 'o agente roda na worktree do job')
  // o spec é copiado para dentro da worktree (agentes presos ao cwd conseguem ler)
  assert.ok(calls.every((c) => c.specFile.startsWith(join(job.worktree, 'factory', 'jobs', job.id, '.tasks'))))
  const builder = calls.find((c) => c.role === 'builder')
  assert.deepEqual(builder.argv.slice(-2), ['--model', 'opus-x'])
  assert.ok(!calls.find((c) => c.role === 'intake').argv.includes('--model'), 'sem modelo, o grupo [--model] some')
  const spec = readFileSync(builder.specFile, 'utf8')
  assert.match(spec, /When you finish, exit\./)
  assert.doesNotMatch(spec, /worker_done/)
  const tasks = readdirSync(join(job.jobDir, '.tasks'))
  assert.ok(tasks.includes('03-build-r1-builder.log'), tasks.join(' '))
  assert.match(readFileSync(join(job.jobDir, '.tasks', '01-intake.log'), 'utf8'), /fake agent: intake/)
  assert.ok(tasks.includes('engine.log') && !tasks.includes('orca.log'))
  assert.equal(JSON.parse(read(job, 'job.json')).engine, 'local')
  assert.equal(JSON.parse(read(job, 'job.json')).process.heartbeatAt.length > 0, true)
})

test('local: gate falha na rodada 1, o builder recebe a saída e passa na rodada 2', async () => {
  const s = session({ roles: { builder: [{ verdict: 'DONE', files: { 'other.txt': 'x\n' } }, BUILD_OK] } })
  const job = await s.run()
  assert.equal(job.status, 'approved', job.reason)
  assert.equal(job.rounds, 2)
  assert.match(read(job, 'round-1/gate.txt'), /GATE_RESULT: FAIL/)
  const second = s.fake.calls().filter((c) => c.role === 'builder')[1]
  assert.match(readFileSync(second.specFile, 'utf8'), /The gate failed in round 1[\s\S]*falta feature.txt/)
})

test('local: rodadas esgotadas → escalated sem gate do Orca; resume --answer approve aprova', async () => {
  const changes = { verdict: 'CHANGES', findings: ['[high] src/export.js:10 não trata lista vazia'] }
  const s = session({ roles: { builder: [BUILD_OK], 'reviewer-code': [changes] } })
  const first = await s.run()
  assert.equal(first.status, 'escalated')
  assert.equal(first.pending.kind, 'decision')
  assert.match(first.orca.gates[0].id, /^local_gate_/)
  await assert.rejects(s.resume(first.id), /--answer <approve\|reject\|another-round>/, 'sem gate para ler: a resposta vem do --answer')
  const job = await s.resume(first.id, { answer: 'approve' })
  assert.equal(job.status, 'approved', job.reason)
  assert.equal(job.approvedBy, 'human')
  assert.equal(job.orca.gates.length, 0)
})

test('local: intake NEEDS_INFO → resume --info recomeça com o card completado', async () => {
  const s = session({ roles: { intake: [{ verdict: 'NEEDS_INFO', fields: { QUESTION: 'Qual separador?' } }, { verdict: 'ACCEPT' }], builder: [BUILD_OK] } })
  const first = await s.run()
  assert.equal(first.status, 'needs_info')
  const job = await s.resume(first.id, { info: 'Separador ponto e vírgula.' })
  assert.equal(job.status, 'approved', job.reason)
  const intakes = s.fake.calls().filter((c) => c.role === 'intake')
  assert.equal(intakes.length, 2)
  assert.match(readFileSync(intakes[1].specFile, 'utf8'), /Separador ponto e vírgula/)
})

test('local: etapa que passa do prazo mata o agente e os processos filhos', async () => {
  const s = session({ roles: { intake: [{ verdict: 'ACCEPT', sleepMs: 30_000, spawnChild: true }] } }, { stageTimeoutMs: 1500 })
  const started = Date.now()
  const job = await s.run()
  assert.ok(Date.now() - started < 15_000, 'não esperou o agente')
  assert.equal(job.status, 'failed')
  assert.match(job.reason, /timeout/)
  assert.match(job.reason, /não terminou em 1 min/)
  const pids = JSON.parse(readFileSync(join(s.fake.state, 'pids-intake.json'), 'utf8'))
  await new Promise((r) => setTimeout(r, 200))
  assert.ok(!alive(pids.agent), 'agente morto')
  assert.ok(!alive(pids.child), 'filho do agente morto (grupo de processos)')
})

test('local: agente que sai com erro falha a etapa com o código e o log', async () => {
  const s = session({ roles: { intake: [{ verdict: 'ACCEPT', exitCode: 3 }] } })
  const job = await s.run()
  assert.equal(job.status, 'failed')
  assert.match(job.reason, /saiu com 3 \(log: .*01-intake\.log\)/)
})

test('local: revisor que muda a árvore é pego pela foto da worktree (não pelas flags do agente)', async () => {
  const s = session({ roles: { builder: [BUILD_OK], 'reviewer-code': [{ verdict: 'PASS', mutate: true }] } })
  const job = await s.run()
  assert.equal(job.status, 'escalated')
  assert.match(job.reason, /somente leitura e mudou a worktree: stray-change.txt/)
  assert.equal(job.pending.kind, 'violation')
})

test('local: agente desconhecido para antes de criar worktree ou job, com os ids e como sobrescrever', async () => {
  const s = session({}, { agents: ['builder=kiro'] })
  await assert.rejects(s.run(), (e) => {
    assert.match(e.message, /"kiro" \(papel builder\)/)
    assert.match(e.message, /antigravity, claude, codex, copilot, cursor, gemini, opencode, pi/)
    assert.match(e.message, /factory\/agents\.json/)
    assert.match(e.message, /FACTORY_AGENT_KIRO/)
    return true
  })
  assert.ok(!existsSync(join(s.repo, 'factory', 'jobs')) || readdirSync(join(s.repo, 'factory', 'jobs')).length === 0)
})

test('local: comando que não está no PATH é avisado antes de começar', async () => {
  const fake = fakeAgent()
  const repo = featureRepo()
  const orca = fake.adapter(repo, { FACTORY_AGENT_CODEX: 'codex-que-nao-existe-xyz {prompt}' })
  await assert.rejects(runJob({ def: loadFactory('feature'), repo, card: CARD, orca, handleSignals: false }), /"codex-que-nao-existe-xyz" não está no PATH/)
})

test('agents: template com aspas e grupo opcional; agents.json e FACTORY_AGENT_<ID> sobrescrevem', () => {
  assert.deepEqual(parseTemplate('claude -p {prompt} --allowedTools "Bash,Read" [--model {model}]'), ['claude', '-p', '{prompt}', '--allowedTools', 'Bash,Read', ['--model', '{model}']])
  assert.deepEqual(expandTemplate(parseTemplate('a {prompt} [-m {model}]'), { prompt: 'faça x; rm -rf /' }), ['a', 'faça x; rm -rf /'])
  assert.deepEqual(expandTemplate(parseTemplate('a [-m {model}] {prompt}'), { prompt: 'p', model: 'm' }), ['a', '-m', 'm', 'p'])
  assert.throws(() => parseTemplate('a "b'), /aspas|"/)
  assert.throws(() => parseTemplate('a [b'), /\[/)
  const repo = featureRepo()
  writeFileSync(join(repo, 'factory', 'agents.json'), JSON.stringify({ $comment: 'x', claude: 'my-claude {prompt}', mine: ['mine', 'run', '{prompt}', ['--model', '{model}']] }))
  const map = loadAgentMap({ repo, env: { FACTORY_AGENT_CODEX: 'my-codex exec {prompt}' } })
  assert.deepEqual(agentArgv(map, 'claude', { prompt: 'P' }), ['my-claude', 'P'])
  assert.deepEqual(agentArgv(map, 'mine', { prompt: 'P', model: 'M' }), ['mine', 'run', 'P', '--model', 'M'])
  assert.deepEqual(agentArgv(map, 'codex', { prompt: 'P' }), ['my-codex', 'exec', 'P'])
  assert.equal(map.codex.source, 'FACTORY_AGENT_CODEX')
  assert.deepEqual(agentArgv(map, 'pi', { prompt: 'P', model: 'x/y' }), ['pi', '-p', '--model', 'x/y', 'P'])
  assert.throws(() => loadAgentMap({ env: { FACTORY_AGENT_X: 'x --no-prompt' } }), /\{prompt\}/)
  assert.ok(Object.keys(DEFAULT_AGENTS).includes('antigravity'))
})

test('engine: --engine > FACTORY_ENGINE > o do job > orca dentro do Orca, local fora', () => {
  assert.equal(pickEngine({ env: {} }), 'local')
  assert.equal(pickEngine({ env: { ORCA_TERMINAL_HANDLE: 'term_1' } }), 'orca')
  assert.equal(pickEngine({ env: { ORCA_TERMINAL_HANDLE: 'term_1', FACTORY_ENGINE: 'local' } }), 'local')
  assert.equal(pickEngine({ flag: 'orca', env: { FACTORY_ENGINE: 'local' } }), 'orca')
  assert.equal(pickEngine({ env: {}, saved: 'orca' }), 'orca', 'resume usa o motor salvo')
  assert.equal(pickEngine({ flag: 'local', env: {}, saved: 'orca' }), 'local')
  assert.throws(() => pickEngine({ flag: 'docker', env: {} }), /motor inválido "docker"/)
})

test('CLI local: fora do Orca usa o motor local com factory/agents.json; status e resume reaproveitam', () => {
  const repo = featureRepo()
  writeFileSync(join(repo, 'factory', 'agents.json'), JSON.stringify({ claude: TEMPLATE, codex: TEMPLATE, antigravity: TEMPLATE }))
  const fake = fakeAgent({ roles: { intake: [{ verdict: 'NEEDS_INFO' }, { verdict: 'ACCEPT' }], builder: [BUILD_OK] } })
  const cli = (...a) => spawnSync(process.execPath, [join(ROOT, 'bin/factory.js'), ...a], { cwd: repo, encoding: 'utf8', env: fake.env })
  let r = cli('plan', '--type', 'feature', '--card', CARD, '--id', 'csv')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Motor: local/)
  assert.ok(r.stdout.includes(`$ ${FAKE_AGENT} 'Your task spec is in`), r.stdout)
  assert.match(r.stdout, /worktree add -b factory\/csv/)
  assert.doesNotMatch(r.stdout, /\$ orca /)
  r = cli('run', '--type', 'feature', '--card', CARD, '--id', 'csv')
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /Status: needs_info/)
  assert.match(r.stdout, /Motor: local/)
  assert.equal(JSON.parse(readFileSync(join(repo, 'factory', 'jobs', 'csv', 'job.json'), 'utf8')).engine, 'local')
  r = cli('resume', 'csv', '--info', 'mais detalhes')
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /Status: approved/)
  r = cli('status', 'csv')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Motor: local/)
  assert.doesNotMatch(r.stdout, /Tasks no Orca/)
  assert.equal(fake.calls().filter((c) => c.role === 'intake').length, 2)
})

test('plan local sem repo: mostra os comandos padrão de cada agente e avisa o agente sem comando', () => {
  const def = applyAgentOverrides(loadFactory('feature'), ['reviewer-code=kiro'])
  const plan = buildPlan({ def, card: 'Exportar CSV', repo: '/repo', base: 'main', engine: 'local', local: new LocalAgents({ env: {} }) })
  const out = formatPlan(plan)
  assert.equal(plan.engine, 'local')
  assert.match(out, /\$ git -C \/repo worktree add -b factory\/exportar-csv \/repo-factory-exportar-csv main/)
  assert.match(out, /\$ claude -p 'Your task spec is in \/repo-factory-exportar-csv\/factory\/jobs\/exportar-csv\/\.tasks\/01-intake\.md\. .*' --permission-mode acceptEdits --allowedTools Bash,Read,Edit,Write,Glob,Grep/)
  assert.match(out, /\$ codex exec --full-auto 'Your task spec/)
  assert.match(out, /"kiro" \(papel reviewer-code\)/)
  assert.match(out, /factory resume exportar-csv --answer <approve\|reject\|another-round>/)
})
