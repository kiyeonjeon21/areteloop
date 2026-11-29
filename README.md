# areteloop

An autonomous software engineering loop for Claude Code, with an independent quality gate.

You give it a requirement.
It defines the work, plans it, builds it, tests it, has it reviewed, simplifies it, and asks an independent judge whether it is done.
It repeats targeted fixes until the gate passes or a stop condition is reached, and it ships only on a pass.

```
Define → Plan → Build → Test → Review → Simplify → Judge ─ PASS → Ship
                  ▲                                   │
                  └──────── targeted fixes ◄── FAIL ──┘
```

Status: v0.2.1, early.
It works end to end on small Node.js projects in our tests; see [What has been verified](#what-has-been-verified).

## Why another workflow plugin

Most agent workflows describe the loop to the model in prose and trust the model to follow it and to say when it is done.
areteloop puts the loop in code:

- **The loop is a native Claude Code workflow.** Phase order, iterations, branching, limits and termination are JavaScript in [`plugin/workflows/loop.js`](plugin/workflows/loop.js), not instructions.
- **The gate is computed from evidence.** Required checks must pass by exit code, blocking review findings must be resolved, every required acceptance criterion must be met, and the judge must say PASS. A judge's PASS cannot override a failing test, and a tester's "passed" with a non-zero exit code counts as failed.
- **Ship is locked twice.** The workflow reaches Ship only through the passing branch, and a hook denies `git push` and `gh pr create` unless the latest recorded verdict is PASS.
- **Evidence is recorded by a hook, not by the agents.** Every agent output is schema-validated and appended to the run's log by a plugin hook.
- **Roles are isolated.** Eight role agents with one job each, plus a recorder for the final report. The reviewer, judge and tester are read-only. No agent sees the conversation, only the artifacts its role needs.
- **It is safe by default.** It refuses to start on uncommitted changes, works on its own branch, never pushes unless asked, and never merges, force-pushes, releases or deploys.

## Install

Requires Claude Code 2.1.323+ with dynamic workflows enabled (on Pro, turn on "Dynamic workflows" in `/config`), Node.js 20+, and git.

```
/plugin marketplace add kiyeonjeon21/areteloop
/plugin install areteloop@areteloop
```

Then `/reload-plugins` or start a new session.
No files are copied into your projects and no setup is needed.

## Use

```
/areteloop:run "Add a --json flag to the export command"
```

| Command | Purpose |
|---|---|
| `/areteloop:run "<requirement>"` | Full loop. `--mode plan` stops after planning; `--mode pr` opens a draft pull request after PASS. |
| `/areteloop:roadmap <spec file \| requirement>` | Split larger work into milestones and build them in order, each behind its own gate. |
| `/areteloop:define`, `/areteloop:plan` | Specification, or specification and plan, without changing code. |
| `/areteloop:build` | Implement the latest plan. |
| `/areteloop:test`, `/areteloop:review` | Verification report, or independent review, of the current branch. |
| `/areteloop:simplify` | Simplify the branch's changes, re-verify, revert on regression. |
| `/areteloop:ship` | Test, review and judge, then prepare or open a draft PR only on PASS. |
| `/areteloop:status`, `/areteloop:resume` | Run report; continue a stopped run from its evidence. |

You can also just ask in your own words, as long as you mention areteloop:

```
areteloop로 export 명령에 --json 플래그 추가해줘
use areteloop to build a small todo CLI
areteloop 상태 보여줘
```

Claude then starts `run`, `roadmap`, `resume` or `status` by itself, says in one line what it starts, and passes only the flags your words call for (a plan only, a pull request, or `--auto`).
Requests that do not mention areteloop never start it, and the step-by-step commands (`define` to `ship`) still need the slash command.

The default mode, `local`, commits on a new branch `areteloop/<run id>` and pushes nothing.
Run state and evidence are kept in your repository's git directory (`.git/areteloop/`), so they never appear as changes in your working tree.

See [docs/USAGE.md](docs/USAGE.md) for flags, configuration, permissions, headless use and termination reasons.

### New projects and larger work

Write what you want in a specification file, then let areteloop split it into milestones:

```
mkdir wordstat && cd wordstat            # with docs/SPEC.md written
/areteloop:roadmap docs/SPEC.md          # offers the first commit, then lists milestones and stops
/areteloop:resume                        # builds M1, M2, ... in order
```

- In a directory without commits, areteloop offers to run `git init` and create the initial commit, after you confirm. It refuses if secrets or dependency folders would be committed.
- Every milestone runs the full loop and must pass its own quality gate before the next one starts. The first milestone that does not pass stops the roadmap; `/areteloop:resume` retries it.
- Project-wide checks (tests, lint, type checks, build) from earlier milestones stay required, so a later milestone cannot break an earlier one.
- All milestones share one branch. `--auto` builds without stopping after the list, and `--mode pr` opens one draft pull request after the last milestone.

## Configuration

Optional.
`~/.claude/areteloop.json` and `<repo>/.claude/areteloop.json` accept `mode`, `limits` and `models`; flags override both.

| Setting | Default |
|---|---|
| Max iterations | 5 |
| Max stalled iterations | 2 |
| Max agent invocations | 60 |
| Max parallel builders | 3 |
| Models | `fable`: definer, planner, judge. `opus`: builder, reviewer, simplifier. `sonnet`: tester, shipper. |

A model that returns nothing is retried on the agent default, then on your session model, and the report says so.

## How it works

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): parts, control flow, state, git model, guard.
- [docs/DESIGN.md](docs/DESIGN.md): the decisions and what was rejected.
- [docs/RESEARCH.md](docs/RESEARCH.md): the Claude Code facts the design relies on, with sources and experiments.

## What has been verified

With Claude Code 2.1.332 on macOS, 2026-11-29:

- Deterministic tests (`npm test`): every workflow scenario with mocked agents, where each mock output is validated against the real schema. Also the guard, the evidence recorder, redaction, and run state against throwaway git repositories.
- The same tests pass on Linux (Debian, aarch64) with Node.js 20 and git 2.39, the oldest supported Node.js.
- `claude plugin validate --strict plugin` and `claude plugin validate .claude-plugin/marketplace.json` pass, and the directory profile (`--profile directory`) reports nothing. The directory portal itself applies stricter rules; see Distribution.
- Marketplace add, install, details, update, disable, enable, uninstall and marketplace removal from a local clone, in an isolated Claude Code configuration.
- Installing from GitHub (`/plugin marketplace add kiyeonjeon21/areteloop`, then `/plugin install areteloop@areteloop`): the installed copy holds only the plugin, pinned to the pushed commit. That copy ran `/areteloop:plan` and stored its result, and uninstalling left the user configuration as it was.
- Installed from a local clone's root marketplace at local scope (not `--plugin-dir`), the plugin ran its workflow and agents and the hook recorded their outputs. Uninstalling left the user configuration as it was before.
- Real end-to-end runs on small Node.js sample projects:

| Run | Scenario | Outcome |
|---|---|---|
| 1 | `slugify` helper, local mode | Built, tests, review and simplify passed. The judge failed it for a commit trailer that the user's CLAUDE.md forbids, and the builder refused to rewrite history. Stopped with `build_failed`, nothing shipped. This led to the fixes in commit-convention handling. |
| 2 | Two independent helpers, `pr` mode, local bare `origin` | Two builders ran in parallel worktrees and were merged one at a time. All checks passed and the judge said PASS. The guard allowed the shipper to push the run branch. `gh pr create` failed because the remote is not GitHub. This exposed a status bug, now fixed (`pr_not_created`). |
| 3 | Requirement that needs an unreachable host | The definer detected it and stopped with `needs_clarification` before any change. |
| 4 | `/areteloop:resume` of run 3 in a new session, with answers | The spec was rebuilt from evidence with the answers, then planned, built and tested. The required live check failed with exit 1, and the builder could not fix it. Stopped with `build_failed`, nothing shipped. |
| 5 | `/areteloop:plan` from an installed copy | Define and plan ran from the installed plugin; no files changed. |
| 6 | Final run after the guard rewrite: installed copy, two independent helpers, `pr` mode, local bare `origin` | Parallel worktree lanes were merged. The simplifier made a real change, verification re-ran, and the judge said PASS. The guard allowed only the exact run-branch push and denied no legitimate command. Ended `ready (pr_not_created)` because the remote is not GitHub. No commit carried a co-author trailer. |

| 7 | Interactive session (tmux) in auto mode, `/areteloop:plan` | The skill, the background workflow with its progress bar, and the final report worked. Claude Code's changed-files view showed every write to `.areteloop/`, which led to moving run state into `.git/areteloop/`. |
| 8 | Interactive sessions (tmux) in the default permission mode: a full run, then plan runs | The full run passed the gate after its agents' commands were approved one by one. These runs found three problems, all fixed and verified in the last plan run: the skill's `cat` injection was blocked, the JSON heredocs were flagged as possible obfuscation, and the finish step asked for permission in a later turn. The last run asked only for its two agents' read commands. |

| 9 | Final headless run on the final code: `kebabCase` helper, local mode | Passed the gate in one iteration for $1.52. The recorder's report was recorded and the hook finalized the run with no command from the main session. The commit had no co-author trailer and nothing was written to the working tree outside the change. |

| 10 | `pr` mode against a private GitHub repository | Passed the gate in one iteration for $1.59. The shipper pushed the run branch and opened a real draft pull request against `main`, whose body lists every acceptance criterion with its command and exit code. The single commit had no co-author trailer. |

| 11 | v0.2 roadmap on an empty directory with only `docs/SPEC.md`, interactive, auto mode | areteloop offered and created the initial commit, split the spec into three milestones, and stopped. `/areteloop:resume` built them. Two retries were needed, each exposing a design flaw that is now fixed: a first-milestone check that asserted a later feature was absent was carried forward, and the guard blocked `tee /dev/stderr`, after which testers substituted variants. The third resume passed all three milestones; the resulting CLI meets its specification and has 41 passing tests. |

| 12 | v0.2.1 conversational requests | Headless: a Korean request mentioning areteloop started `run` with `--mode plan`; a request without areteloop did not start it; status, roadmap (on an empty directory) and resume requests chose the right command. Interactive, default mode: Claude asked "Use skill areteloop:run?" first, and declining left nothing behind. Interactive, auto mode: one sentence ran the whole loop to a passing gate in about three minutes. |

Runs 1 to 4 used the plugin before the guard was hardened after an independent review; runs 6 to 10 used the hardened guard, and runs 9 and 10 used the final code.
Headless runs cost about $0.6 to $2.1 each, as reported by `claude -p`.

## Limitations

- A roadmap stops at the first milestone that fails its gate; it does not re-plan the remaining milestones. Fix the cause or the specification, then resume.
- The tester reports exit codes in its structured output. The plugin hook cannot cross-check them, because Claude Code's Bash tool result carries no exit code. The judge re-runs checks itself, and the tester must report a check it cannot run exactly as an error.

- In the default permission mode, every command an agent runs asks for your approval (a plan run asked twice, a full run about twenty times). The prompts come from the workflow and are labelled so; areteloop's own steps do not ask.
- Shell command filtering in the guard is pattern-based and best-effort. Agent tool allowlists and your own permission rules are the primary controls.
- Agents follow your permission mode, so in the default mode you approve their edits and commands. Use `acceptEdits` or auto mode, or allow your test commands, for an unattended run.
- No wall-clock timeout inside the workflow (the runtime offers none); limits are iterations, agent invocations and the token budget. Use an outer timeout for headless runs.
- Cost and token usage are not recorded per run, because the workflow runtime does not expose them. `claude -p --output-format json` reports the session total.
- End-to-end runs were on macOS; on Linux only the deterministic tests were run.

## Distribution

areteloop is distributed through this repository's own marketplace (see Install).
It is not in Anthropic's plugin directory: the directory accepts workflows, hooks and scripts only from Verified organizations, and areteloop depends on all three.

## Development

```sh
npm test                    # deterministic tests, no model calls
npm run check               # syntax check, tests, strict plugin and marketplace validation
claude --plugin-dir plugin  # use the working copy
```

See [CLAUDE.md](CLAUDE.md) for the development rules.

## License

[MIT](LICENSE)
