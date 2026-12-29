// Local engine: the same surface the engine uses from OrcaCli (src/orca-adapter.js), with no Orca at all.
// Runs, Tasks and gates are local records (ids local_run_…, local_task_…, local_gate_…); a worker is the
// agent's CLI started headless in the job worktree (src/agents.js), and the Task ends when it exits:
// exit 0 → completed, anything else → failed. No human gate system: an escalation stops the job and the
// person answers with `factory resume <job> --answer …` (createGate only returns an id for job.json).
//
// Worktree: <repo>/../<repo-name>-factory-<id>, the same place Orca puts it. Outside the repo on purpose:
// a full checkout nested in the repo would be picked up by the project's own test runners, linters and
// globs, and every repo would need one more .gitignore entry.
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { agentArgv, findOnPath, loadAgentMap, envVarFor } from './agents.js'
import { t } from './i18n.js'

const rid = (p) => `${p}_${randomBytes(6).toString('hex')}`

// The instruction each agent receives; the spec file has the role, the job and the output contract.
export const localPrompt = (specFile) => `Your task spec is in ${specFile}. Read it and follow it exactly; write the artifact it names.`

export function localWorktreePath(repo, name) {
  return join(dirname(repo), `${basename(repo)}-${name}`)
}

const killGroup = (pid, sig) => {
  try {
    process.kill(-pid, sig)
    return true
  } catch {
    return false
  }
}

export class LocalAgents {
  constructor({ repo = null, env, agents, onCommand, killGraceMs = 5000 } = {}) {
    this.kind = 'local'
    this.logName = 'engine.log'
    this.env = env ?? process.env
    this.repo = repo
    this.agents = agents ?? loadAgentMap({ repo, env: this.env })
    this.onCommand = onCommand ?? (() => {})
    this.killGraceMs = killGraceMs
    this.tasks = new Map()
    this.procs = new Map()
  }

  // Before anything is created: every role has a command and the command is installed.
  preflight(def) {
    for (const [role, r] of Object.entries(def.roles)) {
      const [bin] = agentArgv(this.agents, r.agent, { prompt: 'x', model: r.model, role })
      if (!findOnPath(bin, this.env)) throw new Error(t('agents.notFound', { agent: r.agent, role, bin, env: envVarFor(r.agent) }))
    }
  }

  // The commands one role would run (factory plan).
  commandFor(agent, { prompt, model, role } = {}) {
    return agentArgv(this.agents, agent, { prompt, model, role })
  }

  async createWorkspace({ repo, name, branch, base }) {
    const path = localWorktreePath(repo, name)
    if (existsSync(path)) throw new Error(t('local.worktreeExists', { path }))
    const args = ['worktree', 'add', '-q', '-b', branch, path, base]
    this.onCommand(['git', ...args])
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(t('local.worktreeFailed', { error: (r.stderr || r.stdout || r.error?.message || '').trim() }))
    return { worktree: { path, branch } }
  }

  async createRun() {
    return rid('local_run')
  }

  async createTask({ specFile, title }) {
    const id = rid('local_task')
    this.tasks.set(id, { specFile, title })
    return id
  }

  // cwd: the job worktree; workDir: the job folder mirror inside it (ignored by git), where the spec is
  // copied so agents sandboxed to their working directory can read it.
  async startWorker({ taskId, agent, model, cwd, workDir }) {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error(`unknown task ${taskId}`)
    let spec = task.specFile
    if (workDir) {
      mkdirSync(join(workDir, '.tasks'), { recursive: true })
      spec = join(workDir, '.tasks', basename(task.specFile))
      copyFileSync(task.specFile, spec)
    }
    const argv = agentArgv(this.agents, agent, { prompt: localPrompt(spec), model })
    const logFile = task.specFile.replace(/\.md$/, '') + '.log'
    this.onCommand(argv)
    const fd = openSync(logFile, 'a')
    let child
    const exited = new Promise((resolve) => {
      try {
        child = spawn(argv[0], argv.slice(1), { cwd, env: this.env, stdio: ['ignore', fd, fd], detached: true })
      } catch (e) {
        resolve({ code: -1, error: e.message })
        return
      }
      child.on('error', (e) => resolve({ code: -1, error: e.message }))
      child.on('close', (code, signal) => resolve({ code: code ?? -1, signal }))
    })
    exited.finally(() => closeSync(fd))
    const dispatchId = child?.pid ? `local_proc_${child.pid}` : rid('local_proc')
    const proc = { pid: child?.pid ?? null, exited, logFile, bin: argv[0] }
    task.dispatchId = dispatchId
    this.procs.set(dispatchId, proc)
    return { dispatchId, receipt: { pid: proc.pid, argv, log: logFile } }
  }

  // Resolves when the agent exits; on timeout the whole process group dies (like the gate).
  async waitForTask({ taskId, dispatchId, timeoutMs = 60 * 60 * 1000 }) {
    const proc = this.procs.get(dispatchId ?? this.tasks.get(taskId)?.dispatchId)
    if (!proc) return { status: 'failed', reason: `unknown task ${taskId}` }
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs)
    })
    const done = await Promise.race([proc.exited, timeout])
    clearTimeout(timer)
    if (!done) {
      if (proc.pid) killGroup(proc.pid, 'SIGKILL')
      await proc.exited
      return { status: 'timeout', reason: t('local.timeout', { n: Math.max(1, Math.round(timeoutMs / 60000)), log: proc.logFile }) }
    }
    // Whatever the agent left running (a dev server, a watcher) goes with it.
    if (proc.pid) killGroup(proc.pid, 'SIGKILL')
    if (done.error) return { status: 'failed', reason: t('local.spawnFailed', { bin: proc.bin, error: done.error }) }
    if (done.code === 0) return { status: 'completed' }
    return { status: 'failed', reason: t('local.exit', { code: done.signal ?? done.code, log: proc.logFile }) }
  }

  async updateTask() {
    return {}
  }

  async createGate() {
    return rid('local_gate')
  }

  async listGates() {
    return []
  }

  async listTasks() {
    return []
  }

  async resolveGate() {
    return {}
  }

  async useRun() {
    return {}
  }

  async stopWorker(dispatchId) {
    const proc = this.procs.get(dispatchId)
    if (!proc?.pid) return {}
    killGroup(proc.pid, 'SIGTERM')
    const gone = await Promise.race([proc.exited.then(() => true), new Promise((r) => setTimeout(() => r(false), this.killGraceMs))])
    if (!gone) killGroup(proc.pid, 'SIGKILL')
    return {}
  }

  // Ctrl-C: synchronous, the process is about to exit.
  stopWorkerSync(dispatchId) {
    const proc = this.procs.get(dispatchId)
    if (proc?.pid) killGroup(proc.pid, 'SIGKILL')
  }
}
