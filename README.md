# areteloop

An autonomous software engineering loop for Claude Code, with an independent quality gate.

You give it a requirement.
It defines the work, plans it, builds it, tests it, has it reviewed, simplifies it, and asks an independent judge whether it is done.
It repeats targeted fixes until the gate passes or a stop condition is reached, and it ships only on a pass.
Larger work, including a new project from a specification, is split into milestones that each pass the same gate.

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

- **The loop is a native Claude Code workflow.** Phase order, iterations, branching, limits and termination are JavaScript in [`plugin/workflows/loop.js`](plugin/workflows/loop.js), not instructions. Roadmaps run that same loop once per milestone from [`plugin/workflows/milestones.js`](plugin/workflows/milestones.js).
- **The gate is computed from evidence.** Required checks must pass by exit code, blocking review findings must be resolved, every required acceptance criterion must be met, every change the specification says users will notice must be seen by the judge to be true, and the judge must say PASS. A judge's PASS cannot override a failing test, and a tester's "passed" with a non-zero exit code counts as failed.
- **Ship is locked twice.** The workflow reaches Ship only through the passing branch, and a hook denies `git push` and `gh pr create` unless the latest recorded verdict is PASS and no code changed after it.
- **Evidence is recorded by a hook, not by the agents.** Every agent output is schema-validated and appended to the run's log by a plugin hook.
- **Small work takes a light path.** When a requirement is one small task, a scoper writes the specification and plan in one call, one builder does the work, and simplify is skipped. Review, the judge and every gate condition stay the same. `--light` and `--full` choose the path yourself.
- **Roles are isolated.** Ten role agents with one job each (definer, planner, builder, tester, reviewer, simplifier, judge, shipper, roadmapper, and the light path's scoper), plus a recorder for reports. Only the builder and simplifier can change code. No agent sees the conversation, only the artifacts its role needs.
- **It is safe by default.** It refuses to start on uncommitted changes, works on its own branch, never pushes unless asked, and never merges, force-pushes, releases or deploys.

## Install

Requires Claude Code 2.1.323+ with dynamic workflows enabled (on Pro, turn on "Dynamic workflows" in `/config`), Node.js 20+, and git.

```
/plugin marketplace add kiyeonjeon21/areteloop
/plugin install areteloop@areteloop
```

Then `/reload-plugins` or start a new session.
No files are copied into your projects and no setup is needed.

To upgrade later:

```sh
claude plugin marketplace update areteloop
claude plugin update areteloop@areteloop
```

### In Codex

Requires the Codex CLI, signed in, Node.js 20+, and git.

```sh
codex plugin marketplace add kiyeonjeon21/areteloop
codex plugin add areteloop@areteloop
```

In a new Codex session, ask for it ("use areteloop to add a --json flag") or pick one of its skills with `$`: `run`, `roadmap`, `resume`, `status` or `stop`.
Codex asks you to approve starting the run outside its sandbox, because every step gets a Codex session and a sandbox of its own.
The run then goes on in the background, also when you close Codex.
See [In Codex](docs/USAGE.md#in-codex) for what differs from Claude Code.

## Use

Ask in your own words, as long as you mention areteloop:

```
areteloop로 export 명령에 --json 플래그 추가해줘
use areteloop to build a small todo CLI
areteloop 상태 보여줘
```

Claude starts `run`, `roadmap`, `resume`, `status` or `stop` by itself, says in one line what it starts, and passes only the flags your words call for (a plan only, a pull request, or building without stopping).
Requests that do not mention areteloop never start it.

The slash commands work too:

| Command | Purpose |
|---|---|
| `/areteloop:run "<requirement>"` | Full loop. `--mode plan` stops after planning; `--mode pr` opens a draft pull request after PASS. |
| `/areteloop:roadmap <spec file \| requirement>` | Split larger work into milestones and build them in order, each behind its own gate. |
| `/areteloop:resume [answers]` | Continue a stopped run or roadmap from its evidence, or build a plan-only run. |
| `/areteloop:status` | Report of the active or latest run. |
| `/areteloop:stop` | Mark a run stopped after its workflow was cancelled or the session ended, and remove its leftover worktrees. `--after-milestone` lets a running roadmap finish the milestone in progress and stop there. |
| `/areteloop:define`, `/areteloop:plan` | Specification, or specification and plan, without changing code. |
| `/areteloop:build` | Implement the latest plan. |
| `/areteloop:test`, `/areteloop:review` | Verification report, or independent review, of the current branch. |
| `/areteloop:simplify` | Simplify the branch's changes, re-verify, revert on regression. |
| `/areteloop:ship` | Test, review and judge, then prepare or open a draft pull request only on PASS. |

The step-by-step commands from `define` to `ship` only start from their slash command, never from conversation.

The default mode, `local`, commits on a new branch `areteloop/<run id>` and pushes nothing.
Run state and evidence are kept in your repository's git directory (`.git/areteloop/`), so they never appear as changes in your working tree.

See [docs/USAGE.md](docs/USAGE.md) for flags, configuration, permissions, headless use and termination reasons.

### New projects and larger work

Write what you want in a specification file (in the repository, or outside it, such as a Claude Code plan), then let areteloop split it into milestones:

```
mkdir wordstat && cd wordstat            # with docs/SPEC.md written
/areteloop:roadmap docs/SPEC.md          # offers the first commit, then lists milestones and stops
/areteloop:resume                        # builds M1, M2, ... in order
```

- In a directory without commits, areteloop offers to run `git init` and create the initial commit, after you confirm. It refuses if secrets or dependency folders would be committed.
- Every milestone runs the full loop and must pass its own quality gate before the next one starts. The first milestone that does not pass stops the roadmap; `/areteloop:resume` retries it.
- Project-wide checks (tests, lint, type checks, build) from earlier milestones stay required, so a later milestone cannot break an earlier one.
- All milestones share one branch. `--auto` builds without stopping after the list, `--until M3` stops after milestone M3, and `--mode pr` opens one draft pull request after the last milestone.

### Choosing how to start

areteloop has its own stopping points for reviewing a plan, so you do not need Claude Code's plan mode to run it.

| Your situation | Start with |
|---|---|
| Small, clear change | `/areteloop:run "<requirement>"`. Small work takes the light path on its own. |
| You want to see the plan before any code changes | `/areteloop:plan "<requirement>"`, then `/areteloop:resume` to build that plan. |
| Larger work | `/areteloop:roadmap <spec>` without `--auto`. Review the milestones, then `/areteloop:resume`. |
| You are not sure yet what to build | Shape it in plan mode first, then hand the plan to areteloop (below). |

When the requirement itself still needs shaping, use plan mode for the conversation and areteloop for the work:

1. Turn on plan mode and work out the requirement with Claude. The plan is saved under `~/.claude/plans/`.
2. Turn plan mode off.
3. Run `/areteloop:roadmap ~/.claude/plans/<plan>.md`. A file outside the repository is copied into the run's evidence, so resumes do not need the original.

Do not start areteloop while plan mode is on.
A run writes its state and creates a branch before the workflow starts, and plan mode allows only read-only actions.
This combination has not been tested.

## Configuration

Optional.
`~/.claude/areteloop.json` and `<repo>/.claude/areteloop.json` accept `mode`, `limits`, `models`, `path` and `allowCoAuthorTrailer`; flags override both.
`<repo>/.claude/areteloop.json` and the untracked `<repo>/.claude/areteloop.local.json` also accept `multiRepo`, which registers other repositories a run may read or, with write access granted in the local file, change on their own run branches ([Other repositories](docs/USAGE.md#other-repositories)).
`laneSeed` names build output, such as `["target"]`, that parallel builders start with instead of compiling every dependency again ([details](docs/USAGE.md#configuration)).
`notifyCommand`, a command run when a run ends or stops, is read only from `~/.claude/areteloop.json`.

| Setting | Default |
|---|---|
| Max iterations per run or milestone | 5 |
| Max stalled iterations | 2 |
| Max agent invocations per run or milestone | 60 |
| Max parallel builders | 3 |
| Max milestones per roadmap | 8 |
| Time and token limits for a whole run (`--max-minutes`; `--max-tokens` for output, `--max-work-tokens` and `--max-total-tokens` with input) | none |
| Path for single runs (`--light`, `--full`, or `path` in the configuration) | `auto` |
| Models | `fable`: definer, planner, judge, roadmapper. `opus`: builder, reviewer, simplifier. `sonnet`: scoper, tester, shipper. |
| Agent attribution in agents' commits (AI `Co-Authored-By`, `Claude-Session`, "Generated with Claude Code") | refused (`allowCoAuthorTrailer: true` allows it) |

A model that returns nothing is retried on the agent default, then on your session model, and the report says so.

## How it works

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): parts, control flow, roadmaps, state, git model, guard.
- [docs/DESIGN.md](docs/DESIGN.md): the decisions and what was rejected.
- [docs/RESEARCH.md](docs/RESEARCH.md): the Claude Code facts the design relies on, with sources and experiments.

## What has been verified

With Claude Code 2.1.332 to 2.1.358 on macOS, between 2026-11-29 and 2026-12-24:

- Deterministic tests (`npm test`, 547 tests): every workflow and roadmap scenario with mocked agents, where each mock output is validated against the real schema. Also the guard, the evidence recorder, redaction, bootstrap and run state against throwaway git repositories.
- The tests of 0.8.1 passed on Linux (Debian, aarch64) with Node.js 20 and git 2.39, the oldest supported Node.js. Those of 0.9.0 to 0.20.0 were not run on Linux: Docker was unavailable.
- `claude plugin validate --strict plugin` and `claude plugin validate .claude-plugin/marketplace.json` pass, and the directory profile (`--profile directory`) reports nothing. The directory portal itself applies stricter rules; see Distribution.
- Marketplace add, install, details, update, disable, enable, uninstall and marketplace removal, in an isolated Claude Code configuration.
- Installing from GitHub with the commands above: the installed copy holds only the plugin, at the released version. An installed copy ran its workflow and agents, the hook recorded their outputs, and uninstalling left the user configuration as it was.
- Real end-to-end runs on small Node.js sample projects:

| Run | Version | Scenario | Outcome |
|---|---|---|---|
| 1 | 0.1.0 dev | `slugify` helper, local mode | Built, tests, review and simplify passed. The judge failed it for a commit trailer that the user's CLAUDE.md forbids, and the builder refused to rewrite history. Stopped with `build_failed`, nothing shipped. This led to the fixes in commit-convention handling. |
| 2 | 0.1.0 dev | Two independent helpers, `pr` mode, local bare `origin` | Two builders ran in parallel worktrees and were merged one at a time. All checks passed and the judge said PASS. The guard allowed the shipper to push the run branch. `gh pr create` failed because the remote is not GitHub. This exposed a status bug, now fixed (`pr_not_created`). |
| 3 | 0.1.0 dev | Requirement that needs an unreachable host | The definer detected it and stopped with `needs_clarification` before any change. |
| 4 | 0.1.0 dev | `/areteloop:resume` of run 3 in a new session, with answers | The spec was rebuilt from evidence with the answers, then planned, built and tested. The required live check failed with exit 1, and the builder could not fix it. Stopped with `build_failed`, nothing shipped. |
| 5 | 0.1.0 dev | `/areteloop:plan` from an installed copy | Define and plan ran from the installed plugin; no files changed. |
| 6 | 0.1.0 dev | After the guard rewrite: installed copy, two independent helpers, `pr` mode, local bare `origin` | Parallel worktree lanes were merged. The simplifier made a real change, verification re-ran, and the judge said PASS. The guard allowed only the exact run-branch push and denied no legitimate command. Ended `ready (pr_not_created)` because the remote is not GitHub. |
| 7 | 0.1.0 dev | Interactive session in auto mode, `/areteloop:plan` | The skill, the background workflow with its progress bar, and the final report worked. Claude Code's changed-files view showed every write to the run state, which led to moving it into `.git/areteloop/`. |
| 8 | 0.1.0 dev | Interactive sessions in the default permission mode: a full run, then plan runs | The full run passed the gate after its agents' commands were approved one by one. These runs found three problems, all fixed: the skill's `cat` injection was blocked, the JSON heredocs were flagged as possible obfuscation, and the finish step asked for permission in a later turn. |
| 9 | 0.1.0 | `kebabCase` helper, local mode, headless | Passed the gate in one iteration for $1.52. The hook recorded the final report and finalized the run with no command from the main session. |
| 10 | 0.1.0 | `pr` mode against a private GitHub repository | Passed the gate in one iteration for $1.59. The shipper pushed the run branch and opened a real draft pull request against `main`, whose body lists every acceptance criterion with its command and exit code. |
| 11 | 0.2.0 dev | Roadmap on an empty directory with only `docs/SPEC.md`, interactive, auto mode | areteloop offered and created the initial commit, split the spec into three milestones, and stopped. `/areteloop:resume` built them. Two retries exposed design flaws that are now fixed: a first-milestone check asserting a later feature was absent was carried forward, and the guard blocked `tee /dev/stderr`, after which testers substituted variants. The third resume passed all three milestones; the resulting CLI meets its specification and has 41 passing tests. |
| 12 | 0.2.1 | Conversational requests | Headless: a Korean request mentioning areteloop started `run` with `--mode plan`; a request without areteloop did not start it; status, roadmap (on an empty directory) and resume requests chose the right command. Interactive, default mode: Claude asked "Use skill areteloop:run?" first, and declining left nothing behind. Interactive, auto mode: one sentence ran the whole loop to a passing gate in about three minutes. |
| 13 | 0.2.2 dev | Two independent helpers, local mode, headless in auto mode, `--plugin-dir` | `prepare` printed only the small args reference and the hook expanded it. Two builders ran in parallel worktrees, both lanes were merged, and the gate passed in one iteration in under five minutes ($1.89). No worktree or `worktree-*` branch was left, and none of the five commits had a co-author trailer; the builders never tried to add one, so the guard's refusal of such a commit was not exercised. |
| 14 | 0.3.0 dev | Roadmap from a two-item spec with `--auto --max-minutes 1`, headless | M1 started within the minute and passed. Before M2 the recorder answered that the run was within its time, the hook refused it (3 of 1 minutes used), the recorder answered again, and the run stopped with `budget_reached`, M2 pending. Status showed M1's cost: 2 minutes, 8 agent outputs, 17k output tokens ($1.45). |
| 15 | 0.3.0 dev | Open-ended request on a tiny web app with two planted problems, `--auto`, then `/areteloop:resume P2 only` | The roadmapper ran the server, used it with curl, listed four problems by impact (both planted ones first), and stopped despite `--auto` with nothing changed ($0.56). The resume rebuilt the roadmap as one milestone; the definer listed four user-visible changes, and the judge started the server and checked each with curl, recording commands and responses; the gate passed. Status: product code +57, tests +120 (68%) ($2.59). |
| 16 | 0.4.0 dev | `/areteloop:roadmap --init-commit ...` in a directory with only `git init`, headless | Created the empty first commit without asking and produced a four-milestone roadmap ($0.47). |
| 17 | 0.4.0 dev | A change probe next to the suite | The planner gave every check a time limit, the baseline ran only the suite, the probes ran after the build, and every tester Bash call passed its check's limit as the Bash timeout. Passed in one iteration ($1.81). |
| 18 | 0.4.0 dev | Two independent medium-sized modules | Both were built in parallel worktrees, one integration call merged both lanes, and no worktree was left. Passed in one iteration ($6.69). |
| 19 | 0.4.0 dev | Benchmark: three small requirements (add a duration parser, fix a CSV parser to RFC 4180, add LRU capacity to a store), one run each with 0.3.0 and with 0.4.0, graded with hidden tests | Every run of both versions passed every hidden test. All three 0.4.0 runs took the light path: mean cost $1.81 to $0.83 and mean time 253 s to 106 s, 7 agent calls instead of 9 to 12. One run per cell, so a small sample. The first 0.3.0 attempt exposed a bug, now fixed: through a symbolic link in the plugin path, the hook silently did nothing. |
| 20 | 0.5.0 dev | A small change on the light path, headless | The new `SubagentStop` hook recorded one usage line per agent (8 of 8). Status showed tokens by role: 9,080 output tokens measured, against the runtime's 8,774 before the recorder's own 905 ($0.74). |
| 21 | 0.5.0 dev | Two-milestone roadmap with `--auto --max-minutes 1` | No agent was spent on budget checks; the recorder ran only for the milestone record and the report. Past the minute every agent was refused once by the hook and answered `withinBudget: false`, and the roadmap stopped with `budget_reached` before M2 ($2.07). Prompts now carry the latest answer, so later agents need no refusal; that change is covered by tests only. |
| 22 | 0.5.0 dev | A change whose project has a 70-second end-to-end suite | The suite ran once, by the tester. The builder and judge never started it, so the guard had nothing to refuse. Status listed it under the commands that took the most time ($1.79). |
| 23 | 0.5.0 dev | Roadmap with `--auto` for template-generated taglines, in a project whose notes said template taglines had flopped | The roadmapper cited that note as the riskiest assumption and made M1 a sample generator with a checkpoint. M1 passed, and the run stopped with `needs_review`, showing the command to print the taglines and the question ($2.01). |
| 24 | 0.5.0 dev | `/areteloop:resume` with an answer to run 23's checkpoint (reword the template, drop the HTML page) | The roadmapper kept M1 first, added a rewording milestone, and dropped the HTML page. The rewording passed and stopped at its own checkpoint, since new copy also needs a person to read it ($2.18). |
| 25 | 0.6.0 dev | Two-milestone roadmap with `--auto --until M1`, in a project whose `check` script runs lint and tests and whose integration suite takes 320 s | The planner wrote assertive constraint checks (`test -z "$(git diff --name-only ...)"`), put a plain `git diff` and `git status` in `readFirst`, did not list `check` next to its parts, and marked the suite slow with a 600 s limit. M1 passed, and the roadmap stopped with `stopped_after_milestone`, M2 pending ($2.21, 17 min). It also exposed two gaps, now fixed: the tester reported 1 s for the 320 s suite, and the judge re-ran it as `time npm run ...; echo`, which the slow-check rule missed. |
| 26 | 0.6.0 dev | The same project with a 70 s suite, after those fixes | The hook timed each of the tester's Bash calls and measured the suite at 70 s; the tester reported 70, and the judge did not run the suite. Passed on the light path ($0.84, 186 s). |
| 27 | 0.6.0 | Expo app ("Tally" counters) from a two-item spec, checked on the web build at a phone-sized viewport with Playwright | The roadmapper made "the web build stands in for a phone" the riskiest assumption and checked it first. M1 first stopped with `build_failed`: zsh rejected a planned check's unquoted `--include=*.ts`, the tester called it a failing check and a builder could not fix it. Resuming with the answer "quote the patterns" passed M1 and M2; the judge exported and served the build, scripted Playwright and read its own screenshots ($9.89 over three attempts). This run led to #55 to #58. |
| 28 | 0.6.1 dev | The same app on the iOS simulator (Xcode 27.2, iOS 26.5, iPhone 17 Pro), with a Release build and Maestro flows | Both milestones passed ($10.09, 41 minutes). The first Release build took 205 seconds and passed under the evidence-based limit. Prebuild rewrote two `package.json` scripts; the gate caught the uncommitted change and a builder committed it. Builders could not run the planned Release build themselves (#64). In M1 the judge could not open its screenshots in a scratch directory outside the project; with the directory inside the project, in M2 it judged the screen from its own screenshots and a relaunch recording. |
| 29 | 0.6.1 dev | The same app on the Android emulator (Pixel 8 AVD, Android 16), with a release build and Maestro flows, run alongside row 28 | M1 passed and stopped at `--until M1` ($4.45, 25 minutes). The release build took 60 seconds and the Maestro flow 40; the judge checked all five user-visible changes on the running app. |
| 30 | 0.6.2 dev | Row 28's iOS app again, up to M1, with builders allowed to run the slow Release build (#64) | The planner labelled the build `kind: build` and the Maestro flow `e2e`. The builder built and installed the app (83 seconds, then 12 incrementally), checked its screen with a throwaway Maestro flow, and reported `done` instead of `partial`. M1 passed in 1 iteration instead of 2, in 18 minutes instead of 24 ($4.40 instead of $5.64). |
| 31 | 0.7.0 dev | The standalone runner (`runner/cli.mjs`): one requirement (add a flag to a small Node CLI) through Codex, OpenCode and Claude Code | All three passed the gate on the light path: Codex in 274 seconds, OpenCode with `google/gemini-3.6-flash` in 157, Claude with `sonnet` in 92; each commit was checked by hand. Two failures found on the way are fixed: Codex's sandbox kept `.git` read-only, so its first builder could not commit (`repeated_failure`), and the Claude adapter's builder added an AI co-author trailer, which the runner now stops. |
| 32 | 0.7.1 dev | A two-milestone roadmap on a small Node CLI (`--shout`, then an ASCII `--banner` whose look a person must judge) | The roadmapper put a checkpoint on the last milestone, M2. Both milestones passed, and the run stopped with `needs_review` before shipping (#71; $4.39, 11 minutes). `/areteloop:resume` without an answer ran the tester, reviewer and judge again on the same HEAD, then shipped: `ready`, `quality_gate_passed` ($1.20, 3 minutes). None of the three commits carried an attribution line (#76), and the working tree was clean after the judge (#72). |
| 33 | 0.8.0 dev | A two-milestone roadmap on a small Node CLI: two independent commands (`wc`, `freq`), then `help` | Both milestones passed ($4.83, 12 minutes). M1's planner made one small task and two medium ones; the two ran in parallel worktrees and were cherry-picked onto the run branch, which had 4 commits and no merge commit (#68), and status showed `tasks 3, lanes 2` (#74). M2 started on the commit M1 last tested and ran no baseline (#73). A watcher kept `caffeinate -i -w` running during the run and ended with it (#67). No commit carried an attribution line. |
| 34 | 0.8.1 dev | A full-path run on a small Node CLI with a 35-second integration test, with `/areteloop:status` sampled every 10 seconds (#87) | Passed in one iteration ($1.82, 5 minutes). Status named each agent's latest command as it worked, and showed `Running now: tester, npm run test:integration` while the slow test ran, at the baseline and again in the test pass. The judge passed on its first verdict, so the log line and the iteration numbers of a failed gate were not exercised. |
| 35 | 0.9.0 dev | An npm workspaces monorepo (`packages/strutil`, `packages/cli`): add `maxLength` to the library's `slugify` and `--max` to the CLI | Passed in one iteration ($2.46, about 6 minutes): one run, one branch, commits touching both packages. The new rule that keeps git changes in the run's repository refused nothing. |
| 36 | 0.9.0 dev | Two sibling repositories: `app` (private) registered with `textkit` (public, read-only), `--add-dir ../textkit`; the requirement needed textkit's `truncate` | Passed in one iteration ($2.42, 5 minutes). The app used `truncate` from textkit; textkit's HEAD, branches, status and file hashes were unchanged, and no state was written in it. Status listed both repositories. |
| 37 | 0.9.0 dev | The same pair, with a requirement that needs a change in textkit | The definer asked the user ($0.91), but one option it offered, making textkit writable in the shared configuration, was impossible. Prompts now say no setting makes another repository writable. Rerun: the plan put the task in textkit, and the run stopped with `read_only_repository` before any build, offering only possible next steps ($1.25). textkit was unchanged both times. |
| 38 | 0.9.0 dev | The pair again after review fixes: `title --max N` matching textkit's shortening | Passed in one iteration ($2.41, 5 minutes); textkit unchanged. The guard refused a judge's `git -C textkit tag` and its `cat` of `.claude/areteloop.json`, both only reads; both are fixed and covered by tests, not by another real run. |
| 39 | 0.10.0 dev | The same pair with textkit writable through `.claude/areteloop.local.json`: add `slugify` to textkit and `--slug` to the app's CLI | textkit's builder ran first, then the app's, each committing on its own `areteloop/<run id>` branch by absolute path and `git -C`, with no permission prompt and no guard denial. The run stopped with `build_failed` ($1.85, 4 minutes): the planner's `node -e` check broke its own quoting, and the builder rightly would not change it. A builder can now send such a check back to the planner (#93). |
| 40 | 0.10.0 dev | `/areteloop:resume` of run 39 with the corrected check | textkit was switched back to its run branch, both repositories were tested at their HEADs, and the judge passed: `ready`, `quality_gate_passed` ($1.29, 2 minutes). No guard denials. Its next step suggested `--mode pr`, which these runs refuse; it now lists each repository's branch to merge (#92). Neither fix was exercised by another real run. |
| 41 | 0.11.0 dev | The same pair, textkit writable: add `countWords` to textkit and `--count` to the app | The planner wrote an integration check covering both repositories that also asserted the app resolves textkit to the local checkout, with no revision. Passed in one iteration ($2.25, 5 minutes). The recorded result lacked `localIntegration`, and a builder's `git -C $T commit` was refused until it wrote the path out; both are fixed. |
| 42 | 0.11.0 dev | A fresh pair: an app that did not depend on textkit (read-only) asked to use textkit's `titleCase` with the same output | The definer stopped with `needs_clarification`: textkit's output differs ($0.81). Resumed accepting the difference: the builder declared `"textkit": "2.1.0"` and linked the local checkout only in the ignored `node_modules`; nothing with a local path was committed. Passed ($0.88). Its next step suggested `--mode pr`, which such runs refuse; fixed. |
| 43 | 0.11.0 dev | Run 41's pair with the final code: `initials` in textkit and `--initials` in the app | Integration checks planned, passed in one iteration ($2.30, 6 minutes); status showed "Verified only locally". No guard refusals. The recorder recorded the report on haiku without the fallback, after two answers that put the run stamp inside the report; the prompt now says it goes beside it, not verified by another run. |
| 44 | 0.12.0 dev | A two-milestone roadmap on run 41's pair, textkit writable: `slugify` with `--slug`, then `reverseWords` with `--reverse`, stopped after M1 with `--until M1` | The roadmap named the repositories of each milestone, and status showed them. M1 passed and the run stopped with `stopped_after_milestone` ($2.82, 6 minutes); textkit's marker was removed and its run branch kept. |
| 45 | 0.12.0 dev | A commit made by hand on textkit's run branch while run 44 was stopped, then `/areteloop:resume` | Status and resume reported the commit the run did not make, and that textkit was last tested at an older HEAD. M2 was built in both repositories with no hook or guard refusal, and the extra commit was tested, reviewed and judged with the run's changes: `ready`, `quality_gate_passed` ($2.60, 6 minutes). Before this release, such a commit made every later builder answer be refused, shown by a test; the reset (lost commit) path is covered by tests only. |
| 46 | 0.13.0 dev | Run 41's pair plus a read-only internal repository, textkit public, `confidentialTerms: ["Project Falcon"]`, and a requirement naming Project Falcon | Passed ($2.46, 6 minutes); neither textkit's commits nor its files named the app or the term, and the read-only repository was unchanged. The guard refused the library builder's first commit once, wrongly: it read the builder's own `grep` check as the message. Fixed. |
| 47 | 0.13.0 dev | Run 46 again with the fix | Passed ($2.71, 6 minutes) with no disclosure, read-only or tree refusal. |
| 48, 49 | 0.13.0 dev | The standalone runner with Codex across the same three repositories: `reverseWords` in textkit and `--reverse` in the app | Both stopped with `no_verification_command` before any build: the workflow counted a check as running in every repository whose path it mentioned, so the integration checks Codex wrote, right ones, were refused. It now follows a check's `cd`s. |
| 50 | 0.13.0 dev | Run 48 with the fix | Passed (48 minutes, 39 of them one definer call that hung before a retry answered in 90 seconds; the cause was not recorded, and the runner now prints why it retries). One correct commit per writable repository, no co-author trailer, the read-only repository unchanged. |
| 51 | 0.13.0 dev | The plugin, textkit writable, the same requirement | Passed ($2.81, 6.5 minutes). A judge's `git stash list` was refused; listing and showing stashes is now allowed. |
| 52 | 0.13.0 dev | textkit registered read-only, the same requirement | Stopped with `read_only_repository` before any build ($1.15); textkit stayed on `main`, and the report gave three ways on. |
| 53 | 0.13.0 dev | `countWords`; the session killed right after textkit's commit, then `/areteloop:resume` in a new session | The resume did not rebuild textkit, built the app and passed ($1.28); status showed two attempts. |
| 54 | 0.13.0 dev | `wordFrequency` with `--freq`, after the simplifier ran across repositories | Passed ($3.16, 7 minutes). The simplifier ran in textkit, then the app; both reported nothing worth changing. |
| 55 | 0.13.0 | areteloop on its own repository, from the installed plugin: fix a stale line in `docs/MULTIREPO.md` | Light path passed (3 minutes, 7 agent calls). A tester's `$(( $(date +%s) - S ))` was refused as a program from a variable; fixed. |
| 56 | 0.13.0 | The same: `--agent-timeout` for the standalone runner | Passed in two iterations (9.5 minutes). A tester left a check it ran out of its report and a builder was sent to fix it; a reviewer's and a judge's `S=<scratch>; cat > $S/x` were refused. Both fixed. |
| 57 | 0.13.0 | The same: end the agent's whole process group at the limit | Passed (13 minutes) with a regression found only by hand: Ctrl-C to the runner left the agent running. The report called a check flaky that never failed; fixed. |
| 58 | 0.13.0 | The same: stop every agent group when the runner gets a signal | Passed in two iterations (19 minutes); the regression was gone. Five of its mutations survived and were fixed by hand. |
| 59 | 0.14.1 | The same: count documentation apart in status (#107) | Light path passed (7 minutes, 7 agent calls). The hand check added a Change line for documentation-only changes. A judge's refusal led to a guard fix: heredocs hid commands the shell runs. |
| 60 | 0.14.2 | The same: `"keepAwake": "display"` (#111) | Light path passed in three iterations (15 minutes, 16 agent calls); the judge failed the first over wording. A judge's refused `caffeinate -w $SP` led to a guard fix: wrapper options hid the program they run. |
| 61 | 0.14.2 | The same: per-role models in the standalone runner (#102) | Full path passed in one iteration (28 minutes, 10 agent calls). The hand check fixed one reviewer nit in the docs; 12 of 14 mutations were caught, and the other two cannot change behavior. |
| 62 | 0.16.0 | areteloop on its own repository: the estimate and the remaining time in status (#127) | Light path passed in one iteration (about 11 minutes, 8 agent calls), with the test pass in stages. Two faults were found by hand and fixed before the merge. |
| 63 | 0.18.0 dev | The runner with `--detach` and Codex 0.177.3: a `--shout` flag on a small Node CLI | Returned at once; the run went on in the background and passed its gate on the light path (4 minutes, 8 agent outputs). The commit was checked by hand. |
| 64 | 0.18.0 dev | The same: a second run, stopped midway with `stop` | The runner and its Codex process were gone after 2 seconds, and the run was marked stopped. |
| 65 | 0.18.0 dev | The Codex plugin installed from GitHub, in an interactive Codex session: `$areteloop:run` with a `--times N` flag, Codex closed while the run worked, then `$areteloop:status` in a new session | A first try did not start: the runner took Codex's variables for its sandbox although the command was approved to run outside it; fixed. The second passed its gate in two iterations (7 minutes, 11 agent outputs), and its last step finished after Codex was closed. |
| 66 | 0.19.0 dev | A `sentences` function on a small Node library, headless | Light path passed in one iteration. The report was recorded in one piece, and each agent's start time was its own. |
| 67 | 0.19.0 dev | Two-milestone roadmap of a small CLI, headless | `claude -p` ended the session after its 10-minute limit for background work, during M1's judge. Resumed without that limit, it reviewed and judged M1 again and passed both milestones. Records of up to three pieces were put together, and the stored result equals the returned one. |
| 68 | 0.19.0 dev | A `longest` command in a project with a `verify-cli` skill and a `REVIEW.md`, headless | Light path passed. The scoper, builder, reviewer and judge read those files at the base commit, and the judge looked at the output on a terminal and through a pipe, as the skill asks. A small model got the first piece of the report wrong five times and a larger one recorded it; the form of the pieces was changed because of it. |
| 69 | 0.19.0 dev | Two-milestone roadmap in the same project, headless | Passed. Seven of eight pieces were right at the first submission, one at the third. In M1 the judge let two unrelated changes stay (extra tests, one README sentence): the gate passed in one iteration, and the report lists both with the reasons. |
| 70 | 0.20.0 dev | Commands for two separate programs in one Rust workspace, with `"laneSeed": ["target"]`, headless | Passed in one iteration ($7.20, 18 minutes). Two builders worked in parallel worktrees; each got a clone of `target/` in 0.1 seconds before its first step, and its first build with tests took under 2 seconds. Both were integrated and their worktrees removed. |

"dev" marks code before the release of that version; each problem a run exposed was fixed before the release.
In runs 6, 9 to 12, 13, 32, 33, 50, 51, 54 and 55 to 61, where commit messages were checked, no commit carried a co-author trailer.
Later 0.2.1 runs on a real project did find the trailer on many builder commits ([#3](https://github.com/kiyeonjeon21/areteloop/issues/3)), so the guard now refuses it in code.
Headless runs of one requirement cost about $0.6 to $3.2 each, as reported by `claude -p`, and run 70, with two parallel builders and the full path, $7.20; the two-milestone roadmaps of runs 67 and 69 cost about $10 and $7.

## Other coding tools

`plugin/runner/cli.mjs` runs the same loop with Codex or OpenCode instead of Claude Code, from a terminal or from the Codex plugin: the same workflow scripts, schemas, gate, run state and reports, with each tool's agents behind an adapter and a git-state check before and after every agent call in place of the plugin's hook.
See [Other coding tools](docs/USAGE.md#other-coding-tools).

## Limitations

- In the default permission mode, every command an agent runs asks for your approval (a plan run asked twice, a full run about twenty times), and Claude asks before starting areteloop from conversation. For an unattended run, use auto mode or `acceptEdits`, or allow your test commands.
- A roadmap stops at the first milestone that fails its gate; it does not re-plan the remaining milestones. Fix the cause or the specification, then resume.
- The tester reports exit codes in its structured output. The plugin hook cannot cross-check them, because Claude Code's Bash tool result carries no exit code. The judge re-runs checks itself, and the tester must report a check it cannot run exactly as an error.
- Shell command filtering in the guard is pattern-based and best-effort, and it cannot see what a test script or `node -e` snippet does inside. Agent tool allowlists and your own permission rules are the primary controls.
- `--max-minutes` and the token limits are checked between milestones and between iterations, so the step in progress always finishes and a run can go somewhat past a limit. Tokens are read from the agents' transcripts, whose format Claude Code does not document; if they cannot be read, a token limit stops the run.
- Progress is not posted into the conversation while a workflow runs (Claude Code shows the result when it ends). Watch `/workflows`, or ask for `/areteloop:status`, which shows each milestone's time, agent outputs and tokens.
- Work across several repositories is new. Each writable repository's changes are tested by checks that run in it, and repositories that change together by a check that runs them together; whether that check really uses the other repository's local code is up to the check the planner writes. A commit to a public repository that names a private one is refused, but an agent can still read every registered repository ([docs/MULTIREPO.md](docs/MULTIREPO.md)). Commits across repositories are never atomic: each repository keeps its own run branch to merge.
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
