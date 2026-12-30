# shine-software-factory

[English](README.md) | Português · [npm](https://www.npmjs.com/package/shine-software-factory) · [Instalação](#instalação) · [Uso](#uso) · [Casos de uso](#casos-de-uso) · [Como skill](#como-skill) · [Agentes](#agentes) · [Referência](docs/reference.md) · [Estados do job](docs/reference.md#job-states) · [Proteções](docs/reference.md#safeguards)

**Entra um card, sai uma PR em rascunho.** Agentes fazem cada etapa dentro do [Orca](https://github.com/stablyai/orca) ou direto de um terminal ou CI, um script do seu branch base decide se o código passa, e você só entra quando é preciso decidir.

```mermaid
flowchart LR
    card([Card ou bug]) --> intake[Intake<br/>+ spec]
    intake --> build[Build]
    build --> gate{Gate<br/>do base}
    gate -- falhou --> build
    gate -- passou --> review[Revisão<br/>outro modelo]
    review -- ajustes --> build
    review -- ok --> approve[Aprovação]
    approve --> pr([PR em rascunho<br/>+ relatório visual])
    approve -. dúvida .-> you((Você))
    you -. resposta .-> approve
```

| | |
|---|---|
| **Qualquer agente** | Claude, Codex, Copilot, Cursor, Antigravity, OpenCode, Pi… um por papel |
| **Orca ou sozinho** | roda na orquestração do Orca, ou em qualquer lugar com `--engine local` (o CLI de cada agente, headless) |
| **Seguro por padrão** | o gate vem do branch base; revisor não edita; em bugfix o teste tem que falhar antes da correção |
| **Você no controle** | o job para e pergunta quando o aprovador fica em dúvida |
| **Qualquer idioma** | CLI e artefatos em pt, en, es, de, fr, zh, ja (artefatos em qualquer idioma com `--lang`) |

## Instalação

```bash
npm install -g shine-software-factory
npm install -g delivery-lens   # opcional: relatório visual
```

Precisa de Node 24. No Orca: orquestração ligada (Settings → Experimental). Sem Orca: os CLIs dos agentes ([motores](docs/reference.md#engines)).

## Uso

```bash
factory init .                                   # uma vez por repo, depois commit de factory/
factory run --type feature --card card.md        # num terminal do Orca
factory run --engine local --type feature --card card.md   # qualquer terminal ou CI
factory run --type sustentacao --card bug.md     # fluxo de bugfix
factory resume <job> --answer approve            # quando ele te perguntar
```

> O motor local roda os agentes sem pedir aprovação a cada comando; prefira CI ou um container. Veja [Engines](docs/reference.md#engines).

Acompanhe no kanban de agentes do Orca ou no [painel do Orca](https://github.com/AndreLucasrs/orca-software-factory-plugin) ([casos de uso](#casos-de-uso)).

Cada job termina com um relatório do [delivery-lens](https://github.com/AndreLucasrs/delivery-lens): o que foi pedido e o que foi entregue.

![Relatório da entrega](docs/images/report.png)

## Casos de uso

**No Orca.** O [painel](https://github.com/AndreLucasrs/orca-software-factory-plugin) lista cada job com etapas, agentes e vereditos. Quando o aprovador fica em dúvida, você responde ali.

```text
Painel Software Factory (ícone de martelo) → job → approve | reject | another-round
```

![Lista de jobs e uma decisão pendente no painel Software Factory](docs/images/use-orca.pt-BR.png)

**Com o Claude Code.** Num terminal do Orca, peça ao Claude para usar o [skills/software-factory/SKILL.md](skills/software-factory/SKILL.md) (instalado como skill). Ele chama `factory plan`, `factory run` e `factory status` e te conta o resultado.

```text
Use the software-factory skill: show the plan for a bugfix job from bug-slugify.md (do not run it), then the status of job bug-truncate.
```

![Claude Code rodando factory plan e factory status pela skill](docs/images/use-claude-code.png)

**Com o Pi.** A mesma skill e o mesmo pedido; o Pi escolhe o modelo.

```bash
pi --skill caminho/da/skill --model <provedor/id>
```

## Como skill

A [skill](skills/software-factory/SKILL.md) deixa o seu agente iniciar, acompanhar e relatar jobs. Instale a CLI antes (acima) e depois:

| Agente | Instalação |
|---|---|
| Claude Code | `/plugin marketplace add AndreLucasrs/shine-software-factory` e depois `/plugin install shine-software-factory@shine-software-factory` |
| Codex | `codex plugin marketplace add AndreLucasrs/shine-software-factory` e depois instale em `/plugins` |
| Gemini CLI | `gemini extensions install https://github.com/AndreLucasrs/shine-software-factory` |
| Antigravity | `agy plugin install https://github.com/AndreLucasrs/shine-software-factory` |
| Pi | `pi install npm:shine-software-factory` |
| Cursor | marketplace do Cursor (em análise) |

![Instalando o plugin no Claude Code e no Antigravity](docs/images/use-agents.png)

O OpenCode lê a skill da pasta de skills dele:

```bash
mkdir -p ~/.config/opencode/skills/software-factory
curl -fsSL https://raw.githubusercontent.com/AndreLucasrs/shine-software-factory/main/skills/software-factory/SKILL.md \
  -o ~/.config/opencode/skills/software-factory/SKILL.md
```

## Agentes

| | |
|---|---|
| **Agentes que o Orca abre** | `claude`, `codex`, `copilot`, `cursor`, `antigravity`, `opencode`, `opencode2`, `pi`, `dsh` (DeepSeek), `kiro`, `zcode`, `muse`… um por papel: `--agent builder=codex` |
| **Outros modelos** | Kimi, Qwen, DeepSeek, Gemini, GLM… pelo opencode ou pelo pi: `--agent reviewer-code=opencode:<provedor/modelo>`, `--agent builder=pi:<provedor/id>` |
| **Precisa de** | Orca com a orquestração ligada, ou `--engine local` com os CLIs dos agentes. O [delivery-lens](https://github.com/AndreLucasrs/delivery-lens) não precisa: funciona com qualquer agente que rode comandos. |

## Mais

[docs/reference.md](docs/reference.md) (em inglês): formato da fábrica, tipos próprios, opções de resume, artefatos, comandos do Orca, proteções.

MIT
