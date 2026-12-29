// Atualização do card no tracker a cada etapa. Interface:
//   { name: string, comment(job, event): Promise<void> }
//   event = { stage, kind: 'start'|'stage'|'end', status?, verdict?, message }
// Padrão: noop. Prontos: GitHub (gh), GitLab (glab), Azure Boards (az boards) e Jira (jira-cli).
// Outros (Linear, Bitbucket…) implementam a mesma interface; o engine nunca falha por causa do tracker.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const noopTracker = { name: 'noop', async comment() {} }

export function formatComment(job, event) {
  const head = `**factory \`${job.type}\`** · job \`${job.id}\``
  const parts = [head, '', event.message]
  if (event.kind === 'end') parts.push('', `Status: \`${job.status}\` · rodadas: ${job.rounds} · artefatos: \`factory/jobs/${job.id}/\``)
  return parts.join('\n')
}

// gh issue comment <n> [--repo owner/name] --body-file <arquivo>
export function ghIssueTracker({ issue, repo = null, exec = spawnSync, events = ['start', 'stage', 'end'] }) {
  if (!/^\d+$/.test(String(issue))) throw new Error(`tracker gh: número de issue inválido: ${issue}`)
  return {
    name: `gh:${issue}${repo ? `@${repo}` : ''}`,
    commandFor(bodyFile) {
      return ['gh', 'issue', 'comment', String(issue), ...(repo ? ['--repo', repo] : []), '--body-file', bodyFile]
    },
    async comment(job, event) {
      if (!events.includes(event.kind)) return
      const dir = mkdtempSync(join(tmpdir(), 'factory-tracker-'))
      const file = join(dir, 'body.md')
      try {
        writeFileSync(file, formatComment(job, event))
        const [cmd, ...args] = this.commandFor(file)
        const r = exec(cmd, args, { encoding: 'utf8', timeout: 60_000 })
        if (r.status !== 0) throw new Error(String(r.stderr || r.error || 'gh falhou').trim())
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

// Tracker genérico: um comando por comentário. argv(text, bodyFile) monta a linha de comando.
export function cliTracker({ name, bin, argv, exec = spawnSync, events = ['start', 'stage', 'end'], format = (t) => t }) {
  return {
    name,
    commandFor: (text, bodyFile) => [bin, ...argv(text, bodyFile)],
    async comment(job, event) {
      if (!events.includes(event.kind)) return
      const dir = mkdtempSync(join(tmpdir(), 'factory-tracker-'))
      const file = join(dir, 'body.md')
      try {
        const text = format(formatComment(job, event))
        writeFileSync(file, text)
        const [cmd, ...args] = this.commandFor(text, file)
        const r = exec(cmd, args, { encoding: 'utf8', timeout: 60_000 })
        if (r.status !== 0) throw new Error(String(r.stderr || r.error || `${bin} falhou`).trim())
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

// O campo de discussão do Azure Boards é HTML: converte o pouco de markdown que formatComment usa.
export const markdownToHtml = (md) =>
  md
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\n/g, '<br>')

// --tracker noop | gh:<issue>[@owner/repo] | gl:<iid>[@group/projeto] | az:<id> | jira:<CHAVE-1>
export function trackerFromSpec(spec, opts = {}) {
  if (!spec || spec === 'noop') return noopTracker
  let m = /^gh:(\d+)(?:@([\w.-]+\/[\w.-]+))?$/.exec(spec)
  if (m) return ghIssueTracker({ issue: m[1], repo: m[2] ?? null, ...opts })
  m = /^gl:(\d+)(?:@([\w.-]+(?:\/[\w.-]+)+))?$/.exec(spec)
  if (m) {
    const [, iid, project] = m
    return cliTracker({ name: spec, bin: 'glab', argv: (text) => ['issue', 'note', iid, '--message', text, ...(project ? ['--repo', project] : [])], ...opts })
  }
  m = /^az:(\d+)$/.exec(spec)
  if (m) return cliTracker({ name: spec, bin: 'az', argv: (text) => ['boards', 'work-item', 'update', '--id', m[1], '--discussion', text, '--output', 'none'], format: markdownToHtml, ...opts })
  m = /^jira:([A-Z][A-Z0-9_]+-\d+)$/.exec(spec)
  if (m) return cliTracker({ name: spec, bin: 'jira', argv: (text) => ['issue', 'comment', 'add', m[1], text, '--no-input'], ...opts })
  throw new Error(`--tracker desconhecido: "${spec}". Use noop, gh:<issue>[@owner/repo], gl:<iid>[@grupo/projeto], az:<id> ou jira:<CHAVE-1>`)
}
