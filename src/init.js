// factory init <repo>: copia o gate e a config para o repositório alvo. Não faz commit.
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PKG_ROOT } from './factory-def.js'
import { detectBase, repoRoot } from './git.js'

export function initRepo(target, { force = false } = {}) {
  const repo = repoRoot(target)
  const actions = []
  mkdirSync(join(repo, 'factory'), { recursive: true })

  const checks = join(repo, 'factory', 'checks.sh')
  const shipped = join(PKG_ROOT, 'gate', 'checks.sh')
  if (!existsSync(checks) || force) {
    copyFileSync(shipped, checks)
    chmodSync(checks, 0o755)
    actions.push('factory/checks.sh (gate)')
  } else if (readFileSync(checks, 'utf8') !== readFileSync(shipped, 'utf8')) {
    actions.push('factory/checks.sh já existe e difere do da fábrica (mantido; --force atualiza)')
  } else actions.push('factory/checks.sh já está atualizado')

  const conf = join(repo, 'factory', 'factory.conf')
  if (!existsSync(conf) || force) {
    copyFileSync(join(PKG_ROOT, 'gate', 'factory.conf'), conf)
    actions.push('factory/factory.conf')
  } else actions.push('factory/factory.conf já existe (mantido; --force sobrescreve)')

  const gi = join(repo, '.gitignore')
  const cur = existsSync(gi) ? readFileSync(gi, 'utf8') : ''
  if (!/^\/?factory\/jobs\/?$/m.test(cur)) {
    writeFileSync(gi, cur + (cur && !cur.endsWith('\n') ? '\n' : '') + 'factory/jobs/\n')
    actions.push('.gitignore += factory/jobs/')
  }

  const base = detectBase(repo)
  const dry = spawnSync('bash', [checks, base], { cwd: repo, encoding: 'utf8', env: { ...process.env, FACTORY_DRY_RUN: '1' } })
  return { repo, base, actions, detection: (dry.stdout + dry.stderr).trim(), detectionOk: dry.status === 0 }
}
