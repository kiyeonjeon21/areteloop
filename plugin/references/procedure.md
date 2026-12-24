# areteloop procedure

Follow these steps exactly.
The skill above gives you the PHASE, the STATE script path and the ARGUMENTS.
Do not do any phase's work yourself: the workflow and its agents do it.
Do not edit, stash, reset or commit anything yourself.

## 0. Started from conversation

When the user typed the slash command, ARGUMENTS are theirs: skip this step.
When you started this skill yourself because the user asked for areteloop in their own words:

- Build ARGUMENTS from what the user said and what was settled earlier in this conversation. Do not add features they did not ask for.
- Put flags first, before the requirement, and add only the flags their words call for. Add `--init-commit` only when they explicitly said to create the first commit without asking; never infer it from "carry on to the end". The default is local mode. "Only a plan" means `--mode plan`; add `--mode pr` only when they explicitly asked for a pull request, `--auto` (roadmap) only when they asked you to carry on to the end without stopping, and `--max-minutes N`, `--max-tokens N`, `--max-work-tokens N` or `--max-total-tokens N` only when they gave a time or usage limit ("within two hours" is `--max-minutes 120`; a limit on output tokens is `--max-tokens`, one that includes input is `--max-work-tokens`, and one that includes cache reads too is `--max-total-tokens`). `--light` only when they asked for a quick or light run, `--full` only when they asked for the full process.
- Before preparing the run, tell the user in one line which command you are starting (`/areteloop:run` or `/areteloop:roadmap`), with which requirement and mode. Do not ask for confirmation: they already asked for areteloop. Every confirmation the steps below require still applies.

## 1. Arguments

Do not parse ARGUMENTS yourself: the STATE script does, so flags are always read the same way.
Supported flags, for reference when the user asks: `--mode plan|local|pr`, `--light` or `--full` (run), `--init-commit` (run and roadmap, in a directory without commits), `--max-iterations N`, `--max-stalled N`, `--max-agents N`, `--max-parallel N`, `--max-milestones N`, `--max-minutes N`, `--max-tokens N` (output tokens, for example `2m`), `--max-work-tokens N` (uncached input, cache writes and output), `--max-total-tokens N` (work tokens and cache reads), `--auto` (roadmap), `--model ROLE=MODEL` (repeatable), `--base REF`, `--run ID`.
Flags are read only at the start and the end; the text between them is kept exactly, so options mentioned in a requirement or an answer stay text.
For resume, that text is the user's answers to earlier questions.

## 2. Check the preflight facts

Look at the preflight JSON shown above.

- `inGitRepo` false, or `hasCommits` false: the project has no first commit yet.
  - If ARGUMENTS contain `--init-commit`, do not ask: go to step 3. The STATE script creates the first commit and refuses the same cases listed below.
  - If you cannot ask the user (for example in a headless run), tell them to run again with `--init-commit`, and stop.
  - Otherwise, only for the `all` and `roadmap` phases, offer to create it, using `bootstrap`:
  - If `bootstrap.refused` is set, show it and stop.
  - If `bootstrap.risky` or `bootstrap.heavy` is not empty, list them, ask the user to add them to `.gitignore`, and stop.
  - Otherwise show `bootstrap.fileCount` and the first `bootstrap.files`, and ask with AskUserQuestion whether to create the initial commit with them (and `git init` first when `bootstrap.needsInit` is true). This step needs the user's yes.
  - On yes, run `node <STATE> bootstrap`, show its output, and continue with step 3. On no, stop.
  - For every other phase, tell the user areteloop needs a git repository with at least one commit, and stop.
- `registry` present with `errors` not empty: the repositories registered in `multiRepo` cannot be used. List the errors and stop; the user fixes their configuration.
- `clean` false and the phase changes code (run without `--mode plan`, build, simplify, ship): list `dirtyFiles` and ask the user to commit or stash those changes themselves. Stop. Never stash, reset or commit for them.

## 3. Prepare the run

Pass ARGUMENTS to the STATE script exactly as given, inside a quoted heredoc so no shell expansion touches the user's text:

```
node <STATE> prepare <PHASE> <<'ARETELOOP_ARGS'
<ARGUMENTS, copied verbatim>
ARETELOOP_ARGS
```

If the command exits with an error, show its message to the user and stop.
Otherwise it prints one short line of JSON with `workflow`, `runId`, `mode`, `runBranch` (once a branch exists) and `args`.
The full run context is stored with the run; `args` is only a reference to it.

## 4. Start the workflow

Call the Workflow tool with `name` set to the `workflow` value (`areteloop:loop` or `areteloop:milestones`) and `args` set to the `args` object from that output, unchanged.
The plugin replaces the reference with the stored run context when the call is made; do not read or rebuild the context yourself.

If the Workflow tool is not available, tell the user that areteloop needs Claude Code dynamic workflows: enable "Dynamic workflows" in `/config` (or set `enableWorkflows: true`), and that headless runs need `Workflow(areteloop:loop)` (and `Workflow(areteloop:milestones)` for roadmaps) in their allowed tools. Then stop. Do not run the phases by hand.

After the workflow starts, record its run id:

```
node <STATE> note <runId> workflowRunId=<the Workflow run id>
```

Tell the user in one line that the run started, with its run id, that `/workflows` shows live progress and `/areteloop:status` the recorded steps.
If the output has `budget`, name its `limits` in that line, with their units as given: the run stops at the next milestone (or iteration) after reaching one, and resume continues it only with a higher limit.
If it has `estimate`, add it as one more line, as given.
If it has `keepAwake`, add it as one more line, as given.
If it has `warnings`, show each one, as given.
Name a run branch only if the output has `runBranch`; otherwise say that no branch has been created yet. Never infer a branch name.

While the run works, never `cd` in this session, not even into its scratch directory: every agent the workflow starts begins in this session's working directory, and the plugin refuses an agent that starts anywhere but where the run started. Use absolute paths, or `git -C <path>`, to look elsewhere.

## 5. Finish

When the workflow completes, the plugin has already stored its result.
Report it to the user from the returned value, without running any command.
When the run is waiting for the user (`needs_clarification`, `roadmap_only`, `needs_review`, `budget_reached`, `screen_checks_waiting`, `stopped_after_milestone`, or a failed milestone), say so in the first line, with what it needs from them.
Then report:

- the status and termination reason, and the detail if there is one;
- for define and plan: `summary.acceptanceCriteria`, `summary.tasks` and `summary.checks`;
- for a roadmap: `milestones` (each with its state) and `summary.milestoneGoals`, and `summary.riskiestAssumption`, `summary.qualityWarning` and `summary.checkpoints` when present; for an open-ended request, `summary.problems` too, and ask which ones to fix (the answer goes to `/areteloop:resume`);
- for `needs_review`: what to look at and the question, from the detail and `nextSteps`, and that their answer goes to `/areteloop:resume`;
- for `screen_checks_waiting`: which checks will take the screen, keyboard and mouse and for about how long, from the detail, and that `/areteloop:resume` runs them when the machine is free;
- otherwise: `summary.userVisibleChanges` (what users will notice, with the judge's status), `summary.verification`, `summary.findings`, `summary.remarks` (changes nobody asked for that the judge let stay, for the user to keep or revert) and `summary.verdict` where present, and `ship.prUrl` if a pull request was opened;
- `unresolved`, `preexistingFailures` and `nextSteps`;
- where the evidence is: `/areteloop:status` prints it, with how much of the change is product code and how much tests.

Only if `recorded` is false, run `node <STATE> finish <runId>` with the returned JSON on stdin in a quoted heredoc, so the result is stored.

If `terminationReason` is `needs_clarification`, ask the user the questions in the detail (use AskUserQuestion when it fits), then tell them to run `/areteloop:resume <their answers>`.

The completion notice may show characters such as `>` and `&` as HTML entities (`&gt;`, `&amp;`). That is only how the notice is displayed: the commands the agents run and the stored evidence are unchanged, so show them with the real characters.

Never claim more than the result shows.
If the run stopped without passing the quality gate, say so plainly: nothing was shipped.
