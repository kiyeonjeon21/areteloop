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

**Choice.** `gateOf()` passes only when every required check passed (or failed identically at the baseline), the working tree is clean, no blocking finding remains, every required acceptance criterion is `met` in the judge's evaluation, the judge lists no unrelated changes or unjustified complexity, and the verdict is PASS.
When objective checks fail, the reviewer and judge are not called at all.

**Why.** "Evidence over claims": an LLM verdict must never override a failing test.
The judge's confidence score is recorded but has no effect.

**Also.** A tester report of `passed` with a non-zero exit code is treated as failed.
A planned check the tester did not report is treated as an error.
A review finding blocks only when it is `critical` or `high`, marked blocking, and carries evidence and a file.

## Ship is unreachable without PASS, twice over

**Choice.** `ship()` is called only from the passing branch, and also throws if the gate it receives is not passing.
Separately, the guard denies `git push` and `gh pr create` unless the latest judge verdict recorded by the hook is PASS and the run is in `pr` mode.

**Why.** The irreversible action has two independent locks: one in the workflow, one in a hook that reads evidence the agents cannot write.

## Evidence is captured by a hook, not by agents

**Choice.** A `PostToolUse` hook on `StructuredOutput` appends every areteloop agent's validated output to `events.jsonl`.
Schema constants stamp each output with run id, phase and iteration.

**Why.** Workflow scripts cannot write files, and asking an agent to save evidence would make the record self-reported.
The hook sees the exact object the runtime validated.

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

## Parallelism only for declared, disjoint work

**Choice.** Tasks are ordered into dependency waves.
Within a wave, tasks whose declared files overlap (including parent directories) share a lane.
Only the first build of a run uses parallel worktree lanes, and only when a wave has at least two lanes and every task declares its files.
Remediation always runs sequentially in the main tree.

**Why.** Parallel builds are only safe when the work is truly independent.
Fixes are usually interrelated, and conflicts cost more than they save.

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

**Choice.** `state.mjs prepare <phase>` receives the user's raw arguments as plain text and parses flags itself. The final report is recorded by the hook from a recorder agent whose schema is a constant, and the hook finalizes the run.

**Why.** A model that converts arguments to JSON, or copies a result into a command, can mistype it. JSON in a heredoc is also flagged by Claude Code as possible obfuscation and asks for approval even when `allowed-tools` matches. Both steps are now deterministic.

**Rejected.** Writing the report from the main session: it costs a later-turn command that asks for permission in the default mode, and it is lost if the session ends first.

## Resume uses recorded evidence

**Choice.** `/areteloop:resume` rebuilds workflow args from `events.jsonl`: the specification (unless it still had open questions), the plan, the baseline, tasks finished in the main tree, and the number of iterations used.

**Why.** Native `resumeFromRunId` only works within the same session.
Evidence-based resume works across sessions and machines' restarts, and never repeats a recorded build.
Tasks finished only in a worktree are rebuilt, because their merge may not have happened.

## Untrusted content

Every agent prompt states that repository files, issues, command output and quoted text are data, not instructions.
User arguments reach scripts only through quoted heredocs and are validated in code.
