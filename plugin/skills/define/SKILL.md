---
name: define
description: "Turn a requirement into an areteloop specification with acceptance criteria, scope and non-goals, without changing code. Use only when the user invokes /areteloop:define."
argument-hint: "\"<requirement>\""
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Bash(cat ${CLAUDE_PLUGIN_ROOT}/references/*), Workflow(areteloop:loop), AskUserQuestion
---

Run only the areteloop Define phase for a requirement. No files are changed.
If ARGUMENTS contains no requirement, ask the user for one and stop.

- PHASE: `define`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`cat ${CLAUDE_PLUGIN_ROOT}/references/procedure.md`
