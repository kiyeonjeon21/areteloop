---
name: status
description: "Show the state, evidence and result of the active or latest areteloop run in this repository. Use only when the user invokes /areteloop:status."
argument-hint: "[run id] [--json]"
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *)
---

Show the user the areteloop run report below.
If ARGUMENTS names a run id or `--json`, run `node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs status <run id> [--json]` instead and show that output.
Add nothing the report does not say. For live progress of a running workflow, point the user to `/workflows`.

ARGUMENTS: $ARGUMENTS

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs status`
