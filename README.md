# shine-software-factory

English | [Português](README.pt-BR.md) · [npm](https://www.npmjs.com/package/shine-software-factory) · [Install](#install) · [Use](#use) · [Use cases](#use-cases) · [As a skill](#as-a-skill) · [Agents](#agents) · [Reference](docs/reference.md) · [Job states](docs/reference.md#job-states) · [Safeguards](docs/reference.md#safeguards)

**A card goes in, a draft PR comes out.** Agents do each step inside [Orca](https://github.com/stablyai/orca) or straight from a terminal or CI, a script from your base branch decides if the code passes, and you only step in when a decision is needed.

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
| **Orca or standalone** | runs on Orca's orchestration, or anywhere with `--engine local` (each agent's CLI, headless) |
| **Safe by default** | the gate comes from the base branch; reviewers can't edit; bugfix tests must fail before the fix |
| **You stay in control** | the job stops and asks when the approver is unsure |
| **Any language** | CLI and artifacts in pt, en, es, de, fr, zh, ja (artifacts in any language with `--lang`) |

## Install

```bash
npm install -g shine-software-factory
npm install -g delivery-lens   # optional: visual report
```

Needs Node 24. On Orca: orchestration on (Settings → Experimental). Without Orca: the agents' CLIs ([engines](docs/reference.md#engines)).

## Use

```bash
factory init .                                   # once per repo, then commit factory/
factory run --type feature --card card.md        # in an Orca terminal
factory run --engine local --type feature --card card.md   # any terminal or CI
factory run --type sustentacao --card bug.md     # bugfix flow
factory resume <job> --answer approve            # when it asks you
```

> The local engine runs agents without approval prompts; prefer CI or a container. See [Engines](docs/reference.md#engines).

Follow it on Orca's agent kanban or in the [Orca panel](https://github.com/AndreLucasrs/orca-software-factory-plugin) ([use cases](#use-cases)).

Each job ends with a [delivery-lens](https://github.com/AndreLucasrs/delivery-lens) report of what was asked versus what was delivered:

![Delivery report](docs/images/report.png)

## Use cases

**In Orca.** The [panel](https://github.com/AndreLucasrs/orca-software-factory-plugin) lists every job with its stages, agents and verdicts. When the approver is unsure, you answer there.

```text
Software Factory panel (hammer icon) → job → approve | reject | another-round
```

![Job list and a pending decision in the Software Factory panel](docs/images/use-orca.png)

**With Claude Code.** In an Orca terminal, ask Claude to use [skills/software-factory/SKILL.md](skills/software-factory/SKILL.md) (installed as a skill). It calls `factory plan`, `factory run` and `factory status`, and reports back.

```text
Use the software-factory skill: show the plan for a bugfix job from bug-slugify.md (do not run it), then the status of job bug-truncate.
```

![Claude Code running factory plan and factory status through the skill](docs/images/use-claude-code.png)

**With Pi.** Same skill and prompt; Pi picks the model.

```bash
pi --skill path/to/skill --model <provider/id>
```

## As a skill

The [skill](skills/software-factory/SKILL.md) lets your agent start, follow and report jobs. Install the CLI first (above), then:

| Agent | Install |
|---|---|
| Claude Code | `/plugin marketplace add AndreLucasrs/shine-software-factory`, then `/plugin install shine-software-factory@shine-software-factory` |
| Codex | `codex plugin marketplace add AndreLucasrs/shine-software-factory`, then install it from `/plugins` |
| Gemini CLI | `gemini extensions install https://github.com/AndreLucasrs/shine-software-factory` |
| Antigravity | `agy plugin install https://github.com/AndreLucasrs/shine-software-factory` |
| Pi | `pi install npm:shine-software-factory` |
| Cursor | Cursor marketplace (listing pending) |

![Installing the plugin in Claude Code and in Antigravity](docs/images/use-agents.png)

OpenCode reads the skill from its skills folder:

```bash
mkdir -p ~/.config/opencode/skills/software-factory
curl -fsSL https://raw.githubusercontent.com/AndreLucasrs/shine-software-factory/main/skills/software-factory/SKILL.md \
  -o ~/.config/opencode/skills/software-factory/SKILL.md
```

## Agents

| | |
|---|---|
| **Agents Orca launches** | `claude`, `codex`, `copilot`, `cursor`, `antigravity`, `opencode`, `opencode2`, `pi`, `dsh` (DeepSeek), `kiro`, `zcode`, `muse`… one per role: `--agent builder=codex` |
| **Other models** | Kimi, Qwen, DeepSeek, Gemini, GLM… through opencode or pi: `--agent reviewer-code=opencode:<provider/model>`, `--agent builder=pi:<provider/id>` |
| **Needs** | Orca with orchestration on, or `--engine local` with the agents' CLIs. [delivery-lens](https://github.com/AndreLucasrs/delivery-lens) does not: it works with any agent that can run commands. |

## More

[docs/reference.md](docs/reference.md): factory format, custom types, resume options, artifacts, Orca commands, safeguards.

MIT
