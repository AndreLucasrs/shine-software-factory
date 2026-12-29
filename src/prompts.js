// Monta o spec de cada Task: prompt do papel + contexto do job + contrato de saída.
// O spec é o que o worker do Orca recebe (o Orca acrescenta o preâmbulo com worker_done).
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

export function rolePromptBody(def, roleId) {
  const text = readFileSync(join(def.__root, def.roles[roleId].prompt), 'utf8')
  return text.replace(/^---\n[\s\S]*?\n---\n/, '').trim()
}

// Expande "round-*/build.md" e "round-{round}/x" para os arquivos que existem na pasta do job.
export function expandReads(jobDir, patterns = [], round) {
  const out = []
  for (const raw of patterns) {
    const p = raw.replaceAll('{round}', String(round ?? ''))
    if (!p.includes('*')) {
      out.push(join(jobDir, p))
      continue
    }
    const [dirPat, filePat] = p.split('/')
    const toRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*') + '$')
    const dirs = filePat ? (existsSync(jobDir) ? readdirSync(jobDir).filter((d) => toRe(dirPat).test(d)).sort() : []) : ['']
    for (const d of dirs) {
      const dir = join(jobDir, d)
      if (!existsSync(dir)) continue
      for (const f of readdirSync(dir).sort()) if (toRe(filePat ?? dirPat).test(f)) out.push(join(dir, f))
    }
  }
  return out
}

const ACCESS_TEXT = {
  'read-only':
    'Você é SOMENTE LEITURA. Não edite, crie nem apague arquivos no repositório, não faça commit, stash, checkout, reset nem push. ' +
    'O engine compara o HEAD e o `git status` da worktree antes e depois desta etapa; qualquer mudança reprova o job. ' +
    'O único arquivo que você escreve é o artefato abaixo, na pasta do job (fora da worktree).',
  'tests-only':
    'Você só pode criar ou alterar ARQUIVOS DE TESTE (nomes com test/spec, ou em test/, tests/, __tests__/) e fazer commit deles. ' +
    'O engine confere os arquivos mudados nesta etapa e reprova o job se houver qualquer outro. Não faça push.',
  write:
    'Você pode editar o repositório e fazer commit no branch do job. Não toque em caminhos protegidos (factory/ e os da factory.conf), ' +
    'não faça push, não abra PR e não troque de branch. O gate roda a cópia do branch base depois de você.',
}

// --lang: idioma do texto livre dos artefatos. As linhas de controle (VERDICT, RISK, SURFACES,
// QUESTION, TEST_COMMAND…) e os valores de veredito ficam sempre como estão, porque o engine as lê.
export function languageName(code) {
  if (!code) return null
  const [canon] = Intl.getCanonicalLocales(code)
  const names = (loc) => new Intl.DisplayNames([loc], { type: 'language' }).of(canon)
  return { code: canon, native: names(canon), pt: names('pt') }
}

export function buildWorkerSpec({ def, job, stage, roleId, round, maxRounds, artifactAbs, feedback, extra }) {
  const role = def.roles[roleId]
  const reads = expandReads(job.jobDir, stage.reads, round).filter((f) => existsSync(f))
  const title = `${def.id}/${job.id}: ${stage.title ?? stage.id}${roleId !== stage.role ? ` (${roleId})` : ''}${round ? ` r${round}` : ''}`
  const verdict = stage.verdict
  const lines = [
    title,
    '',
    `Factory-Job: ${job.id}`,
    `Factory-Type: ${def.id}`,
    `Factory-Stage: ${stage.id}`,
    `Factory-Role: ${roleId}`,
    ...(round ? [`Factory-Round: ${round}/${maxRounds}`] : []),
    `Factory-Worktree: ${job.worktree}`,
    `Factory-Job-Dir: ${job.jobDir}`,
    `Factory-Artifact: ${artifactAbs}`,
    `Factory-Access: ${role.access}`,
    '',
    '## Papel',
    '',
    rolePromptBody(def, roleId),
    '',
    '## Job',
    '',
    `- Fábrica: ${def.title} (\`${def.id}\`)`,
    `- Worktree (seu diretório de trabalho): ${job.worktree}`,
    `- Branch base: ${job.base}; branch do job: ${job.branch}`,
    `- Pasta do job (artefatos, fora do git): ${job.jobDir}`,
    ...(round ? [`- Rodada ${round} de ${maxRounds}`] : []),
    '',
    '### Card',
    '',
    job.card,
    '',
  ]
  if (reads.length) {
    lines.push('### Leia antes', '', ...reads.map((f) => `- ${f}`), '')
  }
  if (extra) lines.push(extra, '')
  if (feedback) lines.push(feedback.startsWith('Resposta humana') ? '### Resposta da pessoa que acompanha o job (leia antes de tudo)' : '### Corrija antes de tudo (rodada anterior)', '', feedback, '')
  const lang = languageName(job.lang)
  if (lang) {
    lines.push(
      '## Idioma',
      '',
      `Escreva todo o texto livre do artefato (e de arquivos que o papel pedir, como narrative.json) em ${lang.pt} (${lang.native}, \`${lang.code}\`). ` +
        'Mantenha exatamente como estão: os títulos de seção do formato pedido, as linhas de controle (VERDICT, RISK, SURFACES, QUESTION, SEVERITY, TEST_COMMAND…), os valores de veredito, nomes de arquivo, código e comandos.',
      '',
    )
  }
  lines.push(
    '## Acesso',
    '',
    ACCESS_TEXT[role.access],
    '',
    '## Contrato de saída',
    '',
    `1. Escreva o artefato em: ${artifactAbs}`,
    `2. Inclua uma linha \`VERDICT: <valor>\` fora de bloco de código, com um destes valores: ${verdict.values.join(', ')}.`,
    ...(stage.fields?.length ? [`3. Inclua também as linhas: ${stage.fields.map((f) => `\`${f}: ...\``).join(', ')}.`] : []),
    `${stage.fields?.length ? 4 : 3}. Quando terminar, envie \`worker_done\` como o preâmbulo do Orca manda, com \`--outcome succeeded\` mesmo que o veredito seja negativo. ` +
      'Use `--outcome failed` só se não conseguiu fazer o trabalho (sem acesso, ferramenta quebrada).',
    '',
    `O engine lê o artefato (${relative(job.jobDir, artifactAbs)}); o texto do worker_done é só um resumo.`,
  )
  return { title, text: lines.join('\n') + '\n' }
}
