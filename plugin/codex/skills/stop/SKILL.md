---
name: stop
description: "Stop an areteloop run and the agents it started, or ask a running roadmap to stop after the milestone in progress. Use only when the user explicitly asks to stop or cancel an areteloop run. Never use it for a request that does not mention areteloop."
---

Run this from the user's repository, outside the sandbox (it ends a process and writes to `.git`):

```sh
node <plugin-root>/runner/cli.mjs stop
```

`<plugin-root>` is the installed plugin directory: the one that contains `runner/` and `codex/`, three levels above this file's directory.
Add the run id after `stop` if the user named one, and `--after-milestone` when they want the current milestone to finish first.

Show the user the output and add nothing it does not say.
Nothing on the run branch is changed or deleted, and the run can be resumed later.
Never end the processes yourself.
