// Builds each Task spec: role prompt + job context + output contract. The spec is English (the
// canonical base); job.lang only says which language the agent writes the artifact in.
// The spec is what the Orca worker receives (Orca adds the preamble with worker_done). With the local
// engine the agent CLI is pointed at this file and the stage ends when it exits.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { titleOf } from './i18n.js'

export function rolePromptBody(def, roleId) {
  const text = readFileSync(join(def.__root, def.roles[roleId].prompt), 'utf8')
  return text.replace(/^---\n[\s\S]*?\n---\n/, '').trim()
}

// Expands "round-*/build.md" and "round-{round}/x" to the files that exist in the job folder.
export function expandReads(jobDir, patterns = [], round) {
  const out = []
  for (const raw of patterns) {
    const p = raw.replaceAll('{round}', String(round ?? ''))
    if (!p.includes('*')) {
      out.push(join(jobDir, p))
      continue
    }
    const [dirPat, filePat] = p.split('/')
    const toRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*') + '$')
    const dirs = filePat ? (existsSync(jobDir) ? readdirSync(jobDir).filter((d) => toRe(dirPat).test(d)).sort() : []) : ['']
    for (const d of dirs) {
      const dir = join(jobDir, d)
      if (!existsSync(dir)) continue
      for (const f of readdirSync(dir).sort()) if (toRe(filePat ?? dirPat).test(f)) out.push(join(dir, f))
    }
  }
  return out
}

const ACCESS_TEXT = {
  'read-only':
    'You are READ-ONLY. Do not edit, create or delete files in the repository; do not commit, stash, checkout, reset or push. ' +
    'The engine compares HEAD and `git status` of the worktree before and after this stage; any change fails the job. ' +
    'The only file you write is the artifact below, in the job folder (outside the worktree).',
  'tests-only':
    'You may only create or change TEST FILES (names with test/spec, or under test/, tests/, __tests__/) and commit them. ' +
    'The engine checks the files changed in this stage and fails the job if there is anything else. Do not push.',
  write:
    'You may edit the repository and commit on the job branch. Do not touch guarded paths (factory/ and the ones in factory.conf), ' +
    'do not push, do not open a PR and do not switch branches. The gate runs the base branch copy after you.',
}

// Prefix of the feedback that carries a human answer (planResume writes it, buildWorkerSpec reads it).
export const HUMAN_ANSWER = 'Human answer:'

// --lang: language of the free text in the artifacts. Control lines (VERDICT, RISK, SURFACES,
// QUESTION, TEST_COMMAND…) and verdict values always stay as they are, because the engine reads them.
export function languageName(code) {
  if (!code) return null
  const [canon] = Intl.getCanonicalLocales(code)
  const names = (loc) => new Intl.DisplayNames([loc], { type: 'language' }).of(canon)
  return { code: canon, native: names(canon), en: names('en') }
}

export function buildWorkerSpec({ def, job, stage, roleId, round, maxRounds, artifactAbs, feedback, extra, engine = 'orca' }) {
  const role = def.roles[roleId]
  const reads = expandReads(job.jobDir, stage.reads, round).filter((f) => existsSync(f))
  const title = `${def.id}/${job.id}: ${titleOf(stage)}${roleId !== stage.role ? ` (${roleId})` : ''}${round ? ` r${round}` : ''}`
  const verdict = stage.verdict
  const lines = [
    title,
    '',
    `Factory-Job: ${job.id}`,
    `Factory-Type: ${def.id}`,
    `Factory-Stage: ${stage.id}`,
    `Factory-Role: ${roleId}`,
    ...(round ? [`Factory-Round: ${round}/${maxRounds}`] : []),
    `Factory-Worktree: ${job.worktree}`,
    `Factory-Job-Dir: ${job.jobDir}`,
    `Factory-Artifact: ${artifactAbs}`,
    `Factory-Access: ${role.access}`,
    '',
    '## Role',
    '',
    rolePromptBody(def, roleId),
    '',
    '## Job',
    '',
    `- Factory: ${def.title} (\`${def.id}\`)`,
    `- Worktree (your working directory): ${job.worktree}`,
    `- Base branch: ${job.base}; job branch: ${job.branch}`,
    `- Job folder (artifacts, outside git): ${job.jobDir}`,
    ...(round ? [`- Round ${round} of ${maxRounds}`] : []),
    '',
    '### Card',
    '',
    job.card,
    '',
  ]
  if (reads.length) {
    lines.push('### Read first', '', ...reads.map((f) => `- ${f}`), '')
  }
  if (job.protectedTests?.length && role.access === 'write') {
    lines.push(
      '### Protected regression tests',
      '',
      'Written by the reproducer and fixed for the rest of the job. Do not change, weaken, skip or delete them; make them pass by fixing the code. ' +
        'The engine compares them after your stage and escalates any change.',
      '',
      ...job.protectedTests.map((p) => `- ${p.path}`),
      '',
    )
  }
  if (extra) lines.push(extra, '')
  if (feedback) lines.push(feedback.startsWith(HUMAN_ANSWER) ? '### Answer from the person following the job (read this first)' : '### Fix this first (previous round)', '', feedback, '')
  const lang = languageName(job.lang)
  if (lang) {
    lines.push(
      '## Language',
      '',
      `Write all the free text of the artifact (and of files the role asks for, such as narrative.json) in ${lang.en} (${lang.native}, \`${lang.code}\`). ` +
        'Keep exactly as they are: the section headings of the requested format, the control lines (VERDICT, RISK, SURFACES, QUESTION, SEVERITY, TEST_COMMAND…), the verdict values, file names, code and commands.',
      '',
    )
  }
  lines.push(
    '## Access',
    '',
    ACCESS_TEXT[role.access],
    '',
    '## Output contract',
    '',
    `1. Write the artifact at: ${artifactAbs}`,
    `2. Include a \`VERDICT: <value>\` line outside any code block, with one of these values: ${verdict.values.join(', ')}.`,
    ...(stage.fields?.length ? [`3. Also include the lines: ${stage.fields.map((f) => `\`${f}: ...\``).join(', ')}.`] : []),
    engine === 'local'
      ? `${stage.fields?.length ? 4 : 3}. When you finish, exit.`
      : `${stage.fields?.length ? 4 : 3}. When you finish, send \`worker_done\` as the Orca preamble says, with \`--outcome succeeded\` even if the verdict is negative. ` +
        'Use `--outcome failed` only if you could not do the work (no access, broken tool).',
    '',
    engine === 'local'
      ? `The engine reads the artifact (${relative(job.jobDir, artifactAbs)}).`
      : `The engine reads the artifact (${relative(job.jobDir, artifactAbs)}); the worker_done text is only a summary.`,
  )
  return { title, text: lines.join('\n') + '\n' }
}
