// Saídas do job: PR em rascunho (só com --open-pr) e relatório do delivery-lens (se instalado).
// GitHub e Azure DevOps pela CLI de cada um; GitLab e Bitbucket pela API REST quando há credencial no
// ambiente (GitLab cai para o glab sem ela); sem meio de criar, push e link.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fill, jobUiLang, t } from './i18n.js'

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


export function prBody(job, def) {
  const parts = [t('pr.generated', { factory: def.id, job: job.id }, jobUiLang(job)), '']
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

// owner/repo (ou workspace/repo, ou grupo/subgrupo/projeto) a partir de https://host[:porta]/a/b(.git),
// ssh://git@host[:porta]/a/b(.git) ou git@host:a/b(.git).
export function repoPath(remoteUrl) {
  const u = String(remoteUrl ?? '').trim()
  let path = null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    try {
      path = decodeURIComponent(new URL(u).pathname)
    } catch {
      return null
    }
  } else {
    path = /^(?:[^@/]+@)?[^/:]+:(.+)$/.exec(u)?.[1] ?? null
  }
  if (!path) return null
  path = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/^scm\//, '')
  return path.includes('/') ? path : null
}

// Origem web do host do remoto (https://host[:porta]); a porta do ssh não vale para a web.
export function remoteOrigin(remoteUrl) {
  const u = String(remoteUrl ?? '').trim()
  if (/^https?:\/\//i.test(u)) {
    try {
      const x = new URL(u)
      return `${x.protocol}//${x.host}`
    } catch {
      return null
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    try {
      return `https://${new URL(u).hostname}`
    } catch {
      return null
    }
  }
  const host = /^(?:[^@/]+@)?([^/:]+):/.exec(u)?.[1]
  return host ? `https://${host}` : null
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
      return [push, ['az', 'repos', 'pr', 'create', '--draft', 'true', '--source-branch', job.branch, '--target-branch', job.base, '--title', job.title, '--description', body.length > 4000 ? `${body.slice(0, 3900)}\n\n${t('pr.truncated', {}, jobUiLang(job))}` : body, '--output', 'json']]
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
  if (provider === 'gitlab') {
    const origin = remoteOrigin(remoteUrl)
    return origin ? `${origin}/${path}/-/merge_requests/new?merge_request[source_branch]=${b}&merge_request[target_branch]=${encodeURIComponent(job.base)}` : null
  }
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

// ------------------------------------------------------------ APIs REST (GitLab, Bitbucket)
// Credenciais só do ambiente: nunca vão para log, job.json ou mensagem de erro (redact).

export function apiCredentials(provider, env = process.env) {
  if (provider === 'gitlab') {
    // Bearer serve para token pessoal (glpat-…) e para o token OAuth do `glab auth login`;
    // PRIVATE-TOKEN só aceita o pessoal (conferido no gitlab.com).
    if (env.GITLAB_TOKEN) return { headers: { Authorization: `Bearer ${env.GITLAB_TOKEN}` }, secrets: [env.GITLAB_TOKEN] }
    if (env.CI_JOB_TOKEN) return { headers: { 'JOB-TOKEN': env.CI_JOB_TOKEN }, secrets: [env.CI_JOB_TOKEN] }
  }
  if (provider === 'bitbucket') {
    if (env.BITBUCKET_TOKEN) return { headers: { Authorization: `Bearer ${env.BITBUCKET_TOKEN}` }, secrets: [env.BITBUCKET_TOKEN] }
    // Atlassian API token (e-mail + token) ou o app password antigo (usuário + senha de app).
    const user = env.BITBUCKET_EMAIL ?? env.BITBUCKET_USERNAME
    const pass = env.BITBUCKET_API_TOKEN ?? env.BITBUCKET_APP_PASSWORD
    if (user && pass) {
      const basic = Buffer.from(`${user}:${pass}`).toString('base64')
      return { headers: { Authorization: `Basic ${basic}` }, secrets: [pass, basic] }
    }
  }
  return null
}

export function redact(text, secrets = []) {
  let out = String(text ?? '')
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('***')
  return out
}

// fetch com prazo; devolve { status, json } ou lança Error já sem segredos.
async function callApi(fetchFn, method, url, { headers, secrets }, body, timeoutMs, log) {
  log(`$ ${method} ${url}`)
  let res
  try {
    res = await fetchFn(url, {
      method,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw new Error(redact(`${method} ${url}: ${e.name === 'TimeoutError' ? `no answer in ${Math.round(timeoutMs / 1000)} s` : e.message}`, secrets))
  }
  const text = await res.text().catch(() => '')
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {}
  return { status: res.status, json, text: redact(text, secrets).slice(0, 500) }
}

const apiError = (provider, r, secrets) => {
  const msg = r.json?.error?.message ?? r.json?.message ?? r.json?.error ?? r.text
  return redact(`${provider} API ${r.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`, secrets).slice(0, 500)
}

// GitLab: MR já aberta para o branch ou uma nova, marcada Draft. Devolve { url, existed } ou { error }.
export async function gitlabMergeRequest({ remoteUrl, job, body, creds, fetchFn = globalThis.fetch, timeoutMs = 30_000, log = () => {} }) {
  const origin = remoteOrigin(remoteUrl)
  const path = repoPath(remoteUrl)
  if (!origin || !path) return { error: `gitlab: cannot read host and project from the remote (${redact(remoteUrl, creds.secrets)})` }
  const base = `${origin}/api/v4/projects/${encodeURIComponent(path)}/merge_requests`
  const find = async () => {
    const r = await callApi(fetchFn, 'GET', `${base}?state=opened&source_branch=${encodeURIComponent(job.branch)}`, creds, null, timeoutMs, log)
    return r.status === 200 && Array.isArray(r.json) && r.json[0]?.web_url ? r.json[0].web_url : null
  }
  try {
    const seen = await find()
    if (seen) return { url: seen, existed: true }
    const title = /^(draft|wip):/i.test(job.title) ? job.title : `Draft: ${job.title}`
    const r = await callApi(fetchFn, 'POST', base, creds, { source_branch: job.branch, target_branch: job.base, title, description: body, remove_source_branch: false }, timeoutMs, log)
    if ((r.status === 201 || r.status === 200) && r.json?.web_url) return { url: r.json.web_url }
    if (r.status === 409) {
      const again = await find()
      if (again) return { url: again, existed: true }
    }
    return { error: apiError('gitlab', r, creds.secrets) }
  } catch (e) {
    return { error: redact(e.message, creds.secrets) }
  }
}

// Bitbucket Cloud: PR já aberta para o branch ou uma nova em rascunho. Devolve { url, existed } ou { error }.
export async function bitbucketPullRequest({ remoteUrl, job, body, creds, fetchFn = globalThis.fetch, timeoutMs = 30_000, log = () => {} }) {
  const path = repoPath(remoteUrl)
  const [workspace, repo] = path?.split('/') ?? []
  if (!workspace || !repo) return { error: `bitbucket: cannot read workspace and repository from the remote (${redact(remoteUrl, creds.secrets)})` }
  const base = `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repo)}/pullrequests`
  const find = async () => {
    const q = `source.branch.name="${job.branch.replaceAll('"', '\\"')}" AND state="OPEN"`
    const r = await callApi(fetchFn, 'GET', `${base}?q=${encodeURIComponent(q)}`, creds, null, timeoutMs, log)
    return r.status === 200 ? r.json?.values?.[0]?.links?.html?.href ?? null : null
  }
  try {
    const seen = await find()
    if (seen) return { url: seen, existed: true }
    const r = await callApi(fetchFn, 'POST', base, creds, { title: job.title, description: body, source: { branch: { name: job.branch } }, destination: { branch: { name: job.base } }, draft: true }, timeoutMs, log)
    if ((r.status === 201 || r.status === 200) && r.json?.links?.html?.href) return { url: r.json.links.html.href }
    const again = await find()
    if (again) return { url: again, existed: true }
    return { error: apiError('bitbucket', r, creds.secrets) }
  } catch (e) {
    return { error: redact(e.message, creds.secrets) }
  }
}

export async function openPr(job, def, { exec = spawnSync, log = () => {}, remote = 'origin', env = process.env, fetch: fetchFn = globalThis.fetch, timeoutMs = 30_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-pr-'))
  const bodyFile = join(dir, 'body.md')
  const body = prBody(job, def)
  writeFileSync(bodyFile, body)
  const url = exec('git', ['-C', job.worktree, 'remote', 'get-url', remote], { encoding: 'utf8' })
  const remoteUrl = url.status === 0 ? String(url.stdout).trim() : ''
  const provider = detectProvider(remoteUrl, env.FACTORY_PR_PROVIDER)
  const cmds = prCommands(job, bodyFile, { provider, remote, body })
  // GitLab e Bitbucket com credencial: push e a API REST.
  const creds = apiCredentials(provider, env)
  if (creds) {
    log(`$ ${cmds[0].join(' ')}`)
    const push = exec(cmds[0][0], cmds[0].slice(1), { encoding: 'utf8', cwd: job.worktree, timeout: 300_000 })
    if (push.status !== 0) return { ok: false, provider, error: redact(String(push.stderr || push.error).trim(), creds.secrets) }
    const api = provider === 'gitlab' ? gitlabMergeRequest : bitbucketPullRequest
    const r = await api({ remoteUrl, job, body, creds, fetchFn, timeoutMs, log })
    if (r.error) return { ok: false, provider, error: r.error }
    return { ok: true, provider, url: r.url, ...(r.existed ? { note: t('pr.existed') } : {}) }
  }
  const cli = cmds[1]?.[0]
  if (cli && !which(cli)) cmds.pop()
  // PR já aberta para o branch (resume, report, segunda tentativa): devolve a existente.
  if (provider === 'github' && cmds[1]) {
    const seen = exec('gh', ['pr', 'view', job.branch, '--json', 'url', '--jq', '.url'], { encoding: 'utf8', cwd: job.worktree, timeout: 60_000 })
    if (seen.status === 0 && /^https?:\/\//.test(String(seen.stdout).trim())) {
      const push = exec(cmds[0][0], cmds[0].slice(1), { encoding: 'utf8', cwd: job.worktree, timeout: 300_000 })
      if (push.status !== 0) return { ok: false, provider, error: String(push.stderr || push.error).trim() }
      return { ok: true, provider, url: String(seen.stdout).trim(), note: t('pr.existed') }
    }
  }
  for (const [cmd, ...args] of cmds) {
    log(`$ ${[cmd, ...args].map((a) => (a === body && body ? t('pr.bodyPlaceholder') : a)).join(' ')}`)
    const r = exec(cmd, args, { encoding: 'utf8', cwd: job.worktree, timeout: 300_000 })
    if (r.status !== 0) return { ok: false, provider, error: String(r.stderr || r.error).trim() }
    if (cmd !== 'git') return { ok: true, provider, url: prUrlFrom(provider, r.stdout) }
  }
  const link = compareUrl(provider, remoteUrl, job)
  const why = cli ? t('pr.cliMissing', { cli }) : t('pr.noCli', { provider })
  return { ok: true, provider, url: link, note: link ? t('pr.pushedAt', { why, link }) : t('pr.pushedProvider', { why }) }
}

export async function renderReport(job, def, { exec = spawnSync, log = () => {}, narrate = null } = {}) {
  const cfg = def.outputs.report
  if (!cfg?.enabled || !cfg.commands?.length) return { skipped: t('report.disabled') }
  const bin = cfg.commands[0][0]
  if (!which(bin)) return { skipped: t('report.binMissing', { bin }) }
  const vars = { jobDir: job.jobDir, worktree: job.worktree, base: job.base, head: job.branch }
  const run = (argv) => {
    const [cmd, ...args] = argv
    log(`$ ${[cmd, ...args].join(' ')}`)
    const r = exec(cmd, args, { encoding: 'utf8', cwd: job.worktree })
    return r.status === 0 ? null : t('report.cmdFailed', { cmd, error: String(r.stderr || r.error).trim().split('\n').pop() })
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
      if (err) log(t('report.badNarrative', { error: err }))
      else narrative = file
    }
  }
  for (const argv of commands.filter(isRender)) {
    const err = run(narrative ? [...argv, '--narrative', narrative] : argv)
    if (err) return { skipped: err }
  }
  if (!existsSync(join(job.jobDir, 'report.html'))) return { skipped: t('report.noHtml') }
  return { file: 'report.html', narrative: narrative ? 'narrative.json' : null }
}
