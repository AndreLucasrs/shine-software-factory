// Saídas do job: PR em rascunho (só com --open-pr; GitHub, GitLab e Azure DevOps pela CLI de cada um,
// Bitbucket e outros com push e link) e relatório do delivery-lens (se instalado).
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

export function which(bin, envPath = process.env.PATH ?? '') {
  for (const dir of envPath.split(delimiter)) {
    if (!dir) continue
    const p = join(dir, bin)
    try {
      accessSync(p, constants.X_OK)
      return p
    } catch {}
  }
  return null
}

const fill = (s, vars) => s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m))

export function prBody(job, def) {
  const parts = [`Gerado pela software factory (\`${def.id}\`, job \`${job.id}\`).`, '']
  for (const f of def.outputs.prBodyFrom ?? []) {
    const p = join(job.jobDir, f)
    if (!existsSync(p)) continue
    const text = readFileSync(p, 'utf8').trim()
    parts.push(f === (def.outputs.prBodyFrom ?? [])[0] ? text : `<details><summary>${f}</summary>\n\n${text}\n\n</details>`, '')
  }
  return parts.join('\n')
}

// Provedor do remoto: github | gitlab | azure | bitbucket | unknown. FACTORY_PR_PROVIDER força um.
export function detectProvider(remoteUrl, forced = process.env.FACTORY_PR_PROVIDER) {
  if (forced) return forced
  const u = String(remoteUrl ?? '').toLowerCase()
  if (/github\.com[:/]/.test(u) || /^https?:\/\/github\./.test(u)) return 'github'
  if (/dev\.azure\.com|\.visualstudio\.com|ssh\.dev\.azure\.com/.test(u)) return 'azure'
  if (/bitbucket\.org[:/]/.test(u)) return 'bitbucket'
  if (/gitlab/.test(u)) return 'gitlab'
  return 'unknown'
}

// owner/repo (ou workspace/repo) a partir de https://host/a/b(.git) ou git@host:a/b(.git).
export function repoPath(remoteUrl) {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?[^/:]+[:/](.+?)(?:\.git)?\/?$/i.exec(String(remoteUrl ?? '').trim())
  return m ? m[1].replace(/^scm\//, '') : null
}

// Comandos da PR em rascunho por provedor. Sem CLI para criar (bitbucket, unknown) ou sem o
// binário instalado: faz o push e devolve o link de comparação quando dá para montar.
export function prCommands(job, bodyFile, { provider = 'github', remote = 'origin', body = '' } = {}) {
  const push = ['git', '-C', job.worktree, 'push', '-u', remote, job.branch]
  switch (provider) {
    case 'github':
      return [push, ['gh', 'pr', 'create', '--draft', '--base', job.base, '--head', job.branch, '--title', job.title, '--body-file', bodyFile]]
    case 'gitlab':
      return [push, ['glab', 'mr', 'create', '--draft', '--source-branch', job.branch, '--target-branch', job.base, '--title', job.title, '--description', body, '--yes']]
    case 'azure':
      // O Azure DevOps limita a descrição a 4000 caracteres.
      return [push, ['az', 'repos', 'pr', 'create', '--draft', 'true', '--source-branch', job.branch, '--target-branch', job.base, '--title', job.title, '--description', body.length > 4000 ? `${body.slice(0, 3900)}\n\n…(cortado; veja decision.md no job)` : body, '--output', 'json']]
    default:
      return [push]
  }
}

export function compareUrl(provider, remoteUrl, job) {
  const path = repoPath(remoteUrl)
  if (!path) return null
  const b = encodeURIComponent(job.branch)
  if (provider === 'bitbucket') return `https://bitbucket.org/${path}/pull-requests/new?source=${b}&dest=${encodeURIComponent(job.base)}`
  if (provider === 'github') return `https://github.com/${path}/compare/${encodeURIComponent(job.base)}...${b}?expand=1`
  return null
}

// A URL que cada CLI imprime ao criar.
function prUrlFrom(provider, stdout) {
  const out = String(stdout ?? '').trim()
  if (provider === 'azure') {
    try {
      const pr = JSON.parse(out)
      return pr.repository?.webUrl ? `${pr.repository.webUrl}/pullrequest/${pr.pullRequestId}` : String(pr.pullRequestId ?? '')
    } catch {
      return out
    }
  }
  return out.match(/https?:\/\/\S+/g)?.pop() ?? out
}

export function openPr(job, def, { exec = spawnSync, log = () => {}, remote = 'origin' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-pr-'))
  const bodyFile = join(dir, 'body.md')
  const body = prBody(job, def)
  writeFileSync(bodyFile, body)
  const url = exec('git', ['-C', job.worktree, 'remote', 'get-url', remote], { encoding: 'utf8' })
  const remoteUrl = url.status === 0 ? String(url.stdout).trim() : ''
  const provider = detectProvider(remoteUrl)
  const cmds = prCommands(job, bodyFile, { provider, remote, body })
  const cli = cmds[1]?.[0]
  if (cli && !which(cli)) cmds.pop()
  // PR já aberta para o branch (resume, report, segunda tentativa): devolve a existente.
  if (provider === 'github' && cmds[1]) {
    const seen = exec('gh', ['pr', 'view', job.branch, '--json', 'url', '--jq', '.url'], { encoding: 'utf8', cwd: job.worktree, timeout: 60_000 })
    if (seen.status === 0 && /^https?:\/\//.test(String(seen.stdout).trim())) {
      const push = exec(cmds[0][0], cmds[0].slice(1), { encoding: 'utf8', cwd: job.worktree, timeout: 300_000 })
      if (push.status !== 0) return { ok: false, provider, error: String(push.stderr || push.error).trim() }
      return { ok: true, provider, url: String(seen.stdout).trim(), note: 'a PR já existia; push feito' }
    }
  }
  for (const [cmd, ...args] of cmds) {
    log(`$ ${[cmd, ...args].map((a) => (a === body && body ? '<corpo da PR>' : a)).join(' ')}`)
    const r = exec(cmd, args, { encoding: 'utf8', cwd: job.worktree, timeout: 300_000 })
    if (r.status !== 0) return { ok: false, provider, error: String(r.stderr || r.error).trim() }
    if (cmd !== 'git') return { ok: true, provider, url: prUrlFrom(provider, r.stdout) }
  }
  const link = compareUrl(provider, remoteUrl, job)
  const why = cli ? `${cli} não encontrado` : `sem CLI para criar PR em ${provider}`
  return { ok: true, provider, url: link, note: `push feito; ${why}: abra a PR em rascunho${link ? ` em ${link}` : ' no seu provedor'}` }
}

export async function renderReport(job, def, { exec = spawnSync, log = () => {}, narrate = null } = {}) {
  const cfg = def.outputs.report
  if (!cfg?.enabled || !cfg.commands?.length) return { skipped: 'desligado na fábrica' }
  const bin = cfg.commands[0][0]
  if (!which(bin)) return { skipped: `${bin} não encontrado no PATH` }
  const vars = { jobDir: job.jobDir, worktree: job.worktree, base: job.base, head: job.branch }
  const run = (argv) => {
    const [cmd, ...args] = argv
    log(`$ ${[cmd, ...args].join(' ')}`)
    const r = exec(cmd, args, { encoding: 'utf8', cwd: job.worktree })
    return r.status === 0 ? null : `${cmd} falhou: ${String(r.stderr || r.error).trim().split('\n').pop()}`
  }
  const commands = cfg.commands.map((argv) => argv.map((a) => fill(a, vars)))
  // O relatório sai no idioma do job (o delivery-lens cai para inglês se não conhecer o código).
  if (job.lang) for (const argv of commands) if (argv[1] === 'render' && !argv.includes('--lang')) argv.push('--lang', job.lang)
  const isRender = (argv) => argv[1] === 'render'
  // Tudo antes do render (o extract) roda primeiro: o narrador lê a extração.
  for (const argv of commands.filter((a) => !isRender(a))) {
    const err = run(argv)
    if (err) return { skipped: err }
  }
  let narrative = null
  if (narrate) {
    const file = await narrate()
    const ex = commands.find((a) => a[1] === 'extract')
    const extraction = ex && ex.includes('--out') ? ex[ex.indexOf('--out') + 1] : null
    if (file && existsSync(file)) {
      const err = run([bin, 'validate', file, ...(extraction ? ['--extraction', extraction] : [])])
      if (err) log(`narrativa inválida, relatório sai sem ela: ${err}`)
      else narrative = file
    }
  }
  for (const argv of commands.filter(isRender)) {
    const err = run(narrative ? [...argv, '--narrative', narrative] : argv)
    if (err) return { skipped: err }
  }
  if (!existsSync(join(job.jobDir, 'report.html'))) return { skipped: 'report.html não foi gerado' }
  return { file: 'report.html', narrative: narrative ? 'narrative.json' : null }
}
