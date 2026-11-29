---
name: review
description: "Independent read-only areteloop code review of the current branch's changes, with severity, evidence, file location and recommended fixes. Use only when the user invokes /areteloop:review."
argument-hint: "[--run ID] [--base REF]"
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Bash(cat ${CLAUDE_PLUGIN_ROOT}/references/*), Workflow(areteloop:loop), AskUserQuestion
---

Run only the areteloop Review phase.
It reviews the changes from the base (the run's base, `--base REF`, or the merge base with the default branch) to HEAD. Nothing is changed.

- PHASE: `review`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`cat ${CLAUDE_PLUGIN_ROOT}/references/procedure.md`
