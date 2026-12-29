# orca-software-factory

[English](README.md) | Português

`factory` transforma um card ou um relato de bug numa PR em rascunho. Cada etapa é um agente trabalhando na orquestração do [Orca](https://github.com/stablyai/orca), e um script do seu branch base decide se o código passa.

Funciona com qualquer agente que o Orca consiga abrir (Claude, Codex, Copilot, Cursor, Antigravity, OpenCode, Pi…), um por papel.

Relacionados: [delivery-lens](https://github.com/AndreLucasrs/delivery-lens) (relatório visual da entrega) e [orca-software-factory-plugin](https://github.com/AndreLucasrs/orca-software-factory-plugin) (painel do Orca para jobs e decisões).

## Instalação

Precisa de Node 24, do Orca com a orquestração ligada (Settings → Experimental) e da CLI dos agentes que você usa.

```bash
npm install -g github:AndreLucasrs/orca-software-factory
npm install -g github:AndreLucasrs/delivery-lens   # opcional: o relatório visual
```

## Começo rápido

```bash
factory init /caminho/do/repo     # adiciona factory/checks.sh e factory.conf; não faz commit
cd /caminho/do/repo
git add factory .gitignore && git commit -m "chore: software factory gate"

factory plan --type feature --card card.md   # simulação
factory run  --type feature --card card.md   # de verdade (num terminal do Orca)
factory status <job>
```

`--card` aceita texto ou arquivo. Rode o `factory` num terminal ou chat do Orca, porque a Run do Orca pertence ao terminal que a criou.

## Como funciona

- **Vêm duas fábricas.** `feature`: intake → spec → até 3 rodadas de build, gate e revisão → aprovação. `sustentacao` (bugfix): triagem → reprodução → causa raiz → as mesmas rodadas, mais uma nota de causa raiz na PR.
- **O gate roda do branch base**, então o branch do job não consegue afrouxá-lo. Em bugfix, o teste novo tem que falhar no base e passar no branch do job.
- **Papel somente leitura continua somente leitura.** O motor tira uma foto da worktree antes e depois de cada papel. Se um revisor mudar um arquivo, o job para e espera a sua decisão.
- **Os revisores são de outra família de modelo.** Por padrão o Claude planeja e aprova, o Codex constrói e o Antigravity revisa. Troque qualquer papel com `--agent builder=claude` ou `--agent reviewer-code=codex:<modelo>`.
- **Fábricas são JSON.** Crie as suas em `<repo>/factory/factories/` sem mexer no motor.

Você acompanha o job no kanban de agentes do Orca (uma Task por etapa), com `factory status`, no [painel do Orca](https://github.com/AndreLucasrs/orca-software-factory-plugin) ou em comentários no card (`--tracker gh:45`, `gl:<iid>`, `az:<id>`, `jira:CHAVE-1`). `--open-pr` abre a PR em rascunho no GitHub, GitLab ou Azure DevOps.

## Quando o job para

| Status | Como continuar |
|---|---|
| `needs_info` | `factory resume <job> --info "o que faltava"` |
| `escalated` | `factory resume <job> --answer approve` (ou `reject`, `another-round`), ou responda a decisão no Orca e rode `factory resume <job>` |
| `failed` | `factory resume <job>` recomeça da etapa que falhou |

## Idiomas

As mensagens da CLI seguem o idioma do sistema (pt, en, es, de, fr, zh, ja); `--ui-lang` troca. Os agentes escrevem os artefatos nesse mesmo idioma, a não ser que você passe `--lang <código>`, que aceita qualquer idioma.

## Mais

O [docs/reference.md](docs/reference.md) (em inglês) traz o formato da fábrica, como criar um tipo novo, os artefatos, cada comando do Orca que o motor roda, as proteções, as lacunas conhecidas e os testes.

## Licença

MIT
