// factory plan: shows, without running anything, the Run, Tasks and Orca commands the engine would issue
// or, with the local engine, the git worktree and the agent commands.
import { makeArgs } from './orca-adapter.js'
import { localPrompt, localWorktreePath } from './local-adapter.js'
import { cardTitle, slugify } from './job.js'
import { t, titleOf } from './i18n.js'

const q = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)
export const shellJoin = (argv) => argv.map(q).join(' ')

// local: a LocalAgents (its agent map gives the commands); engine 'local' without it uses the defaults.
export function buildPlan({ def, card, repo = '<repo>', base = '<base>', id, environment, from, engine = 'orca', local = null }) {
  if (engine === 'local') return buildLocalPlan({ def, card, repo, base, id, local })
  const args = makeArgs({ environment: environment ?? 'local', from })
  const jobId = slugify(id ?? cardTitle(card))
  const branch = `factory/${jobId}`
  const jobDir = `${repo}/factory/jobs/${jobId}`
  const runId = '<runId>'
  const steps = []
  let n = 0
  let prevTask = null
  const orca = (argv) => ['orca', ...argv]

  steps.push({ kind: 'setup', title: t('plan.worktree'), commands: [orca(args.worktreeCreate({ repo, name: `factory-${jobId}`, branch, base }))] })
  steps.push({ kind: 'setup', title: t('plan.run'), commands: [orca(args.runCreate({ objective: `factory ${def.id} ${jobId}: ${cardTitle(card)}` }))] })

  const agentStep = (stage, roleId, round, deps) => {
    const role = def.roles[roleId]
    const taskVar = `<task:${stage.id}${round ? `-r${round}` : ''}${roleId !== stage.role ? `-${roleId}` : ''}>`
    const specFile = `${jobDir}/.tasks/${String(++n).padStart(2, '0')}-${stage.id}.md`
    const artifact = (stage.artifact ?? (stage.kind === 'review' ? 'round-{round}/review-{role}.md' : ''))
      .replaceAll('{round}', String(round ?? ''))
      .replaceAll('{role}', roleId)
    steps.push({
      kind: 'agent',
      title: `${titleOf(stage)}${round ? ` ${t('plan.round', { round })}` : ''} — ${roleId}`,
      role: roleId,
      agent: role.agent,
      model: role.model ?? null,
      access: role.access,
      artifact,
      verdicts: stage.verdict.values,
      pass: stage.verdict.pass,
      commands: [
        orca(args.taskCreate({ runId, specFile, title: `${def.id}/${jobId}: ${titleOf(stage)}${round ? ` r${round}` : ''}`, displayName: roleId === stage.role ? titleOf(stage) : `${titleOf(stage)}: ${roleId}`, deps })),
        orca(args.workerStart({ runId, taskId: taskVar, worktree: `branch:${branch}`, agent: role.agent, model: role.model, effort: role.effort })),
        orca(args.taskList({ runId })),
        orca(args.checkPeek({ runId, timeoutMs: 60000 })),
      ],
      notes: [
        t('plan.noteWait'),
        role.access === 'read-only' ? t('plan.noteReadOnly') : role.access === 'tests-only' ? t('plan.noteTestsOnly') : null,
        t('plan.noteVerdict', { artifact, values: stage.verdict.values.join(', '), pass: stage.verdict.pass.join(', ') }),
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
          title: t('plan.escalate'),
          commands: [
            orca(args.taskCreate({ runId, specFile: `${jobDir}/.tasks/NN-human-decision.md`, title: `${def.id}/${jobId}: ${t('task.humanDecision')}`, displayName: t('task.humanDecision'), deps: [prevTask] })),
            orca(args.gateCreate({ taskId: '<task:human-decision>', question: t('plan.approverQuestion'), options: stage.escalateOptions ?? ['approve', 'reject'] })),
          ],
        })
      }
    } else if (stage.kind === 'loop') {
      steps.push({ kind: 'loop', title: `${titleOf(stage)}: ${t('plan.loop', { n: stage.maxRounds })}`, commands: [] })
      for (const step of stage.steps) {
        if (step.kind === 'agent') prevTask = agentStep(step, step.role, 1, prevTask ? [prevTask] : [])
        else if (step.kind === 'gate') {
          const env = [
            `FACTORY_REGRESSION=${def.gate.regression?.required ? 1 : 0}`,
            ...(def.gate.regression?.command ? [`FACTORY_REGRESSION_CMD=${def.gate.regression.command}`] : def.gate.regression?.required ? [`FACTORY_REGRESSION_CMD=${t('plan.regressionCmd')}`] : []),
            ...(def.gate.guardedPaths?.length ? [`FACTORY_EXTRA_GUARDED=${def.gate.guardedPaths.join(' ')}`] : []),
          ]
          steps.push({
            kind: 'gate',
            title: `${step.title ? titleOf(step) : 'Gate'} ${t('plan.gateTitle')}`,
            commands: [
              ['git', '-C', repo, 'show', `${base}:${def.gate.script ?? 'factory/checks.sh'}`, '>', '<tmp>/checks.sh'],
              ['env', ...env, 'bash', '<tmp>/checks.sh', base],
              orca(args.taskCreate({ runId, specFile: `${jobDir}/.tasks/NN-gate.md`, title: `${def.id}/${jobId}: Gate r1`, displayName: 'Gate', deps: prevTask ? [prevTask] : [] })),
              orca(args.taskUpdate({ runId, taskId: '<task:gate-r1>', status: 'completed|failed', result: 'GATE OK' })),
            ],
            notes: [t('plan.gateNote1'), t('plan.gateNote2')],
          })
          prevTask = '<task:gate-r1>'
        } else if (step.kind === 'review') {
          const deps = prevTask ? [prevTask] : []
          for (const rv of step.reviewers) {
            agentStep(step, rv.role, 1, deps)
            const last = steps[steps.length - 1]
            if ((rv.when ?? 'always') !== 'always') last.title += ` ${t('plan.onlyIf', { when: rv.when })}`
            last.parallel = true
          }
        }
      }
    }
  }
  steps.push({
    kind: 'outputs',
    title: t('plan.outputs'),
    commands: [],
    notes: [
      def.outputs.pr === 'draft' ? t('plan.prDraft') : t('plan.noPr'),
      ...(def.outputs.notes?.length ? [t('plan.deliverables', { list: def.outputs.notes.join(', ') })] : []),
      def.outputs.report?.enabled ? t('plan.report', { narrator: def.outputs.report.narrator ? t('plan.narrator', { agent: def.roles[def.outputs.report.narrator].agent }) : '' }) : t('plan.noReport'),
    ],
  })
  return { factory: def.id, engine: 'orca', jobId, branch, jobDir, roles: def.roles, steps }
}

export function formatPlan(plan) {
  const out = [t('plan.header', { factory: plan.factory, job: plan.jobId, branch: plan.branch }), t('status.engine', { engine: plan.engine ?? 'orca' }), t('plan.artifacts', { dir: plan.jobDir }), '']
  out.push(t('plan.roles'))
  for (const [id, r] of Object.entries(plan.roles)) out.push(`  ${id.padEnd(18)} ${r.agent}${r.model ? `:${r.model}` : ''}  (${r.access})`)
  out.push('')
  plan.steps.forEach((s, i) => {
    out.push(`${String(i + 1).padStart(2)}. ${s.title}${s.parallel ? `  ${t('plan.parallel')}` : ''}`)
    for (const c of s.commands) out.push(`      $ ${shellJoin(c).replace(/ '>' /, ' > ')}`)
    for (const note of s.notes ?? []) out.push(`      · ${note}`)
  })
  return out.join('\n') + '\n'
}

function buildLocalPlan({ def, card, repo, base, id, local }) {
  const jobId = slugify(id ?? cardTitle(card))
  const branch = `factory/${jobId}`
  const jobDir = `${repo}/factory/jobs/${jobId}`
  const worktree = localWorktreePath(repo, `factory-${jobId}`)
  const steps = []
  let n = 0
  steps.push({ kind: 'setup', title: t('plan.worktree'), commands: [['git', '-C', repo, 'worktree', 'add', '-b', branch, worktree, base]] })

  const agentStep = (stage, roleId, round) => {
    const role = def.roles[roleId]
    const file = `${String(++n).padStart(2, '0')}-${stage.id}${round ? `-r${round}-${roleId}` : ''}`
    const artifact = (stage.artifact ?? (stage.kind === 'review' ? 'round-{round}/review-{role}.md' : ''))
      .replaceAll('{round}', String(round ?? ''))
      .replaceAll('{role}', roleId)
    let commands = []
    let problem = null
    try {
      const prompt = localPrompt(`${worktree}/factory/jobs/${jobId}/.tasks/${file}.md`)
      commands = [local ? local.commandFor(role.agent, { prompt, model: role.model, role: roleId }) : [role.agent, prompt]]
    } catch (e) {
      problem = e.message
    }
    steps.push({
      kind: 'agent',
      title: `${titleOf(stage)}${round ? ` ${t('plan.round', { round })}` : ''} — ${roleId}`,
      role: roleId,
      agent: role.agent,
      model: role.model ?? null,
      access: role.access,
      artifact,
      verdicts: stage.verdict.values,
      pass: stage.verdict.pass,
      commands,
      notes: [
        problem,
        t('plan.noteWaitLocal', { log: `${file}.log` }),
        role.access === 'read-only' ? t('plan.noteReadOnly') : role.access === 'tests-only' ? t('plan.noteTestsOnly') : null,
        t('plan.noteVerdict', { artifact, values: stage.verdict.values.join(', '), pass: stage.verdict.pass.join(', ') }),
      ].filter(Boolean),
    })
  }

  for (const stage of def.stages) {
    if (stage.kind === 'agent' || stage.kind === 'decision') {
      agentStep(stage, stage.role, null)
      if (stage.kind === 'decision') steps.push({ kind: 'escalate', title: t('plan.escalateLocal', { id: jobId, options: (stage.escalateOptions ?? ['approve', 'reject']).join('|') }), commands: [] })
    } else if (stage.kind === 'loop') {
      steps.push({ kind: 'loop', title: `${titleOf(stage)}: ${t('plan.loop', { n: stage.maxRounds })}`, commands: [] })
      for (const step of stage.steps) {
        if (step.kind === 'agent') agentStep(step, step.role, 1)
        else if (step.kind === 'gate') {
          const env = [
            `FACTORY_REGRESSION=${def.gate.regression?.required ? 1 : 0}`,
            ...(def.gate.regression?.command ? [`FACTORY_REGRESSION_CMD=${def.gate.regression.command}`] : def.gate.regression?.required ? [`FACTORY_REGRESSION_CMD=${t('plan.regressionCmd')}`] : []),
            ...(def.gate.guardedPaths?.length ? [`FACTORY_EXTRA_GUARDED=${def.gate.guardedPaths.join(' ')}`] : []),
          ]
          steps.push({
            kind: 'gate',
            title: `${step.title ? titleOf(step) : 'Gate'} ${t('plan.gateTitle')}`,
            commands: [
              ['git', '-C', repo, 'show', `${base}:${def.gate.script ?? 'factory/checks.sh'}`, '>', '<tmp>/checks.sh'],
              ['env', ...env, 'bash', '<tmp>/checks.sh', base],
            ],
            notes: [t('plan.gateNote1'), t('plan.gateNote2')],
          })
        } else if (step.kind === 'review') {
          for (const rv of step.reviewers) {
            agentStep(step, rv.role, 1)
            const last = steps[steps.length - 1]
            if ((rv.when ?? 'always') !== 'always') last.title += ` ${t('plan.onlyIf', { when: rv.when })}`
            last.parallel = true
          }
        }
      }
    }
  }
  steps.push({
    kind: 'outputs',
    title: t('plan.outputs'),
    commands: [],
    notes: [
      def.outputs.pr === 'draft' ? t('plan.prDraft') : t('plan.noPr'),
      ...(def.outputs.notes?.length ? [t('plan.deliverables', { list: def.outputs.notes.join(', ') })] : []),
      def.outputs.report?.enabled ? t('plan.report', { narrator: def.outputs.report.narrator ? t('plan.narrator', { agent: def.roles[def.outputs.report.narrator].agent }) : '' }) : t('plan.noReport'),
    ],
  })
  return { factory: def.id, engine: 'local', jobId, branch, worktree, jobDir, roles: def.roles, steps }
}
