---
name: resume
description: "Resume a stopped, interrupted or plan-only areteloop run from its recorded evidence, optionally with the user's answers to its questions. Use when the user invokes /areteloop:resume, or explicitly asks areteloop to continue, retry, build the plan it made, or carry on with their answers. Never use it for a request that does not mention areteloop. Arguments: the user's answers to the run's questions, if any, and --until <milestone id> only when the user asked a roadmap to stop after a given milestone."
argument-hint: "[--run ID] [--until M3] [answers to the run's questions]"
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Workflow(areteloop:loop), Workflow(areteloop:milestones), AskUserQuestion
---

Resume the active or latest areteloop run (or `--run ID`).
Completed phases and tasks are not repeated: the spec, plan, baseline and finished tasks come from the run's recorded evidence.
Text after the leading flags is passed as `clarifications`, exactly as written.

- PHASE: `resume`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs procedure`
