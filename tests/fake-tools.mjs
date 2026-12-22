// Fake coding tools for the runner's tests: an adapter that answers by role, and CLIs on PATH.
import { writeFileSync, mkdirSync, mkdtempSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spec, plan, testOut, check, reviewOut, verdict, noSimplify, shipped } from './harness.mjs'
import { sh } from './helpers.mjs'

// A user configuration without the keep-awake watcher, for runs in throwaway repositories.
export const CONFIG_OFF = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
writeFileSync(join(CONFIG_OFF, 'areteloop.json'), '{"keepAwake": false}\n')
// The tests may themselves run inside a coding tool's sandbox, where the runner refuses to start.
delete process.env.CODEX_SANDBOX
delete process.env.CODEX_SANDBOX_NETWORK_DISABLED

// The run stamp's constants, filled in as a tool that honours the schema would.
export function stamped(schema, value) {
  const run = {}
  for (const [k, s] of Object.entries(schema.properties.run.properties)) {
    if (s.const !== undefined) run[k] = s.const
    else if (k === 'withinBudget') run[k] = true
    else if (k === 'stopAfterMilestone') run[k] = false
  }
  return { run, ...value }
}

// A fake tool: answers by role, and its builder really commits, so the git checks see real work.
// reported, when given, is the model the tool says it used (a value, or a function of the request).
export function fakeAdapter(over = {}, { reported } = {}) {
  const calls = []
  return {
    calls,
    name: 'fake',
    async run(req) {
      calls.push(req)
      const by = {
        definer: () => spec(),
        planner: () => plan({ checks: [{ name: 'test', command: 'npm test', kind: 'test', required: true }] }),
        tester: () => testOut([check('test')]),
        builder: ({ cwd }) => {
          mkdirSync(join(cwd, 'src'), { recursive: true })
          writeFileSync(join(cwd, 'src', 'sum.js'), 'export const sum = (a, b) => a + b\n')
          sh(cwd, 'git', ['add', '.'])
          sh(cwd, 'git', ['commit', '-qm', 'feat: add sum'])
          const head = sh(cwd, 'git', ['rev-parse', 'HEAD'])
          return { status: 'done', completedTaskIds: ['T1'], headSha: head, commits: [head], filesChanged: ['src/sum.js'], branch: sh(cwd, 'git', ['branch', '--show-current']), worktreePath: cwd, notes: '', blockers: [] }
        },
        reviewer: () => reviewOut(),
        simplifier: ({ schema }) => (schema.properties.repo ? { ...noSimplify, repo: schema.properties.repo.const } : noSimplify),
        judge: () => verdict('PASS'),
        shipper: () => shipped(),
        ...over,
      }
      const f = by[req.role]
      const used = reported === undefined ? {} : { model: typeof reported === 'function' ? reported(req) : reported }
      if (!f) return { output: null, error: `no fake for ${req.role}`, usage: {}, ...used }
      const v = await f(req)
      if (v && v.raw) return { output: v.raw, error: '', usage: { output: 10, turns: 1 }, ...used }
      if (v && v.timedOut) return { output: null, error: 'fake timed out', usage: { input: 50, output: 3, turns: 1 }, timedOut: true, ...used }
      return { output: v ? stamped(req.schema, v) : null, error: v ? '' : 'nothing', usage: { input: 100, output: 10, cacheRead: 5, cacheWrite: 1, turns: 1 }, ...used }
    },
  }
}

// Fake CLIs on PATH: they record their arguments and answer, so the adapters' command lines are checked.
export function fakeBin(name, script) {
  const dir = mkdtempSync(join(tmpdir(), 'areteloop-bin-'))
  writeFileSync(join(dir, name), `#!/usr/bin/env node\n${script}\n`)
  chmodSync(join(dir, name), 0o755)
  return dir
}
