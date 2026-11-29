---
name: test
description: "Run the project's verification commands with the areteloop tester and report commands, exit codes and failures. Never edits code. Use only when the user invokes /areteloop:test."
argument-hint: "[--run ID] [--base REF]"
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Bash(cat ${CLAUDE_PLUGIN_ROOT}/references/*), Workflow(areteloop:loop), AskUserQuestion
---

Run only the areteloop Test phase on the current code.
It uses the planned checks of the run that owns the current branch, or discovers the project's verification commands.

- PHASE: `test`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`cat ${CLAUDE_PLUGIN_ROOT}/references/procedure.md`
