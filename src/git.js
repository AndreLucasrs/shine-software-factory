import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from './i18n.js'

export function git(cwd, args, opts = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim()
}

export function tryGit(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : null
}

export function repoRoot(dir) {
  const root = tryGit(dir, ['rev-parse', '--show-toplevel'])
  if (!root) throw new Error(t('err.notRepo', { dir }))
  return root
}

// Base: BASE_BRANCH da factory/factory.conf, senão origin/HEAD, senão main/master/trunk/develop.
export function detectBase(repo) {
  const conf = join(repo, 'factory', 'factory.conf')
  if (existsSync(conf)) {
    const m = /^BASE_BRANCH="?([^"\n]*)"?/m.exec(readFileSync(conf, 'utf8'))
    if (m && m[1].trim()) return m[1].trim()
  }
  const ref = tryGit(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  if (ref) return ref.replace(/^origin\//, '')
  for (const b of ['main', 'master', 'trunk', 'develop']) {
    if (tryGit(repo, ['rev-parse', '--verify', '--quiet', b]) || tryGit(repo, ['rev-parse', '--verify', '--quiet', `origin/${b}`])) return b
  }
  return 'main'
}

// Foto da árvore para conferir papéis somente leitura: um tree do git com TUDO o que está na
// worktree (commitado ou não, respeitando o .gitignore), montado num índice temporário para não
// tocar no índice de verdade. Comparar dois trees pega edição em arquivo já sujo, checkout,
// stash e arquivo apagado, que olhar só as linhas novas do `git status` deixava passar.
export function worktreeTree(cwd) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-idx-'))
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') }
  const run = (args) => spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  try {
    if (run(['rev-parse', '--verify', '--quiet', 'HEAD']).status === 0) run(['read-tree', 'HEAD'])
    if (run(['add', '-A', '.']).status !== 0) return null
    const r = run(['write-tree'])
    return r.status === 0 ? r.stdout.trim() : null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function treeSnapshot(cwd) {
  return { head: tryGit(cwd, ['rev-parse', 'HEAD']), tree: worktreeTree(cwd) }
}

// Arquivos que mudaram entre duas fotos (commits novos + mudanças não commitadas, em qualquer estado).
export function changedSince(cwd, before) {
  const after = treeSnapshot(cwd)
  if (!before.tree || !after.tree || before.tree === after.tree) return { after, files: [] }
  const r = spawnSync('git', ['diff-tree', '-r', '-z', '--name-only', '--no-renames', before.tree, after.tree], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return { after, files: (r.stdout ?? '').split('\0').filter(Boolean) }
}

export function worktreeForBranch(repo, branch) {
  const out = tryGit(repo, ['worktree', 'list', '--porcelain']) ?? ''
  let path = null
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice(9)
    if (line === `branch refs/heads/${branch}`) return path
  }
  return null
}
