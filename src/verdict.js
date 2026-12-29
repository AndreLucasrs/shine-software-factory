// Lê o artefato de um papel: linhas "KEY: valor" (VERDICT, RISK, SURFACES, QUESTION…)
// e a seção "## Findings". A última ocorrência de cada chave vale.

const KEY_LINE = /^\s*([A-Z][A-Z_]{1,30}):\s*(.*?)\s*$/

export function parseArtifact(text) {
  const fields = {}
  let inFence = false
  for (const line of String(text ?? '').split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue // exemplos dentro de bloco de código não contam
    const m = KEY_LINE.exec(line)
    if (m) fields[m[1]] = m[2]
  }
  const verdict = fields.VERDICT ? fields.VERDICT.toUpperCase().split(/\s/)[0] : null
  return { verdict, fields, findings: parseFindings(text) }
}

export function parseFindings(text) {
  const lines = String(text ?? '').split('\n')
  const start = lines.findIndex((l) => /^##\s+(findings|achados)\b/i.test(l))
  if (start < 0) return []
  const out = []
  for (const l of lines.slice(start + 1)) {
    if (/^##\s/.test(l)) break
    const m = /^\s*[-*]\s+\[(high|medium|low)\]\s+(.*)$/i.exec(l)
    if (m) out.push({ severity: m[1].toLowerCase(), text: m[2].trim() })
  }
  return out
}

export function parseList(value) {
  if (!value) return []
  return value
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && s !== 'none' && s !== 'nenhuma' && s !== '-')
}
