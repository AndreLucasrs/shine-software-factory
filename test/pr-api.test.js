// Draft PRs through the GitLab and Bitbucket REST APIs, with a fake fetch (no network).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadFactory } from '../src/factory-def.js'
import { openPr, remoteOrigin, repoPath } from '../src/outputs.js'
import { tmp } from './helpers.js'

const TOKEN = 'tok-SECRET-1234567890'

function setup(remote) {
  const dir = tmp('osf-prapi-')
  writeFileSync(join(dir, 'decision.md'), 'decisão\n')
  const job = { id: 'x', jobDir: dir, worktree: dir, base: 'main', branch: 'factory/x', title: 'Fix sum' }
  const execCalls = []
  const exec = (cmd, args) => {
    execCalls.push([cmd, ...args].join(' '))
    if (cmd === 'git' && args.includes('get-url')) return { status: 0, stdout: remote }
    return { status: 0, stdout: '' }
  }
  return { job, exec, execCalls, def: loadFactory('feature') }
}

// fetch that answers from a list of [method, urlPrefix, status, json] and records each request.
function fakeFetch(routes) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null, signal: init.signal })
    const hit = routes.find(([m, u]) => m === init.method && url.startsWith(u))
    if (!hit) return { status: 404, text: async () => '{"message":"404 Not Found"}' }
    if (hit[2] === 'throw') throw new Error(`connect failed with ${TOKEN}`)
    return { status: hit[2], text: async () => JSON.stringify(hit[3]) }
  }
  return { fn, calls }
}

test('remote parsing: host and project from https, ssh and scp forms (self-hosted, port, subgroups)', () => {
  assert.equal(repoPath('ssh://git@gitlab.example.com:2222/grupo/sub/app.git'), 'grupo/sub/app')
  assert.equal(remoteOrigin('ssh://git@gitlab.example.com:2222/grupo/sub/app.git'), 'https://gitlab.example.com')
  assert.equal(repoPath('git@gitlab.example.com:grupo/app.git'), 'grupo/app')
  assert.equal(remoteOrigin('git@gitlab.example.com:grupo/app.git'), 'https://gitlab.example.com')
  assert.equal(remoteOrigin('https://user@git.example.com:8443/g/app.git'), 'https://git.example.com:8443')
  assert.equal(repoPath('https://user@git.example.com:8443/g/app.git'), 'g/app')
  assert.equal(repoPath('https://bitbucket.org/acme/app/'), 'acme/app')
})

test('GitLab API: push, then POST a Draft MR with a Bearer token; returns web_url; token never leaks', async () => {
  const { job, exec, execCalls, def } = setup('git@gitlab.example.com:grupo/sub/app.git')
  const api = 'https://gitlab.example.com/api/v4/projects/grupo%2Fsub%2Fapp/merge_requests'
  const f = fakeFetch([['GET', api, 200, []], ['POST', api, 201, { web_url: 'https://gitlab.example.com/grupo/sub/app/-/merge_requests/3' }]])
  const logs = []
  const r = await openPr(job, def, { exec, env: { GITLAB_TOKEN: TOKEN }, fetch: f.fn, log: (m) => logs.push(m) })
  assert.deepEqual([r.ok, r.provider, r.url, r.note], [true, 'gitlab', 'https://gitlab.example.com/grupo/sub/app/-/merge_requests/3', undefined])
  assert.ok(execCalls.some((c) => c.includes('push -u origin factory/x')), 'pushed first')
  assert.equal(f.calls[0].url, `${api}?state=opened&source_branch=factory%2Fx`)
  const post = f.calls[1]
  assert.equal(post.method, 'POST')
  assert.equal(post.headers.Authorization, `Bearer ${TOKEN}`)
  assert.ok(post.signal instanceof AbortSignal, 'fetch has a timeout')
  assert.deepEqual({ ...post.body, description: undefined }, { source_branch: 'factory/x', target_branch: 'main', title: 'Draft: Fix sum', description: undefined, remove_source_branch: false })
  assert.match(post.body.description, /decisão/)
  assert.ok(!JSON.stringify([logs, r]).includes(TOKEN))
})

test('GitLab API: CI_JOB_TOKEN uses JOB-TOKEN; an open MR is returned; 409 looks it up again', async () => {
  const { job, exec, def } = setup('https://gitlab.com/g/app.git')
  const api = 'https://gitlab.com/api/v4/projects/g%2Fapp/merge_requests'
  let f = fakeFetch([['GET', api, 200, [{ web_url: 'https://gitlab.com/g/app/-/merge_requests/9' }]]])
  let r = await openPr(job, def, { exec, env: { CI_JOB_TOKEN: TOKEN }, fetch: f.fn })
  assert.deepEqual([r.ok, r.url], [true, 'https://gitlab.com/g/app/-/merge_requests/9'])
  assert.match(r.note, /já existia/)
  assert.equal(f.calls[0].headers['JOB-TOKEN'], TOKEN)
  assert.equal(f.calls.length, 1, 'no POST when one is open')

  let gets = 0
  const conflict = async (url, init) => {
    if (init.method === 'POST') return { status: 409, text: async () => '{"message":["Another open merge request already exists"]}' }
    gets++
    return { status: 200, text: async () => JSON.stringify(gets > 1 ? [{ web_url: 'https://gitlab.com/g/app/-/merge_requests/10' }] : []) }
  }
  r = await openPr(job, def, { exec, env: { GITLAB_TOKEN: TOKEN }, fetch: conflict })
  assert.deepEqual([r.ok, r.url], [true, 'https://gitlab.com/g/app/-/merge_requests/10'])
})

test('GitLab API: errors come back without the token; FACTORY_PR_PROVIDER=gitlab works for any host', async () => {
  const { job, exec, def } = setup('git@git.example.com:team/app.git')
  let f = fakeFetch([['GET', 'https://git.example.com/', 'throw']])
  let r = await openPr(job, def, { exec, env: { GITLAB_TOKEN: TOKEN, FACTORY_PR_PROVIDER: 'gitlab' }, fetch: f.fn })
  assert.equal(r.ok, false)
  assert.equal(r.provider, 'gitlab')
  assert.match(r.error, /connect failed with \*\*\*/)
  assert.ok(!r.error.includes(TOKEN))
  f = fakeFetch([['GET', 'https://git.example.com/', 200, []], ['POST', 'https://git.example.com/', 403, { message: `403 Forbidden for ${TOKEN}` }]])
  r = await openPr(job, def, { exec, env: { GITLAB_TOKEN: TOKEN, FACTORY_PR_PROVIDER: 'gitlab' }, fetch: f.fn })
  assert.equal(r.ok, false)
  assert.match(r.error, /gitlab API 403/)
  assert.ok(!r.error.includes(TOKEN))
})

test('Bitbucket API: Bearer token, draft PR body, returns links.html.href', async () => {
  const { job, exec, execCalls, def } = setup('git@bitbucket.org:acme/app.git')
  const api = 'https://api.bitbucket.org/2.0/repositories/acme/app/pullrequests'
  const f = fakeFetch([['GET', api, 200, { values: [] }], ['POST', api, 201, { id: 5, links: { html: { href: 'https://bitbucket.org/acme/app/pull-requests/5' } } }]])
  const r = await openPr(job, def, { exec, env: { BITBUCKET_TOKEN: TOKEN }, fetch: f.fn })
  assert.deepEqual([r.ok, r.provider, r.url], [true, 'bitbucket', 'https://bitbucket.org/acme/app/pull-requests/5'])
  assert.ok(execCalls.some((c) => c.includes('push -u origin factory/x')))
  assert.equal(decodeURIComponent(f.calls[0].url.split('?q=')[1]), 'source.branch.name="factory/x" AND state="OPEN"')
  const post = f.calls[1]
  assert.equal(post.headers.Authorization, `Bearer ${TOKEN}`)
  assert.deepEqual({ ...post.body, description: undefined }, { title: 'Fix sum', description: undefined, source: { branch: { name: 'factory/x' } }, destination: { branch: { name: 'main' } }, draft: true })
})

test('Bitbucket API: Basic with username + app password; existing PR returned; errors without secrets', async () => {
  const { job, exec, def } = setup('https://acme@bitbucket.org/acme/app.git')
  const env = { BITBUCKET_USERNAME: 'bot', BITBUCKET_APP_PASSWORD: TOKEN }
  const basic = Buffer.from(`bot:${TOKEN}`).toString('base64')
  let f = fakeFetch([['GET', 'https://api.bitbucket.org/', 200, { values: [{ links: { html: { href: 'https://bitbucket.org/acme/app/pull-requests/2' } } }] }]])
  let r = await openPr(job, def, { exec, env, fetch: f.fn })
  assert.deepEqual([r.ok, r.url], [true, 'https://bitbucket.org/acme/app/pull-requests/2'])
  assert.match(r.note, /já existia/)
  assert.equal(f.calls[0].headers.Authorization, `Basic ${basic}`)
  f = fakeFetch([['GET', 'https://api.bitbucket.org/', 200, { values: [] }], ['POST', 'https://api.bitbucket.org/', 400, { error: { message: `bad request ${basic} ${TOKEN}` } }]])
  r = await openPr(job, def, { exec, env, fetch: f.fn })
  assert.equal(r.ok, false)
  assert.match(r.error, /bitbucket API 400/)
  assert.ok(!r.error.includes(TOKEN) && !r.error.includes(basic))
})

test('without credentials: Bitbucket pushes and returns the new-PR link; no API call', async () => {
  const { job, exec, def } = setup('git@bitbucket.org:acme/app.git')
  const f = fakeFetch([])
  const r = await openPr(job, def, { exec, env: { BITBUCKET_USERNAME: 'only-user' }, fetch: f.fn })
  assert.equal(r.url, 'https://bitbucket.org/acme/app/pull-requests/new?source=factory%2Fx&dest=main')
  assert.equal(f.calls.length, 0)
})

test('Bitbucket: an Atlassian API token (BITBUCKET_EMAIL + BITBUCKET_API_TOKEN) is sent as Basic auth', async () => {
  const { apiCredentials } = await import('../src/outputs.js')
  const c = apiCredentials('bitbucket', { BITBUCKET_EMAIL: 'dev@example.invalid', BITBUCKET_API_TOKEN: 'tok' })
  assert.equal(c.headers.Authorization, `Basic ${Buffer.from('dev@example.invalid:tok').toString('base64')}`)
  assert.ok(c.secrets.includes('tok'))
})
