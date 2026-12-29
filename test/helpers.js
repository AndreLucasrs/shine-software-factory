// Repositórios temporários e o Orca falso para os testes. Só dados sintéticos.
// As asserções da suíte estão em português: fixa o idioma da interface (também nos processos filhos).
process.env.FACTORY_UI_LANG = 'pt'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initRepo } from '../src/init.js'
import { OrcaCli } from '../src/orca-adapter.js'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const FAKE_ORCA_DIR = join(ROOT, 'test', 'fake-orca')
export const FAKE_ORCA = join(FAKE_ORCA_DIR, 'orca')

export const sh = (cwd, cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts })

export const git = (cwd, ...args) =>
  sh(cwd, 'git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args])

export function tmp(prefix = 'osf-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function write(dir, files) {
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true })
    writeFileSync(join(dir, f), c)
  }
}

// Repo alvo com o gate instalado e commitado no main.
// conf: linhas extras para a factory.conf (sobrescrevem as de cima porque vêm depois).
export function makeTargetRepo({ files = {}, conf = '' } = {}) {
  const parent = tmp('osf-repo-')
  const repo = join(parent, 'app')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  write(repo, { 'README.md': '# app sintético\n', ...files })
  initRepo(repo)
  if (conf) writeFileSync(join(repo, 'factory', 'factory.conf'), readFileSync(join(repo, 'factory', 'factory.conf'), 'utf8') + '\n' + conf + '\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'chore: base')
  return repo
}

// Repo para a fábrica feature: o "teste" do projeto exige feature.txt.
export function featureRepo() {
  return makeTargetRepo({
    files: { 'run-tests.sh': 'test -f feature.txt || { echo "falta feature.txt"; exit 1; }\necho "testes ok"\n' },
    conf: 'CHECK_TEST="sh run-tests.sh"',
  })
}

// Repo para a sustentação: src/sum.sh tem um bug (subtrai em vez de somar).
export function bugRepo() {
  return makeTargetRepo({
    files: {
      'src/sum.sh': 'echo $(( $1 - $2 ))\n',
      'run-tests.sh': 'for t in tests/*_test.sh; do [ -f "$t" ] || continue; sh "$t" || exit 1; done\necho "testes ok"\n',
    },
    conf: 'CHECK_TEST="sh run-tests.sh"',
  })
}

export const REGRESSION_TEST = 'r=$(sh src/sum.sh 2 3)\n[ "$r" = 5 ] || { echo "esperado 5, veio $r"; exit 1; }\n'

export function fakeOrca(scenario = {}) {
  const dir = tmp('osf-orca-')
  const state = join(dir, 'state')
  const log = join(dir, 'calls.jsonl')
  const scen = join(dir, 'scenario.json')
  writeFileSync(scen, JSON.stringify(scenario))
  // FACTORY_ENGINE: the CLI picks the local engine outside an Orca terminal; these tests drive the Orca one.
  const env = { ...process.env, FAKE_ORCA_STATE: state, FAKE_ORCA_LOG: log, FAKE_ORCA_SCENARIO: scen, FACTORY_POLL_MS: '5', FACTORY_ENGINE: 'orca' }
  return {
    env,
    log,
    orca: new OrcaCli({ bin: FAKE_ORCA, env, pollMs: 5 }),
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  }
}

export const callsOf = (calls, sub) => calls.filter((c) => c[0] === 'orchestration' && c[1] === sub)
export const flagOf = (argv, name) => argv[argv.indexOf(name) + 1]
