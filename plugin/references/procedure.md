# areteloop procedure

Follow these steps exactly.
The skill above gives you the PHASE, the STATE script path and the ARGUMENTS.
Do not do any phase's work yourself: the workflow and its agents do it.
Do not edit, stash, reset or commit anything yourself.

## 1. Arguments

Do not parse ARGUMENTS yourself: the STATE script does, so flags are always read the same way.
Supported flags, for reference when the user asks: `--mode plan|local|pr`, `--max-iterations N`, `--max-stalled N`, `--max-agents N`, `--max-parallel N`, `--model ROLE=MODEL` (repeatable), `--base REF`, `--run ID`.
For resume, text after the flags is the user's answers to earlier questions.

## 2. Check the preflight facts

Look at the preflight JSON shown above.

- `inGitRepo` false, or `hasCommits` false: tell the user areteloop needs a git repository with at least one commit, and stop.
- `clean` false and the phase changes code (run without `--mode plan`, build, simplify, ship): list `dirtyFiles` and ask the user to commit or stash those changes themselves. Stop. Never stash, reset or commit for them.

## 3. Prepare the run

Pass ARGUMENTS to the STATE script exactly as given, inside a quoted heredoc so no shell expansion touches the user's text:

```
node <STATE> prepare <PHASE> <<'ARETELOOP_ARGS'
<ARGUMENTS, copied verbatim>
ARETELOOP_ARGS
```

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

When the workflow completes, run:

```
node <STATE> finish <runId>
```

The workflow records its own final report, so do not pass anything.
Only if the command says no report was recorded, run it again with the workflow's returned JSON on stdin in a quoted heredoc.

Show the user the report it prints.
For a single phase, also summarize the result's `output` field in a few lines (for define and plan: the acceptance criteria or the task list).

If `terminationReason` is `needs_clarification`, ask the user the questions in the detail (use AskUserQuestion when it fits), then tell them to run `/areteloop:resume <their answers>`.

Never claim more than the report shows.
If the run stopped without passing the quality gate, say so plainly: nothing was shipped.
