// Minimal JSON Schema validator (the subset used by schema/factory.schema.json).
// No dependencies. Returns a list of errors { path, message }.
import { t } from './i18n.js'

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v)

function matchesType(value, t) {
  const actual = typeOf(value)
  if (t === 'number') return actual === 'number' || actual === 'integer'
  return actual === t
}

function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`unsupported $ref: ${ref}`)
  return ref
    .slice(2)
    .split('/')
    .reduce((node, key) => node?.[key], root)
}

export function validate(schema, value, root = schema, path = '$') {
  const errors = []
  const err = (message, at = path) => errors.push({ path: at, message })

  if (schema.$ref) return validate(resolveRef(root, schema.$ref), value, root, path)

  if (schema.oneOf) {
    const results = schema.oneOf.map((s) => validate(s, value, root, path))
    const ok = results.filter((r) => r.length === 0).length
    if (ok === 1) return errors
    if (ok > 1) {
      err(t('schema.multipleMatch'))
      return errors
    }
    // Escolhe a alternativa com menos erros para dar uma mensagem útil (ex.: pelo "kind").
    const kind = value && typeof value === 'object' ? value.kind : undefined
    const byKind = schema.oneOf.findIndex((s) => {
      const target = s.$ref ? resolveRef(root, s.$ref) : s
      return target?.properties?.kind?.const !== undefined && target.properties.kind.const === kind
    })
    if (byKind >= 0) return results[byKind]
    if (kind !== undefined) {
      const kinds = schema.oneOf
        .map((s) => (s.$ref ? resolveRef(root, s.$ref) : s)?.properties?.kind?.const)
        .filter(Boolean)
      err(t('schema.badKind', { kind, kinds: kinds.join(', ') }))
      return errors
    }
    const best = results.reduce((a, b) => (b.length < a.length ? b : a))
    return best
  }

  if (schema.const !== undefined && value !== schema.const) {
    err(t('schema.const', { value: JSON.stringify(schema.const) }))
    return errors
  }
  if (schema.enum && !schema.enum.includes(value)) {
    err(t('schema.enum', { value: JSON.stringify(value), allowed: schema.enum.join(', ') }))
    return errors
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!types.some((ty) => matchesType(value, ty))) {
      err(t('schema.type', { expected: types.join(' | '), actual: typeOf(value) }))
      return errors
    }
  }

  const vt = typeOf(value)
  if (vt === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) err(t('schema.empty'))
    if (schema.pattern && !new RegExp(schema.pattern).test(value))
      err(t('schema.pattern', { value, pattern: schema.pattern }))
  }
  if (vt === 'integer' || vt === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) err(t('schema.minimum', { n: schema.minimum }))
    if (schema.maximum !== undefined && value > schema.maximum) err(t('schema.maximum', { n: schema.maximum }))
  }
  if (vt === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems)
      err(t('schema.minItems', { n: schema.minItems }))
    if (schema.items) value.forEach((v, i) => errors.push(...validate(schema.items, v, root, `${path}[${i}]`)))
  }
  if (vt === 'object') {
    for (const key of schema.required ?? []) {
      if (!(key in value)) err(t('schema.required', { key }))
    }
    if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties)
      err(t('schema.minProperties', { n: schema.minProperties }))
    for (const [key, v] of Object.entries(value)) {
      const at = `${path}.${key}`
      if (schema.properties?.[key]) errors.push(...validate(schema.properties[key], v, root, at))
      else if (schema.additionalProperties === false) err(t('schema.unknownField', { key }), at)
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object')
        errors.push(...validate(schema.additionalProperties, v, root, at))
    }
  }
  return errors
}
