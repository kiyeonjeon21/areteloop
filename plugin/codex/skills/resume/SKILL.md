---
name: resume
description: "Resume a stopped, interrupted or plan-only areteloop run from its recorded evidence, optionally with the user's answers to its questions. Use only when the user explicitly asks areteloop to continue, retry, build the plan it made, or carry on with their answers. Never use it for a request that does not mention areteloop."
---

Resume the latest areteloop run of this repository.
The text is the user's answers to the run's questions, in their words, or empty.

Flags, only when the user asked for them: `--run <run id>` (another run than the latest), `--until <milestone id>` (stop a roadmap after that milestone), and a higher limit such as `--max-minutes N` when the run stopped at one.

- COMMAND: `resume`

Read `../../references/procedure.md`, relative to this file, and follow it exactly.
