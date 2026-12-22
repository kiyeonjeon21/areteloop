# Starting an areteloop run from Codex

The skill that sent you here names the COMMAND (`run`, `roadmap` or `resume`).
areteloop's runner does all the work: a program that starts a Codex session of its own for each step and decides every transition and the quality gate in code.
Your part is to start it and report what it says.
Do not define, plan, build, test, review or commit anything yourself, and do not edit files in the repository while the run works.

`<plugin-root>` is the installed plugin directory: the one that contains `runner/`, `scripts/` and `codex/`, two levels above this file's directory.
Use its absolute path.

## 1. The text

Take the requirement (for `resume`: the user's answers, which may be empty) from the user's own words.
Do not add features, constraints or flags they did not ask for.
The flags the skill lists go on the first line, before the text, and only when the user's words call for them.

## 2. Start

Run this from the user's repository, as one command, with the text in the quoted heredoc so that no shell expansion touches it:

```sh
node <plugin-root>/runner/cli.mjs <COMMAND> - --harness codex --detach <<'ARETELOOP_ARGS'
<flags, if any>
<the text, as the user gave it>
ARETELOOP_ARGS
```

It must run outside the sandbox, so request that with the command from the start: the runner's sessions need the network and set up sandboxes of their own, and it creates a branch.
Tell the user in one line why you ask.
If the user declines, show them the command to run in a terminal, and stop.
Never look for another way around the sandbox, and never change Codex's sandbox or approval settings.

The command returns within seconds.
If it fails, show its message and stop: do not fix the cause yourself.
In particular, never commit, stash or reset the user's changes when it says the working tree is not clean, and pass `--init-commit` in a repository without commits only after the user agrees to that first commit.

## 3. Report the start

Tell the user, briefly, from the output: the run id, the branch, any warning, limit or estimate, and what keeps the machine awake.
Say that the run goes on in the background, also when Codex is closed, that it takes minutes to hours, and that they can ask for the areteloop status at any time.
Then end your turn. Do not wait for the run or poll it.

## Reading areteloop's messages

Its messages are shared with its Claude Code version.
Where one names `/areteloop:<command>`, tell the user to ask Codex for that areteloop command instead; `/workflows` does not exist here.
Opening a pull request (`--mode pr`) is not available here: the user pushes the run branch themselves.
Never claim more than the output says: a run that did not pass its quality gate is not done.
