---
name: run
description: "Run the areteloop engineering loop for one requirement in an existing codebase: define, plan, build, test, review, simplify, an independent judge, and ship only when the quality gate passes. Use when the user invokes /areteloop:run, or explicitly asks in their own words to use areteloop for a feature, a fix or a refactor (for example \"use areteloop to add a --json flag\"). If unsure between this and roadmap, use this. Never use it for a request that does not mention areteloop. Arguments: the requirement in the user's words, plus only these flags when the user asked for them: --mode plan (a plan only, no code changes), --mode pr (open a draft pull request), --light or --full (only when the user asked for a quick run or the full process), --max-minutes N, --max-tokens N, --max-work-tokens N or --max-total-tokens N (only when the user gave a time or usage limit), --init-commit (only when the user explicitly asked to create the first commit without asking)."
argument-hint: "\"<requirement>\" [--mode plan|local|pr] [--light|--full] [--max-iterations N] [--max-minutes N] [--max-tokens N] [--max-work-tokens N] [--max-total-tokens N] [--model ROLE=MODEL]"
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Workflow(areteloop:loop), AskUserQuestion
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

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs procedure`
