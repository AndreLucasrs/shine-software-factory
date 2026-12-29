// UI language for the CLI: help, status, errors, [factory] logs and the job.json reasons.
// Agent prompts are English (src/prompts.js, roles/*.md); the language agents write in is job.lang.
//
// Choice, first match wins: --ui-lang <code> > FACTORY_UI_LANG > LC_ALL > LC_MESSAGES > LANG > en.
// "pt_BR.UTF-8" → pt, "zh-Hans-CN" → zh. Unknown codes fall back to en.
import de from './locales/de.js'
import en from './locales/en.js'
import es from './locales/es.js'
import fr from './locales/fr.js'
import ja from './locales/ja.js'
import pt from './locales/pt.js'
import zh from './locales/zh.js'

export const LOCALES = { pt, en, es, de, fr, zh, ja }
export const UI_LANGS = Object.keys(LOCALES)
export const FALLBACK = 'en'

// Artifact language code for each UI language, used as the default job.lang.
const ARTIFACT_TAG = { pt: 'pt-BR', zh: 'zh-CN' }

// "pt_BR.UTF-8" → "pt"; "C", "POSIX", "" or unknown → null.
export function normalizeLang(code) {
  if (!code) return null
  const base = String(code).trim().split(/[.@]/)[0].split(/[-_]/)[0].toLowerCase()
  return LOCALES[base] ? base : null
}

export function detectUiLang(env = process.env, flag = null) {
  for (const v of [flag, env.FACTORY_UI_LANG, env.LC_ALL, env.LC_MESSAGES, env.LANG]) {
    if (v && String(v).trim()) return normalizeLang(v) ?? FALLBACK
  }
  return FALLBACK
}

let forced = null
// --ui-lang: set once by the CLI; null goes back to the environment.
export function setUiLang(code) {
  forced = code ? normalizeLang(code) ?? FALLBACK : null
}

export function uiLang() {
  return forced ?? detectUiLang()
}

// Default artifact language (job.lang) when neither --lang nor FACTORY_LANG is given.
export function defaultArtifactLang(lang = uiLang()) {
  return ARTIFACT_TAG[lang] ?? lang
}

// Language for text that goes next to the artifacts (PR body, tracker comments): the job's
// language when the CLI has a table for it, otherwise the UI language.
export function jobUiLang(job) {
  return normalizeLang(job?.lang) ?? uiLang()
}

const plurals = new Map()
const pluralOf = (lang, n) => {
  if (!plurals.has(lang)) plurals.set(lang, new Intl.PluralRules(lang))
  return plurals.get(lang).select(n)
}

export const fill = (s, vars = {}) => s.replace(/\{(\w+)\}/g, (m, k) => (k in vars && vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m))

// t('key', { n: 2, x: 'a' }, lang?). A value can be a string or { one, other, ... } (picked
// by Intl.PluralRules on vars.n). A missing key falls back to en, then to the key itself.
export function t(key, vars = {}, lang = uiLang()) {
  const l = normalizeLang(lang) ?? FALLBACK
  let v = LOCALES[l][key] ?? LOCALES[FALLBACK][key]
  if (v === undefined) return key
  if (typeof v === 'object') v = v[pluralOf(l, Number(vars.n ?? 0))] ?? v.other
  return fill(v, vars)
}

// Localized title of a factory or stage: titles.<lang> (optional in the JSON), then title, then id.
export function titleOf(obj, lang = uiLang()) {
  if (!obj) return ''
  return obj.titles?.[lang] ?? obj.title ?? obj.id ?? ''
}
