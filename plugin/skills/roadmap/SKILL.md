---
name: roadmap
description: "Split larger work into milestones and build them one at a time on one branch, each behind its own independent quality gate; offers to create the first commit of a new project. Use when the user invokes /areteloop:roadmap, or explicitly asks to use areteloop for a new project, a specification document, or work that needs several steps (for example \"build a todo CLI with areteloop\"). Never use it for a request that does not mention areteloop. Arguments: a specification file path (in the repository, or a plan file such as ~/.claude/plans/<name>.md) or the requirement in the user's words, plus only these flags when the user asked for them: --auto (build every milestone without stopping), --mode pr (open a draft pull request at the end), --max-minutes N, --max-tokens N, --max-work-tokens N or --max-total-tokens N (only when the user gave a time or usage limit), --until <milestone id> (only when the user asked to stop after a given milestone), --init-commit (only when the user explicitly asked to create the first commit without asking)."
argument-hint: "<spec file | requirement> [--auto] [--until M3] [--init-commit] [--mode local|pr] [--max-milestones N] [--max-minutes N] [--max-tokens N] [--max-work-tokens N] [--max-total-tokens N]"
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs *), Workflow(areteloop:loop), Workflow(areteloop:milestones), AskUserQuestion
---

Split a larger piece of work into milestones and build them in order.
ARGUMENTS name a specification file (for example `docs/SPEC.md`, or a Claude Code plan such as `~/.claude/plans/<name>.md`), or describe the work directly.
Without `--auto`, the run stops after the milestones are listed; `/areteloop:resume` then builds them.
With `--auto`, it builds every milestone in order and stops at the first one that does not pass its quality gate.
With `--until M3`, it stops after milestone M3 passes; `/areteloop:resume` builds the rest.
All milestones share one local branch `areteloop/<run id>`; `--mode pr` opens one draft pull request after the last milestone passes.
In a directory without commits, the procedure below first offers to create the initial commit; `--init-commit` creates it without asking, for unattended runs.

- PHASE: `roadmap`
- STATE: `${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs`
- ARGUMENTS: $ARGUMENTS

Preflight facts:

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs preflight`

!`node ${CLAUDE_PLUGIN_ROOT}/scripts/state.mjs procedure`
