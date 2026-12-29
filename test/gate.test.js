import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bugRepo, featureRepo, git, REGRESSION_TEST, write } from './helpers.js'

// Roda o gate como o engine: a cópia do base, dentro do checkout do job.
function gate(repo, env = {}) {
  const script = git(repo, 'show', 'main:factory/checks.sh')
  const r = spawnSync('bash', ['-s', '--', 'main'], { cwd: repo, input: script, encoding: 'utf8', env: { ...process.env, ...env } })
  return { code: r.status, out: r.stdout + r.stderr }
}

function jobBranch(repo) {
  git(repo, 'checkout', '-q', '-b', 'factory/job')
}

test('gate: mudança limpa com teste passando passa', () => {
  const repo = featureRepo()
  jobBranch(repo)
  write(repo, { 'feature.txt': 'ok\n' })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'feat: x')
  const r = gate(repo)
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /GATE OK/)
})

test('gate: teste do projeto falhando reprova', () => {
  const repo = featureRepo()
  jobBranch(repo)
  write(repo, { 'other.txt': 'x\n' })
  const r = gate(repo)
  assert.notEqual(r.code, 0)
  assert.match(r.out, /falta feature.txt/)
})

test('gate: mexer em caminho protegido reprova (inclusive a factory.conf)', () => {
  const repo = featureRepo()
  jobBranch(repo)
  write(repo, { 'feature.txt': 'ok\n' })
  writeFileSync(join(repo, 'factory', 'factory.conf'), 'CHECK_TEST="-"\nREQUIRE_TESTS=0\nGUARDED_PATHS=""\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'chore: afrouxa o gate')
  const r = gate(repo)
  assert.notEqual(r.code, 0)
  assert.match(r.out, /arquivos protegidos/)
  assert.match(r.out, /factory\/factory.conf/)
})

test('gate: caminho protegido extra vindo da fábrica (FACTORY_EXTRA_GUARDED) reprova', () => {
  const repo = featureRepo()
  jobBranch(repo)
  write(repo, { 'feature.txt': 'ok\n', 'infra/main.tf': 'x\n' })
  const r = gate(repo, { FACTORY_EXTRA_GUARDED: 'infra' })
  assert.notEqual(r.code, 0)
  assert.match(r.out, /infra\/main.tf/)
})

test('gate: segredo no diff reprova e não aparece no log', () => {
  const repo = featureRepo()
  jobBranch(repo)
  const token = 'gh' + 'p_' + 'A1b2C3d4'.repeat(5) // sintético, montado em runtime
  write(repo, { 'feature.txt': 'ok\n', 'src/config.js': `export const t = "${token}"\n` })
  const r = gate(repo)
  assert.notEqual(r.code, 0)
  assert.match(r.out, /segredo/)
  assert.match(r.out, /src\/config.js/)
  assert.ok(!r.out.includes(token), 'o gate não deve imprimir o segredo')
})

test('gate (sustentação): teste que falha no base e passa no job passa', () => {
  const repo = bugRepo()
  jobBranch(repo)
  write(repo, { 'tests/sum_test.sh': REGRESSION_TEST })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'test: reproduz')
  write(repo, { 'src/sum.sh': 'echo $(( $1 + $2 ))\n' })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'fix: soma')
  const r = gate(repo, { FACTORY_REGRESSION: '1', FACTORY_REGRESSION_CMD: 'sh {files}' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /falhou no base/)
  assert.match(r.out, /passou no branch do job/)
})

test('gate (sustentação): teste que já passa no base reprova', () => {
  const repo = bugRepo()
  jobBranch(repo)
  write(repo, { 'tests/noop_test.sh': 'exit 0\n', 'src/sum.sh': 'echo $(( $1 + $2 ))\n' })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'fix: sem teste de verdade')
  const r = gate(repo, { FACTORY_REGRESSION: '1', FACTORY_REGRESSION_CMD: 'sh {files}' })
  assert.notEqual(r.code, 0)
  assert.match(r.out, /PASSA no base/)
})

test('gate (sustentação): sem teste novo no diff reprova', () => {
  const repo = bugRepo()
  jobBranch(repo)
  write(repo, { 'src/sum.sh': 'echo $(( $1 + $2 ))\n' })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'fix: sem teste')
  const r = gate(repo, { FACTORY_REGRESSION: '1' })
  assert.notEqual(r.code, 0)
  assert.match(r.out, /nenhum teste novo ou alterado/)
})

test('gate (sustentação): teste que continua falhando no job reprova', () => {
  const repo = bugRepo()
  jobBranch(repo)
  write(repo, { 'tests/sum_test.sh': REGRESSION_TEST })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'test: reproduz, sem correção')
  const r = gate(repo, { FACTORY_REGRESSION: '1', FACTORY_REGRESSION_CMD: 'sh {files}' })
  assert.notEqual(r.code, 0)
})

test('gate: REQUIRE_REGRESSION_TEST na factory.conf do base liga a checagem para qualquer fábrica', () => {
  const repo = bugRepo()
  writeFileSync(join(repo, 'factory', 'factory.conf'), git(repo, 'show', 'main:factory/factory.conf') + '\nREQUIRE_REGRESSION_TEST=1\n')
  git(repo, 'commit', '-q', '-am', 'chore: exige regressão')
  jobBranch(repo)
  write(repo, { 'src/sum.sh': 'echo $(( $1 + $2 ))\n' })
  git(repo, 'commit', '-q', '-am', 'fix')
  const r = gate(repo)
  assert.notEqual(r.code, 0)
  assert.match(r.out, /nenhum teste novo/)
})

test('gate: FACTORY_DRY_RUN mostra o que detectou sem rodar', () => {
  const repo = featureRepo()
  const r = gate(repo, { FACTORY_DRY_RUN: '1' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /Testes: sh run-tests.sh/)
})

test('gate: o base andou durante o job (até em factory/) e o gate do job continua passando', () => {
  const repo = featureRepo()
  jobBranch(repo)
  write(repo, { 'feature.txt': 'ok\n' })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'feat: x')
  git(repo, 'checkout', '-q', 'main')
  write(repo, { 'factory/NOTES.md': 'alguém mexeu no base\n', 'outro.txt': 'base\n' })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'chore: base andou')
  git(repo, 'checkout', '-q', 'factory/job')
  const r = gate(repo)
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /arquivos protegidos:/)
})
