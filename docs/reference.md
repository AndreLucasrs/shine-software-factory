# Reference

[← README](../README.md) · [Job states](#job-states) · [Factory format](#factory-format) · [New types](#new-types) · [One step in Orca](#one-step-in-orca) · [Artifacts](#artifacts) · [Following a job](#following-a-job) · [Safeguards](#safeguards) · [Known gaps](#known-gaps) · [Tests](#tests)

## Job states

```mermaid
flowchart LR
    start([factory run]) --> R[running]
    R --> A([approved])
    R --> X([rejected])
    R --> N[needs_info]
    R --> E[escalated]
    R --> F[failed]
    N -- "resume --info" --> R
    E -- "resume --answer" --> R
    F -- "resume" --> R
```

| Stopped at | Command | What happens |
|---|---|---|
| `needs_info` | `resume <job> --info "…"` (or `--info-file`) | text joins the card; restarts from the first step |
| `escalated`, approver | `--answer approve \| reject \| another-round` | `approve` skips agents and goes to PR + report; `another-round` adds one round |
| `escalated`, a step asked | `--answer continue --info "…"` | that step reruns with your answer |
| `escalated`, rule broken | `--answer discard \| continue \| reject` | `discard` restores only the files that role touched (copies in `discarded/N/`) and reruns |
| `failed` | `resume <job>` | restarts from the failed step |
| `running`, process dead | `resume <job> --force` | restarts from the last step |

You can also answer the decision in Orca (kanban or panel) and run `resume` without `--answer`. Resume works from any Orca terminal: it takes the Run over with `run-use`.

## Factory format

```mermaid
flowchart LR
    F[factory.json] --> R[roles<br/>prompt · agent · access]
    F --> S[stages]
    F --> G[gate<br/>script · guarded paths · regression]
    F --> O[outputs<br/>PR · notes · report]
    S --> A[agent] & L[loop] & D[decision]
    L --> B[build] --> GT[gate] --> RV[review]
```

| Stage kind | Does |
|---|---|
| `agent` | one role, one artifact, one verdict |
| `loop` | repeats its `steps` until all pass or `maxRounds` |
| `gate` | runs the base branch script (only inside a loop) |
| `review` | reviewers in parallel; `when: surface:security` adds one conditionally |
| `decision` | approver; `ESCALATE` becomes an Orca decision gate |

Each role writes `VERDICT: <value>` in its artifact (plus `RISK:`, `SURFACES:`, `QUESTION:`, and `## Findings` lines like `- [high] file:line text`). Access is `read-only`, `tests-only` or `write`. `title` names things in English; an optional `titles: { "pt": "…" }` translates them.

<details>
<summary>Full example (<code>sustentacao</code>, shortened)</summary>

```json
{
  "id": "sustentacao", "version": 1, "title": "Maintenance (bugfix)", "titles": { "pt": "Sustentação (bugfix)" },
  "roles": {
    "triage":     { "prompt": "roles/triage.md",     "agent": "claude", "access": "read-only" },
    "reproducer": { "prompt": "roles/reproducer.md", "agent": "codex",  "access": "tests-only" },
    "builder":    { "prompt": "roles/builder.md",    "agent": "codex",  "access": "write" },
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

Validation runs on load and names the failing path (`$.stages[2].steps[2].reviewers[1].when: …`).

</details>

## New types

Put `<type>.json` in `<repo>/factory/factories/` and its prompts in `<repo>/factory/roles/`, then check it with `factory plan --type <type> --card x`.

| Type | Recipe |
|---|---|
| Security fix | entry flags `security`; `reviewer-security` with `when: always`; guard `.github/workflows` |
| Refactor | `guardedPaths: ["tests"]`: existing tests can't change and must keep passing |
| Spike | read-only `agent` stages writing `report.md`; no loop; `outputs.pr: "none"` |
| Review only | read-only `agent` stages; `outputs.pr: "none"` |

## One step in Orca

```mermaid
sequenceDiagram
    participant F as factory
    participant O as Orca
    participant W as Agent (worker)
    F->>O: task-create (spec of the step)
    F->>O: worker-start --agent <role's agent>
    O->>W: starts it in the job worktree
    W-->>W: writes the artifact with VERDICT
    W->>O: worker_done
    F->>O: task-list (until completed)
    F-->>F: reads VERDICT, checks the tree, next step
```

One job is one Run and one worktree (`factory/<id>`). The gate is not a worker: the engine runs `git show <base>:factory/checks.sh` itself. Every `orca` call lives in `src/orca-adapter.js` and is logged to `.tasks/orca.log`.

## Artifacts

```
factory/jobs/<id>/          (ignored by git)
  job.json                  status, stages, rounds, pending decision…
  intake.md  spec.md        feature
  triage.md  repro.md  root-cause.md   bugfix
  round-N/build.md  gate.txt  review-<role>.md
  decision.md
  narrative.json  report.html          delivery-lens
```

## Following a job

| Where | What you see |
|---|---|
| Orca agent kanban | one Task per step, titled `<type>/<id>: <step>` |
| `factory status <job>` | status, rounds, verdict and agent per step, pending decision |
| [Orca panel](https://github.com/AndreLucasrs/orca-software-factory-plugin) | timeline, artifacts, report, decision buttons |
| The card | `--tracker gh:<n>`, `gl:<iid>`, `az:<id>`, `jira:KEY-1` comment each step |
| `report.html` | [delivery-lens](https://github.com/AndreLucasrs/delivery-lens) report, if installed |

## Safeguards

| Risk | Guard |
|---|---|
| Agent loosens the gate | the gate always comes from the base branch; touching `factory/` fails it |
| Reviewer edits code | worktree snapshot before/after each role; any change escalates |
| Fake bugfix | the reproducer's test must fail on the base and pass on the job branch |
| Weakened regression test | its files and blobs go to `job.json` (`protectedTests`); a later change escalates (`discard` restores it); the gate runs exactly those |
| Secrets | secrets in the diff fail the gate (the log shows only the file) |
| Approving a red build | `APPROVE` after failed rounds turns into a decision for you |
| Lost work | uncommitted work becomes a commit; `discard` keeps copies and a backup branch |
| Two runs at once | a lock file per job; Ctrl-C leaves it `failed` and resumable |
| Dead process | `job.process.heartbeatAt` every 30 s; `status`, `list --json` (`alive`) and the panel call a `running` job dead after 120 s |
| Surprise pushes | PRs only with `--open-pr`, always as drafts (see below) |
| Leaked tokens | API tokens come only from the environment; never logged, stored or shown in errors |

Draft PRs with `--open-pr`:

| Remote | How | Set |
|---|---|---|
| GitHub | `gh pr create --draft` | `gh` logged in |
| GitLab (gitlab.com, self-hosted, or `FACTORY_PR_PROVIDER=gitlab`) | REST API, `Draft:` MR | `GITLAB_TOKEN` (or `CI_JOB_TOKEN`) |
| GitLab, no token | `glab mr create --draft` | `glab` on PATH |
| Azure DevOps | `az repos pr create --draft` | `az` logged in |
| Bitbucket Cloud | REST API, `draft: true` | `BITBUCKET_EMAIL` + `BITBUCKET_API_TOKEN` (Atlassian API token with repository and pull request scopes), or `BITBUCKET_TOKEN` (access token), or the older `BITBUCKET_USERNAME` + `BITBUCKET_APP_PASSWORD` |
| No credentials or CLI, other hosts | push + new-PR link (GitHub, GitLab, Bitbucket) | — |

An open PR for the branch is returned instead of a new one.

## Known gaps

| Gap | State |
|---|---|
| PRs and card comments on Azure DevOps and Jira | covered by tests only (fake CLIs and a fake `fetch`); no real run yet. GitHub, GitLab and Bitbucket were checked for real (draft opened through the API, reused on a second call) |
| Orca JSON field names | undocumented by Orca; confirmed against Orca 1.4.326. A rename only touches `src/orca-adapter.js`, covered by `test/orca-contract.test.js` |
| Runtime | needs Orca (the app running) and Node 24 |

## Tests

`npm test` (Node 24): schema, plan, languages, the gate in temporary repos, the Orca adapter against recorded 1.4.326 samples, the PR APIs with a fake `fetch`, and the engine driving a fake `orca` that answers like the real one. Real runs on Orca covered feature, bugfix, `needs_info` → resume, a review round asking for changes, and an escalation answered in Orca.
