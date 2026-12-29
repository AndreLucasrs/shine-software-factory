// The reproducer's regression test is fixed for the rest of the bugfix job.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadFactory } from '../src/factory-def.js'
import { protectTests, protectedChanges, resumeJob, runJob } from '../src/engine.js'
import { buildWorkerSpec } from '../src/prompts.js'
import { REGRESSION_TEST, bugRepo, fakeOrca, git, tmp, write } from './helpers.js'

const CARD = 'Bug: soma de 2 e 3 devolve -1\n\nEsperado: 5.'
const REPRO = { verdict: 'REPRODUCED', files: { 'tests/sum_test.sh': REGRESSION_TEST }, fields: { TEST_FILES: 'tests/sum_test.sh', TEST_COMMAND: 'sh tests/sum_test.sh' } }
const FIX = { 'src/sum.sh': 'echo $(( $1 + $2 ))\n' }

function session(scenario) {
  const fake = fakeOrca(scenario)
  const repo = bugRepo()
  const common = { def: loadFactory('sustentacao'), repo, orca: fake.orca, stageTimeoutMs: 5000 }
  return {
    fake,
    run: () => runJob({ ...common, card: CARD }),
    resume: (jobId, o = {}) => resumeJob({ ...common, jobId, ...o }),
  }
}

test('protected test: a builder that leaves the tests alone is approved; the gate runs exactly the protected test', async () => {
  const s = session({ roles: { reproducer: [REPRO], builder: [{ verdict: 'DONE', files: FIX }] } })
  const job = await s.run()
  assert.equal(job.status, 'approved', job.reason)
  assert.deepEqual(job.protectedTests.map((p) => p.path), ['tests/sum_test.sh'])
  assert.equal(job.protectedTests[0].blob, git(job.worktree, 'rev-parse', 'HEAD:tests/sum_test.sh').trim())
  const gate = readFileSync(join(job.jobDir, 'round-1/gate.txt'), 'utf8')
  assert.match(gate, /Regression tests: tests\/sum_test.sh\n/)
})

test('protected test: a builder that weakens it escalates a violation; discard restores the reproducer version', async () => {
  const s = session({
    roles: {
      reproducer: [REPRO],
      builder: [{ verdict: 'DONE', files: { ...FIX, 'tests/sum_test.sh': 'exit 0\n' } }, { verdict: 'DONE', files: FIX }],
    },
  })
  const first = await s.run()
  assert.equal(first.status, 'escalated', first.reason)
  assert.equal(first.pending.kind, 'violation')
  assert.deepEqual(first.pending.options, ['discard', 'continue', 'reject'])
  assert.deepEqual(first.pending.files, ['tests/sum_test.sh'])
  assert.match(first.reason, /teste de regressão do reprodutor: tests\/sum_test.sh/)
  const job = await s.resume(first.id, { answer: 'discard' })
  assert.equal(job.status, 'approved', job.reason)
  assert.equal(readFileSync(join(job.worktree, 'tests/sum_test.sh'), 'utf8'), REGRESSION_TEST)
  assert.equal(git(job.worktree, 'rev-parse', 'HEAD:tests/sum_test.sh').trim(), job.protectedTests[0].blob)
  assert.equal(readFileSync(join(job.jobDir, 'discarded', '1', 'tests/sum_test.sh'), 'utf8'), 'exit 0\n', 'the weakened copy is kept')
})

test('protected test: continue accepts the new version as the protected one', async () => {
  const s = session({
    roles: {
      reproducer: [REPRO],
      builder: [{ verdict: 'DONE', files: { ...FIX, 'tests/sum_test.sh': REGRESSION_TEST + '# comentário\n' } }, { verdict: 'DONE', files: FIX }],
    },
  })
  const first = await s.run()
  assert.equal(first.pending?.kind, 'violation', first.reason)
  const before = first.protectedTests[0].blob
  const job = await s.resume(first.id, { answer: 'continue' })
  assert.equal(job.status, 'approved', job.reason)
  assert.notEqual(job.protectedTests[0].blob, before)
  assert.match(readFileSync(join(job.worktree, 'tests/sum_test.sh'), 'utf8'), /# comentário/)
})

test('protected test: protectedChanges sees edits (committed or not) and deletions; the builder prompt lists the files', () => {
  const repo = join(tmp('osf-prot-'), 'r')
  git(tmp(), 'init', '-q', '-b', 'main', repo)
  write(repo, { 'tests/a_test.sh': 'a\n', 'tests/b_test.sh': 'b\n', 'src/x.sh': 'x\n' })
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'base')
  const prot = protectTests(repo, ['tests/a_test.sh', 'tests/b_test.sh', 'src/x.sh', 'tests/gone_test.sh'])
  assert.deepEqual(prot.map((p) => p.path), ['tests/a_test.sh', 'tests/b_test.sh'], 'only tests that exist at HEAD')
  assert.deepEqual(protectedChanges(repo, prot), [])
  writeFileSync(join(repo, 'tests/a_test.sh'), 'changed\n')
  rmSync(join(repo, 'tests/b_test.sh'))
  assert.deepEqual(protectedChanges(repo, prot).map((p) => p.path), ['tests/a_test.sh', 'tests/b_test.sh'])
  assert.ok(existsSync(join(repo, 'src/x.sh')))

  const def = loadFactory('sustentacao')
  const job = { id: 'j', card: 'c', worktree: '/wt', base: 'main', branch: 'factory/j', jobDir: '/tmp/j', protectedTests: prot }
  const build = def.stages.find((st) => st.kind === 'loop').steps[0]
  const spec = buildWorkerSpec({ def, job, stage: build, roleId: 'builder', round: 1, maxRounds: 3, artifactAbs: '/tmp/j/b.md' }).text
  assert.match(spec, /### Protected regression tests[\s\S]*- tests\/a_test.sh/)
  const review = buildWorkerSpec({ def, job, stage: def.stages[0], roleId: 'triage', artifactAbs: '/tmp/j/t.md' }).text
  assert.doesNotMatch(review, /Protected regression tests/)
})
