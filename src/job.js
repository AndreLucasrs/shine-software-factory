// Pasta do job e job.json. Contrato lido pelo delivery-lens (--context <dir>):
//   job.json  intake.md  spec.md  round-N/build.md  round-N/gate.txt  round-N/review-<role>.md  decision.md
//   (sustentacao: triage.md  repro.md  root-cause.md)
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { t } from './i18n.js'

export const JOB_STATUSES = ['running', 'needs_info', 'rejected', 'not_reproduced', 'escalated', 'approved', 'failed']

export function slugify(text, max = 40) {
  const s = String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '')
  return s || 'job'
}

export function cardTitle(card) {
  const first = String(card).split('\n').find((l) => l.trim()) ?? 'job'
  return first.replace(/^#+\s*/, '').trim().slice(0, 120)
}

export function jobsDir(repo) {
  return join(repo, 'factory', 'jobs')
}

// Id livre: nem pasta de job, nem branch factory/<id> sobrando de um job apagado. A pasta é criada
// aqui (mkdir sem recursive falha se outra execução pegou o mesmo id no mesmo instante).
export function allocateJobId(repo, wanted) {
  const base = slugify(wanted)
  mkdirSync(jobsDir(repo), { recursive: true })
  const branchExists = (id) => spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/factory/${id}`], { cwd: repo }).status === 0
  for (let n = 1; n < 1000; n++) {
    const id = n === 1 ? base : `${base}-${n}`
    if (existsSync(join(jobsDir(repo), id)) || branchExists(id)) continue
    try {
      mkdirSync(join(jobsDir(repo), id))
      return id
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
  }
  throw new Error(t('err.noFreeId', { id: base }))
}

// O processo dono de um job ainda existe? De outra máquina não dá para saber (devolve true).
export function processAlive(p) {
  if (!p?.pid || p.host !== hostname()) return true
  try {
    process.kill(p.pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

// Heartbeat older than this means the process stopped, whatever the host (the Orca panel reads the same rule).
export const HEARTBEAT_STALE_MS = 120_000

// Is a running job still being driven? With heartbeatAt, only its age counts; without it (jobs from
// older versions), the local pid check, and another host counts as alive. Not running: null.
export function jobAlive(job, now = Date.now()) {
  if (job?.status !== 'running') return null
  const beat = Date.parse(job.process?.heartbeatAt ?? '')
  if (Number.isFinite(beat)) return now - beat <= HEARTBEAT_STALE_MS
  return processAlive(job.process)
}

// Trava por job: só um run/resume/report por vez (dois cliques no painel, dois terminais).
// Trava de processo morto na mesma máquina é tomada.
export function acquireLock(repo, id) {
  const file = join(jobsDir(repo), id, '.lock')
  const me = { pid: process.pid, host: hostname(), at: new Date().toISOString() }
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(file, JSON.stringify(me), { flag: 'wx' })
      return () => {
        try {
          if (JSON.parse(readFileSync(file, 'utf8')).pid === process.pid) rmSync(file, { force: true })
        } catch {}
      }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let owner = null
      try {
        owner = JSON.parse(readFileSync(file, 'utf8'))
      } catch {}
      if (owner && processAlive(owner)) throw new Error(t('err.locked', { id, pid: owner.pid, host: owner.host, at: owner.at }))
      rmSync(file, { force: true })
    }
  }
  throw new Error(t('err.lockFailed', { id }))
}

export function jobPaths(repo, id) {
  const dir = join(jobsDir(repo), id)
  return { dir, json: join(dir, 'job.json'), tasks: join(dir, '.tasks') }
}

export function readJob(repo, id) {
  const { json } = jobPaths(repo, id)
  if (!existsSync(json)) throw new Error(t('err.jobNotFound', { file: json }))
  return JSON.parse(readFileSync(json, 'utf8'))
}

export function writeJob(repo, job) {
  const { dir, json } = jobPaths(repo, job.id)
  mkdirSync(dir, { recursive: true })
  job.updatedAt = new Date().toISOString()
  const tmp = `${json}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(job, null, 2) + '\n')
  renameSync(tmp, json) // escrita atômica: quem lê (status, plugin, delivery-lens) nunca vê meio arquivo
  return job
}
