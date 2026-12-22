---
name: roadmap
description: "Split larger work into milestones with areteloop and build them one at a time on one branch, each behind its own independent quality gate. Use only when the user explicitly asks to use areteloop for a new project, a specification document, or work that needs several steps (for example 'build a todo CLI with areteloop'). Never use it for a request that does not mention areteloop."
---

Start an areteloop roadmap.
The text is a specification file path in the repository, or the requirement in the user's words.
Without `--auto` the run stops after it has written the milestones, so the user can read them; resuming builds them.

Flags, only when the user asked for them: `--auto` (build every milestone without stopping), `--until <milestone id>` (stop after that milestone), `--max-minutes N`, `--max-tokens N`, `--max-work-tokens N` or `--max-total-tokens N` (only when the user gave a time or usage limit), `--init-commit` (only when they agreed to a first commit).

- COMMAND: `roadmap`

Read `../../references/procedure.md`, relative to this file, and follow it exactly.
