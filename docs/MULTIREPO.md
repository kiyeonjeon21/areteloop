# Work across several repositories

This is the design and roadmap for coordinating one requirement across several independent git repositories.
Today a run changes one repository; since M1 it can also read other repositories you register (USAGE.md, "Other repositories").
Each milestone below moves into the user documentation only when it is implemented and verified.

## Three topologies

areteloop must keep supporting three kinds of project:

1. One repository with one application or library.
2. A monorepo: many applications, packages or services under one git root.
3. Several independent git repositories taking part in one coordinated run.

Repository identity is the git boundary.
A monorepo is one repository, however many packages or workspace members it has, and it is never treated as several.
Only the third topology is new, and it is opt-in: repositories take part only when the user registers them.
`tests/topology.test.mjs` fixes the behavior of the first two, including every agent prompt of a single-repository run.

## What assumes one repository today

Everything derives from one value, `mainRoot(cwd)` in `plugin/scripts/lib.mjs`.

| Area | Assumption |
|---|---|
| Identity | The state directory, the `current` pointer, the project configuration, the scratch directory and the worktrees directory all derive from `mainRoot(cwd)`. |
| State | `run.json` holds one `repo` (`root`, `baseSha`, `baseBranch`, `runBranch`). There is no state schema version and no lock; `prepare` repoints `current` without checking for another run. |
| Preparation | `git switch -c` runs before `run.json` is written, and nothing is rolled back on a later failure. |
| Workflows | `loop.js` and `milestones.js` take one `repo`. Every prompt starts with one "Repository root" line. Schemas carry one `headSha`, one `workingTreeClean`, one `branch`, one `prUrl`; task `files`, review `file` and judge `files` have no repository. |
| Checks | A check is identified by its name or command text, and runs "from the repository root". Script expansion reads one `package.json`. |
| Evidence | `events.jsonl` and `timings.jsonl` record no repository. `screenTree` checks the main working tree; the last tester's `headSha` is one commit for the whole run. |
| Guard | It judged every command by the hook's `cwd`. Fixed in M0 for git commands and Edit tools: see "The guard follows the directory a git command runs in" in `DESIGN.md`. |
| Publishing | One remote named `origin`, one run branch; `gh -R` is refused. |
| Runner | No repository option; every adapter call runs in the root; `runner/invariants.mjs` snapshots one repository. |

## What Claude Code allows

Recorded in `RESEARCH.md` under "Learned while auditing for several repositories".

- A workflow agent starts in the session's directory, and `agent()` has no working-directory option.
- A subagent's `cd` does not carry over between Bash calls, and the hook's `cwd` is always the session's directory. Work in another repository happens inside one command: `cd <repo> && ...`, `git -C <repo> ...`, or absolute paths.
- Claude Code asks for approval before `cd <dir> && git ...`, because the target's git hooks or configuration could run. A headless run refuses it. Multi-repository runs therefore use `git -C <repo>`, and users allow it in their permission rules.
- Read and Write by absolute path are not limited to the working directories when the tools are allowed; the guard limits builders to the run's repositories.

So each agent call has one target repository, named in its prompt, and the guard and the recorder decide where a command runs from the command text.
Prompt separation is not an isolation boundary: an agent can read any repository the session can.

## Decisions

1. **One coordinated scope.** A single-repository run keeps today's state, arguments and prompts exactly. A multi-repository run adds `stateVersion: 2`, `repos` and `dependencies` to `run.json`, with the primary repository still in `repo`. A run without `stateVersion` is read with today's meaning; a newer version than the plugin knows is refused.
2. **Configuration.** A `multiRepo` key in `areteloop.json`, and machine-specific paths in a new `.claude/areteloop.local.json` that is excluded from git. Precedence: user file, project file, local file, flags. Access defaults to `read-only` and visibility to `unknown`, which is treated as public. Write access to a repository other than the primary counts only from the local file: a committed project file cannot grant itself write access to its neighbors. (The plan also allowed the user file and a flag; the user file cannot hold `multiRepo` at all, and no flag was added.) There is no discovery of sibling repositories.
3. **State ownership.** Coordinated state and all evidence live in the primary repository's `<git common dir>/areteloop/`. A participating repository gets only a lock and a marker naming the coordinating run, inside its own `.git`, never the requirement or evidence. As built (M3), the marker is the lock: a repository whose marker names another run that is still `running`, or that has a running run of its own, is refused, and a run that ended or was stopped holds nothing. Since M5, stopping or ending a run also removes its markers. All repositories are checked before any branch is made, and branches made before a failure are removed again. Two runs started at the same instant could both pass the check; areteloop does not use an exclusive file lock.
4. **Execution.** Each writable repository gets its own `areteloop/<run id>` branch; read-only repositories get no branch. Repositories are worked on one at a time, in dependency order. Parallel worktree lanes are off in multi-repository runs until milestone M7.
5. **Guard and after-the-fact checks.** The guard resolves each git command's target from the command (done in M0) and, in a multi-repository run, allows changes only in registered read-write repositories. Because scripts can still write anywhere, the hook also compares every registered repository's HEAD, branches and status with the recorded state at each agent's answer, and refuses the answer when a repository other than the agent's target changed. The runner's `invariants.mjs` does the same for other coding tools.
6. **Evidence and gate.** As built (M3), a check of another repository names it in its own command, `cd <root> && <command>`, so `npm test` in two repositories is two different commands and check identity needed no change. As built (M4), an integration check lists the repositories it runs together in `covers` instead of a `scope` field, and must run in the repository that uses the others. Test evidence records each repository's HEAD and cleanliness; integration evidence is bound to the HEADs of every repository it covers and is invalid when any of them moves. The global gate adds to today's gate: every repository's required checks pass, the integration checks pass, current HEADs equal the verified ones, no unauthorized change, and the disclosure check passes. A plan with several repositories and no integration check cannot pass.
7. **Public and private.** A deterministic check refuses commit messages and added lines bound for a public or unknown repository that contain a private repository's id, name, path, remote URL or configured confidential terms. The planner writes generic requirements for public repositories, and the reviewer reports disclosure findings as blocking. Secret patterns alone are not enough, and none of this is a guarantee.
8. **Publishing.** Multi-repository runs refuse `--mode pr` and end with local commits and verification. Coordinated publishing is milestone M7, if ever.
9. **Backends.** `state.mjs capabilities` reports what each execution path supports. The standalone runner refused a `multiRepo` configuration until it supported it (M6), instead of ignoring it. As built, it starts a builder in the repository it works in, opens the tool's sandbox to that repository (Codex `-C`), and compares every registered repository before and after each agent call.

## Roadmap

Each milestone is its own issue and pull requests, with mutation checks, a real run on throwaway repositories, and a release after approval.

- **M0. Baseline, experiments, guard boundary.** The topology tests and prompt snapshot, the experiments above, this document, and the guard fix.
- **M1. Registry and read-only dependencies.** Configuration, canonical identity (real paths, shared git directories, symbolic links, nested repositories, linked worktrees), conflict refusal, `preflight` and `status` output, `capabilities`. Read-only repositories can be read by agents and are never changed or branched. The primary stays the only writable repository. Implemented: `tests/multirepo.test.mjs`.
- **M2. Coordinated state and planning.** `run.json` version 2, markers, locks, preflight of every repository with rollback, plan schema with task and check repositories and contracts, deterministic validation (unregistered repositories, writes to read-only ones, dependency cycles). `--mode plan` works across repositories. Done so far: every task names its repository (only with registered repositories), and a plan that changes a read-only repository stops with `read_only_repository` before any build. Markers, preflight and rollback came with M3; contracts are not planned yet.
- **M3. Controlled changes.** A branch per writable repository, builders one repository at a time, the guard's repository rules, the after-the-fact comparison, per-repository screens for HEAD, tree, simplification and attribution. Implemented: `tests/writable.test.mjs`.
  - Write access from the local file; a run branch and a marker in each writable repository, after every one is checked, with rollback; resume and later phases switch them back.
  - Builders per repository in dependency order, by absolute path and `git -C`; no worktree lanes. The guard allows `git -C <repo> commit` when every place it may name is writable for the run, and only on that repository's run branch.
  - After each builder, the hook refuses its report when another writable repository has new commits or uncommitted changes. Builder HEAD and attribution screens run in the builder's repository.
  - The tester reports every writable repository's HEAD, checked against git; the gate requires each changed repository to be tested at its current HEAD by a required check that runs in it. A plan without such a check goes back to the planner once.
  - Fixes go to the repository of the failing check, finding or required fix (findings and fixes name it).
  - The simplifier across several writable repositories and the reviewer and judge tree screen covering every writable repository came with M6 (below).
- **M4. Integration checks and the global gate.** Scoped checks and evidence, scoped check identity everywhere checks are matched, the extended gate, and a scenario where every repository's tests pass while integration fails. Local dependency overrides must not be committed; unpublished upstream changes are reported as local integration only. Implemented: `tests/writable.test.mjs`.
  - Checks list the repositories they run together in `covers`. A changed repository and a changed one it uses need a required check covering both that runs in the one that uses the other; changed repositories without a declared dependency need one covering two of them. The plan goes back to the planner once, and the gate checks the rule again against what changed.
  - An integration check is never pre-existing, counts only while the unchanged repositories it covers are where it ran, and its fix goes to each covered repository, a repository others use first. `covers` is carried with checks across milestones.
  - The hook refuses a builder's answer when the run's commits add a path to another registered repository. The report's `localIntegration` names repositories verified only against another's unmerged run branch.
  - Not done: proving that an integration check used the other repository's local code. The planner is told to make the check assert it; areteloop does not detect it per ecosystem.
- **M5. Resume, roadmaps, stop and status.** Revalidation before resume (missing repositories, moved HEADs, missing branches, stale locks), invalidating only affected evidence, roadmap milestones naming their repositories, one budget for the whole run, status per repository. Implemented: `tests/recovery.test.mjs`.
  - Resume and later phases refuse, before any change, a repository that is gone, a missing run branch (the primary's too), uncommitted changes in a writable repository (also on its run branch), or another running run; `/areteloop:status` lists the same problems.
  - Otherwise each run branch is taken as it is: commits added outside the run are kept and verified with the run's changes; a reset or rewritten branch loses the tasks whose commits are gone and, in a roadmap, the first passed milestone that lost one and every milestone after it. A read-only repository that moved is reported. Resume records where it found each branch (`run.revalidated`), and the hook compares later builders with that.
  - A marker left by a run that is no longer running is replaced and reported. Stop and the end of a run remove the run's markers and keep its branches and commits.
  - With other writable repositories, each roadmap milestone lists the repositories it changes. Time and token limits already counted the whole run.
  - Status shows, per repository, whether the latest test pass ran with its run branch as it is now, and `--json` carries the same.
- **M6. Hardening, runner and real runs.** Disclosure checks and adversarial guard tests, runner support, and three recorded real runs on synthetic repositories: library and application both writable, a read-only upstream where a needed upstream change is reported as blocked, and a failure followed by resume. User documentation. Hardening is implemented: `tests/hardening.test.mjs`.
  - The guard follows `find -exec`, `xargs` (its input is unknown), `parallel`, `watch`, `flock` and more wrappers in every run, and in a run with registered repositories refuses shell commands that name a file to write in a read-only or unregistered repository.
  - Read-only repositories are snapshotted at the start and at each resume; the hook refuses a builder's or simplifier's answer, and a judge's PASS, while one differs. The reviewer and judge tree screen covers every writable repository, and they may undo their changes there by name.
  - Disclosure (decision 7): the guard refuses a commit to a public or unknown repository whose message or added lines name a private or internal repository of the run, or a `confidentialTerms` entry; the hook checks every commit of the run afterwards. Agents are told that reviewers report such content as a blocking security finding.
  - Runner: a builder runs in its repository (`codex exec -C`, `opencode --dir`, `claude` with `--add-dir` for the others), the tester and judge may write output in the other writable repositories, and `plugin/runner/invariants.mjs` compares every registered repository around each call: tested in `tests/runner.test.mjs`.
  - A real runner run with Codex across a private application, a public writable library and a read-only repository passed its gate (run 50 in RESEARCH.md), after two runs found that a check was counted as running wherever its command mentioned a path; the workflow now follows a check's `cd`s.
  - The three recorded runs through the plugin (runs 51 to 53 in RESEARCH.md): library and application both writable, passed; a read-only upstream that needed a change, stopped with `read_only_repository` before any build; a session killed after the library's commit, then resumed, passed without rebuilding the library.
  - The simplifier across several writable repositories: one call per changed repository in dependency order, one re-test, and on a regression every simplification reverted, the last first; the hook checks each in the repository it names.
- **M7. Optional.** Parallel work across repositories and coordinated publishing, only after M6 has held up in real use.

## Not planned

A required parent repository, monorepo conversion, required submodules, a server or database, a separate agent framework, unrestricted cross-repository shell access, discovery of local repositories, implicit write access, automatic publishing across repositories, and any claim that commits across repositories are atomic.
