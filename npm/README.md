# shine-software-factory

**A card goes in, a draft PR comes out.** The `factory` CLI runs each step of a job with a coding agent: intake and spec, build, a gate script taken from your base branch, review by a different model, approval. It stops and asks you only when the approver is unsure.

## In Pi

```bash
pi install npm:shine-software-factory   # the skill
npm install -g shine-software-factory   # the CLI it runs (Node 24)
```

Once per repo, run `factory init .` and commit `factory/` (the gate). Then paste a card into Pi:

```text
Use the software-factory skill: build this card with the factory and tell me when it needs me.
```

Pi starts the job, follows it with `factory status` and brings you the decision when there is one. It does not write the code itself: the factory's agents do.

## From any terminal or CI

```bash
factory run --engine local --type feature --card card.md
factory run --engine local --type sustentacao --card bug.md   # bugfix: the test must fail before the fix
factory resume <job> --answer approve
```

The local engine calls each agent's CLI headless, one per role (Pi, Claude, Codex, OpenCode and others; other models through Pi or OpenCode, e.g. `--agent builder=pi:<provider/id>`). It runs agents without approval prompts, so prefer CI or a container.

Each job ends with a [delivery-lens](https://www.npmjs.com/package/delivery-lens) report of what was asked versus what was delivered:

![Delivery report](https://raw.githubusercontent.com/AndreLucasrs/shine-software-factory/main/docs/images/report.png)

## Safe by default

- The gate comes from the base branch, so the job can't weaken it.
- Reviewers can't edit the code.
- In a bugfix, the reproducer test has to fail before the fix.
- Nothing is pushed or merged unless you ask (`--open-pr` opens a draft PR on GitHub, GitLab, Bitbucket or Azure DevOps).

## Other agents

The same skill installs in Claude Code, Codex, Gemini CLI, Antigravity, OpenCode and Cursor. On [Orca](https://orca.dev/plugins/andrelucasrs.software-factory?catalog=community) the factory runs on its orchestration and has a sidebar panel. Commands on [GitHub](https://github.com/AndreLucasrs/shine-software-factory#as-a-skill).

[Reference](https://github.com/AndreLucasrs/shine-software-factory/blob/main/docs/reference.md) · [Português](https://github.com/AndreLucasrs/shine-software-factory/blob/main/README.pt-BR.md) · MIT
