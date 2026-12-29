// CLI: factory init | plan | run | status | list
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { applyAgentOverrides, listFactories, loadFactory } from './factory-def.js'
import { detectBase, repoRoot } from './git.js'
import { initRepo } from './init.js'
import { jobPaths, processAlive, readJob } from './job.js'
export { processAlive }
import { OrcaCli } from './orca-adapter.js'
import { buildPlan, formatPlan } from './plan.js'
import { languageName } from './prompts.js'
import { reportJob, resumeJob, runJob } from './engine.js'
import { trackerFromSpec } from './tracker.js'

const HELP = `factory — software factory agnóstica de agente sobre a orquestração do Orca

Uso:
  factory init <repo> [--force]
      Instala factory/checks.sh e factory/factory.conf no repo e ignora factory/jobs/. Não faz commit.
  factory plan --type <tipo> --card <texto|arquivo> [--repo <dir>] [--agent papel=id[:modelo]]... [--json]
      Dry run: mostra a Run, as Tasks e os comandos do Orca que o run emitiria.
  factory run --type <tipo> --card <texto|arquivo> [--repo <dir>] [--id <id>] [--base <branch>]
              [--agent papel=id[:modelo]]... [--lang <código>] [--tracker noop|gh:<n>[@owner/repo]|gl:<n>[@grupo/projeto]|az:<id>|jira:<CHAVE-1>] [--open-pr]
      Roda o job sobre o Orca (precisa do Orca aberto e da orquestração ligada em Settings → Experimental).
  factory resume <job> [--repo <dir>] [--answer <opção>] [--info <texto> | --info-file <arquivo>] [--force]
      Retoma um job parado: needs_info/not_reproduced com --info; escalated com --answer (ou a resposta
      dada no decision gate do Orca); failed recomeça da etapa que falhou; --force retoma um job "running"
      cujo processo morreu. Como o run, precisa rodar num terminal ou chat do Orca.
  factory report <job> [--repo <dir>]
      Refaz o relatório (delivery-lens e narrador) de um job que já terminou.
  factory status <job> [--repo <dir>] [--json] [--no-orca]
  factory list [--repo <dir>] [--json]
      Lista os tipos de fábrica e os jobs do repo.

Tipos embutidos: feature, sustentacao. Fábricas do repo em <repo>/factory/factories/<tipo>.json têm precedência.
`

function stageTimeout() {
  const v = Number(process.env.FACTORY_STAGE_TIMEOUT_MS ?? 2 * 60 * 60 * 1000)
  if (!Number.isFinite(v) || v <= 0) throw new Error(`FACTORY_STAGE_TIMEOUT_MS inválido: "${process.env.FACTORY_STAGE_TIMEOUT_MS}" (milissegundos, maior que zero)`)
  return v
}

function readCard(v) {
  if (!v) throw new Error('--card é obrigatório (texto ou caminho de arquivo)')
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
  info: { type: 'string' },
  'info-file': { type: 'string' },
  'no-orca': { type: 'boolean' },
  force: { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
}

export async function main(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }) {
  const { values: o, positionals } = parseArgs({ args: argv, options: OPTS, allowPositionals: true, strict: true })
  const [cmd, ...rest] = positionals
  if (!cmd || o.help || cmd === 'help') {
    io.out(HELP)
    return 0
  }
  const repoFrom = (dir) => repoRoot(resolve(dir ?? '.'))

  if (cmd === 'init') {
    const target = rest[0] ?? o.repo
    if (!target) throw new Error('uso: factory init <repo>')
    const r = initRepo(resolve(target), { force: o.force })
    io.out(`Instalado em ${r.repo}:\n${r.actions.map((a) => `  - ${a}`).join('\n')}\n\nBranch base detectado: ${r.base}\n\nO gate detectou:\n${r.detection.replace(/^/gm, '  ')}\n\n`)
    io.out(`Próximos passos (nada foi commitado):\n  cd ${r.repo}\n  git add factory .gitignore && git commit -m "chore: software factory gate"\n  bash factory/checks.sh ${r.base}    # o gate precisa passar no base\n`)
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
        return { id: x.id, type: x.type, title: x.title, status: x.status, alive: x.status === 'running' ? processAlive(x.process) : null, reason: x.reason, rounds: x.rounds, updatedAt: x.updatedAt, pending: x.pending ?? null, report: x.report ?? null, jobDir: x.jobDir }
      }
      io.out(JSON.stringify({ repo, factories: [...listFactories(repo)].map(([type, file]) => ({ type, file })), jobs: jobs.map(summary).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))) }, null, 2) + '\n')
      return 0
    }
    io.out('Fábricas:\n')
    for (const [t, f] of listFactories(repo)) io.out(`  ${t.padEnd(14)} ${f}\n`)
    if (repo) {
      io.out(`\nJobs em ${dir}:\n${jobs.length ? jobs.map((j) => { let x; try { x = readJob(repo, j) } catch { return `  ${j.padEnd(42)} (job.json ilegível)` } return `  ${j.padEnd(42)} ${x.type.padEnd(12)} ${x.status} (rodadas: ${x.rounds})` }).join('\n') : '  (nenhum)'}\n`)
    }
    return 0
  }

  if (cmd === 'plan' || cmd === 'run') {
    if (!o.type) throw new Error('--type é obrigatório (feature, sustentacao, ...)')
    const card = readCard(o.card)
    let repo = null
    try {
      repo = repoFrom(o.repo)
    } catch (e) {
      if (cmd === 'run') throw e
    }
    const def = applyAgentOverrides(loadFactory(o.type, { repo }), o.agent ?? [])
    if (cmd === 'plan') {
      const plan = buildPlan({ def, card, repo: repo ?? '<repo>', base: o.base ?? (repo ? detectBase(repo) : '<base>'), id: o.id })
      io.out(o.json ? JSON.stringify(plan, null, 2) + '\n' : formatPlan(plan))
      return 0
    }
    const lang = o.lang ?? process.env.FACTORY_LANG ?? null
    if (lang) languageName(lang) // valida cedo: código inválido para aqui, antes de criar worktree e Run
    const tracker = trackerFromSpec(o.tracker)
    const orca = new OrcaCli()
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
    if (!id) throw new Error('uso: factory resume <job> [--answer <opção>] [--info <texto>]')
    const repo = repoFrom(o.repo)
    const saved = readJob(repo, id)
    // Mesmos agentes do run original (inclusive os --agent de então); --agent aqui sobrescreve.
    const previous = Object.entries(saved.roles ?? {}).map(([k, r]) => `${k}=${r.agent}${r.model ? `:${r.model}` : ''}`)
    const base = loadFactory(saved.type, { repo })
    const def = applyAgentOverrides(base, [...previous.filter((p) => base.roles[p.split('=')[0]]), ...(o.agent ?? [])])
    const job = await resumeJob({
      def, repo, jobId: id, answer: o.answer, info: o['info-file'] ? readFileSync(o['info-file'], 'utf8').trim() : o.info ?? null, force: o.force,
      orca: new OrcaCli(), tracker: trackerFromSpec(o.tracker ?? saved.tracker ?? undefined), openPr: o['open-pr'] || undefined,
      stageTimeoutMs: stageTimeout(),
      log: (m) => io.err(`[factory] ${m}\n`),
    })
    io.out(o.json ? JSON.stringify(job, null, 2) + '\n' : formatStatus(job))
    return ['approved', 'escalated', 'needs_info', 'rejected', 'not_reproduced'].includes(job.status) ? 0 : 1
  }

  if (cmd === 'report') {
    const id = rest[0]
    if (!id) throw new Error('uso: factory report <job>')
    const repo = repoFrom(o.repo)
    const saved = readJob(repo, id)
    const job = await reportJob({ def: loadFactory(saved.type, { repo }), repo, jobId: id, orca: new OrcaCli(), log: (m) => io.err(`[factory] ${m}\n`), stageTimeoutMs: 30 * 60 * 1000 })
    io.out(job.report ? `Relatório: ${join(job.jobDir, job.report)}\n` : 'Relatório não gerado (veja os avisos acima).\n')
    return job.report ? 0 : 1
  }

  if (cmd === 'status') {
    const id = rest[0]
    if (!id) throw new Error('uso: factory status <job>')
    const repo = repoFrom(o.repo)
    const job = readJob(repo, id)
    let orcaInfo = null
    if (!o['no-orca'] && job.orca?.runId) {
      try {
        const orca = new OrcaCli()
        orcaInfo = { tasks: await orca.listTasks(job.orca.runId), gates: await orca.listGates(job.orca.runId) }
      } catch (e) {
        orcaInfo = { error: e.message }
      }
    }
    io.out(o.json ? JSON.stringify({ job, orca: orcaInfo }, null, 2) + '\n' : formatStatus(job, orcaInfo))
    return 0
  }

  throw new Error(`comando desconhecido: ${cmd}\n\n${HELP}`)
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
    `Job ${job.id} (${job.type}) — ${job.title}`,
    `Status: ${job.status}${job.reason ? ` — ${job.reason}` : ''}${job.status === 'running' && job.process && !processAlive(job.process) ? ' (o processo parou; retome com factory resume ' + job.id + ' --force)' : ''}`,
    `Base: ${job.base}  Head: ${job.head}${job.headSha ? ` (${job.headSha.slice(0, 10)})` : ''}  Rodadas: ${job.rounds}`,
    `Worktree: ${job.worktree ?? '-'}`,
    `Run do Orca: ${job.orca?.runId ?? '-'}`,
    '',
    'Etapas:',
    ...job.stages.map((s) => `  ${(s.round ? `r${s.round} ` : '') + s.id}`.padEnd(16) + ` ${String(s.role).padEnd(18)} ${(s.agent ?? '').padEnd(12)} ${String(s.verdict ?? '-').padEnd(14)} ${s.status}`),
  ]
  if (job.pending) lines.push('', 'Decisão pendente:', `  ${job.pending.question}`, `  responda: factory resume ${job.id} --answer <${job.pending.options.join('|')}>${job.orca?.gates?.length ? `  (ou no decision gate ${job.orca.gates.map((g) => g.id).join(', ')} do Orca e depois factory resume ${job.id})` : ''}`)
  else if (['needs_info', 'not_reproduced'].includes(job.status)) lines.push('', `Para continuar: factory resume ${job.id} --info "<o que faltava>"`)
  else if (job.status === 'failed' && job.cursor) lines.push('', `Para tentar de novo da etapa que falhou: factory resume ${job.id}`)
  if (job.pr) lines.push('', `PR: ${job.pr.status}${job.pr.url ? ` ${job.pr.url}` : ''}${job.pr.hint ? ` — ${job.pr.hint}` : ''}`)
  lines.push('', `Artefatos em ${job.jobDir}:`, ...files.map((f) => `  ${f}`))
  if (orcaInfo?.tasks) lines.push('', 'Tasks no Orca:', ...orcaInfo.tasks.map((t) => `  ${t.id ?? t.taskId}  ${t.status}  ${t.title ?? ''}`))
  if (orcaInfo?.error) lines.push('', `Orca: ${orcaInfo.error}`)
  return lines.join('\n') + '\n'
}
