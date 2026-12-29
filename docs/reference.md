# Reference

[README](../README.md)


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

## Resuming a stopped job

`factory resume <job>` continues in the same Run and the same worktree, from where the job stopped (`job.json` keeps the position, the context and the pending decision in `pending`).

| Stopped at | How to resume | What happens |
|---|---|---|
| `needs_info`, `not_reproduced` | `--info "<text>"` or `--info-file <file>` | the text is added to the card as "additional information" and the job restarts from the first stage |
| `escalated` (approver or rounds exhausted) | `--answer approve \| reject \| another-round` | `approve` approves without calling an agent (`approvedBy: human`) and moves on to PR and report; `another-round` adds a round to the limit and the builder gets the open items and the `--info`, if any |
| `escalated` (a stage asked for help, e.g. spec `BLOCKED`) | `--answer continue --info "<answer>"` | the same stage runs again with the answer |
| `escalated` (a role changed what it was not allowed to) | `--answer discard \| continue \| reject` | `discard` puts back only the files that role changed (copies go to `discarded/N/` in the job folder, and its commits to a `factory-discarded/<job>-N` branch) and reruns the stage; `continue` keeps the changes and reruns |
| `failed` | no options (or `--info`) | restarts from the failed stage |
| `running` with a dead process | `--force` | restarts from the last stage |

You can also answer in Orca's decision gate (on the kanban or in the panel): without `--answer`, `resume` reads the resolution with `gate-list`. With `--answer`, it resolves the gate (`gate-resolve`) before continuing. The agents of the original run (including its `--agent` options) still apply on resume. Like `run`, `resume` must run in an Orca terminal or chat; if that is not the terminal that created the Run (the panel's, for example), it takes the Run over with `orca orchestration run-use` first, and reads gate answers with `gate-list --full`.

## Artifacts (the contract delivery-lens reads)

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

## Following a job

- **Orca's agent kanban**: each step is a Task in the job's Run, with the worker of that role's agent; the title is `<type>/<id>: <stage>`, with the stage title in the CLI language. The gate and the human decision show up as Tasks without a worker.
- **`factory status <job>`** and **`factory/jobs/<id>/job.json`**: status (`running`, `needs_info`, `rejected`, `not_reproduced`, `escalated`, `approved`, `failed`), rounds, verdict and agent of each stage, Run/Task/Dispatch ids, pending decision gates.
- **Card comments**: `--tracker` comments on start, on each stage and at the end, using each tracker's CLI: `gh:<issue>[@owner/repo]` (`gh issue comment`), `gl:<iid>[@group/project]` (`glab issue note`), `az:<id>` (`az boards work-item update --discussion`, in HTML) and `jira:<KEY-1>` ([jira-cli](https://github.com/ankitpokhrel/jira-cli), `jira issue comment add`). The tracker is saved in the job, so a resume keeps commenting. The interface (`src/tracker.js`) is `comment(job, event)`; Linear and others can be added by implementing that function.
- **Report**: if `delivery-lens` is on the PATH, the last step runs `delivery-lens extract`; if the job reached code (approved or escalated), the read-only `narrator` role reads the extraction and the diff and writes `narrative.json` (sequence flows, flowcharts, risks), which goes through `delivery-lens validate`; then `render --context <jobDir>` writes `report.html` into the job folder. Without the binary, the step is skipped.
- **Orca panel**: [orca-software-factory-plugin](https://github.com/AndreLucasrs/orca-software-factory-plugin) lists `factory/jobs/*/job.json` (written atomically; `factory list --json` summarizes them) and shows the timeline, artifacts, report and decision buttons, which call `factory resume`.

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
- The engine snapshots the whole worktree (committed or not) before and after each role. A read-only role that changes anything, or a reproducer touching non-test files, escalates the job.
- Uncommitted work left by a writing role becomes a commit, so the PR carries what the gate checked.
- One process per job (a lock file); Ctrl-C marks the job `failed` so it can be resumed.
- The engine does not accept `APPROVE` if the rounds ran out without a passing gate and reviews.
- PRs only with `--open-pr`; the engine never pushes unless you ask.
- `resume --answer discard` deletes nothing: the role's changes are copied to the job folder and its commits kept on a `factory-discarded/…` branch.

## Known gaps

- **JSON field names**: Orca's docs guarantee `{"ok":true,"result":{…}}` but not the field names (`result.run.id`? `result.runId`?). `pickId()` tries the likely ones. It works with the current Orca; if a future version renames them, only the adapter needs changing.
- **Waiting for `worker_done` from a script**: the docs tell agents not to poll and say a watching script should use `check --peek` without `--ack`. So the engine uses `task-list` as the source of truth and `check --peek --wait` only to wake up. If Orca adds a `task-wait` or an event, swap it in `waitForTask()`.
- **Tasks without a worker** (gate, human decision) are updated with `task-update --status` by the coordinator; the docs only show that for recovery. These calls are best effort and never bring the job down.
- **The builder weakening the reproducer's test**: reviewers check for it, but the engine does not yet block changes to the `TEST_FILES` from `repro.md` after reproduction.
- **PRs**: drafts are opened with each provider's CLI, picked from the remote (`FACTORY_PR_PROVIDER` overrides): GitHub (`gh pr create --draft`), GitLab (`glab mr create --draft`) and Azure DevOps (`az repos pr create --draft true`). Bitbucket has no official CLI: the engine pushes and returns the new-PR link (mark it as draft in the UI). Without the CLI installed, it also just pushes and warns. Only the GitHub path has been checked against a real repository; the others are covered by tests.

## Tests

`npm test` (Node 24, `node:test`) covers schema validation, `plan`, the CLI languages, and the engine driving a fake `orca` (`test/fake-orca/orca`) that records every call and behaves like the real one where it matters (terminal-bound Runs, multi-line `--full` JSON, gate resolutions). The gate is tested in temporary git repos: guarded paths, secrets, regression fail-on-base/pass-on-job, a moving base branch, huge output and timeouts.

The factory has also run against a real Orca with real agents: feature, bugfix with the regression gate, `needs_info` then resume, a review round asking for changes, and an escalation answered in Orca and resumed from another terminal. PRs and card comments on GitLab, Azure DevOps, Bitbucket and Jira are covered only by tests.
