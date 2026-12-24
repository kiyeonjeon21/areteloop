# Architecture

areteloop is a Claude Code plugin with four kinds of parts, each with one job.

| Part | Files | Job |
|---|---|---|
| Skills | `plugin/skills/*/SKILL.md`, `plugin/references/procedure.md` | Entry points. Hand the user's arguments to the state script, start the workflow, report its result. |
| Workflows | `plugin/workflows/loop.js`, `plugin/workflows/milestones.js` | All orchestration. `loop` runs one requirement through every phase and the gate; `milestones` splits a specification and runs `loop` once per milestone. |
| Agents | `plugin/agents/*.md` | Nine roles (the eight phase roles plus a read-only roadmapper), each with its own tools and model, returning schema-validated output, plus a recorder that returns pieces of reports unchanged. |
| Scripts and hook | `plugin/scripts/state.mjs`, `hook.mjs`, `guard.mjs`, `lib.mjs`, `awake.mjs`, `seed.mjs`, `plugin/hooks/hooks.json` | Deterministic run state, evidence and usage capture, a permission guard, the keep-awake watcher, and build output for parallel lanes. |

There is no server, database, package dependency or network service.
The scripts need Node.js 20 or newer and git.

## Two ways to run the same loop

The Codex plugin (`plugin/.codex-plugin/plugin.json`, `plugin/codex/`) is a way to start the second one: its skills only call `plugin/runner/cli.mjs`.

| | Claude Code plugin | Runner (`plugin/runner/`) |
|---|---|---|
| Orchestration | `plugin/workflows/*.js` in Claude Code's workflow runtime | the same scripts, loaded by `plugin/scripts/runtime.mjs` |
| Agents | plugin agents (`plugin/agents/*.md`) | the same instructions, sent to another tool's headless mode by an adapter (`plugin/runner/adapters/`) |
| Answer check | the runtime's schema validation, then `hook.mjs` `screenOutput` | `runtime.mjs` `validate`, then the same `screenOutput`, called directly |
| Evidence | `hook.mjs` `record` on `PostToolUse` | the same `record`, called by the runner |
| Guard | `guard.mjs` on every Bash, Edit and Write call | the tool's sandbox, then `plugin/runner/invariants.mjs` before and after every agent call, in every registered repository |
| Run state | `state.mjs` | `state.mjs` |

## Control flow

```
/areteloop:run "<requirement>"
  │
  ├─ preflight (state.mjs, injected into the skill)      repository facts
  ├─ prepare   (state.mjs, parses the raw arguments)     run id, run branch, stored args, keep-awake watcher
  ├─ Workflow areteloop:loop (args ref) ─────────────────────────────────────────┐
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
  │     Report: recorders return the final report;        ─────► hook records it and finalizes the run
  └─ the main session reports the compact result (no further command)
```

Every arrow is a branch in `loop.js`.
No step depends on a model deciding what to do next.

## Roadmaps

```
/areteloop:roadmap docs/SPEC.md          (bootstrap first if the directory has no commits)
  └─ Workflow areteloop:milestones
        Roadmap: roadmapper ─► milestones M1..Mn (validated in code)   [stop here without --auto]
        for each milestone, in order:
          workflow('areteloop:loop', { milestone, carriedChecks, ... })  ─► the full loop and gate
          record the milestone result ─► hook
          gate not passed ─► stop: milestone_failed
          --until this milestone, or a stop requested ─► stop: stopped_after_milestone
        Report ─► hook finalizes the run
```

All milestones share one run id and one run branch, so the guard's rules apply unchanged.
`/areteloop:stop --after-milestone` only sets `stopAfterMilestone` in `run.json`; the milestone record's stamp carries a `stopAfterMilestone` the hook accepts only when it matches, which is how the workflow, unable to read files, learns of the request at the milestone boundary.
Project-wide checks of passed milestones stay required in later ones.
A check with the same name or the same command (ignoring spacing, and counting `pnpm x`, `npm run x` and `yarn x` as one package script) as an earlier one runs once, under the earlier name, and the report lists the merge.
A check whose package script only runs other package scripts joined by `&&`, at least one of them a check too, is replaced by its parts, so no suite runs twice in a pass.
`state.mjs` hands the root `package.json` scripts to the workflow as `repo.scripts`, because a workflow cannot read files.
An open-ended request (`openEnded`) stops after the roadmap even with `--auto`, with the problems the roadmapper found by using the product; a resume answer given before any milestone is built makes the roadmapper rebuild the roadmap from that choice.
Every agent output inside a milestone is stamped with the milestone id, which resume uses to continue the interrupted milestone.

## Data flow and context isolation

Agents never see the conversation.
Each `agent()` call gets a prompt built in code from the run context and only the artifacts its role needs:

| Role | Receives |
|---|---|
| scoper | requirement, user clarifications (light path: specification, one-task plan and a size judgement in one call) |
| definer | requirement (for a milestone, also what users will notice when it ships), user clarifications, judge feedback after a requirements failure |
| planner | specification, judge feedback after an architecture failure |
| builder | its tasks, the acceptance criteria, non-goals, constraints, plan approach, check commands |
| tester | the check commands |
| reviewer | specification, plan, latest verification evidence, the plan's `readFirst` outputs to read; reads the diff itself |
| simplifier | acceptance criteria, non-blocking findings; reads the diff itself |
| judge | specification, plan, verification and baseline evidence, review findings, the plan's `readFirst` outputs to read; reads the diff itself |
| shipper | summary, criteria evidence, verification evidence, non-blocking notes |

Each output is validated against a JSON Schema in `loop.js`.
Every schema is extended with a `run` property whose `runId`, `phase` and `iteration` are JSON Schema constants, so each output identifies exactly where it came from.

## State

Run state lives in the target repository's git common directory, under `.git/areteloop/runs/<run id>/`.
It is shared by every worktree, can never be committed, and does not show up as a file change in the working tree or in Claude Code's changed-files view.
Only `.claude/worktrees/` and `.claude/scratch/` are added to `.git/info/exclude`; the user's `.gitignore` is never touched.

| File | Writer | Content |
|---|---|---|
| `run.json` | `state.mjs` | requirement, mode, limits, models, base and run branch, status, per-attempt start, end, duration and plugin version, and a pending stop request |
| `args.json` | `state.mjs` `prepare` | the full workflow args of the latest attempt, which `hook.mjs` puts into the Workflow call in place of the reference `{areteloopArgs: {runId, attempt}}` |
| `events.jsonl` | `hook.mjs` | every validated agent output, with role, phase, iteration, agent id and timestamp |
| `usage.jsonl` | `hook.mjs` on `SubagentStop`; `state.mjs` status for agents of ended attempts that have none (`backfilled`); `plugin/runner/run.mjs` for each agent call under the standalone runner | per agent: its role, phase, milestone, turns, input, output and cache tokens, and each Bash command with its duration, read from the agent's transcript; under the runner, also `model`: the model requested, its source (`role`, `run` or `default`) and the one the tool reported |
| `timings.jsonl` | `hook.mjs` on every areteloop agent's Bash `PreToolUse` and `PostToolUse` | when each agent's Bash calls started and ended, with its role (status shows a call still running); for the tester's calls, and whether it went on in the background; a test report whose durations are clearly shorter is refused |
| `seeds/<lane>.json` | `seed.mjs`, its own `PreToolUse` hook on a lane's `git reset --keep` | which `laneSeed` directories the lane got as a clone of the main checkout's, how long each took, and why others were left out; it also marks the lane as done |
| `results.jsonl`, `result.json` | `hook.mjs` via `state.mjs` `finalizeRun` | final results, latest last; `finish` writes them only as a fallback |
| `.git/areteloop/current` | `state.mjs` | the active run id, used by the guard |
| `.claude/scratch/areteloop-<run id>/` in the project | agents | the run's scratch directory for scripts, screenshots and logs, excluded from git through `.git/info/exclude`; its path is kept in `run.json`, and it is removed when the run ends, is stopped, or resumes |

All written content passes through secret redaction (`lib.mjs`).
Evidence never depends on an agent writing a file: the `PostToolUse` hook on `StructuredOutput` records it.
The workflow cannot write files, so its final report reaches disk the same way: `recorder` agents return it through schemas whose only valid value is the text they are given, and the hook records it and finalizes the run.
A report is larger than the schema auto mode allows from 2027-02-16 (4,096 characters), so it is recorded in pieces, one recorder each, running at the same time.
The hook keeps each piece in the run's `pieces/` until all of them are there, checks them against the digest that names them, and writes one event, the same as a report recorded whole.
If a piece is missing, nothing is recorded and the result says `recorded: false`.
A piece is redacted only as part of the whole, because its boundary may cut a secret in two: until then only the user can read it, and it is removed when the run ends, stops or resumes.
The main session therefore needs no command after the workflow ends. That matters because a skill's `allowed-tools` no longer apply in the later turn, so in the default permission mode such a command would ask for approval.

A run with repositories registered in `multiRepo` also records `stateVersion: 2`, `repos` (each repository's id, real path, real git common directory, access, visibility, remote and HEAD at the start) and `dependencies`, all in the primary repository's state directory.
A writable repository other than the primary also records its `baseSha`, `baseBranch` and `runBranch`, and holds one file of its own, `<its git common dir>/areteloop/participant.json`, naming the run and the primary. Nothing else is written into the other repositories, and a read-only one gets nothing.
Stopping the run or its end removes that file, and resume writes it again.
A read-only repository records a `snapshot` (HEAD, the files git shows as changed, and a digest of their content), and `confidentialTerms` holds the terms the configuration listed.
Each resume of such a run also records in `revalidated` where it found every run branch, the HEAD the hook compares later builders with, since the user may have committed to a run branch or reset it meanwhile, and a new snapshot of each read-only repository.
A run without `stateVersion` is a single-repository run, read as before; a newer state version is refused.

## Git model

- `prepare` refuses to start a code-changing run on a dirty working tree, and never stashes, resets or overwrites.
- A run creates `areteloop/<run id>` from the current HEAD and switches to it. All commits land there.
- Builders commit each task. The simplifier makes at most one `refactor:` commit, which is reverted with `git revert` if verification fails. Its `filesChanged` must equal `git diff --name-only <last tested commit> HEAD`, and its `commitSha` HEAD; the hook refuses anything else, because a documentation-only list skips the re-test. Across several writable repositories each changed repository gets its own simplifier call and commit, checked in that repository against the HEAD the tester reported there, and a regression reverts every one of them.
- Parallel lanes run in worktrees. Each builder first runs `git reset --keep <run head>` in its fresh worktree, commits there, and reports its branch. One builder call then applies the group's lanes in order to the run branch with `git cherry-pick <group base>..<lane branch>`, so the run branch stays linear, with no merge commits. A conflict aborts that cherry-pick and stops; the conflicting lane and any after it are rebuilt sequentially on the integrated code. Lanes run in parallel only when at least two are not `small`. Applied worktrees and their branches are removed.
  A plan of three or more tasks with dependencies between tasks that share only documentation goes back to the planner once with those links; its second answer stands. Each milestone's record and the status show its plan as "tasks N, lanes M", M being the most tasks that could be built at once.
  When a run ends, and before a resume starts, `state.mjs` removes the worktrees and `worktree-*` branches this run's workflows left behind (named after the workflow run ids in its history, or recorded by its builders); any other worktree is left alone.
- Nothing is pushed unless the mode is `pr`, the shipper does it, and the latest recorded judge verdict is PASS.
- With writable repositories besides the primary, `prepare` checks each (no uncommitted changes, on a branch, not held by another running run), then creates `areteloop/<run id>` in the primary and in each of them, removing the ones it made if a later one fails. Resume and later phases switch each back to its run branch. Builders run one per repository, in dependency order, and there are no worktree lanes; the simplifier is skipped. Each repository's branch is merged by the user.

## Guard

`plugin/scripts/guard.mjs`, run by `hook.mjs`, acts only on tool calls whose `agent_type` starts with `areteloop:`.
The main session and other plugins are never affected.
It only denies; it never returns `allow`, so the user's permission rules and mode stay in charge.

Each Bash command is parsed by a small quote-aware lexer into segments, splitting on `;`, `&&`, `||`, `|`, `&`, newlines, subshells, `$(...)` and backquotes, and skipping heredoc bodies.
Wrappers such as `env`, `command`, `xargs`, `timeout` and `nice` are resolved to the real program, `sh -c`, `bash -c` and `eval` are parsed recursively, and git global options such as `-C` and `-c` are skipped before reading the subcommand.
A program or git subcommand that comes from a variable is denied.

- Every role: no force push, `reset --hard`, `--soft` or `--merge`, `clean --force`, renaming, forcing or force-deleting branches (short flags count inside bundles such as `-Dq`), deleting any branch other than a `worktree-*` branch (a builder may force-delete one with `-D` only when `git cherry HEAD <branch>` shows every one of its commits on HEAD), branch switching, bulk checkout or restore, `stash` (except `stash list` and `stash show`), `rebase` and other history rewriting, `--amend` (except removing an agent attribution line from the run's newest, unpushed commit with nothing staged), `--no-verify`, tags, git config or remote changes, `git pull`, worktree force removal, privilege escalation, package publishing, deployment tools, deleting the repository, home or root, permission bypass flags, any access to the run state, writing areteloop's configuration (`areteloop.json`, `areteloop.local.json`), and Edit or Write inside `.git/`.
- `gh` is an allowlist: `auth status`, `pr view`, `pr list`, `pr status`, `pr diff`, `pr checks`, `repo view`, and the gated `pr create`.
- Read-only roles (definer, planner, tester, reviewer, judge, shipper): no Edit or Write tools, only read git subcommands (`status`, `diff`, `log`, `show`, `rev-parse` and similar), `git clone` of this repository into the run's scratch directory, `git restore -- <file>` of files that are currently modified, named one by one, and `mv` of new untracked files into the scratch directory (to undo what a command they ran wrote), no output redirection into files, no file-changing utilities (`rm`, `mv`, `cp`, `tee`, `dd`, `touch`, `sed -i`, `find -delete` and others), and no dependency changes. The one exception is the run's scratch directory: redirection, and those utilities when every file they write or remove is inside it (for `cp`, `install` and `rsync`, the destination).
- Every role: no `until`/`while` wait loop on `pgrep -f`, `pkill -f` or `ps | grep` with a plain pattern, which matches the waiting shell's own command line and never ends (`pgrep -x` and a `[p]attern` pass).
- Builders, the simplifier, the judge, the definer, the planner and the scoper: no command that runs a slow check (planned `slow`, kind `e2e`, or measured at a minute or more) as written, even inside `time`, `env`, `sh -c`, a pipe or a list such as `...; echo $?`. A narrower run with other arguments is allowed. The tester runs those. A builder or the simplifier may run a slow check that any plan in the run labelled `build`, unless it works in a parallel worktree lane; a command that also runs a slow test suite is still refused.
- Commits, merges and reverts only on the run branch or a `worktree-*` branch, never on the base or default branch, and never with `--git-dir` or `--work-tree`. With `git -C`, the branch is checked where it points; in a writable repository other than the primary, only on that repository's run branch.
- Every git command that changes something stays in the run's repository, or in a writable repository registered for the run that has its run branch.
  The guard collects every directory the command may `cd`, `pushd` or `env -C` into, in any order and inside subshells, `sh -c` and `env -S` too, then applies each `git -C`.
  No such place may be in any other repository (a place in no repository is harmless: git refuses to run there), and a commit must be on an allowed branch in each place. The attribution and amend checks run in the repository `git -C` names.
  A `cd` it cannot resolve (from a variable, `cd -`, `popd`), `--git-dir`, `--work-tree`, or an assignment to `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG_PARAMETERS` or `CDPATH` anywhere in the command is denied.
  Because it over-approximates, `cd ../other; cd -` style sequences can be refused even when they end in the right place.
- Every role: no `git -c` with a setting that runs a program or points git elsewhere (`alias.*`, `core.hooksPath`, `core.worktree`, `include.*`, `credential.*` and similar), no `--config-env`, and no `-c` setting from a variable.
  Reading another repository (`git -C ../other log`) is allowed.
- Builders and the simplifier edit with Edit or Write only inside the run's repository and its writable repositories, after resolving symbolic links.
- Publishing only by the shipper, in `pr` mode, when the latest recorded judge verdict is PASS and no builder or simplifier output was recorded after it. The push must be exactly `git push [-u] origin <run branch>`, and `gh pr create` must include `--draft`, may not target another repository, and must use the run branch as head.
- If a command cannot be parsed, or the guard itself fails, it denies.

The guard does not analyze code that a command runs: a test script or `node -e` snippet can still write files, in this repository or another.
Shell redirections and file utilities used by builders are not limited to the repository either.
Tool allowlists in the agent files are the primary control, the guard is the second, and the user's own permission rules stay in force.

With writable repositories besides the primary, `hook.mjs` also checks answers against git after the fact.
A builder names the repository it worked in (a schema constant); its HEAD and attribution are checked there, and its answer is refused when any other writable repository has a HEAD other than the one its last builder reported (or its base), or uncommitted changes.
The tester reports each writable repository's HEAD; a value that is not the real HEAD, or a clean tree claimed while one of them has uncommitted changes, is refused.
In any run with registered repositories, a builder's answer is also refused when the run's commits in its repository (base to HEAD) add a path to another registered repository: an absolute path anywhere, or a relative one outside documentation.
