// Carrega e valida uma definição de fábrica (factories/<tipo>.json).
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validate } from './schema-validate.js'
import { t } from './i18n.js'

export const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCHEMA = JSON.parse(readFileSync(join(PKG_ROOT, 'schema/factory.schema.json'), 'utf8'))

export class FactoryDefError extends Error {
  constructor(file, problems) {
    super(`${t('def.invalid', { file })}\n${problems.map((p) => `  - ${p}`).join('\n')}`)
    this.problems = problems
  }
}

// Procura a fábrica primeiro no repositório alvo (<repo>/factory/factories), depois nas embutidas.
export function factorySearchPath(repo) {
  const dirs = []
  if (repo) dirs.push(join(repo, 'factory', 'factories'))
  dirs.push(join(PKG_ROOT, 'factories'))
  return dirs
}

export function listFactories(repo) {
  const seen = new Map()
  for (const dir of factorySearchPath(repo)) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir)) {
      if (f.endsWith('.json') && !seen.has(f.slice(0, -5))) seen.set(f.slice(0, -5), join(dir, f))
    }
  }
  return seen
}

export function loadFactory(type, { repo } = {}) {
  const file = listFactories(repo).get(type)
  if (!file) {
    const known = [...listFactories(repo).keys()].join(', ')
    throw new Error(t('def.unknownType', { type, known }))
  }
  return loadFactoryFile(file)
}

export function loadFactoryFile(file) {
  let def
  try {
    def = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    throw new FactoryDefError(file, [t('def.badJson', { error: e.message })])
  }
  // A raiz dos prompts: a pasta acima de factories/ (o repo da fábrica ou <repo>/factory).
  const root = resolve(dirname(file), '..')
  validateFactory(def, { file, root })
  return { ...def, __file: file, __root: root }
}

export function validateFactory(def, { file = '<definition>', root = PKG_ROOT } = {}) {
  const problems = validate(SCHEMA, def).map((e) => `${e.path}: ${e.message}`)
  if (problems.length) throw new FactoryDefError(file, problems)

  // Regras que o JSON Schema não expressa.
  const roleIds = new Set(Object.keys(def.roles))
  const ids = new Set()
  const surfaces = new Set()
  const sem = []
  const checkVerdict = (at, v) => {
    for (const p of v.pass) if (!v.values.includes(p)) sem.push(`${at}.verdict.pass: ${t('def.notInValues', { value: p })}`)
    for (const k of Object.keys(v.stop ?? {})) if (!v.values.includes(k)) sem.push(`${at}.verdict.stop: ${t('def.notInValues', { value: k })}`)
  }
  const checkRole = (at, role) => {
    if (!roleIds.has(role)) sem.push(`${at}.role: ${t('def.noRole', { role, roles: [...roleIds].join(', ') })}`)
  }
  const visit = (stage, at, inLoop) => {
    if (ids.has(stage.id)) sem.push(`${at}.id: ${t('def.dupId', { id: stage.id })}`)
    ids.add(stage.id)
    if (stage.kind === 'agent' || stage.kind === 'decision') {
      checkRole(at, stage.role)
      checkVerdict(at, stage.verdict)
      if (!inLoop && stage.artifact.includes('{round}')) sem.push(`${at}.artifact: ${t('def.roundOutsideLoop')}`)
      for (const s of stage.surfaces ?? []) surfaces.add(s)
    }
    if (stage.kind === 'review') {
      checkVerdict(at, stage.verdict)
      if (!inLoop) sem.push(`${at}: ${t('def.reviewOutsideLoop')}`)
      stage.reviewers.forEach((r, i) => {
        checkRole(`${at}.reviewers[${i}]`, r.role)
        const w = r.when ?? 'always'
        if (w.startsWith('surface:') && !surfaces.has(w.slice(8)))
          sem.push(`${at}.reviewers[${i}].when: ${t('def.undeclaredSurface', { surface: w.slice(8) })}`)
        if (def.roles[r.role] && def.roles[r.role].access !== 'read-only')
          sem.push(`${at}.reviewers[${i}]: ${t('def.reviewerReadOnly', { role: r.role })}`)
      })
    }
    if (stage.kind === 'gate' && !inLoop) sem.push(`${at}: ${t('def.gateOutsideLoop')}`)
    if (stage.kind === 'loop') {
      if (inLoop) sem.push(`${at}: ${t('def.nestedLoop')}`)
      stage.steps.forEach((s, i) => visit(s, `${at}.steps[${i}]`, true))
      if (!stage.steps.some((s) => s.kind === 'agent' && def.roles[s.role]?.access === 'write'))
        sem.push(`${at}: ${t('def.loopNeedsBuilder')}`)
    }
  }
  def.stages.forEach((s, i) => visit(s, `$.stages[${i}]`, false))

  if (def.stages.filter((s) => s.kind === 'decision').length > 1) sem.push(`$.stages: ${t('def.oneDecision')}`)
  if (def.outputs.pr === 'draft' && !def.stages.some((s) => s.kind === 'loop'))
    sem.push(`$.outputs.pr: ${t('def.draftNeedsLoop')}`)

  const narrator = def.outputs?.report?.narrator
  if (narrator && !roleIds.has(narrator)) sem.push(`$.outputs.report.narrator: ${t('def.noRole', { role: narrator, roles: [...roleIds].join(', ') })}`)
  else if (narrator && def.roles[narrator].access !== 'read-only') sem.push(`$.outputs.report.narrator: ${t('def.narratorReadOnly', { role: narrator })}`)
  for (const [id, r] of Object.entries(def.roles)) {
    if (r.effort && !r.model) sem.push(`$.roles.${id}.effort: ${t('def.effortNeedsModel')}`)
    if (!existsSync(join(root, r.prompt))) sem.push(`$.roles.${id}.prompt: ${t('def.promptMissing', { file: r.prompt })}`)
  }
  if (sem.length) throw new FactoryDefError(file, sem)
  return true
}

// --agent role=id[:model] (o modelo pode conter ':' — só o primeiro separa).
export function applyAgentOverrides(def, overrides = []) {
  const roles = structuredClone(def.roles)
  for (const o of overrides) {
    const m = /^([a-z0-9-]+)=([a-z0-9][a-z0-9_-]*)(?::(.+))?$/.exec(o)
    if (!m) throw new Error(t('def.badAgent', { value: o }))
    const [, role, agent, model] = m
    if (!roles[role]) throw new Error(`--agent: ${t('def.noRoleHere', { role, roles: Object.keys(roles).join(', ') })}`)
    roles[role] = { ...roles[role], agent, model: model ?? null, effort: model ? roles[role].effort ?? null : null }
  }
  return { ...def, roles }
}
