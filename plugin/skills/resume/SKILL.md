---
name: resume
description: "Resume a stopped or interrupted areteloop run from its recorded evidence, optionally with answers to its questions. Use only when the user invokes /areteloop:resume."
argument-hint: "[--run ID] [answers to the run's questions]"
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Workflow(areteloop:loop), Workflow(areteloop:milestones), AskUserQuestion
---

Resume the active or latest areteloop run (or `--run ID`).
Completed phases and tasks are not repeated: the spec, plan, baseline and finished tasks come from the run's recorded evidence.
Text after the flags is passed as `clarifications`.

- PHASE: `resume`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs procedure`
