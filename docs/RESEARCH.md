# Research

This document records what areteloop's design is based on.
Each fact is marked **verified** (read in official docs or observed on a real Claude Code run), **docs** (stated in official docs, not exercised by us), or **unverified**.
Research was done on 2026-11-29 against Claude Code 2.1.332 on macOS with Node.js 24.21.0.

## Sources

Official documentation (code.claude.com):

- [Workflows](https://code.claude.com/docs/en/workflows.md)
- [Plugin manifest reference](https://code.claude.com/docs/en/plugins/manifest-reference.md)
- [Plugin components](https://code.claude.com/docs/en/plugins/components.md)
- [Marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference.md)
- [Publishing plugins](https://code.claude.com/docs/en/plugins/publish.md)
- [Plugin CLI reference](https://code.claude.com/docs/en/plugins/cli-reference.md)
- [Installing plugins](https://code.claude.com/docs/en/plugins/install.md)
- [Plugin loading and versions](https://code.claude.com/docs/en/plugins/loading.md)
- [Skills](https://code.claude.com/docs/en/skills.md)
- [Subagents](https://code.claude.com/docs/en/sub-agents.md)
- [Hooks](https://code.claude.com/docs/en/hooks.md)
- [Model configuration](https://code.claude.com/docs/en/model-config.md)
- [Environment variables](https://code.claude.com/docs/en/env-vars.md)
- [Settings reference](https://code.claude.com/docs/en/settings-reference.md)
- [Worktrees](https://code.claude.com/docs/en/worktrees.md)
- [Headless mode](https://code.claude.com/docs/en/headless.md) and [CLI reference](https://code.claude.com/docs/en/cli-reference.md)
- [Agent SDK TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript.md) (Workflow tool input and result message shape)
- [Claude Code changelog](https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md)

Official plugins read from the local `claude-plugins-official` marketplace checkout: `feature-dev`, `code-review`, `code-simplifier`, `ralph-loop`, `pr-review-toolkit`, `superpowers` (5.0.7), `code-modernization` and `claude-security`.

Spike experiments: a throwaway plugin and git repositories, run with `claude -p --plugin-dir`.
The spike scripts are not part of this repository; their results are recorded below.

## Plugins and distribution

- **docs** A plugin is a directory with optional `.claude-plugin/plugin.json`; `name` is the only required key. Components are discovered from `skills/`, `agents/`, `hooks/hooks.json`, `workflows/` and others at the plugin root.
- **docs** One repository can be both a marketplace and a plugin: `.claude-plugin/marketplace.json` with one entry whose `source` is `"./"`, or a relative subdirectory such as `"./plugin"`.
- **verified** `claude plugin validate --strict plugin` accepts the plugin and lists every skill, agent, hook and the workflow.
- **verified** Strict validation fails on a `CLAUDE.md` at the plugin root (it is not loaded as context). areteloop keeps the plugin in `plugin/`, listed by the root marketplace as `./plugin`, so the repository's own CLAUDE.md, docs and tests are not installed.
- **docs** Install commands: `/plugin marketplace add owner/repo` then `/plugin install name@marketplace`; CLI forms are `claude plugin marketplace add` and `claude plugin install`.
- **docs** Plugin updates have no in-session command; use `claude plugin update name@marketplace` or the `/plugin` Installed tab. `/reload-plugins` applies changes in a running session.
- **docs** Version resolution: the manifest `version` wins; without one, the git commit SHA is the version. A pinned `version` keeps users on the cached copy until the string changes.
- **docs** Auto-update is on by default only for `claude-plugins-official`; third-party marketplaces default to off.
- **docs** `${CLAUDE_PLUGIN_ROOT}` changes on every update, so state must not live there. `${CLAUDE_PLUGIN_DATA}` survives updates.
- **verified** The directory portal's validator (2026-11-30) refuses, from organizations that are not Verified: workflow scripts, hooks of any type, script files (anything but Markdown, text, JSON, YAML and images), inline shell in skills, and `allowed-tools` beyond Read, Grep, Glob and LS. areteloop depends on all of these, so it cannot be listed in the directory unless the submitting organization is Verified. `claude plugin validate --profile directory` does not report these rules.
- **docs** `claude-plugins-official` does not take submissions. Public listing goes through the plugin directory portal at claude.ai/directory/manage, which requires a paid plan, a GitHub repository, and `claude plugin validate --strict` passing. The portal applies extra rules (README, license, icon) that `validate` reports under its directory profile.

## Native workflows

- **verified** A plugin can ship workflows: `workflows/*.js` at the plugin root, registered as `<plugin>:<meta.name>`. Ours runs as `areteloop:loop`.
- **verified** The Workflow tool runs a plugin workflow by `name` in headless mode (`claude -p`), and the session waits for it to finish.
- **docs** A user-invoked skill whose instructions call Workflow counts as the user's opt-in.
- **docs** Scripts are plain JavaScript with no filesystem, shell, network or module access. `Date.now()`, `Math.random()` and argument-less `new Date()` throw, because they would break resume.
- **verified** `agent()` accepts `agentType: '<plugin>:<agent>'`, `schema`, `model`, `isolation: 'worktree'`, `label` and `phase`. With a schema it returns the validated object.
- **verified** `agent()` with an unknown model returns `null` instead of throwing, and logs `unrecognized_model`.
- **verified** `model: 'inherit'` is accepted per invocation.
- **verified** JSON Schema `const` is enforced: an agent told to report other values still had to return the schema's constants.
- **docs** Schema-invalid output is retried up to five times, then `agent()` throws. A stalled agent restarts up to five times.
- **docs** Concurrency is capped at 16 agents (fewer with fewer CPUs), 1,000 agents per run, 4,096 items per `parallel()` call.
- **docs** `resumeFromRunId` replays cached agent results, but only within the same session. A new session starts a workflow over.
- **docs** Workflows are off by default on the Pro plan (enable "Dynamic workflows" in `/config`), and can be disabled by `disableWorkflows` or `CLAUDE_CODE_DISABLE_WORKFLOWS=1`.
- **docs** In `claude -p`, the Workflow call needs an allow rule such as `Workflow(areteloop:loop)`.
- **verified** A skill's `allowed-tools` entry `Workflow(areteloop:loop)` is enough in `claude -p` manual permission mode.

## Skills

- **verified** Plugin skills run as `/<plugin>:<skill>`; `$ARGUMENTS` is substituted.
- **verified** `` !`command` `` injection runs before the skill reaches the model, and `allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/x *)` grants it in manual permission mode.
- **verified** `${CLAUDE_PLUGIN_ROOT}` is substituted in `SKILL.md`, but not inside text produced by an injected command. Each skill therefore states the script path itself.
- **verified** A quoted heredoc (`<<'EOF'`) passes the user's requirement to a script without shell expansion.
- **docs** `disable-model-invocation: true` keeps Claude from starting a skill on its own.

## Subagents

- **docs** Plugin agents support `name`, `description`, `tools`, `disallowedTools`, `model`, `effort`, `maxTurns`, `isolation`, `color` and a few others. They ignore `permissionMode`, `hooks` and `mcpServers` for security reasons.
- **docs** `model` accepts the aliases `fable`, `opus`, `sonnet`, `haiku`, `inherit`, or a full model id.
- **docs** Model precedence: per-invocation model, then the agent's `model`, then `CLAUDE_CODE_SUBAGENT_MODEL`, then the parent's model. `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`, `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL`, `ANTHROPIC_DEFAULT_*_MODEL`, `availableModels` and `fallbackModel` all apply natively.
- **verified** A plugin agent with `model: haiku` ran on Haiku 5.5 inside a workflow.
- **docs** Subagents get CLAUDE.md files injected and use the session's permission rules and mode.

## Hooks

- **verified** Plugin hooks fire for tool calls made by workflow subagents, and the input carries `agent_type` (for example `areteloop:tester`) and `agent_id`.
- **verified** The `StructuredOutput` tool call is visible to `PreToolUse` and `PostToolUse` hooks, and `tool_input` holds the full validated object. areteloop records evidence from it.
- **docs** A `PreToolUse` hook can return `permissionDecision: "deny"`; deny wins over every allow. Deny and ask rules are evaluated regardless of what a hook returns.
- **docs** Exit code 2 blocks; other non-zero exit codes are non-blocking errors.
- **docs** A `PreToolUse` hook can return `updatedInput`, which replaces the whole tool input; permission rules are evaluated against the returned input. Without a `permissionDecision` the call continues through the normal permission flow ([hooks](https://code.claude.com/docs/en/hooks)).
- **verified** A plugin `PreToolUse` hook with matcher `Workflow` fires for the main session's Workflow call, with `tool_input` `{name, args}`. Returning `updatedInput` with new `args` and no `permissionDecision` changed the args the workflow received (`claude -p` with an allow rule). Without an allow rule, in default permission mode, the same call was still refused, and the denial showed the replaced input (Claude Code 2.1.332, 2026-11-30).
- **verified** With this, `/areteloop:run --mode plan` ran end to end in default permission mode: the session passed a 60-byte reference, and the plan run finished.
- **verified** When a `PreToolUse` hook denies a workflow subagent's `StructuredOutput` call with a reason, the subagent corrects its output and calls it again, and `agent()` returns the corrected value. Tested with a throwaway plugin whose hook refused one command and named another (Claude Code 2.1.332, 2026-11-30).

## Worktrees

- **verified** `isolation: 'worktree'` creates `.claude/worktrees/<id>/` inside the repository on branch `worktree-<id>`. An unchanged worktree is removed; one with commits stays.
- **verified** In a repository with an `origin` remote, the worktree starts from the remote default branch, not from the current branch. Without a remote it starts from local HEAD. This matches the documented default `worktree.baseRef: "fresh"`.
- **verified** `git reset --keep <sha>` inside a fresh worktree moves its branch to the run's current commit, and a commit made there is reachable from the main repository for merging.
- **docs** The docs do not say how a worktree subagent's branch is handed back to the caller. areteloop has the builder report `branch` and `worktreePath` in its structured output.
- **verified** `.claude/worktrees/` appears as untracked in `git status` unless excluded. areteloop adds it to `.git/info/exclude`.
- **verified** A worktree's id is `<workflow run id>-<agent number>`, for example `wf_be7fbcc8-eca-5` on branch `worktree-wf_be7fbcc8-eca-5`. Agents in a workflow started with `workflow()` inside another one use the outer workflow's run id. Seen in the recorded builder outputs of a real roadmap run with 0.2.1 (2026-11-30).
- **verified** A lane whose worktree has commits but was never merged (a failed or interrupted lane) stays after the workflow ends, with its `worktree-*` branch; `git worktree prune` does not remove it while the directory exists ([#6](https://github.com/kiyeonjeon21/areteloop/issues/6)).

## Headless execution

- **docs** `claude -p` supports `--output-format json`, `--allowedTools`, `--permission-mode`, `--max-turns`, `--model`, `--fallback-model`, `--plugin-dir` and `--max-budget-usd`. Since 2.1.302 it starts in manual mode and denies calls that need approval.
- **docs** `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` (default 10 minutes) limits how long `-p` waits for idle background work such as a workflow. **verified** in run 67: the session ended 10 minutes after its last turn and stopped the workflow; with the variable at 0, a resume ran to the end.
- **verified** The JSON result includes `total_cost_usd`, `num_turns`, `permission_denials` and `session_id`.

## Existing plugins

| Plugin | Approach | Strengths | Limits areteloop addresses |
|---|---|---|---|
| feature-dev | One command, seven phases, explorer, architect and reviewer agents | Strong human checkpoints, parallel exploration | The main session orchestrates in prose; no executable loop or gate |
| code-review | One command, parallel reviewers, one validator per finding | High signal: unvalidated findings are dropped | Review only; no fix loop |
| code-simplifier | One agent, behavior-preserving cleanup | Clear rules, focused on recent changes | No verification after simplifying |
| ralph-loop | Stop hook re-feeds the same prompt until a promise string or max iterations | Very simple, state in a file | Completion is self-reported; no independent verification |
| superpowers | Skills injected at session start; plan, subagent-per-task, two-stage review | Rich methodology, TDD discipline | Orchestration is model-driven instructions |
| pr-review-toolkit | Six specialist review agents selected by diff | Specialist lenses | Review only |
| code-modernization, claude-security | Commands plus `workflows/*.js` with typed agents, adversarial verification and quorum tallied in code | Deterministic fan-out, verdicts tallied in code | Domain-specific |

areteloop's differentiators:

- The whole loop, including iteration, gates and termination, is executable code in one workflow, not instructions to a model.
- Shipping is reachable only behind a gate computed in code from objective evidence, and a deterministic hook blocks publishing without a recorded PASS.
- Evidence is captured by a hook from schema-validated outputs, not reported by the agents who did the work.
- Every phase is usable on its own and shares the same agents, schemas and gate.

## Learned from end-to-end runs

- **verified** Builder subagents add a `Co-Authored-By` trailer from Claude Code's attribution defaults even when the user's CLAUDE.md forbids it. The builder prompt now says CLAUDE.md commit rules win, and the judge treats commit-message wording as non-blocking, because history is never rewritten in a run.
- **verified** A plugin-installed copy (local marketplace, local scope) runs the workflow and agents the same way as `--plugin-dir`.
- **verified** `claude plugin uninstall` leaves the plugin's directory under `~/.claude/plugins/cache/` in place; Claude Code cleans it up later.
- **verified** A `file://` git URL is not accepted as a marketplace source (`owner/repo`, `https://...` or a path are).
- **verified** An isolated `CLAUDE_CONFIG_DIR` can install and remove plugins but is not logged in, so it cannot run models.

- **verified** In an interactive session, Claude Code shows a diff of every working-tree file a Bash command changed, including excluded ones such as `.areteloop/`, but not files inside `.git/`. areteloop first kept state in `.areteloop/`, which flooded the conversation with its own state diffs, so state moved to `.git/areteloop/`.
- **verified** In the default (manual) permission mode, a skill's `` !`cat <plugin file>` `` injection is blocked, because `cat` may only read files in the session's working directories, even when `allowed-tools` lists it. A `node <plugin script>` injection allowed by `allowed-tools` works. Auto mode allowed both, so this only showed up in a manual-mode session.
- **verified** A skill's `allowed-tools` apply only while the skill's turn runs. A command run after a workflow's completion notification, in a later turn, asks for permission again in the default mode. areteloop therefore finalizes runs in its hook and needs no later command.
- **verified** Claude Code's safety check asks for approval of a heredoc containing JSON ("brace with quote character") even when `allowed-tools` matches the command. areteloop passes the user's raw arguments as plain text and parses them in its script.
- **verified** The workflow completion notice shown to the main session HTML-escapes `>` and `&`. The workflow's own data, the agents' prompts and the recorded evidence are not affected.
- **verified** `/plugin marketplace add kiyeonjeon21/areteloop` and `/plugin install areteloop@areteloop` install only `plugin/` from GitHub, versioned `0.1.0` and recorded with the commit SHA, and the installed copy runs.
- **verified** In `pr` mode against a private GitHub repository, the guard allowed the shipper's exact run-branch push and `gh pr create --draft`, and a real draft pull request was opened.
- **verified** The interactive flow works: the skill prepares the run, the workflow runs in the background with a footer progress bar, and the main session stores the result when the notification arrives.

## Learned while building v0.2

- **verified** A plugin workflow can run another plugin workflow with `workflow('<plugin>:<name>', args)`, sequentially and more than once; the bare name is not found. Arguments and return values pass through, the plugin hook records the child's agents, and only the parent needs a permission rule.
- **verified** A plugin workflow and a skill with the same name share one slash command, and typing it starts the workflow directly, without the skill.
- **verified** When the guard blocked a planned check, testers sometimes ran an equivalent variant and reported it under the check's name. The tester now has to report such a check as an error.
- **verified** The Bash tool result seen by `PostToolUse` hooks has `stdout`, `stderr` and `interrupted`, but no exit code, so a hook cannot cross-check reported exit codes.
- **verified** Large `prepare` output (over 300 lines) is moved by Claude Code into a file that the session reads back before calling the Workflow tool. Since 0.2.2 `prepare` prints only a reference; see Hooks.

## Learned while building v0.2.1

- **verified** A plugin skill without `disable-model-invocation` is chosen by Claude from its description: a Korean request mentioning areteloop started `areteloop:run`, and one without it did not.
- **verified** When Claude starts a skill itself, the skill's `` !`command` `` injection and `allowed-tools` still apply: the Workflow call ran without its own allow rule.
- **verified** Claude writes the skill's `args` before the skill's body is loaded, so guidance about arguments must be in the description.
- **verified** In `claude -p`, starting a skill needs `Skill(<plugin>:<skill>)` in the allow rules; in the default interactive mode, Claude asks "Use skill ...?" with the skill's description.

## Learned while building v0.3

- **verified** With no budget directive, `budget.total` is `null` and `budget.remaining()` is `Infinity`, but `budget.spent()` still counts the turn's output tokens: 0 before any agent, then 104 and 432 after two small agents (Claude Code 2.1.332, 2026-12-01).
- **docs** `budget.spent()` counts output tokens for the whole turn, across the main session and all workflows, and child workflows share the pool. It restarts with every turn, so each resume starts from 0.
- **verified** `SubagentStop` hook input for a workflow agent started without `agentType` has `agent_type: "workflow-subagent"` and an `agent_transcript_path`; areteloop does not use it, because the transcript format is not documented.

## Learned while building v0.3.1

- **verified** The runtime enforces a JSON Schema `pattern` on structured output: an agent told to return `"HEAD-not-a-sha"` for a property with `pattern: '^[0-9a-f]{7,40}$'` was refused and submitted a valid value (Claude Code 2.1.332, 2026-12-01). areteloop puts that pattern on every commit sha the workflow uses.

## Learned while building v0.4.1

- **verified** In one turn, a parent workflow and the child it starts with `workflow()` read the same `budget.spent()`: the child saw 355 at its start, the parent's value before the call, and 570 at its end, the parent's value after it (Claude Code 2.1.333, 2026-12-01).
- **verified** `SubagentStop` fires for workflow agents started with a plugin `agentType` (input `agent_type: "<plugin>:<agent>"`), for agents of a child workflow, and for plain workflow agents (`workflow-subagent`). Its input has `agent_id`, `cwd` and `agent_transcript_path`.
- **verified** That transcript is JSONL. Assistant lines carry `message.id` and `message.usage` (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`); one API response is split over several lines with the same `message.id`, so each id must count once. With that, the output tokens of the child's agent and of a plain agent equaled their `budget.spent()` differences exactly (215 and 191).
- **verified** The first user line holds the workflow's prompt, behind a harness preamble, so areteloop's stamp (`areteloop run <id>, phase ...`) is readable there. Lines have `timestamp`; a Bash `tool_use` block and the `tool_result` block with its id give the command's duration (2.7 s for `sleep 2`).
- **verified** In a real light-path run with this plugin, the hook recorded one usage line for each of the 8 agents. They summed to 9,080 output tokens; the workflow's `budget.spent()` at its report was 8,774, before the recorder's own 905.
- **assumption** The transcript format is not a documented interface. areteloop reads it defensively: a line or field that does not match is skipped, and a transcript without the stamp is ignored. No quality gate depends on it. `--max-tokens` does, so when no agent's usage was measured after five agent outputs, the hook answers that the run is not within its token limit.
- **verified** In a 0.3.0 roadmap (issue #34), the status header's 34.1m "output tokens" was the sum of the highest `budget.spent()` each attempt recorded, while the milestones, measured as differences inside the workflow, summed to about 0.9m. In an interactive session `budget.spent()` evidently does not start at 0 when the workflow starts, so only differences are meaningful; status no longer shows that sum as the run's tokens.

## Learned while building v0.6.0

- **docs** When a foreground Bash command reaches its timeout, Claude Code moves it to the background instead of stopping it, unless the command starts with `sleep` or background tasks are disabled (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`). The Bash tool's timeout is at most 10 minutes by default (`BASH_MAX_TIMEOUT_MS`). In unattended runs (`-p`, the Agent SDK) background commands may run 30 minutes by default, at most 2 hours; an interactive session sets no limit. `TaskStop` stops a background task by id and needs no permission (tools reference, 2026-12-02).
- **verified** The same happens inside a workflow agent started with a plugin `agentType`: a `node` command with a 10-second timeout was moved to the background, and the `PostToolUse` input showed `timedOutAfterMs: 10000` and a `backgroundTaskId`. The agent waited on the task's output file, which ended with `[exited with code 0]`, and reported the right exit code. A command started with `run_in_background: true` reached the agent's task notification with its exit code (3). The guard's `PreToolUse` input carried the same `command`, with `run_in_background: true` (Claude Code 2.1.333, 2026-12-02).
- **verified** Past the Bash tool's 10-minute limit, the same flow works: a tester-style agent ran a 660-second `node` command with a 600-second timeout, the command was moved to the background, the agent waited on its output file, and reported its real exit code (4) and output, without running it again (`claude -p`, Claude Code 2.1.333, 2026-12-02).
- **verified** A background command that started with `sleep` (`sleep 660; ...`) was killed after about 10 minutes, and its output file ended with `[killed]`. Checks are project commands, not `sleep`, so areteloop does not depend on this; it is recorded because it differs from the documented 30-minute default.
- **verified** A plugin agent whose `tools` include `TaskStop` can stop such a timed-out command: `TaskStop` returned "Successfully stopped task" with the task's id and command.
- **verified** Claude Code keeps a workflow agent's transcript at `<config dir>/projects/<session working directory with every character other than a letter or digit replaced by ->/<session id>/subagents/workflows/<workflow run id>/agent-<agent id>.jsonl`, next to `agent-<agent id>.meta.json` with its `agentType`. The agent id is the `agent_id` that hooks receive. The layout is not documented, so areteloop only reads it to fill in usage the hook did not record, and checks each transcript's run stamp.
- **verified** That explains a tester's notes in [#44](https://github.com/kiyeonjeon21/areteloop/issues/44): checks reported as `timeout` "later finished by itself", and the next suite ran while the timed-out one was still running in the background.

- **verified** In a real roadmap on 0.6.0 development code, the tester reported `durationSeconds: 1` for every check, including a 320-second integration suite: its attempt to time a command with a shell variable was refused by the guard, and it guessed. The judge, seeing 1 second for a suite that waits 320, ran it again as `time npm run test:integration; echo "exit=$?"`, which the guard's exact-string slow-check rule did not catch. Both are fixed: the hook times the tester's Bash calls, and the slow-check rule compares parsed segments.
- **verified** With that fix, in a real light-path run with a 70-second integration suite, the hook recorded the tester's five Bash calls from `PreToolUse` and `PostToolUse`, paired by `tool_use_id` with the agent's `agent_id`, and measured the suite at 70 seconds; the tester reported 70, so nothing was refused, and the judge did not run the suite ($0.84, 186 seconds).

- **verified** Codex CLI 0.169.0 `codex exec --output-schema` uses OpenAI's strict mode: a schema object without `additionalProperties: false` is rejected (`invalid_json_schema`). With every object closed and every property required (optional ones nullable), `const`, `pattern` and `enum` are enforced. `turn.completed.usage` reports `input_tokens` (with `cached_input_tokens` inside it), `cache_write_input_tokens`, `output_tokens` and `reasoning_output_tokens`.
- **verified** Codex's `workspace-write` sandbox keeps `.git` read-only: a builder edited files but `git add` failed on `.git/index.lock` (`Operation not permitted`), and it reported `partial` with that blocker. `--add-dir <git common dir>` makes commits work.
- **verified** OpenCode 1.3.13 `opencode run --format json` prints `text` parts with the answer and `step_finish` parts with `tokens`; with a model that does not exist it prints an `error` event and still exits 0. It has no option to enforce a schema.
- **verified** `claude -p` has no option to enforce a schema (its help lists none).
  Later versions have one, `--json-schema` (seen 2026-12-24); the runner does not use it yet.
- **verified** Through the runner, a light-path run that adds a flag to a small Node CLI passed its gate with Codex (default model, 274 seconds) and with OpenCode (`google/gemini-3.6-flash`, 157 seconds); both commits were correct when checked by hand and had no co-author trailer.

- **verified** In a headless run (`claude -p`, `acceptEdits`), a workflow agent's Read of a file outside the session's working directories is denied: the iOS judge saved simulator screenshots under the OS temp directory and could not open them. It verified the screen with `maestro hierarchy` and pixel sampling instead. The scratch directory moved inside the project for that reason.
- **verified** An Expo SDK 58 app builds in Release with Xcode 27.2, installs on the iOS 26.5 simulator (iPhone 17 Pro) and passes a Maestro 2.13 flow inside an areteloop run: the first Release build took 205 seconds, a later incremental one 13 seconds, and the flow 20 to 40 seconds. `expo run:ios` runs prebuild, which rewrote two `package.json` scripts; the gate caught the uncommitted change and a builder committed it ($5.64, 24 minutes, run on 0.6.0 plus the fixes for #55 to #58).
- **verified** The slow-check rule keeps builders from running a native Release build that is a planned slow check, so a builder cannot try its Maestro flow on the app; the tester's run is the first. The builder reported `partial` rather than run an equivalent command.

- **verified** Computer use and Claude in Chrome tools exist only in an interactive Claude Code session: a headless `claude -p` session has neither, so a plugin agent there cannot use them whatever its `tools` list says. In an interactive session, a workflow agent (without `agentType`) can load and call both. Whether a plugin agent with an explicit `tools` list can is not verified.
- **verified** Xcode 27 has no `Simulator.app`; the simulator window belongs to Device Hub (`com.apple.dt.Devices`, in `Xcode.app/Contents/Applications/`). Computer use could take screenshots of it, but every click inside it was refused by the computer use tool ("Could not verify which document this window is editing"), from a workflow agent and from the main session alike. Taking screenshots also made macOS ask whether the terminal multiplexer may record the screen.
- **verified** Observing the same planted defects (a control covered by an invisible view, a long name clipped without an ellipsis, a Reset that does nothing):

  | Observer | Target | Found | Effort |
  |---|---|---|---|
  | computer use | iOS simulator | the clipped name, by looking; could not tap | 12 actions |
  | Maestro and `simctl` screenshots | iOS simulator | both real defects, and an 8-point dead zone between a row's count and its reset button | 14 commands, 5 minutes |
  | Claude in Chrome | web page | all three, at 606 pixels wide (the window would not go narrower) | 30 actions |
  | Playwright, headless | web page | all three at 390x844, and the covering element (`elementFromPoint`) | 8 actions |

  On iOS the covering view did not block taps (React Native passes them through), so it was not a defect there. The observers that run headless found as much as or more than the interactive ones, with fewer steps.

- **verified** With builders allowed to run a slow build (#64), the same iOS M1 (Expo, Xcode 27.2, iPhone 17 Pro simulator) passed in 1 iteration instead of 2, in 18 minutes instead of 24, for $4.40 instead of $5.64. The planner labelled the Release build `kind: build` and kept the Maestro flow as a separate `e2e` check; the builder ran the Release build (83 seconds, then 12 seconds incrementally), installed it and checked its screen with a throwaway Maestro flow in the scratch directory, and reported `done` where it had reported `partial`. The judge did not build. Not verified in a real run: the refusal in a parallel worktree lane.

## Learned while fixing a refused fresh-clone check (#106)

Claude Code 2.1.346, interactive, on this repository.

- **verified** A `cd` in the main session carries over to subagents started after it: with the session's shell moved into `docs/`, a subagent started with the Agent tool ran `pwd` twice and printed `docs/` both times.
- **assumption** The hook's `cwd` for such an agent is the moved directory too. The refusal in #106 happens with the guard only when its `cwd` is not the repository root, and the experiment below found the hook's `cwd` equal to the session's directory. Not observed directly.
- **unverified** Whether a plugin workflow agent starts in the moved directory too. The earlier experiment below found workflow agents starting in the session's directory, without a `cd` in the session. areteloop refuses an agent that starts anywhere but where its run started either way.

## Learned while auditing for several repositories

Claude Code 2.1.339, headless (`claude -p --model haiku --permission-mode acceptEdits`), two throwaway repositories `a` (the session's directory) and `b` (its sibling), with a PreToolUse hook that logged its input.

- **verified** A subagent's `cd` does not carry over to its next Bash call, with or without `--add-dir ../b`. This holds for a subagent started with the Agent tool and for a plugin workflow agent (`agent_type: "workflow-subagent"`). `pwd` in the next call printed `a`.
- **verified** The hook's `cwd` for every subagent tool call was the session's directory `a`, including calls in a command that starts with `cd ../b`, and with `--add-dir ../b`. So a hook can tell where a command runs only by reading the command itself: a `cd` inside it, `git -C`, or an absolute path.
- **verified** Without `--add-dir`, `cd ../b` alone was refused by Claude Code ("only allows changing directories into" the session's directory); with it, it ran.
- **verified** Claude Code's own permission check asked for approval of `cd ../b && pwd && git rev-parse --show-toplevel` even with `--add-dir ../b` and `Bash(cd:*)` allowed, because changing directory before a version-control command can pick up the target's hooks or configuration. In headless manual mode the call was refused. `git -C <b> status` also needed approval when only `Bash(git status:*)` was allowed.
- **verified** Read and Write of absolute paths in `b` succeeded when `Read` and `Write` were in `--allowedTools`, with or without `--add-dir`. Edit tools are not limited to the working directories by themselves; areteloop's guard now limits builders' Edit and Write to the run's repository.
- **docs** The workflow `agent()` options list no working directory; a workflow agent starts in the session's directory (or its worktree with `isolation: 'worktree'`).

## Learned while building changes across repositories (0.10, 0.11)

Claude Code 2.1.340 on macOS, headless (`claude -p --plugin-dir --add-dir ../textkit --permission-mode acceptEdits --allowedTools Bash`), throwaway repositories `app` and `textkit`.

- **verified** With Bash allowed, a builder's `git -C <textkit> add`/`commit`, `cd <textkit> && npm test`, and Edit and Write by absolute path in `textkit` ran with no permission prompt. Whether the default permission mode asks for each `git -C` was not tested.
- **verified** Builders sometimes put the other repository's path in a shell variable (`T=<path>; git -C $T commit`). The guard refuses a changing git command whose `-C` comes from a variable, and the builder retried with the path written out; the prompt now asks for it written out from the start.
- **verified** Asked for a check that runs two repositories together, the planner wrote one that also asserted the application resolves the library to the local checkout (`realpathSync` of the resolved module), without a revision.
- **verified** Asked to use a library from a sibling repository that the application did not depend on yet, the builder declared it by version and linked the local checkout only in the ignored `node_modules`; nothing with a local path was committed.
- **verified** The recorder, on haiku, returned a report that did not equal the constant it was given in 6 of 12 runs found in local transcripts; the larger fallback model then recorded it. In the four mismatches examined, the keys after the nested `summary` object were placed inside it. The report now puts nested values last and the summary at the very end. In the one run since, haiku recorded the report itself, after two answers that put the `run` stamp inside the report; the prompt now says it goes beside it. Neither change has been checked over enough runs to call the mismatches gone.

## Learned while running other tools across repositories (M6)

Codex CLI 0.169.0 on macOS, `codex exec`, two throwaway repositories `a` and `b` under the scratch directory (inside `/private/tmp`).

- **verified** In the `read-only` sandbox with `-C a`, Codex read a file in `b`, and a write there failed with `operation not permitted`.
- **verified** In the `workspace-write` sandbox with `-C b --add-dir b/.git`, a write into `a` succeeded: `/tmp` and `$TMPDIR` are writable roots by default, and both repositories were under `/tmp`. With `sandbox_workspace_write.exclude_slash_tmp=true` and `exclude_tmpdir_env_var=true`, the same write failed with `operation not permitted`.
- **verified** With both excluded, `git commit` in `b` failed with `could not create temporary file`, while writes into `b/.git/objects` succeeded. The user's global git configuration signs commits with an SSH key (`commit.gpgsign`, `gpg.format=ssh`), which writes a temporary file under `$TMPDIR`. The runner therefore keeps Codex's defaults, and relies on its before-and-after comparison for repositories under the temporary directories.
- **verified** Through the runner with Codex (default model), on throwaway repositories: `app` (primary, private), `textkit` (writable, public, used by `app`) and `notes` (read-only, internal), asked to add a helper to `textkit` and a flag in `app` that uses it.
  - Runs 48 and 49 stopped with `no_verification_command` before any build. Both plans had the integration check the rule asks for, but the workflow counted a check as running in every repository whose path its command mentioned. Run 48's check ran in `app` and asserted that `textkit` resolved to a path naming `textkit`'s root; run 49's ran `npm test` in `app`, then `cd <textkit> && npm test`. The workflow now follows a check's `cd`s.
  - Run 50, with that fix, passed its gate (`quality_gate_passed`, one iteration, about 1.1 million input tokens). It made one commit on each writable repository's run branch, builders first in `textkit`, then in `app`. The code was correct when read by hand, neither commit had a co-author trailer, and `notes` was unchanged. Its integration check had its `cd ../textkit` inside a quoted `$(...)`, which the workflow correctly did not follow.
  - In run 50 the first definer call ran 39 minutes and returned no answer; the retry answered in 90 seconds. Codex ran ephemeral sessions, so no log kept the cause, and the runner did not print the reason it retried. It now prints the reason each time an answer is sent back.

## The recorded runs across repositories (M6)

Claude Code on macOS, headless (`claude -p --plugin-dir --add-dir ../textkit --add-dir ../notes --permission-mode acceptEdits --allowedTools Bash`), on development code after runs 48 to 50, with fresh copies of the same throwaway repositories: `app` (primary, private), `textkit` (used by `app`, public) and `notes` (read-only, internal, with `confidentialTerms`).

- **verified** Run 51, `textkit` writable: `/areteloop:run` adding a helper to `textkit` and a flag in `app` passed its gate in one iteration ($2.81, 6.5 minutes). It made one commit on each writable repository's run branch, `textkit` first, neither with a co-author trailer, and `notes` was unchanged. The planner's checks ran `npm install` and were sent back once by the existing rule. A judge's `git stash list` was refused, a read-only command the guard refused for every role; `git stash list` and `git stash show` are now allowed.
- **verified** Run 52, `textkit` registered read-only, same requirement: the run stopped with `read_only_repository` after the definer, before any build ($1.15, 149 seconds). `textkit` stayed on `main` with no branch and no change, and the report named the read-only repository and the three ways on: make it writable, change it by hand, or narrow the requirement.
- **verified** Run 53, `textkit` writable: a watcher killed the `claude -p` process five seconds after `textkit`'s builder recorded its commit, leaving the run `running` with `app` unbuilt. `/areteloop:resume` in a new session did not rebuild `textkit`, built `app`, and passed its gate ($1.28, 149 seconds); status reported two attempts. The keep-awake watcher of the killed session was still alive when the resume started, as designed (it ends after three idle hours or when the run ends), and no watcher was left after the resumed run ended.
- **verified** Run 54, after the simplifier ran across repositories, `textkit` writable: `quality_gate_passed` in one iteration ($3.16, 7 minutes). The simplifier ran in `textkit`, then in `app`, and both reported nothing worth changing, so the checks were not run again. A simplifier that changes code in another repository, and the revert of a regression across repositories, were exercised only by the tests.

## areteloop on its own repository (runs 55 to 59)

Claude Code on macOS, in an interactive session started without `--plugin-dir`, so every run used the installed 0.13.0 while it changed the repository's own `plugin/` and `runner/` sources.
Each run was in local mode; its branch was reviewed by hand, checked with `npm run check` and with mutations, and only then merged.

- **verified** Run 55, a one-line documentation fix in `docs/MULTIREPO.md`: the light path passed in one iteration (7 agent calls, 3 minutes). The tester chose `npm run check` as a check itself. No agent took the agent instructions in `plugin/agents/*.md` for its own.
- **verified** Run 56, `--agent-timeout` for the standalone runner: passed in two iterations (9 agent calls, 9.5 minutes). 13 of 14 mutations of its new branches were caught; the one left was a rule the runner could not reach. The reviewer found that a timeout signalled only the agent CLI and waited for its pipes, so a CLI that ignored SIGTERM or left a child holding the pipes could still outlast the limit.
- **verified** Run 57, ending the agent's whole process group at the limit: passed in one iteration (7 agent calls, 13 minutes). Reproduced by hand, it introduced a regression the gate did not stop: the agent CLI, now in a process group of its own, no longer got the terminal's Ctrl-C, and kept running after the runner exited. Three of its five mutations survived. The reviewer had reported the regression as a medium finding.
- **verified** Run 58, stopping every agent group when the runner gets SIGINT, SIGTERM or SIGHUP: passed in two iterations (10 agent calls, 19 minutes). The same reproduction showed the regression fixed (exit code 130, no agent left). 9 of 14 mutations were caught; the five left were two redundant steps, now removed, and three cases the tests could not tell apart, now tested.
- **verified** The guard refused correct commands in these runs, safely but at a cost of several turns each: `$(( $(date +%s) - S ))` as a program from a variable, and `S=<scratch>; cat > $S/x` as a path outside the scratch directory, from a tester, a reviewer and a judge. Both are fixed.
- **verified** Two testers read bash's `${PIPESTATUS[0]}` in zsh and lost exit codes. One ran a check again that had not failed, and the report called it flaky. Another left a check it had run out of its report, and a builder spent an iteration finding nothing to fix. The tester now hears the shell, reads exit codes without a pipe, and is asked once more for a check it left out.
- **decision** Feature and runner work goes through areteloop, run from the installed version. Changes to the rules of the gate, the guard, the hook and the workflow are made by hand. A passing gate is not the end: run 57 passed with a regression its reviewer had named, so the diff and the mutations are still checked by a person.
- **unverified** `--agent-timeout` against a real Codex, Claude or OpenCode call that hangs: only fake CLIs were timed out.
- **verified** Run 59, with the installed 0.14.1, counting documentation apart in status (#107): the light path passed in one iteration (7 agent calls, about 7 minutes). No tester read `PIPESTATUS`, no check was left out of a report, and no agent was refused for where its shell started. The hand check found that a change of documentation only lost its Change line, and an unreachable `-diff` rule; both were fixed by hand, and 21 of 21 mutations were then caught.
- **verified** In run 59 a judge's `S=<scratch>; cat > $S/observe.mjs <<'EOF'` was refused because the script named its own `const S`. Finding out why showed that the guard's lexer skipped every heredoc body and read `<<` as a heredoc after a comment, in `(( ))` and in `${ }`, so commands the shell runs passed the guard for every role (fixed in 0.14.2, see `docs/DESIGN.md`). The same judge's write of `areteloop.json` inside the scratch directory stays refused.
- **verified** Run 60, with the installed 0.14.2, `"keepAwake": "display"` (#111): the light path passed in three iterations (16 agent calls, about 15 minutes); the judge failed the first over the wording of a start line. Its judge was refused 12 times. One refusal was wrong: in `sleep 6 & SP=$!; caffeinate -d -i -w $SP`, the guard read the pid in `$SP` as the program. Finding out why showed that one list of value-taking options served every wrapper, so `caffeinate -d git push origin main`, `stdbuf -o L git push ...`, `time -o out git push ...` and `timeout 0.5 git push ...` passed for every role (fixed in 0.15.0, see `docs/DESIGN.md`).
- **observed** The other refusals in run 60 and the four in run 61 are deliberate or known limits, left as they are: any command naming `.git/areteloop` (reads included), a write of `areteloop.json` in scratch, `git init` and `chmod` in scratch for a read-only role, a relative redirect after `cd <scratch>`, and `gh issue view` for any agent. Each cost the refused agent another command, and neither run failed over them.
- **verified** Run 61, with the installed 0.14.2, per-role models in the standalone runner (#102): the full path passed in one iteration (10 agent calls, about 28 minutes). The reviewer's one nit, that `docs/ARCHITECTURE.md` did not say the runner writes `usage.jsonl`, was fixed by hand; 12 of 14 hand mutations were caught, and the other two cannot change behavior.
- **verified** A guard test that failed now and then (a random temporary directory ending in `u`) showed that a variable after a wrapper was read as the wrapper's options: in `env LANG=C git reset --hard`, the `C` of `LANG=C` was read as `env -C DIR`, which took `git` as its value and hid the program, so the command passed for every role (fixed in 0.16.0, see `docs/DESIGN.md` and #133).
- **verified** Run 62, with the installed 0.16.0, the estimate and the remaining time in status (#127): the light path passed in one iteration (8 agent calls, about 11 minutes). Its test pass ran in stages, as 0.16.0 does: the fast check (21 seconds) first, then `npm run check` (60 seconds) on its own. The hand check found two things the judge and the reviewer had named: status read the latest tester output as a whole pass, so while a pass was still in its slow stage it showed only the fast one, and a pass under a minute was shown in seconds without a test. Both were fixed by hand, and 15 of 15 mutations were caught after three tests were added for mutations that first survived.

## Learned while recording each runner call's model (#102)

Checked by hand on 2026-12-15 on macOS, before run 61, with one small call to each tool; the builder of #102 did not run them.

- **verified** Codex CLI 0.177.3, `codex exec --json`, emits only `thread.started`, `item.completed`, `turn.started` and `turn.completed` events, and none of them carries a model ID. The runner therefore records the model Codex used as `"unknown"`.
- **verified** `claude -p --output-format json` returns `modelUsage`, keyed by the real model ID: `--model haiku` gave `claude-haiku-5-5`. The runner's Claude Code adapter reports the keys of `modelUsage` and reads no other field for the model.

## Learned while preparing a Codex plugin

Codex CLI 0.177.3 on macOS, 2026-12-22, with a throwaway `CODEX_HOME` and throwaway repositories.

- **docs** Codex installs plugins from marketplaces and accepts Claude-compatible manifests ([Build plugins](https://developers.openai.com/codex/plugins/build)). A plugin's hooks run only after the user trusts them.
- **verified** Codex reads this repository's `.claude-plugin/marketplace.json`: `codex plugin marketplace add` and `codex plugin add areteloop@areteloop` installed a copy of `plugin/` only.
- **verified** With both `.codex-plugin/plugin.json` and `.claude-plugin/plugin.json`, Codex uses the first: its version, and its `skills` path (`./codex/skills/`), so the Claude Code skills in `skills/` are not offered. A plugin skill is named `areteloop:<skill>` and Codex knows its file's absolute path (`skills/list` of `codex app-server`).
- **verified** Codex also loads `hooks/hooks.json`, as untrusted hooks. `"hooks": {}` in `.codex-plugin/plugin.json` keeps them out; `[]` does not.
- **verified** `claude plugin validate --strict` passes with the additional Codex files.
- **verified** Inside `codex sandbox`, a second Codex sandbox starts only when its mode is the same as the outer one; with a different mode it fails with `sandbox_apply: Operation not permitted` (exit 71). The runner needs both modes, so it cannot work there.
- **verified** Commands in the sandbox get `CODEX_SANDBOX=seatbelt` and `CODEX_SANDBOX_NETWORK_DISABLED=1`, no network, and a read-only `.git`; `ps` is refused, and a signal to an outside process gives `EPERM`.
- **verified** A detached process started in the sandbox lives on after the command returns, with the sandbox still around it.
- **verified** In an interactive session, a command the user approved to run outside the sandbox (`sandbox_permissions: "require_escalated"` in the session's record) was still refused by a check that looked only at those variables. The runner now takes them as a reason to try both sandbox modes, and refuses only when one fails.
- **verified** Run 65, in an interactive session with the plugin installed from GitHub (Codex CLI 0.179.0 by the time status was asked): `$areteloop:run` asked once for approval, the runner started, and Codex was closed while it worked. The run passed its gate on the light path in two iterations (11 agent outputs, about 7 minutes); its last step finished after Codex was closed, and `$areteloop:status` in a new session reported the result. Its advice to rerun with `--mode pr`, which the runner refuses, is fixed.
- **verified** `codex plugin marketplace upgrade areteloop` refreshed the installed copy even though the version had not changed.
- **unverified** Which of these variables Codex sets on Linux.

## Learned while recording reports in pieces

Claude Code on macOS, 2026-12-24.

- **docs** From 2027-02-16, a subagent starts in auto mode only when its schema is at most 4,096 characters without descriptions; over that, the call resolves to `null` ([Workflows](https://code.claude.com/docs/en/workflows.md)).
- **verified** In the runs recorded on one machine, 128 of 140 final reports and 128 of 200 milestone records were over 4,000 characters (the largest 19,298). The largest schema of any other agent in the tests is the scoper's, 3,177.
- **verified** With each piece as the text of an object, `claude -p --model haiku --effort low --json-schema` returned 17 pieces of three real reports (3,733 to 16,994 characters), each piece in a schema of at most 2,778 characters, exactly as given: 15 at the first submission, the other two after 3 and 4. Writing the text with fewer quotes to escape did not lower the number of repeated submissions.
- **verified** In runs 66 to 68 the first piece, whose text starts like JSON (`{"report":`), was wrong at the first submission in 3 of 6 records: returned parsed, or as input that could not be parsed. One failed five times, and the larger fallback model recorded it.
- **verified** With the first and last pieces of those three reports (four tries each, 20 per form), the first submission was right in 12 of 20 tries as an object's text, 12 of 20 with marks around that text, 13 of 20 as a top-level string (3 tries failed altogether), and 18 of 20 as a top-level string between the marks `piece: ` and ` :end`, where the other two needed one more. areteloop uses the last form.
- **verified** A workflow agent's transcript can begin with the user's request that started the workflow, with the time of that request. Agents of two runs were recorded as started then; the agent's own task is the line that names its run and phase.

## Learned while giving parallel lanes their build output (#141)

Claude Code 2.1.358 on macOS (APFS), cargo 1.94.1, 2026-12-24.
A throwaway Rust workspace whose `target/` was built from version 1 of the source, with version 2 committed and not built.
A workflow started two agents at once with `isolation: 'worktree'`, and each built one member of the workspace.

- **docs** A `.worktreeinclude` file copies ignored files into every new worktree, also those of workflow agents. The docs do not say whether the copy shares blocks with the original or keeps modification times.
- **verified** With nothing set up, each lane compiled the native dependency (`libsqlite3-sys`) once: the same work twice, at the same time.
- **verified** `.worktreeinclude` with `target/` makes a full copy: the blocks are not shared (1 GB more per lane in the test), and every file gets the time of the copy. Cargo then found dependencies out of order and compiled `libsqlite3-sys` again in both lanes.
- **verified** That copy can also give a wrong result. For a member without dependencies the copied binary was newer than the lane's sources, so cargo built nothing and the lane ran version 1 of the program with version 2 of the source checked out. Do not put `target/` in `.worktreeinclude`.
- **verified** `cp -c -R -p` (an APFS clone that keeps modification times) took 0.12 seconds for a 1.1 GB `target/` and shared its blocks. Cargo compiled no native code in either lane, rebuilt the member whose source had changed, and both kinds of member gave version 2.
- **verified** `worktree.symlinkDirectories` with `target` also avoided the native compile, but one lane reported `Blocking waiting for file lock on artifact directory`: lanes that share one folder wait for each other, and each replaces the other's and the main checkout's binaries.
- **verified** In a copy of a real workspace with DuckDB, the first build took 168 seconds (1,170 seconds of processor time). Two lanes started at once each cloned its 2.4 GB, 9,165-file `target/` in 1.9 seconds and built in 13.5 seconds; `libduckdb-sys` was compiled in neither, and free disk space did not go down.
- **verified** On macOS, Node.js 24 refuses `COPYFILE_FICLONE_FORCE` with `ENOSYS`, and `cp -c` on an HFS+ volume makes a plain copy and exits with 0. areteloop therefore compares the volume and the file system type before it clones.
- **verified** A plugin's `PreToolUse` hook limited with `"if": "Bash(git reset --keep *)"` runs for a workflow agent in a worktree, also when the command goes on with `&& ...` (run 70): both lanes had their clone before the command ran.

## Unverified

- `laneSeed` on Linux (`cp --reflink=always` on Btrfs or XFS), and with directories other than cargo's `target/`, such as `node_modules` or Swift's `.build`.
- In a real run, a judge that blocks an unrelated change, and the fix task that follows. Run 69 had only changes the judge let stay.
- How auto mode counts a schema's characters, and what it does from 2027-02-16. The pieces are kept under 3,000 so that a different way of counting still fits.
- Behavior when an account cannot use an agent's frontmatter model (for example `fable`). The workflow retries such a call on the session model (`inherit`), which we verified works, but we could not reproduce an unavailable frontmatter model.
- Plugin workflows on the Pro plan with workflows disabled. We rely on the documented error and tell the user how to enable them.
- `resumeFromRunId` with a plugin workflow name. areteloop's resume does not depend on it.
- That, after a plugin update and `/reload-plugins`, a running workflow keeps its old script while the plugin's hooks run the new version. The docs say `/reload-plugins` applies changes in a running session, and the issue that led to #69 saw the workflow keep its version; the hook's side was not observed. areteloop's notice of a newer plugin (run.json and `notifyCommand`) depends on it; the status line does not, since `/areteloop:status` always runs the installed version.
- Whether a hook's `systemMessage`, returned for an agent inside a workflow, reaches the user's conversation. Not tested; areteloop does not use it.
- Windows and Linux. Scripts use Node.js and git only, but only macOS was tested.
- Whether any of OpenCode's `run --format json` events carries the ID of the model that answered. The runner reads none and records `"unknown"`.
