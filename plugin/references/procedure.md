# areteloop procedure

Follow these steps exactly.
The skill above gives you the PHASE, the STATE script path and the ARGUMENTS.
Do not do any phase's work yourself: the workflow and its agents do it.
Do not edit, stash, reset or commit anything yourself.

## 1. Read the arguments

Split ARGUMENTS into the requirement text and flags.
Supported flags, all optional:

- `--mode plan|local|pr` becomes `flags.mode`.
- `--max-iterations N`, `--max-stalled N`, `--max-agents N`, `--max-parallel N` become `flags.limits.maxIterations`, `maxStalled`, `maxAgents`, `maxParallel` (integers).
- `--model ROLE=MODEL` (repeatable) becomes `flags.models.ROLE`. Roles: definer, planner, builder, tester, reviewer, simplifier, judge, shipper.
- `--base REF` becomes `base` (standalone test, review, simplify and ship only).
- `--run ID` becomes `runId` (resume and attaching phases only).
- For resume, any remaining text is the user's answers to earlier questions and becomes `clarifications`.

Do not invent flags or values the user did not give.

## 2. Check the preflight facts

Look at the preflight JSON shown above.

- `inGitRepo` false, or `hasCommits` false: tell the user areteloop needs a git repository with at least one commit, and stop.
- `clean` false and the phase changes code (run without `--mode plan`, build, simplify, ship): list `dirtyFiles` and ask the user to commit or stash those changes themselves. Stop. Never stash, reset or commit for them.

## 3. Prepare the run

Run the STATE script with a quoted heredoc, so no shell expansion touches the user's text:

```
node <STATE> prepare <<'ARETELOOP_INPUT'
{"phase": "<PHASE>", "requirement": "<requirement>", "flags": { ... }}
ARETELOOP_INPUT
```

Use valid JSON: escape quotes and backslashes in the requirement.
Leave out keys you have no value for.

If the command exits with an error, show its message to the user and stop.
Otherwise its output is the workflow args JSON.

## 4. Start the workflow

Call the Workflow tool with `name: "areteloop:loop"` and `args` set to the args JSON object, unchanged.

If the Workflow tool is not available, tell the user that areteloop needs Claude Code dynamic workflows: enable "Dynamic workflows" in `/config` (or set `enableWorkflows: true`), and that headless runs need `Workflow(areteloop:loop)` in their allowed tools. Then stop. Do not run the phases by hand.

After the workflow starts, record its run id:

```
node <STATE> note <runId> workflowRunId=<the Workflow run id>
```

Tell the user in one line that the run started, its run id and branch, and that `/workflows` shows live progress.

## 5. Finish

When the workflow completes, pass its result to the STATE script, keeping only these fields of the returned object:
`status`, `terminationReason`, `detail`, `shipped`, `gatePassed`, `phase`, `iterations`, `agentCalls`, `modelFallbacks`, `head`, `completedTaskIds`, `unresolved`, `preexistingFailures`, `nextSteps`, `ship`, `simplify`, `trace`.

```
node <STATE> finish <runId> <<'ARETELOOP_RESULT'
{ ...those fields... }
ARETELOOP_RESULT
```

Show the user the report it prints.
For a single phase, also summarize the phase output in the result's `output` field in a few lines (for define and plan: the acceptance criteria or the task list).

If `terminationReason` is `needs_clarification`, ask the user the questions in `detail` (use AskUserQuestion when it fits), then tell them to run `/areteloop:resume <their answers>`.

Never claim more than the report shows.
If the run stopped without passing the quality gate, say so plainly: nothing was shipped.
