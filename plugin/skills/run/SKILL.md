---
name: run
description: "Run the full areteloop loop for a requirement: define, plan, build, test, review, simplify, an independent judge, and ship only when the quality gate passes. Use only when the user invokes /areteloop:run."
argument-hint: "\"<requirement>\" [--mode plan|local|pr] [--max-iterations N] [--model ROLE=MODEL]"
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Bash(cat ${CLAUDE_PLUGIN_ROOT}/references/*), Workflow(areteloop:loop), AskUserQuestion
---

Run the full areteloop engineering loop for a requirement.
If ARGUMENTS contains no requirement, ask the user what to build and stop.
The default mode is `local`: changes are committed on a new local branch `areteloop/<run id>`, nothing is pushed.
`--mode plan` stops after the plan; `--mode pr` also pushes that branch and opens a draft pull request after the gate passes.

- PHASE: `all`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`cat ${CLAUDE_PLUGIN_ROOT}/references/procedure.md`
