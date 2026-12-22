---
name: status
description: "Show the state, evidence and result of the active or latest areteloop run in this repository. Use when the user asks about the state, progress or result of an areteloop run."
---

Run this from the user's repository and show the user what it says:

```sh
node <plugin-root>/runner/cli.mjs status
```

`<plugin-root>` is the installed plugin directory: the one that contains `runner/` and `codex/`, three levels above this file's directory.
Add the run id after `status` if the user named one.

Report the status and termination reason first, then what needs the user: a question, a failed milestone, or next steps.
Add nothing the report does not say, and do not continue the work yourself.
Where it names `/areteloop:<command>`, tell the user to ask Codex for that areteloop command; `/workflows` does not exist here.
If it says it cannot check whether the runner is still working, that is the sandbox: run the same command once more outside it, and ask the user for that approval.
