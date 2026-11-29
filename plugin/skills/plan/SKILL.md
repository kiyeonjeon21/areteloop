---
name: plan
description: "Define a requirement and create an areteloop implementation plan with tasks, dependencies and verification commands, without changing code. Use only when the user invokes /areteloop:plan."
argument-hint: "\"<requirement>\""
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Bash(cat ${CLAUDE_PLUGIN_ROOT}/references/*), Workflow(areteloop:loop), AskUserQuestion
---

Run the areteloop Define and Plan phases for a requirement. No files are changed.
If ARGUMENTS contains no requirement, ask the user for one and stop.
`/areteloop:build` later implements the plan of the latest planned run.

- PHASE: `plan`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`cat ${CLAUDE_PLUGIN_ROOT}/references/procedure.md`
