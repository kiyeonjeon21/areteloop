---
name: roadmap
description: "Split a specification into milestones and build them one at a time on one branch, each behind its own independent quality gate. Use only when the user invokes /areteloop:roadmap."
argument-hint: "<spec file | requirement> [--auto] [--mode local|pr] [--max-milestones N]"
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Workflow(areteloop:loop), Workflow(areteloop:milestones), AskUserQuestion
---

Split a larger piece of work into milestones and build them in order.
ARGUMENTS name a specification file in the repository (for example `docs/SPEC.md`), or describe the work directly.
Without `--auto`, the run stops after the milestones are listed; `/areteloop:resume` then builds them.
With `--auto`, it builds every milestone in order and stops at the first one that does not pass its quality gate.
All milestones share one local branch `areteloop/<run id>`; `--mode pr` opens one draft pull request after the last milestone passes.
In a directory without commits, the procedure below first offers to create the initial commit.

- PHASE: `roadmap`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs procedure`
