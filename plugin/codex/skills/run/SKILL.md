---
name: run
description: "Run the areteloop engineering loop for one requirement in an existing codebase: define, plan, build, test, review, simplify, and an independent judge. Use only when the user explicitly asks to use areteloop for a feature, a fix or a refactor (for example 'use areteloop to add a --json flag'). If unsure between this and roadmap, use this. Never use it for a request that does not mention areteloop."
---

Start an areteloop run for one requirement.
If the user gave no requirement, ask what to build and stop.
Changes are committed on a new local branch `areteloop/<run id>`; nothing is pushed.

Flags, only when the user asked for them: `--mode plan` (a plan only, no code changes), `--light` or `--full` (a quick run, or the full process), `--max-minutes N`, `--max-tokens N`, `--max-work-tokens N` or `--max-total-tokens N` (only when the user gave a time or usage limit), `--init-commit` (only when they agreed to a first commit).

- COMMAND: `run`

Read `../../references/procedure.md`, relative to this file, and follow it exactly.
