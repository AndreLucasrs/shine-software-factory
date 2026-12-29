// Adaptador do Orca: o ÚNICO lugar que conhece comandos, flags e formato de saída do `orca`.
// Fonte: docs/site/content/docs/cli/orchestration.mdx, `orca skills get orchestration --full`
// e `orca orchestration <cmd> --help` (Orca instalado em dez/2026).
//
// Pontos que a documentação não fecha e ficam isolados aqui:
//  1. Formato do JSON: a doc garante {"ok":true,"result":{...}}, não os nomes dos campos. Os nomes
//     abaixo foram conferidos no Orca 1.4.326 (amostras em test/fixtures/orca-1.4.326.js, contrato em
//     test/orca-contract.test.js); pickId() lê esses primeiro e mantém os caminhos antigos como reserva.
//  2. Esperar worker_done de um SCRIPT: a doc manda agentes não fazerem polling e diz que
//     "um script que só observa a caixa deve usar --peek (inclusive --peek --wait) e nunca --ack".
//     Então: `check --peek --wait` serve só para acordar; a verdade vem de `task-list` (status da Task).
//  3. Identidade do coordenador: run-create/task-create usam o chat ou ORCA_TERMINAL_HANDLE de quem chama.
//     O engine herda isso quando roda dentro de um terminal/chat do Orca; fora dele, use FACTORY_ORCA_FROM.
//  4. Tasks sem worker (gate, decisão humana) são atualizadas pelo coordenador com task-update;
//     a doc só mostra esse uso para recuperação, então essas chamadas são "best effort".
import { spawn, spawnSync } from 'node:child_process'
import { t } from './i18n.js'

export class OrcaError extends Error {
  constructor(args, code, stderr) {
    super(t('orca.failed', { cmd: args.slice(0, 2).join(' '), code, detail: String(stderr).trim().split('\n').pop() }))
    this.code = code
    this.stderr = stderr
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Campo do id em cada resposta, conferido no Orca 1.4.326 (visão concisa do --json):
//   run-create → result.runId · task-create → result.taskId · gate-create → result.gateId
//   worker-start → result.dispatchId (ids ctx_…)
export const CONFIRMED_ID = { run: 'runId', task: 'taskId', gate: 'gateId', dispatch: 'dispatchId' }

export function pickId(result, kind) {
  const r = result ?? {}
  const cands = [r[CONFIRMED_ID[kind] ?? `${kind}Id`], r[kind]?.id, r[`${kind}Id`], r[`${kind}_id`], r.id, r[kind]]
  return cands.find((v) => typeof v === 'string' && v) ?? null
}

// Argumentos de cada comando (puros: usados pelo plan e pela execução).
export function makeArgs({ environment = 'local', from = null } = {}) {
  const env = environment ? ['--environment', environment] : []
  const fr = from ? ['--from', from] : []
  return {
    worktreeCreate: ({ repo, name, branch, base }) => [
      'worktree', 'create', ...env, '--name', name, '--repo', `path:${repo}`,
      '--base-branch', base, '--branch', branch, '--no-parent', '--json',
    ],
    runCreate: ({ objective }) => ['orchestration', 'run-create', ...env, '--objective', objective, ...fr, '--json'],
    taskCreate: ({ runId, specFile, title, displayName, deps }) => [
      'orchestration', 'task-create', ...env, '--run', runId, '--spec-file', specFile,
      '--task-title', title, '--display-name', displayName,
      ...(deps?.length ? ['--deps', JSON.stringify(deps)] : []), ...fr, '--json',
    ],
    workerStart: ({ runId, taskId, worktree, agent, model, effort }) => [
      'orchestration', 'worker-start', ...env, '--run', runId, '--task', taskId, '--worktree', worktree,
      '--agent', agent, ...(model ? ['--model', model] : []), ...(model && effort ? ['--effort', effort] : []),
      ...fr, '--json',
    ],
    taskList: ({ runId }) => ['orchestration', 'task-list', ...env, '--run', runId, ...fr, '--json'],
    // check não aceita --environment (a caixa de correio fica no Orca local).
    checkPeek: ({ runId, timeoutMs }) => [
      'orchestration', 'check', '--run', runId, '--peek', '--wait', '--types', 'worker_done,escalation',
      '--timeout-ms', String(timeoutMs), '--json',
    ],
    taskUpdate: ({ runId, taskId, status, result }) => [
      'orchestration', 'task-update', ...env, '--id', taskId, '--status', status,
      ...(result ? ['--result', result] : []), '--run', runId, ...fr, '--json',
    ],
    gateCreate: ({ taskId, question, options }) => [
      'orchestration', 'gate-create', ...env, '--task', taskId, '--question', question,
      '--options', JSON.stringify(options), ...fr, '--json',
    ],
    // --full: a visão concisa do gate-list não traz a resolution (conferido no Orca real, dez/2026).
    gateList: ({ runId }) => ['orchestration', 'gate-list', ...env, '--run', runId, ...fr, '--json', '--full'],
    // A Run fica presa ao terminal que a criou; de outro terminal (ex.: o do painel) é preciso run-use.
    runUse: ({ runId }) => ['orchestration', 'run-use', ...env, '--id', runId, ...fr, '--json'],
    workerStop: ({ dispatchId }) => ['orchestration', 'worker-stop', ...env, '--dispatch', dispatchId, '--json'],
    gateResolve: ({ id, resolution }) => ['orchestration', 'gate-resolve', ...env, '--id', id, '--resolution', resolution, ...fr, '--json'],
  }
}

export class OrcaCli {
  constructor({ bin = process.env.FACTORY_ORCA_BIN || 'orca', environment, from, pollMs = 5000, onCommand, env } = {}) {
    this.bin = bin
    this.env = env ?? process.env
    this.args = makeArgs({
      environment: environment ?? process.env.FACTORY_ORCA_ENVIRONMENT ?? 'local',
      from: from ?? process.env.FACTORY_ORCA_FROM ?? null,
    })
    this.pollMs = Number(this.env.FACTORY_POLL_MS ?? pollMs)
    this.onCommand = onCommand ?? (() => {})
    this.seen = new Set()
    this.escalations = []
  }

  exec(args, { cwd } = {}) {
    this.onCommand([this.bin, ...args])
    return new Promise((resolve, reject) => {
      const p = spawn(this.bin, args, { cwd, env: this.env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      p.stdout.on('data', (d) => (out += d))
      p.stderr.on('data', (d) => (err += d))
      p.on('error', (e) => reject(new OrcaError(args, -1, e.message)))
      p.on('close', (code) => {
        if (code !== 0) return reject(new OrcaError(args, code, err || out))
        // A saída --json é uma linha {"ok":true,"result":{...}}, mas com --full vem indentada em várias
        // linhas (conferido no Orca real). Tenta a saída inteira e, se não der, a última linha.
        const text = out.trim()
        const line = text.split('\n').filter(Boolean).pop() ?? '{}'
        try {
          let json
          try {
            json = JSON.parse(text || '{}')
          } catch {
            json = JSON.parse(line)
          }
          if (json.ok === false) return reject(new OrcaError(args, code, JSON.stringify(json.error ?? json)))
          resolve(json.result ?? json)
        } catch {
          resolve({ raw: out })
        }
      })
    })
  }

  async createWorkspace({ repo, name, branch, base }) {
    return this.exec(this.args.worktreeCreate({ repo, name, branch, base }), { cwd: repo })
  }

  async createRun({ objective }) {
    const r = await this.exec(this.args.runCreate({ objective }))
    const id = pickId(r, 'run')
    if (!id) throw new Error(t('orca.noId', { cmd: 'run-create', what: 'Run', result: JSON.stringify(r) }))
    return id
  }

  async createTask(opts) {
    const r = await this.exec(this.args.taskCreate(opts))
    const id = pickId(r, 'task')
    if (!id) throw new Error(t('orca.noId', { cmd: 'task-create', what: 'Task', result: JSON.stringify(r) }))
    return id
  }

  async startWorker(opts) {
    const r = await this.exec(this.args.workerStart(opts))
    return { dispatchId: pickId(r, 'dispatch'), receipt: r }
  }

  async listTasks(runId) {
    const r = await this.exec(this.args.taskList({ runId }))
    return r.tasks ?? r.items ?? (Array.isArray(r) ? r : [])
  }

  async peekMessages(runId, timeoutMs) {
    try {
      const r = await this.exec(this.args.checkPeek({ runId, timeoutMs }))
      return r.messages ?? r.rows ?? []
    } catch {
      return [] // timeout da espera ou Orca ocupado: o laço consulta task-list de novo
    }
  }

  // Espera a Task assentar (completed/failed). Retorna { status, reason }.
  async waitForTask({ runId, taskId, dispatchId, timeoutMs = 60 * 60 * 1000 }) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      let tasks
      try {
        tasks = await this.listTasks(runId)
      } catch (e) {
        // Orca reiniciando ou ocupado: tenta de novo até o prazo, sem derrubar a etapa.
        if (Date.now() >= deadline) return { status: 'timeout', reason: t('orca.noResponse', { error: e.message }) }
        await sleep(Math.min(Math.max(this.pollMs, 1000), Math.max(0, deadline - Date.now())))
        continue
      }
      const task = tasks.find((t) => (t.id ?? t.taskId) === taskId)
      const status = task?.status
      if (status === 'completed' || status === 'failed') return { status, task }
      const esc = this.escalations.find((m) => {
        const p = m.payload ?? m
        // No Orca 1.4.326 a mensagem traz from = id do Dispatch (sem o prefixo dispatch:).
        return p.dispatchId === dispatchId || p.taskId === taskId || (dispatchId && m.from === dispatchId)
      })
      // Worker parou sem worker_done: o Orca falha o Dispatch e a Task volta a ready (ou failed).
      if (esc && status !== 'dispatched') return { status: 'failed', reason: `escalation: ${esc.subject ?? esc.body ?? t('orca.workerStopped')}` }
      const left = deadline - Date.now()
      if (left <= 0) return { status: 'timeout', reason: t('orca.noWorkerDone', { n: Math.round(timeoutMs / 60000) }) }
      const msgs = await this.peekMessages(runId, Math.min(left, 60_000))
      let fresh = 0
      for (const m of msgs) {
        const key = m.id ?? JSON.stringify(m)
        if (this.seen.has(key)) continue
        this.seen.add(key)
        fresh++
        if (m.type === 'escalation') this.escalations.push(m)
      }
      if (!fresh) await sleep(Math.min(this.pollMs, Math.max(0, deadline - Date.now())))
    }
  }

  async updateTask(opts) {
    try {
      return await this.exec(this.args.taskUpdate(opts))
    } catch (e) {
      return { warning: e.message }
    }
  }

  async createGate({ taskId, question, options }) {
    const r = await this.exec(this.args.gateCreate({ taskId, question, options }))
    return pickId(r, 'gate')
  }

  async useRun(runId) {
    return this.exec(this.args.runUse({ runId }))
  }

  async stopWorker(dispatchId) {
    try {
      return await this.exec(this.args.workerStop({ dispatchId }))
    } catch (e) {
      return { warning: e.message }
    }
  }

  // Para o Ctrl-C: não dá para esperar promessa ao sair, então é síncrono e curto.
  stopWorkerSync(dispatchId) {
    spawnSync(this.bin, this.args.workerStop({ dispatchId }), { env: this.env, stdio: 'ignore', timeout: 10_000 })
  }

  async resolveGate({ id, resolution }) {
    return this.exec(this.args.gateResolve({ id, resolution }))
  }

  // gate-list --full (Orca 1.4.326): result.gates[] com id, status e resolution (a visão concisa não tem
  // resolution); vem indentado em várias linhas, que exec() já lê.
  async listGates(runId) {
    const r = await this.exec(this.args.gateList({ runId }))
    return r.gates ?? r.items ?? []
  }
}
