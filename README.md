# shine-software-factory

English | [Português](README.pt-BR.md) · [Install](#install) · [Use](#use) · [Reference](docs/reference.md) · [Job states](docs/reference.md#job-states) · [Safeguards](docs/reference.md#safeguards)

**A card goes in, a draft PR comes out.** Agents do each step inside [Orca](https://github.com/stablyai/orca), a script from your base branch decides if the code passes, and you only step in when a decision is needed.

```mermaid
flowchart LR
    card([Card or bug]) --> intake[Intake<br/>+ spec]
    intake --> build[Build]
    build --> gate{Gate<br/>from base}
    gate -- fail --> build
    gate -- pass --> review[Review<br/>other model]
    review -- changes --> build
    review -- ok --> approve[Approve]
    approve --> pr([Draft PR<br/>+ visual report])
    approve -. unsure .-> you((You))
    you -. answer .-> approve
```

| | |
|---|---|
| **Any agent** | Claude, Codex, Copilot, Cursor, Antigravity, OpenCode, Pi… one per role |
| **Safe by default** | the gate comes from the base branch; reviewers can't edit; bugfix tests must fail before the fix |
| **You stay in control** | the job stops and asks when the approver is unsure |
| **Any language** | CLI and artifacts in pt, en, es, de, fr, zh, ja (artifacts in any language with `--lang`) |

## Install

```bash
npm install -g github:AndreLucasrs/shine-software-factory
npm install -g github:AndreLucasrs/delivery-lens   # optional: visual report
```

Needs Node 24 and Orca with orchestration on (Settings → Experimental).

## Use

```bash
factory init .                                   # once per repo, then commit factory/
factory run --type feature --card card.md        # in an Orca terminal
factory run --type sustentacao --card bug.md     # bugfix flow
factory resume <job> --answer approve            # when it asks you
```

Follow it on Orca's agent kanban or in the [Orca panel](https://github.com/AndreLucasrs/orca-software-factory-plugin):

![Software Factory panel in English and Japanese](docs/images/panel.png)

Each job ends with a [delivery-lens](https://github.com/AndreLucasrs/delivery-lens) report of what was asked versus what was delivered:

![Delivery report](docs/images/report.png)

## More

[docs/reference.md](docs/reference.md): factory format, custom types, resume options, artifacts, Orca commands, safeguards.

MIT
