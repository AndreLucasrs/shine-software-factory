---
name: software-factory
description: Roda um job da software factory (feature ou sustentação/bugfix) sobre a orquestração do Orca com o CLI `factory`, e acompanha até a decisão. Use quando pedirem "roda a fábrica", "factory", "constrói esse card", "corrige esse bug pela fábrica", "abre um job de sustentação", ou colarem um card/issue/relato de bug pedindo implementação. Serve para qualquer agente coordenador (Claude, Codex, Copilot, Cursor, Antigravity, OpenCode, Pi…) num chat ou terminal do Orca, num bot do Orca ou numa automação.
---

# Software factory no Orca

Quem trabalha são os workers que o `factory` inicia (um por etapa, com o agente definido na fábrica). Você só **inicia, acompanha e relata**. Não implemente o card você mesmo.

## Antes de começar

1. O Orca precisa estar aberto, com a orquestração ligada (Settings → Experimental). Confira com `orca status --json`.
2. O repositório alvo precisa ter o gate commitado no branch base: existe `factory/checks.sh`? Se não, rode `factory init <repo>`, mostre o que ele detectou e peça para a pessoa commitar (`factory init` nunca faz commit). Não commite por ela sem pedido.
3. Escolha o tipo: `feature` (construir algo) ou `sustentacao` (bug: precisa de teste de regressão). `factory list` mostra os tipos, inclusive os do repo em `factory/factories/`.

## O card

- Se a pessoa colou o texto, use-o. Se passou só um ID/link, busque com o que houver: ferramenta MCP do tracker, ou CLI (`gh issue view <n>`, `glab issue view <n>`, `az boards work-item show --id <n>`, `jira issue view <KEY>`, `linear issue view <ID>`). Sem nenhuma, peça o texto.
- Não invente critérios de aceite. Sem critérios, a etapa de entrada decide (pode devolver `NEEDS_INFO`).
- Grave o card num arquivo (com sua ferramenta de arquivo, sem heredoc) e passe `--card <arquivo>`.
- Nunca copie segredos ou dados pessoais do card para o arquivo; descreva-os.

## Rodar

Mostre o plano primeiro quando a pessoa quiser revisar agentes/modelos:

```text
factory plan --type <tipo> --card <arquivo> --repo <repo>
```

Depois rode. Ele roda até o fim (pode levar muito tempo): rode em segundo plano, se o seu ambiente permitir, e acompanhe com `factory status`:

```text
factory run --type <tipo> --card <arquivo> --repo <repo> [--id <ID do card>] [--agent papel=agente[:modelo]]... [--tracker gh:<issue>]
```

- `--agent` só se a pessoa pedir outro agente/modelo para um papel (ex.: `--agent builder=claude`, `--agent reviewer-code=codex:<modelo>`). Por padrão a fábrica já usa famílias diferentes para builder, revisores e aprovador.
- `--tracker gh:<issue>` comenta cada etapa na issue do GitHub. Sem ele, nada é comentado.
- `--open-pr` só se a pessoa pediu PR. Sem ele, o job aprovado fica `approved` e você mostra como abrir.

O `factory run` cria a Run, as Tasks e os workers do Orca; os workers aparecem no kanban de agentes do Orca, um por etapa. Não inicie workers você mesmo para esse job e não responda pelos workers.

## Acompanhar

- `factory status <job> --repo <repo>`: status, etapa atual, veredito de cada etapa, artefatos e as Tasks da Run.
- Artefatos em `<repo>/factory/jobs/<job>/`: `job.json`, `intake.md` ou `triage.md`/`repro.md`/`root-cause.md`, `spec.md`, `round-N/build.md`, `round-N/gate.txt`, `round-N/review-<papel>.md`, `decision.md`, e `report.html` se o `delivery-lens` estiver instalado.

## Relatar o fim

| Status | O que dizer/fazer |
|---|---|
| `approved` | Resuma `decision.md`, rodadas usadas, e (sustentação) o `root-cause.md`. PR só se pedida (`--open-pr`). |
| `escalated` | Mostre a pergunta (está em `job.json` → `orca.gates` e em `decision.md`). A resposta da pessoa vai para o decision gate: `orca orchestration gate-resolve --id <gate> --resolution <opção>`. Para outra rodada, rode de novo com a resposta acrescentada ao card. |
| `needs_info` | Mostre as perguntas de `intake.md`/`triage.md`; com as respostas, rode de novo. |
| `rejected` / `not_reproduced` | Mostre o motivo do artefato. |
| `failed` | Mostre `reason` do `job.json` (worker que não reportou, artefato sem VERDICT, gate ausente…). Não repita automaticamente. |

## Não faça

- Não edite `factory/`, `.gitignore` nem a fábrica para um job passar.
- Não faça push, merge nem abra PR sem pedido.
- Não rode `orca orchestration reset` nem pare workers de outros jobs.
- Não consuma a caixa de correio da Run do job com `orca orchestration check` sem `--peek`: quem acompanha a Run é o `factory`.
