// A foto da árvore que confere papéis somente leitura e tests-only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changedSince, treeSnapshot } from '../src/git.js'
import { git, tmp } from './helpers.js'

function repo() {
  const r = join(tmp('osf-git-'), 'r')
  mkdirSync(r)
  git(r, 'init', '-q', '-b', 'main')
  writeFileSync(join(r, '.gitignore'), 'factory/jobs/\n')
  writeFileSync(join(r, 'a.js'), '1\n')
  mkdirSync(join(r, 'tests'))
  writeFileSync(join(r, 'tests', 'helpers.js'), 'h\n')
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'init')
  return r
}

test('changedSince: nome certo do primeiro arquivo modificado (sem perder o espaço do porcelain)', () => {
  const r = repo()
  const before = treeSnapshot(r)
  writeFileSync(join(r, 'tests', 'helpers.js'), 'mudou\n')
  assert.deepEqual(changedSince(r, before).files, ['tests/helpers.js'])
})

test('changedSince: pega edição em arquivo que já estava sujo, checkout que desfaz trabalho e arquivo apagado', () => {
  const r = repo()
  writeFileSync(join(r, 'a.js'), 'trabalho do builder sem commit\n')
  let before = treeSnapshot(r)
  writeFileSync(join(r, 'a.js'), 'revisor mexeu por cima\n')
  assert.deepEqual(changedSince(r, before).files, ['a.js'])
  before = treeSnapshot(r)
  git(r, 'checkout', '--', 'a.js')
  assert.deepEqual(changedSince(r, before).files, ['a.js'], 'checkout que joga fora trabalho não commitado')
  before = treeSnapshot(r)
  rmSync(join(r, 'tests', 'helpers.js'))
  assert.deepEqual(changedSince(r, before).files, ['tests/helpers.js'])
})

test('changedSince: commit novo conta; arquivo ignorado e nada mudar não contam; o índice real fica intacto', () => {
  const r = repo()
  let before = treeSnapshot(r)
  mkdirSync(join(r, 'factory', 'jobs'), { recursive: true })
  writeFileSync(join(r, 'factory', 'jobs', 'x.md'), 'artefato\n')
  assert.deepEqual(changedSince(r, before).files, [])
  writeFileSync(join(r, 'b.js'), 'novo\n')
  git(r, 'add', 'b.js')
  git(r, 'commit', '-q', '-m', 'b')
  assert.deepEqual(changedSince(r, before).files, ['b.js'])
  before = treeSnapshot(r)
  writeFileSync(join(r, 'c.js'), 'não rastreado\n')
  treeSnapshot(r)
  assert.equal(git(r, 'status', '--porcelain'), '?? c.js\n', 'a foto não deixa nada no índice de verdade')
})
