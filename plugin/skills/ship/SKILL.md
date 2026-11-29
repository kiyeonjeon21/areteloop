---
name: ship
description: "Verify, review and judge the current branch, and only on a PASS verdict prepare it, or push it and open a draft pull request with --mode pr. Use only when the user invokes /areteloop:ship."
argument-hint: "[--mode local|pr] [--run ID] [--base REF]"
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Bash(cat ${CLAUDE_PLUGIN_ROOT}/references/*), Workflow(areteloop:loop), AskUserQuestion
---

Run the areteloop Ship phase behind its quality gate: test, review and judge run first, and the shipper runs only on PASS.
Without `--mode pr` nothing is pushed. areteloop never merges.

- PHASE: `ship`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`cat ${CLAUDE_PLUGIN_ROOT}/references/procedure.md`
