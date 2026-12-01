---
name: stop
description: "Mark an areteloop run as stopped when its workflow is no longer running (it was cancelled, the session ended, or the computer slept), and remove its leftover build worktrees. Also asks a running roadmap to stop after the milestone in progress (--after-milestone), without stopping its workflow. Use when the user invokes /areteloop:stop, or explicitly asks to stop or cancel an areteloop run. Never use it for a request that does not mention areteloop. Arguments: a run id, only if the user named one, and --after-milestone when the user wants the current milestone to finish first."
argument-hint: "[run id] [--after-milestone]"
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *)
---

Stop the active or latest areteloop run, or the run named in ARGUMENTS.

If ARGUMENTS contain `--after-milestone`, skip step 1: the workflow must keep running so the milestone in progress can finish its quality gate, and the roadmap then ends by itself.

1. If this session started that run's workflow and it is still running, stop that workflow task first, with its task id from the Workflow result. Do not stop any other task.
2. Then record the stop, passing ARGUMENTS in a quoted heredoc exactly as given:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs stop <<'ARETELOOP_ARGS'
$ARGUMENTS
ARETELOOP_ARGS
```

3. Show the output to the user. Add nothing it does not say.

Nothing on the run branch is changed or deleted, and `/areteloop:resume` continues the run later from its recorded evidence.
If the output says the run is not running, tell the user that, and do not run anything else.

ARGUMENTS: $ARGUMENTS
