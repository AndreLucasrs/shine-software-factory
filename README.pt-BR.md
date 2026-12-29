# shine-software-factory

[English](README.md) | Português · [Instalação](#instalação) · [Uso](#uso) · [Referência](docs/reference.md) · [Estados do job](docs/reference.md#job-states) · [Proteções](docs/reference.md#safeguards)

**Entra um card, sai uma PR em rascunho.** Agentes fazem cada etapa dentro do [Orca](https://github.com/stablyai/orca), um script do seu branch base decide se o código passa, e você só entra quando é preciso decidir.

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
| **Seguro por padrão** | o gate vem do branch base; revisor não edita; em bugfix o teste tem que falhar antes da correção |
| **Você no controle** | o job para e pergunta quando o aprovador fica em dúvida |
| **Qualquer idioma** | CLI e artefatos em pt, en, es, de, fr, zh, ja (artefatos em qualquer idioma com `--lang`) |

## Instalação

```bash
npm install -g github:AndreLucasrs/shine-software-factory
npm install -g github:AndreLucasrs/delivery-lens   # opcional: relatório visual
```

Precisa de Node 24 e do Orca com a orquestração ligada (Settings → Experimental).

## Uso

```bash
factory init .                                   # uma vez por repo, depois commit de factory/
factory run --type feature --card card.md        # num terminal do Orca
factory run --type sustentacao --card bug.md     # fluxo de bugfix
factory resume <job> --answer approve            # quando ele te perguntar
```

Acompanhe no kanban de agentes do Orca ou no [painel do Orca](https://github.com/AndreLucasrs/orca-software-factory-plugin):

![Painel Software Factory em inglês e japonês](docs/images/panel.png)

Cada job termina com um relatório do [delivery-lens](https://github.com/AndreLucasrs/delivery-lens): o que foi pedido e o que foi entregue.

![Relatório da entrega](docs/images/report.png)

## Mais

[docs/reference.md](docs/reference.md) (em inglês): formato da fábrica, tipos próprios, opções de resume, artefatos, comandos do Orca, proteções.

MIT
