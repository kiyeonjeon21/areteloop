# Design decisions

Each decision lists the choice, the reason, and what was rejected.

## Orchestration lives in one native workflow

**Choice.** `plugin/workflows/loop.js` owns every transition, counter, gate and termination rule.
Skills only prepare inputs and store outputs.

**Why.** Claude Code workflows run plain JavaScript deterministically and can ship in a plugin.
Loops written as instructions to a model can be skipped, reordered or declared finished early.

**Rejected.** A Stop-hook loop in the style of ralph-loop: completion is self-reported.
A model-driven orchestrator agent: control flow would be prompt-based.
An external runner using `claude -p`: an extra process and dependency for what the platform already does.

## The gate is computed in code, and the judge can only add failures

**Choice.** `gateOf()` passes only when every required check passed (or failed identically at the baseline), the working tree is clean, no blocking finding remains, every required acceptance criterion is `met` in the judge's evaluation, the judge marks no unrelated change or unjustified complexity as blocking, and the verdict is PASS.
When objective checks fail, the reviewer and judge are not called at all.

**Why.** "Evidence over claims": an LLM verdict must never override a failing test.
The judge's confidence score is recorded but has no effect.

**Also.** A tester report of `passed` with a non-zero exit code is treated as failed.
A planned check the tester did not report is treated as an error.
A review finding blocks only when it is `critical` or `high`, marked blocking, and carries evidence and a file.
Up to and including 0.18.0, every unrelated change the judge listed closed the gate and was reverted, even one it called harmless: in 7 of 236 recorded verdicts a PASS was held back that way, and in 4 of them nothing else was wrong ([#142](https://github.com/kiyeonjeon21/areteloop/issues/142)).
The judge now decides for each one whether it must go, and says why; the ones that may stay are listed in the report for the user.

**Rejected.** Letting the lists close the gate only when the verdict is not PASS: a risky unrelated change would pass whenever the judge forgot to fail it, and no decision about it would be recorded.

## The project's own guides are read at the base commit

**Choice.** `prepare` lists the project's `verify` and `verify-*` skills and its `REVIEW.md` files in the commit the run started from, and passes only their paths on.
The definer, scoper, builder, judge and reviewer are told to read them with `git show <base>:<path>` ([#145](https://github.com/kiyeonjeon21/areteloop/issues/145)).

**Why.** People write down how their product is started and looked at once; without it each run's agents work it out again, or observe less.
A judge must not read its instructions from the files it judges: a builder may edit them, so the version from before the run is the one that counts.
The commit never changes, so a resume finds the same files without any stored state.

**Rejected.** Putting their text into the prompts: it would be repeated in every call, and most of it does not concern the change at hand.
Giving agents the Skill tool: it loads the working tree's version.

## Ship is unreachable without PASS, twice over

**Choice.** `ship()` is called only from the passing branch, and also throws if the gate it receives is not passing.
Separately, the guard denies `git push` and `gh pr create` unless the latest judge verdict recorded by the hook is PASS and the run is in `pr` mode.

**Why.** The irreversible action has two independent locks: one in the workflow, one in a hook that reads evidence the agents cannot write.

## Evidence is captured by a hook, not by agents

**Choice.** A `PostToolUse` hook on `StructuredOutput` appends every areteloop agent's validated output to `events.jsonl`.
Schema constants stamp each output with run id, phase and iteration.

**Why.** Workflow scripts cannot write files, and asking an agent to save evidence would make the record self-reported.
The hook sees the exact object the runtime validated.
Before an output is accepted, the hook also checks what code can check: a builder's `headSha` must be the real `HEAD` of its working directory, and a malformed one is refused by the schema's pattern, so either is corrected and resubmitted instead of halting the run ([#21](https://github.com/kiyeonjeon21/areteloop/issues/21)).

## Remediation is targeted and generated in code

**Choice.** After a failed gate, `remediationTasks()` turns failing checks, blocking findings, the judge's required fixes and unmet criteria into fix tasks.
The builder receives only those.
The loop returns to Define or Plan only when the judge names `requirements` or `architecture` as the root cause, at most once each.

**Why.** Rerunning the whole pipeline wastes work and can undo what was right.
A planner call for remediation would add cost without adding information the evidence does not already contain.

## Progress is measured, not judged

**Choice.** Each failed iteration produces a failure signature (the sorted gate reasons) and a score (their count).
The run stops with `repeated_failure` when the signature is unchanged from the previous iteration, and with `no_progress` after `maxStalled` (default 2) iterations without a lower score.

**Why.** Failing checks, open findings and unmet criteria are objective. An LLM's sense of progress is not.

## Simplify runs once, after the first clean review

**Choice.** The simplifier runs once per run, only when checks pass and no blocking finding is open.
If it changes code, verification runs again; a regression is reverted with `git revert` and verified once more.

**Why.** Simplifying failing code mixes two problems.
Running it every iteration would churn code that already passed review.

**Across repositories.** With several writable repositories, one simplifier runs in each repository the run changed, a repository others use first, like the builders. The checks then run once, even when every change was documentation: the documentation-only shortcut relies on the primary's tested HEAD, and keeping one per repository was not worth the saved test pass. When they fail, every simplification is reverted, the last first, and the checks run again. Finding which repository's simplification broke them would take a test pass per repository, and a simplification is optional by nature.

## Parallelism only for declared, disjoint work

**Choice.** Tasks are ordered into dependency waves.
Within a wave, tasks whose declared files overlap (including parent directories) share a lane.
Only the first build of a run uses parallel worktree lanes, and only when a wave has at least two lanes that are not `small`, and every task declares its files.
Otherwise the wave is built in one call in the main tree. Remediation always runs sequentially in the main tree.
A parallel group is integrated by one builder call that merges its lanes in order and stops at the first conflict; the lanes from the conflict on are rebuilt sequentially.

**Why.** Parallel builds are only safe when the work is truly independent.
Fixes are usually interrelated, and conflicts cost more than they save.
On small requirements, splitting saved no time: a one-function change took three to four build calls and two integration calls, while a single session finished in under a minute, and in one real run build and integration were 7 of 18 agent calls for a 7-line change ([#22](https://github.com/kiyeonjeon21/areteloop/issues/22)).
The planner now makes one task for a small change, and keeps documentation with the code it describes.

## Model strategy uses aliases, with one fallback step

**Choice.** Agent files use aliases: `fable` for definer, planner and judge, `opus` for builder, reviewer and simplifier, `sonnet` for tester and shipper.
Users override per role with `--model ROLE=MODEL` or `models` in `.claude/areteloop.json`.
If a call returns no result, the workflow retries it once on the agent's default (when an override was set) and then on the session model (`inherit`), and reports each fallback.

**Why.** Aliases follow the newest model of each family, and Claude Code's own model settings (`ANTHROPIC_DEFAULT_*_MODEL`, `availableModels`, `fallbackModel`, `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL`) keep working.
The judge's default model family differs from the builder's, so the verdict does not come from the same model that wrote the code.
Model names are validated against a strict pattern before they reach the workflow.

## Configuration is three optional layers

**Choice.** `~/.claude/areteloop.json`, then `<repo>/.claude/areteloop.json`, then command-line flags.
Keys: `mode`, `limits`, `models`. Unknown keys and out-of-range values are errors.

**Why.** Reasonable defaults with no setup, team defaults in the repository, and one-off overrides.
Plugin `userConfig` was not used: its values are not visible to the skill's scripts, and install never prompts for them.

## State lives in the git directory

**Choice.** Run state is written to `<git common dir>/areteloop/`, normally `.git/areteloop/`.

**Why.** It is local to the repository and shared by its worktrees, it can never be committed, and it does not appear as a working-tree change. A first version used `.areteloop/` in the working tree: in interactive sessions, Claude Code showed a diff of every state file after each script call.

**Rejected.** `${CLAUDE_PLUGIN_DATA}`: it is not in the Bash tool's environment, it is deleted on uninstall, and it separates the evidence from the repository it belongs to.

## The model never transcribes data

**Choice.** `state.mjs prepare <phase>` receives the user's raw arguments as plain text and parses flags itself. The final report is recorded by the hook from recorder agents whose schemas are constants, each a piece of the report small enough for auto mode's schema limit ([#143](https://github.com/kiyeonjeon21/areteloop/issues/143)), and the hook finalizes the run.

**Why.** A model that converts arguments to JSON, or copies a result into a command, can mistype it. JSON in a heredoc is also flagged by Claude Code as possible obfuscation and asks for approval even when `allowed-tools` matches. Both steps are now deterministic.

**Rejected.** Writing the report from the main session: it costs a later-turn command that asks for permission in the default mode, and it is lost if the session ends first.

The same holds for the workflow args.
`prepare` stores them in the run's `args.json` and prints only a reference, `{areteloopArgs: {runId, attempt}}`, which the main session passes to the Workflow tool.
The plugin's `PreToolUse` hook replaces the reference with the stored args through `updatedInput`, without a permission decision, so the user's permission rules still decide the call.
Before, a resume made the main session read and re-type 60 to 75 KB of JSON ([#10](https://github.com/kiyeonjeon21/areteloop/issues/10)), costing tens of thousands of tokens and risking a silent difference.
A reference the hook did not expand (stale attempt, other run, hooks disabled) reaches the workflow unchanged, and the workflow stops with `invalid_args` before dispatching anything.

## Resume uses recorded evidence

**Choice.** `/areteloop:resume` rebuilds workflow args from `events.jsonl`: the specification (unless it still had open questions), the plan, the baseline, tasks finished in the main tree, and the number of iterations used.

**Why.** Native `resumeFromRunId` only works within the same session.
Evidence-based resume works across sessions and machines' restarts, and never repeats a recorded build.
Tasks finished only in a worktree are rebuilt, because their merge may not have happened.

## Roadmaps reuse the loop instead of extending it

**Choice.** `milestones.js` only orders milestones and decides when to stop; each milestone runs the unchanged `loop` workflow as a child workflow, and the loop only learns to skip shipping for all but the last milestone.

**Why.** The gate, remediation and termination logic exists once. A milestone cannot pass any other way than a normal run does.

**Rejected.** Branch and pull request per milestone: stacked branches need rebasing when an earlier one changes, and the guard and resume would have to track several branches.

## Only project-wide checks carry between milestones

**Choice.** Checks of kind `test`, `lint`, `typecheck` and `build` stay required in later milestones; `e2e` and `other` probes stay with their milestone.

**Why.** A real roadmap run showed the first milestone's planner adding a probe that a later option was absent. Carrying every check made the next milestone impossible, and the builder correctly refused to game it. Regression protection comes from the project's test suite, which every milestone extends.

## A roadmap stops at the first failed milestone

**Choice.** No automatic re-planning of the remaining milestones.

**Why.** Later milestones build on earlier ones; continuing past a failure would build on code that did not pass its gate. Resume retries the failed milestone with a full iteration budget and never rebuilds a passed one.

## New projects start with a confirmed first commit

**Choice.** The skills offer `git init` and an initial commit only after the user confirms, show the files first, and refuse secrets, dependency folders, the home directory and the filesystem root.

**Why.** Every run needs a base commit, and creating one is a change to the user's directory that only the user should approve.

## Workflows never share a name with a skill

**Choice.** The roadmap workflow is `milestones`, not `roadmap`, and a test fails if any workflow takes a skill's name.

**Why.** A plugin workflow and a skill with the same name share the slash command, and the workflow then starts without the skill's preparation. This happened in a real session before the rename.

## Starting from conversation, only by name

**Choice.** `run`, `roadmap`, `resume`, `status` and `stop` can be started by Claude, but their descriptions limit this to requests that mention areteloop, and say which flags to pass only when asked for. The step-by-step skills, including `ship`, keep `disable-model-invocation`.

**Why.** Users want to say "areteloop로 만들어줘" without learning syntax, but an autonomous run that creates branches and commits must never start from an ordinary request.
Claude writes a skill's arguments before it reads the skill, so the flag guidance has to be in the description: in testing, Claude invented a `--plan-only` flag until the description listed the real ones.
The existing confirmations stay: the default permission mode asks before using the skill, and the first-commit and dirty-tree checks are unchanged.

## Agent commits carry no AI co-author trailer by default

**Choice.** The guard denies a builder's or simplifier's `git commit` whose message has a `Co-Authored-By:` trailer naming Claude or an `@anthropic.com` address, and tells the agent to commit again without it. `allowCoAuthorTrailer: true` in `areteloop.json` turns the check off.

**Why.** The agents' prompts already said to follow the user's commit rules in CLAUDE.md, but in two real 0.2.1 runs 8 builder commits in one and 48 of 92 in the other still carried the trailer, and both branches had to be rewritten before merging.
History is never rewritten in a run, so the message has to be right when the commit is made, which only a check in code can ensure.
Blocking by default matches what a user who never configured anything gets from areteloop's own rules; a user who wants the trailer can allow it in one line.
A person's co-author trailer and a message that merely mentions the word are not affected.
The same applies to a `Claude-Session:` trailer and a "Generated with Claude Code" line (#76): in a 12-milestone roadmap four simplifier commits carried `Claude-Session:` after the session was told to add it to every commit, and the branch had to be rewritten.
A commit that gets through anyway is caught when its builder or simplifier reports, and the agent removes the line by amending that newest, unpushed commit with nothing staged; that is the only amend the guard allows, because it changes the message and nothing else before anyone has the commit.

## Read-only roles leave the tree as the tester found it

**Choice.** After a test pass that found the tree clean, the hook refuses a reviewer's or judge's report while `git status` shows changes, and lists them. The agent undoes exactly what its command wrote: the guard lets a read-only role restore files that are currently modified, named one by one, and move new untracked files into the scratch directory, and nothing else. The judge and reviewer are told to give every tool its output directory.

**Why.** A judge ran the project's picture tool to check that it reshoots eight pictures; a second run without its output argument wrote into `public/`, the judge killed it and still returned PASS, and the roadmap ended with `ship_failed` after every gate had passed ([#72](https://github.com/kiyeonjeon21/areteloop/issues/72)).

**Rejected.** Restoring the files automatically in the hook: the change might be the user's own edit made at the same moment, and the agent that ran the command knows what it wrote. Refusing every command that might write: the judge has to run the product to look at it.

## A check that cannot run is not a failing check

**Choice.** The tester reports why a check could not run (`blocked`, `usage`, `shell`, `missing_tool`, `other`). A blocked or rejected required check goes back to the planner, never to a builder, and stops the run with `check_blocked` or `check_invalid` when revising it does not help. A builder may also name a check whose own command is wrong (`brokenChecks`), which goes to the planner within the same single revision: in a real run a planner's `node -e` check broke its own quoting, the tester reported it as failing, and the builder, rightly unable to fix it, stopped the run with `build_failed`. The builder cannot change the check itself, and the revised command is still decided by the tester's exit code. The hook screens the planner's checks against the tester's guard, and the tester's report against the guard, before either is accepted.

**Why.** In a real roadmap run, a planned check the guard refused came back as `error`, counted as a failing check, and stopped the milestone twice with `repeated_failure`, although every real check passed; another run spent iterations trying to fix code for a Playwright command that read the spec paths as project names ([#2](https://github.com/kiyeonjeon21/areteloop/issues/2), [#8](https://github.com/kiyeonjeon21/areteloop/issues/8)).
A builder can only change code, so sending it a command problem wastes iterations and blames the milestone.
The guard's decision is deterministic, so checking it in the hook costs nothing and catches the problem before any build.
Resume answers used to be stored without reaching a stored plan; now they revise its checks, so "fix the check, then resume" works.
In an Expo roadmap, zsh rejected an unquoted `--include=*.ts`; the tester called it a failing check, and a builder that could not fix it ended the milestone with `build_failed` ([#55](https://github.com/kiyeonjeon21/areteloop/issues/55)).
So the planner is told the user's shell, a shell rejection is its own kind that goes to the planner, and the hook sends back a test report whose output shows the shell's rejection message under a failing check.
In an unattended macOS roadmap the display slept and the session locked, and every UI test then failed at launch; the failures went to builders, although no code change could fix them ([#111](https://github.com/kiyeonjeon21/areteloop/issues/111)). A check the machine kept from running is its own kind, `environment`, and stops the run with `check_environment`, at baseline or in the Test phase, so the user fixes the machine and resumes. The tester tells a locked screen from `ioreg`; the plugin cannot check that claim, but it only stops the run, so it can never let a change through.

**Rejected.** Classifying a usage error from exit codes alone: tools use the same exit code for usage errors and test failures, so the tester's reading of the output is needed. A run that the tester misreads still fails safely, because an unrunnable check never counts as passing.

## A resume answer is built before anything is tested

**Choice.** When a run is resumed with an answer and every planned task is done, the planner turns the answer into tasks and checks in one call.
It also gets the judge's last required fixes, and returns a task for each one that HEAD still lacks.
Those tasks are built before the first test pass.
The first pass of a resume does not run a check again that passed on the same commit with the same command; the report and `/areteloop:status` name those checks and the commit.
A check that failed there runs again, because the user may have fixed the machine and not the code.
Runs with registered repositories reuse nothing here, since a result also depends on where the other repositories are.

**Why.** The answer used to reach only the checks.
Three resumes of one roadmap spent 262 minutes testing commits that already had results before a builder saw the answer, and it was built only because the planner had added checks that had to fail (#124).

**Rejected.** Sending the answer straight to a builder: the planner decides whether it concerns the code, a check or neither, and its tasks are what the judge measures unrelated changes against.

## Only a revision changes a carried check's command, and the judge sees it

**Choice.** A milestone keeps the checks of earlier milestones by name.
When the planner revises the checks and returns a carried one with another command, the new command replaces the old one, in this milestone, in the ones after it, and on resume.
A first plan that reuses a carried name with another command changes nothing: the carried command stays, and the log says so.
A new command that exits 0 whatever it shows is refused.
The judge gets every changed command next to the old one and fails a change that verifies less; the milestone's record, the final report and `/areteloop:status` name both.
When a revision keeps the command that could not run, the run stops with `check_invalid` or `check_blocked` before another test pass.

**Why.** The carried copy always won, so a planner's correction was dropped without a log line: a milestone failed twice over a missing flag the planner had added every time, after test passes of 141 and 99 minutes that could not have passed (#123).
A first plan's planner is not shown the carried commands, so the same name there may be a coincidence with a narrower command; in a revision it has the command that ran in front of it.

**Rejected.** Letting any plan replace a carried command: that would weaken an earlier milestone's check by accident, with only the judge to notice.

## Budgets are checked at boundaries, and time comes from the hook

**Choice.** `--max-minutes` and the token limits (`--max-tokens`, `--max-work-tokens`, `--max-total-tokens`) limit a whole run, across attempts.
Both are checked before each milestone and between iterations.
With a limit, every agent's stamp carries `withinBudget`, which the hook accepts only when it is true: working time from the run's recorded attempts, and output tokens measured from the agents' transcripts.
The workflow reads the latest answer.

Until 0.4.1 a recorder agent was started before each milestone and iteration only to carry that answer, and tokens came from the runtime's `budget.spent()`.
One four-milestone roadmap spawned the recorder 15 times, 12% of its agents ([#36](https://github.com/kiyeonjeon21/areteloop/issues/36)), and in interactive sessions `budget.spent()` does not start at 0, so its totals were not the run's ([#34](https://github.com/kiyeonjeon21/areteloop/issues/34)).

**Why.** A roadmap run took 5.4 hours and about 4.7 million subagent tokens with no estimate, limit or progress, while the user worried about a weekly usage limit ([#5](https://github.com/kiyeonjeon21/areteloop/issues/5)).
Stopping at a boundary keeps every recorded step usable by resume.
The workflow cannot read a clock, and asking an agent for the time would be a claim; the hook already proved that refusing a structured output makes an agent submit the correct one, so the answer is computed in code and only carried by the agent.

**Rejected.** One workflow call per milestone, so the session could post progress in between: the order of milestones would move from code into the prompt, and each call could ask for permission again.
A total-agent cap instead of tokens: the runtime reports output tokens directly, which is closer to what users pay for.

## Token limits name what they count, and an overrun is reported

**Choice.** Three token limits: output (`--max-tokens`), work (uncached input, cache writes and output) and total (work and cache reads).
Each is named with its unit when the run starts, in status, and in the stop.
An overrun is reported with the limit, what was used, how far over, and the role whose call took the run past it, whatever the gate decided.
Resume refuses a run already at a limit until the limit is raised.
The standalone runner checks the limits before every agent call, retries included, not only at boundaries: it starts no call past a limit, and the call in flight when the limit was crossed finishes.

**Why.** In a Codex run with `--max-tokens 2m`, the output limit was never reached while the run used dozens of times as many input and cache tokens, and the report called it a token limit without saying which tokens ([#103](https://github.com/kiyeonjeon21/areteloop/issues/103)).
Input that the tool processes afresh is what grows with a large repository and many turns, so it needs a limit of its own; cache reads are cheaper but still count against some plans, so a total limit is there too.
A resume with an unchanged limit would start another agent past it, which only adds to the overrun.
The runner sees every call, so it can stop before one; the plugin can only stop at a boundary, through the `withinBudget` stamp.
A retry in the runner is a new call that does the whole job again, so it is refused too, even the one that would only report `withinBudget` false: its answer is lost, and resume repeats that step, which costs no more than the retry would have.

**Rejected.** Counting cache reads in the work limit: a long session rereads its whole context every turn from the cache, which would make the work limit grow with the number of turns rather than with the work.

## What users notice is part of the gate

**Choice.** The specification lists `userVisibleChanges`, and the gate stays closed until the judge reports each one `met` from checking it as a user would. Open-ended requests are explored first and stop at a list of problems for the user to choose from, even with `--auto`. Status reports the product-versus-tests split of the change, as information only.

**Why.** A seven-milestone roadmap to "improve the whole site, UI included" passed every gate, and 72% of its 8,446 added lines were tests, while the problems users hit right after (a new project that looked hung, answer buttons that recorded the wrong thing, a form that gave no confirmation) were never found ([#4](https://github.com/kiyeonjeon21/areteloop/issues/4)).
Criteria checkable by a read-only judge with commands made the loop optimize for assertions, and nothing in the result showed that the outcome was thin.
Stating the user-facing change first, and having the judge look at it, keeps the point of the work in the gate without removing any objective check.

**Rejected.** Failing a run when tests dominate the diff: a ratio is a weak, subjective signal, and the gate never lets such a signal override evidence. Exploring the product inside every run: it costs time, and only open-ended requests need it.

## The baseline measures the project, not the change

**Choice.** The baseline runs only project-wide checks; probes for the change run from the first test after the build. Every check has a time limit that the tester passes to the Bash tool.

**Why.** In a real run, a probe for a feature not yet written matched no test, the test file never exited, and the baseline sat in one Bash call until the 10-minute tool timeout, 801 of the run's 1735 seconds ([#24](https://github.com/kiyeonjeon21/areteloop/issues/24)).
A probe on unchanged code can only fail, so it adds no information, and the gate never needed it: pre-existing failures are only those the baseline recorded.

## Small work takes a light path, with the same gate

**Choice.** A single run starts with a scoper (Sonnet) that writes the specification and a plan and judges the size. When the plan is one task on at most 8 files with a required check, and the scoper says small, the run skips the separate definer and planner calls, builds once, and skips simplify. The reviewer and judge keep their models, and the gate is unchanged. `--light`, `--full` and `path` override the choice.

**Why.** On three small, well-specified requirements, areteloop cost 8 to 11 times a single session and took 7 to 9 times as long, with the same hidden-test results; every run paid every stage whatever the change's size ([#23](https://github.com/kiyeonjeon21/areteloop/issues/23)).
The same measurements showed where quality came from: a strong reviewer caught a catastrophic-backtracking regex that a Sonnet reviewer and most single sessions shipped. So the light path cuts the definer, planner, decomposition, integration and simplify calls, not review or judgement.
The size check is in code as well as in the scoper's answer, so a scoper that misjudges a multi-task plan still sends it to the full path.

**Rejected.** Cheaper models for the reviewer and judge: they are where the loop catches what a single session misses. Skipping review for small diffs: the measured defect was in a one-function change.

## Slow checks run once per pass, by the tester

**Choice.** A check is slow when the plan says so, when it is an end-to-end check, or when the tester measured it at a minute or more. Builders, the simplifier and the judge are told not to run slow checks in full, and the guard refuses their exact commands. The tester runs them once per pass, and runs a failing one a second time on its own before it counts. The judge gets the tester's results with their HEAD and is told not to re-run them. From the second iteration, the reviewer and judge are given their previous findings and the diff since then.

**Why.** In a five-milestone roadmap with a 20-minute Playwright suite, the suite was started about 230 times: 154 times by builders, 50 by testers and 22 by judges ([#37](https://github.com/kiyeonjeon21/areteloop/issues/37)).
A two-line client fix took over two hours, almost all of it the same suites run by the builder, then the tester, then the judge.
Parallel worktrees running the suite at once also made it flaky, which produced failing checks and more full runs.
The tester's run is the evidence the gate uses, so the other runs added time without adding evidence.

**Rejected.** Re-running only the checks that cover the files a fix touched: the tester's full pass is still needed once, and with the other roles no longer running suites, a fix iteration already costs one full pass. Deciding coverage per file would be a guess.
A guard on every variant of a slow command: a narrower run (one spec file) is exactly what a builder should do, so only the exact command is refused.

A slow build is not a suite (#64). In a real iOS roadmap the planner made the Release build a slow check, the guard refused it to builders, and in both milestones the builder wrote the screen and its Maestro flow without ever seeing the app it changed, reporting `partial`; mistakes would surface only an iteration later.
So builders and the simplifier may run a check of kind `build`, once before they finish; the judge still looks at what the tester built and installed. A command counts as a build when any plan in the run called it one: the same planner labelled the same build `build` in M1 and `e2e` in M2.
Not in parallel worktree lanes: they share one device, and a fresh worktree has no generated native project, so each build would be a full one.
The rule reached a milestone from the definer's side too (#75): its criteria asked for documents listing test counts "from an actual `make test` run" and a fresh-clone run, which only a builder could write and which the guard refused to builders; the milestone failed twice with every check green. Now the definer, planner and scoper are told that results are the tester's evidence, the reviewer and judge do not block a change for a document without them, and a fresh-clone run is a check the tester runs in the scratch directory.
Rejected: a `builderMayRun` field set by the planner, which would depend on the same inconsistent labelling; and the latest plan's label only, which would refuse the build again in the next milestone.

## A test pass runs in stages, and stops where it can no longer succeed

**Choice.** After a change, the tester gets the fast checks and the builds first, then the slow checks that failed last time, then the other slow ones.
A stage runs only when every required check before it passed, apart from failures the baseline already had.
A check that did not run is listed as not run, and a pass with one never opens the gate: the judge is called only after every required check ran at that HEAD.
What was not run is neither a failure nor a lack of progress; getting past the fast checks counts as progress.
`"slowChecks": "always"` runs everything in every pass, for a project where seeing every failure at once is worth the time.
The baseline and `/areteloop:test` always run everything.

**Why.** In a roadmap whose UI suite took 80 to 95 minutes, four of 18 full passes ran the suite although a lint, a build or a `grep` had failed in the same pass: 475 minutes that could not change the outcome (#125).
The cost is one more tester call in a pass that has slow checks.

**Rejected.** Running only the slow checks the diff can affect, or the full set once per milestone: the gate means that every required check passed at the final HEAD, and a declared list of paths is a claim.

## The slow checks run once per iteration, after the review and the simplification

**Choice.** An iteration runs the fast checks, then the review, then the simplification and the fast checks again when it changed something, and only then the slow checks, once, right before the judge.
A review with blocking findings sends the work back before any slow check runs.
The reviewer is told which slow checks are still to come, so their missing results are not a finding.
A slow check that fails after a kept simplification goes to the builders like any other failure, and the trace names the simplifier's commit; a fast check the simplification broke still reverts it at once.
When a slow check cannot run as written at that point, the planner revises it and the next iteration runs it without reviewing the same commit again.
An iteration that got further than the one before it (past the fast checks to the review, or past the review to the slow checks) counts as progress, whatever it found there.
`"slowChecks": "always"`, the light path and runs with several writable repositories keep the slow checks in every pass, before the review.

**Why.** A simplification that changed one source file ran the whole UI suite a second time in the same iteration: 77, 110 and 93 minutes in the reported roadmap (#125).
The gate is unchanged: the judge still sees every required check pass at the final HEAD.

**Rejected.** Reverting a simplification when a slow check fails after it: the simplification is not known to be the cause, and the failure may be one the builders must fix anyway.

## Checks that take the screen run last, and may wait for the user

**Choice.** The planner marks a check that opens windows or takes the keyboard and mouse with `usesScreen`.
Those checks run as the last stage of a pass, together, after every other check passed.
With `"screenChecks": "ask"`, the workflow stops with `screen_checks_waiting` before each run of them, naming them and how long they took last time; resuming that run is the user's go for one run of them, on the commit the other checks just passed at.
A roadmap pauses the milestone in progress instead of failing it, and the go belongs to that milestone only.
The default, `"always"`, runs them without asking, as before.
Either way the user's `notifyCommand` hears `screen_taken` when the tester starts such a check and `screen_free` when that tester reports or stops; the plugin hook sees the tester's command before it runs and matches it to the plans' checks as the guard does, so the notice comes from the command itself, not from a guess about when a stage starts.

**Why.** An unattended run took the user's Mac without warning for an 80-minute UI suite, several times a day (#126).

**Rejected.** A time window such as `"22:00-07:00"`: the workflow cannot read the clock, and nothing can wake a stopped run at a given time.
The user's `notifyCommand` already runs when the run stops to ask, so they can resume when it suits them.

## Slow results survive a documentation commit, and git says what one is

**Choice.** When only documentation changed since the slow checks last passed, those that passed are not run again; the fast checks are.
The tester of the fast checks reports `onlyDocsSince`, and the hook accepts only the answer it computes from `git diff` between that commit and HEAD, as it does for `withinBudget`.
Documentation here is Markdown, reStructuredText and AsciiDoc outside test and fixture directories.
A `.txt` file (`requirements.txt`), an `.mdx` file and code renamed to `.md` are not.
No change at all counts too, for example after a simplification was reverted.
The judge, the report and `/areteloop:status` name the commit each reused check ran at.
Runs with registered repositories and `"slowChecks": "always"` reuse nothing.

**Why.** One iteration of a real roadmap changed two Markdown files and cost a 97-minute pass (#125).
Checks that read documents are fast ones, and those still run.

**Rejected.** Reading the builder's `filesChanged`: a claim would then decide whether a check runs.

## A check that runs past its time limit runs again with a longer one

**Choice.** A check's time limit is what the plan says (default 300 seconds), raised to twice the longest time it has taken in this run or an earlier milestone, at most 30 minutes.
Each check carries its longest finished time to later milestones.
The tester runs checks one at a time; a check longer than the Bash tool's 10-minute limit is moved to the background by Claude Code, and the tester waits for it, then stops it with `TaskStop` if it reaches its limit.
A required check still running at its limit counts as having taken at least that long, so it runs again on its own, on the same code, with twice the limit, and the other checks' results stand.
Only a check that used to finish in under half its limit is treated as hanging and goes to the builders.
A check still running at 30 minutes stops the run with `check_timeout`.

**Why.** A milestone failed with `repeated_failure` although every check passed: the world tests took 310 seconds against a 300-second limit, the full browser suite took 13.7 minutes against the Bash tool's 10-minute maximum, and builders sent to fix them found nothing to fix ([#44](https://github.com/kiyeonjeon21/areteloop/issues/44)).
Checks carried from earlier milestones had lost their limits, although the run's own evidence showed how long they took.
The Bash tool moved each timed-out suite to the background instead of stopping it, so the next suite ran next to it and both got slower.

The plugin's hook times each of the tester's Bash calls and refuses a test report whose durations are clearly shorter than it measured, because those durations now set limits and tell a hang from a long check.
In a live run, a tester reported 1 second for a 320-second suite; it had no way to time it, and the judge then distrusted the number and ran the suite again.

**Rejected.** Counting a timed-out check that later exits 0 as passed: the tester would have to wait without a limit, so a real hang could stall the run.
Asking the planner for a new limit: the evidence already gives one, and an agent call adds nothing to it.
A limit above 30 minutes: that is how long Claude Code lets a background command run in an unattended session by default.

## A check near the time limit is split before anything is built

**Choice.** A required check that has taken more than half of the 30-minute limit, in an earlier milestone, at baseline or in an earlier attempt, goes back to the planner once before any task is built (and before the baseline, when its time is already known). The planner may split it: at least two required parts that each fit, and one required check with `coverage: true` that fails unless the parts together run everything the single check ran, all naming it in `replaces`. The check itself is then dropped, even a carried one. A check the planner keeps whole still runs, and the trace records it (`checks_near_limit`). A resume carries the longest time each check took, a timeout included, so a check that ended a run with `check_timeout` is split first.

**Why.** A carried UI suite had taken 1605 seconds; the next milestone added UI tests to it, planned it as one check again, built nine tasks, and ended with `check_timeout` at the gate. The plugin knew the time, the planner knew the suite would grow, and nothing connected the two (#112).

**Rules.** `replaces` drops only a required check near the limit, and only for two required parts and a required coverage check, so a plan cannot use it to drop a check that guards earlier milestones. The coverage check is evidence like any other: its exit code, not the planner's word, proves the parts cover the suite.

**Rejected.** Stopping before the build when a check is near the limit: it may still pass, and the planner can split it without the user. A setting that raises the 30-minute limit: Claude Code stops a background command there in unattended runs.

## A composite check is replaced by its parts

**Choice.** `state.mjs` passes the root `package.json` scripts to the workflow.
Package-script commands with the same script are one command.
When a check's script is only other package scripts joined by `&&`, and at least one of those is also a check, the composite is replaced by its parts: parts already planned run once, the others become checks named after the composite, and every part is required if the composite was.

**Why.** A milestone ran `pnpm check`, which is typecheck, lint, unit, jsc and the world suite, next to each of those checks, so every pass ran the five-minute world suite twice ([#45](https://github.com/kiyeonjeon21/areteloop/issues/45)).
The merge by command from #35 could not see it, because the command strings differ.

**Rejected.** Dropping the parts and keeping the composite: a failure would then name only the composite, and the parts carry their own baselines and time measurements.
Expanding any script: one with `||`, `;`, pipes, extra arguments or environment changes does not mean the same as its parts run one by one.
Asking the planner alone: it is told not to list both, but the composite often arrives as a carried check from an earlier milestone.

## A check that cannot fail is material to read, not evidence

**Choice.** A planned check whose command is a single plain `git diff` (without `--quiet`, `--exit-code` or `--check`), `git log`, `git show`, `git status`, `cat`, `ls`, `echo`, `head`, `tail` or `wc` is moved to the plan's `readFirst`.
The reviewer and judge get that list as outputs to read, never as verification, and the report lists what was moved.
A check the plan did not require is marked `(optional)` in the report and in status.

**Why.** Plans included `git diff --stat` as checks named "main.ts did not grow (read the stat)", and the report listed them as `passed` next to real checks, so a reader would believe the constraint was verified ([#46](https://github.com/kiyeonjeon21/areteloop/issues/46)).

**Rejected.** Rejecting the plan: the planner wanted the output read, which is legitimate, and the planner is now told to write an assertive check or use `readFirst`.
Judging commands with pipes or tests: whether those can fail depends on their logic, and guessing would move real checks out of the gate.

## The user chooses where a roadmap stops

**Choice.** `--until <milestone>` on a roadmap or its resume stops after that milestone passes.
`/areteloop:stop --after-milestone` marks the running roadmap in `run.json` without stopping its workflow; the milestone record after the current milestone carries the request, through the same hook-checked stamp as the budget, and the roadmap ends there with `stopped_after_milestone`.
Both apply to one attempt: a resume clears the request and takes its own `--until`.

**Why.** A user who decided to stop after M5 of six had to watch `events.jsonl` in a loop and kill the workflow by hand; M6's definer had already started, and a slower watcher would have let it build on the branch ([#47](https://github.com/kiyeonjeon21/areteloop/issues/47)).
Checkpoints stop where the roadmapper decides, and `--max-milestones` limits the roadmap's size, not how much of it is built now.

**Rejected.** Interrupting the milestone in progress: its gate is the evidence that the work so far is sound.
Checking the request in every agent's stamp: only the boundary acts on it, and the milestone record is the one call that always runs there.

## Status never shows part of a run's cost as the whole

**Choice.** Status counts the agents that recorded output and the attempts they ran in, and says how many of them its token numbers cover when that is not all.
It first fills in agents of ended attempts that have no usage entry, from their transcripts when Claude Code still has them, matched by agent id and by the run stamp inside.
Each attempt records the plugin version that ran it.

**Why.** A roadmap created on 0.2.1 and resumed on 0.5.0 showed 115k output tokens from the latest attempts as the run's tokens; its transcripts held about 1.37m, and the header still said `plugin 0.2.1` while 0.5.0 was running ([#48](https://github.com/kiyeonjeon21/areteloop/issues/48)).

**Rejected.** Backfilling the attempt in progress: the hook records its agents when they stop, and reading a transcript still being written would count it twice or half.
A separate backfill command: the numbers would stay wrong until someone knew to run it.

## A checkpoint on the last milestone stops before ship

**Choice.** A last milestone with a checkpoint runs without its ship step and stops with `needs_review` like any other checkpoint. Resuming without an answer hands that milestone's specification and plan back, and the loop's ship-only path runs test, review and the judge again at HEAD before it ships; an answer replans as at any checkpoint.

**Why.** A roadmap with checkpoints on M2 and M5 stopped at M2 but went straight from M5's judge to ship; two of its eight pictures needed reshooting, which no test could judge ([#71](https://github.com/kiyeonjeon21/areteloop/issues/71)). The stop required milestones still to build, which is only half of what a checkpoint is for.

**Rejected.** Shipping on resume without running the gate again: time passes at a checkpoint and the user may change things, and nothing ships without a passing gate on the commit it ships.

## Waiting and measuring without running suites again

**Choice.** The guard refuses a wait loop on `pgrep -f`, `pkill -f` or `ps | grep` with a plain pattern, and every prompt says to wait on the background task's notice or its PID. The definer, planner and scoper fall under the slow-suite rule, and their prompts carry the check times measured so far.

**Why.** In one milestone the definer and the planner each waited with `until ! pgrep -f "playwright test"`; the Bash tool runs the loop as `zsh -c '<the whole command>'`, whose command line contains the pattern, so neither wait could end before the tool's limit ([#70](https://github.com/kiyeonjeon21/areteloop/issues/70)). The same milestone ran the world and browser suites three times before any build: the definer and planner ran them to measure them, and then the baseline did.

**Rejected.** Refusing a second copy of a command still running in the background: running a command again is often legitimate, and the hang came from the wait, not from the second copy.

## Results already measured on the same commit are not measured again

**Choice.** A milestone whose HEAD is the commit the previous milestone last tested uses that pass as its baseline, and runs only the project-wide checks it lacks. A simplification that changed only documentation keeps the last pass instead of running every check again. The simplifier's `filesChanged` is compared with git, not trusted.

**Why.** In one 5-milestone roadmap, every baseline after the first ran checks the previous milestone's last test pass had just run on the same commit, over an hour in all, and documentation-only simplifications re-ran the whole browser suite ([#73](https://github.com/kiyeonjeon21/areteloop/issues/73)). Both cases rest on facts git can confirm: the same commit, or a diff of documentation files only.

**Rejected.** A general cache keyed on the tree hash: it needs every check to depend only on the tree, which a check that reads a database, a simulator or the network does not.

## Shared documentation does not make tasks dependent

**Choice.** The planner puts documentation that several tasks would edit into one last task, and declares only real dependencies. A plan of three or more tasks in which some dependency links two tasks that share only documentation goes back to the planner once, with those links; whatever it answers stands.

**Why.** In a 5-milestone roadmap, the planner made a pure chain in three of the four milestones with more than one task. In one, five fixes and a docs task ran one after another although only two of them shared code: the rest shared `CLAUDE.md`, an ADR and docs they each wanted to edit ([#74](https://github.com/kiyeonjeon21/areteloop/issues/74)). The build phase was about half of the run's working time. The status now shows "tasks N, lanes M" for each milestone, so this is visible.

**Rejected.** Cutting dependencies in code: whether one task needs another's code is something only the planner can judge, and a wrong cut builds against code that does not exist yet.

## Lanes are cherry-picked, so the run branch stays linear

**Choice.** Parallel lanes reach the run branch with `git cherry-pick <group base>..<lane branch>` instead of `git merge --no-ff`. Each task's commits arrive as they are, and the run branch's existing commits are never rewritten. A lane branch, which `git branch -d` no longer sees as merged, may be force-deleted only when `git cherry` shows all its commits on HEAD.

**Why.** In a 5-milestone roadmap, 26 of the 75 commits the run branch brought to main were merge commits with no meaning for a reader, and `git bisect`, reverting one task or rewriting messages had to deal with merge parents ([#68](https://github.com/kiyeonjeon21/areteloop/issues/68)). Lanes do not share files, so a merge commit records nothing a linear history would lose. Cherry-pick gives the same result as rebasing the lane and fast-forwarding, without rewriting the lane branch.

**Rejected.** Squashing each milestone into one commit: per-task commits are what makes `git revert` and `git bisect` useful.

## A watcher keeps the machine awake while a run works

**Choice.** When a run is prepared or resumed, `state.mjs` starts one detached watcher (`awake.mjs`) for it, unless `keepAwake` is `false`. The watcher runs `caffeinate -i -w <its pid>` on macOS, or `systemd-inhibit` around `tail --pid=<its pid>` on Linux, so the inhibitor cannot outlive it. It checks the run once a minute and ends when the run is no longer running, its state is gone, or nothing was recorded for three hours. Ending, stopping or finishing a run also ends it. A minute that took far longer on the wall clock is recorded in `sleep.jsonl`, and working time leaves it out.

**Why.** Roadmaps run for hours with nobody at the keyboard, which is when a laptop sleeps; when it did, the workflow stopped, and the hours since the last step were lost until someone found, stopped and resumed the run ([#67](https://github.com/kiyeonjeon21/areteloop/issues/67)). A user who ran `caffeinate -i` by hand lost no more runs to sleep. Sleep that still happens (a closed lid) used to count as working time, and inflated milestone times and time limits.

`"keepAwake": "display"` adds `-d` on macOS, so the display stays on as well: `-i` alone let the display sleep and the session lock in an unattended run, and every UI test then failed at launch; its user kept `caffeinate -d` running by hand for the rest of the run ([#111](https://github.com/kiyeonjeon21/areteloop/issues/111)). It is not the default, because most runs need no screen. On Linux it runs the same `systemd-inhibit` command as `true`; its effect on the screen there is unverified.

**Exception.** Apart from a detached runner (below), the plugin otherwise runs no process that outlives a command. The watcher holds no data, serves nothing and writes only its pid file and `sleep.jsonl`, and the rules above end it, so a session that dies without ending the run leaves it running for at most three hours.

**Rejected.** Keeping the machine awake from the hook while agents run: hooks run only around tool calls, and a long test suite or a long model turn has none.

## A run on an older plugin says so, and the user decides when to switch

**Choice.** When a newer areteloop is installed while a run works, the first step recorded after it notes the two versions in `run.json` and runs the user's `notifyCommand` once. `/areteloop:status` shows the same line while the run is running: "areteloop X is installed, but this run is on Y ... To switch: `/areteloop:stop --after-milestone`, then `/areteloop:resume`."

**Why.** A user updated the plugin to get fixes for problems they had just seen, but the running roadmap kept its old script for hours, and nothing said so ([#69](https://github.com/kiyeonjeon21/areteloop/issues/69)). The hook runs the installed version after `/reload-plugins`, and the status command always does, so both know the newer version; the workflow cannot.

**Rejected.** Switching automatically at the next milestone: a workflow cannot replace its own script, and stopping is the user's call. The end-of-run report: the main session reports the old workflow's own return value, so the newer version's code is not there to add the line.

## Status shows what is running between recorded steps

**Choice.** The hook records every areteloop agent's shell commands as they start and end, with the agent's role, and status shows a command still running ("Running now: tester, `make ios-screenshots` for 9 min") under the last finished step. When the quality gate fails, the workflow logs why and what the next iteration fixes, and builders after the first iteration carry its number in their label, like `test #2`.

**Why.** After a judge FAIL, a tester spent ten minutes on one command in iteration 2, and status named the builder that had finished 13 minutes earlier, as if the run had stopped; `/workflows` showed nothing new after Judge ([#87](https://github.com/kiyeonjeon21/areteloop/issues/87)). The hook already saw those commands; only the tester's were kept, for its duration check.

**Rejected.** Reading the workflow runtime's journal or the agents' transcripts for the agent in progress: neither format is documented. Changing the workflow's phase list so a second iteration has phases of its own: how `/workflows` draws repeated phases was not observed, so the change could not be checked.

## Substitute evidence is declared before the judge looks

**Choice.** Each user-visible change in the specification says whether it can be checked live under the user's stated constraints. When it cannot, the definer quotes the constraint and names the evidence the judge must check instead. The judge reports how it checked each change, and the gate accepts `substitute` only for a change declared that way. When the judge could not check an undeclared change, the definer decides once, from the user's constraints only, and only those three fields of the specification may change.

**Why.** In a roadmap whose requirement kept new tables out of verification, the judge could not see one retry path live, returned it as unknown, and the run stopped for a person for about four hours, although the branch already had a test driving exactly that path ([#33](https://github.com/kiyeonjeon21/areteloop/issues/33)).
Letting the judge accept substitutes on its own would reopen the path the user-visible rule closed: a passing test standing in for what users see. Declaring the substitute up front, tied to a constraint the user wrote, keeps that decision with the user's words and visible in the report.

**Rejected.** Letting the judge accept covering tests whenever it cannot observe a change. Always stopping for the user: the evidence and the constraint were both already in the run.

## A roadmap checks its riskiest assumption first, and stops where a person must look

**Choice.** The roadmapper names the assumption that would make the rest pointless if false, and the first milestone checks it; the workflow rejects a roadmap that does not. Milestones whose output only a person can judge are checkpoints: after one passes, the roadmap stops with `needs_review`, even with `--auto`. The answer on resume replans the milestones not built yet, and the workflow checks that the built ones are kept first.

**Why.** A four-milestone roadmap for "a visitor gets an automatic draft video by email" built the page, queue, retries, failure emails and abuse limits, and every milestone passed, but nobody saw a single real draft; the project had a note that the pipeline it relied on had produced worse videos before ([#32](https://github.com/kiyeonjeon21/areteloop/issues/32)).
The constraints made the core output impossible to verify, so the loop optimized what it could verify.

**Rejected.** An `--allow-spend` amount: the plugin cannot measure or cap what a check spends, so the flag would promise more than it keeps. A bounded real check is asked for as a roadmap question, and the user's answer becomes part of the requirement.

## Other coding tools run the same scripts, and the guard checks what they left

**Choice.** A runner (`plugin/runner/`) loads the plugin's workflow scripts and supplies what Claude Code supplies to them: `agent()`, `parallel()`, `workflow()` and a budget.
Each agent call goes to another tool's headless mode through an adapter, with the role's own instructions.
The answer is validated against the same schema and screened by the hook's own checks, called directly, and evidence is recorded with the hook's own `record`.
Without a hook before each command, the guard becomes two layers: the tool's sandbox, and a comparison of git and run state before and after every agent call, which throws the output away and stops the run with `guard_violation` when a role changed what it may not.
The workflow's own retry would hand a stopped run to another agent, so after a violation every later call fails at once and the runner records the stop itself.

**Why.** Users asked for the same loop in Codex, OpenCode, Cursor and Antigravity.
All orchestration was already code that only needs `agent()`; the tests already ran it outside Claude Code.
Porting the plugin to each tool's own plugin format would have moved the loop into prompts, which areteloop exists to avoid.

**Rejected.** A guard inside each tool's hooks: Codex and Antigravity have deny hooks, OpenCode has plugins, but each needs files in the user's project or home configuration, and the before-and-after check works the same for every tool.
Parallel worktree lanes and `pr` mode in the first version: both need the runner to manage worktrees and pushes itself, and the sequential path is the one every tool can run.

## The Codex plugin only starts the runner

**Choice.** `plugin/` carries two manifests: `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json`.
The Codex one points at skills of its own (`codex/skills/`) and declares no hooks, and each skill runs one runner command.
Both tools install from the same marketplace file and get the same version.

**Why.** Codex copies only the directory the marketplace names, so the runner and the scripts it shares with Claude Code have to be in it.
The skills stay small enough that nothing about the loop is decided in a prompt.

**Rejected.** Porting the loop to Codex's own subagents and hooks: transitions and the gate would move into prompts.
Turning off the sandbox of the runner's sessions so that a run could start inside Codex's: it is the first layer of the runner's guard.
A second marketplace file for Codex: the two would drift apart.

## A detached runner records its own process

**Choice.** With `--detach` the command prepares the run, starts itself again as a process of its own, and returns once that process has recorded its pid and start time in the run's `runner.json`.
The process takes up only the attempt that was prepared for it.
`status` reports it as working, gone or not checkable; `stop` signals it, waits until it is gone, and only then marks the run stopped; a new run or a resume is refused while it works.

**Why.** A run takes minutes to hours, and a coding tool that starts one should not have to hold a command open for it.
A pid alone may have been reused by the time someone stops a run, and signalling it could end an unrelated process, so the start time must match too.
Where the start time cannot be read, as inside a coding tool's sandbox, nothing is signalled or claimed.
An agent still working after a run is marked stopped could commit to it, so stop waits.

**Rejected.** A daemon or a queue: one process per run, bounded by the run, needs neither.

The before-and-after check leaves out what other processes may write while an agent works: the keep-awake watcher's files, the runner's log, and the user's request to stop after the milestone, which used to stop the run with `guard_violation`.

## The judge observes with the project's own tools, not with screen control

**Choice.** The judge checks what users see with commands: the project's UI test tool (Maestro, Playwright), screenshots it saves in the scratch directory and reads as images, and the simulator's or emulator's own tools. areteloop does not give agents computer use or browser-control tools.

**Why.** In a comparison on planted defects, headless observers (Maestro with simulator screenshots, Playwright) found every real defect, and more, in fewer steps than Claude in Chrome and computer use. Computer use could not tap inside Xcode 27's simulator window at all. Both screen-control tools exist only in interactive sessions, so a judge that depended on them could not run headless, and its evidence could not be repeated by a command.

**Rejected.** Letting the judge use Claude in Chrome when the user turns it on: it found the same defects as Playwright but could not reach a phone-sized viewport, and it acts in the user's own browser profile. It may be worth adding later for apps that need the user's signed-in browser.

## The guard reads a literal path the command names once

**Choice.** When a command assigns a plain path to a variable as a statement of its own and then uses it (`S=<scratch>; mkdir -p $S && cat > $S/log`), the guard checks the command with the path in place of `$S`.
It does so only where the shell certainly uses that value: the assignment is at the top level, before any compound command, reached through `;`, a newline, or `&&` when everything after it also runs only through `&&`; the value is one plain word; the name is not a shell variable with its own meaning (`RANDOM`, `IFS`); every other use of the name is `$NAME` or `${NAME}`; and nothing in the command can assign a variable unseen (`eval`, `source`, `read`, `declare`, `trap` and the like).
Everywhere else the variable stays unknown, and is refused where a path must be known.
Arithmetic expansion `$(( ))` is read as arithmetic: only the command substitutions inside it are checked as commands.

**Why.** In the first runs of areteloop on its own repository, a reviewer and a judge lost several turns each to `S=<scratch>; cat > $S/x`, and a tester to `$(( $(date +%s) - S ))`, refused as a path or a program from a variable.
Both refusals were safe but wrong, and every agent that hit one tried other forms until one passed.

**Rejected.** Treating every variable assigned in the command as known.
Each condition above has a counterexample in `tests/hook.test.mjs` where the shell would write outside the scratch directory, among them a loop body that never runs, a trap, an alias, zsh's `${S::=x}` and `$S:h`, and a quoted value holding `;`.

## Resume answers belong to a milestone

**Choice.** Each `/areteloop:resume` answer is stored apart, with its time and, in a roadmap, the milestone the run continues with (none before any milestone started). A milestone's agents get the answers given before the roadmap started, for that milestone, and for milestones not passed yet, as a dated list, oldest first, that says the later answer holds. A single answer is passed as its own text. The roadmapper sees every answer when it plans again; the newest answer still goes apart as `guidance`.

**Why.** A roadmap resumed twelve times passed about 9 KB of joined answers to every later agent: repairs of checks that had passed days before, and three versions of one rule with only their wording to say which held (#113). An answer for a passed milestone is in its code and evidence, and a checkpoint's answer is in the replanned milestones' goals.

**Rejected.** A way to delete an answer on resume: a new answer that overrides an older one does the same, and the stored answers stay the record of what the user said.

## The guard reads each wrapper's options as that wrapper does

**Choice.** A wrapper that runs a program (`caffeinate`, `stdbuf`, `time`, `timeout`, `nice`, `ionice`, `env`, `exec`, `xargs`) has its own list of options that take a value, from its synopsis, short letters and long names; an attached value (`-oL`, `--output=L`) takes no word. `timeout` always takes its duration, whatever its form. `rlwrap` has too many options to list, so with any of them the command is refused.

**Why.** One list served every wrapper, so `-d`, `-s` and `-u`, values for `xargs`, `timeout` and `env`, hid the program after `caffeinate`'s flags of the same letters: `caffeinate -d git push origin main` passed for every role. The other way round, `stdbuf -o L`, `time -o out` and `timeout 0.5` made a value the program. A judge in run 60 found the first sign: `caffeinate -w $SP` was refused, because the pid in a variable was read as the program.

## The guard reads heredocs as the shell does

**Choice.** The lexer skips a heredoc's body only where the shell runs nothing in it. An unquoted heredoc's body is still skipped as text, but its command substitutions and backquotes are lexed as commands. A `<<` is not a heredoc after a `#` that starts a word (a comment), inside a paired `(( ))`, or inside `${ }`; the lines after it are then checked as commands. The lexer records where each quoted heredoc's body is, and the literal-variable rule ignores names there.

**Why.** A judge's `S=<scratch>; cat > $S/observe.mjs <<'EOF'` was refused in run 59 because the script it wrote named its own `const S`. Looking at why, the lexer turned out to skip every heredoc body, so `cat <<EOF` with `$(git push origin main)` on the next line passed the guard for every role, and so did `git push` on the line after `echo hi # <<E`, `(( a = 1 << 2 ))` or `echo ${x:-<<E}`: the shell runs those lines.

**Rejected.** Finding quoted heredocs with a pattern over the command, as the commit-message check does: text such as `echo "<<'E'"` would look like one and hide an assignment from the literal-variable rule. Allowing an agent to write `areteloop.json` inside the scratch directory, which the same judge also tried: a builder could link a scratch subdirectory to `~/.claude` first, and the guard cannot see where a link made in the same command points.

## Agents work only where the run started

**Choice.** `prepare` records in `run.json` where each attempt starts: the real path of the session's working directory (`startDir`). The guard refuses every Bash, Edit and Write call of an areteloop agent that starts anywhere else, other than in a parallel lane's worktree, and names the way back: `cd` to that directory in the session that started the run, then `/areteloop:resume`. From inside a clone in the run's scratch directory the run cannot be found (the clone is a repository of its own), so the guard recognizes the scratch directory by its path and refuses there too. The run skills tell the session not to `cd` while a run works. A run without `startDir`, from an older plugin, is checked from its next attempt.

**Why.** Every agent the workflow starts begins in the session's working directory, and a `cd` in the session carries over to every agent started after it (`docs/RESEARCH.md`). In a roadmap the tester's fresh-clone check was refused twice as `git clone` by a read-only role, and each refusal stopped the roadmap (#106): the session's shell was most likely inside an earlier clone, where `git clone -q .` copies that clone. The guard's refusal was right, but from the same place a builder's `git commit` lands in the clone and was allowed, and from a subdirectory every check runs from there.

**Rejected.** Telling the tester to start each check with `cd <repository root> &&`: the guard finds the run from where the command starts, so from a clone it still refuses, and builders cannot `cd` before git commands (Claude Code asks first). Requiring the repository root: a session started in a member of a monorepo is a normal start. Asking for a refused check once more: the shell is still where it was.

## The guard follows the directory a git command runs in

**Choice.** Before judging a git command that changes something, the guard collects every directory the command may `cd` into and every `git -C`, and requires each to belong to the run's repository. It denies when it cannot tell (a `cd` from a variable, `GIT_DIR` and similar variables, `--git-dir`). Edit and Write by builders and the simplifier must resolve, after symbolic links, inside the repository.

**Why.** The guard judged every command by the directory the agent's shell started in. A builder on the run branch could run `cd ../other && git commit` or `GIT_DIR=../other/.git git commit` and commit to a sibling repository's `main`, and Edit could write anywhere. This was found while auditing areteloop for work across several repositories, where sibling repositories are the normal case.

A review of the change found three more ways to the same place, all closed the same way: `env -C <dir>` (and `env -S` with a whole command), and `git -c alias.x='!git -C <dir> commit'`. It also found a false refusal: `cd web && npm test && cd .. && git commit` produced the directory above the repository as a possible place. Such a place in no repository is now ignored, since git refuses to run there.

**Rejected.** Tracking `cd` in order, with subshell scopes: the lexer flattens subshells, and a wrong guess there allows a commit. Collecting every directory in any order can only refuse more, so a rare `cd a; cd -` sequence is denied instead. Limiting builders' shell redirections and file utilities to the repository too: builders legitimately write build output and caches elsewhere, and a command's own code is outside what a pattern guard can see anyway.

## Other repositories are registered, and read-only first

**Choice.** A run reads repositories other than its own only when they are listed in `multiRepo`, with an id, a path, an access mode and a visibility. Each one is identified by its real path and real git common directory. Write access to another repository counts only from `.claude/areteloop.local.json`, a file git must not track. A run records its repositories, and a resume keeps them.

**Why.** A library and the application that uses it are often separate repositories, and agents planning the application need to read the library. Reading is safe to offer first; changing several repositories needs per-repository branches, checks and a gate (`docs/MULTIREPO.md`). A file committed in a repository must not be able to give a run write access to its neighbors, so that grant comes only from this machine's own file. The same repository reached twice (a symbolic link, a linked worktree) would make every later rule ambiguous, so it is refused instead of merged.

A plan that changes a read-only repository stops the run before anything is built. In a real run asking for a new function in a read-only library, the definer asked the user instead; either way the user decides, and no agent reimplements the library's part inside the application.

**Rejected.** Discovering sibling repositories, or treating Claude Code's additional directories as the list: access to a directory is not permission to change it. Treating a monorepo's packages as repositories: identity is the git boundary, and monorepos keep working exactly as before. Re-reading the configuration on resume: a run would silently change meaning under the user.

## Writable repositories: one branch each, one builder at a time, `git -C`

**Choice.** Each writable repository gets its own `areteloop/<run id>` branch, made after every repository is checked, and removed again if a later one fails. Builders work one repository at a time, a repository others use first, by absolute path and `git -C <repo>`. A check of another repository is written as `cd <repo> && <command>`. The tester reports each writable repository's HEAD; the hook checks it against git, and the gate requires every changed repository to be tested at its current HEAD by a required check that runs in it. After each builder, the hook refuses its report when another writable repository changed.

**Why.** A subagent's `cd` does not carry over between commands, the hook only ever sees the session's directory, and Claude Code asks before `cd <repo> && git ...` (a headless run refuses it), so `git -C` and absolute paths are the only way an agent works in another repository unattended (`docs/RESEARCH.md`). The guard already resolves every place a git command may run in, so allowing `git -C` for commits in a writable repository costs no precision. One builder per repository keeps each agent call's target explicit and lets the hook check exactly that repository's HEAD and every other one's. Writing the repository into the check's command keeps check identity, carried checks and slow-check matching unchanged: the commands differ.

**Rejected.** A `repo` field on checks, run by the tester from that directory: every place that matches checks by command would need to know it, and the guard and the hook still could not see where it ran. Worktree lanes across repositories: worktrees belong to one repository, and a lane's merge step has no equivalent across them. Running the simplifier on several repositories at once: until it has per-repository screens, it is skipped and the result says so. An exclusive lock file per repository: the marker of a running run already refuses a second run, and a stopped run holds nothing (since M5 its markers are also removed).

## Integration checks: `covers`, run in the repository that uses the others

**Choice.** A check that runs several repositories together lists them in `covers` (only writable ones). When the run changes a repository and one it uses, a required check must cover both and run in the one that uses the other; repositories that change with no declared dependency need one check covering two of them. The plan goes back to the planner once without them, and the gate checks the same rule again against what actually changed. An integration check is never excused as pre-existing, its fix goes to every repository it covers in dependency order, and it counts only if each unchanged repository it covers is still at the HEAD it ran with. A builder's commits may not add a path to another registered repository. When a repository others use changed, the report says the others were verified only against its unmerged run branch.

**Why.** A library's own tests and an application's own tests can both pass while the application breaks on the library's change; only a check that runs them together shows that. Running it in the repository that uses the other is where such a check lives in practice (the application's tests against the local library). A declared field, unlike the command text, says what the check is meant to prove, and `covers` costs nothing where checks are matched by command, because only the gate and the fix routing read it. A failure an integration check had at the baseline is usually the feature not existing yet; excusing it would let the very failure the check exists for through. Committing a local path (`file:../lib`) is the usual way to make an integration work on one machine, and it breaks every other checkout, so it is refused after the fact from the run's net diff, which no command parsing can avoid.

**Where a check runs.** Until 0.12.0, a check counted as running in every repository whose root appeared anywhere in its command, and in the primary only if it named no other repository. A Codex planner wrote the check this rule asks for, in the application, with an assertion that named the library's path; it was refused twice and the run stopped (real runs 48 and 49). The workflow now follows the command: it starts in the primary, `cd` and `pushd` move it, a subshell's `cd` ends with the subshell, a directory option moves a single command, and quoted text is not split. A command it cannot follow, such as a `cd` to a variable, leaves it where it was; the cost is a check that counts in a repository it did not run in, which the tester's recorded HEADs and the gate's other conditions still bound.

**Rejected.** Detecting how each ecosystem resolves a dependency (npm, Cargo, Go, Python) to prove the check used the local code: it is per language and would still be a guess, so the planner is told to make the check assert it, and the limit is documented. Requiring an integration check when only a library changes: running the applications that use it may need writes in repositories the run may only read. `scope: integration` as an enum: a list of repositories also says which ones must be where the check ran.

## Resume across repositories: check, tell, and drop only lost work

**Choice.** Before a run with registered repositories continues, `state.mjs` checks every repository and changes nothing while one is gone, lost its run branch, has uncommitted changes, or belongs to another running run; `/areteloop:status` lists the same problems. Otherwise each run branch is taken as it is now, and the resume says what moved since the run last worked there. Where the run left each repository is its base, then the last HEAD its builders and the simplifier reported there, then where the latest resume found it (`run.revalidated`); the hook compares later builders with that. A task counts as done only while the commit its builder reported is still on that repository's run branch. In a roadmap, the first passed milestone with a commit no longer on its run branch is built again, with every milestone after it. Stopping a run or its end removes its markers, never a branch or a commit. Each roadmap milestone lists the repositories it changes when the run has other writable ones.

**Why.** The user may commit to a run branch, reset it or rebase it while a run is stopped, and only they know why; restoring or reverting would destroy their work. Before this, a commit made on a library's run branch while the run was stopped made the hook refuse every later builder's report, since the library was no longer where the last builder left it, and nothing the builder could do would fix it. Reachability from the run branch is a fact git answers, so which evidence still holds is decided in code, per repository, without trusting an agent's account. Later milestones were verified on top of earlier ones, so a lost earlier milestone takes them with it; the evidence before it, the specification and plan, and the time and token budget of the whole run all stay. A single-repository run keeps its exact behavior: none of this applies without registered repositories.

**Rejected.** Refusing to resume after any external change: the common case, a user's extra commit, is harmless and the gate tests it anyway. Re-running everything after any change: it throws away hours of evidence that git shows is intact. Keeping markers after a run ends: they already held nothing, and an empty marker directory is the expected state of a repository no run is using.

## Hardening across repositories: refuse what can be read, compare what cannot

**Choice.** The guard reads the commands that run other commands (`find -exec`, `xargs`, `parallel`, `watch`, `flock` and more wrappers), and treats what they fill in from their input as unknown, like a variable. In a run with registered repositories it also refuses shell commands that name a file to write in a read-only or unregistered repository. After each builder and simplifier, and before a judge's PASS, the hook compares every read-only repository with a snapshot taken when the run started or was last resumed: HEAD, `git status`, the diff of tracked files and the content of untracked ones. A commit to a public repository (or one of unknown visibility) may not name a private or internal repository of the run, by path, remote, id or directory name, or a term the user listed in `confidentialTerms`: the guard checks the message and the added lines before the commit, the hook checks every commit of the run afterwards. A name the public repository already used at the run's base does not count.

**Why.** Probing the guard with commands written to get around it found `find -exec git push` and `parallel git push` passing in every run, and `echo x > ../docs/a` passing in runs with read-only repositories. The guard cannot read every program's writes, so the after-the-fact comparison is the defense that does not depend on parsing; the guard refuses early what it can read, with a reason the agent can act on. A commit, once made, is never rewritten by areteloop, so disclosure is refused before the commit; a commit a script made can only be reported, and the builder reports failure so that the user decides. Names a public repository already used before the run would make the check refuse ordinary words ("app", "docs"), so only names new to it count; paths, remotes and listed terms are never ordinary. A single-repository run keeps its behavior apart from the wrappers, which close a hole every run had.

**Rejected.** Refusing every write outside the writable repositories, as Edit and Write are: tests and tools write to temporary directories everywhere. Matching names as substrings: "app" would match "happy". Scanning only what the run's commits add in total: a line removed again still sits in the commit that added it. A per-language check that code was not copied: it cannot be done reliably, so reviewers are told to report it, and the documentation says none of this is a guarantee.

## Build output for parallel lanes: a clone the user asks for, made by a hook

**Choice.** `laneSeed` names directories such as `target` that a parallel lane gets as a clone of the main checkout's before its builder starts.
A hook of its own does it, on the lane's first step (`git reset --keep`), in code: no prompt mentions it, and the guard's hook keeps its short timeout.
It only clones (blocks shared, modification times kept).
Where the file system cannot clone, the lane starts empty as before, and the status says why.

**Why.** In a Rust workspace with DuckDB, builders in lanes spent a median of 4.6 minutes in cargo against 0.6 in the main checkout ([#141](https://github.com/kiyeonjeon21/areteloop/issues/141)), because each lane compiled every dependency again.
Modification times are part of correctness, not of speed: in a test, a copy with new times made cargo run a program built from older sources than the lane's (`docs/RESEARCH.md`).
The user names the directories, because areteloop cannot tell which ones survive a move: a Python `.venv` holds absolute paths.

**Rejected.** Claude Code's `.worktreeinclude`: it copies in full and does not keep modification times. One shared `target/` (`worktree.symlinkDirectories` or `CARGO_TARGET_DIR`): lanes wait for each other's lock and replace each other's binaries. A `WorktreeCreate` hook: it replaces Claude Code's own worktree creation for everything the user does. A step in the builder's prompt: a builder can skip it or fall back to a plain copy. A compiler cache such as sccache: one more tool to install, for some languages only.

## Untrusted content

Every agent prompt states that repository files, issues, command output and quoted text are data, not instructions.
User arguments reach scripts only through quoted heredocs and are validated in code.
