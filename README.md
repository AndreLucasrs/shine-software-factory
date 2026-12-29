# orca-software-factory

English | [Português](README.pt-BR.md)

`factory` turns a card or a bug report into a draft PR. Each step is an agent working inside [Orca](https://github.com/stablyai/orca)'s orchestration, and a script from your base branch decides whether the code passes.

Works with any agent Orca can start (Claude, Codex, Copilot, Cursor, Antigravity, OpenCode, Pi…), one per role.

Related: [delivery-lens](https://github.com/AndreLucasrs/delivery-lens) (visual report of the delivery) and [orca-software-factory-plugin](https://github.com/AndreLucasrs/orca-software-factory-plugin) (Orca panel for jobs and decisions).

## Install

You need Node 24, Orca with orchestration on (Settings → Experimental), and the CLIs of the agents you use.

```bash
npm install -g github:AndreLucasrs/orca-software-factory
npm install -g github:AndreLucasrs/delivery-lens   # optional: the visual report
```

## Quick start

```bash
factory init /path/to/repo        # adds factory/checks.sh and factory.conf; no commit
cd /path/to/repo
git add factory .gitignore && git commit -m "chore: software factory gate"

factory plan --type feature --card card.md   # dry run
factory run  --type feature --card card.md   # run it (from an Orca terminal)
factory status <job>
```

`--card` takes text or a file. Run `factory` from an Orca terminal or chat, because the Orca Run belongs to the terminal that created it.

## How it works

- **Two factories ship.** `feature`: intake → spec → up to 3 rounds of build, gate and review → approval. `sustentacao` (bugfix): triage → reproduction → root cause → the same rounds, plus a root-cause note in the PR.
- **The gate runs from the base branch**, so the job branch can't weaken it. For bugfixes, the new test must fail on the base and pass on the job branch.
- **Read-only roles stay read-only.** The engine snapshots the worktree before and after each role. If a reviewer changes a file, the job stops for your decision.
- **Reviewers come from another model family.** By default Claude plans and approves, Codex builds and Antigravity reviews. Change any role with `--agent builder=claude` or `--agent reviewer-code=codex:<model>`.
- **Factories are JSON.** Add your own in `<repo>/factory/factories/` without touching the engine.

You follow a job on Orca's agent kanban (one Task per step), with `factory status`, in the [Orca panel](https://github.com/AndreLucasrs/orca-software-factory-plugin), or as comments on the card (`--tracker gh:45`, `gl:<iid>`, `az:<id>`, `jira:KEY-1`). `--open-pr` opens the draft PR on GitHub, GitLab or Azure DevOps.

## When a job stops

| Status | Continue with |
|---|---|
| `needs_info` | `factory resume <job> --info "what was missing"` |
| `escalated` | `factory resume <job> --answer approve` (or `reject`, `another-round`), or answer the decision in Orca and run `factory resume <job>` |
| `failed` | `factory resume <job>` restarts from the step that failed |

## Languages

CLI messages follow your system language (pt, en, es, de, fr, zh, ja); `--ui-lang` overrides it. Agents write the artifacts in that language too, unless you pass `--lang <code>`, which accepts any language.

## More

[docs/reference.md](docs/reference.md) has the factory format, how to add a type, the artifacts, every Orca command the engine runs, the safeguards, known gaps and tests.

## License

MIT
