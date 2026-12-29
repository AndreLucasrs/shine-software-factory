// factory plan: mostra, sem executar nada, a Run, as Tasks e os comandos do Orca que o engine emitiria.
import { makeArgs } from './orca-adapter.js'
import { cardTitle, slugify } from './job.js'

const q = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)
export const shellJoin = (argv) => argv.map(q).join(' ')

export function buildPlan({ def, card, repo = '<repo>', base = '<base>', id, environment, from }) {
  const args = makeArgs({ environment: environment ?? 'local', from })
  const jobId = slugify(id ?? cardTitle(card))
  const branch = `factory/${jobId}`
  const jobDir = `${repo}/factory/jobs/${jobId}`
  const runId = '<runId>'
  const steps = []
  let n = 0
  let prevTask = null
  const orca = (argv) => ['orca', ...argv]

  steps.push({ kind: 'setup', title: 'Worktree do job', commands: [orca(args.worktreeCreate({ repo, name: `factory-${jobId}`, branch, base }))] })
  steps.push({ kind: 'setup', title: 'Run do job', commands: [orca(args.runCreate({ objective: `factory ${def.id} ${jobId}: ${cardTitle(card)}` }))] })

  const agentStep = (stage, roleId, round, deps) => {
    const role = def.roles[roleId]
    const taskVar = `<task:${stage.id}${round ? `-r${round}` : ''}${roleId !== stage.role ? `-${roleId}` : ''}>`
    const specFile = `${jobDir}/.tasks/${String(++n).padStart(2, '0')}-${stage.id}.md`
    const artifact = (stage.artifact ?? (stage.kind === 'review' ? 'round-{round}/review-{role}.md' : ''))
      .replaceAll('{round}', String(round ?? ''))
      .replaceAll('{role}', roleId)
    steps.push({
      kind: 'agent',
      title: `${stage.title ?? stage.id}${round ? ` (rodada ${round})` : ''} — ${roleId}`,
      role: roleId,
      agent: role.agent,
      model: role.model ?? null,
      access: role.access,
      artifact,
      verdicts: stage.verdict.values,
      pass: stage.verdict.pass,
      commands: [
        orca(args.taskCreate({ runId, specFile, title: `${def.id}/${jobId}: ${stage.title ?? stage.id}${round ? ` r${round}` : ''}`, displayName: roleId === stage.role ? stage.title ?? stage.id : `${stage.title ?? stage.id}: ${roleId}`, deps })),
        orca(args.workerStart({ runId, taskId: taskVar, worktree: `branch:${branch}`, agent: role.agent, model: role.model, effort: role.effort })),
        orca(args.taskList({ runId })),
        orca(args.checkPeek({ runId, timeoutMs: 60000 })),
      ],
      notes: [
        'espera: task-list até a Task ficar completed/failed; check --peek --wait só acorda o laço',
        role.access === 'read-only' ? 'confere: HEAD e git status iguais antes/depois' : role.access === 'tests-only' ? 'confere: só arquivos de teste mudaram' : null,
        `lê ${artifact}: VERDICT ∈ {${stage.verdict.values.join(', ')}}, segue se ∈ {${stage.verdict.pass.join(', ')}}`,
      ].filter(Boolean),
    })
    return taskVar
  }

  for (const stage of def.stages) {
    if (stage.kind === 'agent' || stage.kind === 'decision') {
      prevTask = agentStep(stage, stage.role, null, prevTask ? [prevTask] : [])
      if (stage.kind === 'decision') {
        steps.push({
          kind: 'escalate',
          title: 'Se ESCALATE (ou rodadas esgotadas): decision gate para a pessoa',
          commands: [
            orca(args.taskCreate({ runId, specFile: `${jobDir}/.tasks/NN-human-decision.md`, title: `${def.id}/${jobId}: Decisão humana`, displayName: 'Decisão humana', deps: [prevTask] })),
            orca(args.gateCreate({ taskId: '<task:human-decision>', question: '<pergunta do aprovador>', options: stage.escalateOptions ?? ['approve', 'reject'] })),
          ],
        })
      }
    } else if (stage.kind === 'loop') {
      steps.push({ kind: 'loop', title: `${stage.title ?? stage.id}: até ${stage.maxRounds} rodada(s); abaixo, a rodada 1`, commands: [] })
      for (const step of stage.steps) {
        if (step.kind === 'agent') prevTask = agentStep(step, step.role, 1, prevTask ? [prevTask] : [])
        else if (step.kind === 'gate') {
          const env = [
            `FACTORY_REGRESSION=${def.gate.regression?.required ? 1 : 0}`,
            ...(def.gate.regression?.command ? [`FACTORY_REGRESSION_CMD=${def.gate.regression.command}`] : def.gate.regression?.required ? ['FACTORY_REGRESSION_CMD=<TEST_COMMAND do repro.md, se houver>'] : []),
            ...(def.gate.guardedPaths?.length ? [`FACTORY_EXTRA_GUARDED=${def.gate.guardedPaths.join(' ')}`] : []),
          ]
          steps.push({
            kind: 'gate',
            title: `${step.title ?? 'Gate'} (rodada 1) — engine, não agente`,
            commands: [
              ['git', '-C', repo, 'show', `${base}:${def.gate.script ?? 'factory/checks.sh'}`, '>', '<tmp>/checks.sh'],
              ['env', ...env, 'bash', '<tmp>/checks.sh', base],
              orca(args.taskCreate({ runId, specFile: `${jobDir}/.tasks/NN-gate.md`, title: `${def.id}/${jobId}: Gate r1`, displayName: 'Gate', deps: prevTask ? [prevTask] : [] })),
              orca(args.taskUpdate({ runId, taskId: '<task:gate-r1>', status: 'completed|failed', result: 'GATE OK' })),
            ],
            notes: ['roda na worktree do job; saída em round-1/gate.txt', 'falhou → a saída vira feedback do builder na próxima rodada; nenhum revisor roda'],
          })
          prevTask = '<task:gate-r1>'
        } else if (step.kind === 'review') {
          const deps = prevTask ? [prevTask] : []
          for (const rv of step.reviewers) {
            agentStep(step, rv.role, 1, deps)
            const last = steps[steps.length - 1]
            if ((rv.when ?? 'always') !== 'always') last.title += ` [só se ${rv.when}]`
            last.parallel = true
          }
        }
      }
    }
  }
  steps.push({
    kind: 'outputs',
    title: 'Saídas',
    commands: [],
    notes: [
      def.outputs.pr === 'draft' ? 'APPROVE → PR em rascunho só com --open-pr (git push + gh pr create --draft); senão o job fica approved' : 'sem PR',
      ...(def.outputs.notes?.length ? [`entregáveis: ${def.outputs.notes.join(', ')}`] : []),
      def.outputs.report?.enabled ? `delivery-lens extract${def.outputs.report.narrator ? ` → narrador (${def.roles[def.outputs.report.narrator].agent}) escreve narrative.json` : ''} → render → report.html, se o binário estiver no PATH` : 'sem relatório',
    ],
  })
  return { factory: def.id, jobId, branch, jobDir, roles: def.roles, steps }
}

export function formatPlan(plan) {
  const out = [`Plano (dry run) — fábrica ${plan.factory}, job ${plan.jobId}, branch ${plan.branch}`, `Artefatos: ${plan.jobDir}/`, '']
  out.push('Papéis:')
  for (const [id, r] of Object.entries(plan.roles)) out.push(`  ${id.padEnd(18)} ${r.agent}${r.model ? `:${r.model}` : ''}  (${r.access})`)
  out.push('')
  plan.steps.forEach((s, i) => {
    out.push(`${String(i + 1).padStart(2)}. ${s.title}${s.parallel ? '  (em paralelo)' : ''}`)
    for (const c of s.commands) out.push(`      $ ${shellJoin(c).replace(/ '>' /, ' > ')}`)
    for (const note of s.notes ?? []) out.push(`      · ${note}`)
  })
  return out.join('\n') + '\n'
}
