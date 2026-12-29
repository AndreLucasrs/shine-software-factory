// Headless command of each agent for the local engine (src/local-adapter.js). A command is a template:
// {prompt} is the instruction to the agent and [ ... ] is an optional group, dropped when one of its
// placeholders has no value (e.g. [--model {model}] without a model). The template is split into
// arguments here and run without a shell, so the prompt is never interpreted by one.
//
// Order, last wins: DEFAULT_AGENTS < <repo>/factory/agents.json < FACTORY_AGENT_<ID> (env).
// agents.json is { "<agent id>": "<template>" | ["arg", "{prompt}", ["--model", "{model}"]] }.
//
// Read-only roles are not trusted to the agent's flags: the engine compares the worktree before and after.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { t } from './i18n.js'

// How each default was checked (docs/reference.md, "Engines"):
//   claude, antigravity (agy): --help and a real headless run · opencode: --help and a real invocation
//   pi: --help · codex, gemini, cursor (cursor-agent), copilot: their docs only (not installed here).
export const DEFAULT_AGENTS = {
  claude: 'claude -p {prompt} --permission-mode acceptEdits --allowedTools "Bash,Read,Edit,Write,Glob,Grep" [--model {model}]',
  codex: 'codex exec --full-auto [-m {model}] {prompt}',
  pi: 'pi -p [--model {model}] {prompt}',
  opencode: 'opencode run [-m {model}] {prompt}',
  gemini: 'gemini -p {prompt} --yolo [-m {model}]',
  cursor: 'cursor-agent -p {prompt} --force [--model {model}]',
  copilot: 'copilot -p {prompt} --allow-all-tools [--model {model}]',
  antigravity: 'agy -p {prompt} --dangerously-skip-permissions [--model {model}]',
}

export const envVarFor = (agent) => `FACTORY_AGENT_${String(agent).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`

// "a 'b c' [--m {model}]" → ['a', 'b c', ['--m', '{model}']]. Quotes group words; [ and ] open and
// close an optional group when they start or end a word outside quotes.
export function parseTemplate(tpl, where = 'command') {
  if (Array.isArray(tpl)) {
    const check = (items, depth) =>
      items.map((x) => {
        if (Array.isArray(x) && depth === 0) return check(x, 1)
        if (typeof x !== 'string') throw new Error(t('agents.badTemplate', { where, detail: 'only strings, and one level of [ ] groups' }))
        return x
      })
    return check(tpl, 0)
  }
  if (typeof tpl !== 'string' || !tpl.trim()) throw new Error(t('agents.badTemplate', { where, detail: 'empty' }))
  const out = []
  let group = null
  let word = null
  let quote = null
  const push = (w) => (group ?? out).push(w)
  const end = () => {
    if (word === null) return
    let w = word
    let close = false
    if (w.endsWith(']') && !w.endsWith('\\]')) {
      close = true
      w = w.slice(0, -1)
    }
    if (w) push(w)
    if (close) {
      if (!group) throw new Error(t('agents.badTemplate', { where, detail: 'unbalanced ]' }))
      out.push(group)
      group = null
    }
    word = null
  }
  for (let i = 0; i < tpl.length; i++) {
    const c = tpl[i]
    if (quote) {
      if (c === quote) quote = null
      else word += c
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      word ??= ''
    } else if (/\s/.test(c)) {
      end()
    } else if (c === '[' && word === null) {
      if (group) throw new Error(t('agents.badTemplate', { where, detail: 'nested [ ]' }))
      group = []
    } else {
      word = (word ?? '') + c
    }
  }
  if (quote) throw new Error(t('agents.badTemplate', { where, detail: `unclosed ${quote}` }))
  end()
  if (group) throw new Error(t('agents.badTemplate', { where, detail: 'unclosed [' }))
  return out
}

// Fills the placeholders; a group with a placeholder that has no value is dropped.
export function expandTemplate(parsed, vars) {
  const has = (s) => [...s.matchAll(/\{(\w+)\}/g)].every((m) => vars[m[1]] !== undefined && vars[m[1]] !== null && vars[m[1]] !== '')
  const fillOne = (s) => s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m))
  const argv = []
  for (const x of parsed) {
    if (Array.isArray(x)) {
      if (x.every(has)) argv.push(...x.map(fillOne))
    } else argv.push(fillOne(x))
  }
  return argv
}

// { id: { template, parsed, source } } with the defaults, the repo's agents.json and the environment.
export function loadAgentMap({ repo = null, env = process.env } = {}) {
  const map = {}
  const add = (id, template, source) => {
    const parsed = parseTemplate(template, `${id} (${source})`)
    if (!parsed.flat().some((s) => s.includes('{prompt}'))) throw new Error(t('agents.noPrompt', { agent: id, source, placeholder: '{prompt}' }))
    map[id] = { template, parsed, source }
  }
  for (const [id, tpl] of Object.entries(DEFAULT_AGENTS)) add(id, tpl, 'default')
  const file = repo ? join(repo, 'factory', 'agents.json') : null
  if (file && existsSync(file)) {
    let json
    try {
      json = JSON.parse(readFileSync(file, 'utf8'))
    } catch (e) {
      throw new Error(t('agents.badFile', { file, error: e.message }))
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error(t('agents.badFile', { file, error: 'expected an object { "<agent>": "<command>" }' }))
    for (const [id, tpl] of Object.entries(json)) if (!id.startsWith('$')) add(id, tpl, 'factory/agents.json')
  }
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith('FACTORY_AGENT_') || !v) continue
    // FACTORY_AGENT_CURSOR → cursor; ids with "-" are reached through the same name (my-agent → MY_AGENT).
    const known = Object.keys(map).find((id) => envVarFor(id) === k)
    add(known ?? k.slice('FACTORY_AGENT_'.length).toLowerCase(), v, k)
  }
  return map
}

// argv for one agent, or a clear error naming the known ids and how to add one.
export function agentArgv(map, agent, { prompt, model, role = '-' } = {}) {
  const entry = map[agent]
  if (!entry) {
    throw new Error(t('agents.unknown', {
      agent, role, known: Object.keys(map).sort().join(', '), env: envVarFor(agent),
      example: `{ "${agent}": "${agent} -p {prompt} [--model {model}]" }`,
    }))
  }
  return expandTemplate(entry.parsed, { prompt, model })
}

// Absolute path of the command, or null when it is not on the PATH.
export function findOnPath(bin, env = process.env) {
  const isExec = (p) => {
    try {
      return statSync(p).isFile()
    } catch {
      return false
    }
  }
  if (bin.includes('/')) return isAbsolute(bin) && isExec(bin) ? bin : null
  for (const dir of String(env.PATH ?? '').split(delimiter)) {
    if (dir && isExec(join(dir, bin))) return join(dir, bin)
  }
  return null
}
