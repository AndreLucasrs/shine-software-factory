// UI language: locale tables, how the language is chosen, and output that really changes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { LOCALES, UI_LANGS, defaultArtifactLang, detectUiLang, normalizeLang, setUiLang, t, titleOf } from '../src/i18n.js'
import { formatStatus } from '../src/cli.js'
import { planResume } from '../src/engine.js'
import { loadFactory } from '../src/factory-def.js'
import { ROOT, FAKE_ORCA_DIR, callsOf, fakeOrca, featureRepo, flagOf } from './helpers.js'

const placeholders = (v) => [...new Set([...(typeof v === 'string' ? [v] : Object.values(v)).join('\n').matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort()

test('i18n: every locale has exactly the en keys, no empty values and the same placeholders', () => {
  const en = LOCALES.en
  assert.deepEqual(UI_LANGS.sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'zh'])
  for (const [lang, table] of Object.entries(LOCALES)) {
    assert.deepEqual(Object.keys(table).sort(), Object.keys(en).sort(), `${lang}: keys differ from en`)
    for (const [key, v] of Object.entries(table)) {
      const forms = typeof v === 'string' ? [v] : Object.values(v)
      assert.ok(typeof v === 'string' || 'other' in v, `${lang}.${key}: plural without "other"`)
      for (const f of forms) assert.ok(typeof f === 'string' && f.trim(), `${lang}.${key}: empty`)
      assert.deepEqual(placeholders(v), placeholders(en[key]), `${lang}.${key}: placeholders differ`)
    }
  }
})

test('i18n: --ui-lang > FACTORY_UI_LANG > LC_ALL > LC_MESSAGES > LANG > en; unknown → en', () => {
  assert.equal(detectUiLang({}), 'en')
  assert.equal(detectUiLang({ LANG: 'pt_BR.UTF-8' }), 'pt')
  assert.equal(detectUiLang({ LANG: 'pt_BR.UTF-8', LC_MESSAGES: 'de_DE.UTF-8' }), 'de')
  assert.equal(detectUiLang({ LANG: 'pt_BR.UTF-8', LC_MESSAGES: 'de_DE', LC_ALL: 'fr_FR.UTF-8' }), 'fr')
  assert.equal(detectUiLang({ LC_ALL: 'fr_FR', FACTORY_UI_LANG: 'zh-Hans-CN' }), 'zh')
  assert.equal(detectUiLang({ FACTORY_UI_LANG: 'ja' }, 'es'), 'es')
  assert.equal(detectUiLang({ LANG: 'C.UTF-8' }), 'en')
  assert.equal(detectUiLang({ LANG: 'ko_KR.UTF-8' }), 'en')
  assert.equal(detectUiLang({ FACTORY_UI_LANG: 'xx', LANG: 'pt_BR' }), 'en', 'the first variable set decides, even if unknown')
  assert.equal(normalizeLang('ja_JP.eucJP@x'), 'ja')
  assert.equal(defaultArtifactLang('pt'), 'pt-BR')
  assert.equal(defaultArtifactLang('zh'), 'zh-CN')
  assert.equal(defaultArtifactLang('ja'), 'ja')
})

test('i18n: plurals, placeholders and missing keys', () => {
  assert.equal(t('list.rounds', { n: 1 }, 'en'), '(1 round)')
  assert.equal(t('list.rounds', { n: 3 }, 'en'), '(3 rounds)')
  assert.equal(t('list.rounds', { n: 2 }, 'ja'), '（2 ラウンド）')
  assert.equal(t('err.alreadyDone', { status: 'approved' }, 'de'), 'der Job ist bereits beendet (approved)')
  assert.equal(t('err.alreadyDone', {}, 'en'), 'the job has already finished ({status})', 'a missing var stays visible')
  assert.equal(t('no.such.key', {}, 'fr'), 'no.such.key')
})

test('i18n: stage titles follow the UI language (Orca task titles), ids stay the same', () => {
  const def = loadFactory('feature')
  const approve = def.stages.find((s) => s.id === 'approve')
  assert.equal(titleOf(approve, 'en'), 'Approval')
  assert.equal(titleOf(approve, 'pt'), 'Aprovação')
  assert.equal(titleOf(approve, 'ja'), '承認')
  assert.equal(titleOf({ id: 'x', title: 'Custom' }, 'ja'), 'Custom', 'without titles, title is used')
  assert.equal(titleOf({ id: 'gate' }, 'de'), 'gate')
})

const cli = (args, env = {}, cwd = ROOT) => {
  const base = { ...process.env }
  delete base.FACTORY_UI_LANG
  for (const k of ['LC_ALL', 'LC_MESSAGES', 'LANG']) delete base[k]
  return spawnSync(process.execPath, [join(ROOT, 'bin/factory.js'), ...args], { cwd, encoding: 'utf8', env: { ...base, ...env } })
}

test('CLI: help changes with the UI language (env, LANG and --ui-lang)', () => {
  const en = cli(['--help'], {}).stdout
  assert.match(en, /^factory — agent-agnostic software factory/)
  assert.match(en, /--ui-lang <code>/)
  assert.match(cli(['--help'], { LANG: 'pt_BR.UTF-8' }).stdout, /^factory — software factory agnóstica/)
  assert.match(cli(['--help'], { FACTORY_UI_LANG: 'ja' }).stdout, /使い方:/)
  assert.match(cli(['--help', '--ui-lang', 'de'], { FACTORY_UI_LANG: 'ja' }).stdout, /Verwendung:/)
  const r = cli(['plan', '--type', 'nope', '--card', 'x', '--ui-lang', 'en'])
  assert.match(r.stderr, /Unknown factory type: "nope"/)
})

test('status and resume errors in en and ja', () => {
  const job = { id: 'j', type: 'feature', title: 't', status: 'needs_info', rounds: 1, base: 'main', head: 'factory/j', stages: [], jobDir: '/nope' }
  try {
    setUiLang('en')
    assert.match(formatStatus(job), /Status: needs_info[\s\S]*Rounds: 1[\s\S]*To continue: factory resume j --info/)
    assert.throws(() => planResume({ status: 'approved' }, loadFactory('feature')), /the job has already finished \(approved\)/)
    setUiLang('ja')
    assert.match(formatStatus(job), /ステータス: needs_info[\s\S]*続けるには: factory resume j --info/)
    assert.throws(() => planResume({ status: 'approved' }, loadFactory('feature')), /ジョブはすでに終了しています（approved）/)
  } finally {
    setUiLang(null)
  }
})

test('run without --lang: artifacts default to the UI language and job.lang keeps it', () => {
  const runIn = (env, extra = []) => {
    const repo = featureRepo()
    const fake = fakeOrca({ roles: { intake: [{ verdict: 'NEEDS_INFO' }] } })
    const { FACTORY_UI_LANG, LC_ALL, LC_MESSAGES, LANG, ...fakeEnv } = fake.env
    const r = cli(['run', '--type', 'feature', '--card', 'Export CSV', '--id', 'csv', ...extra], { ...fakeEnv, PATH: `${FAKE_ORCA_DIR}${delimiter}${process.env.PATH}`, ...env }, repo)
    assert.equal(r.status, 0, r.stderr)
    const job = JSON.parse(readFileSync(join(repo, 'factory/jobs/csv/job.json'), 'utf8'))
    const spec = readFileSync(flagOf(callsOf(fake.calls(), 'task-create')[0], '--spec-file'), 'utf8')
    return { r, job, spec }
  }
  const ja = runIn({ LANG: 'ja_JP.UTF-8' })
  assert.equal(ja.job.lang, 'ja')
  assert.match(ja.spec, /## Language[\s\S]*Japanese \(日本語, `ja`\)/)
  assert.match(ja.spec, /^feature\/csv: 受付/, 'the Orca task title uses the UI language')
  assert.match(ja.r.stdout, /ステータス: needs_info/)
  assert.match(ja.job.reason, /受付: NEEDS_INFO/)
  const pt = runIn({ FACTORY_UI_LANG: 'pt' })
  assert.equal(pt.job.lang, 'pt-BR')
  assert.match(pt.spec, /Brazilian Portuguese \(português \(Brasil\), `pt-BR`\)/)
  const explicit = runIn({ FACTORY_UI_LANG: 'pt' }, ['--lang', 'en'])
  assert.equal(explicit.job.lang, 'en', '--lang wins over the UI language')
})
