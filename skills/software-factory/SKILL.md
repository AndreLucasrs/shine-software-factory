---
name: software-factory
description: Runs a software factory job (feature or sustentacao/bugfix) with the `factory` CLI, on Orca orchestration or with its local engine, and follows it to the decision. Use when asked to "run the factory", "factory", "build this card", "fix this bug through the factory", "open a maintenance job" (or the same in another language, e.g. "roda a fábrica"), or when a card/issue/bug report is pasted with a request to implement it. Works for any coordinator agent (Claude, Codex, Copilot, Cursor, Antigravity, OpenCode, Pi…) in an Orca chat or terminal, a plain terminal, CI or an automation.
---

# Software factory

The work is done by the workers `factory` starts (one per stage, with the agent the factory defines). You only **start, follow and report**. Do not implement the card yourself.

## Before you start

1. The `factory` CLI (Node 24) must be on PATH. If `command -v factory` finds nothing, stop and ask the person to install it with `npm install -g github:AndreLucasrs/shine-software-factory`; do not install it yourself. The optional visual report needs `delivery-lens` too.
2. In Orca, orchestration must be enabled (Settings → Experimental); check with `orca status --json`. Outside Orca (plain terminal, CI) `factory` picks `--engine local` and starts each agent's CLI itself: `factory plan` must show a command for every role (otherwise pass `--agent role=<installed agent>`).
3. The target repository must have the gate committed on the base branch: does `factory/checks.sh` exist? If not, run `factory init <repo>`, show what it detected and ask the person to commit (`factory init` never commits). Do not commit for them unless asked.
4. Pick the type: `feature` (build something) or `sustentacao` (a bug: needs a regression test). `factory list` shows the types, including the repo's own in `factory/factories/`.

## The card

- If the person pasted the text, use it. If they only gave an ID/link, fetch it with whatever is available: the tracker's MCP tool, or a CLI (`gh issue view <n>`, `glab issue view <n>`, `az boards work-item show --id <n>`, `jira issue view <KEY>`, `linear issue view <ID>`). With none, ask for the text.
- Do not invent acceptance criteria. Without criteria, the entry stage decides (it may return `NEEDS_INFO`).
- Save the card to a file (with your file tool, not a heredoc) and pass `--card <file>`.
- Never copy secrets or personal data from the card into the file; describe them.

## Language

- The CLI answers in the person's language (`--ui-lang`, `FACTORY_UI_LANG` or the system locale; pt, en, es, de, fr, zh, ja).
- Artifacts are written in the CLI language unless you pass `--lang <code>`. Pass `--lang` when the person asks for another language (for example, the team writes PRs in English).

## Run

Show the plan first when the person wants to review agents/models:

```text
factory plan --type <type> --card <file> --repo <repo>
```

Then run it. It runs to the end (it can take a long time): run it in the background if your environment allows, and follow it with `factory status`:

```text
factory run --type <type> --card <file> --repo <repo> [--id <card ID>] [--agent role=agent[:model]]... [--lang <code>] [--tracker gh:<issue>]
```

- `--agent` only if the person asks for another agent/model for a role (e.g. `--agent builder=claude`, `--agent reviewer-code=codex:<model>`). By default the factory already uses different families for builder, reviewers and approver.
- `--tracker gh:<issue>` comments each stage on the GitHub issue. Without it, nothing is commented.
- `--open-pr` only if the person asked for a PR. Without it, an approved job stays `approved` and you show how to open one.

`factory run` creates the Orca Run, Tasks and workers; the workers show up on Orca's agent kanban, one per stage. Do not start workers yourself for this job and do not answer for the workers.

## Follow

- `factory status <job> --repo <repo>`: status, current stage, verdict of each stage, artifacts and the Run's Tasks.
- Artifacts in `<repo>/factory/jobs/<job>/`: `job.json`, `intake.md` or `triage.md`/`repro.md`/`root-cause.md`, `spec.md`, `round-N/build.md`, `round-N/gate.txt`, `round-N/review-<role>.md`, `decision.md`, and `report.html` if `delivery-lens` is installed.

## Report the end

| Status | What to say/do |
|---|---|
| `approved` | Summarize `decision.md`, the rounds used, and (bugfix) `root-cause.md`. A PR only if asked (`--open-pr`). |
| `escalated` | Show the question (in `job.json` → `pending.question` and in `decision.md`). Pass the person's answer with `factory resume <job> --answer <option> [--info "<text>"]`, or let them answer in the Orca decision gate and then run `factory resume <job>`. |
| `needs_info` | Show the questions from `intake.md`/`triage.md`; with the answers, run `factory resume <job> --info "<answers>"`. |
| `rejected` / `not_reproduced` | Show the reason from the artifact. |
| `failed` | Show `reason` from `job.json` (a worker that did not report, an artifact without VERDICT, a missing gate…). Do not retry automatically; `factory resume <job>` retries from the failed stage when the person asks. |

## Do not

- Do not edit `factory/`, `.gitignore` or the factory to make a job pass.
- Do not push, merge or open a PR without being asked.
- Do not run `orca orchestration reset` or stop other jobs' workers.
- Do not consume the job Run's inbox with `orca orchestration check` without `--peek`: `factory` is the one following the Run.
