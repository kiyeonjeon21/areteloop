# Usage

## Requirements

- Claude Code 2.1.323 or newer with dynamic workflows enabled.
  Workflows are on by default on paid plans except Pro; on Pro, turn on "Dynamic workflows" in `/config`.
- Node.js 20 or newer and git on `PATH`.
- For `--mode pr`: an `origin` remote and an authenticated GitHub CLI (`gh auth login`).

## Install

In Claude Code:

```
/plugin marketplace add kiyeonjeon21/areteloop
/plugin install areteloop@areteloop
```

From a shell:

```sh
claude plugin marketplace add kiyeonjeon21/areteloop
claude plugin install areteloop@areteloop
```

Then run `/reload-plugins`, or start a new session.

Update, disable and remove:

```sh
claude plugin marketplace update areteloop
claude plugin update areteloop@areteloop
claude plugin disable areteloop@areteloop
claude plugin uninstall areteloop@areteloop
claude plugin marketplace remove areteloop
```

Auto-update is off by default for third-party marketplaces; enable it in the `/plugin` Marketplaces tab if you want it.

## Commands

| Command | What it does | Changes code |
|---|---|---|
| `/areteloop:run "<requirement>"` | The full loop: define, plan, baseline, build, test, review, simplify, judge, ship | yes, on `areteloop/<run id>` |
| `/areteloop:define "<requirement>"` | Specification only | no |
| `/areteloop:plan "<requirement>"` | Specification and plan | no |
| `/areteloop:build` | Implement the latest plan on its run branch | yes |
| `/areteloop:test` | Run the verification commands and report exit codes | no |
| `/areteloop:review` | Independent review of the branch's changes | no |
| `/areteloop:simplify` | Simplify the branch's changes, re-verify, revert on regression | yes, one commit at most |
| `/areteloop:ship` | Test, review and judge; prepare or open a draft PR only on PASS. On a roadmap's run branch, once every milestone has passed, the last milestone is verified again and shipped | only with `--mode pr` (push) |
| `/areteloop:status` | Report of the active or latest run | no |
| `/areteloop:stop [run id] [--after-milestone]` | Mark a run stopped when its workflow is no longer running, and remove its leftover build worktrees; with `--after-milestone`, let a running roadmap finish the milestone in progress and stop there | no |
| `/areteloop:roadmap <spec file \| requirement>` | Split larger work into milestones; stops after the list unless `--auto` | not until resumed or `--auto` |
| `/areteloop:resume [answers]` | Continue a stopped run or roadmap from its recorded evidence | depends on the run |

### Flags

| Flag | Default | Meaning |
|---|---|---|
| `--mode plan\|local\|pr` | `local` | `plan` stops after planning. `local` commits on a local run branch and never pushes. `pr` also pushes the run branch and opens a draft pull request after PASS. |
| `--max-iterations N` | 5 | Build-test-review-judge iterations before stopping (1-20). |
| `--max-stalled N` | 2 | Consecutive iterations without fewer gate failures before stopping (1-10). |
| `--max-agents N` | 60 | Agent invocations per run (5-500). |
| `--max-parallel N` | 3 | Parallel builder worktrees (1-8). The status shows each milestone's plan as "tasks N, lanes M"; tasks made dependent only by shared documentation go back to the planner once. |
| `--model ROLE=MODEL` | see below | Model for one role. Repeatable. |
| `--base REF` | merge base with the default branch | Diff base for standalone test, review, simplify and ship. |
| `--run ID` | active or latest run | Which run to resume or attach to. |
| `--light`, `--full` | auto | Single runs: always take the light path, or never. See Light path. |
| `--init-commit` | off | `run` and `roadmap` in a directory without commits: create the first commit without asking, after the same safety checks. For unattended runs. |
| `--auto` | off | Roadmap only: build every milestone without stopping after the list. |
| `--max-milestones N` | 8 | Roadmap only: the most milestones a specification may be split into (1-20). |
| `--until ID` | none | Roadmap and roadmap resume only: stop after milestone `ID` passes its gate. Applies to this attempt; `/areteloop:resume` builds the rest. |
| `--max-minutes N` | none | Stop when the run has worked this many minutes, counted over all its attempts (1-2880). |
| `--max-tokens N` | none | Stop when the run has used this many output tokens over all its attempts; `500k` and `2m` work (1000 to 1000000000). |
| `--max-work-tokens N` | none | The same for work tokens: uncached input, cache writes and output (1000 to 10^12; `g` works too). |
| `--max-total-tokens N` | none | The same for total tokens: work tokens and cache reads (1000 to 10^12). |

Flags are read only at the start and at the end of the arguments.
Everything between them is your requirement or answer, kept exactly as you wrote it, with quotes and line breaks.
So an answer such as `Playwright checks must use --project=unauthenticated` is passed on as text, not read as an option.
An unknown option at the start is an error; a word in the middle that looks like an option is text.

## Asking in your own words

`run`, `roadmap`, `resume`, `status` and `stop` can be started by Claude when you ask for areteloop by name, in any language:

| You say | Claude starts |
|---|---|
| "areteloop로 truncate 함수 추가해줘" | `/areteloop:run` |
| "use areteloop to plan a caching layer, plan only" | `/areteloop:run ... --mode plan` |
| "build a todo CLI with areteloop" | `/areteloop:roadmap` |
| "areteloop, carry on" or answers to its questions | `/areteloop:resume` |
| "what is areteloop doing?" | `/areteloop:status` |
| "stop the areteloop run" | `/areteloop:stop` |

Claude announces the command it starts in one line and adds a flag only when your words ask for it: a plan only (`--mode plan`), a pull request (`--mode pr`), or building without stopping (`--auto`).
Requests that do not mention areteloop never start it.
The step-by-step commands (`define`, `plan`, `build`, `test`, `review`, `simplify`, `ship`) still need the slash command.

In the default permission mode, Claude first asks "Use skill areteloop:run?"; choose "don't ask again" to skip that next time.
Headless runs need the skill in their allow rules, for example `--allowedTools "Skill(areteloop:run)"`.

## Examples

```
/areteloop:run "Add a --json flag to the export command that prints the report as JSON"
/areteloop:run "Add rate limiting to the login endpoint" --mode plan
/areteloop:run "Fix the off-by-one in pagination" --max-iterations 3 --model builder=sonnet
/areteloop:run "Add a health check endpoint" --mode pr
/areteloop:review --base main
/areteloop:roadmap docs/SPEC.md
/areteloop:roadmap "A todo CLI with add, list and done" --auto --max-milestones 4
/areteloop:status
```

## Time and token limits

Long roadmaps can run for hours.
`--max-minutes 120` and `--max-tokens 2m` cap a run, and both count the whole run: every attempt, including earlier resumes, but not the time a stopped run waits.
The limits are checked before each milestone and between iterations, never in the middle of a step, so nothing in progress is lost.
A run that reaches a limit stops with `budget_reached`; passed milestones are kept, and `/areteloop:resume` continues where it stopped.
Because limits count the whole run, resume refuses a run that is already at a limit until you raise it, for example `/areteloop:resume --max-minutes 240`; the message names the limits reached.

Three token limits count different things, all from `usage.jsonl`:

| Limit | Counts | A call of 10,000 input tokens, 8,000 from the cache, and 500 output |
|---|---|---|
| `--max-tokens` | output tokens | 500 |
| `--max-work-tokens` | uncached input, cache writes and output | 2,500 |
| `--max-total-tokens` | work tokens and cache reads | 10,500 |

Output alone can stay small while an agent reads a large repository again on every turn: in one Codex run the output limit held while total tokens were dozens of times larger.
`--max-work-tokens` limits what was processed afresh; `--max-total-tokens` everything the tools report, cache reads included.
A run can use any of them together.
Codex reports cached input inside its input; the runner subtracts it, so input is always uncached here.

How the limits are measured:

- Time is the run's working time from its recorded attempts.
- Tokens are measured from each agent's transcript when it ends, over every attempt (see `/areteloop:status`). If no agent's tokens can be measured, a token limit stops the run rather than going unchecked.
- An agent's call in progress always finishes, so a run can end past a limit. `/areteloop:status` then shows the limit, what was used, how far over, and which role's call took it there, whatever the gate decided.
- The standalone runner also checks the limits before every agent call: once a limit is reached, it starts no further call, not even a retry, and stops with `budget_reached`. The call that crossed the limit finishes, but an answer that must be sent back (even only to report `withinBudget` false) is not, so resume repeats that step.
- The workflow cannot read a clock or a file. With a limit, every agent also reports whether the run is still within it, the plugin's hook accepts only the true answer, and the workflow reads the latest one before each milestone and iteration. No agent is spent on the check.

When a roadmap stops after listing its milestones, the report gives an estimate from milestones built in the same repository before (minutes, agent outputs and output tokens per milestone), or says that there is nothing to estimate from.
The estimate uses only the 20 most recently passed milestones, as older ones were built by earlier versions and on a smaller project.
Its range is the middle half of them (25th to 75th percentile, by nearest rank), so one unusually small or large milestone does not widen it; with fewer than 4 milestones it is the full range.
The report names the usual value first, for example `usually 22 minutes (middle half 15 to 40) per milestone; for these 3, usually 66 minutes (middle half 45 to 120)`.
`/areteloop:status` shows the time and tokens used against the limits, and each passed milestone's minutes, agent outputs and tokens.
While a roadmap runs with unfinished milestones, status also estimates the time they need, for example `Remaining (estimate): 3 milestone(s) x ~22 min = about 66 min (60 to 84 min, middle half, from 12 milestone(s)); one test pass takes about 4 min`.
That is the number of unfinished milestones times the median milestone's minutes, the range times the same number, and how many milestones it comes from.
The test pass time adds up the checks of the last test pass the judge saw, every stage of it, so you can see how much of a milestone goes to verification; a pass still running, or one that stopped at a failing check, is not counted.
A milestone's minutes count only working time; when the run was stopped in between, the elapsed time is shown next to it.
Its tokens are read from the agents' transcripts when each agent ends: output, input, and how much of the input came from the prompt cache.
Status also lists tokens by role and the commands that took the most time, with how often each role ran them, so you can see when most of a run went to one slow test suite.
An agent the hook did not measure, such as one from an attempt on a version before 0.4.1, is filled in from its transcript when Claude Code still has it (under `~/.claude/projects/`).
When some agents' usage still cannot be read, the token line says how many of the run's agents and attempts it covers, so a partial number is never shown as the whole.
The first line names the plugin version that created the run and, when it differs, the one running the current attempt.

## Roadmaps

`/areteloop:roadmap` takes a specification file (Markdown or text), or a requirement typed directly.
The file can be in the repository, or outside it, such as a Claude Code plan in `~/.claude/plans/`.
A file outside the repository is copied into the run's evidence (`.git/areteloop/runs/<run id>/spec.md`, with secrets redacted), so later resumes do not need the original, and your working tree stays clean.
A read-only roadmapper splits it into ordered milestones, each a complete, verifiable step; the first one sets up the project skeleton and a test command.
Without `--auto` the run stops there, so you can review the list; `/areteloop:resume` then builds it.

Each milestone runs the whole loop (define, plan, baseline, build, test, review, simplify, judge) on the same branch, and must pass its own quality gate.
Project-wide checks of earlier milestones (kinds `test`, `lint`, `typecheck`, `build`) stay required in later ones; a milestone's own acceptance probes do not carry over.
The first milestone that does not pass stops the roadmap with `milestone_failed`. `/areteloop:resume` retries that milestone with a full iteration budget and never rebuilds a passed one.

### Stopping after a milestone

`/areteloop:roadmap docs/SPEC.md --auto --until M3`, or `/areteloop:resume --until M5`, builds milestones up to the one named and stops after it passes its gate, with `stopped_after_milestone`.
To decide while a roadmap is running, `/areteloop:stop --after-milestone` lets the milestone in progress finish its gate, and the roadmap stops before the next one starts; the workflow is not interrupted.
Nothing is lost either way, and `/areteloop:resume` continues with the next milestone.

### The riskiest assumption first

The roadmapper names the assumption that, if false, would make the rest of the roadmap pointless, such as "an automatically generated draft is good enough to send", with why it is uncertain.
The first milestone then checks it as cheaply as possible, before any plumbing is built on it; the workflow rejects a roadmap whose first milestone does not.
When the work's value depends on output quality that tests cannot judge (generated media, copy, model output), the report says so.

A milestone whose output a person must look at is a checkpoint.
After it passes its gate, the roadmap stops with `needs_review`, even with `--auto`, and says what to look at and what to decide; on the last milestone it stops before shipping.
After a checkpoint on the last milestone, `/areteloop:resume` alone runs test, review and the judge again at HEAD and ships only if they pass.
`/areteloop:resume <your answer>` plans the milestones not built yet again from your answer, keeping the ones already built; `/areteloop:resume` alone builds them as planned.
If checking the assumption needs something your constraints forbid, such as a paid API call, the roadmapper asks first, and your answer becomes part of the requirement.

## What users will notice

Tests are easy to count and easy to pass, so a loop judged only by them drifts toward tests.
areteloop keeps what users will notice in the gate:

- The definer writes `userVisibleChanges` first: what a user of the product will notice once the work ships, and how to see it (a screen, a page, a command and its output). Internal work, such as a refactoring, has none and says why.
- The judge checks each one the way a user would, with the project's own tools (a dev server, a headless browser the project uses, the CLI), and reports what it ran and saw. The gate stays closed until every one is met; a passing test that asserts it is supporting evidence, not proof.
- Some changes cannot be seen live under the constraints you gave, for example a retry path that needs tables from a migration you apply later. The definer checks each change against your constraints and, only then, marks it `not_possible`, quotes the constraint in `blockedBy`, and names the `substituteEvidence` the judge must check instead (named tests, a dry run). The judge reports how it checked each change, and the gate accepts substitute evidence only for changes declared that way. If the judge could not check a change the specification did not declare, the definer decides once, from your constraints, before the run asks you anything. The report says which changes were verified by substitute evidence, and why not live.
- In a roadmap, each milestone states its `userOutcome`, which becomes its definer's starting point.
- An open-ended request ("improve the site", "make the app better") is explored first: the roadmapper uses the product as a user, lists the problems it found, most harmful first, and proposes milestones for them. The run stops there even with `--auto`. Answer with `/areteloop:resume P1 and P3 only` to rebuild the roadmap from your choice, or `/areteloop:resume` alone to build it as proposed.
- `/areteloop:status` shows how much of the change is product code and how much is tests, and says so when tests are most of a change that promised something to users. Lockfiles (`package-lock.json`, `Podfile.lock`, `go.sum` and the like) and files `.gitattributes` marks `linguist-generated` are counted apart, with their lines shown as not counted.
Documentation (`.md`, `.mdx`, `.markdown`, `.rst`, `.adoc` and `.txt` files, everything under the top-level `docs/` directory, and files `.gitattributes` marks `linguist-documentation`) is shown as its own `docs` segment and left out of the test share.

## Baseline and time limits for checks

Before any change, the baseline runs the plan's project-wide checks (kinds `test`, `lint`, `typecheck`, `build`) to record what already fails.
Probes for the change itself (`e2e`, `other`) run only after the build: on unchanged code they cannot pass, and a probe for code that does not exist yet can hang.
Because the baseline has no result for a probe, a probe's failure can never be counted as pre-existing.
In a roadmap, a milestone that starts on the commit the previous milestone last tested reuses those results as its baseline and runs only the checks they lack; on any other commit the whole baseline runs. The report lists the reused checks under `baselineReused`.
Across several writable repositories the simplifier runs once in each repository the run changed, a repository others use first, and the checks run again once after all of them, whatever they changed; if they fail, every simplification is reverted, the last first.
After a simplification that changed only documentation (Markdown, reStructuredText or AsciiDoc outside test and fixture directories), the checks are not run again; the plugin verifies the simplifier's list of changed files against the commit.

Every check has a time limit, `timeoutSeconds`: what the plan says (default 300 seconds), raised to twice the longest time the check has taken in this run or an earlier milestone, and at most 1800 seconds (30 minutes).
The tester runs the checks one at a time.
In a test pass, the fast checks and the builds run first, then the slow checks that failed last time, then the other slow ones; the pass stops at the first of these stages with a failing required check, and lists the rest as not run.
The gate still needs every required check to pass on the final commit.
The slow checks wait for the review and the simplification, and run once per iteration on the commit the judge sees; a review that sends the work back saves them for the fixed commit.
When only Markdown, reStructuredText or AsciiDoc files outside test directories changed since the slow checks last passed, those results stand and only the fast checks run; the plugin computes this from git, and `/areteloop:status` names the checks and the commit.
Set `slowChecks` to `"always"` to run everything in every pass.
A check longer than the Bash tool's own limit (10 minutes) is moved to the background by Claude Code, and the tester waits for it until its limit has passed.
A check still running at its limit is stopped and runs again on its own with twice the limit, on the same code, with no builder in between.
Only a check that used to finish in under half its limit is treated as hanging, and counts as a failing check for the builders to fix.
A check still running at 30 minutes stops the run with `check_timeout`; split it, for example one end-to-end project per check, and resume with the new commands.

## Checks that run the same thing

A check that runs the same command as another, ignoring spacing, runs once, under the earlier name.
`pnpm test`, `pnpm run test`, `npm run test`, `npm test` and `yarn test` count as the same command when the root `package.json` defines `test`.
A check whose script only joins other package scripts with `&&` (such as `"check": "pnpm typecheck && pnpm lint && pnpm test"`) is replaced by those scripts when one of them is also a check: each runs once, and a part that was not a check becomes one, named after the composite.
A script with anything else in it, such as `||`, `;`, a pipe or extra arguments, stays one check.
`/areteloop:status` and the report list every merge.

## Checks that cannot fail

A check has to be able to fail when what it verifies is not true.
A plain `git diff`, `git diff --stat`, `git log`, `git show`, `git status`, `cat`, `ls`, `echo`, `head`, `tail` or `wc` exits 0 whatever it shows, so areteloop does not run it as a check: it moves it to the plan's `readFirst`, the material the reviewer and judge read, and the report lists it.
`git diff --quiet`, `git diff --exit-code`, `git diff --check`, and any command combined with a pipe, `&&` or a test stay checks.
In the report and in `/areteloop:status`, a check the plan did not require is marked `(optional)`.

## Slow checks

A check is slow when the plan marks it `slow`, when its kind is `e2e`, or when the tester measured it at a minute or more in this run.
Builders, the simplifier, the judge, the definer, the planner and the scoper do not run slow checks in full (the definer and planner get the times measured so far instead): the tester runs each one once per pass, right after the build, and the plugin refuses the command for the other roles, also when it is wrapped (`time`, `env`, `sh -c`) or followed by `; echo $?` or a pipe.
The tester runs each check in a Bash call of its own, and the plugin times those calls: a reported duration clearly shorter than the measured one is refused, because time limits and the slow list are derived from it.
They may still run a narrower part of one, such as one spec file or one test name, to check their own work.
Because builders cannot run slow suites, the definer and planner never ask a builder to write a suite's results into a document: a criterion about results is met by the tester's report, and the reviewer and judge do not block a change because a document lacks those numbers.
To check that the project works from a fresh clone, a check can clone the repository into the run's scratch directory and run there (`git clone -q . <scratch>/fresh && cd <scratch>/fresh && make test`); the tester and judge may clone this repository into the scratch directory, and nowhere else.
A slow build is the exception: a check of kind `build` (a native or release build that installs the app) is how a builder sees the app it is changing, so builders and the simplifier may run it, once before they finish; the judge may not, and neither may a builder in a parallel worktree lane, because lanes share one device.
A command counts as a build when any plan in the run called it one, because planners have labelled the same build `build` in one milestone and `e2e` in the next.
When a slow check fails, the tester runs it once more on its own; if it then passes, it counts as passed, and the report lists it as flaky so you can look at it.
From the second iteration on, the reviewer and the judge start from what changed since their previous look and from their earlier findings, and the judge still evaluates every criterion.

## Light path

A single run (`/areteloop:run`) starts with a scoper that writes the specification and a plan in one call and judges whether the work is small.
The workflow then checks the plan in code: one task, at most 8 files, at least one required check.
If both agree, the run takes the light path: one build, then test, review and judge as always, without the simplify step.
Otherwise the scoper's draft is dropped and the full path runs (definer, planner, and possibly parallel builds and simplify).
The gate is the same on both paths: required checks, blocking review findings, acceptance criteria, user-visible changes and the judge's verdict.

The judge also lists changes nobody asked for, and complexity the specification does not need, and decides for each whether it must go.
One that must go (a change in product behavior, a new dependency, a weakened check, something your project's rules forbid) closes the gate and is sent back to be removed.
A harmless or useful one stays, and the report and `/areteloop:status` list it with the judge's reason, so you can keep or revert it.

`--light` takes the light path even when the work looks larger; `--full` skips the scoper. `path` in `areteloop.json` sets the default.
Roadmap milestones always take the full path.
When a run starts, areteloop shows what passed runs in the same repository took on each path (minutes, agent calls, output tokens), when there are any.

## Telling agents how to check your project

Two kinds of files, which Claude Code itself (the skill) and its Code Review (`REVIEW.md`) use too, tell areteloop's agents what you know about checking your project:

- A skill named `verify` or `verify-<something>` (`.claude/skills/verify/SKILL.md`): how to start the product, sign in with test data, open the right screen, and what a working result looks like. The definer and scoper write how each user-visible change is observed so that it follows the skill, builders look at their own change that way before they finish, and the judge observes it that way.
- `REVIEW.md`: what a review of the project should look for. The reviewer reads it. One in a subdirectory is about that directory and everything below it.

Commit them before you start a run.
Agents read them as they were in the commit the run started from, so nothing a run changes, on purpose or not, can change how that run is judged.
They guide how the work is done; they do not change the gate.
areteloop names at most 20 of each, those nearest the root, and warns when there are more.
A path with a space or another character that a shell would need quoted is left out.
In a run with several repositories, only the primary repository's files are used.

## Checks that cannot run

A check is a command, and a command can be wrong in ways no code change fixes: the guard may refuse it, the shell may reject the command line, or its tool may reject its options.
areteloop keeps these apart from failing tests:

- Before a plan is accepted, the plugin runs every check through the tester's guard and returns any it would refuse to the planner.
- If a required check cannot run on the unchanged code, the planner revises the checks once and the baseline is measured again. A check the guard still refuses stops the run with `check_blocked`.
- Checks run in your login shell, through Claude Code's Bash tool, and the planner is told which one. In zsh, an unquoted glob that matches no file stops the command with "no matches found".
- In the Test phase, a refused check stops the run with `check_blocked`; a check rejected by the shell or by its own tool goes back to the planner once, and if it still fails that way the run stops with `check_invalid`. Neither counts as a failing check, so they never lead to `repeated_failure`.
  If the planner's revision keeps the same command, the run stops at once instead of running the checks again.
- A corrected command also replaces the one an earlier milestone of the roadmap recorded for that check. The judge compares the two, and `/areteloop:status` lists them.
- A check the machine kept from running, such as a UI test behind a locked screen, stops the run with `check_environment`, at baseline or in the Test phase, before any builder is sent after it.
- A builder that finds a failing check cannot pass whatever the code does, because the command itself is wrong (for example an inline `node -e` script that does not parse), names it instead of failing the build. That check goes back to the planner, within the same one revision per run; the tester then runs the revised command, and its result decides.
- The tester has to report a refused check as blocked, and only such a check, and a command the shell rejected as `shell`, not as a failing check; the plugin checks both.

Answers you give with `/areteloop:resume` reach the stored plan: the planner applies them to the checks before testing, and builders see them too.
So "use `--project=unauthenticated` for the e2e check" in a resume answer corrects that command.
When every planned task is done, the planner also turns the answer, and what the judge last required, into new tasks, and they are built before the checks run.
A resume does not run a check again that passed on the same commit with the same command; `/areteloop:status` lists those checks. Checks that failed run again.
Every answer is kept, with when you gave it, and agents read them as a list, oldest first, where a later answer overrides an earlier one: to withdraw an answer, say so in a new one.
In a roadmap, an answer is for the milestone the run continues with, and reaches that milestone and the ones after it only until it passes: then it is in that milestone's code. An answer given before any milestone started reaches every milestone, and the roadmapper sees every answer when it plans again.
A check whose command changes loses its old baseline result, so its failures are never treated as pre-existing.
Only the last milestone ships, so `--mode pr` opens a single draft pull request describing the whole roadmap.

In a directory without commits, `run` and `roadmap` offer to create the initial commit (and `git init` if needed) after you confirm.
They list the files first, and refuse when secrets (`.env`, keys, credentials) or dependency folders such as `node_modules/` would be committed, or when the directory is your home directory or the filesystem root.

## What a run does to your repository

The reviewer and the judge run project commands, and a command can write into the project. After the tester found the tree clean, their report is refused while the tree has changes, until they restore the modified files by name and move new ones into the scratch directory.

Each run has a scratch directory, `.claude/scratch/areteloop-<run id>/` in your project, for the scripts, screenshots and logs agents make while they work, for example the judge's screenshots of your app.
It is excluded from git through `.git/info/exclude`, like `.claude/worktrees/`, so it never shows up as a change; it is inside the project because Claude Code lets agents read only files in their working directories.
Read-only roles may write only there. It is removed when the run ends, when you stop it, and before a resume, so a run leaves nothing in `/tmp` or in your ignored project directories.

- It refuses to start a code-changing phase on a dirty working tree. Commit or stash your changes first; areteloop never does either for you.
- It creates `areteloop/<run id>` from your current HEAD and switches to it. Your original branch is untouched.
- It keeps run state in `.git/areteloop/`, inside your git directory, so it never appears in your working tree or in commits.
- Parallel builders use worktrees in `.claude/worktrees/`, which it adds to `.git/info/exclude`. Your `.gitignore` is not changed. Worktrees and `worktree-*` branches a run leaves behind (for example from a lane that failed) are removed when the run ends or is resumed; other worktrees are never touched.
- When the run ends you stay on the run branch. Return with `git switch <your branch>`.
- It never merges, force-pushes, tags, releases or deploys.

## Permissions

areteloop does not bypass Claude Code permissions.
Its agents use your permission mode and rules, so in the default mode you may be asked to approve their edits and commands.
For fewer prompts, run in `acceptEdits` or auto mode, or allow your project's test commands, for example in `.claude/settings.json`:

```json
{ "permissions": { "allow": ["Bash(npm test:*)", "Bash(npm run lint:*)"] } }
```

The plugin's guard denies destructive commands for its own agents regardless of your rules.

## Configuration

All configuration is optional.
Files are merged in this order, later winning: `~/.claude/areteloop.json`, `<repo>/.claude/areteloop.json`, `<repo>/.claude/areteloop.local.json` (this machine only; areteloop keeps it out of git and refuses it if git tracks it), then command-line flags.

```json
{
  "mode": "local",
  "limits": { "maxIterations": 5, "maxStalled": 2, "maxAgents": 60, "maxParallel": 3 },
  "models": { "builder": "opus", "judge": "fable" },
  "allowCoAuthorTrailer": false,
  "keepAwake": true,
  "slowChecks": "afterFast",
  "screenChecks": "always",
  "laneSeed": ["target"]
}
```

`keepAwake` (default `true`, in either file) takes `true`, `false` or `"display"`.
With `true`, while a run works, a small watcher keeps the machine from idle sleep with `caffeinate -i` on macOS or `systemd-inhibit` on Linux, tied to the watcher's own process.
With `"display"`, it also keeps the display on: on macOS the watcher runs `caffeinate -d -i`, so the display does not sleep and a screen lock that follows display sleep does not start, which checks that drive a GUI need.
On Linux `"display"` runs the same `systemd-inhibit` command as `true`; whether that keeps the screen on is unverified.
The run's start line says which applies.
It ends when the run ends, is stopped or stops for you (a checkpoint, `needs_review`, `budget_reached`), when the run's state is gone, or after three hours with nothing recorded.
Closing a laptop lid still sleeps the machine; keep the lid open while a run works.
If the machine sleeps anyway, the watcher records the stretch, and working time, time limits and milestone times leave it out; the status says how much.
Set it to `false` to let the machine sleep. The standalone runner does not start a watcher.

`screenChecks` (default `"always"`, in either file) says what happens before checks that open windows or take the keyboard and mouse (`usesScreen` in the plan, for example XCUITest or a headed browser): `"always"` runs them, `"ask"` stops the run with `screen_checks_waiting` first, every time they are about to run, the baseline included.
Resuming such a run is your go for that one run of them; they run on the commit every other check just passed at, and later passes ask again.
They always run last in a pass, together, so the machine is taken once and as briefly as possible.
There is no time-window setting, such as only at night: a workflow cannot read the clock or wait on its own. With `notifyCommand` you hear when a run stops to ask, and resume when it suits you.
A changed value applies from the next start or resume.

`slowChecks` (default `"afterFast"`, in either file) says when the slow checks of a test pass run: `"afterFast"` once the fast checks, the builds, the review and the simplification passed, or `"always"`, in every pass before the review. A changed value applies from the next start or resume.

`laneSeed` (default `[]`, in either file): directories of build output that parallel builders start with.
Each parallel builder works in a fresh worktree, so in a project with heavy dependencies every one of them compiles all of them again, at the same time.
With `"laneSeed": ["target"]`, each gets its own clone of the main checkout's `target/` before it starts, and only what differs is compiled.
A clone shares its blocks on disk until one side changes them, so it takes little time and space; the builders do not wait for each other, and nothing they build reaches your checkout except through their commits.
Name only directories inside the repository that git ignores.
Cargo's `target/` was tested; other tools' directories were not.
Leave out a directory whose files hold absolute paths, such as a Python `.venv`: a clone of it would still use the one in your checkout.
Cloning needs APFS (macOS), or a file system such as Btrfs or XFS on Linux (not tested there). Elsewhere the directory is left out, never copied whole, and `/areteloop:status` says so.
Do not put `target/` in Claude Code's `.worktreeinclude` instead: it makes a full copy with new modification times, and in a test cargo then took output of older sources for current.
The standalone runner builds in one checkout and does not need this.

`notifyCommand` (only in `~/.claude/areteloop.json`; ignored, with a warning, in a repository's file): a shell command run when a run ends or is stopped, for example a desktop notification or a push message, so you know when a run waits for you.
It also runs with `ARETELOOP_REASON=screen_taken` when the tester starts a check that takes the screen (`usesScreen`), and with `screen_free` when that tester reports; `/areteloop:status` shows the screen in use meanwhile.
It also runs once per milestone, with `ARETELOOP_REASON=over_estimate`, when a roadmap milestone has worked past the upper end of the estimate given when the roadmap started or resumed; the detail says which iteration it is in and which checks took the longest, so you can decide whether to let it go on.
It also runs once, with `ARETELOOP_REASON=newer_plugin_installed`, when a newer areteloop is installed while a run works: the run keeps the version it started with until it is stopped and resumed, and `/areteloop:status` says so while it runs.
It gets `ARETELOOP_RUN_ID`, `ARETELOOP_STATUS`, `ARETELOOP_REASON`, `ARETELOOP_DETAIL` (the first line, redacted) and `ARETELOOP_REPO` in its environment, has 10 seconds, and cannot affect the run.
For example: `"notifyCommand": "osascript -e \"display notification \\\"$ARETELOOP_REASON\\\" with title \\\"areteloop $ARETELOOP_STATUS\\\"\""`.

`allowCoAuthorTrailer` (default `false`): agents' commits may not carry agent attribution: an AI co-author trailer such as `Co-Authored-By: Claude ... <noreply@anthropic.com>`, a `Claude-Session:` trailer, or a "Generated with Claude Code" line. The guard refuses such a commit and the agent commits again without it; if one gets through, the builder's or simplifier's report is refused until it removes the line by amending that newest, unpushed commit, the one amend areteloop allows.
Set it to `true` to keep Claude Code's default attribution in areteloop commits.

Default models: `fable` for definer, planner and judge; `opus` for builder, reviewer and simplifier; `sonnet` for scoper, tester and shipper.
`"path": "auto" | "light" | "full"` sets the default path for single runs (see Light path).
Values can be aliases (`fable`, `opus`, `sonnet`, `haiku`, `inherit`) or full model ids.
If a model returns nothing, the call is retried on the agent's default and then on your session model, and the report lists the fallback.
Claude Code's own model settings also apply, for example `ANTHROPIC_DEFAULT_OPUS_MODEL`, `availableModels`, or `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL` to force one model for every workflow agent.

## Other repositories

A run can read and change other git repositories you register, for example a library your application uses and the application itself.
This is new: the run's checks must name the repository they run in, and repositories that change together need a check that runs them together (`docs/MULTIREPO.md` lists what is still planned).

A monorepo needs none of this: it is one git repository, however many packages it has.

Register repositories in `<repo>/.claude/areteloop.json` (shared with the project) or in `<repo>/.claude/areteloop.local.json` (paths and write access on this machine; areteloop keeps it out of git).
The repository the run starts in, the primary, must be in the list, with `"path": "."`.

```json
{
  "multiRepo": {
    "primary": "app",
    "repositories": [
      { "id": "app", "path": ".", "visibility": "private" },
      { "id": "runtime", "path": "../runtime", "access": "read-write", "visibility": "public" },
      { "id": "docs", "path": "../docs", "access": "read-only", "visibility": "internal" }
    ],
    "dependencies": [{ "consumer": "app", "provider": "runtime" }]
  }
}
```

- `id`: lowercase letters, digits and hyphens. `path`: relative to the primary, or absolute; `~` is your home directory. It must be a repository's top directory.
- `access`: `read-only` (the default) or `read-write`. Write access to a repository other than the primary counts only from `.claude/areteloop.local.json`, never from a file the repository shares: a repository you clone cannot give itself write access to its neighbors. From the shared file it stays read-only, with a warning.
- `visibility`: `public`, `private`, `internal` or `unknown` (the default, treated like public). It is what you declare, not something areteloop checks with the host. When a writable repository is public and another one is private or internal, every agent is told not to copy the private repository's content into the public one's files or commit messages, and areteloop checks it: see Disclosure below.
- `confidentialTerms`: optional, beside `repositories`, a list of words or phrases (product names, customer names, code names) that must never appear in what a run commits to a public repository. Terms from every configuration file count together; no file can remove another's.
- `dependencies`: which repository uses which. Cycles are refused. A repository others use is built first.
- `/areteloop:run` and the other commands stay the same.

areteloop refuses a registry it cannot use before it changes anything: a path that does not exist or is not a repository's top directory, the same repository twice (through a symbolic link or a second path), a linked worktree, one repository inside another, a dependency on an unknown repository, and a repository areteloop does not run in as `primary`.

### What a run does in each repository

- **Branches.** Every writable repository gets its own `areteloop/<run id>` branch, made only after all of them are ready: no uncommitted changes, on a branch, and not part of another run that is still running. If a branch cannot be made in one of them, the ones already made are removed again. A read-only repository gets no branch.
- **Marker.** A writable repository holds one file, `.git/areteloop/participant.json`, naming the run. The requirement and the evidence stay in the primary's `.git/areteloop/`. Stopping a run or its end removes the markers that name it, and keeps every run branch and commit; resume writes them again.
- **Builders.** Each planned task names its repository. One builder works in one repository at a time, a repository others use first, with no parallel worktrees. It edits files by absolute path, commits with `git -C <path> commit`, and runs that repository's commands as `cd <path> && <command>`. Claude Code does not run `cd <path> && git ...` unattended, because the target's git hooks and configuration could run; `git -C` is the way areteloop uses instead.
- **Checks.** A check of another repository is written as `cd <path> && <command>`. Every repository a task changes needs a required check that runs there; a plan without one goes back to the planner once and then stops with `no_verification_command`.
- **Integration checks.** A check that runs several repositories together lists them in `covers`, for example the application's tests run against the library's local checkout. When the plan changes a repository and one it uses, a required integration check must cover both and run in the one that uses the other. When it changes several repositories with no declared dependency between them, one integration check must cover two of them. A plan without them goes back to the planner once, then stops with `no_verification_command`.
A check runs where its command goes: it starts in the primary, and each command runs where the last `cd` or `pushd` before it went (a `cd` inside parentheses ends with them), or where its own `-C`, `--prefix`, `--cwd` or `--dir` points. A path the check only mentions, such as the library's path in an assertion about where the library resolves, does not make it run there. The planner is told to make such a check fail when the application does not use the library's local code, for example by asserting where the dependency resolves; areteloop cannot check that for every language.
- **Local paths.** A commit that adds a path to another registered repository is refused: a `file:../lib` dependency, a Cargo `path`, a go.mod `replace` to a local checkout, or an absolute path anywhere. Such a path works only on your machine. Link local code only in files git ignores (for example `npm link` or a symbolic link in `node_modules`), or keep the dependency as your repository already declares it. A relative path in documentation (`.md`, `.txt` and similar) is allowed, and a path that was there before the run is never counted.
- **Gate.** The tester reports each writable repository's HEAD, and the plugin hook checks it against git. The gate stays closed until every changed repository was tested at its current HEAD by a required check that runs there, and every required integration check passed with the repositories it covers where they are now, on top of every condition a single-repository run has. A failure an integration check already had at the baseline still blocks: it is never counted as pre-existing.
- **Fixes.** A failing check's fix goes to the repository the check runs in; a failing integration check's fix goes to each repository it covers in turn, a repository others use first, and each builder changes only its own repository if the cause is there. A review finding or a fix the judge requires names its repository. Anything else goes to the primary's builder, which reports a blocker instead of reaching into another repository.
- **End.** The run ends with local commits on each repository's run branch. The final report and `/areteloop:status` list them; merge them yourself, a repository others use first. When a repository others use changed, the report says that the others were verified only against its unmerged run branch (`localIntegration`): merge it first, and publish it first if the others get it as a released package. `--mode pr` is refused.
- **Resume.** Resume first checks every repository, and changes nothing while one of these is true: a repository is gone or is no longer the same repository, a run branch is gone (the primary's too), a writable repository has uncommitted changes (on its run branch as well, where they would stop every other builder), or it belongs to another run that is still running. Otherwise it switches each writable repository back to its run branch and continues from it as it is now. Nothing is restored or reverted, and resume says what it found:
  - commits made on a run branch outside the run are kept, and tested, reviewed and judged with the run's own changes;
  - a run branch reset or rewritten outside the run loses the work whose commits are gone: those tasks are built again, and in a roadmap the first passed milestone that lost a commit is built and verified again, with every milestone after it, since they were verified on top of it; everything else the run recorded still counts;
  - a read-only repository that moved since the run started is read as it is now.
- **Disclosure.** A commit to a public repository, or one of unknown visibility, may not name a private or internal repository of the run: its path, its remote, its id or directory name, or one of your `confidentialTerms`. The guard checks the message and every line the commit adds, and refuses the commit before it is made. After each builder the plugin hook checks every commit the run made there, also those a script made; since areteloop never rewrites a commit, the builder can then only report failure, and the run stops for you to decide. A name the public repository already used before the run (a library whose README already says "app") does not count; paths, remotes and your terms always do. Matching is by whole word, ignoring case. This catches names, not paraphrased code or plans: reviewers are told to report such content as a blocking finding, and none of this is a guarantee.
- **Plans.** A plan that changes a read-only repository stops before anything is built, with the reason `read_only_repository`; make that repository writable in `.claude/areteloop.local.json`, change it yourself, or narrow the requirement, then run again.
- **Roadmaps.** With other writable repositories, each milestone lists the repositories it changes (`repos`), and its loop is told. The run's time and token limits count the whole run, whatever the number of repositories.

`/areteloop:status` lists the repositories: each writable one's run branch and commits, whether the latest test pass ran with it as it is now, and whether a read-only one has new commits since the run started.
For a run that is stopped or waiting, it also lists what stops `/areteloop:resume` ("Before /areteloop:resume can continue") or, when nothing does, what changed in the repositories since the run last worked in them, in the same words resume uses.
A roadmap's milestones show the repositories each one changes.
`--json` has the same facts per repository (`branchHead`, `recordedHead`, `moved`, `testedHead`, `tested`) and in `recovery`.
`node <plugin>/scripts/state.mjs capabilities` prints what each way of running areteloop supports. The standalone runner supports `multiRepo` too (see Other coding tools), without a check before each command.

### Permissions

Claude Code itself limits working outside the session's directory: add the other repositories with `/add-dir`, `--add-dir`, or `permissions.additionalDirectories` in your settings.
Agents run `git -C <path> ...` in them, so allow those commands in your permission rules, or approve them as they come.
Adding a directory gives Claude Code access, not areteloop permission to change it.
The guard refuses any git command that changes a repository the run may not change, commits in a writable repository on anything but its run branch, and builders' Edit or Write outside the writable repositories.
It also refuses shell commands that name a file in a read-only or unregistered repository to write: a redirection (`>`), or the files of `rm`, `cp`, `mv`, `tee`, `sed -i`, `touch`, `mkdir` and the like, also through a symbolic link.
It reads commands that run other commands: `sh -c`, `eval`, `xargs`, `find -exec`, `parallel`, `watch`, `flock` and the usual wrappers. A directory or a subcommand that comes from their input, or from a variable, counts as unknown, and a git command that changes something there is refused.
No agent may write `areteloop.json` or `areteloop.local.json`: the configuration that grants access is yours alone.
That covers the commands the guard can read. A script or a test run by an agent can still write anywhere you can, as described in Permissions. So the plugin hook also checks afterwards:
- after each builder, it refuses the report when a writable repository other than its own has new commits or uncommitted changes;
- after each builder and simplifier, and before a judge's PASS, it refuses the answer when a read-only repository is not as the run found it (its HEAD, the files git shows as changed, and their content), compared with the run's start or its last resume. If the change was not the agent's, for example because you work in that repository yourself, the builder reports failure and the judge BLOCKED, and the run stops;
- after the reviewer and the judge, it refuses the report when any writable repository has changes the tester did not see; they may undo them by name (`git -C <path> restore -- <file>`, or moving a new file into the scratch directory).

## Headless use

```sh
CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=3600000 \
claude -p --permission-mode acceptEdits --allowedTools "Bash(npm test:*)" \
  '/areteloop:run "Add a slugify helper with tests"'
```

`claude -p` waits for idle background work for 10 minutes by default; raise `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` for long runs.
The skill grants itself its own state script and the `areteloop:loop` workflow; your agents still need permission for the commands they run.
To start areteloop from a plain request in `-p`, also allow the skill, for example `Skill(areteloop:run)`.

A new project has no commits, and in `-p` there is no one to answer the question about the first commit, so pass `--init-commit`:

```sh
mkdir mdtoc && cd mdtoc && git init      # or an existing directory without commits
claude -p --allowedTools "Skill(areteloop:roadmap)" \
  '/areteloop:roadmap --auto --init-commit --max-minutes 40 Build a small zero-dependency Node.js CLI called mdtoc ...'
```

`--init-commit` runs `git init` if needed and commits the directory's files as they are, after the same checks as the interactive offer: it refuses the home directory and the filesystem root, and any secret files (`.env`, keys, credentials) or dependency folders such as `node_modules/`.
It never applies to a repository that already has commits.

## Other coding tools

The same loop runs with other coding-agent CLIs through `areteloop`, a command-line runner in this repository (`plugin/runner/`).
It drives the plugin's own workflow scripts, schemas, gate, run state and reports; only the agents come from the other tool.

```sh
git clone https://github.com/kiyeonjeon21/areteloop && cd your-project
node /path/to/areteloop/plugin/runner/cli.mjs run "Add a --shout flag" --harness codex
node /path/to/areteloop/plugin/runner/cli.mjs run "Add a --shout flag" --harness opencode --harness-model google/gemini-3.6-flash
node /path/to/areteloop/plugin/runner/cli.mjs roadmap docs/SPEC.md --auto --until M1 --harness codex
node /path/to/areteloop/plugin/runner/cli.mjs status
```

### In Codex

The plugin has a Codex side too: a manifest and five skills (`run`, `roadmap`, `resume`, `status`, `stop`) that call this runner for you.

```sh
codex plugin marketplace add kiyeonjeon21/areteloop
codex plugin add areteloop@areteloop
```

Ask Codex to use areteloop, or pick a skill with `$`.
The start and stop commands run outside Codex's sandbox, so Codex asks you to approve them; without that approval nothing starts, and you can run the same command in a terminal.
The run goes on in the background: ask for the areteloop status whenever you like.
What the run may do is bounded by each step's own sandbox and the checks described below, not by the approval of the start command.

To update, run `codex plugin marketplace upgrade areteloop`, then `codex plugin add areteloop@areteloop` again.
The phase skills of Claude Code (`define`, `plan`, `build` and the others) are not offered; `--mode plan` makes a plan only.

### How each tool is called

| Tool | How the runner calls it | Answer format | Sandbox |
|---|---|---|---|
| Codex (`codex exec`) | one ephemeral session per agent | enforced by `--output-schema` (converted to OpenAI's strict form) | read-only for the definer, planner, reviewer, roadmapper, scoper and shipper; the workspace for the tester and judge; the workspace and `.git` for the builder and simplifier |
| OpenCode (`opencode run`) | one session per agent; needs `--harness-model` | asked for in the prompt, checked by the runner | none of its own: read-only roles use its `plan` agent |
| Claude Code (`claude -p`) | one session per agent | asked for in the prompt, checked by the runner | read-only roles get no edit tools |

`--detach` starts the run in the background and returns at once with the run id, the branch and the path of the log (`runner.log` in the run's directory).
The run goes on when the terminal or the coding tool that started it is closed.
`status` names the runner's process and says whether it is still working; `stop` ends it together with the agents it started, and `stop --after-milestone` lets a roadmap finish its current milestone.
While a runner works on a run, nothing else starts or resumes in that repository.

With `-` in place of the text, the requirement and areteloop's own flags are read from standard input, so no shell quoting touches them; the runner's flags (`--harness`, `--harness-model`, `--agent-timeout`, `--detach`) stay on the command line:

```sh
node /path/to/areteloop/plugin/runner/cli.mjs run - --harness codex --detach < requirement.txt
```

The runner refuses to start inside Codex's sandbox: its agents need the network and set up a sandbox of their own, which macOS refuses within another.
Run it in a terminal, or approve running it outside the sandbox.
Like the plugin, the runner keeps the machine from idle sleep while a run works (see `keepAwake`).

`--agent-timeout MINUTES` limits how long one agent call may run; the default is 240 minutes (4 hours).
A call still running at the limit is ended, and the run stops with `agent_timeout`: its detail names the role and the limit, the call is not retried, and no later agent runs.
Raise the limit or split the work into smaller requirements, then resume.
Stopping the runner with Ctrl-C, SIGTERM or SIGHUP also stops the agents it started: each gets SIGTERM, and SIGKILL after 2 seconds.

`--model ROLE=MODEL` and the configuration's `models` choose a model per role in the runner too.
Each agent call asks for the role's own model first, then `--harness-model` (or `ARETELOOP_HARNESS_MODEL`), then the tool's own default.
A role model of `inherit` means no role model.
A role model cannot contain `/`, so OpenCode's `provider/model` names go through `--harness-model`.
When a role's model gives no answer, the workflow calls that role again without it, which reaches the run model or the default.
At the start and on resume the runner prints one line, `models: definer=... (role), planner=... (run), ...`, with each role's model and where it came from.
That line is the plan; `usage.jsonl` records what each call used.
Each `usage.jsonl` line of an agent call carries `model` with three fields:

- `requested`: the model the call asked the tool for, or `null` for the tool's default.
- `source`: `role`, `run` or `default`, the step of the order above it came from.
- `reported`: the model the tool says it used.
  For Claude Code it is every key of `modelUsage` in its answer, joined by commas when the session used more than one model.
  Codex does not report the model it used, so there it is `"unknown"`, and so it is for OpenCode, whose events have not been verified to name one.

What is different from the plugin:

- There is no hook that sees each command before it runs. Each tool's sandbox is the first guard, and the runner compares git and run state before and after every agent call: a read-only role that moves HEAD or changes a tracked file, a builder that leaves the run branch, rewrites history, touches a tag or commits with an AI co-author trailer (unless `allowCoAuthorTrailer` is set), or any agent that touches areteloop's run state stops the run with `guard_violation`, and its output is not used.
- An answer is validated against its schema and screened by the plugin hook's own checks (commands the tester's guard would refuse, a builder's HEAD, the budget answer, a stop request); a rejected answer is sent back with the reasons, up to three times.
- Rules that the plugin's guard applies to single commands, such as leaving slow test suites to the tester or refusing `git push`, are only instructions here; the before-and-after check catches what changes git or run state, not what a command costs.
- `--mode pr` is not supported yet: the runner refuses it. Push the run branch yourself.
- Lanes are built one at a time in one working tree (`--max-parallel` is 1).
- With other repositories registered (`multiRepo`), a builder runs in the repository it works in, and every other agent in the primary. Codex opens its sandbox to that repository and its `.git`, and the tester and judge also to the other writable repositories, never to read-only ones; Codex reads every directory in any mode. Claude Code gets the other repositories with `--add-dir`. OpenCode has no sandbox. The before-and-after check covers every registered repository: an agent that changes one it was not working in stops the run, except for untracked output a tester or judge leaves in another writable repository. Codex's sandbox also lets every role write to `/tmp` and `$TMPDIR` (git needs them to sign commits), so a repository kept there is protected only by that check.
- There is no interactive question about a first commit: pass `--init-commit`.
- Cursor's command-line agent is not supported: its documentation now leads to a different product, so its interface could not be confirmed. Antigravity's CLI (`agy`) is planned.

## Reading results

`/areteloop:status` prints the run's status, termination reason, latest verification commands with exit codes, judge verdicts, unresolved issues and next steps.
`/areteloop:status --json` prints everything as JSON.

The report separates the current attempt from earlier ones.
It shows when the current attempt started and when each step was recorded.
A result from an earlier attempt is shown as one line, not as the current detail, and a milestone being retried shows `retrying (last attempt: <reason>)`.
While a run works, the report names the last finished step and, below it, any command an agent is running now and for how long (`Running now: tester, \`make e2e\` for 9 min`, or seconds under a minute), or the last command an agent ran after that step.
These come from the agents' shell commands as the plugin's hook saw them start and end, so an agent that is only reading files or thinking shows no command until its next one.
When a running run has recorded nothing for 30 minutes, neither a step nor a command, the report says so; a command still running is not "nothing".
A long step can take that long, but if the workflow is gone (the session ended, the computer slept, or you stopped it), run `/areteloop:stop`; `/areteloop:resume` also closes an interrupted attempt before it starts the next one.
The raw evidence is in `.git/areteloop/runs/<run id>/` (the report prints the exact path):

- `run.json`: requirement, mode, limits, models, branches, and start, end and duration of each phase invocation.
- `events.jsonl`: every agent's validated output (specification, plan, test results with exit codes, review findings, judge verdicts), recorded by the plugin hook.
- `result.json`: the final workflow result, written by the plugin hook when the workflow records its report.
- `usage.jsonl`: one line per agent call, with its role, turns and tokens; under the standalone runner also the model it asked for and the one the tool reported (see Other coding tools).

Termination reasons:

| Reason | Meaning |
|---|---|
| `quality_gate_passed` | Every gate condition held; the branch is ready or the draft PR is open. |
| `plan_only` | Plan mode finished. |
| `roadmap_only` | The milestones are listed; run `/areteloop:resume` to build them. |
| `milestone_failed` | A milestone did not pass its gate; later milestones did not run. |
| `invalid_roadmap` | The roadmap had no milestones, too many, duplicate ids or forward dependencies. |
| `needs_clarification` | The requirement is ambiguous in a way that matters; answer with `/areteloop:resume <answers>`. |
| `max_iterations`, `no_progress`, `repeated_failure` | The loop stopped without passing. |
| `judge_blocked` | The judge found a blocker code cannot fix, such as missing credentials. |
| `no_verification_command` | No way to verify the work was found or set up. |
| `dirty_worktree`, `missing_github_auth`, `missing_remote` | A precondition failed; nothing ran. |
| `max_agents`, `budget_exhausted` | A resource limit was reached. |
| `budget_reached` | The run reached `--max-minutes` or a token limit. Passed milestones are kept; resume with a higher limit continues. |
| `stopped_by_user`, `interrupted` | The workflow was stopped (`/areteloop:stop`) or disappeared before recording a result; `/areteloop:resume` continues. |
| `check_blocked` | A required check is refused by areteloop's guard, so it can never run. Resume with a replacement command in your answer. |
| `check_environment` | A required check could not run because of the machine, not the code, for example a locked screen in front of a UI test. Fix it and resume; for unattended checks that open windows on macOS, set `"keepAwake": "display"`. |
| `screen_checks_waiting` | With `"screenChecks": "ask"`, the run is ready to run checks that take the screen, keyboard and mouse, and says which and for about how long. Resume when the machine is free; they run then. Passed milestones are kept. |
| `check_invalid` | A required check is still rejected by its own tool (for example an unknown option), or a builder still finds it cannot pass whatever the code does, after the planner revised it. Resume with the corrected command. |
| `stopped_after_milestone` | The roadmap stopped after the milestone you named with `--until`, or after the one in progress when you ran `/areteloop:stop --after-milestone`. Resume to build the rest. |
| `unknown_milestone` | `--until` named no milestone of the roadmap; nothing was built. |
| `check_timeout` | A required check was still running at the longest time limit, 30 minutes. Resume: the planner splits it into parts that each fit, with a check that they cover it; name the groups in your answer if you know them. A required check that took more than 15 minutes is split this way before anything is built. |
| `agent_failure`, `invalid_agent_output`, `build_failed`, `revert_failed`, `ship_failed`, `unrecoverable_error` | Something failed that a retry did not fix. |

## Local development

```sh
git clone https://github.com/kiyeonjeon21/areteloop && cd areteloop
npm test                                  # deterministic tests, no Claude calls
npm run check                             # also validates the plugin and marketplace
claude --plugin-dir plugin                # load the working copy in a session
```

In a session started with `--plugin-dir`, run `/reload-plugins` after editing.
