---
name: build
description: "Implement the latest areteloop plan on its run branch, without the test and review loop. Use only when the user invokes /areteloop:build."
argument-hint: "[--run ID] [--max-parallel N]"
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Bash(cat ${CLAUDE_PLUGIN_ROOT}/references/*), Workflow(areteloop:loop), AskUserQuestion
---

Run only the areteloop Build phase for the latest planned run (or `--run ID`).
It creates the run branch if needed and commits each task there. It does not verify or ship; use `/areteloop:run` for the full loop.

- PHASE: `build`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`cat ${CLAUDE_PLUGIN_ROOT}/references/procedure.md`
