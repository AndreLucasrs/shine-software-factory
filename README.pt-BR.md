# orca-software-factory

[English](README.md) | Português

`factory` transforma um card (feature) ou um relato de bug (sustentação) numa PR em rascunho, pronta para você revisar. Cada etapa é um worker supervisionado da orquestração do [Orca](https://github.com/stablyai/orca), com o agente que a fábrica definir para aquele papel (Claude, Codex, Copilot, Cursor, Antigravity, OpenCode, Pi…), e um script, não um agente, decide se o código funciona.

Repositórios relacionados:

- [delivery-lens](https://github.com/AndreLucasrs/delivery-lens): gera o relatório visual da entrega no fim do job (opcional).
- [orca-software-factory-plugin](https://github.com/AndreLucasrs/orca-software-factory-plugin): painel do Orca que lista os jobs, abre artefatos e o relatório e responde decisões pendentes.

## Instalação

Requisitos:

- Node 24 ou mais novo. Sem dependências npm.
- [Orca](https://github.com/stablyai/orca) aberto, com a orquestração ligada (Settings → Experimental), e a CLI `orca` no PATH.
- As CLIs dos agentes que a fábrica usa (`claude`, `codex`…), configuradas do jeito que o Orca espera.
- Opcional: [delivery-lens](https://github.com/AndreLucasrs/delivery-lens) no PATH para a etapa de relatório. Sem ele, a etapa é pulada.
- Opcional: `gh`, `glab` ou `az` para abrir PRs em rascunho e comentar nos cards.

```bash
npm install -g github:AndreLucasrs/orca-software-factory
npm install -g github:AndreLucasrs/delivery-lens   # opcional, para o relatório
factory --help
```

De um clone, `npm link` (ou `node bin/factory.js`) também funciona.

## Por que assim

**Agnóstica de agente.** Um papel é um prompt mais um id de agente. Qualquer agente que o Orca saiba iniciar serve, e você escolhe por papel, a cada run: `--agent builder=claude` ou `--agent reviewer-code=codex:<modelo>`. Os prompts em `roles/*.md` não têm nada específico de agente; o engine acrescenta o contrato de saída (caminho do artefato, linha de veredito, regras de acesso).

**Fábricas são dado.** Uma fábrica é um JSON (`factories/<tipo>.json`) com papéis, etapas, gate e saídas, validado contra `schema/factory.schema.json` e checagens extras. Vêm dois tipos (`feature` e `sustentacao`); um tipo novo precisa só de JSON e prompts, sem mexer no engine. Um repo pode trazer as próprias fábricas em `<repo>/factory/factories/`, que têm precedência.

**O Orca faz o agendamento.** `factory run` dirige a orquestração do Orca: um job é uma Run, e cada etapa é uma Task com worker. Você acompanha pelo kanban de agentes do Orca, e o job pode começar de um terminal do Orca, de um chat, de um bot ou de uma automação, qualquer coisa que rode `factory`.

**O gate vem do branch base.** O gate é `factory/checks.sh` mais `factory/factory.conf`, e o engine roda sempre a cópia do base, não a do branch do job. Um agente que mexe no gate, ou em qualquer caminho protegido, reprova. A fábrica pode somar caminhos protegidos, nunca tirar.

**Somente leitura é verificado, não pedido.** Para cada papel `read-only`, o engine compara HEAD e `git status` antes e depois. Se a árvore mudou, o job escala. Um papel `tests-only` (o reprodutor do bug) só pode mudar arquivos de teste.

**Teste de regressão para bugs.** Na sustentação, os testes que o job adicionou têm que falhar no código do base e passar no branch do job. Se já passam no base, ou não há teste novo, o gate reprova. Isso não depende do agente ser honesto.

**Revisores de outra família de modelos.** Por padrão, entrada, spec e aprovação rodam com `claude`, reprodução e build com `codex`, e os revisores com `antigravity`: três famílias diferentes, para um modelo não aprovar o próprio erro. Nenhum modelo vem fixado; cada agente usa o modelo da própria configuração, a não ser que você passe `--agent papel=agente:modelo`.

## Fluxo

```mermaid
flowchart TD
    A["factory run --type T --card ..."] --> B["orca worktree create<br/>branch factory/&lt;id&gt;"]
    B --> C["orca orchestration run-create<br/>(uma Run por job)"]
    C --> D["Etapas de entrada<br/>feature: intake → spec<br/>sustentação: triagem → reprodução → causa raiz"]
    D -- "NEEDS_INFO / REJECT /<br/>NOT_REPRODUCED" --> X["Para e devolve"]
    D --> E["Builder (worker)"]
    E --> F{"Gate (script do base,<br/>rodado pelo engine)"}
    F -- "falhou" --> R{"Ainda há<br/>rodadas?"}
    F -- "passou" --> G["Revisores em paralelo (workers)<br/>por superfície marcada na entrada"]
    G -- "CHANGES" --> R
    G -- "PASS" --> H["Aprovador (worker)"]
    R -- "sim, com o feedback" --> E
    R -- "não" --> H
    H -- "APPROVE" --> I["approved<br/>(--open-pr: PR em rascunho)"]
    H -- "ESCALATE ou<br/>rodadas esgotadas" --> J["orca orchestration gate-create<br/>decisão para você"]
```

## Os dois templates

| | `feature` | `sustentacao` |
|---|---|---|
| Etapas | intake → spec → até 3× (build → gate → revisão) → aprovação | triagem → reprodução → causa raiz → até 3× (correção → gate → revisão) → aprovação |
| Entrada | `ACCEPT` / `NEEDS_INFO` / `REJECT`, risco, superfícies `ui` e `security` | igual, mais severidade (`sev1`…`sev4`) |
| Escreve código | só o builder | o reprodutor (**só testes**, verificado) e o builder |
| Gate | protegidos, segredos, dependências, lint, tipos, testes, build | o mesmo **+ teste de regressão**: os testes que o job adicionou rodam no código do base (têm que falhar) e no branch do job (têm que passar) |
| Revisores | código sempre; segurança e UX conforme a entrada | código sempre; segurança conforme a triagem |
| Saída | PR em rascunho | PR em rascunho + `root-cause.md` (nota de causa raiz, também no corpo da PR) |

## Início rápido

```bash
factory init /caminho/do/repo          # copia o gate e a config; não faz commit; mostra o que detectou
cd /caminho/do/repo
git add factory .gitignore && git commit -m "chore: software factory gate"
bash factory/checks.sh                 # o gate precisa passar no base

factory plan --type feature --card card.md                 # dry run: Run, Tasks e comandos do Orca
factory run  --type feature --card card.md --id PROJ-123   # roda de verdade
factory run  --type sustentacao --card bug.md --agent builder=claude --tracker gh:45
factory run  --type feature --card card.md --lang en       # artefatos e relatório em inglês
factory status proj-123 --ui-lang ja                       # mensagens da CLI em japonês
factory status proj-123
factory list
factory resume proj-123 --answer another-round      # depois de um decision gate
factory resume proj-123 --info "o separador é ;"     # depois de NEEDS_INFO
factory report proj-123                             # refaz o relatório de um job terminado
```

`--card` aceita texto ou caminho de arquivo. `factory run` precisa do Orca aberto com a orquestração ligada e deve rodar de um terminal ou chat do Orca, porque a Run fica com o coordenador que a criou (`ORCA_TERMINAL_HANDLE`). Fora disso, defina `FACTORY_ORCA_FROM=<handle>`.

Para um agente coordenador (num chat do Orca, num bot ou numa automação) conduzir isso sozinho, instale `skill/SKILL.md` como skill dele.

## Idioma

São duas escolhas: o idioma da CLI (o que você lê no terminal e no painel do Orca) e o idioma em que os agentes escrevem os artefatos.

**Mensagens da CLI** (ajuda, saída de `status`/`list`/`plan`/`init`/`report`, erros, linhas `[factory]` do log, o `reason` gravado no `job.json`, títulos das etapas no kanban do Orca, comentários no tracker) existem em português (`pt`, pt-BR), inglês (`en`), espanhol (`es`), alemão (`de`), francês (`fr`), chinês (`zh`, zh-CN) e japonês (`ja`). Vale o primeiro que estiver definido:

1. `--ui-lang <código>` em qualquer comando
2. `FACTORY_UI_LANG`
3. `LC_ALL`, depois `LC_MESSAGES`, depois `LANG` (`pt_BR.UTF-8` → `pt`, `ja_JP.UTF-8` → `ja`)
4. inglês

Código desconhecido (ou `C`/`POSIX`) cai para inglês.

**Idioma dos artefatos**: `--lang <código>` (ou `FACTORY_LANG`) define o idioma em que os agentes escrevem os artefatos. Qualquer código de idioma serve (`en`, `pt-BR`, `es`, `de`, `ja`, `ko`…); um código inválido para antes de criar worktree ou Run. Sem nenhum dos dois, o job usa o idioma da CLI (`pt` → `pt-BR`, `zh` → `zh-CN`): quem tem `LANG=pt_BR.UTF-8` recebe artefatos em português e quem tem `LANG=ja_JP.UTF-8` recebe em japonês, sem flag nenhuma. A escolha fica em `lang` no `job.json`, então `resume` e `report` a mantêm.

Os prompts dos agentes (`roles/*.md` e o spec que o engine monta) são em inglês; uma seção "Language" diz ao agente em que idioma escrever. Só o texto livre muda: os títulos de seção do formato pedido (`## Summary`, `## Findings`…), as linhas de controle (`VERDICT`, `RISK`, `SURFACES`, `QUESTION`, `SEVERITY`, `TEST_COMMAND`…), os valores de veredito, nomes de arquivo, código e comandos ficam como estão, porque o engine os lê. O mesmo código vai para `delivery-lens render --lang`, e o relatório sai no mesmo idioma. A primeira linha da PR em rascunho segue o idioma do job quando a CLI o tem; senão, o idioma da CLI.

## Formato da fábrica

Uma fábrica é um JSON com papéis, etapas, gate e saídas. Resumo da `sustentacao`:

```json
{
  "id": "sustentacao", "version": 1, "title": "Maintenance (bugfix)", "titles": { "pt": "Sustentação (bugfix)" },
  "roles": {
    "triage":     { "prompt": "roles/triage.md",     "agent": "claude", "model": null, "access": "read-only" },
    "reproducer": { "prompt": "roles/reproducer.md", "agent": "codex",  "model": null, "access": "tests-only" },
    "builder":    { "prompt": "roles/builder.md",    "agent": "codex",  "model": null, "access": "write" },
    "reviewer-code": { "prompt": "roles/reviewer-code.md", "agent": "antigravity", "access": "read-only" }
  },
  "stages": [
    { "id": "triage", "kind": "agent", "role": "triage", "artifact": "triage.md",
      "verdict": { "values": ["ACCEPT","NEEDS_INFO","REJECT"], "pass": ["ACCEPT"],
                   "stop": { "NEEDS_INFO": "needs_info", "REJECT": "rejected" } },
      "fields": ["SEVERITY","RISK","SURFACES"], "surfaces": ["security"] },
    { "id": "rounds", "kind": "loop", "maxRounds": 3, "steps": [
      { "id": "build", "kind": "agent", "role": "builder", "artifact": "round-{round}/build.md", "verdict": { "values": ["DONE","BLOCKED"], "pass": ["DONE"] } },
      { "id": "gate", "kind": "gate" },
      { "id": "review", "kind": "review", "verdict": { "values": ["PASS","CHANGES"], "pass": ["PASS"] },
        "reviewers": [ { "role": "reviewer-code" }, { "role": "reviewer-security", "when": "surface:security" } ] } ] },
    { "id": "approve", "kind": "decision", "role": "approver", "artifact": "decision.md",
      "verdict": { "values": ["APPROVE","ESCALATE"], "pass": ["APPROVE"] } }
  ],
  "gate": { "script": "factory/checks.sh", "guardedPaths": [], "regression": { "required": true } },
  "outputs": { "pr": "draft", "prBodyFrom": ["decision.md","root-cause.md"], "notes": ["root-cause.md"] }
}
```

- **Etapas** (`kind`): `agent` (um papel, um artefato, um veredito), `loop` (repete `steps` até tudo passar ou `maxRounds`), `gate` (script, só dentro de loop), `review` (revisores em paralelo, com `when: surface:<nome>`), `decision` (aprovador; `ESCALATE` vira decision gate do Orca).
- **Veredito**: cada papel escreve no artefato uma linha `VERDICT: <valor>` (e campos como `RISK:`, `SURFACES:`, `QUESTION:`, achados em `## Findings` como `- [high] arquivo:linha texto`). O engine lê isso; o `worker_done` é só resumo.
- **Acesso**: `read-only` (o engine reprova se a árvore mudar), `tests-only` (só arquivos de teste), `write`.
- **Títulos**: `title` (em inglês) nomeia a fábrica e cada etapa; um mapa opcional `titles` (`{ "pt": "…", "ja": "…" }`) dá o título por idioma da CLI. Os títulos das Tasks no Orca e a CLI usam esse mapa; os ids nunca mudam.
- A validação roda ao carregar e aponta o caminho do erro (`$.stages[2].steps[2].reviewers[1].when: superfície "data" não é declarada…`). Ela também checa papéis inexistentes, vereditos fora de `values`, revisor com escrita, loop sem builder e prompt ausente.

## Como criar um tipo novo

1. Crie `factories/<tipo>.json` (ou `<repo>/factory/factories/<tipo>.json`, que tem precedência e fica protegido pelo gate) e os prompts em `roles/` (no repo: `<repo>/factory/roles/`).
2. Rode `factory plan --type <tipo> --card x` para ver a validação e o plano.

Exemplos que o formato já comporta:

| Tipo | Como montar |
|---|---|
| Correção de segurança / dependência | entrada marca `security`; `reviewer-security` com `when: always`; `guardedPaths` com `.github/workflows`; `regression.required` se houver exploit reproduzível |
| Refactor com testes guardados | `guardedPaths: ["tests", "test"]` no gate: o builder não pode tocar nos testes existentes, que têm que continuar passando |
| Spike | etapas `agent` só de leitura que escrevem `report.md`; sem loop; `outputs.pr: "none"`, `notes: ["report.md"]` |
| Só revisão | um loop sem builder não vale; use etapas `agent` `read-only` de revisão e `outputs.pr: "none"` |

## Acompanhar um job

- **Kanban de agentes do Orca**: cada etapa é uma Task da Run do job, com o worker do agente daquele papel; o título é `<tipo>/<id>: <etapa>`, com o título da etapa no idioma da CLI. O gate e a decisão humana aparecem como Tasks sem worker.
- **`factory status <job>`** e **`factory/jobs/<id>/job.json`**: status (`running`, `needs_info`, `rejected`, `not_reproduced`, `escalated`, `approved`, `failed`), rodadas, veredito e agente de cada etapa, ids de Run/Task/Dispatch, decision gates pendentes.
- **Comentários no card**: `--tracker` comenta início, cada etapa e o fim, com a CLI de cada tracker: `gh:<issue>[@owner/repo]` (`gh issue comment`), `gl:<iid>[@grupo/projeto]` (`glab issue note`), `az:<id>` (`az boards work-item update --discussion`, em HTML) e `jira:<CHAVE-1>` ([jira-cli](https://github.com/ankitpokhrel/jira-cli), `jira issue comment add`). O tracker fica salvo no job e a retomada continua comentando. A interface (`src/tracker.js`) é `comment(job, event)`; Linear e outros entram implementando a mesma função.
- **Relatório**: se `delivery-lens` estiver no PATH, a última etapa roda `delivery-lens extract`; se o job chegou ao código (aprovado ou escalado), o papel `narrator` (somente leitura) lê a extração e o diff e escreve `narrative.json` (fluxos de sequência, fluxogramas, riscos), que passa por `delivery-lens validate`; então `render --context <jobDir>` gera `report.html` na pasta do job. Sem o binário, pula.
- **Painel do Orca**: o [orca-software-factory-plugin](https://github.com/AndreLucasrs/orca-software-factory-plugin) lista `factory/jobs/*/job.json` (escrito de forma atômica, e `factory list --json` resume) e mostra a linha do tempo, os artefatos, o relatório e os botões de decisão, que chamam `factory resume`.

## Retomar um job parado

`factory resume <job>` continua na mesma Run e na mesma worktree, do ponto em que o job parou (o `job.json` guarda a posição, o contexto e a decisão pendente em `pending`).

| Parou em | Como retomar | O que acontece |
|---|---|---|
| `needs_info`, `not_reproduced` | `--info "<texto>"` ou `--info-file <arquivo>` | o texto entra no card como "Informação adicional" e o job recomeça da primeira etapa |
| `escalated` (aprovador ou rodadas esgotadas) | `--answer approve \| reject \| another-round` | `approve` aprova sem chamar agente (fica `approvedBy: human`) e segue para PR e relatório; `another-round` soma uma rodada ao limite e o builder recebe as pendências e o `--info`, se houver |
| `escalated` (etapa pediu ajuda, ex.: spec `BLOCKED`) | `--answer continue --info "<resposta>"` | a mesma etapa roda de novo com a resposta |
| `escalated` (papel mudou o que não podia) | `--answer discard \| continue \| reject` | `discard` guarda as mudanças num `git stash` (e commits num branch `factory-discarded/<job>-N`) e roda a etapa de novo; `continue` mantém as mudanças e roda de novo |
| `failed` | sem opções (ou `--info`) | recomeça da etapa que falhou |
| `running` com o processo morto | `--force` | recomeça da última etapa |

A resposta também pode ser dada no decision gate do Orca (no kanban ou no painel): sem `--answer`, o `resume` lê a resolução com `gate-list`. Com `--answer`, ele resolve o gate (`gate-resolve`) antes de continuar. Os agentes do run original (inclusive os `--agent`) valem na retomada. Como o `run`, o `resume` precisa rodar num terminal ou chat do Orca; se não for o terminal que criou a Run (o do painel, por exemplo), ele assume a Run com `orca orchestration run-use` antes, e lê as respostas dos gates com `gate-list --full`.

### Artefatos (contrato lido pelo delivery-lens)

```
factory/jobs/<id>/            (fora do git)
  job.json                    id, type, title, card, base, head, status, rounds (+ stages, orca, roles…)
  intake.md  spec.md          feature
  triage.md  repro.md  root-cause.md   sustentação
  round-N/build.md  round-N/gate.txt  round-N/review-<papel>.md
  decision.md
  lens.json                   extração do delivery-lens
  narrative.md, narrative.json  narrador (se o job chegou ao código)
  report.html                 se o delivery-lens estiver instalado
  .tasks/                     spec enviado a cada Task e orca.log com cada comando emitido
```

Os workers escrevem num espelho dentro da worktree (`<worktree>/factory/jobs/<id>/`, ignorado pelo git), porque agentes com sandbox costumam só escrever no próprio diretório; o engine copia de volta para a pasta canônica a cada etapa.

## Comandos do Orca por etapa

Todos ficam em `src/orca-adapter.js`, o único arquivo que conhece o `orca`:

| Momento | Comando |
|---|---|
| Worktree do job | `orca worktree create --environment local --name factory-<id> --repo path:<repo> --base-branch <base> --branch factory/<id> --no-parent --json` |
| Início do job | `orca orchestration run-create --environment local --objective "factory <tipo> <id>: <título>" --json` |
| Cada etapa de agente | `task-create --environment local --run <run> --spec-file <job>/.tasks/NN-<etapa>.md --task-title … --display-name … [--deps '["<task anterior>"]'] --json`, depois `worker-start --environment local --run <run> --task <task> --worktree branch:factory/<id> --agent <id> [--model <m> [--effort <e>]] --json` |
| Esperar o worker | `task-list --environment local --run <run> --json` até a Task ficar `completed`/`failed`; entre consultas, `check --run <run> --peek --wait --types worker_done,escalation --timeout-ms 60000 --json` (só para acordar; nunca consome a caixa) |
| Gate | sem worker: `git show <base>:factory/checks.sh` → `bash` na worktree; para aparecer na Run, `task-create` + `task-update --id <task> --status completed\|failed` |
| ESCALATE | `task-create` (Decisão humana) + `gate-create --task <task> --question … --options '["approve","reject","another-round"]'` |
| Status | `task-list` e `gate-list --run <run> --full` |
| Retomar de outro terminal | `run-use --id <run>` |

## Proteções

- O gate roda a cópia de `factory/checks.sh` e `factory.conf` **do base**; mexer em `factory/` ou em qualquer `GUARDED_PATHS` reprova. A fábrica só pode somar caminhos protegidos, nunca tirar.
- Segredos no diff reprovam o gate, e o log mostra só o nome do arquivo, não o segredo.
- O teste de regressão não depende do agente ser honesto: se o teste passa no base, ou não existe teste novo, reprova.
- Papéis `read-only` que mudarem a worktree, e o reprodutor mexendo fora de testes, escalam o job.
- O engine não aceita `APPROVE` se as rodadas acabaram sem gate e revisões passando.
- PR só com `--open-pr`; o engine nunca faz push sem você pedir.
- `resume --answer discard` não apaga nada: o que o papel mudou fica num stash ou num branch `factory-discarded/…`.

## Lacunas conhecidas

- **Nomes dos campos do JSON**: a doc do Orca garante `{"ok":true,"result":{…}}`, mas não os nomes (`result.run.id`? `result.runId`?). `pickId()` tenta os prováveis. Funciona com o Orca atual; se uma versão futura renomear, só o adaptador muda.
- **Esperar `worker_done` a partir de um script**: a doc diz para agentes não fazerem polling e que um script que observa deve usar `check --peek` sem `--ack`. Por isso o engine usa `task-list` como fonte da verdade e `check --peek --wait` só para acordar. Se o Orca oferecer um `task-wait` ou um evento, troque em `waitForTask()`.
- **Identidade do coordenador**: `run-create` amarra a Run a quem chama. Rodar de fora de um terminal/chat do Orca exige `FACTORY_ORCA_FROM`; não testado.
- **Tasks sem worker** (gate, decisão humana) atualizadas com `task-update --status` pelo coordenador: a doc só mostra isso para recuperação. As chamadas são "best effort" e não derrubam o job.
- **O builder não pode enfraquecer o teste do reprodutor**: os revisores conferem, mas o engine ainda não bloqueia mudanças nos `TEST_FILES` do `repro.md` depois da reprodução.
- **PR**: rascunho pela CLI de cada provedor, escolhido pelo remoto (`FACTORY_PR_PROVIDER` força): GitHub (`gh pr create --draft`), GitLab (`glab mr create --draft`) e Azure DevOps (`az repos pr create --draft true`). Bitbucket não tem CLI oficial: o engine faz o push e devolve o link de nova PR (marque como rascunho na tela). Sem a CLI instalada, também só push e aviso. Só o caminho do GitHub tem o comando conferido com um repositório real; os outros são conferidos por teste.

## Testes

`npm test` roda 95 testes com `node:test` no Node 24: validação do schema e das regras extras, com mensagens de erro; `plan` dos dois templates e com `--agent`; o engine dirigindo um **`orca` falso no PATH** (`test/fake-orca/orca`), que grava cada chamada e simula workers (artefato com veredito, commits, `worker_done`, worker que sai sem reportar, worker que demora). Cenários: caminho feliz, três revisores em paralelo por superfície, gate falhando uma vez, rodadas esgotadas → decision gate, intake `NEEDS_INFO`, revisor que muda a árvore, reprodutor que mexe em produção, `NOT_REPRODUCED`, artefato sem veredito, gate ausente no base, sustentação de ponta a ponta com o gate de regressão real, retomadas, `--lang`, CLI e tracker, e os idiomas da CLI (todo locale tem as mesmas chaves e placeholders do inglês; ajuda, status e um erro de resume mudam com o idioma; o idioma dos artefatos segue o da CLI por padrão). O gate em repositórios git temporários: mudança limpa, teste falhando, caminho protegido (inclusive a própria `factory.conf`), protegido extra, segredo (sem vazar no log), regressão falha-no-base/passa-no-job, teste que já passa no base, sem teste novo, teste que continua falhando, `REQUIRE_REGRESSION_TEST` na conf. Também `init`, corpo e comandos da PR, `delivery-lens` presente e ausente.

Fora da suíte, a fábrica já rodou contra o Orca real com agentes reais, inclusive com escalonamento e retomada. Criação de PR e comentários no tracker para GitLab, Azure DevOps, Bitbucket e Jira só são conferidos por teste. Comece com um card pequeno, com `factory plan` antes, e leia todo o resultado.

## Licença

MIT
