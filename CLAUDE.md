# areteloop development guide

areteloop is a Claude Code plugin.
Read `docs/ARCHITECTURE.md` for how the parts fit and `docs/DESIGN.md` for why.

## Engineering principles

- Orchestration belongs in `plugin/workflows/loop.js`, as code. Never move a transition, gate or limit into a prompt.
- Evidence over claims. The gate trusts exit codes and recorded outputs, never an agent's description of its own work. A subjective score must never override an objective failure.
- Ship stays unreachable without a passing gate, in the workflow and in the guard. Any change near `ship()`, `gateOf()` or the guard's `publishBlocker()` needs a test proving that.
- Fail safely. When in doubt, stop with a clear termination reason instead of guessing.
- Simplicity first. No runtime dependencies: scripts use Node.js built-ins and git only. No servers, databases or telemetry.
- Use only Claude Code features confirmed in official docs or by a recorded experiment in `docs/RESEARCH.md`. Never guess a manifest field, frontmatter key, model id or workflow API.

## Layout

The installable plugin is `plugin/`; the marketplace at the repository root lists it as `./plugin`.
Everything else (docs, tests, tooling) stays out of what users install.

- `plugin/workflows/loop.js`: one requirement through every phase and the gate. `plugin/workflows/milestones.js`: roadmaps; runs `loop` once per milestone. A workflow must never share its name with a skill (a test enforces it).
- Workflows are plain JavaScript; the runtime forbids imports, filesystem access, `Date.now()`, `Math.random()` and argument-less `new Date()`.
- `plugin/agents/*.md`: one role per file. Read-only roles must not get Edit or Write tools.
- `plugin/skills/*/SKILL.md`: entry points. They share `plugin/references/procedure.md`, which `state.mjs procedure` prints into the skill; `${CLAUDE_PLUGIN_ROOT}` is not substituted inside it. Never inject plugin files with `cat`: manual mode blocks reading files outside the project.
- `plugin/.codex-plugin/plugin.json`, `plugin/codex/`: the plugin's Codex side. Its skills only call the runner, and use nothing only Claude Code has (a test enforces it).
- `plugin/scripts/state.mjs`: the only writer of run state. `plugin/scripts/hook.mjs`: hook entry and evidence recorder. `plugin/scripts/guard.mjs`: the permission guard. `plugin/scripts/lib.mjs`: shared helpers. `plugin/runner/`: the same loop with other coding tools' agents, `cli.mjs` its entry point; with `--detach` it too outlives a command. `plugin/scripts/awake.mjs`: the keep-awake watcher, which outlives a command; besides its pid file it writes only the run's `sleep.jsonl`. `plugin/scripts/seed.mjs`: a hook of its own that clones the `laneSeed` directories into a parallel lane; it writes only the run's `seeds/`.

## Development rules

- Keep the workflow's schemas, the harness fixtures in `tests/harness.mjs`, and the agents' instructions consistent. The harness validates every mock output against the real schema, so a schema change shows up as test failures.
- User input reaches scripts only through quoted heredocs and is validated in code.
- Never write run state anywhere but `<git common dir>/areteloop/` of the target repository (normally `.git/areteloop/`), and never touch the user's `.gitignore`.
- Commits use Conventional Commits. `CHANGELOG.md` is generated with `git cliff --tag vX.Y.Z -o CHANGELOG.md`; never edit it by hand.
- Bump `version` in `plugin/.claude-plugin/plugin.json`, `plugin/.codex-plugin/plugin.json` and `package.json` together (a test enforces it); installed users only receive an update when it changes.

## Testing requirements

Run before every commit:

```sh
npm run check
```

It syntax-checks the scripts, runs all tests, and validates the plugin (`--strict`) and the marketplace.

- `tests/loop.test.mjs`: workflow scenarios with mocked agents. Every new branch in `loop.js` gets a scenario.
- `tests/hook.test.mjs`, `tests/state.test.mjs`: guard, recorder, redaction and state, against throwaway git repositories.
- `tests/runner.test.mjs`, `tests/detach.test.mjs`: the standalone runner with fake tools (`tests/fake-tools.mjs`), and its own process: detached runs, status and stop.
- `tests/codex.test.mjs`: the Codex manifest and skills against the runner they call.
- `tests/seed.test.mjs`: build output for parallel lanes, with real worktrees and clones.
- `tests/topology.test.mjs`: single-repository and monorepo behavior (Cargo, JavaScript workspaces, several services) that multi-repository work must not change, and a stored copy of every agent prompt of a single-repository run in `tests/fixtures/single-repo-calls.json`. A prompt change shows up as a diff there; review it, then regenerate with `UPDATE_GOLDEN=1 node --test tests/topology.test.mjs`.
- `tests/multirepo.test.mjs` (registry and read-only repositories), `tests/writable.test.mjs` (writable repositories: branches, guard, hook, gate, integration checks), `tests/recovery.test.mjs` (resume, stop and status across repositories) and `tests/hardening.test.mjs` (commands built to get around the guard, read-only snapshots, disclosure) against throwaway repositories and mocked workflows. Any change near the repository rules in `guard.mjs`, `hook.mjs`, `startBranches`, `repositoryReasons`, the resume checks in `state.mjs` or the disclosure and snapshot helpers in `lib.mjs` needs a mutation that one of them catches.
- Before a mutation in gate or guard logic is considered covered, break it on purpose and confirm a test fails.
- Real Claude Code runs (installation, end-to-end) are manual; record what was run and its outcome in the release notes. Never mark something verified that was not run.

## Using areteloop on this repository

- Feature, runner and documentation work may go through `/areteloop:run` in local mode. Run it from the installed plugin, never in a session started with `--plugin-dir plugin`: there the guard and hook a builder edits would judge that same builder.
- Changes to the rules of the gate, the guard, the hook or the workflow (`gateOf()`, `ship()`, `publishBlocker()`, `guard.mjs`, `hook.mjs`, `loop.js` transitions) are made by hand.
- A passing gate is not the end. Before merging a run's branch, read its diff, run `npm run check`, break each new branch on purpose as the testing requirements ask, and reproduce any behavior the reviewer questioned (runs 55 to 58 in `docs/RESEARCH.md`: one passed with a regression its reviewer had named).

## Documentation conventions

- English only. One sentence per line in Markdown.
- Never use the em dash; use a plain hyphen.
- Separate verified facts, assumptions, decisions and unverified items, as `docs/RESEARCH.md` does.
