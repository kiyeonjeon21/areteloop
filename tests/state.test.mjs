import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdirSync, existsSync, appendFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { prepare, finish, statusData, inspect, parseUserArgs, splitArgs } from '../plugin/scripts/state.mjs'
import { tempRepo, sh } from './helpers.mjs'

const STATE = fileURLToPath(new URL('../plugin/scripts/state.mjs', import.meta.url))
const env = { ...process.env, CLAUDE_CONFIG_DIR: '/nonexistent-areteloop-test' }
process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR

function addEvent(root, runId, e) {
  appendFileSync(join(root, '.git', 'areteloop', 'runs', runId, 'events.jsonl'), JSON.stringify(e) + '\n')
}

test('preflight reports facts and never fails outside a repository', () => {
  const out = execFileSync('node', [STATE, 'preflight'], { cwd: '/', encoding: 'utf8', env })
  assert.equal(JSON.parse(out).inGitRepo, false)
})

test('a new run creates its own branch and excludes its state from git status', () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'all', requirement: 'Add sum' }, r.dir)
    assert.equal(args.mode, 'local')
    assert.equal(args.phase, 'all')
    assert.match(args.repo.runBranch, /^areteloop\/\d{8}-\d{6}-[0-9a-f]{4}$/)
    assert.equal(sh(r.dir, 'git', ['branch', '--show-current']), args.repo.runBranch)
    assert.equal(args.repo.baseBranch, 'main')
    assert.equal(args.repo.clean, true)
    assert.equal(sh(r.dir, 'git', ['status', '--porcelain']), '')
    assert.ok(existsSync(join(r.dir, '.git', 'areteloop', 'runs', args.runId, 'run.json')))
    assert.ok(!existsSync(join(r.dir, '.areteloop')), 'no state in the working tree')
    assert.match(readFileSync(join(r.dir, '.git', 'info', 'exclude'), 'utf8'), /^\.claude\/worktrees\/$/m)
  } finally { r.cleanup() }
})

test('a dirty working tree is refused and left untouched', () => {
  const r = tempRepo()
  try {
    writeFileSync(join(r.dir, 'README.md'), 'user edit\n')
    writeFileSync(join(r.dir, 'notes.txt'), 'untracked\n')
    assert.throws(() => prepare({ phase: 'all', requirement: 'x' }, r.dir), /uncommitted changes[\s\S]*README.md[\s\S]*notes.txt/)
    assert.equal(sh(r.dir, 'git', ['branch', '--show-current']), 'main')
    assert.equal(readFileSync(join(r.dir, 'README.md'), 'utf8'), 'user edit\n')
    // Plan mode does not change files, so it is allowed.
    const args = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
    assert.equal(args.mode, 'plan')
    assert.equal(args.repo.clean, false)
    assert.equal(args.repo.runBranch, undefined)
  } finally { r.cleanup() }
})

test('a repository without commits is refused', () => {
  const r = tempRepo()
  try {
    const empty = join(r.dir, 'empty')
    mkdirSync(empty)
    sh(empty, 'git', ['init', '-q'])
    assert.throws(() => prepare({ phase: 'all', requirement: 'x' }, empty), /no commits/)
  } finally { r.cleanup() }
})

test('configuration merges user, project and flags, and rejects invalid values', () => {
  const r = tempRepo()
  try {
    mkdirSync(join(r.dir, '.claude'))
    writeFileSync(join(r.dir, '.claude', 'areteloop.json'), JSON.stringify({ limits: { maxIterations: 3 }, models: { judge: 'opus' } }))
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'config'])
    const args = prepare({ phase: 'plan', requirement: 'x', flags: { models: { builder: 'sonnet' } } }, r.dir)
    assert.deepEqual(args.limits, { maxIterations: 3 })
    assert.deepEqual(args.models, { judge: 'opus', builder: 'sonnet' })
    assert.throws(() => prepare({ phase: 'plan', requirement: 'x', flags: { limits: { maxIterations: 0 } } }, r.dir), /maxIterations/)
    assert.throws(() => prepare({ phase: 'plan', requirement: 'x', flags: { models: { judge: 'x; rm -rf /' } } }, r.dir), /valid model/)
    assert.throws(() => prepare({ phase: 'plan', requirement: 'x', flags: { models: { boss: 'opus' } } }, r.dir), /unknown role/)
  } finally { r.cleanup() }
})

test('pr mode reports GitHub auth and remote facts for the workflow to enforce', () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'all', requirement: 'x', flags: { mode: 'pr' } }, r.dir)
    assert.equal(args.mode, 'pr')
    assert.equal(args.repo.hasRemote, false)
    assert.equal(typeof args.repo.ghAuth, 'boolean')
  } finally { r.cleanup() }
})

test('build attaches to the latest planned run and creates its branch then', () => {
  const r = tempRepo()
  try {
    const planned = prepare({ phase: 'plan', requirement: 'Add sum' }, r.dir)
    addEvent(r.dir, planned.runId, { role: 'definer', phase: 'define', iteration: 0, output: { summary: 's', blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, planned.runId, { role: 'planner', phase: 'plan', iteration: 0, output: { tasks: [{ id: 'T1' }], checks: [] } })
    finish(planned.runId, { status: 'planned', terminationReason: 'plan_only' }, r.dir)
    const args = prepare({ phase: 'build' }, r.dir)
    assert.equal(args.runId, planned.runId)
    assert.equal(args.phase, 'build')
    assert.equal(args.mode, 'local')
    assert.equal(sh(r.dir, 'git', ['branch', '--show-current']), `areteloop/${planned.runId}`)
    assert.deepEqual(args.plan.tasks, [{ id: 'T1' }])
    assert.deepEqual(args.completedTaskIds, [])
  } finally { r.cleanup() }
})

test('build without a plan is refused', () => {
  const r = tempRepo()
  try {
    assert.throws(() => prepare({ phase: 'build' }, r.dir), /plan first/)
  } finally { r.cleanup() }
})

test('standalone review on a feature branch diffs against the merge base', () => {
  const r = tempRepo()
  try {
    const base = sh(r.dir, 'git', ['rev-parse', 'HEAD'])
    sh(r.dir, 'git', ['switch', '-qc', 'feature'])
    writeFileSync(join(r.dir, 'a.txt'), 'a\n')
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'a'])
    const args = prepare({ phase: 'review' }, r.dir)
    assert.equal(args.repo.baseSha, base)
    assert.equal(args.repo.runBranch, 'feature')
  } finally { r.cleanup() }
})

test('standalone simplify refuses to work on the default branch', () => {
  const r = tempRepo()
  try {
    assert.throws(() => prepare({ phase: 'simplify' }, r.dir), /feature branch/)
  } finally { r.cleanup() }
})

test('resume rebuilds args from recorded evidence and returns to the run branch', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'Add sum' }, r.dir)
    const spec = { summary: 's', blockingQuestions: [], acceptanceCriteria: [{ id: 'AC-1' }] }
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, output: spec })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, output: { tasks: [{ id: 'T1' }, { id: 'T2' }], checks: [] } })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'baseline', iteration: 0, output: { checks: [], headSha: 'x' } })
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 1, output: { status: 'done', completedTaskIds: ['T1'], worktreePath: r.dir } })
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 1, output: { status: 'done', completedTaskIds: ['T2'], worktreePath: `${r.dir}/.claude/worktrees/w` } })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'test', iteration: 1, output: { checks: [] } })
    sh(r.dir, 'git', ['switch', '-q', 'main'])
    const res = prepare({ phase: 'resume', clarifications: 'use integers' }, r.dir)
    assert.equal(res.runId, a.runId)
    assert.equal(res.phase, 'all')
    assert.deepEqual(res.spec, spec)
    assert.deepEqual(res.completedTaskIds, ['T1'])
    assert.equal(res.iterationsUsed, 1)
    assert.ok(res.baseline)
    assert.match(res.clarifications, /use integers/)
    assert.equal(sh(r.dir, 'git', ['branch', '--show-current']), a.repo.runBranch)
  } finally { r.cleanup() }
})

test('resume after clarification questions re-runs Define', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'Add a cache' }, r.dir)
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, output: { blockingQuestions: ['Which store?'] } })
    finish(a.runId, { status: 'stopped', terminationReason: 'needs_clarification' }, r.dir)
    const res = prepare({ phase: 'resume', clarifications: 'Redis' }, r.dir)
    assert.equal(res.spec, undefined)
    assert.equal(res.clarifications, 'Redis')
  } finally { r.cleanup() }
})

test('finish stores a redacted result, clears the active run and reports', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    addEvent(r.dir, a.runId, { role: 'judge', phase: 'judge', iteration: 1, output: { verdict: 'FAIL', rootCause: 'implementation' } })
    const text = finish(a.runId, { status: 'stopped', terminationReason: 'max_iterations', detail: 'token=ghp_abcdefghijklmnopqrstuvwxyz0123', unresolved: ['check test failed: t1'], nextSteps: ['fix it'], spec: { big: true } }, r.dir)
    assert.match(text, /Status: stopped \(max_iterations\)/)
    assert.match(text, /Judge verdicts: #1 FAIL/)
    assert.match(text, /check test failed: t1/)
    assert.doesNotMatch(text, /ghp_/)
    const d = statusData(a.runId, r.dir)
    assert.equal(d.result.spec, undefined)
    assert.ok(d.run.history[0].durationMs >= 0)
    assert.equal(inspect(r.dir).activeRun, null)
    assert.throws(() => finish(a.runId, { nope: 1 }, r.dir), /status/)
  } finally { r.cleanup() }
})

test('the CLI exits 2 with a message on user errors', () => {
  const r = tempRepo()
  try {
    writeFileSync(join(r.dir, 'x.txt'), 'dirty')
    let err
    try { execFileSync('node', [STATE, 'prepare', 'all'], { cwd: r.dir, input: '"Add x"', encoding: 'utf8', env, stdio: 'pipe' }) } catch (e) { err = e }
    assert.equal(err.status, 2)
    assert.match(err.stderr, /uncommitted changes/)
  } finally { r.cleanup() }
})

test('resume counts merged worktree lanes and ignores tasks from an older plan', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, output: { blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, output: { tasks: [{ id: 'T1' }, { id: 'T2' }], checks: [] } })
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 1, output: { status: 'done', completedTaskIds: ['T2'], worktreePath: r.dir } })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 1, output: { tasks: [{ id: 'T1' }, { id: 'T2' }, { id: 'T3' }], checks: [] } })
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 2, output: { status: 'done', completedTaskIds: ['T1'], worktreePath: `${r.dir}/.claude/worktrees/w1` } })
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 2, output: { taskIds: ['T1'], merged: true, conflict: false } })
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 2, output: { taskIds: ['T3'], merged: false, conflict: true } })
    addEvent(r.dir, a.runId, { role: 'simplifier', phase: 'simplify', iteration: 2, output: { changed: false } })
    const res = prepare({ phase: 'resume' }, r.dir)
    assert.deepEqual(res.completedTaskIds, ['T1'])
    assert.equal(res.simplifyDone, true)
  } finally { r.cleanup() }
})

test('a run that opened a pull request is never resumed', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    addEvent(r.dir, a.runId, { role: 'shipper', phase: 'ship', iteration: 1, output: { status: 'shipped', prUrl: 'https://github.com/o/r/pull/1' } })
    assert.throws(() => prepare({ phase: 'resume' }, r.dir), /already opened a pull request.*pull\/1/)
  } finally { r.cleanup() }
})

test('resume never overwrites the user\'s ignored files when switching branches', () => {
  const r = tempRepo()
  try {
    writeFileSync(join(r.dir, '.gitignore'), 'config.local.json\n')
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'ignore'])
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    writeFileSync(join(r.dir, 'config.local.json'), 'from the run\n')
    sh(r.dir, 'git', ['add', '-f', 'config.local.json'])
    sh(r.dir, 'git', ['commit', '-qm', 'track it'])
    sh(r.dir, 'git', ['switch', '-q', 'main'])
    writeFileSync(join(r.dir, 'config.local.json'), 'user secret\n')
    assert.throws(() => prepare({ phase: 'resume' }, r.dir))
    assert.equal(readFileSync(join(r.dir, 'config.local.json'), 'utf8'), 'user secret\n')
    assert.equal(sh(r.dir, 'git', ['branch', '--show-current']), 'main')
    assert.ok(a.runId)
  } finally { r.cleanup() }
})

test('resume of a plan-only run implements it on a new run branch', () => {
  const r = tempRepo()
  try {
    const p = prepare({ phase: 'plan', requirement: 'Add sum' }, r.dir)
    addEvent(r.dir, p.runId, { role: 'definer', phase: 'define', iteration: 0, output: { blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, p.runId, { role: 'planner', phase: 'plan', iteration: 0, output: { tasks: [{ id: 'T1' }], checks: [] } })
    finish(p.runId, { status: 'planned', terminationReason: 'plan_only' }, r.dir)
    const res = prepare({ phase: 'resume' }, r.dir)
    assert.equal(res.runId, p.runId)
    assert.equal(res.mode, 'local')
    assert.equal(res.repo.runBranch, `areteloop/${p.runId}`)
    assert.equal(sh(r.dir, 'git', ['branch', '--show-current']), res.repo.runBranch)
    assert.ok(res.spec && res.plan)
  } finally { r.cleanup() }
})

test('resume of a plan-only run refuses a dirty tree', () => {
  const r = tempRepo()
  try {
    const p = prepare({ phase: 'plan', requirement: 'Add sum' }, r.dir)
    finish(p.runId, { status: 'planned', terminationReason: 'plan_only' }, r.dir)
    writeFileSync(join(r.dir, 'README.md'), 'edit\n')
    assert.throws(() => prepare({ phase: 'resume' }, r.dir), /uncommitted/)
    assert.equal(sh(r.dir, 'git', ['branch', '--show-current']), 'main')
  } finally { r.cleanup() }
})

test('the procedure subcommand prints the shared skill procedure', () => {
  const out = execFileSync('node', [STATE, 'procedure'], { cwd: '/', encoding: 'utf8', env })
  assert.match(out, /^# areteloop procedure/)
  assert.match(out, /Workflow tool with `name: "areteloop:loop"`/)
})

test('every skill that injects the procedure does it through the state script, never cat', () => {
  const dir = fileURLToPath(new URL('../plugin/skills/', import.meta.url))
  for (const name of readdirSync(dir)) {
    const text = readFileSync(join(dir, name, 'SKILL.md'), 'utf8')
    assert.doesNotMatch(text, /!`cat /, name)
    for (const m of text.matchAll(/!`([^`]+)`/g)) assert.match(m[1], /^node \$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/state\.mjs /, `${name}: ${m[1]}`)
    if (/state\.mjs procedure/.test(text)) assert.match(text, /allowed-tools: Bash\(node \$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/state\.mjs \*\)/, name)
  }
})

test('raw arguments are parsed into requirement and flags by the script', () => {
  assert.deepEqual(parseUserArgs('all', '"Add a --json flag to export" --mode plan --max-iterations 3 --model builder=sonnet --model judge=opus'), {
    phase: 'all', requirement: 'Add a --json flag to export', flags: { mode: 'plan', limits: { maxIterations: 3 }, models: { builder: 'sonnet', judge: 'opus' } },
  })
  assert.equal(parseUserArgs('all', "Don't break the API, add caching").requirement, "Don't break the API, add caching")
  assert.equal(parseUserArgs('all', 'Add x --max-parallel=2').flags.limits.maxParallel, 2)
  assert.equal(parseUserArgs('review', '--base main').base, 'main')
  const r = parseUserArgs('resume', '--run 20261129-000000-abcd use Redis, not Memcached')
  assert.equal(r.runId, '20261129-000000-abcd')
  assert.equal(r.clarifications, 'use Redis, not Memcached')
  assert.throws(() => parseUserArgs('all', 'x --max-iterations three'), /whole number/)
  assert.throws(() => parseUserArgs('all', 'x --force'), /Unknown option --force/)
  assert.throws(() => parseUserArgs('all', 'x --model sonnet'), /ROLE=MODEL/)
  assert.throws(() => parseUserArgs('resume', '--run ../../x'), /Unknown run id/)
  assert.deepEqual(splitArgs(`'single quoted' "double" plain`), ['single quoted', 'double', 'plain'])
})

test('the prepare CLI takes the phase and raw arguments, with no JSON from the model', () => {
  const r = tempRepo()
  try {
    const out = JSON.parse(execFileSync('node', [STATE, 'prepare', 'plan'], { cwd: r.dir, input: '"Add sum" --max-iterations 2\n', encoding: 'utf8', env }))
    assert.equal(out.requirement, 'Add sum')
    assert.equal(out.mode, 'plan')
    assert.deepEqual(out.limits, { maxIterations: 2 })
    let err
    try { execFileSync('node', [STATE, 'prepare'], { cwd: r.dir, input: 'x', encoding: 'utf8', env, stdio: 'pipe' }) } catch (e) { err = e }
    assert.equal(err.status, 2)
  } finally { r.cleanup() }
})

test('finish stores the report the workflow recorded, without input from the model', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    addEvent(r.dir, a.runId, { at: new Date().toISOString(), role: 'recorder', phase: 'report', iteration: 1, output: { report: { status: 'ready', terminationReason: 'quality_gate_passed', detail: '', nextSteps: ['merge it'], prUrl: '' } } })
    const out = execFileSync('node', [STATE, 'finish', a.runId], { cwd: r.dir, input: '', encoding: 'utf8', env })
    assert.match(out, /Status: ready \(quality_gate_passed\)/)
    assert.match(out, /merge it/)
  } finally { r.cleanup() }
})

test('finish ignores a report recorded before the current phase started', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    addEvent(r.dir, a.runId, { at: '2000-01-01T00:00:00.000Z', role: 'recorder', phase: 'report', iteration: 1, output: { report: { status: 'ready', terminationReason: 'quality_gate_passed' } } })
    let err
    try { execFileSync('node', [STATE, 'finish', a.runId], { cwd: r.dir, input: '', encoding: 'utf8', env, stdio: 'pipe' }) } catch (e) { err = e }
    assert.equal(err.status, 2)
    assert.match(err.stderr, /No final report was recorded/)
  } finally { r.cleanup() }
})
