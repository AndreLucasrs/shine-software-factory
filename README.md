# orca-software-factory

English | [Português](README.pt-BR.md)

`factory` turns a card (feature) or a bug report (maintenance) into a draft PR, ready for you to review. Each step runs as a supervised worker in [Orca](https://github.com/stablyai/orca)'s orchestration, using whichever agent the factory assigns to that role (Claude, Codex, Copilot, Cursor, Antigravity, OpenCode, Pi…), and a script, not an agent, decides whether the code works.

Related repos:

- [delivery-lens](https://github.com/AndreLucasrs/delivery-lens): renders the visual delivery report at the end of a job (optional).
- [orca-software-factory-plugin](https://github.com/AndreLucasrs/orca-software-factory-plugin): an Orca panel that lists jobs, opens artifacts and the report, and answers pending decisions.

## Install

Requirements:

- Node 24 or newer. No npm dependencies.
- [Orca](https://github.com/stablyai/orca) running, with orchestration enabled (Settings → Experimental), and the `orca` CLI on your PATH.
- The CLIs of the agents your factory uses (`claude`, `codex`, …), set up the way Orca expects.
- Optional: [delivery-lens](https://github.com/AndreLucasrs/delivery-lens) on your PATH for the report step. Without it, the step is skipped.
- Optional: `gh`, `glab` or `az` to open draft PRs and comment on cards.

```bash
npm install -g github:AndreLucasrs/orca-software-factory
npm install -g github:AndreLucasrs/delivery-lens   # optional, for the report
factory --help
```

From a clone, `npm link` (or `node bin/factory.js`) works too.

## Design

**Agent-agnostic.** A role is a prompt plus an agent id. Any agent Orca can start works, and you pick one per role, per run: `--agent builder=claude` or `--agent reviewer-code=codex:<model>`. Role prompts in `roles/*.md` contain nothing agent-specific; the engine appends the output contract (artifact path, verdict line, access rules).

**Factories are data.** A factory is a JSON file (`factories/<type>.json`) with roles, stages, gate and outputs, validated against `schema/factory.schema.json` plus extra checks. Two types ship (`feature` and `sustentacao`, the bugfix flow); a new one needs only JSON and prompts, no engine code. A repo can bring its own factories in `<repo>/factory/factories/`, which take precedence.

**Orca does the scheduling.** `factory run` drives Orca's orchestration: one job is one Run, and each step is a Task with a worker. You watch it on Orca's agent kanban, and it can be started from an Orca terminal, a chat, a bot or an automation, anything that runs `factory`.

**The gate comes from the base branch.** The gate is `factory/checks.sh` plus `factory/factory.conf`, and the engine always runs the copy from the base branch, not the job branch. An agent that edits the gate, or any guarded path, fails it. A factory can add guarded paths but never remove them.

**Read-only is enforced, not requested.** For every `read-only` role the engine compares HEAD and `git status` before and after. If the tree changed, the job escalates. A `tests-only` role (the bug reproducer) may change only test files.

**Regression check for bugs.** In the bugfix flow, the tests the job added must fail on the base code and pass on the job branch. If they already pass on the base, or there is no new test, the gate fails. This does not depend on the agent being honest about it.

**Reviewers from another model family.** By default intake, spec and approval run on `claude`, reproduction and build on `codex`, and reviewers on `antigravity`: three different families, so a model does not approve its own mistake. No model is pinned; each agent uses the model from its own configuration unless you pass `--agent role=agent:model`.

## Flow

```mermaid
flowchart TD
    A["factory run --type T --card ..."] --> B["orca worktree create<br/>branch factory/&lt;id&gt;"]
    B --> C["orca orchestration run-create<br/>(one Run per job)"]
    C --> D["Entry stages<br/>feature: intake → spec<br/>bugfix: triage → reproduction → root cause"]
    D -- "NEEDS_INFO / REJECT /<br/>NOT_REPRODUCED" --> X["Stop and report back"]
    D --> E["Builder (worker)"]
    E --> F{"Gate (base branch script,<br/>run by the engine)"}
    F -- "failed" --> R{"Rounds<br/>left?"}
    F -- "passed" --> G["Reviewers in parallel (workers)<br/>per surface flagged at entry"]
    G -- "CHANGES" --> R
    G -- "PASS" --> H["Approver (worker)"]
    R -- "yes, with the feedback" --> E
    R -- "no" --> H
    H -- "APPROVE" --> I["approved<br/>(--open-pr: draft PR)"]
    H -- "ESCALATE or<br/>rounds exhausted" --> J["orca orchestration gate-create<br/>decision for you"]
```

## The two templates

| | `feature` | `sustentacao` (bugfix) |
|---|---|---|
| Stages | intake → spec → up to 3× (build → gate → review) → approval | triage → reproduction → root cause → up to 3× (fix → gate → review) → approval |
| Entry | `ACCEPT` / `NEEDS_INFO` / `REJECT`, risk, `ui` and `security` surfaces | same, plus severity (`sev1`…`sev4`) |
| Writes code | only the builder | the reproducer (**tests only**, checked) and the builder |
| Gate | guarded paths, secrets, dependencies, lint, types, tests, build | the same **+ regression test**: the tests the job added run on the base code (must fail) and on the job branch (must pass) |
| Reviewers | code always; security and UX depending on entry | code always; security depending on triage |
| Output | draft PR | draft PR + `root-cause.md` (root-cause note, also in the PR body) |

## Quick start

```bash
factory init /path/to/repo             # copies the gate and config; no commit; shows what it detected
cd /path/to/repo
git add factory .gitignore && git commit -m "chore: software factory gate"
bash factory/checks.sh                 # the gate must pass on the base branch

factory plan --type feature --card card.md                 # dry run: Run, Tasks and Orca commands
factory run  --type feature --card card.md --id PROJ-123   # the real thing
factory run  --type sustentacao --card bug.md --agent builder=claude --tracker gh:45
factory run  --type feature --card card.md --lang en       # artifacts and report in English
factory status proj-123 --ui-lang ja                       # CLI messages in Japanese
factory status proj-123
factory list
factory resume proj-123 --answer another-round      # after a decision gate
factory resume proj-123 --info "the separator is ;"  # after NEEDS_INFO
factory report proj-123                             # rebuild the report of a finished job
```

`--card` takes text or a file path. `factory run` needs Orca open with orchestration enabled, and should run from an Orca terminal or chat, because the Run belongs to the coordinator that created it (`ORCA_TERMINAL_HANDLE`). Outside Orca, set `FACTORY_ORCA_FROM=<handle>`.

For a coordinator agent (in an Orca chat, a bot or an automation) to drive this on its own, install `skill/SKILL.md` as one of its skills.

## Languages

There are two settings: the language of the CLI (what you read in the terminal and the Orca panel) and the language agents write the artifacts in.

**CLI messages** (help, `status`/`list`/`plan`/`init`/`report` output, errors, `[factory]` log lines, the `reason` written to `job.json`, stage titles on the Orca kanban, tracker comments) come in Portuguese (`pt`, pt-BR), English (`en`), Spanish (`es`), German (`de`), French (`fr`), Chinese (`zh`, zh-CN) and Japanese (`ja`). The first of these that is set wins:

1. `--ui-lang <code>` on any command
2. `FACTORY_UI_LANG`
3. `LC_ALL`, then `LC_MESSAGES`, then `LANG` (`pt_BR.UTF-8` → `pt`, `ja_JP.UTF-8` → `ja`)
4. English

An unknown code (or `C`/`POSIX`) falls back to English.

**Artifact language**: `--lang <code>` (or `FACTORY_LANG`) sets the language agents write the artifacts in. Any language code works (`en`, `pt-BR`, `es`, `de`, `ja`, `ko`…); an invalid code fails before a worktree or Run is created. Without either, the job uses the CLI language (`pt` → `pt-BR`, `zh` → `zh-CN`), so someone with `LANG=pt_BR.UTF-8` gets Portuguese artifacts and someone with `LANG=ja_JP.UTF-8` gets Japanese ones without any flag. The choice is saved as `lang` in `job.json`, so `resume` and `report` keep it.

Agent prompts (`roles/*.md` and the spec the engine builds) are in English; a "Language" section tells the agent which language to write in. Only the free text changes: section headings of the requested format (`## Summary`, `## Findings`…), control lines (`VERDICT`, `RISK`, `SURFACES`, `QUESTION`, `SEVERITY`, `TEST_COMMAND`…), verdict values, file names, code and commands stay as they are, because the engine reads them. The same code is passed to `delivery-lens render --lang`, so the report matches. The draft PR's first line follows the job language when the CLI has it, otherwise the CLI language.

## Factory format

A factory is a JSON file with roles, stages, gate and outputs. A summary of `sustentacao`:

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

- **Stages** (`kind`): `agent` (one role, one artifact, one verdict), `loop` (repeats `steps` until everything passes or `maxRounds`), `gate` (script, only inside a loop), `review` (reviewers in parallel, with `when: surface:<name>`), `decision` (approver; `ESCALATE` becomes an Orca decision gate).
- **Verdict**: each role writes a `VERDICT: <value>` line in its artifact (plus fields such as `RISK:`, `SURFACES:`, `QUESTION:`, and findings under `## Findings` as `- [high] file:line text`). The engine reads that; `worker_done` is only a summary.
- **Access**: `read-only` (the engine fails the step if the tree changes), `tests-only` (test files only), `write`.
- **Titles**: `title` (English) names the factory and each stage; an optional `titles` map (`{ "pt": "…", "ja": "…" }`) gives the title per CLI language. Orca task titles and the CLI use it; ids never change.
- Validation runs on load and points at the failing path (`$.stages[2].steps[2].reviewers[1].when: …`). It also checks for unknown roles, verdicts outside `values`, reviewers with write access, loops without a builder and missing prompts.

## Adding a new type

1. Create `factories/<type>.json` (or `<repo>/factory/factories/<type>.json`, which takes precedence and is guarded by the gate) and its prompts in `roles/` (in the repo: `<repo>/factory/roles/`).
2. Run `factory plan --type <type> --card x` to see the validation result and the plan.

Examples the format already supports:

| Type | How to build it |
|---|---|
| Security / dependency fix | entry flags `security`; `reviewer-security` with `when: always`; `guardedPaths` with `.github/workflows`; `regression.required` if there is a reproducible exploit |
| Refactor with guarded tests | `guardedPaths: ["tests", "test"]` in the gate: the builder cannot touch existing tests, which must keep passing |
| Spike | read-only `agent` stages that write `report.md`; no loop; `outputs.pr: "none"`, `notes: ["report.md"]` |
| Review only | a loop without a builder is not allowed; use read-only `agent` review stages and `outputs.pr: "none"` |

## Following a job

- **Orca's agent kanban**: each step is a Task in the job's Run, with the worker of that role's agent; the title is `<type>/<id>: <stage>`, with the stage title in the CLI language. The gate and the human decision show up as Tasks without a worker.
- **`factory status <job>`** and **`factory/jobs/<id>/job.json`**: status (`running`, `needs_info`, `rejected`, `not_reproduced`, `escalated`, `approved`, `failed`), rounds, verdict and agent of each stage, Run/Task/Dispatch ids, pending decision gates.
- **Card comments**: `--tracker` comments on start, on each stage and at the end, using each tracker's CLI: `gh:<issue>[@owner/repo]` (`gh issue comment`), `gl:<iid>[@group/project]` (`glab issue note`), `az:<id>` (`az boards work-item update --discussion`, in HTML) and `jira:<KEY-1>` ([jira-cli](https://github.com/ankitpokhrel/jira-cli), `jira issue comment add`). The tracker is saved in the job, so a resume keeps commenting. The interface (`src/tracker.js`) is `comment(job, event)`; Linear and others can be added by implementing that function.
- **Report**: if `delivery-lens` is on the PATH, the last step runs `delivery-lens extract`; if the job reached code (approved or escalated), the read-only `narrator` role reads the extraction and the diff and writes `narrative.json` (sequence flows, flowcharts, risks), which goes through `delivery-lens validate`; then `render --context <jobDir>` writes `report.html` into the job folder. Without the binary, the step is skipped.
- **Orca panel**: [orca-software-factory-plugin](https://github.com/AndreLucasrs/orca-software-factory-plugin) lists `factory/jobs/*/job.json` (written atomically; `factory list --json` summarizes them) and shows the timeline, artifacts, report and decision buttons, which call `factory resume`.

## Resuming a stopped job

`factory resume <job>` continues in the same Run and the same worktree, from where the job stopped (`job.json` keeps the position, the context and the pending decision in `pending`).

| Stopped at | How to resume | What happens |
|---|---|---|
| `needs_info`, `not_reproduced` | `--info "<text>"` or `--info-file <file>` | the text is added to the card as "additional information" and the job restarts from the first stage |
| `escalated` (approver or rounds exhausted) | `--answer approve \| reject \| another-round` | `approve` approves without calling an agent (`approvedBy: human`) and moves on to PR and report; `another-round` adds a round to the limit and the builder gets the open items and the `--info`, if any |
| `escalated` (a stage asked for help, e.g. spec `BLOCKED`) | `--answer continue --info "<answer>"` | the same stage runs again with the answer |
| `escalated` (a role changed what it was not allowed to) | `--answer discard \| continue \| reject` | `discard` keeps the changes in a `git stash` (and commits on a `factory-discarded/<job>-N` branch) and reruns the stage; `continue` keeps the changes and reruns |
| `failed` | no options (or `--info`) | restarts from the failed stage |
| `running` with a dead process | `--force` | restarts from the last stage |

You can also answer in Orca's decision gate (on the kanban or in the panel): without `--answer`, `resume` reads the resolution with `gate-list`. With `--answer`, it resolves the gate (`gate-resolve`) before continuing. The agents of the original run (including its `--agent` options) still apply on resume. Like `run`, `resume` must run in an Orca terminal or chat; if that is not the terminal that created the Run (the panel's, for example), it takes the Run over with `orca orchestration run-use` first, and reads gate answers with `gate-list --full`.

### Artifacts (the contract delivery-lens reads)

```
factory/jobs/<id>/            (outside git)
  job.json                    id, type, title, card, base, head, status, rounds (+ stages, orca, roles…)
  intake.md  spec.md          feature
  triage.md  repro.md  root-cause.md   bugfix
  round-N/build.md  round-N/gate.txt  round-N/review-<role>.md
  decision.md
  lens.json                   delivery-lens extraction
  narrative.md, narrative.json  narrator (if the job reached code)
  report.html                 if delivery-lens is installed
  .tasks/                     the spec sent to each Task, and orca.log with every command issued
```

Workers write to a mirror inside the worktree (`<worktree>/factory/jobs/<id>/`, ignored by git), because sandboxed agents can usually only write inside their own directory; the engine copies it back to the canonical folder after each stage.

## Orca commands per step

All of them live in `src/orca-adapter.js`, the only file that knows about `orca`:

| When | Command |
|---|---|
| Job worktree | `orca worktree create --environment local --name factory-<id> --repo path:<repo> --base-branch <base> --branch factory/<id> --no-parent --json` |
| Job start | `orca orchestration run-create --environment local --objective "factory <type> <id>: <title>" --json` |
| Each agent step | `task-create --environment local --run <run> --spec-file <job>/.tasks/NN-<stage>.md --task-title … --display-name … [--deps '["<previous task>"]'] --json`, then `worker-start --environment local --run <run> --task <task> --worktree branch:factory/<id> --agent <id> [--model <m> [--effort <e>]] --json` |
| Waiting for the worker | `task-list --environment local --run <run> --json` until the Task is `completed`/`failed`; between polls, `check --run <run> --peek --wait --types worker_done,escalation --timeout-ms 60000 --json` (only to wake up; it never consumes the inbox) |
| Gate | no worker: `git show <base>:factory/checks.sh` → `bash` in the worktree; to show up in the Run, `task-create` + `task-update --id <task> --status completed\|failed` |
| ESCALATE | `task-create` (human decision) + `gate-create --task <task> --question … --options '["approve","reject","another-round"]'` |
| Status | `task-list` and `gate-list --run <run> --full` |
| Resume from another terminal | `run-use --id <run>` |

## Safeguards

- The gate runs the base branch copy of `factory/checks.sh` and `factory.conf`; touching `factory/` or any `GUARDED_PATHS` fails it. A factory can only add guarded paths, never remove them.
- Secrets in the diff fail the gate, and the log shows only the file name, not the secret.
- The regression test does not rely on the agent being honest: if the test passes on the base, or there is no new test, the gate fails.
- Read-only roles that change the worktree, and a reproducer touching non-test files, escalate the job.
- The engine does not accept `APPROVE` if the rounds ran out without a passing gate and reviews.
- PRs only with `--open-pr`; the engine never pushes unless you ask.
- `resume --answer discard` deletes nothing: whatever the role changed is kept in a stash or a `factory-discarded/…` branch.

## Known gaps

- **JSON field names**: Orca's docs guarantee `{"ok":true,"result":{…}}` but not the field names (`result.run.id`? `result.runId`?). `pickId()` tries the likely ones. It works with the current Orca; if a future version renames them, only the adapter needs changing.
- **Waiting for `worker_done` from a script**: the docs tell agents not to poll and say a watching script should use `check --peek` without `--ack`. So the engine uses `task-list` as the source of truth and `check --peek --wait` only to wake up. If Orca adds a `task-wait` or an event, swap it in `waitForTask()`.
- **Coordinator identity**: `run-create` ties the Run to its caller. Running outside an Orca terminal or chat needs `FACTORY_ORCA_FROM`; not tested.
- **Tasks without a worker** (gate, human decision) are updated with `task-update --status` by the coordinator; the docs only show that for recovery. These calls are best effort and never bring the job down.
- **The builder weakening the reproducer's test**: reviewers check for it, but the engine does not yet block changes to the `TEST_FILES` from `repro.md` after reproduction.
- **PRs**: drafts are opened with each provider's CLI, picked from the remote (`FACTORY_PR_PROVIDER` overrides): GitHub (`gh pr create --draft`), GitLab (`glab mr create --draft`) and Azure DevOps (`az repos pr create --draft true`). Bitbucket has no official CLI: the engine pushes and returns the new-PR link (mark it as draft in the UI). Without the CLI installed, it also just pushes and warns. Only the GitHub path has been checked against a real repository; the others are covered by tests.

## Testing

`npm test` runs 95 tests with `node:test` on Node 24: schema validation and the extra rules, with their error messages; `plan` for both templates and with `--agent`; the engine driving a **fake `orca` on the PATH** (`test/fake-orca/orca`) that records every call and simulates workers (artifact with verdict, commits, `worker_done`, a worker that exits without reporting, a slow worker). Scenarios include the happy path, three parallel reviewers by surface, a gate failing once, exhausted rounds → decision gate, intake `NEEDS_INFO`, a reviewer that changes the tree, a reproducer touching production code, `NOT_REPRODUCED`, an artifact without a verdict, a missing gate on the base, bugfix end to end with the real regression gate, resume paths, `--lang`, the CLI and the tracker, and the CLI languages (every locale has the same keys and placeholders as English; help, status and a resume error change with the language; the artifact language defaults to the CLI language). The gate is tested in temporary git repos: clean change, failing test, guarded paths (including `factory.conf` itself), extra guarded paths, secrets (without leaking them in the log), regression fail-on-base/pass-on-job, a test that already passes on the base, no new test, a test that keeps failing, `REQUIRE_REGRESSION_TEST` in the conf. Also `init`, the PR body and commands, and `delivery-lens` present and missing.

Beyond the suite, the factory has been run against a real Orca with real agents, including an escalation and a resume. PR creation and tracker comments for GitLab, Azure DevOps, Bitbucket and Jira are covered only by tests. Start with a small card, run `factory plan` first, and read the whole result.

## License

MIT
