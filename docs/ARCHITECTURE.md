# Architecture

areteloop is a Claude Code plugin with four kinds of parts, each with one job.

| Part | Files | Job |
|---|---|---|
| Skills | `skills/*/SKILL.md`, `references/procedure.md` | Entry points. Parse arguments, prepare the run, start the workflow, store the result. |
| Workflow | `workflows/loop.js` | All orchestration: phase order, iteration, branching, quality gate, termination. |
| Agents | `agents/*.md` | One role each, with its own tools and model, returning schema-validated output. |
| Scripts and hook | `scripts/state.mjs`, `scripts/hook.mjs`, `scripts/lib.mjs`, `hooks/hooks.json` | Deterministic run state, evidence capture, and a permission guard. |

There is no server, database, package dependency or network service.
The scripts need Node.js 20 or newer and git.

## Control flow

```
/areteloop:run "<requirement>"
  │
  ├─ preflight (state.mjs, injected into the skill)      repository facts
  ├─ prepare   (state.mjs)                               run id, run branch, args
  ├─ Workflow areteloop:loop (args) ─────────────────────────────────────────────┐
  │     Define ─ Plan ─ Baseline ─┐                                               │
  │                               ▼                                               │
  │     ┌──── Build (tasks or targeted fixes; parallel worktrees when independent)│
  │     │     Test ── fail ───────────────────────────────┐                       │
  │     │      │ pass                                     │                       │
  │     │     Review ── blocking finding ─────────────────┤                       │
  │     │      │ clean                                    │                       │
  │     │     Simplify (once) ─ re-Test ─ revert on regression                    │
  │     │      │                                          │                       │
  │     │     Judge ── FAIL ──────────────────────────────┤                       │
  │     │      │ PASS and every objective condition holds │                       │
  │     │      ▼                                          ▼                       │
  │     │     Ship                         gate failed: stop, or remediate ───────┘
  │     └──────────────────────────────── next iteration ◄┘
  │
  └─ finish (state.mjs)                                  result, report
```

Every arrow is a branch in `loop.js`.
No step depends on a model deciding what to do next.

## Data flow and context isolation

Agents never see the conversation.
Each `agent()` call gets a prompt built in code from the run context and only the artifacts its role needs:

| Role | Receives |
|---|---|
| definer | requirement, user clarifications, judge feedback after a requirements failure |
| planner | specification, judge feedback after an architecture failure |
| builder | its tasks, the acceptance criteria, non-goals, constraints, plan approach, check commands |
| tester | the check commands |
| reviewer | specification, plan, latest verification evidence; reads the diff itself |
| simplifier | acceptance criteria, non-blocking findings; reads the diff itself |
| judge | specification, plan, verification and baseline evidence, review findings; reads the diff itself |
| shipper | summary, criteria evidence, verification evidence, non-blocking notes |

Each output is validated against a JSON Schema in `loop.js`.
Every schema is extended with a `run` property whose `runId`, `phase` and `iteration` are JSON Schema constants, so each output identifies exactly where it came from.

## State

Run state lives in the target repository under `.areteloop/runs/<run id>/`, which `state.mjs` adds to `.git/info/exclude` (never to the user's `.gitignore`).

| File | Writer | Content |
|---|---|---|
| `run.json` | `state.mjs` | requirement, mode, limits, models, base and run branch, status, per-phase start, end and duration |
| `events.jsonl` | `hook.mjs` | every validated agent output, with role, phase, iteration, agent id and timestamp |
| `results.jsonl`, `result.json` | `state.mjs` | workflow results, latest last |
| `.areteloop/current` | `state.mjs` | the active run id, used by the guard |

All written content passes through secret redaction (`lib.mjs`).
Evidence never depends on an agent writing a file: the `PostToolUse` hook on `StructuredOutput` records it.

## Git model

- `prepare` refuses to start a code-changing run on a dirty working tree, and never stashes, resets or overwrites.
- A run creates `areteloop/<run id>` from the current HEAD and switches to it. All commits land there.
- Builders commit each task. The simplifier makes at most one `refactor:` commit, which is reverted with `git revert` if verification fails.
- Parallel lanes run in worktrees. Each builder first runs `git reset --keep <run head>` in its fresh worktree, commits there, and reports its branch. The workflow then merges lanes one at a time into the run branch with `git merge --no-ff`. A conflict aborts the merge and rebuilds that lane sequentially on the integrated code. Merged worktrees and their branches are removed.
- Nothing is pushed unless the mode is `pr`, the shipper does it, and the latest recorded judge verdict is PASS.

## Guard

`hook.mjs` acts only on tool calls whose `agent_type` starts with `areteloop:`.
The main session and other plugins are never affected.
It only denies; it never returns `allow`, so the user's permission rules and mode stay in charge.

- Every role: no force push, `reset --hard`, `clean -f`, `branch -D`, bulk checkout or restore, `stash`, history rewriting, `--amend`, tags, merges or releases through `gh`, package publishing, deployment tools, deleting the repository or home, `--no-verify`, or permission bypass flags.
- Read-only roles (definer, planner, tester, reviewer, judge): no Edit or Write tools, no git state changes, no file deletion or in-place edits, no dependency installs.
- Commits only on the run branch, never on the base or default branch.
- `git push` and `gh pr create` only by the shipper, in `pr` mode, after a recorded PASS, pushing the run branch by name.
- If the guard itself fails on an areteloop agent's call, it denies.

Shell command filtering is best-effort pattern matching.
Tool allowlists in the agent files are the primary control, and the user's own permission rules stay in force.
