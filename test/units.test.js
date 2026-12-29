import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { parseArtifact, parseList } from '../src/verdict.js'
import { ghIssueTracker, markdownToHtml, noopTracker, trackerFromSpec, formatComment } from '../src/tracker.js'
import { compareUrl, detectProvider, openPr, prBody, prCommands, renderReport, repoPath } from '../src/outputs.js'
import { loadFactory } from '../src/factory-def.js'
import { initRepo } from '../src/init.js'
import { slugify } from '../src/job.js'
import { makeArgs, pickId } from '../src/orca-adapter.js'
import { git, tmp } from './helpers.js'

test('parseArtifact: última linha VERDICT vale, ignora blocos de código, lê campos e findings', () => {
  const text = [
    '## Resumo', '- x', '', '```', 'VERDICT: ACCEPT', '```', '',
    '## Findings', '- [high] src/a.js:3 quebra com null', '- [low] estilo', '- texto solto', '', '## Outro',
    'VERDICT: changes', 'RISK: medium', 'SURFACES: ui, Security',
  ].join('\n')
  const p = parseArtifact(text)
  assert.equal(p.verdict, 'CHANGES')
  assert.equal(p.fields.RISK, 'medium')
  assert.deepEqual(parseList(p.fields.SURFACES), ['ui', 'security'])
  assert.deepEqual(p.findings, [
    { severity: 'high', text: 'src/a.js:3 quebra com null' },
    { severity: 'low', text: 'estilo' },
  ])
  assert.equal(parseArtifact('sem veredito').verdict, null)
  assert.deepEqual(parseList('none'), [])
})

test('slugify remove acentos e limita o tamanho', () => {
  assert.equal(slugify('PROJ-123 Exportação de relatório'), 'proj-123-exportacao-de-relatorio')
  assert.equal(slugify('#45'), '45')
  assert.equal(slugify('!!!'), 'job')
  assert.ok(slugify('a'.repeat(80)).length <= 40)
})

test('tracker: noop por padrão; gh:<n> monta gh issue comment com --body-file', async () => {
  assert.equal(trackerFromSpec(undefined), noopTracker)
  await noopTracker.comment({}, {})
  const calls = []
  const t = trackerFromSpec('gh:42@acme/app', {
    exec: (cmd, args) => {
      calls.push([cmd, ...args, readFileSync(args.at(-1), 'utf8')])
      return { status: 0 }
    },
  })
  const job = { type: 'feature', id: 'x', status: 'approved', rounds: 1 }
  await t.comment(job, { kind: 'stage', stage: 'intake', message: 'Intake: **ACCEPT**' })
  assert.deepEqual(calls[0].slice(0, 6), ['gh', 'issue', 'comment', '42', '--repo', 'acme/app'])
  assert.equal(calls[0][6], '--body-file')
  assert.match(calls[0].at(-1), /Intake: \*\*ACCEPT\*\*/)
  assert.match(formatComment(job, { kind: 'end', message: 'fim' }), /Status: `approved`/)
  assert.throws(() => trackerFromSpec('linear:ABC-1'), /--tracker desconhecido/)
  assert.throws(() => ghIssueTracker({ issue: 'abc' }), /inválido/)
  const failing = ghIssueTracker({ issue: 1, exec: () => ({ status: 1, stderr: 'sem auth' }) })
  await assert.rejects(failing.comment(job, { kind: 'stage', message: 'x' }), /sem auth/)
})

test('PR: corpo com decision.md e a nota de causa raiz; comandos de push e gh pr create --draft', () => {
  const dir = tmp('osf-pr-')
  writeFileSync(join(dir, 'decision.md'), '## Resumo\n- aprovado\n')
  writeFileSync(join(dir, 'root-cause.md'), '## Causa raiz\nsubtração\n')
  const job = { id: 'bug-1', jobDir: dir, worktree: '/wt', base: 'main', branch: 'factory/bug-1', title: 'Bug: soma' }
  const body = prBody(job, loadFactory('sustentacao'))
  assert.match(body, /## Resumo\n- aprovado/)
  assert.match(body, /<summary>root-cause.md<\/summary>[\s\S]*subtração/)
  const [push, pr] = prCommands(job, '/tmp/body.md')
  assert.deepEqual(push, ['git', '-C', '/wt', 'push', '-u', 'origin', 'factory/bug-1'])
  assert.deepEqual(pr.slice(0, 4), ['gh', 'pr', 'create', '--draft'])
})

test('relatório: pula sem delivery-lens no PATH; com o binário, roda extract e render', async () => {
  const dir = tmp('osf-lens-')
  const job = { jobDir: join(dir, 'job'), worktree: dir, base: 'main', branch: 'factory/x' }
  mkdirSync(job.jobDir)
  const def = loadFactory('feature')
  const old = process.env.PATH
  try {
    process.env.PATH = '/usr/bin:/bin'
    assert.match((await renderReport(job, def)).skipped, /delivery-lens não encontrado/)
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    // delivery-lens falso: grava os argumentos e, no render, cria report.html em --out-dir ($7).
    writeFileSync(join(bin, 'delivery-lens'), '#!/bin/sh\necho "$@" >> "$(dirname "$0")/calls"\nif [ "$1" = render ]; then echo "<html></html>" > "$7/report.html"; fi\n')
    chmodSync(join(bin, 'delivery-lens'), 0o755)
    process.env.PATH = `${bin}${delimiter}/usr/bin:/bin`
    const r = await renderReport(job, def)
    assert.deepEqual(r, { file: 'report.html', narrative: null })
    const calls = readFileSync(join(bin, 'calls'), 'utf8')
    assert.match(calls, new RegExp(`extract --repo ${dir} --base main --head factory/x --out ${job.jobDir}/lens.json`))
    assert.match(calls, new RegExp(`render --extraction ${job.jobDir}/lens.json --context ${job.jobDir} --out-dir ${job.jobDir}`))
    assert.ok(existsSync(join(job.jobDir, 'report.html')))
  } finally {
    process.env.PATH = old
  }
})

test('init: instala gate e conf, ignora factory/jobs, não faz commit, mostra a detecção', () => {
  const repo = join(tmp('osf-init-'), 'r')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'master')
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .' } }))
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'init')
  const r = initRepo(repo)
  assert.equal(r.base, 'master')
  assert.ok(existsSync(join(repo, 'factory/checks.sh')))
  assert.match(readFileSync(join(repo, '.gitignore'), 'utf8'), /^factory\/jobs\/$/m)
  assert.match(r.detection, /Detected stack: node/)
  assert.match(r.detection, /Tests: npm test/)
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD').trim(), '1', 'init não faz commit')
  // idempotente: não duplica a linha do .gitignore e não sobrescreve a conf
  writeFileSync(join(repo, 'factory/factory.conf'), 'CHECK_TEST="custom"\n')
  initRepo(repo)
  assert.equal(readFileSync(join(repo, '.gitignore'), 'utf8').match(/factory\/jobs/g).length, 1)
  assert.equal(readFileSync(join(repo, 'factory/factory.conf'), 'utf8'), 'CHECK_TEST="custom"\n')
})

test('adaptador: comandos exatos e leitura tolerante de ids', () => {
  const a = makeArgs({ environment: 'local', from: 'term_1' })
  assert.deepEqual(a.checkPeek({ runId: 'r', timeoutMs: 10 }), ['orchestration', 'check', '--run', 'r', '--peek', '--wait', '--types', 'worker_done,escalation', '--timeout-ms', '10', '--json'])
  assert.ok(a.workerStart({ runId: 'r', taskId: 't', worktree: 'branch:b', agent: 'pi', model: 'p/m', effort: 'high' }).join(' ').includes('--agent pi --model p/m --effort high --from term_1'))
  assert.ok(!a.workerStart({ runId: 'r', taskId: 't', worktree: 'w', agent: 'claude', effort: 'high' }).includes('--effort'), '--effort exige --model')
  assert.ok(!makeArgs({ environment: '' }).runCreate({ objective: 'o' }).includes('--environment'))
  assert.equal(pickId({ run: { id: 'run_1' } }, 'run'), 'run_1')
  assert.equal(pickId({ taskId: 'task_2' }, 'task'), 'task_2')
  assert.equal(pickId({ dispatch_id: 'd3' }, 'dispatch'), 'd3')
  assert.equal(pickId({}, 'run'), null)
})

test('tracker: gl, az e jira montam o comando de cada CLI; az recebe HTML', async () => {
  const job = { type: 'feature', id: 'x', status: 'running', rounds: 0 }
  const event = { kind: 'stage', stage: 'intake', message: 'Intake: **ACCEPT** em `x`' }
  const seen = {}
  const exec = (cmd, args) => {
    seen[cmd] = args
    return { status: 0 }
  }
  await trackerFromSpec('gl:7@grupo/sub/app', { exec }).comment(job, event)
  assert.deepEqual(seen.glab.slice(0, 4), ['issue', 'note', '7', '--message'])
  assert.deepEqual(seen.glab.slice(-2), ['--repo', 'grupo/sub/app'])
  await trackerFromSpec('az:1234', { exec }).comment(job, event)
  assert.deepEqual(seen.az.slice(0, 6), ['boards', 'work-item', 'update', '--id', '1234', '--discussion'])
  assert.match(seen.az[6], /Intake: <b>ACCEPT<\/b> em <code>x<\/code>/)
  assert.ok(!seen.az[6].includes('\n'))
  await trackerFromSpec('jira:APP-12', { exec }).comment(job, event)
  assert.deepEqual(seen.jira.slice(0, 4), ['issue', 'comment', 'add', 'APP-12'])
  assert.equal(markdownToHtml('<a> & b'), '&lt;a&gt; &amp; b')
  assert.throws(() => trackerFromSpec('az:abc'), /desconhecido/)
})

test('PR: provedor pelo remoto e comando de rascunho de cada um', () => {
  assert.equal(detectProvider('git@github.com:acme/app.git', ''), 'github')
  assert.equal(detectProvider('https://gitlab.example.com/grupo/app.git', ''), 'gitlab')
  assert.equal(detectProvider('https://acme@dev.azure.com/acme/proj/_git/app', ''), 'azure')
  assert.equal(detectProvider('git@ssh.dev.azure.com:v3/acme/proj/app', ''), 'azure')
  assert.equal(detectProvider('git@bitbucket.org:acme/app.git', ''), 'bitbucket')
  assert.equal(detectProvider('https://git.example.com/app.git', ''), 'unknown')
  assert.equal(detectProvider('git@github.com:a/b', 'gitlab'), 'gitlab')
  assert.equal(repoPath('git@bitbucket.org:acme/app.git'), 'acme/app')
  assert.equal(repoPath('https://github.com/acme/app'), 'acme/app')
  const job = { worktree: '/wt', base: 'main', branch: 'factory/x', title: 'T' }
  assert.equal(compareUrl('bitbucket', 'git@bitbucket.org:acme/app.git', job), 'https://bitbucket.org/acme/app/pull-requests/new?source=factory%2Fx&dest=main')
  const gl = prCommands(job, '/b.md', { provider: 'gitlab', body: 'corpo' })[1]
  assert.deepEqual(gl.slice(0, 4), ['glab', 'mr', 'create', '--draft'])
  assert.ok(gl.includes('corpo') && gl.includes('--yes'))
  const az = prCommands(job, '/b.md', { provider: 'azure', body: 'corpo' })[1]
  assert.deepEqual(az.slice(0, 6), ['az', 'repos', 'pr', 'create', '--draft', 'true'])
  assert.equal(prCommands(job, '/b.md', { provider: 'bitbucket' }).length, 1, 'bitbucket: só o push')
})

test('PR: openPr no Azure lê a URL do JSON; no Bitbucket faz push e devolve o link', async () => {
  const dir = tmp('osf-openpr-')
  writeFileSync(join(dir, 'decision.md'), 'ok\n')
  const job = { id: 'x', jobDir: dir, worktree: dir, base: 'main', branch: 'factory/x', title: 'T' }
  const def = loadFactory('feature')
  const fakeExec = (remote, prOut) => (cmd, args) => {
    if (cmd === 'git' && args.includes('get-url')) return { status: 0, stdout: remote }
    if (cmd === 'git') return { status: 0, stdout: '' }
    return { status: 0, stdout: prOut }
  }
  const old = process.env.PATH
  try {
    // az existe nesta máquina? Garante com um binário falso no PATH.
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'az'), '#!/bin/sh\n')
    chmodSync(join(bin, 'az'), 0o755)
    process.env.PATH = `${bin}${delimiter}/usr/bin:/bin`
    const azOut = JSON.stringify({ pullRequestId: 42, repository: { webUrl: 'https://dev.azure.com/acme/proj/_git/app' } })
    let r = await openPr(job, def, { exec: fakeExec('https://dev.azure.com/acme/proj/_git/app', azOut), env: {} })
    assert.deepEqual([r.ok, r.provider, r.url], [true, 'azure', 'https://dev.azure.com/acme/proj/_git/app/pullrequest/42'])
    r = await openPr(job, def, { exec: fakeExec('git@bitbucket.org:acme/app.git', ''), env: {} })
    assert.equal(r.provider, 'bitbucket')
    assert.match(r.note, /push feito; sem CLI para criar PR em bitbucket/)
    assert.equal(r.url, 'https://bitbucket.org/acme/app/pull-requests/new?source=factory%2Fx&dest=main')
    r = await openPr(job, def, { exec: fakeExec('https://gitlab.example.com/g/app.git', ''), env: {} })
    assert.match(r.note, /glab não encontrado/)
    assert.equal(r.url, 'https://gitlab.example.com/g/app/-/merge_requests/new?merge_request[source_branch]=factory%2Fx&merge_request[target_branch]=main')
  } finally {
    process.env.PATH = old
  }
})

test('status: job "running" com o processo morto pede resume --force', async () => {
  const { processAlive, formatStatus } = await import('../src/cli.js')
  const { hostname } = await import('node:os')
  assert.equal(processAlive({ pid: process.pid, host: hostname() }), true)
  assert.equal(processAlive({ pid: 999999, host: hostname() }), false)
  assert.equal(processAlive({ pid: 999999, host: 'outra-maquina' }), true, 'de outra máquina não dá para saber')
  const out = formatStatus({ id: 'j', type: 'feature', title: 't', status: 'running', rounds: 0, base: 'main', head: 'factory/j', stages: [], jobDir: '/nao/existe', process: { pid: 999999, host: hostname() } })
  assert.match(out, /o processo parou; retome com factory resume j --force/)
})

test('--lang: o worker recebe o idioma e mantém as linhas de controle; código inválido falha cedo', async () => {
  const { buildWorkerSpec, languageName } = await import('../src/prompts.js')
  const def = loadFactory('feature')
  const job = { id: 'j', card: 'c', worktree: '/wt', base: 'main', branch: 'factory/j', jobDir: '/tmp/j', lang: 'ja' }
  const spec = buildWorkerSpec({ def, job, stage: def.stages[0], roleId: 'intake', artifactAbs: '/tmp/j/intake.md' }).text
  assert.match(spec, /## Language[\s\S]*Japanese \(日本語, `ja`\)[\s\S]*control lines \(VERDICT/)
  assert.doesNotMatch(buildWorkerSpec({ def, job: { ...job, lang: null }, stage: def.stages[0], roleId: 'intake', artifactAbs: '/x' }).text, /## Language/)
  assert.throws(() => languageName('não é idioma'), RangeError)
})
