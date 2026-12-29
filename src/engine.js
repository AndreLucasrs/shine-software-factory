// Engine: percorre as etapas da fábrica sobre a orquestração do Orca.
// Um job = uma Run. Cada etapa de agente = uma Task com um worker supervisionado (agente por papel).
// O gate é um script rodado pelo engine (cópia do branch base), não um agente.
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { changedSince, detectBase, tryGit, treeSnapshot, worktreeForBranch } from './git.js'
import { acquireLock, allocateJobId, cardTitle, jobPaths, processAlive, readJob, writeJob } from './job.js'
import { buildWorkerSpec } from './prompts.js'
import { noopTracker } from './tracker.js'
import { parseArtifact, parseList } from './verdict.js'
import { openPr, renderReport } from './outputs.js'

// Arquivo de teste: dentro de test/, tests/, __tests__/, spec/ ou com nome de teste
// (x.test.js, x_spec.rb, test_x.py, FooTest.java). Nunca CI (.github/, .gitlab-ci, .circleci…),
// nem utilitário ou config que só tenha "test" no nome (src/test-utils.ts, config/test.env).
export const isTestFile = (f) => {
  if (/(^|\/)\.(github|gitlab|circleci|buildkite)\//i.test(f) || /(^|\/)\.gitlab-ci\.ya?ml$|(^|\/)(Jenkinsfile|azure-pipelines\.ya?ml)$/i.test(f)) return false
  if (/(^|\/)(tests?|__tests__|specs?)\//i.test(f)) return true
  const name = basename(f)
  return /\.(test|spec)s?\.[a-z0-9]+$/i.test(name) || /_(test|spec)\.[a-z0-9]+$/i.test(name) || /^test_.+\.[a-z0-9]+$/i.test(name) || /[a-z0-9](Test|Tests|Spec|IT)\.[a-z0-9]+$/.test(name)
}

const artifactPath = (tpl, round, role) =>
  tpl.replaceAll('{round}', String(round ?? '')).replaceAll('{role}', role ?? '')

// opts.resume = { job, start, feedback } retoma um job existente (veja resumeJob): pula a preparação,
// reaproveita worktree e Run e recomeça em start = { stage, round?, step? } ou termina em start.finish.
export async function runJob(opts) {
  const { def, repo, orca, log = () => {}, tracker = noopTracker } = opts
  const resume = opts.resume ?? null
  let job
  if (resume) {
    job = resume.job
    Object.assign(job, { status: 'running', reason: null, jobDir: jobPaths(repo, job.id).dir })
    delete job.endedAt
    delete job.pending
  } else {
    const base = opts.base ?? detectBase(repo)
    const id = allocateJobId(repo, opts.id ?? cardTitle(opts.card))
    const branch = `factory/${id}`
    job = {
      id,
      type: def.id,
      title: opts.title ?? cardTitle(opts.card),
      card: opts.card,
      base,
      head: branch,
      status: 'running',
      rounds: 0,
      // Campos além do contrato mínimo (o delivery-lens pode ignorar):
      branch,
      headSha: null,
      worktree: null,
      jobDir: jobPaths(repo, id).dir,
      factory: { id: def.id, file: def.__file },
      roles: Object.fromEntries(Object.entries(def.roles).map(([k, r]) => [k, { agent: r.agent, model: r.model ?? null }])),
      tracker: tracker.name === 'noop' ? null : tracker.name,
      openPr: Boolean(opts.openPr),
      lang: opts.lang ?? null,
      orca: { runId: null, gates: [] },
      stages: [],
      reason: null,
      createdAt: new Date().toISOString(),
    }
  }
  const { id, base, branch } = job
  const { dir: jobDir, tasks: tasksDir } = jobPaths(repo, id)
  mkdirSync(tasksDir, { recursive: true })
  const releaseLock = opts.releaseLock ?? acquireLock(repo, id)
  const openPrWanted = opts.openPr ?? job.openPr
  // Quem está rodando o job: o painel e o status mostram quando o processo morreu.
  job.process = { pid: process.pid, host: hostname(), terminal: process.env.ORCA_TERMINAL_HANDLE ?? null, startedAt: new Date().toISOString() }
  if (resume) job.resumes.at(-1).terminal = job.process.terminal

  const ctx = {
    surfaces: new Set(job.surfaces ?? []),
    fields: { ...(job.fields ?? {}) },
    passed: job.ctx?.passed ?? false,
    lastReviews: job.ctx?.lastReviews ?? [],
    feedback: job.ctx?.feedback ?? '',
  }
  // Tudo que a retomada precisa fica no job.json: posição (cursor), contexto e a última Task.
  const save = () => {
    job.ctx = { passed: ctx.passed, lastReviews: ctx.lastReviews, feedback: ctx.feedback }
    return writeJob(repo, job)
  }
  const at = (cursor) => {
    job.cursor = { ...cursor, stageId: def.stages[cursor.stage]?.id ?? null }
    save()
  }
  const orcaLog = join(tasksDir, 'orca.log')
  orca.onCommand = (argv) => appendFileSync(orcaLog, JSON.stringify(argv) + '\n')
  // Ctrl-C, terminal fechado ou kill: o job não fica "running" para sempre e o worker em curso para.
  const activeDispatches = new Set()
  const onSignal = (sig) => {
    for (const d of activeDispatches) orca.stopWorkerSync?.(d)
    if (job.status === 'running') {
      Object.assign(job, { status: 'failed', reason: `interrompido (${sig}); continue com: factory resume ${id}`, endedAt: new Date().toISOString() })
      try {
        save()
      } catch {}
    }
    releaseLock()
    process.exit(130)
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  if (opts.handleSignals !== false) for (const sg of signals) process.on(sg, onSignal)
  const cleanup = () => {
    for (const sg of signals) process.removeListener(sg, onSignal)
    releaseLock()
  }
  save()

  const notify = async (event) => {
    try {
      await tracker.comment(job, event)
    } catch (e) {
      log(`aviso: tracker ${tracker.name}: ${e.message}`)
    }
  }

  let runRoleReady = false
  const finish = async (status, reason = null) => {
    job.status = status
    job.reason = reason
    job.headSha = job.worktree ? tryGit(job.worktree, ['rev-parse', 'HEAD']) : null
    job.endedAt = new Date().toISOString()
    save()
    try {
      if (status === 'approved' && !resume?.reportOnly) await deliver()
    } catch (e) {
      job.pr = { status: 'error', error: e.message }
    }
    const narratorRole = def.outputs.report?.narrator
    const narrate = narratorRole && ['approved', 'escalated'].includes(status) && runRoleReady ? () => narrateReport(narratorRole) : null
    let rep
    try {
      rep = job.worktree ? await renderReport(job, def, { log, narrate }) : { skipped: 'sem worktree' }
    } catch (e) {
      rep = { skipped: `erro no relatório: ${e.message}` }
    }
    job.report = rep.file ?? null
    job.reportNarrative = rep.narrative ?? null
    if (rep.skipped) log(`relatório: pulado (${rep.skipped})`)
    save()
    if (!resume?.reportOnly) await notify({ kind: 'end', stage: 'end', status, message: reason ?? `Job terminou: ${status}` })
    log(`job ${id}: ${status}${reason ? ` — ${reason}` : ''}`)
    cleanup()
    return job
  }

  const deliver = async () => {
    if (def.outputs.pr !== 'draft') return
    if (!openPrWanted) {
      job.pr = { status: 'not_opened', hint: `factory run ... --open-pr, ou faça push de ${branch} e abra a PR em rascunho` }
      return
    }
    const r = openPr(job, def, { log })
    job.pr = r.ok ? { status: r.note ? 'pushed' : 'opened', provider: r.provider, url: r.url, note: r.note } : { status: 'error', provider: r.provider, error: r.error }
  }

  // kind diz o que cada resposta faz na retomada (resumeJob/planResume):
  //   decision  approve | reject | another-round   (aprovador escalou ou rodadas esgotadas)
  //   stage     continue | reject                  (etapa pediu ajuda: continue roda a etapa de novo com a resposta)
  //   violation discard | continue | reject        (papel mudou o que não podia: discard desfaz e roda de novo)
  const escalate = async (question, options, reason, kind, extra = {}) => {
    job.pending = { kind, question, options, cursor: job.cursor ?? null, ...extra }
    try {
      const taskId = await createTask({ id: 'human-decision', title: 'Decisão humana' }, question)
      const gateId = await orca.createGate({ taskId, question, options })
      job.orca.gates.push({ id: gateId, taskId, question, options })
    } catch (e) {
      log(`aviso: não consegui criar o decision gate: ${e.message}`)
    }
    return finish('escalated', reason ?? question)
  }
  const violated = (r) => escalate(r.reason, ['discard', 'continue', 'reject'], r.reason, 'violation', { headBefore: r.rec.headBefore ?? null, treeBefore: r.rec.treeBefore ?? null, files: r.rec.violationFiles ?? [] })
  const stageAsked = (question, reason) => escalate(question, ['continue', 'reject'], reason, 'stage')

  // ------------------------------------------------------------ preparação
  if (resume) {
    if (!job.worktree || !existsSync(job.worktree)) return finish('failed', `retomada: a worktree do job não existe mais (${job.worktree ?? '-'})`)
    const onBranch = tryGit(job.worktree, ['rev-parse', '--abbrev-ref', 'HEAD'])
    if (onBranch !== branch) return finish('failed', `retomada: a worktree ${job.worktree} está em "${onBranch}", não em ${branch}; volte para ${branch} e rode o resume de novo`)
    if (!resume.reportOnly) await notify({ kind: 'start', stage: 'resume', message: `Job retomado${resume.note ? `: ${resume.note}` : ''}.` })
  } else if (tryGit(repo, ['cat-file', '-e', `${base}:${def.gate.script ?? 'factory/checks.sh'}`]) === null) {
    return finish('failed', `O gate não está no branch base (${base}:${def.gate.script ?? 'factory/checks.sh'}). Rode "factory init" e faça commit no base.`)
  } else {
    await notify({ kind: 'start', stage: 'start', message: `Job iniciado na fábrica \`${def.id}\` (base \`${base}\`).` })
  }

  if (!resume) try {
    await orca.createWorkspace({ repo, name: `factory-${id}`, branch, base })
    job.worktree = worktreeForBranch(repo, branch)
    if (!job.worktree) throw new Error(`worktree do branch ${branch} não encontrada depois de "orca worktree create"`)
    // Workers escrevem num espelho DENTRO da worktree (agentes com sandbox costumam só escrever no cwd).
    // factory/jobs/ é ignorado pelo .gitignore do base, então o espelho não suja o git status.
    job.workDir = join(job.worktree, 'factory', 'jobs', id)
    if (tryGit(job.worktree, ['check-ignore', '-q', `factory/jobs/${id}/x`]) === null) {
      throw new Error('factory/jobs/ não está no .gitignore do base; rode "factory init" e faça commit do .gitignore')
    }
    job.orca.runId = await orca.createRun({ objective: `factory ${def.id} ${id}: ${job.title}` })
    save()
  } catch (e) {
    return finish('failed', `preparação: ${e.message}${job.worktree ? ` (a worktree ${job.worktree} e o branch ${branch} ficaram; apague com: git worktree remove ${job.worktree} && git branch -D ${branch})` : ''}`)
  }
  const runId = job.orca.runId
  const worktreeSel = `branch:${branch}`
  let lastTaskId = job.lastTaskId ?? null
  const setLast = (taskId) => {
    lastTaskId = taskId
    job.lastTaskId = taskId
  }
  let taskSeq = readdirSync(tasksDir).filter((f) => f.endsWith('.md')).length
  const toWork = () => cpSync(jobDir, job.workDir, { recursive: true, force: true, filter: (src) => !src.includes('/.tasks') && !src.endsWith('job.json') })

  async function createTask(stage, specText, deps) {
    const file = join(tasksDir, `${String(++taskSeq).padStart(2, '0')}-${stage.id}.md`)
    writeFileSync(file, specText)
    return orca.createTask({
      runId,
      specFile: file,
      title: `${def.id}/${id}: ${stage.title ?? stage.id}`,
      displayName: stage.displayName ?? stage.title ?? stage.id,
      deps: deps ?? (lastTaskId ? [lastTaskId] : []),
    })
  }

  // Roda um papel como worker; devolve { ok, parsed, rec, reason }.
  async function runRole(stage, roleId, { round, maxRounds, feedback, extra, deps } = {}) {
    const role = def.roles[roleId]
    const rel = artifactPath(stage.kind === 'review' ? stage.artifact ?? 'round-{round}/review-{role}.md' : stage.artifact, round, roleId)
    const abs = join(jobDir, rel)
    const workAbs = join(job.workDir, rel)
    rmSync(abs, { force: true })
    rmSync(workAbs, { force: true })
    toWork()
    mkdirSync(dirname(workAbs), { recursive: true })
    const spec = buildWorkerSpec({ def, job: { ...job, jobDir: job.workDir }, stage, roleId, round, maxRounds, artifactAbs: workAbs, feedback, extra })
    const rec = { id: stage.id, role: roleId, round: round ?? null, agent: role.agent, model: role.model ?? null, artifact: rel, status: 'running', startedAt: new Date().toISOString() }
    job.stages.push(rec)
    save()
    const before = treeSnapshot(job.worktree)
    rec.headBefore = before.head
    rec.treeBefore = before.tree
    try {
      rec.taskId = await createTask({ ...stage, id: round ? `${stage.id}-r${round}-${roleId}` : stage.id, title: spec.title.split(': ')[1] }, spec.text, deps)
      const started = await orca.startWorker({ runId, taskId: rec.taskId, worktree: worktreeSel, agent: role.agent, model: role.model, effort: role.effort })
      rec.dispatchId = started.dispatchId
      if (rec.dispatchId) activeDispatches.add(rec.dispatchId)
      save()
      const done = await orca.waitForTask({ runId, taskId: rec.taskId, dispatchId: rec.dispatchId, timeoutMs: opts.stageTimeoutMs })
      activeDispatches.delete(rec.dispatchId)
      rec.taskStatus = done.status
      if (done.status !== 'completed') {
        rec.status = 'failed'
        // Não deixa worker solto nem Task "ready" pendurada na Run: o resume cria outra Task.
        if (done.status === 'timeout' && rec.dispatchId) await orca.stopWorker(rec.dispatchId)
        if (done.status !== 'failed') await orca.updateTask({ runId, taskId: rec.taskId, status: 'failed', result: `factory: ${done.status}${done.reason ? ` (${done.reason})` : ''}` })
        return { ok: false, rec, reason: `${roleId}: worker ${done.status}${done.reason ? ` (${done.reason})` : ''}` }
      }
    } catch (e) {
      rec.status = 'failed'
      return { ok: false, rec, reason: `${roleId}: ${e.message}` }
    } finally {
      rec.endedAt = new Date().toISOString()
      save()
    }

    // Acesso: somente leitura não muda nada; tests-only só muda testes.
    const { files } = changedSince(job.worktree, before)
    if (role.access === 'read-only' && files.length) {
      rec.status = 'violation'
      rec.violationFiles = files
      return { ok: false, violation: true, rec, reason: `${roleId} é somente leitura e mudou a worktree: ${files.join(', ')}` }
    }
    if (role.access === 'tests-only') {
      const bad = files.filter((f) => !isTestFile(f))
      if (bad.length) {
        rec.status = 'violation'
        rec.violationFiles = bad
        return { ok: false, violation: true, rec, reason: `${roleId} só pode mudar testes e mudou: ${bad.join(', ')}` }
      }
    }
    // O gate olha a worktree, mas a PR leva só commits: o que o papel deixou sem commit vira um commit.
    if (role.access !== 'read-only' && commitLeftovers(job.worktree, `factory: ${roleId} deixou mudanças sem commit${round ? ` (rodada ${round})` : ''}`)) {
      rec.autoCommitted = true
      log(`${roleId} deixou mudanças sem commit; o engine fez o commit`)
    }
    if (existsSync(workAbs)) {
      mkdirSync(dirname(abs), { recursive: true })
      copyFileSync(workAbs, abs)
    }
    if (!existsSync(abs)) {
      rec.status = 'failed'
      return { ok: false, rec, reason: `${roleId}: artefato não foi escrito (${rel})` }
    }
    const parsed = parseArtifact(readFileSync(abs, 'utf8'))
    rec.verdict = parsed.verdict
    if (!parsed.verdict || !stage.verdict.values.includes(parsed.verdict)) {
      rec.status = 'failed'
      return { ok: false, rec, parsed, reason: `${roleId}: VERDICT ausente ou inválido em ${rel} (esperado: ${stage.verdict.values.join(', ')})` }
    }
    rec.status = stage.verdict.pass.includes(parsed.verdict) ? 'passed' : 'not_passed'
    save()
    await notify({ kind: 'stage', stage: stage.id, verdict: parsed.verdict, message: `${stage.title ?? stage.id}${round ? ` (rodada ${round})` : ''}: **${parsed.verdict}** (${roleId} via \`${role.agent}\`)` })
    return { ok: true, rec, parsed }
  }

  // O narrador lê a extração do delivery-lens e escreve narrative.json; devolve o caminho ou null.
  async function narrateReport(roleId) {
    const stage = {
      id: 'narrate',
      kind: 'agent',
      title: 'Narrativa do relatório',
      role: roleId,
      artifact: 'narrative.md',
      reads: ['intake.md', 'triage.md', 'spec.md', 'root-cause.md', 'decision.md', 'round-*/gate.txt'],
      verdict: { values: ['DONE', 'SKIP'], pass: ['DONE'] },
    }
    const extra = [
      '### Relatório',
      '',
      `- Extração do delivery-lens: ${join(job.workDir, 'lens.json')}`,
      `- Escreva narrative.json em: ${join(job.workDir, 'narrative.json')}`,
      `- Confira com: delivery-lens validate ${join(job.workDir, 'narrative.json')} --extraction ${join(job.workDir, 'lens.json')}`,
    ].join('\n')
    const r = await runRole(stage, roleId, { extra })
    const work = join(job.workDir, 'narrative.json')
    const out = join(jobDir, 'narrative.json')
    if (existsSync(work)) copyFileSync(work, out)
    if (!r.ok || r.parsed?.verdict !== 'DONE') {
      log(`narrativa: ${r.reason ?? r.parsed?.verdict}`)
      return null
    }
    return existsSync(out) ? out : null
  }


  // Gate: a cópia do base roda num grupo de processos próprio, com a saída num arquivo (sem limite
  // de buffer); no timeout o grupo inteiro morre (testes e servidores que o gate abriu).
  async function runGate(round, step) {
    const rel = artifactPath(step.artifact ?? 'round-{round}/gate.txt', round)
    const abs = join(jobDir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    const scriptPath = def.gate.script ?? 'factory/checks.sh'
    const tmp = mkdtempSync(join(tmpdir(), 'factory-gate-'))
    const script = join(tmp, 'checks.sh')
    const outFile = join(tmp, 'out.txt')
    const limitMs = (def.gate.timeoutMinutes ?? 30) * 60_000
    let code = 1
    let note = ''
    try {
      // Cópia do BASE: o branch do job não consegue afrouxar o gate.
      writeFileSync(script, tryGit(repo, ['show', `${base}:${scriptPath}`]) ?? 'echo "gate ausente no base"; exit 1\n')
      const env = {
        ...process.env,
        FACTORY_REGRESSION: def.gate.regression?.required ? '1' : '0',
        FACTORY_REGRESSION_CMD: def.gate.regression?.command ?? ctx.fields.TEST_COMMAND ?? '',
        FACTORY_EXTRA_GUARDED: (def.gate.guardedPaths ?? []).join(' '),
      }
      const fd = openSync(outFile, 'w')
      try {
        code = await new Promise((resolve) => {
          const child = spawn('bash', [script, base], { cwd: job.worktree, env, stdio: ['ignore', fd, fd], detached: true })
          const timer = setTimeout(() => {
            note = `\nGATE TIMEOUT: passou de ${def.gate.timeoutMinutes ?? 30} min; o engine encerrou o gate e os processos dele.\n`
            try {
              process.kill(-child.pid, 'SIGKILL')
            } catch {}
          }, limitMs)
          child.on('error', (e) => {
            clearTimeout(timer)
            note = `\n${e.message}\n`
            resolve(1)
          })
          child.on('close', (c) => {
            clearTimeout(timer)
            resolve(c ?? 1)
          })
        })
      } finally {
        closeSync(fd)
      }
    } finally {
      var output = (existsSync(outFile) ? readFileSync(outFile, 'utf8') : '') + note
      rmSync(tmp, { recursive: true, force: true })
    }
    const pass = code === 0
    writeFileSync(abs, `${output.trimEnd()}\n\nGATE_RESULT: ${pass ? 'PASS' : 'FAIL'} (exit ${code})\n`)
    return { pass, output, rel }
  }

  async function recordEngineTask(stage, title, ok, result) {
    // Task sem worker, só para a etapa aparecer na Run (best effort).
    try {
      const taskId = await createTask({ ...stage, title }, `${def.id}/${id}: ${title}\n\nEtapa executada pelo engine (script), não por agente.\n`)
      await orca.updateTask({ runId, taskId, status: ok ? 'completed' : 'failed', result })
      setLast(taskId)
      return taskId
    } catch (e) {
      log(`aviso: task do ${title} no Orca: ${e.message}`)
      return null
    }
  }

  runRoleReady = true

  // ------------------------------------------------------------ etapas
  // Retomada: começa em start (etapa, rodada, passo); a resposta humana vai como feedback da primeira etapa.
  const start = { ...(resume?.start ?? { stage: 0 }) }
  // A fábrica pode ter mudado entre o run e o resume: a posição vale pelo id da etapa.
  if (start.stageId && def.stages[start.stage]?.id !== start.stageId) {
    const idx = def.stages.findIndex((st) => st.id === start.stageId)
    if (idx < 0) return finish('failed', `retomada: a etapa "${start.stageId}" não existe mais na fábrica ${def.id}`)
    start.stage = idx
  }
  let pendingFeedback = resume?.feedback ?? null
  const takeFeedback = (fallback = null) => {
    const f = pendingFeedback
    pendingFeedback = null
    return f ? [f, fallback].filter(Boolean).join('\n\n') : fallback
  }

  try {
  // Terminar sem etapa (approve/reject da decisão humana, ou só refazer o relatório): aqui, depois de
  // runRole/toWork existirem, porque o narrador do relatório é um worker.
  if (start.finish) {
    if (start.approvedBy) job.approvedBy = start.approvedBy
    return finish(start.finish, start.reason ?? null)
  }

  for (let si = start.stage; si < def.stages.length; si++) {
    const stage = def.stages[si]
    const resumingHere = resume && si === start.stage

    if (stage.kind === 'agent') {
      log(`→ ${stage.title ?? stage.id}`)
      at({ stage: si })
      const r = await runRole(stage, stage.role, { feedback: takeFeedback() })
      if (!r.ok) return r.violation ? violated(r) : finish('failed', r.reason)
      setLast(r.rec.taskId)
      for (const f of stage.fields ?? []) if (r.parsed.fields[f] !== undefined) ctx.fields[f] = r.parsed.fields[f]
      if (stage.surfaces) for (const s of parseList(r.parsed.fields.SURFACES)) if (stage.surfaces.includes(s)) ctx.surfaces.add(s)
      job.fields = { ...ctx.fields }
      job.surfaces = [...ctx.surfaces]
      save()
      if (!stage.verdict.pass.includes(r.parsed.verdict)) {
        const status = stage.verdict.stop?.[r.parsed.verdict] ?? 'failed'
        const reason = `${stage.title ?? stage.id}: ${r.parsed.verdict}`
        return status === 'escalated' ? stageAsked(r.parsed.fields.QUESTION ?? reason, reason) : finish(status, reason)
      }
      continue
    }

    if (stage.kind === 'loop') {
      // Cada "mais uma rodada" da decisão humana soma uma rodada ao limite da fábrica.
      const maxRounds = stage.maxRounds + (job.extraRounds ?? 0)
      const firstRound = resumingHere && start.round ? start.round : 1
      for (let round = firstRound; round <= maxRounds; round++) {
        job.rounds = round
        save()
        ctx.passed = false
        let roundFeedback = ''
        let next = false
        const firstStep = resumingHere && round === firstRound ? start.step ?? 0 : 0
        for (let sj = firstStep; sj < stage.steps.length; sj++) {
          const step = stage.steps[sj]
          at({ stage: si, round, step: sj })
          if (step.kind === 'agent') {
            log(`→ rodada ${round}: ${step.title ?? step.id}`)
            const r = await runRole(step, step.role, { round, maxRounds, feedback: takeFeedback(ctx.feedback) })
            if (!r.ok) return r.violation ? violated(r) : finish('failed', r.reason)
            setLast(r.rec.taskId)
            job.headSha = tryGit(job.worktree, ['rev-parse', 'HEAD'])
            if (!step.verdict.pass.includes(r.parsed.verdict)) {
              if (step.onFail === 'next-round') {
                roundFeedback = `- ${step.title ?? step.id}: ${r.parsed.verdict} (veja ${r.rec.artifact})`
                next = true
                break
              }
              const status = step.verdict.stop?.[r.parsed.verdict] ?? 'failed'
              const reason = `${step.title ?? step.id} (rodada ${round}): ${r.parsed.verdict}`
              return status === 'escalated' ? stageAsked(r.parsed.fields.QUESTION ?? reason, reason) : finish(status, reason)
            }
          } else if (step.kind === 'gate') {
            log(`→ rodada ${round}: gate`)
            const gateStart = new Date().toISOString()
            const g = await runGate(round, step)
            job.stages.push({ id: step.id, role: 'engine', round, status: g.pass ? 'passed' : 'not_passed', verdict: g.pass ? 'PASS' : 'FAIL', artifact: g.rel, startedAt: gateStart, endedAt: new Date().toISOString() })
            save()
            await recordEngineTask(step, `${step.title ?? 'Gate'} r${round}`, g.pass, g.pass ? 'GATE OK' : 'gate falhou')
            await notify({ kind: 'stage', stage: step.id, verdict: g.pass ? 'PASS' : 'FAIL', message: `Gate (rodada ${round}): **${g.pass ? 'PASS' : 'FAIL'}**` })
            if (!g.pass) {
              const tail = g.output.trim().split('\n').slice(-40).join('\n')
              roundFeedback = `O gate falhou na rodada ${round} (saída completa em ${join(job.workDir, g.rel)}):\n\n\`\`\`\n${tail}\n\`\`\``
              ctx.lastReviews = []
              next = true
              break
            }
          } else if (step.kind === 'review') {
            const selected = step.reviewers.filter((rv) => {
              const w = rv.when ?? 'always'
              return w === 'always' || (w.startsWith('surface:') && ctx.surfaces.has(w.slice(8)))
            })
            log(`→ rodada ${round}: revisão (${selected.map((s) => s.role).join(', ')})`)
            const deps = lastTaskId ? [lastTaskId] : []
            const feedback = takeFeedback()
            const results = await Promise.all(
              selected.map((rv) => runRole(step, rv.role, { round, maxRounds, deps, feedback })),
            )
            const violation = results.find((r) => r.violation)
            if (violation) return violated(violation)
            ctx.lastReviews = results.map((r, i) => ({
              role: selected[i].role,
              verdict: r.ok ? r.parsed.verdict : 'CHANGES',
              findings: r.ok ? r.parsed.findings : [{ severity: 'high', text: `revisor falhou: ${r.reason}` }],
              artifact: r.rec.artifact,
            }))
            job.reviews = ctx.lastReviews.map(({ role, verdict, artifact }) => ({ role, verdict, artifact, round }))
            save()
            const open = ctx.lastReviews.filter((r) => !step.verdict.pass.includes(r.verdict))
            if (open.length) {
              roundFeedback = open
                .flatMap((r) => [
                  `- ${r.role} pediu ajustes (${join(job.workDir, r.artifact)}):`,
                  ...(r.findings.length ? r.findings.map((f) => `  - [${f.severity}] ${f.text}`) : ['  - (sem achados listados; leia o artefato)']),
                ])
                .join('\n')
              next = true
              break
            }
          }
        }
        if (!next) {
          ctx.passed = true
          ctx.feedback = ''
          log(`rodada ${round}: gate e revisões passaram`)
          break
        }
        ctx.feedback = roundFeedback
        log(`rodada ${round}: não passou`)
      }
      job.passed = ctx.passed
      save()
      continue
    }

    if (stage.kind === 'decision') {
      log(`→ ${stage.title ?? stage.id}`)
      at({ stage: si })
      const options = stage.escalateOptions ?? ['approve', 'reject']
      const extra = [
        '### Situação',
        '',
        `- Rodadas usadas: ${job.rounds}`,
        `- Gate e revisões passaram na última rodada: ${ctx.passed ? 'sim' : 'NÃO'}`,
        `- Risco: ${ctx.fields.RISK ?? 'não informado'}`,
        ...(ctx.lastReviews.length ? ['- Revisões da última rodada:', ...ctx.lastReviews.map((r) => `  - ${r.role}: ${r.verdict}`)] : []),
        ...(ctx.passed ? [] : ['', 'Pendências da última rodada:', '', ctx.feedback]),
      ].join('\n')
      const r = await runRole(stage, stage.role, { extra, feedback: takeFeedback() })
      if (!r.ok) return r.violation ? violated(r) : finish('failed', r.reason)
      setLast(r.rec.taskId)
      const approved = stage.verdict.pass.includes(r.parsed.verdict)
      if (approved && !ctx.passed) {
        // O engine não deixa aprovar sem gate e revisões verdes na última rodada.
        appendFileSync(join(jobDir, r.rec.artifact), '\n\n---\nNota do engine: as rodadas acabaram sem gate e revisões passando; o APPROVE virou ESCALATE.\n')
        return escalate(`As ${job.rounds} rodadas acabaram sem o gate e as revisões passarem. Aprovar mesmo assim, rejeitar ou dar mais uma rodada?`, options, 'rodadas esgotadas', 'decision')
      }
      if (!approved) {
        const q = r.parsed.fields.QUESTION || (ctx.passed ? 'O aprovador escalou; veja decision.md.' : 'As rodadas acabaram sem o gate e as revisões passarem.')
        return escalate(q, options, ctx.passed ? 'aprovador escalou' : 'rodadas esgotadas', 'decision')
      }
      return finish('approved')
    }

    if (stage.kind === 'gate' || stage.kind === 'review') {
      return finish('failed', `etapa ${stage.kind} fora de loop (a validação devia ter barrado)`)
    }
  }

  // Fábrica sem etapa decision (ex.: spike): termina quando as etapas acabam.
  if (def.stages.some((s) => s.kind === 'loop') && !ctx.passed) {
    at({ stage: def.stages.length })
    return escalate('As rodadas acabaram sem o gate e as revisões passarem.', ['approve', 'reject', 'another-round'], 'rodadas esgotadas', 'decision')
  }
  return finish('approved')
  } catch (e) {
    // Erro inesperado (disco, git, cópia de artefato…): o job termina failed e pode ser retomado.
    log(`erro inesperado: ${e.stack ?? e.message}`)
    return finish('failed', `erro inesperado: ${e.message}`)
  }
}

// ------------------------------------------------------------ retomada

// Decide de onde um job parado recomeça. Puro (testável): não mexe em nada.
//   needs_info / not_reproduced  --info obrigatório; recomeça da primeira etapa com o card completado.
//   failed                       recomeça da etapa que falhou (cursor), com --info como feedback se houver.
//   escalated                    --answer com uma das opções do decision gate (veja escalate no runJob).
//   running (--force)            o processo morreu no meio: recomeça do cursor.
export function planResume(job, def, { answer, info, force } = {}) {
  const opt = answer ? String(answer).trim().toLowerCase() : null
  const human = info ? `Resposta humana: ${info}` : null
  const cursorStart = () => {
    if (!job.cursor) throw new Error('o job parou antes da primeira etapa; rode "factory run" de novo')
    return { ...job.cursor }
  }
  switch (job.status) {
    case 'approved':
    case 'rejected':
      throw new Error(`o job já terminou (${job.status})`)
    case 'running':
      if (!force) throw new Error('o job ainda está rodando; se o processo morreu, use --force para retomar da última etapa')
      return { start: cursorStart(), feedback: human, note: 'retomado depois de o processo parar' }
    case 'failed':
      return { start: cursorStart(), feedback: human, note: `de novo a partir de onde falhou (${job.reason ?? '-'})` }
    case 'needs_info':
    case 'not_reproduced':
      if (!info) throw new Error(`o job parou em ${job.status}: passe --info "<o que faltava>" (texto ou arquivo)`)
      return { start: { stage: 0 }, addInfo: info, resetContext: true, note: 'com a informação que faltava' }
    case 'escalated': {
      const p = job.pending
      if (!p) throw new Error('o job escalou mas não registrou a decisão pendente (job.json antigo?)')
      if (!opt) throw new Error(`decisão pendente: ${p.question}\nResponda com --answer <${p.options.join('|')}>`)
      // A resposta dada no kanban do Orca é texto livre: aceita "approve, pode seguir" como approve.
      const chosen = p.options.find((o) => opt === o) ?? p.options.find((o) => opt.startsWith(o) && !/^[a-z-]/.test(opt.slice(o.length)))
      if (!chosen) throw new Error(`--answer "${opt}" não é uma das opções: ${p.options.join(', ')}`)
      return planEscalated(job, def, p, chosen, human, info)
    }
    default:
      throw new Error(`não sei retomar um job com status ${job.status}`)
  }
}

function planEscalated(job, def, p, opt, human, info) {
  if (opt === 'reject') return { start: { finish: 'rejected', reason: `rejeitado na decisão humana${info ? `: ${info}` : ''}` }, answer: opt }
  if (p.kind === 'decision') {
    if (opt === 'approve') return { start: { finish: 'approved', approvedBy: 'human' }, answer: opt, note: 'aprovado na decisão humana' }
    if (opt === 'another-round') {
      const si = def.stages.findIndex((s) => s.kind === 'loop')
      if (si < 0) throw new Error('esta fábrica não tem rodadas')
      return {
        start: { stage: si, round: job.rounds + 1, step: 0 },
        extraRounds: Math.max(job.extraRounds ?? 0, job.rounds + 1 - def.stages[si].maxRounds),
        feedback: human,
        answer: opt,
        note: `mais uma rodada (${job.rounds + 1})`,
      }
    }
  }
  if (p.kind === 'stage' && opt === 'continue') {
    return { start: { ...p.cursor }, feedback: human ?? 'Resposta humana: pode seguir; resolva a dúvida com a melhor suposição e registre-a.', answer: opt, note: 'a etapa roda de novo com a resposta' }
  }
  if (p.kind === 'violation') {
    return {
      start: { ...p.cursor },
      revert: opt === 'discard' ? p.headBefore ?? null : undefined,
      discard: opt === 'discard',
      feedback: human,
      answer: opt,
      note: opt === 'discard' ? 'mudanças indevidas guardadas e a etapa roda de novo' : 'mudanças aceitas e a etapa roda de novo',
    }
  }
  throw new Error(`resposta "${opt}" não se aplica a uma decisão do tipo ${p.kind}`)
}

// Commit do que ficou sem commit na worktree (respeitando o .gitignore). Usa a identidade do git
// do repo; sem identidade configurada, assina como software-factory.
export function commitLeftovers(worktree, message) {
  if (!tryGit(worktree, ['status', '--porcelain'])) return false
  if (tryGit(worktree, ['add', '-A']) === null) throw new Error('git add falhou')
  const plain = spawnSync('git', ['commit', '-q', '--no-verify', '-m', message], { cwd: worktree, encoding: 'utf8' })
  if (plain.status === 0) return true
  const signed = spawnSync('git', ['-c', 'user.name=software-factory', '-c', 'user.email=software-factory@localhost', 'commit', '-q', '--no-verify', '-m', message], { cwd: worktree, encoding: 'utf8' })
  if (signed.status !== 0) throw new Error(`git commit falhou: ${(signed.stderr || plain.stderr).trim()}`)
  return true
}

// Desfaz SÓ o que o papel mudou sem poder, sem perder nada:
//  - cópia de cada arquivo mexido em <backupDir>/ (o trabalho legítimo de antes fica onde estava);
//  - commits novos do papel num branch factory-discarded/<job>-<n>, e reset --mixed para o HEAD de antes;
//  - cada arquivo volta ao conteúdo da foto de antes da etapa (ou some, se não existia).
export function discardChanges(worktree, { headBefore, treeBefore, files = [] }, jobId, backupDir) {
  const kept = []
  if (!treeBefore) throw new Error('job.json sem a foto de antes da etapa (treeBefore); desfaça à mão e use --answer continue')
  for (const f of files) {
    const src = join(worktree, f)
    if (!existsSync(src)) continue
    mkdirSync(dirname(join(backupDir, f)), { recursive: true })
    copyFileSync(src, join(backupDir, f))
  }
  if (files.length) kept.push(`cópias em ${backupDir}`)
  const head = tryGit(worktree, ['rev-parse', 'HEAD'])
  if (headBefore && head && head !== headBefore) {
    let n = 1
    while (tryGit(worktree, ['rev-parse', '--verify', '--quiet', `factory-discarded/${jobId}-${n}`])) n++
    const name = `factory-discarded/${jobId}-${n}`
    if (tryGit(worktree, ['branch', name, head]) === null) throw new Error(`não consegui criar ${name}`)
    if (tryGit(worktree, ['reset', '-q', '--mixed', headBefore]) === null) throw new Error(`git reset para ${headBefore} falhou`)
    kept.push(`branch ${name}`)
  }
  for (const f of files) {
    const dst = join(worktree, f)
    const blob = spawnSync('git', ['cat-file', 'blob', `${treeBefore}:${f}`], { cwd: worktree, maxBuffer: 256 * 1024 * 1024 })
    if (blob.status === 0) {
      mkdirSync(dirname(dst), { recursive: true })
      writeFileSync(dst, blob.stdout)
    } else {
      rmSync(dst, { force: true })
    }
  }
  return kept
}

// Retoma um job parado (needs_info, failed, escalated…). A resposta pode vir do --answer ou do
// decision gate já resolvido no Orca (pelo kanban, pelo plugin ou por gate-resolve).
export async function resumeJob(opts) {
  const { repo, jobId, orca, log = () => {} } = opts
  const releaseLock = acquireLock(repo, jobId)
  try {
    return await resumeLocked({ ...opts, releaseLock })
  } catch (e) {
    releaseLock()
    throw e
  }
}

async function resumeLocked(opts) {
  const { repo, jobId, orca, log = () => {} } = opts
  const job = readJob(repo, jobId)
  if (job.status === 'running' && opts.force && processAlive(job.process)) {
    throw new Error(`o processo do job ainda está vivo (pid ${job.process.pid}); feche-o antes de usar --force`)
  }
  let answer = opts.answer ?? null
  let answeredInOrca = false
  const pendingGates = job.orca?.gates ?? []
  // Planeja antes de mexer no Orca: um resume inválido (job aprovado, sem --info…) não toma a Run de ninguém.
  if (!(job.status === 'escalated' && !answer && pendingGates.length)) planResume(job, opts.def, { answer, info: opts.info ?? null, force: opts.force })
  if (job.orca?.runId) {
    try {
      await orca.useRun(job.orca.runId)
    } catch (e) {
      throw new Error(`não consegui assumir a Run ${job.orca.runId} neste terminal (orca orchestration run-use): ${e.message}`)
    }
  }
  if (job.status === 'escalated' && !answer && pendingGates.length && job.orca.runId) {
    try {
      const gates = await orca.listGates(job.orca.runId)
      for (const g of pendingGates) {
        const live = gates.find((x) => (x.id ?? x.gateId) === g.id)
        const res = live && (live.resolution ?? live.result ?? live.answer)
        if (res && live.status !== 'pending') {
          answer = String(res)
          answeredInOrca = true
        }
      }
    } catch (e) {
      log(`aviso: não consegui ler os decision gates no Orca: ${e.message}`)
    }
  }
  const info = opts.info ?? null
  const plan = planResume(job, opts.def, { answer, info, force: opts.force })

  // Fecha o decision gate no Orca com a resposta (se ainda estiver aberto).
  if (plan.answer && pendingGates.length) {
    for (const g of pendingGates) {
      try {
        if (!answeredInOrca) await orca.resolveGate({ id: g.id, resolution: plan.answer })
      } catch (e) {
        log(`aviso: gate ${g.id}: ${e.message}`)
      }
      if (g.taskId) await orca.updateTask({ runId: job.orca.runId, taskId: g.taskId, status: 'completed', result: `decisão: ${plan.answer}` })
    }
    job.orca.resolvedGates = [...(job.orca.resolvedGates ?? []), ...pendingGates.map((g) => ({ ...g, resolution: plan.answer, resolvedAt: new Date().toISOString() }))]
    job.orca.gates = []
  }
  if (plan.discard) {
    const kept = discardChanges(job.worktree, job.pending, job.id, join(job.jobDir ?? jobPaths(repo, job.id).dir, 'discarded', String((job.resumes?.length ?? 0) + 1)))
    if (kept.length) log(`mudanças indevidas guardadas em: ${kept.join(', ')}`)
  }
  if (plan.addInfo) {
    job.card = `${job.card}\n\n## Informação adicional (${new Date().toISOString().slice(0, 10)})\n\n${plan.addInfo}`
  }
  if (plan.resetContext) {
    // A tentativa anterior vai para attempt-<n>/: rodadas velhas não entram nas leituras (round-*)
    // do aprovador e do narrador. O espelho na worktree é refeito do zero.
    const dir = jobPaths(repo, job.id).dir
    const n = (job.attempt ?? 1)
    const archive = join(dir, `attempt-${n}`)
    mkdirSync(archive, { recursive: true })
    for (const f of readdirSync(dir)) {
      if (['job.json', '.tasks', '.lock', 'discarded'].includes(f) || /^attempt-\d+$/.test(f) || f.endsWith('.tmp')) continue
      renameSync(join(dir, f), join(archive, f))
    }
    if (job.workDir) rmSync(job.workDir, { recursive: true, force: true })
    Object.assign(job, { attempt: n + 1, surfaces: [], fields: {}, ctx: null, rounds: 0, reviews: null, passed: false, extraRounds: 0 })
  }
  if (plan.extraRounds !== undefined) job.extraRounds = plan.extraRounds
  job.resumes = [...(job.resumes ?? []), { at: new Date().toISOString(), from: job.status, answer: plan.answer ?? null, info: Boolean(info), start: plan.start }]
  return runJob({ ...opts, resume: { job, start: plan.start, feedback: plan.feedback, note: plan.note } })
}

// Refaz só o relatório (extração, narrador e render) de um job que já terminou; não comenta no
// tracker nem abre PR de novo.
export async function reportJob(opts) {
  const job = readJob(opts.repo, opts.jobId)
  if (job.status === 'running') throw new Error('o job ainda está rodando')
  const releaseLock = acquireLock(opts.repo, opts.jobId)
  try {
    if (job.orca?.runId) await opts.orca.useRun(job.orca.runId)
  } catch (e) {
    releaseLock()
    throw e
  }
  return runJob({ ...opts, releaseLock, resume: { job, start: { finish: job.status, reason: job.reason, approvedBy: job.approvedBy }, reportOnly: true } })
}
