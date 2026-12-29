// CLI: factory init | plan | run | resume | report | status | list. Messages come from src/i18n.js.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { applyAgentOverrides, listFactories, loadFactory } from './factory-def.js'
import { detectBase, repoRoot } from './git.js'
import { initRepo } from './init.js'
import { jobAlive, jobPaths, processAlive, readJob } from './job.js'
export { jobAlive, processAlive }
import { OrcaCli } from './orca-adapter.js'
import { LocalAgents } from './local-adapter.js'
import { buildPlan, formatPlan } from './plan.js'
import { languageName } from './prompts.js'
import { defaultArtifactLang, setUiLang, t } from './i18n.js'
import { reportJob, resumeJob, runJob } from './engine.js'
import { trackerFromSpec } from './tracker.js'

function stageTimeout() {
  const v = Number(process.env.FACTORY_STAGE_TIMEOUT_MS ?? 2 * 60 * 60 * 1000)
  if (!Number.isFinite(v) || v <= 0) throw new Error(t('err.stageTimeout', { value: process.env.FACTORY_STAGE_TIMEOUT_MS }))
  return v
}

export const ENGINES = ['orca', 'local']

// --engine > FACTORY_ENGINE > the engine saved in job.json (resume/report) > orca inside an Orca
// terminal or chat (ORCA_TERMINAL_HANDLE), local everywhere else (plain terminal, CI).
export function pickEngine({ flag = null, env = process.env, saved = null } = {}) {
  const v = flag || env.FACTORY_ENGINE || saved || (env.ORCA_TERMINAL_HANDLE ? 'orca' : 'local')
  const e = String(v).trim().toLowerCase()
  if (!ENGINES.includes(e)) throw new Error(t('err.badEngine', { engine: v }))
  return e
}

export const makeAdapter = (engine, repo) => (engine === 'local' ? new LocalAgents({ repo }) : new OrcaCli())

function readCard(v) {
  if (!v) throw new Error(t('err.cardRequired'))
  return existsSync(v) ? readFileSync(v, 'utf8').trim() : v
}

const OPTS = {
  type: { type: 'string' },
  card: { type: 'string' },
  repo: { type: 'string' },
  id: { type: 'string' },
  base: { type: 'string' },
  agent: { type: 'string', multiple: true },
  tracker: { type: 'string' },
  'open-pr': { type: 'boolean' },
  answer: { type: 'string' },
  lang: { type: 'string' },
  'ui-lang': { type: 'string' },
  info: { type: 'string' },
  'info-file': { type: 'string' },
  'no-orca': { type: 'boolean' },
  engine: { type: 'string' },
  force: { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
}

export async function main(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const { values: o, positionals } = parseArgs({ args: argv, options: OPTS, allowPositionals: true, strict: true })
  const [cmd, ...rest] = positionals
  setUiLang(o['ui-lang'] ?? null)
  if (!cmd || o.help || cmd === 'help') {
    io.out(t('help'))
    return 0
  }
  const repoFrom = (dir) => repoRoot(resolve(dir ?? '.'))

  if (cmd === 'init') {
    const target = rest[0] ?? o.repo
    if (!target) throw new Error(t('usage.init'))
    const r = initRepo(resolve(target), { force: o.force })
    io.out(t('init.done', { repo: r.repo, actions: r.actions.map((a) => `  - ${a}`).join('\n'), base: r.base, detection: r.detection.replace(/^/gm, '  ') }))
    io.out(t('init.next', { repo: r.repo, base: r.base }))
    return 0
  }

  if (cmd === 'list') {
    let repo = null
    try {
      repo = repoFrom(o.repo)
    } catch {}
    const dir = repo ? join(repo, 'factory', 'jobs') : null
    const jobs = dir && existsSync(dir) ? readdirSync(dir).filter((d) => existsSync(join(dir, d, 'job.json'))) : []
    if (o.json) {
      const summary = (j) => {
        let x
        try {
          x = readJob(repo, j)
        } catch (e) {
          return { id: j, status: 'corrupted', reason: e.message, updatedAt: null }
        }
        return { id: x.id, type: x.type, title: x.title, status: x.status, alive: jobAlive(x), reason: x.reason, rounds: x.rounds, updatedAt: x.updatedAt, pending: x.pending ?? null, report: x.report ?? null, jobDir: x.jobDir }
      }
      io.out(JSON.stringify({ repo, factories: [...listFactories(repo)].map(([type, file]) => ({ type, file })), jobs: jobs.map(summary).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))) }, null, 2) + '\n')
      return 0
    }
    io.out(t('list.factories') + '\n')
    for (const [type, f] of listFactories(repo)) io.out(`  ${type.padEnd(14)} ${f}\n`)
    if (repo) {
      const row = (j) => {
        let x
        try {
          x = readJob(repo, j)
        } catch {
          return `  ${j.padEnd(42)} ${t('list.unreadable')}`
        }
        return `  ${j.padEnd(42)} ${x.type.padEnd(12)} ${x.status} ${t('list.rounds', { n: x.rounds })}`
      }
      io.out(`\n${t('list.jobsIn', { dir })}\n${jobs.length ? jobs.map(row).join('\n') : `  ${t('list.none')}`}\n`)
    }
    return 0
  }

  if (cmd === 'plan' || cmd === 'run') {
    if (!o.type) throw new Error(t('err.typeRequired'))
    const card = readCard(o.card)
    let repo = null
    try {
      repo = repoFrom(o.repo)
    } catch (e) {
      if (cmd === 'run') throw e
    }
    const def = applyAgentOverrides(loadFactory(o.type, { repo }), o.agent ?? [])
    const engine = pickEngine({ flag: o.engine })
    if (cmd === 'plan') {
      const plan = buildPlan({ def, card, repo: repo ?? '<repo>', base: o.base ?? (repo ? detectBase(repo) : '<base>'), id: o.id, engine, local: engine === 'local' ? new LocalAgents({ repo }) : null })
      io.out(o.json ? JSON.stringify(plan, null, 2) + '\n' : formatPlan(plan))
      return 0
    }
    // Artifact language: --lang > FACTORY_LANG > the UI language (a pt-BR user gets Portuguese artifacts).
    const lang = o.lang || process.env.FACTORY_LANG || defaultArtifactLang()
    languageName(lang) // validate early: an invalid code stops here, before the worktree and Run exist
    const tracker = trackerFromSpec(o.tracker)
    const orca = makeAdapter(engine, repo)
    const job = await runJob({
      def, repo, card, id: o.id, base: o.base, orca, tracker, openPr: o['open-pr'], lang,
      stageTimeoutMs: stageTimeout(),
      log: (m) => io.err(`[factory] ${m}\n`),
    })
    io.out(o.json ? JSON.stringify(job, null, 2) + '\n' : formatStatus(job))
    return ['approved', 'escalated', 'needs_info', 'rejected', 'not_reproduced'].includes(job.status) ? 0 : 1
  }

  if (cmd === 'resume') {
    const id = rest[0]
    if (!id) throw new Error(t('usage.resume'))
    const repo = repoFrom(o.repo)
    const saved = readJob(repo, id)
    // Same agents as the original run (including its --agent options); --agent here overrides.
    const previous = Object.entries(saved.roles ?? {}).map(([k, r]) => `${k}=${r.agent}${r.model ? `:${r.model}` : ''}`)
    const base = loadFactory(saved.type, { repo })
    const def = applyAgentOverrides(base, [...previous.filter((p) => base.roles[p.split('=')[0]]), ...(o.agent ?? [])])
    const job = await resumeJob({
      def, repo, jobId: id, answer: o.answer, info: o['info-file'] ? readFileSync(o['info-file'], 'utf8').trim() : o.info ?? null, force: o.force,
      orca: makeAdapter(pickEngine({ flag: o.engine, saved: saved.engine ?? 'orca' }), repo), tracker: trackerFromSpec(o.tracker ?? saved.tracker ?? undefined), openPr: o['open-pr'] || undefined,
      stageTimeoutMs: stageTimeout(),
      log: (m) => io.err(`[factory] ${m}\n`),
    })
    io.out(o.json ? JSON.stringify(job, null, 2) + '\n' : formatStatus(job))
    return ['approved', 'escalated', 'needs_info', 'rejected', 'not_reproduced'].includes(job.status) ? 0 : 1
  }

  if (cmd === 'report') {
    const id = rest[0]
    if (!id) throw new Error(t('usage.report'))
    const repo = repoFrom(o.repo)
    const saved = readJob(repo, id)
    const job = await reportJob({ def: loadFactory(saved.type, { repo }), repo, jobId: id, orca: makeAdapter(pickEngine({ flag: o.engine, saved: saved.engine ?? 'orca' }), repo), log: (m) => io.err(`[factory] ${m}\n`), stageTimeoutMs: 30 * 60 * 1000 })
    io.out((job.report ? t('report.done', { file: join(job.jobDir, job.report) }) : t('report.none')) + '\n')
    return job.report ? 0 : 1
  }

  if (cmd === 'status') {
    const id = rest[0]
    if (!id) throw new Error(t('usage.status'))
    const repo = repoFrom(o.repo)
    const job = readJob(repo, id)
    let orcaInfo = null
    if (!o['no-orca'] && job.engine !== 'local' && job.orca?.runId) {
      try {
        const orca = new OrcaCli()
        orcaInfo = { tasks: await orca.listTasks(job.orca.runId), gates: await orca.listGates(job.orca.runId) }
      } catch (e) {
        orcaInfo = { error: e.message }
      }
    }
    io.out(o.json ? JSON.stringify({ job, alive: jobAlive(job), orca: orcaInfo }, null, 2) + '\n' : formatStatus(job, orcaInfo))
    return 0
  }

  throw new Error(`${t('err.unknownCommand', { cmd })}\n\n${t('help')}`)
}

export function formatStatus(job, orcaInfo) {
  const files = []
  const walk = (d, pre = '') => {
    if (!existsSync(d)) return
    for (const f of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (f.name.startsWith('.')) continue
      if (f.isDirectory()) walk(join(d, f.name), `${pre}${f.name}/`)
      else files.push(`${pre}${f.name}`)
    }
  }
  walk(job.jobDir)
  const lines = [
    t('status.job', { id: job.id, type: job.type, title: job.title }),
    `${t('status.status', { status: job.status })}${job.reason ? ` — ${job.reason}` : ''}${jobAlive(job) === false ? ` ${t('status.dead', { id: job.id })}` : ''}`,
    t('status.base', { base: job.base, head: job.head + (job.headSha ? ` (${job.headSha.slice(0, 10)})` : ''), rounds: job.rounds }),
    t('status.worktree', { path: job.worktree ?? '-' }),
    job.engine === 'local' ? t('status.engine', { engine: 'local' }) : t('status.run', { id: job.orca?.runId ?? '-' }),
    '',
    t('status.stages'),
    ...job.stages.map((s) => `  ${(s.round ? `r${s.round} ` : '') + s.id}`.padEnd(16) + ` ${String(s.role).padEnd(18)} ${(s.agent ?? '').padEnd(12)} ${String(s.verdict ?? '-').padEnd(14)} ${s.status}`),
  ]
  if (job.pending) lines.push('', t('status.pending'), `  ${job.pending.question}`, `  ${t('status.answer', { id: job.id, options: job.pending.options.join('|') })}${job.orca?.gates?.length && job.engine !== 'local' ? `  ${t('status.orGate', { gates: job.orca.gates.map((g) => g.id).join(', '), id: job.id })}` : ''}`)
  else if (['needs_info', 'not_reproduced'].includes(job.status)) lines.push('', t('status.needInfo', { id: job.id }))
  else if (job.status === 'failed' && job.cursor) lines.push('', t('status.retry', { id: job.id }))
  if (job.pr) lines.push('', `PR: ${job.pr.status}${job.pr.url ? ` ${job.pr.url}` : ''}${job.pr.hint ? ` — ${job.pr.hint}` : ''}`)
  lines.push('', t('status.artifacts', { dir: job.jobDir }), ...files.map((f) => `  ${f}`))
  if (orcaInfo?.tasks) lines.push('', t('status.tasks'), ...orcaInfo.tasks.map((k) => `  ${k.id ?? k.taskId}  ${k.status}  ${k.title ?? ''}`))
  if (orcaInfo?.error) lines.push('', `Orca: ${orcaInfo.error}`)
  return lines.join('\n') + '\n'
}
