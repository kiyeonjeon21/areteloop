---
name: simplify
description: "Simplify the current branch's changes where justified with the areteloop simplifier, then re-run verification and revert on regression. Use only when the user invokes /areteloop:simplify."
argument-hint: "[--run ID] [--base REF]"
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Bash(cat ${CLAUDE_PLUGIN_ROOT}/references/*), Workflow(areteloop:loop), AskUserQuestion
---

Run only the areteloop Simplify phase on the current feature branch.
It may commit one `refactor:` commit, re-runs verification, and reverts that commit if verification fails.

- PHASE: `simplify`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`cat ${CLAUDE_PLUGIN_ROOT}/references/procedure.md`
