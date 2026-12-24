import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdirSync, existsSync, appendFileSync, readdirSync, realpathSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { prepare, finish, status, statusData, inspect, parseUserArgs, note, cleanupWorktrees, stop, diffSplit, runEstimate, estimate, percentile, activeMs, answersText, budgetState, lastContributor, projectGuides, TOKEN_LIMITS } from '../plugin/scripts/state.mjs'
import { tempRepo, sh } from './helpers.mjs'
import { ROLES } from '../plugin/scripts/lib.mjs'
import { runRoadmap, happy, spec as specOut, plan as planOut, verdict } from './harness.mjs'

const STATE = fileURLToPath(new URL('../plugin/scripts/state.mjs', import.meta.url))
// A user configuration that turns the keep-awake watcher off, so `state.mjs prepare` in these tests
// starts no watcher and no caffeinate (tests/awake.test.mjs covers the watcher).
const CONFIG_HOME = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
writeFileSync(join(CONFIG_HOME, 'areteloop.json'), '{"keepAwake": false}\n')
process.on('exit', () => rmSync(CONFIG_HOME, { recursive: true, force: true }))
const env = { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_HOME }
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
    assert.match(readFileSync(join(r.dir, '.git', 'info', 'exclude'), 'utf8'), /^\.claude\/scratch\/$/m)
  } finally { r.cleanup() }
})

test('the root package.json scripts reach the workflow, bounded and redacted', () => {
  const r = tempRepo()
  try {
    assert.equal(prepare({ phase: 'plan', requirement: 'x' }, r.dir).repo.scripts, undefined, 'no package.json')
    writeFileSync(join(r.dir, 'package.json'), JSON.stringify({ scripts: {
      check: 'pnpm lint && pnpm test', lint: 'eslint .', test: 'vitest run',
      deploy: 'TOKEN=ghp_' + 'a'.repeat(36) + ' wrangler deploy',
      'bad name': 'x', long: 'y'.repeat(1001), notString: 3,
    } }))
    sh(r.dir, 'git', ['add', 'package.json'])
    sh(r.dir, 'git', ['commit', '-qm', 'pkg'])
    const { scripts } = prepare({ phase: 'plan', requirement: 'x' }, r.dir).repo
    assert.deepEqual(Object.keys(scripts), ['check', 'lint', 'test', 'deploy'])
    assert.equal(scripts.check, 'pnpm lint && pnpm test')
    assert.doesNotMatch(scripts.deploy, /ghp_a{36}/)
  } finally { r.cleanup() }
})

test('--until names the milestone a roadmap stops after, at start and on resume', () => {
  assert.equal(parseUserArgs('roadmap', 'docs/SPEC.md --auto --until M3').until, 'M3')
  assert.equal(parseUserArgs('resume', '--until M5').until, 'M5')
  assert.throws(() => parseUserArgs('all', '--until M3 add a flag'), /--until works with \/areteloop:roadmap/)
  assert.throws(() => parseUserArgs('roadmap', '--until "M3; rm" spec.md'), /--until takes a milestone id/)
  const r = tempRepo()
  try {
    const a = prepare(parseUserArgs('roadmap', 'Build a CLI in steps --auto --until M2'), r.dir)
    assert.equal(a.until, 'M2')
    finish(a.runId, { status: 'stopped', terminationReason: 'stopped_after_milestone' }, r.dir)
    assert.equal(prepare(parseUserArgs('resume', '--until M3'), r.dir).until, 'M3')
    finish(a.runId, { status: 'stopped', terminationReason: 'stopped_after_milestone' }, r.dir)
    assert.equal(prepare(parseUserArgs('resume', ''), r.dir).until, undefined, 'each attempt chooses its own stop')
    const plain = tempRepo()
    try {
      const b = prepare({ phase: 'all', requirement: 'x' }, plain.dir)
      finish(b.runId, { status: 'stopped', terminationReason: 'max_iterations' }, plain.dir)
      assert.throws(() => prepare(parseUserArgs('resume', '--until M2'), plain.dir), /only when resuming a roadmap/)
    } finally { plain.cleanup() }
  } finally { r.cleanup() }
})

test('stop --after-milestone leaves a roadmap running with a request that status shows and resume clears', () => {
  const r = tempRepo()
  try {
    const a = prepare(parseUserArgs('roadmap', 'Build a CLI in steps --auto'), r.dir)
    const out = execFileSync('node', [STATE, 'stop'], { cwd: r.dir, input: '--after-milestone\n', encoding: 'utf8' })
    assert.match(out, /will stop after the milestone in progress passes or fails its quality gate/)
    const run = () => JSON.parse(readFileSync(join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'run.json'), 'utf8'))
    assert.equal(run().status, 'running')
    assert.equal(run().stopAfterMilestone, true)
    assert.match(status(a.runId, r.dir), /^Stop requested: the roadmap ends after the milestone in progress\.$/m)
    assert.throws(() => execFileSync('node', [STATE, 'stop'], { cwd: r.dir, input: '--now\n', encoding: 'utf8', stdio: 'pipe' }), /Unknown option --now/)
    finish(a.runId, { status: 'stopped', terminationReason: 'stopped_after_milestone' }, r.dir)
    prepare(parseUserArgs('resume', ''), r.dir)
    assert.equal(run().stopAfterMilestone, undefined)
    const plain = tempRepo()
    try {
      prepare({ phase: 'all', requirement: 'x' }, plain.dir)
      assert.throws(() => stop(undefined, plain.dir, { afterMilestone: true }), /not a roadmap/)
    } finally { plain.cleanup() }
  } finally { r.cleanup() }
})

test('the user\'s shell reaches the workflow', () => {
  const r = tempRepo()
  const saved = process.env.SHELL
  try {
    process.env.SHELL = '/bin/zsh'
    assert.equal(prepare({ phase: 'plan', requirement: 'x' }, r.dir).repo.shell, 'zsh')
    process.env.SHELL = '/weird/sh; rm -rf /'
    assert.equal(prepare({ phase: 'plan', requirement: 'y' }, r.dir).repo.shell, undefined)
  } finally {
    if (saved === undefined) delete process.env.SHELL
    else process.env.SHELL = saved
    r.cleanup()
  }
})

test('each run gets a scratch directory outside the repository, removed when the run ends', () => {
  // Issue #58.
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    const S = a.repo.scratch
    assert.equal(S, join(r.dir, '.claude', 'scratch', `areteloop-${a.runId}`), 'inside the project, where agents may read')
    assert.ok(existsSync(S))
    writeFileSync(join(S, 'note.txt'), 'x')
    assert.equal(sh(r.dir, 'git', ['status', '--porcelain']), '', 'excluded from git')
    const run = () => JSON.parse(readFileSync(join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'run.json'), 'utf8'))
    assert.equal(run().scratch, S)
    writeFileSync(join(S, 'shot.png'), 'x')
    finish(a.runId, { status: 'stopped', terminationReason: 'max_iterations' }, r.dir)
    assert.ok(!existsSync(S), 'removed when the run ends')
    assert.equal(prepare({ phase: 'resume' }, r.dir).repo.scratch, S, 'the same path on resume')
    assert.ok(existsSync(S))
    writeFileSync(join(S, 'left.txt'), 'x')
    stop(a.runId, r.dir)
    assert.ok(!existsSync(S), 'removed on stop')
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
    const text = finish(a.runId, { status: 'stopped', terminationReason: 'max_iterations', detail: 'token=ghp_abcdefghijklmnopqrstuvwxyz0123', unresolved: ['check test failed: t1'], nextSteps: ['fix it'], summary: { remarks: ['unrelated change: a free port (useful)'] }, spec: { big: true } }, r.dir)
    assert.match(text, /which the judge let stay \(keep or revert them yourself\):\n  - unrelated change: a free port \(useful\)/)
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
  assert.match(out, /`workflow` value/)
  assert.match(out, /`args` object from that output, unchanged/)
  assert.match(out, /node <STATE> bootstrap/)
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
  const rm = parseUserArgs('roadmap', 'docs/SPEC.md --auto --max-milestones 4')
  assert.equal(rm.auto, true)
  assert.equal(rm.flags.limits.maxMilestones, 4)
  assert.equal(rm.requirement, 'docs/SPEC.md')
  assert.equal(parseUserArgs('roadmap', '--auto --mode pr docs/SPEC.md').requirement, 'docs/SPEC.md')
  assert.throws(() => parseUserArgs('roadmap', 'x --auto=yes'), /--auto takes no value/)
  assert.equal(parseUserArgs('all', "Don't break the API, add caching").requirement, "Don't break the API, add caching")
  assert.equal(parseUserArgs('all', 'Add x --max-parallel=2').flags.limits.maxParallel, 2)
  assert.equal(parseUserArgs('review', '--base main').base, 'main')
  const r = parseUserArgs('resume', '--run 20261129-000000-abcd use Redis, not Memcached')
  assert.equal(r.runId, '20261129-000000-abcd')
  assert.equal(r.clarifications, 'use Redis, not Memcached')
  assert.throws(() => parseUserArgs('all', 'x --max-iterations three'), /whole number/)
  assert.throws(() => parseUserArgs('all', 'x --max-iterations'), /needs a value/)
  assert.throws(() => parseUserArgs('all', '--force x'), /Unknown option --force/)
  assert.throws(() => parseUserArgs('all', 'x --model sonnet'), /ROLE=MODEL/)
  assert.throws(() => parseUserArgs('resume', '--run ../../x'), /Unknown run id/)
})

test('--model is checked when it is parsed: a known role and a usable model name', () => {
  for (const pos of ['x --model %s', '--model %s x']) {
    const parse = v => parseUserArgs('all', pos.replace('%s', v))
    assert.throws(() => parse('boss=opus'), e => /unknown role/.test(e.message) && /"boss"/.test(e.message) && e.message.includes(ROLES.join(', ')))
    assert.throws(() => parse(`builder=${'m'.repeat(101)}`), /longer than 100 characters/)
    assert.deepEqual(parse(`builder=${'m'.repeat(100)}`).flags.models, { builder: 'm'.repeat(100) })
    assert.throws(() => parse('builder='), /model is empty/)
    assert.throws(() => parse('=opus'), /ROLE=MODEL/)
    for (const role of ROLES) assert.deepEqual(parse(`${role}=sonnet`).flags.models, { [role]: 'sonnet' })
  }
  assert.deepEqual(parseUserArgs('all', 'x --model builder=sonnet --model judge=opus').flags.models, { builder: 'sonnet', judge: 'opus' })
  assert.deepEqual(parseUserArgs('all', '--model builder=sonnet --model judge=opus x').flags.models, { builder: 'sonnet', judge: 'opus' })
  assert.deepEqual(parseUserArgs('all', 'x --model=builder=sonnet').flags.models, { builder: 'sonnet' })
  assert.deepEqual(parseUserArgs('all', '--model=builder=sonnet x').flags.models, { builder: 'sonnet' })
  assert.throws(() => parseUserArgs('all', 'x --model=boss=opus'), /unknown role "boss"/)
  // parseUserArgs splits on whitespace, so a model with a space only arrives through flags.models.
  const r = tempRepo()
  try {
    assert.throws(() => prepare({ phase: 'plan', requirement: 'x', flags: { models: { builder: 'a b' } } }, r.dir), /valid model/)
  } finally { r.cleanup() }
})

test('text between the flags is kept byte for byte, including options, quotes and line breaks', () => {
  // Found in real runs (issue #1): an answer mentioning a Playwright option failed as an unknown
  // option, and quotes and line breaks in a requirement were dropped or collapsed.
  const answer = 'Playwright checks must use --project=unauthenticated, and pass --grep @smoke too.'
  assert.equal(parseUserArgs('resume', answer).clarifications, answer)
  assert.equal(parseUserArgs('resume', `--run 20261129-000000-abcd ${answer}`).clarifications, answer)
  const korean = '사용자 요청: 버튼 문구를 "단골로"로 바꾸고,\n배너는 "오늘 밤, 산에 불이 켜져요"로 업데이트해줘.\n\n두 번째 문단.'
  assert.equal(parseUserArgs('roadmap', korean).requirement, korean)
  assert.equal(parseUserArgs('roadmap', `--auto ${korean}\n--mode pr`).requirement, korean)
  const check = `Use this check instead: grep -q 'addEventListener("push"' public/sw.js`
  assert.equal(parseUserArgs('resume', check).clarifications, check)
  // A flag-like word in the middle is text; only the start and the end are read as flags.
  assert.equal(parseUserArgs('all', 'Add --dry-run to the deploy script --mode plan').requirement, 'Add --dry-run to the deploy script')
  // Quotes are removed only when one pair wraps the whole text.
  assert.equal(parseUserArgs('all', `'Rename "a" to "b"'`).requirement, 'Rename "a" to "b"')
  assert.equal(parseUserArgs('all', '"a" and "b"').requirement, '"a" and "b"')
})

test('the prepare CLI takes the phase and raw arguments, with no JSON from the model', () => {
  const r = tempRepo()
  try {
    const ref = JSON.parse(execFileSync('node', [STATE, 'prepare', 'plan'], { cwd: r.dir, input: '"Add sum" --max-iterations 2\n', encoding: 'utf8', env }))
    const out = JSON.parse(readFileSync(join(r.dir, '.git', 'areteloop', 'runs', ref.runId, 'args.json'), 'utf8')).args
    assert.equal(out.requirement, 'Add sum')
    assert.equal(out.mode, 'plan')
    assert.equal(ref.mode, 'plan')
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

test('roadmap prepare detects a spec file inside the repository and names the roadmap workflow', () => {
  const r = tempRepo()
  try {
    mkdirSync(join(r.dir, 'docs'))
    writeFileSync(join(r.dir, 'docs', 'SPEC.md'), '# spec\n')
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'spec'])
    const cwd = process.cwd()
    process.chdir(r.dir)
    try {
      const a = prepare(parseUserArgs('roadmap', 'docs/SPEC.md start with the CLI'), r.dir)
      assert.equal(a.workflow, 'areteloop:milestones')
      assert.equal(a.specPath, 'docs/SPEC.md')
      assert.equal(a.requirement, 'start with the CLI')
      assert.equal(a.auto, false)
      assert.equal(a.repo.runBranch, undefined, 'no branch until the roadmap is implemented')
      const b = prepare(parseUserArgs('roadmap', 'docs/SPEC.md --auto'), r.dir)
      assert.equal(b.auto, true)
      assert.match(b.repo.runBranch, /^areteloop\//)
      assert.throws(() => prepare(parseUserArgs('roadmap', 'docs/MISSING.md'), r.dir), /does not exist/)
      assert.throws(() => prepare(parseUserArgs('roadmap', '/etc/hosts'), r.dir), /must be a text document/)
      const t = prepare(parseUserArgs('roadmap', 'Build a todo CLI with add and list'), r.dir)
      assert.equal(t.specPath, undefined)
      assert.equal(t.requirement, 'Build a todo CLI with add and list')
    } finally { process.chdir(cwd) }
    const normal = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
    assert.equal(normal.workflow, 'areteloop:loop')
  } finally { r.cleanup() }
})

test('a specification file outside the repository is copied into the run, so resume does not need it', () => {
  // Issue #9: a Claude Code plan in ~/.claude/plans was refused.
  const r = tempRepo()
  const outside = mkdtempSync(join(tmpdir(), 'areteloop-plan-'))
  try {
    const plan = join(outside, 'my plan.md')
    writeFileSync(plan, '# Plan\n\nAdd "export" with api_key=supersecretvalue123\n')
    const a = prepare(parseUserArgs('roadmap', `"${plan}" start with export`), r.dir)
    assert.equal(a.requirement, 'start with export')
    assert.ok(a.specPath.endsWith(`/areteloop/runs/${a.runId}/spec.md`), a.specPath)
    const copy = readFileSync(a.specPath, 'utf8')
    assert.match(copy, /Add "export"/)
    assert.doesNotMatch(copy, /supersecretvalue123/, 'the copy is redacted')
    assert.equal(statusData(a.runId, r.dir).run.specSource, realpathSync(plan))
    assert.equal(sh(r.dir, 'git', ['status', '--porcelain']), '', 'the copy does not dirty the tree')
    rmSync(plan)
    finish(a.runId, { status: 'planned', terminationReason: 'roadmap_only' }, r.dir)
    assert.equal(prepare({ phase: 'resume' }, r.dir).specPath, a.specPath)
    writeFileSync(join(outside, 'data.json'), '{}')
    assert.throws(() => prepare(parseUserArgs('roadmap', join(outside, 'data.json')), r.dir), /must be a text document/)
  } finally { r.cleanup(); rmSync(outside, { recursive: true, force: true }) }
})

test('a roadmap that stopped at its last milestone\'s checkpoint resumes to ship, with that milestone\'s spec and plan', () => {
  // Issue #71.
  const r = tempRepo()
  try {
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare(parseUserArgs('roadmap', 'Build link pictures'), r.dir) } finally { process.chdir(cwd) }
    const roadmap = { summary: 's', questions: [], milestones: [{ id: 'M1', title: 'one' }, { id: 'M2', title: 'pictures', checkpoint: { needed: true, showUser: 'x', question: 'y' } }] }
    addEvent(r.dir, a.runId, { role: 'roadmapper', phase: 'roadmap', iteration: 0, output: roadmap })
    for (const id of ['M1', 'M2']) {
      addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, milestone: id, output: { summary: `spec ${id}`, blockingQuestions: [], acceptanceCriteria: [] } })
      addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, milestone: id, output: { approach: `plan ${id}`, tasks: [{ id: 'T1' }], checks: [] } })
      addEvent(r.dir, a.runId, { role: 'recorder', phase: 'milestone', iteration: 0, output: { result: { milestone: id, gatePassed: true, requiredChecks: [] } } })
    }
    finish(a.runId, { status: 'stopped', terminationReason: 'needs_review' }, r.dir)
    const res = prepare({ phase: 'resume' }, r.dir)
    assert.deepEqual(res.passedMilestones, [{ id: 'M1' }, { id: 'M2' }])
    assert.equal(res.afterCheckpoint, true)
    assert.equal(res.finalMilestone.id, 'M2')
    assert.equal(res.finalMilestone.spec.summary, 'spec M2')
    assert.equal(res.finalMilestone.plan.approach, 'plan M2')
    // Once it shipped, there is nothing more to ship.
    addEvent(r.dir, a.runId, { role: 'shipper', phase: 'ship', iteration: 1, milestone: 'M2', output: { status: 'prepared' } })
    finish(a.runId, { status: 'stopped', terminationReason: 'interrupted' }, r.dir)
    assert.equal(prepare({ phase: 'resume' }, r.dir).finalMilestone, undefined)
  } finally { r.cleanup() }
})

test('each attempt records the directory the session started it in (#106)', () => {
  const r = tempRepo()
  try {
    const sub = join(r.dir, 'pkg')
    mkdirSync(sub)
    // Reached through a symbolic link, as a session started in a linked directory would.
    const links = mkdtempSync(join(tmpdir(), 'areteloop-link-'))
    symlinkSync(r.dir, join(links, 'repo'))
    let a
    try { a = prepare({ phase: 'all', requirement: 'Add a thing' }, join(links, 'repo', 'pkg')) } finally { rmSync(links, { recursive: true, force: true }) }
    const runJson = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'run.json')
    assert.equal(JSON.parse(readFileSync(runJson, 'utf8')).startDir, realpathSync(sub), 'the real path, as the guard compares it')
    finish(a.runId, { status: 'stopped', terminationReason: 'interrupted' }, r.dir)
    prepare({ phase: 'resume' }, r.dir)
    assert.equal(JSON.parse(readFileSync(runJson, 'utf8')).startDir, realpathSync(r.dir), 'a resume records where it started')
  } finally { r.cleanup() }
})

// A roadmap started from a specification file whose two milestones passed in local mode: the last
// one's ship step ran and opened no pull request (#105).
function finishedRoadmap({ passM2 = true } = {}) {
  const r = tempRepo()
  mkdirSync(join(r.dir, 'docs'))
  writeFileSync(join(r.dir, 'docs', 'SPEC.md'), '# Build it\n')
  sh(r.dir, 'git', ['add', '.']); sh(r.dir, 'git', ['commit', '-qm', 'spec'])
  const cwd = process.cwd()
  process.chdir(r.dir)
  let a
  try { a = prepare(parseUserArgs('roadmap', 'docs/SPEC.md --mode local'), r.dir) } finally { process.chdir(cwd) }
  const runJson = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'run.json')
  const run = JSON.parse(readFileSync(runJson, 'utf8'))
  run.repo.runBranch = `areteloop/${a.runId}`
  writeFileSync(runJson, JSON.stringify(run))
  sh(r.dir, 'git', ['switch', '-qc', run.repo.runBranch])
  const ms = ['M1', 'M2'].map((id, i) => ({ id, title: `title ${id}`, goal: `goal ${id}`, scope: [`scope ${id}`], acceptanceOutline: [`done ${id}`], userOutcome: '', dependsOn: i ? ['M1'] : [], checksRiskiestAssumption: false, checkpoint: { needed: false, showUser: '', question: '' } }))
  addEvent(r.dir, a.runId, { role: 'roadmapper', phase: 'roadmap', iteration: 0, output: { summary: 's', milestones: ms, questions: [], riskiestAssumption: { statement: '', why: '', cheapCheck: '' }, qualityDependent: false, openEnded: false, problems: [] } })
  for (const id of passM2 ? ['M1', 'M2'] : ['M1']) {
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, milestone: id, output: specOut({ summary: `spec ${id}` }) })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, milestone: id, output: planOut({ approach: `plan ${id}` }) })
    addEvent(r.dir, a.runId, { role: 'recorder', phase: 'milestone', iteration: 0, output: { result: { milestone: id, gatePassed: true, requiredChecks: [] } } })
  }
  if (passM2) addEvent(r.dir, a.runId, { role: 'shipper', phase: 'ship', iteration: 1, milestone: 'M2', output: { status: 'prepared' } })
  finish(a.runId, passM2 ? { status: 'ready', terminationReason: 'quality_gate_passed' } : { status: 'stopped', terminationReason: 'milestone_failed' }, r.dir)
  return { ...r, runId: a.runId, runJson }
}

test('shipping a finished roadmap verifies its last milestone again at HEAD, then ships it (#105)', async () => {
  const r = finishedRoadmap()
  try {
    const args = prepare({ phase: 'ship', flags: { mode: 'pr' } }, r.dir)
    assert.equal(args.workflow, 'areteloop:milestones')
    assert.equal(args.mode, 'pr')
    assert.equal(args.specPath, 'docs/SPEC.md')
    assert.deepEqual(args.roadmap.milestones.map(m => m.id), ['M1', 'M2'])
    assert.deepEqual(args.passedMilestones, [{ id: 'M1' }, { id: 'M2' }])
    assert.equal(args.finalMilestone.id, 'M2', 'given although the local-mode ship step already ran')
    assert.equal(args.finalMilestone.spec.summary, 'spec M2')
    assert.equal(args.finalMilestone.plan.approach, 'plan M2')
    // The roadmap workflow accepts these arguments and runs the gate again before its ship step.
    const { workflow, ...wargs } = args
    wargs.repo = { ...wargs.repo, hasRemote: true, ghAuth: true }
    const ok = await runRoadmap(wargs, happy())
    assert.deepEqual(ok.roles, ['tester', 'reviewer', 'judge', 'shipper'])
    // A judge that fails at HEAD keeps it from shipping.
    const failed = await runRoadmap(wargs, happy({ judge: verdict('FAIL'), shipper: () => { throw new Error('shipper must not be called') } }))
    assert.ok(!failed.roles.includes('shipper'))
    assert.notEqual(failed.result.terminationReason, 'quality_gate_passed')
  } finally { r.cleanup() }
})

test('a roadmap with a milestone not passed, or one that opened a pull request, is refused before anything changes (#105)', () => {
  const r = finishedRoadmap({ passM2: false })
  try {
    const before = readFileSync(r.runJson, 'utf8')
    assert.throws(() => prepare({ phase: 'ship', flags: { mode: 'pr' } }, r.dir), /whose milestones M2 have not passed\. Run \/areteloop:resume/)
    assert.equal(readFileSync(r.runJson, 'utf8'), before, 'run.json is unchanged')
  } finally { r.cleanup() }
  const s = finishedRoadmap()
  try {
    addEvent(s.dir, s.runId, { role: 'shipper', phase: 'ship', iteration: 1, milestone: 'M2', output: { status: 'shipped', prUrl: 'https://github.com/o/r/pull/9' } })
    const before = readFileSync(s.runJson, 'utf8')
    assert.throws(() => prepare({ phase: 'ship', flags: { mode: 'pr' } }, s.dir), /already opened a pull request \(https:\/\/github\.com\/o\/r\/pull\/9\)/)
    assert.equal(readFileSync(s.runJson, 'utf8'), before)
  } finally { s.cleanup() }
})

test('an attempt whose workflow refused its arguments leaves the run as it was (#105)', () => {
  const r = finishedRoadmap()
  try {
    prepare({ phase: 'ship', flags: { mode: 'pr' } }, r.dir)
    assert.equal(JSON.parse(readFileSync(r.runJson, 'utf8')).status, 'running')
    finish(r.runId, { status: 'stopped', terminationReason: 'invalid_args', detail: 'a specification path or requirement is required' }, r.dir)
    const run = JSON.parse(readFileSync(r.runJson, 'utf8'))
    assert.equal(run.status, 'ready')
    assert.equal(run.terminationReason, 'quality_gate_passed')
    assert.equal(run.history.at(-1).terminationReason, 'invalid_args', 'the attempt stays in the history')
    // Any other ending is the run's new state.
    prepare({ phase: 'ship', flags: { mode: 'pr' } }, r.dir)
    finish(r.runId, { status: 'stopped', terminationReason: 'missing_remote' }, r.dir)
    assert.equal(JSON.parse(readFileSync(r.runJson, 'utf8')).status, 'stopped')
    // A resume that ends with invalid_args goes back to where it was too.
    prepare({ phase: 'resume' }, r.dir)
    finish(r.runId, { status: 'stopped', terminationReason: 'invalid_args' }, r.dir)
    const resumed = JSON.parse(readFileSync(r.runJson, 'utf8'))
    assert.deepEqual([resumed.status, resumed.terminationReason], ['stopped', 'missing_remote'])
  } finally { r.cleanup() }
})

test('resume hands over the last pass, the judge\'s last fixes and the tasks an answer added (#124)', () => {
  const r = tempRepo()
  try {
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare(parseUserArgs('all', 'Add a flag'), r.dir) } finally { process.chdir(cwd) }
    const add = (role, phase, iteration, output) => addEvent(r.dir, a.runId, { role, phase, iteration, output })
    const c = (name, status = 'passed') => ({ name, command: `run ${name}`, exitCode: status === 'passed' ? 0 : 1, status, failures: [], durationSeconds: 9 })
    const [old, now] = ['1'.repeat(40), '2'.repeat(40)]
    const pass = (headSha, checks, clean = true) => ({ headSha, checks, workingTreeClean: clean })
    const resume = () => { finish(a.runId, { status: 'stopped', terminationReason: 'max_iterations' }, r.dir); return prepare({ phase: 'resume' }, r.dir) }
    add('definer', 'define', 0, { blockingQuestions: [], acceptanceCriteria: [] })
    add('planner', 'plan', 0, { tasks: [{ id: 'T1' }], checks: [{ name: 'unit', command: 'run unit' }] })
    add('tester', 'test', 1, pass(old, [c('unit'), c('gone')]))
    add('tester', 'test', 2, pass(now, [c('unit'), c('ui', 'failed'), c('dirty')]))
    add('tester', 'test', 2, pass(now, [c('ui')]))
    add('tester', 'test', 2, pass(now, [c('dirty')], false))
    add('judge', 'judge', 2, { verdict: 'FAIL', requiredFixes: [{ title: 'Trim', details: '', files: [] }] })
    const first = resume()
    assert.equal(first.lastPass.headSha, now)
    assert.deepEqual(first.lastPass.checks.map(x => `${x.name} ${x.status}`), ['unit passed', 'ui passed'])
    assert.deepEqual(first.priorFixes.map(f => f.title), ['Trim'])
    // The answer's tasks join the plan, and only they are pending once the plan's own are done.
    add('builder', 'build', 1, { status: 'done', completedTaskIds: ['T1'], worktreePath: r.dir })
    add('planner', 'plan', 0, { newTasks: [{ id: 'A1.1' }], checks: [{ name: 'unit', command: 'run unit2' }], notes: '' })
    add('judge', 'judge', 3, { verdict: 'PASS', requiredFixes: [{ title: 'left over', details: '', files: [] }] })
    const second = resume()
    assert.deepEqual(second.plan.tasks.map(t => t.id), ['T1', 'A1.1'])
    assert.equal(second.plan.checks[0].command, 'run unit2')
    assert.deepEqual(second.completedTaskIds, ['T1'])
    assert.equal(second.priorFixes, undefined)
  } finally { r.cleanup() }
})

test('resume carries a corrected check command forward, and marks a revised plan (#123)', () => {
  const r = tempRepo()
  try {
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare(parseUserArgs('roadmap', 'Build an app'), r.dir) } finally { process.chdir(cwd) }
    const add = (role, phase, milestone, output) => addEvent(r.dir, a.runId, { role, phase, iteration: 0, milestone, output })
    const build = (command, over = {}) => ({ name: 'app build', command, kind: 'build', required: true, ...over })
    add('roadmapper', 'roadmap', undefined, { summary: 's', questions: [], milestones: ['M1', 'M2', 'M3'].map(id => ({ id, title: id })) })
    add('recorder', 'milestone', undefined, { result: { milestone: 'M1', gatePassed: true, requiredChecks: [build('old', { covers: ['app', 'lib'] }), { name: 'unit', command: 'u', kind: 'test', required: true, covers: ['app'] }] } })
    add('recorder', 'milestone', undefined, { result: { milestone: 'M2', gatePassed: true, requiredChecks: [build('new', { covers: ['app'] })], checkChanges: [{ name: 'app build', from: 'old', to: 'new' }, { name: 'unit', from: 'u', to: 'u2' }] } })
    add('definer', 'define', 'M3', { blockingQuestions: [], acceptanceCriteria: [] })
    add('planner', 'plan', 'M3', { tasks: [{ id: 'T1' }], checks: [build('new')] })
    finish(a.runId, { status: 'stopped', terminationReason: 'milestone_failed', summary: { changedChecks: ['M2 app build: `old` -> `new`'], testReused: ['unit, from the pass at 1234'] } }, r.dir)
    assert.match(status(a.runId, r.dir), /command was corrected \(old -> new\):\n  - M2 app build: `old` -> `new`/)
    assert.match(status(a.runId, r.dir), /no code changed since they passed:\n  - unit, from the pass at 1234/)
    const first = prepare({ phase: 'resume' }, r.dir)
    assert.deepEqual(first.carriedChecks, [build('new', { covers: ['app'] }), { name: 'unit', command: 'u2', kind: 'test', required: true }])
    assert.equal(first.resumeMilestone.checksRevised, undefined)
    add('planner', 'plan', 'M3', { checks: [build('newer')], notes: '' })
    finish(a.runId, { status: 'stopped', terminationReason: 'milestone_failed' }, r.dir)
    const second = prepare({ phase: 'resume' }, r.dir)
    assert.equal(second.resumeMilestone.checksRevised, true)
    assert.equal(second.resumeMilestone.plan.checks[0].command, 'newer')
  } finally { r.cleanup() }
})

test('roadmap resume skips passed milestones, carries their checks, and retries a failed one with a full budget', () => {
  const r = tempRepo()
  try {
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare(parseUserArgs('roadmap', 'Build a todo CLI'), r.dir) } finally { process.chdir(cwd) }
    const roadmap = { summary: 's', questions: [], milestones: [{ id: 'M1', title: 'one' }, { id: 'M2', title: 'two' }, { id: 'M3', title: 'three' }] }
    addEvent(r.dir, a.runId, { role: 'roadmapper', phase: 'roadmap', iteration: 0, output: roadmap })
    addEvent(r.dir, a.runId, { role: 'recorder', phase: 'milestone', iteration: 0, output: { result: { milestone: 'M1', gatePassed: true, shape: 'tasks 3, lanes 2', requiredChecks: [{ name: 'test-M1', command: 'npm test', kind: 'test', required: true }, { name: 'scope-M1', command: '! grep -- --top src', kind: 'other', required: true }] } } })
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, milestone: 'M2', output: { blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, milestone: 'M2', output: { tasks: [{ id: 'T1' }], checks: [] } })
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 1, milestone: 'M2', output: { status: 'done', completedTaskIds: ['T1'], worktreePath: r.dir } })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'test', iteration: 5, milestone: 'M2', output: { checks: [] } })
    addEvent(r.dir, a.runId, { role: 'recorder', phase: 'milestone', iteration: 0, output: { result: { milestone: 'M2', gatePassed: false, terminationReason: 'max_iterations' } } })
    finish(a.runId, { status: 'stopped', terminationReason: 'milestone_failed' }, r.dir)
    const res = prepare({ phase: 'resume' }, r.dir)
    assert.equal(res.workflow, 'areteloop:milestones')
    assert.equal(res.auto, true)
    assert.deepEqual(res.passedMilestones, [{ id: 'M1' }])
    assert.deepEqual(res.carriedChecks.map(c => c.name), ['test-M1'])
    assert.equal(res.resumeMilestone.id, 'M2')
    assert.deepEqual(res.resumeMilestone.completedTaskIds, ['T1'])
    assert.equal(res.resumeMilestone.iterationsUsed, undefined)
    assert.match(res.repo.runBranch, /^areteloop\//, 'implementing the roadmap creates the run branch')
    const text = statusData(a.runId, r.dir).milestones
    // While the resume runs, M2 is being retried; its earlier failure is not its current state (issue #11).
    assert.deepEqual(text.map(m => m.state), ['passed', 'retrying (last attempt: max_iterations)', 'pending'])
    // How parallel each milestone's plan was (#74): from its record, or its plan's task count while it runs.
    assert.deepEqual(text.map(m => m.shape), ['tasks 3, lanes 2', 'tasks 1', ''])
  } finally { r.cleanup() }
})

test('bootstrap creates the first commit of a new project, and preflight shows what it would include', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'areteloop-boot-')))
  try {
    mkdirSync(join(dir, 'docs'))
    writeFileSync(join(dir, 'docs', 'SPEC.md'), '# spec\n')
    writeFileSync(join(dir, '.env.example'), 'TOKEN=\n')
    const pre = inspect(dir)
    assert.equal(pre.inGitRepo, false)
    assert.deepEqual(pre.bootstrap.files.sort(), ['.env.example', 'docs/SPEC.md'])
    assert.deepEqual(pre.bootstrap.risky, [])
    const out = execFileSync('node', [STATE, 'bootstrap'], { cwd: dir, encoding: 'utf8', env: { ...env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
    assert.match(out, /Created the initial commit [0-9a-f]+ with 2 file/)
    assert.equal(sh(dir, 'git', ['log', '--format=%s']), 'chore: initial commit')
    assert.equal(sh(dir, 'git', ['status', '--porcelain']), '')
    let err
    try { execFileSync('node', [STATE, 'bootstrap'], { cwd: dir, encoding: 'utf8', env, stdio: 'pipe' }) } catch (e) { err = e }
    assert.match(err.stderr, /already has commits/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('bootstrap refuses secrets and dependency folders, and commits nothing', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'areteloop-boot-')))
  try {
    writeFileSync(join(dir, 'README.md'), '# x\n')
    writeFileSync(join(dir, '.env'), 'TOKEN=secret\n')
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), '')
    const pre = inspect(dir)
    assert.deepEqual(pre.bootstrap.risky, ['.env'])
    assert.deepEqual(pre.bootstrap.heavy, ['node_modules/'])
    let err
    try { execFileSync('node', [STATE, 'bootstrap'], { cwd: dir, encoding: 'utf8', env: { ...env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t' }, stdio: 'pipe' }) } catch (e) { err = e }
    assert.equal(err.status, 2)
    assert.match(err.stderr, /secret or key: \.env[\s\S]*node_modules\//)
    assert.ok(!existsSync(join(dir, '.git')), 'nothing was initialized')
    // Once ignored, the same directory bootstraps cleanly.
    writeFileSync(join(dir, '.gitignore'), '.env\nnode_modules/\n')
    execFileSync('git', ['init', '-q'], { cwd: dir })
    const ok = inspect(dir)
    assert.deepEqual(ok.bootstrap.risky, [])
    assert.deepEqual(ok.bootstrap.heavy, [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('bootstrap needs a git identity', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'areteloop-boot-')))
  try {
    writeFileSync(join(dir, 'a.md'), 'x\n')
    let err
    const noId = { ...env, HOME: dir, XDG_CONFIG_HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'none'), GIT_CONFIG_NOSYSTEM: '1' }
    try { execFileSync('node', [STATE, 'bootstrap'], { cwd: dir, encoding: 'utf8', env: noId, stdio: 'pipe' }) } catch (e) { err = e }
    assert.match(err.stderr, /no user\.name or user\.email/)
    assert.ok(!existsSync(join(dir, '.git')))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('bootstrap is never offered or run in the home directory or the filesystem root', () => {
  assert.match(inspect('/').bootstrap.refused, /home directory or the filesystem root/)
  let err
  try { execFileSync('node', [STATE, 'bootstrap'], { cwd: '/', encoding: 'utf8', env, stdio: 'pipe' }) } catch (e) { err = e }
  assert.match(err.stderr, /home directory or the filesystem root/)
})

test('no workflow shares its slash command with a skill', () => {
  // A plugin workflow and a skill with the same name both register /areteloop:<name>,
  // and typing it then starts the workflow without the skill's preparation.
  const root = fileURLToPath(new URL('../plugin/', import.meta.url))
  const skills = new Set(readdirSync(join(root, 'skills')))
  for (const f of readdirSync(join(root, 'workflows'))) {
    const name = /name: '([^']+)'/.exec(readFileSync(join(root, 'workflows', f), 'utf8'))[1]
    assert.ok(!skills.has(name), `workflow ${name} collides with the skill of the same name`)
  }
})

test('status labels the latest verification and never shows a stale reason while running', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
    finish(a.runId, { status: 'planned', terminationReason: 'plan_only' }, r.dir)
    prepare({ phase: 'resume' }, r.dir)
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'baseline', iteration: 0, milestone: 'M2', output: { checks: [{ name: 'c', command: 'npm test', status: 'failed', exitCode: 1 }] } })
    const text = status(a.runId, r.dir)
    assert.match(text, /^Status: running$/m)
    assert.match(text, /Latest verification \(milestone M2, baseline before changes\):/)
  } finally { r.cleanup() }
})

test('status shows a whole pass after a check ran again with a longer limit, and marks optional checks', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    const c = (name, status, command = `npm run ${name}`) => ({ name, command, status, exitCode: status === 'passed' ? 0 : -1, failures: [] })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, output: { tasks: [{ id: 'T1' }], checks: [{ name: 'unit', required: true }, { name: 'world', required: true }, { name: 'size', required: false }] } })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'test', iteration: 1, output: { checks: [c('unit', 'passed'), c('world', 'error'), c('size', 'passed')] } })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'test', iteration: 1, output: { checks: [c('world', 'passed')] } })
    const text = status(a.runId, r.dir)
    const block = text.split('Latest verification (test, iteration 1):\n')[1].split('\n').slice(0, 3)
    assert.deepEqual(block.map(l => l.trim().replace(/\s+/g, ' ')), [
      'passed exit 0 unit: npm run unit',
      'passed exit 0 world: npm run world',
      'passed exit 0 size (optional): npm run size',
    ])
  } finally { r.cleanup() }
})

test('resume args stay small: baselines carry no output excerpts and the JSON is compact', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, output: { blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, output: { tasks: [{ id: 'T1' }], checks: [] } })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'baseline', iteration: 0, output: { headSha: 'abc', workingTreeClean: true, notes: 'long notes', checks: [{ name: 'c', command: 'npm test', exitCode: 1, status: 'failed', failures: [{ id: 'f1', message: 'long message' }], outputExcerpt: 'x'.repeat(5000) }] } })
    const res = prepare({ phase: 'resume' }, r.dir)
    assert.equal(res.baseline.checks[0].outputExcerpt, '')
    assert.deepEqual(res.baseline.checks[0].failures, [{ id: 'f1', message: '' }])
    const out = execFileSync('node', [STATE, 'prepare', 'resume'], { cwd: r.dir, input: '', encoding: 'utf8', env })
    assert.equal(out.trim().split('\n').length, 1, 'one line of JSON')
  } finally { r.cleanup() }
})

test('only run, roadmap, resume, status and stop can be started from conversation, and only for areteloop', () => {
  const dir = fileURLToPath(new URL('../plugin/skills/', import.meta.url))
  const open = []
  for (const name of readdirSync(dir)) {
    const text = readFileSync(join(dir, name, 'SKILL.md'), 'utf8')
    const front = text.split('---')[1]
    if (/^disable-model-invocation: true$/m.test(front)) continue
    open.push(name)
    const description = JSON.parse(/^description: (.*)$/m.exec(front)[1])
    assert.match(description, /areteloop/, name)
    if (name !== 'status') assert.match(description, /Never use it for a request that does not mention areteloop/, name)
  }
  assert.deepEqual(open.sort(), ['resume', 'roadmap', 'run', 'status', 'stop'])
})

test('build worktrees and worktree branches a run leaves behind are removed when it ends or resumes', () => {
  // Found in a real roadmap run (issue #6): a failed lane's worktree and branch stayed after the run.
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    note(a.runId, 'workflowRunId=wf_be7fbcc8-eca', r.dir)
    const add = (name, extra = () => {}) => {
      const path = join(r.dir, '.claude', 'worktrees', name)
      sh(r.dir, 'git', ['worktree', 'add', '-q', '-b', `worktree-${name}`, path, 'HEAD'])
      extra(path)
      return path
    }
    // An unmerged lane with a commit, one with untracked files, and one that is locked.
    add('wf_be7fbcc8-eca-5', p => { writeFileSync(join(p, 'a.txt'), 'a'); sh(p, 'git', ['add', 'a.txt']); sh(p, 'git', ['commit', '-qm', 'lane']) })
    add('wf_be7fbcc8-eca-6', p => writeFileSync(join(p, 'untracked.txt'), 'x'))
    add('wf_be7fbcc8-eca-7', () => sh(r.dir, 'git', ['worktree', 'lock', join(r.dir, '.claude', 'worktrees', 'wf_be7fbcc8-eca-7')]))
    // A lane recorded by a builder of a workflow whose id was never noted.
    const recorded = add('wf_aa11bb22-ccc-3')
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 1, output: { status: 'failed', worktreePath: recorded, branch: 'worktree-wf_aa11bb22-ccc-3', completedTaskIds: [] } })
    // Not this run's: another workflow's worktree, a branch left without a worktree by it, and the user's own.
    add('wf_99999999-zzz-1')
    sh(r.dir, 'git', ['branch', 'worktree-wf_99999999-zzz-2'])
    sh(r.dir, 'git', ['branch', 'worktree-wf_be7fbcc8-eca-9'])
    const mine = join(r.dir, '..', `${basename(r.dir)}-mine`)
    sh(r.dir, 'git', ['worktree', 'add', '-q', '-b', 'my-feature', mine, 'HEAD'])
    try {
      finish(a.runId, { status: 'stopped', terminationReason: 'max_iterations' }, r.dir)
      const left = sh(r.dir, 'git', ['worktree', 'list'])
      for (const n of ['wf_be7fbcc8-eca-5', 'wf_be7fbcc8-eca-6', 'wf_be7fbcc8-eca-7', 'wf_aa11bb22-ccc-3']) {
        assert.doesNotMatch(left, new RegExp(n), n)
        assert.ok(!existsSync(join(r.dir, '.claude', 'worktrees', n)), n)
      }
      assert.match(left, /wf_99999999-zzz-1/)
      assert.match(left, /-mine /)
      const branches = sh(r.dir, 'git', ['branch', '--list'])
      assert.doesNotMatch(branches, /worktree-wf_be7fbcc8|worktree-wf_aa11bb22/)
      assert.match(branches, /worktree-wf_99999999-zzz-1/)
      assert.match(branches, /worktree-wf_99999999-zzz-2/)
      assert.match(branches, /my-feature/)
      // Resume cleans up what an interrupted attempt left, before it starts.
      note(a.runId, 'workflowRunId=wf_cc33dd44-eee', r.dir)
      add('wf_cc33dd44-eee-2')
      prepare({ phase: 'resume' }, r.dir)
      assert.doesNotMatch(sh(r.dir, 'git', ['worktree', 'list']), /wf_cc33dd44/)
      assert.deepEqual(cleanupWorktrees(r.dir, a.runId), [])
    } finally { rmSync(mine, { recursive: true, force: true }) }
  } finally { r.cleanup() }
})

test('a run whose workflow was stopped can be marked stopped, and resume closes an interrupted attempt', () => {
  // Issue #11: after TaskStop, or when the session ended, status said "running" forever.
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    addEvent(r.dir, a.runId, { at: new Date().toISOString(), role: 'definer', phase: 'define', iteration: 0, output: { blockingQuestions: [], acceptanceCriteria: [] } })
    const out = execFileSync('node', [STATE, 'stop'], { cwd: r.dir, input: `${a.runId}\n`, encoding: 'utf8', env })
    assert.match(out, /is marked stopped/)
    assert.match(out, /^Status: stopped \(stopped_by_user\)$/m)
    assert.match(out, /Run \/areteloop:resume to continue/)
    const run = statusData(a.runId, r.dir).run
    assert.equal(run.history[0].terminationReason, 'stopped_by_user')
    assert.ok(run.history[0].endedAt)
    assert.match(stop(a.runId, r.dir), /is not running/)
    // A resume whose workflow then disappears is closed as interrupted by the next resume.
    prepare({ phase: 'resume' }, r.dir)
    const step = new Date(Date.now() + 1000).toISOString()
    addEvent(r.dir, a.runId, { at: step, role: 'planner', phase: 'plan', iteration: 0, output: { tasks: [{ id: 'T1' }], checks: [] } })
    prepare({ phase: 'resume' }, r.dir)
    const h = statusData(a.runId, r.dir).run.history
    assert.equal(h.length, 3)
    assert.equal(h[1].terminationReason, 'interrupted')
    assert.equal(h[1].endedAt, step, 'closed at its last recorded step')
    assert.equal(h[2].endedAt, undefined)
    assert.throws(() => stop('../x', r.dir), /Unknown run id/)
  } finally { r.cleanup() }
})

test('status shows an earlier attempt\'s result as earlier, and warns when a running run has gone quiet', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    finish(a.runId, { status: 'stopped', terminationReason: 'milestone_failed', detail: 'Milestone M1 did not pass its quality gate', unresolved: ['check t failed'] }, r.dir)
    let text = status(a.runId, r.dir)
    assert.match(text, /^Detail: Milestone M1 did not pass/m)
    prepare({ phase: 'resume' }, r.dir)
    text = status(a.runId, r.dir)
    assert.match(text, /^Status: running$/m)
    assert.match(text, /^Current attempt: resume, started \d{4}-\d\d-\d\d \d\d:\d\d UTC, just now$/m)
    assert.match(text, /^Previous attempt \(all\) ended stopped \(milestone_failed\); its details are no longer current\.$/m)
    assert.doesNotMatch(text, /Detail:|Unresolved:|check t failed/)
    assert.doesNotMatch(text, /Nothing has been recorded/)
    // Two hours without a recorded step.
    const path = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'run.json')
    const run = JSON.parse(readFileSync(path, 'utf8'))
    run.history.at(-1).startedAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
    writeFileSync(path, JSON.stringify(run))
    text = status(a.runId, r.dir)
    assert.match(text, /Nothing has been recorded for 120 min\..*\/areteloop:stop/)
  } finally { r.cleanup() }
})

test('build worktrees and worktree branches a run leaves behind are removed when it ends or resumes', () => {
  // Found in a real roadmap run (issue #6): a failed lane's worktree and branch stayed after the run.
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    note(a.runId, 'workflowRunId=wf_be7fbcc8-eca', r.dir)
    const add = (name, extra = () => {}) => {
      const path = join(r.dir, '.claude', 'worktrees', name)
      sh(r.dir, 'git', ['worktree', 'add', '-q', '-b', `worktree-${name}`, path, 'HEAD'])
      extra(path)
      return path
    }
    // An unmerged lane with a commit, one with untracked files, and one that is locked.
    add('wf_be7fbcc8-eca-5', p => { writeFileSync(join(p, 'a.txt'), 'a'); sh(p, 'git', ['add', 'a.txt']); sh(p, 'git', ['commit', '-qm', 'lane']) })
    add('wf_be7fbcc8-eca-6', p => writeFileSync(join(p, 'untracked.txt'), 'x'))
    add('wf_be7fbcc8-eca-7', () => sh(r.dir, 'git', ['worktree', 'lock', join(r.dir, '.claude', 'worktrees', 'wf_be7fbcc8-eca-7')]))
    // A lane recorded by a builder of a workflow whose id was never noted.
    const recorded = add('wf_aa11bb22-ccc-3')
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 1, output: { status: 'failed', worktreePath: recorded, branch: 'worktree-wf_aa11bb22-ccc-3', completedTaskIds: [] } })
    // Not this run's: another workflow's worktree, a branch left without a worktree by it, and the user's own.
    add('wf_99999999-zzz-1')
    sh(r.dir, 'git', ['branch', 'worktree-wf_99999999-zzz-2'])
    sh(r.dir, 'git', ['branch', 'worktree-wf_be7fbcc8-eca-9'])
    const mine = join(r.dir, '..', `${basename(r.dir)}-mine`)
    sh(r.dir, 'git', ['worktree', 'add', '-q', '-b', 'my-feature', mine, 'HEAD'])
    try {
      finish(a.runId, { status: 'stopped', terminationReason: 'max_iterations' }, r.dir)
      const left = sh(r.dir, 'git', ['worktree', 'list'])
      for (const n of ['wf_be7fbcc8-eca-5', 'wf_be7fbcc8-eca-6', 'wf_be7fbcc8-eca-7', 'wf_aa11bb22-ccc-3']) {
        assert.doesNotMatch(left, new RegExp(n), n)
        assert.ok(!existsSync(join(r.dir, '.claude', 'worktrees', n)), n)
      }
      assert.match(left, /wf_99999999-zzz-1/)
      assert.match(left, /-mine /)
      const branches = sh(r.dir, 'git', ['branch', '--list'])
      assert.doesNotMatch(branches, /worktree-wf_be7fbcc8|worktree-wf_aa11bb22/)
      assert.match(branches, /worktree-wf_99999999-zzz-1/)
      assert.match(branches, /worktree-wf_99999999-zzz-2/)
      assert.match(branches, /my-feature/)
      // Resume cleans up what an interrupted attempt left, before it starts.
      note(a.runId, 'workflowRunId=wf_cc33dd44-eee', r.dir)
      add('wf_cc33dd44-eee-2')
      prepare({ phase: 'resume' }, r.dir)
      assert.doesNotMatch(sh(r.dir, 'git', ['worktree', 'list']), /wf_cc33dd44/)
      assert.deepEqual(cleanupWorktrees(r.dir, a.runId), [])
    } finally { rmSync(mine, { recursive: true, force: true }) }
  } finally { r.cleanup() }
})

test('prepare prints only a small reference; the full args are stored with the run for the hook', () => {
  // Issue #10: on resume the main session copied 60-75 KB of args into the Workflow call.
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    const big = 'y'.repeat(2000)
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, output: { summary: big, blockingQuestions: [], acceptanceCriteria: [{ id: 'AC-1', description: big }] } })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, output: { approach: big, tasks: Array.from({ length: 30 }, (_, i) => ({ id: `T${i}`, description: big })), checks: [] } })
    const out = execFileSync('node', [STATE, 'prepare', 'resume'], { cwd: r.dir, input: '', encoding: 'utf8', env })
    assert.ok(out.length < 400, `prepare printed ${out.length} bytes`)
    const ref = JSON.parse(out)
    assert.equal(ref.workflow, 'areteloop:loop')
    assert.equal(ref.runId, a.runId)
    assert.match(ref.runBranch, /^areteloop\//)
    assert.deepEqual(ref.args, { areteloopArgs: { runId: a.runId, attempt: 2 } })
    const stored = JSON.parse(readFileSync(join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'args.json'), 'utf8'))
    assert.equal(stored.attempt, 2)
    assert.equal(stored.workflow, 'areteloop:loop')
    assert.equal(stored.args.plan.tasks.length, 30)
    assert.equal(stored.args.repo.root, r.dir)
  } finally { r.cleanup() }
})

test('resume passes the new answer as guidance, and a revision of the checks neither replaces the plan nor resets its tasks', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, output: { blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, output: { tasks: [{ id: 'T1' }, { id: 'T2' }], checks: [{ name: 'e2e', command: 'old' }] } })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'baseline', iteration: 0, output: { checks: [{ name: 'e2e', command: 'old', status: 'error', errorKind: 'usage', exitCode: 2, failures: [] }, { name: 'unit', command: 'npm test', status: 'failed', exitCode: 1, failures: [{ id: 'f' }] }] } })
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 1, output: { status: 'done', completedTaskIds: ['T1'], worktreePath: r.dir } })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 1, output: { checks: [{ name: 'e2e', command: 'new' }], notes: '' } })
    finish(a.runId, { status: 'stopped', terminationReason: 'check_invalid' }, r.dir)
    const res = prepare(parseUserArgs('resume', 'use --project=unauthenticated'), r.dir)
    assert.equal(res.guidance, 'use --project=unauthenticated')
    assert.deepEqual(res.plan.tasks.map(t => t.id), ['T1', 'T2'], 'the plan keeps its tasks')
    assert.deepEqual(res.plan.checks, [{ name: 'e2e', command: 'new' }], 'with the revised checks')
    assert.deepEqual(res.completedTaskIds, ['T1'], 'a revision does not reset finished tasks')
    assert.deepEqual(res.baseline.checks.map(c => c.name), ['unit'], 'the revised check has no stale baseline')
    // A resume without an answer carries no guidance, even though earlier clarifications exist.
    finish(a.runId, { status: 'stopped', terminationReason: 'check_invalid' }, r.dir)
    assert.equal(prepare({ phase: 'resume' }, r.dir).guidance, undefined)
  } finally { r.cleanup() }
})

test('budget flags are parsed and validated, and prepare shows the limits', () => {
  const a = parseUserArgs('roadmap', '--max-minutes 120 --max-tokens 2m docs/SPEC.md')
  assert.deepEqual(a.flags.limits, { maxMinutes: 120, maxTokens: 2000000 })
  assert.equal(parseUserArgs('all', 'x --max-tokens 500k').flags.limits.maxTokens, 500000)
  assert.throws(() => parseUserArgs('all', '--max-tokens lots x'), /--max-tokens takes a number/)
  assert.throws(() => parseUserArgs('all', '--max-minutes 1.5 x'), /whole number/)
  const r = tempRepo()
  try {
    assert.throws(() => prepare({ phase: 'all', requirement: 'x', flags: { limits: { maxMinutes: 9999 }, models: {} } }, r.dir), /maxMinutes must be an integer from 1 to 2880/)
    const out = JSON.parse(execFileSync('node', [STATE, 'prepare', 'plan'], { cwd: r.dir, input: '--max-minutes 90 Add sum', encoding: 'utf8', env }))
    assert.deepEqual(out.budget, { maxMinutes: 90, limits: ['90 minutes'] })
    // Each limit is named with its unit when the run starts (#103).
    const both = JSON.parse(execFileSync('node', [STATE, 'prepare', 'plan'], { cwd: r.dir, input: '--max-tokens 2m --max-work-tokens 30m --max-total-tokens 1g Add sum', encoding: 'utf8', env }))
    assert.deepEqual(both.budget.limits, ['2,000,000 output tokens', '30,000,000 work tokens', '1,000,000,000 total tokens'])
  } finally { r.cleanup() }
  assert.deepEqual(parseUserArgs('all', '--max-work-tokens 25m --max-total-tokens 600m x').flags.limits, { maxWorkTokens: 25000000, maxTotalTokens: 600000000 })
  assert.throws(() => parseUserArgs('all', '--max-work-tokens lots x'), /--max-work-tokens takes a number of work tokens/)
})

test('work and total token limits count uncached input, cache writes and cache reads; an overrun is reported and resume cannot reset it (#103)', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'Add sum', flags: { limits: { maxWorkTokens: 2000 }, models: {} } }, r.dir)
    const dir = join(r.dir, '.git', 'areteloop', 'runs', a.runId)
    // A Codex call with 10,000 input tokens, 8,000 of them cached, and 500 output, as the runner records it.
    appendFileSync(join(dir, 'usage.jsonl'), JSON.stringify({ at: new Date().toISOString(), role: 'definer', harness: 'codex', turns: 1, tokens: { input: 2000, output: 500, cacheRead: 8000, cacheWrite: 0 } }) + '\n')
    appendFileSync(join(dir, 'usage.jsonl'), JSON.stringify({ at: new Date().toISOString(), role: 'recorder', harness: 'runner', turns: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }) + '\n')
    const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
    const state = l => budgetState(r.dir, a.runId, { ...run, limits: l })
    assert.match(state({ maxTokens: 1000 }).why, /^500 of 1,000 output tokens used$/)
    assert.match(state({ maxWorkTokens: 3000 }).why, /^2,500 of 3,000 work tokens used$/)
    assert.match(state({ maxTotalTokens: 11000 }).why, /^10,500 of 11,000 total tokens used$/)
    const over = state({ maxWorkTokens: 2000, maxTotalTokens: 20000 })
    assert.equal(over.within, false)
    assert.equal(over.why, '2,500 of 2,000 work tokens used, 500 over, last added by the definer')
    assert.deepEqual(over.reached, ['--max-work-tokens'])
    // Claude Code reports cache writes apart: they are processed afresh, so they count as work.
    const of = key => TOKEN_LIMITS.find(l => l.key === key).of({ input: 1, cacheWrite: 10, output: 100, cacheRead: 1000 })
    assert.deepEqual([of('maxTokens'), of('maxWorkTokens'), of('maxTotalTokens')], [100, 111, 1111])
    // The last call that used any tokens took it there; a record of the report uses none.
    assert.equal(lastContributor([{ role: 'planner', tokens: { output: 3 } }, { role: 'builder', tokens: { input: 2 } }, { role: 'recorder', tokens: { output: 0 } }]), 'builder')
    // Status names each limit and the overrun, whatever the gate said.
    finish(a.runId, { status: 'ready', terminationReason: 'quality_gate_passed', gatePassed: true }, r.dir)
    assert.match(status(a.runId, r.dir), /Work token limit \(uncached input, cache writes and output\): 2,500 of 2,000 used, 500 over, last added by the definer/)
    finish(a.runId, { status: 'stopped', terminationReason: 'budget_reached' }, r.dir)
    // Resuming with the same limit would start another call past it: refused, and nothing changes.
    const before = readFileSync(join(dir, 'run.json'), 'utf8')
    assert.throws(() => prepare({ phase: 'resume' }, r.dir), /has reached its limit: 2,500 of 2,000 work tokens used, 500 over, last added by the definer\. Limits count the whole run, so resume with a higher --max-work-tokens\./)
    assert.equal(readFileSync(join(dir, 'run.json'), 'utf8'), before)
    // A higher limit lets it go on, and the counts carry over.
    const res = prepare({ phase: 'resume', flags: { limits: { maxWorkTokens: 5000 }, models: {} } }, r.dir)
    assert.equal(res.limits.maxWorkTokens, 5000)
    assert.match(budgetState(r.dir, a.runId, JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))).why, /^2,500 of 5,000 work tokens used$/)
  } finally { r.cleanup() }
})

test('status reports time and measured tokens against the limits, and per-milestone cost', () => {
  const r = tempRepo()
  try {
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare({ ...parseUserArgs('roadmap', '--max-minutes 120 --max-tokens 1m Build a todo CLI') }, r.dir) } finally { process.chdir(cwd) }
    const t = m => new Date(Date.now() - m * 60000).toISOString()
    const path = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'run.json')
    const run = JSON.parse(readFileSync(path, 'utf8'))
    run.history[0].startedAt = t(60)
    writeFileSync(path, JSON.stringify(run))
    addEvent(r.dir, a.runId, { at: t(50), role: 'roadmapper', phase: 'roadmap', iteration: 0, output: { summary: 's', questions: [], milestones: [{ id: 'M1', title: 'one' }, { id: 'M2', title: 'two' }] } })
    addEvent(r.dir, a.runId, { at: t(40), role: 'definer', phase: 'define', iteration: 0, milestone: 'M1', output: { blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, a.runId, { at: t(30), role: 'tester', phase: 'test', iteration: 1, milestone: 'M1', output: { checks: [] } })
    addEvent(r.dir, a.runId, { at: t(28), role: 'recorder', phase: 'milestone', iteration: 0, output: { result: { milestone: 'M1', gatePassed: true, requiredChecks: [], tokens: 120000, tokensSpent: 150000 } } })
    appendFileSync(join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'usage.jsonl'), JSON.stringify({ role: 'roadmapper', milestone: null, turns: 4, tokens: { input: 1, output: 160000, cacheRead: 0, cacheWrite: 0 }, commands: [] }) + '\n')
    // The attempt is interrupted; a resume follows. Limits are kept by the plugin hook from the
    // run's evidence, so no token count is handed to the workflow.
    const res = prepare({ phase: 'resume' }, r.dir)
    assert.equal(res.tokensBefore, undefined)
    const d = statusData(a.runId, r.dir)
    assert.equal(d.budget.tokens, 160000)
    assert.deepEqual(d.milestones.map(m => [m.id, m.minutes, m.agents, m.tokens]), [['M1', 12, 2, 120000], ['M2', null, null, null]])
    const text = status(a.runId, r.dir)
    assert.match(text, /^Time working: \d+ min of 120, across 2 attempt\(s\)$/m)
    assert.match(text, /^Output token limit: 160,000 of 1,000,000 used, measured from the agents' transcripts$/m)
    assert.match(text, /M1 +passed +one +\(12 min working, 2 agent outputs, 120k output tokens \(runtime count\)\)/)
    // The estimate for a new roadmap in this repository comes from that passed milestone.
    finish(a.runId, { status: 'stopped', terminationReason: 'budget_reached' }, r.dir)
    process.chdir(r.dir)
    let b
    try { b = prepare(parseUserArgs('roadmap', 'Another CLI'), r.dir) } finally { process.chdir(cwd) }
    assert.deepEqual(b.estimate, { milestones: 1, minutes: [12, 12], agents: [2, 2], tokens: [120000, 120000], median: { minutes: 12, agents: 2, tokens: 120000 }, spread: 'full range' })
  } finally { r.cleanup() }
})

// A running roadmap listing the milestones, whose attempt started long enough ago for every
// milestone passMilestone records. Times are minutes before one fixed moment, so minutes are exact.
function roadmapRun(r, ids) {
  const cwd = process.cwd()
  process.chdir(r.dir)
  let a
  try { a = prepare(parseUserArgs('roadmap', 'Build a todo CLI'), r.dir) } finally { process.chdir(cwd) }
  const now = Date.now()
  const t = m => new Date(now - m * 60000).toISOString()
  editRun(r.dir, a.runId, run => { run.history[0].startedAt = t(100000) })
  addEvent(r.dir, a.runId, { at: t(99000), role: 'roadmapper', phase: 'roadmap', iteration: 0, output: { summary: 's', questions: [], milestones: ids.map(id => ({ id, title: `title ${id}` })) } })
  // A milestone that took `minutes` of working time, with `agents` outputs, passing `ago` minutes before now.
  const pass = (id, ago, { minutes, agents = 1, tokens = 1000 }) => {
    for (let k = 0; k < agents; k++) addEvent(r.dir, a.runId, { at: t(ago + minutes), role: 'definer', phase: 'define', iteration: 0, milestone: id, output: { blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, a.runId, { at: t(ago), role: 'recorder', phase: 'milestone', iteration: 0, output: { result: { milestone: id, gatePassed: true, requiredChecks: [], ...(tokens === null ? {} : { tokens }) } } })
  }
  return { a, t, pass }
}

test('percentile takes the value at the nearest rank', () => {
  const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  assert.deepEqual([percentile(v, 0), percentile(v, 25), percentile(v, 50), percentile(v, 75), percentile(v, 100)], [1, 3, 5, 8, 10])
  assert.deepEqual([percentile([7], 25), percentile([7], 50)], [7, 7])
  // The median of an even count is the lower middle value, so it stays one of the values.
  assert.equal(percentile([10, 20], 50), 10)
})

test('the estimate uses the 20 most recent milestones, with their median and middle half', () => {
  const r = tempRepo()
  try {
    const ids = Array.from({ length: 25 }, (_, i) => `M${i + 1}`)
    const { pass } = roadmapRun(r, ids)
    // M6 to M25 pass in order, 1 to 20 minutes each; written first, although they are the newest.
    for (let i = 6; i <= 25; i++) pass(`M${i}`, (26 - i) * 2000, { minutes: i - 5, agents: i - 5, tokens: (i - 5) * 1000 })
    // M1 to M5 passed before all of them, each in a minute; the estimate no longer uses them.
    for (let i = 1; i <= 5; i++) pass(`M${i}`, 60000 - i * 2000, { minutes: 1, agents: 1, tokens: 1 })
    assert.deepEqual(estimate(r.dir), { milestones: 20, minutes: [5, 15], agents: [5, 15], tokens: [5000, 15000], median: { minutes: 10, agents: 10, tokens: 10000 }, spread: 'middle half' })
  } finally { r.cleanup() }
})

test('with fewer than 4 values the estimate gives the full range and says so', () => {
  const r = tempRepo()
  try {
    const { pass } = roadmapRun(r, ['M1', 'M2', 'M3', 'M4'])
    pass('M1', 4000, { minutes: 5, agents: 3, tokens: 2000 })
    pass('M2', 3000, { minutes: 40, agents: 7, tokens: 50000 })
    pass('M3', 2000, { minutes: 9, agents: 4, tokens: 8000 })
    assert.deepEqual(estimate(r.dir), { milestones: 3, minutes: [5, 40], agents: [3, 7], tokens: [2000, 50000], median: { minutes: 9, agents: 4, tokens: 8000 }, spread: 'full range' })
    // Four milestones give a middle half of minutes, but tokens of only three are known: their
    // range is the full one, and so is the spread the estimate names.
    pass('M4', 1000, { minutes: 20, agents: 5, tokens: null })
    assert.deepEqual(estimate(r.dir), { milestones: 4, minutes: [5, 20], agents: [3, 5], tokens: [2000, 50000], median: { minutes: 9, agents: 4, tokens: 8000 }, spread: 'full range' })
  } finally { r.cleanup() }
})

test('one tiny and one huge milestone do not widen the estimate (#127)', () => {
  const r = tempRepo()
  try {
    const ids = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6']
    const { pass } = roadmapRun(r, ids)
    ;[20, 22, 1, 25, 300, 28].forEach((minutes, i) => pass(ids[i], 6000 - i * 1000, { minutes }))
    const e = estimate(r.dir)
    assert.deepEqual([e.minutes, e.median.minutes, e.spread, e.milestones], [[20, 28], 22, 'middle half', 6])
  } finally { r.cleanup() }
})

// A passed check as a tester reports it, with its time when one was measured.
function timedCheck(name, durationSeconds) {
  return { name, command: `npm run ${name}`, exitCode: 0, status: 'passed', failures: [], ...(durationSeconds === undefined ? {} : { durationSeconds }) }
}

test('status estimates what the unfinished milestones of a running roadmap take, with the last test pass', () => {
  const r = tempRepo()
  try {
    const { a, t, pass } = roadmapRun(r, ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'])
    pass('M1', 5000, { minutes: 10 })
    pass('M2', 4000, { minutes: 20 })
    pass('M3', 3000, { minutes: 30 })
    // An earlier milestone's pass with the same iteration number is not part of the last one.
    addEvent(r.dir, a.runId, { at: t(2500), role: 'tester', phase: 'test', iteration: 3, milestone: 'M4', output: { checks: [timedCheck('unit', 999)] } })
    pass('M4', 2000, { minutes: 40 })
    // The last pass ran in two stages; both count, and a baseline after them does not.
    addEvent(r.dir, a.runId, { at: t(30), role: 'tester', phase: 'test', iteration: 2, milestone: 'M5', output: { checks: [timedCheck('unit', 400)] } })
    addEvent(r.dir, a.runId, { at: t(20), role: 'tester', phase: 'test', iteration: 3, milestone: 'M5', output: { checks: [timedCheck('unit', 30), timedCheck('lint', 60)] } })
    addEvent(r.dir, a.runId, { at: t(10), role: 'tester', phase: 'test', iteration: 3, milestone: 'M5', output: { checks: [timedCheck('e2e', 90), timedCheck('skipped')] } })
    addEvent(r.dir, a.runId, { at: t(15), role: 'judge', phase: 'judge', iteration: 3, milestone: 'M5', output: { verdict: 'FAIL' } })
    addEvent(r.dir, a.runId, { at: t(5), role: 'tester', phase: 'baseline', iteration: 0, milestone: 'M6', output: { checks: [timedCheck('unit', 500)] } })
    // The next pass has run its fast stage only, and its slow one is still running: the judge has
    // not seen it, so it is not the last complete pass.
    addEvent(r.dir, a.runId, { at: t(4), role: 'tester', phase: 'test', iteration: 1, milestone: 'M6', output: { checks: [timedCheck('unit', 20)] } })
    const d = statusData(a.runId, r.dir)
    assert.equal(d.run.status, 'running')
    // Two milestones left, at a median of 20 minutes and a middle half of 10 to 30.
    assert.deepEqual(d.remaining, { milestones: 2, minutes: 40, range: [20, 60], samples: 4, spread: 'middle half' })
    assert.equal(d.passSeconds, 180)
    assert.match(status(a.runId, r.dir), /^Remaining \(estimate\): 2 milestone\(s\) x ~20 min = about 40 min \(20 to 60 min, middle half, from 4 milestone\(s\)\); one test pass takes about 3 min$/m)
    // A run that is not running has no remaining time, whatever it has left.
    finish(a.runId, { status: 'stopped', terminationReason: 'user_stopped' }, r.dir)
    assert.equal(statusData(a.runId, r.dir).remaining, null)
    assert.doesNotMatch(status(a.runId, r.dir), /Remaining \(estimate\)/)
  } finally { r.cleanup() }
})

test('status gives no remaining time without unfinished milestones or an estimate, and no pass time without timings', () => {
  const r = tempRepo()
  try {
    // Nothing has passed in this repository yet: there is nothing to estimate from.
    const { a, t, pass } = roadmapRun(r, ['M1', 'M2'])
    addEvent(r.dir, a.runId, { at: t(50), role: 'tester', phase: 'test', iteration: 1, milestone: 'M1', output: { checks: [timedCheck('unit')] } })
    let d = statusData(a.runId, r.dir)
    assert.deepEqual([d.remaining, d.passSeconds], [null, null])
    assert.doesNotMatch(status(a.runId, r.dir), /Remaining \(estimate\)/)
    // With an estimate but a pass without timings, the line has no pass time.
    pass('M1', 40, { minutes: 15 })
    d = statusData(a.runId, r.dir)
    assert.deepEqual(d.remaining, { milestones: 1, minutes: 15, range: [15, 15], samples: 1, spread: 'full range' })
    assert.equal(d.passSeconds, null)
    assert.match(status(a.runId, r.dir), /^Remaining \(estimate\): 1 milestone\(s\) x ~15 min = about 15 min \(15 min, full range, from 1 milestone\(s\)\)$/m)
    // Every milestone passed: nothing remains.
    pass('M2', 10, { minutes: 20 })
    assert.equal(statusData(a.runId, r.dir).remaining, null)
    assert.doesNotMatch(status(a.runId, r.dir), /Remaining \(estimate\)/)
  } finally { r.cleanup() }
})

test('the last test pass is the one the judge saw, without the baseline of the same iteration', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'Add sum' }, r.dir)
    const now = () => new Date().toISOString()
    addEvent(r.dir, a.runId, { at: now(), role: 'tester', phase: 'baseline', iteration: 1, output: { checks: [timedCheck('unit', 300)] } })
    addEvent(r.dir, a.runId, { at: now(), role: 'tester', phase: 'test', iteration: 1, output: { checks: [timedCheck('unit', 40)] } })
    // Before any judge, no pass is known to be complete.
    assert.equal(statusData(a.runId, r.dir).passSeconds, null)
    addEvent(r.dir, a.runId, { at: now(), role: 'judge', phase: 'judge', iteration: 1, output: { verdict: 'PASS' } })
    const d = statusData(a.runId, r.dir)
    assert.deepEqual([d.passSeconds, d.remaining], [40, null])
  } finally { r.cleanup() }
})

test('a test pass under a minute is shown as such', () => {
  const r = tempRepo()
  try {
    const { a, t, pass } = roadmapRun(r, ['M1', 'M2'])
    addEvent(r.dir, a.runId, { at: t(60), role: 'tester', phase: 'test', iteration: 1, milestone: 'M1', output: { checks: [timedCheck('unit', 40)] } })
    addEvent(r.dir, a.runId, { at: t(55), role: 'judge', phase: 'judge', iteration: 1, milestone: 'M1', output: { verdict: 'PASS' } })
    pass('M1', 50, { minutes: 15 })
    assert.match(status(a.runId, r.dir), /^Remaining \(estimate\): 1 milestone\(s\) x ~15 min = about 15 min \(15 min, full range, from 1 milestone\(s\)\); one test pass takes under a minute$/m)
  } finally { r.cleanup() }
})

test('a milestone paused at the budget keeps its iteration count on resume', () => {
  const r = tempRepo()
  try {
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare(parseUserArgs('roadmap', 'Build a todo CLI'), r.dir) } finally { process.chdir(cwd) }
    addEvent(r.dir, a.runId, { role: 'roadmapper', phase: 'roadmap', iteration: 0, output: { summary: 's', questions: [], milestones: [{ id: 'M1', title: 'one' }] } })
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, milestone: 'M1', output: { blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, milestone: 'M1', output: { tasks: [{ id: 'T1' }], checks: [] } })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'test', iteration: 2, milestone: 'M1', output: { checks: [] } })
    addEvent(r.dir, a.runId, { role: 'recorder', phase: 'milestone', iteration: 0, output: { result: { milestone: 'M1', gatePassed: false, terminationReason: 'budget_reached' } } })
    finish(a.runId, { status: 'stopped', terminationReason: 'budget_reached' }, r.dir)
    assert.equal(statusData(a.runId, r.dir).milestones[0].state, 'paused (budget_reached)')
    assert.equal(prepare({ phase: 'resume' }, r.dir).resumeMilestone.iterationsUsed, 2)
  } finally { r.cleanup() }
})

test('status splits the change into product code and tests, and warns when tests dominate a change users should notice', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'improve the editor' }, r.dir)
    mkdirSync(join(r.dir, 'src'))
    mkdirSync(join(r.dir, 'tests'))
    writeFileSync(join(r.dir, 'src', 'editor.js'), 'x\n'.repeat(10))
    writeFileSync(join(r.dir, 'tests', 'editor.test.js'), 'y\n'.repeat(60))
    writeFileSync(join(r.dir, 'src', 'form.spec.ts'), 'z\n'.repeat(30))
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'work'])
    const split = diffSplit(r.dir, a.repo.baseSha, 'HEAD')
    assert.deepEqual(split, { product: { added: 10, removed: 0, files: 1 }, tests: { added: 90, removed: 0, files: 2 }, docs: { added: 0, removed: 0, files: 0 }, generated: { added: 0, removed: 0, files: 0 } })
    let text = status(a.runId, r.dir)
    assert.match(text, /^Change: product code \+10 -0 in 1 file\(s\), tests \+90 -0 in 2 file\(s\) \(90% of added lines are tests\)$/m)
    assert.doesNotMatch(text, /Most of this change is tests/, 'no warning without a promise to users')
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, output: { blockingQuestions: [], acceptanceCriteria: [], userVisibleChanges: [{ id: 'UV-1', description: 'd', howToObserve: 'h' }] } })
    text = status(a.runId, r.dir)
    assert.match(text, /Most of this change is tests, although the specification promised changes users will notice/)
  } finally { r.cleanup() }
})

test('lockfiles and files marked generated are left out of the change split, and status says so', () => {
  // Issue #56: package-lock.json made a scaffolding change read as "+15758 product code, 2% tests".
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'scaffold' }, r.dir)
    mkdirSync(join(r.dir, 'src'))
    mkdirSync(join(r.dir, 'gen'))
    mkdirSync(join(r.dir, 'ios'))
    writeFileSync(join(r.dir, 'src', 'app.ts'), 'x\n'.repeat(20))
    writeFileSync(join(r.dir, 'src', 'app.test.ts'), 'y\n'.repeat(20))
    writeFileSync(join(r.dir, 'package-lock.json'), 'l\n'.repeat(5000))
    writeFileSync(join(r.dir, 'ios', 'Podfile.lock'), 'p\n'.repeat(100))
    writeFileSync(join(r.dir, 'gen', 'api.ts'), 'g\n'.repeat(300))
    writeFileSync(join(r.dir, 'gen', 'schema.json'), 's\n'.repeat(40))
    writeFileSync(join(r.dir, '.gitattributes'), 'gen/api.ts linguist-generated\ngen/schema.json -diff\n')
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'scaffold'])
    const split = diffSplit(r.dir, a.repo.baseSha, 'HEAD')
    // A -diff file has no line counts at all (numstat shows it as binary), so it is never counted.
    assert.deepEqual(split.generated, { added: 5400, removed: 0, files: 3 })
    assert.deepEqual(split.product, { added: 22, removed: 0, files: 2 }, 'src/app.ts and .gitattributes')
    assert.equal(split.tests.added, 20)
    assert.match(status(a.runId, r.dir), /^Change: product code \+22 -0 in 2 file\(s\), tests \+20 -0 in 1 file\(s\) \(48% of added lines are tests\); 3 lockfile or generated file\(s\), \+5400 -0, not counted$/m)
  } finally { r.cleanup() }
})

test('benchmark results recorded under docs/ are counted as docs, apart from product code and the test share', () => {
  // Issue #107: JSON results under docs/ made a change read as mostly product code.
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'speed up the parser' }, r.dir)
    mkdirSync(join(r.dir, 'src'))
    mkdirSync(join(r.dir, 'tests'))
    mkdirSync(join(r.dir, 'docs', 'bench'), { recursive: true })
    writeFileSync(join(r.dir, 'src', 'parser.js'), 'x\n'.repeat(30))
    writeFileSync(join(r.dir, 'tests', 'parser.test.js'), 'y\n'.repeat(30))
    for (let i = 0; i < 12; i++) writeFileSync(join(r.dir, 'docs', 'bench', `run-${i}.json`), 'r\n'.repeat(100))
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'bench'])
    const split = diffSplit(r.dir, a.repo.baseSha, 'HEAD')
    assert.deepEqual(split.product, { added: 30, removed: 0, files: 1 })
    assert.deepEqual(split.docs, { added: 1200, removed: 0, files: 12 })
    assert.match(status(a.runId, r.dir), /^Change: product code \+30 -0 in 1 file\(s\), tests \+30 -0 in 1 file\(s\) \(50% of added lines are tests\), docs \+1200 -0 in 12 file\(s\)$/m)
  } finally { r.cleanup() }
})

test('documentation files are counted as docs by extension anywhere in the tree', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    mkdirSync(join(r.dir, 'pkg', 'core'), { recursive: true })
    writeFileSync(join(r.dir, 'pkg', 'core', 'README.md'), 'm\n'.repeat(7))
    writeFileSync(join(r.dir, 'NOTES.txt'), 't\n'.repeat(3))
    writeFileSync(join(r.dir, 'guide.rst'), 'g\n'.repeat(2))
    writeFileSync(join(r.dir, 'pkg', 'page.mdx'), 'p\n')
    writeFileSync(join(r.dir, 'CHANGES.markdown'), 'c\n')
    writeFileSync(join(r.dir, 'pkg', 'core', 'manual.ADOC'), 'a\n')
    writeFileSync(join(r.dir, 'pkg', 'core', 'index.js'), 'x\n'.repeat(5))
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'docs'])
    const split = diffSplit(r.dir, a.repo.baseSha, 'HEAD')
    assert.deepEqual(split.docs, { added: 15, removed: 0, files: 6 })
    assert.deepEqual(split.product, { added: 5, removed: 0, files: 1 })
  } finally { r.cleanup() }
})

test('only the top-level docs/ directory counts every file as docs', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    mkdirSync(join(r.dir, 'docs'))
    mkdirSync(join(r.dir, 'sub', 'docs'), { recursive: true })
    writeFileSync(join(r.dir, 'docs', 'results.json'), 'r\n'.repeat(40))
    writeFileSync(join(r.dir, 'docs', 'build.log'), 'l\n'.repeat(10))
    writeFileSync(join(r.dir, 'sub', 'docs', 'x.json'), 'x\n'.repeat(4))
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'docs'])
    const split = diffSplit(r.dir, a.repo.baseSha, 'HEAD')
    assert.deepEqual(split.docs, { added: 50, removed: 0, files: 2 })
    assert.deepEqual(split.product, { added: 4, removed: 0, files: 1 }, 'sub/docs/x.json is product code')
  } finally { r.cleanup() }
})

test('files .gitattributes marks linguist-documentation are counted as docs', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    mkdirSync(join(r.dir, 'manual'))
    writeFileSync(join(r.dir, 'manual', 'page.html'), 'h\n'.repeat(20))
    writeFileSync(join(r.dir, 'manual', 'keep.html'), 'k\n'.repeat(6))
    writeFileSync(join(r.dir, 'app.js'), 'x\n'.repeat(9))
    writeFileSync(join(r.dir, '.gitattributes'), 'manual/*.html linguist-documentation\nmanual/keep.html -linguist-documentation\n')
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'manual'])
    const split = diffSplit(r.dir, a.repo.baseSha, 'HEAD')
    assert.deepEqual(split.docs, { added: 20, removed: 0, files: 1 })
    assert.deepEqual(split.product, { added: 17, removed: 0, files: 3 }, 'app.js, manual/keep.html and .gitattributes')
  } finally { r.cleanup() }
})

test('generated files and tests take precedence over docs', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    mkdirSync(join(r.dir, 'docs'))
    writeFileSync(join(r.dir, 'docs', 'a.test.js'), 't\n'.repeat(8))
    writeFileSync(join(r.dir, 'API.md'), 'g\n'.repeat(300))
    writeFileSync(join(r.dir, 'docs', 'intro.md'), 'd\n'.repeat(4))
    writeFileSync(join(r.dir, '.gitattributes'), 'API.md linguist-generated\n')
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'mixed'])
    const split = diffSplit(r.dir, a.repo.baseSha, 'HEAD')
    assert.deepEqual(split.tests, { added: 8, removed: 0, files: 1 }, 'docs/a.test.js is a test')
    assert.deepEqual(split.generated, { added: 300, removed: 0, files: 1 }, 'a generated .md is generated')
    assert.deepEqual(split.docs, { added: 4, removed: 0, files: 1 })
  } finally { r.cleanup() }
})

test('a change of documentation only still has a Change line, without a test share', () => {
  // Without one, status showed nothing at all for a run that only fixed documentation.
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'Fix a line in the docs' }, r.dir)
    mkdirSync(join(r.dir, 'docs'))
    writeFileSync(join(r.dir, 'docs', 'GUIDE.md'), 'one\ntwo\n')
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'docs: fix'])
    assert.match(status(a.runId, r.dir), /^Change: no product code or tests; docs \+2 -0 in 1 file\(s\)$/m)
    writeFileSync(join(r.dir, 'package-lock.json'), '{}\n')
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'lock'])
    assert.match(status(a.runId, r.dir), /^Change: no product code or tests; docs \+2 -0 in 1 file\(s\); 1 lockfile or generated file\(s\), \+1 -0, not counted$/m)
  } finally { r.cleanup() }
})

test('without documentation the Change line has no docs segment', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    writeFileSync(join(r.dir, 'app.js'), 'x\n'.repeat(3))
    writeFileSync(join(r.dir, 'app.test.js'), 'y\n'.repeat(1))
    sh(r.dir, 'git', ['add', '.'])
    sh(r.dir, 'git', ['commit', '-qm', 'code'])
    const text = status(a.runId, r.dir)
    assert.match(text, /^Change: product code \+3 -0 in 1 file\(s\), tests \+1 -0 in 1 file\(s\) \(25% of added lines are tests\)$/m)
    assert.doesNotMatch(text, /docs \+/)
  } finally { r.cleanup() }
})

test('resume counts the lanes a group integration merged, and not the one that conflicted', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, output: { blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, output: { tasks: [{ id: 'T1' }, { id: 'T2' }, { id: 'T3' }], checks: [] } })
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 1, output: { lanes: {
      lane1: { taskIds: ['T1'], merged: true, conflict: false, conflictFiles: [] },
      lane2: { taskIds: ['T2'], merged: false, conflict: true, conflictFiles: ['x'] },
      lane3: { taskIds: ['T3'], merged: false, conflict: false, conflictFiles: [] },
    }, headSha: 'a'.repeat(40), notes: '' } })
    // An integration recorded by an earlier version still counts.
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 1, output: { taskIds: ['T3'], merged: true, conflict: false } })
    assert.deepEqual(prepare({ phase: 'resume' }, r.dir).completedTaskIds.sort(), ['T1', 'T3'])
  } finally { r.cleanup() }
})

test('--init-commit creates the first commit without asking, with the same refusals as the interactive offer', () => {
  // Issue #25: a headless roadmap in a directory without commits stopped to ask, and never started.
  const make = () => realpathSync(mkdtempSync(join(tmpdir(), 'areteloop-init-')))
  // The user's global git configuration (for example a global ignore file) must not change the result.
  const gitEnv = { ...env, GIT_CONFIG_GLOBAL: '/dev/null' }
  const prep = (dir, phase, args) => execFileSync('node', [STATE, 'prepare', phase], { cwd: dir, input: args, encoding: 'utf8', env: gitEnv, stdio: 'pipe' })
  const fail = (dir, phase, args) => { try { prep(dir, phase, args); return null } catch (e) { return e.stderr } }
  const dirs = []
  try {
    // An empty directory, not even a repository: git init, an empty first commit, then the run.
    const empty = make(); dirs.push(empty)
    sh(empty, 'git', ['init', '-q', '-b', 'main'])
    sh(empty, 'git', ['config', 'user.email', 't@example.com'])
    sh(empty, 'git', ['config', 'user.name', 'T'])
    const ref = JSON.parse(prep(empty, 'roadmap', '--auto --init-commit Build a CLI'))
    assert.match(ref.runBranch, /^areteloop\//)
    assert.equal(sh(empty, 'git', ['log', '--format=%s', 'main']), 'chore: initial commit')
    // A directory with files: they are committed as they are.
    const withFiles = make(); dirs.push(withFiles)
    sh(withFiles, 'git', ['init', '-q', '-b', 'main'])
    sh(withFiles, 'git', ['config', 'user.email', 't@example.com'])
    sh(withFiles, 'git', ['config', 'user.name', 'T'])
    writeFileSync(join(withFiles, 'SPEC.md'), '# spec\n')
    prep(withFiles, 'all', 'Add a parser --init-commit')
    assert.equal(sh(withFiles, 'git', ['ls-tree', '--name-only', 'main']), 'SPEC.md')
    // Refused like the interactive offer: a secret file.
    const risky = make(); dirs.push(risky)
    sh(risky, 'git', ['init', '-q', '-b', 'main'])
    sh(risky, 'git', ['config', 'user.email', 't@example.com'])
    sh(risky, 'git', ['config', 'user.name', 'T'])
    writeFileSync(join(risky, '.env'), 'TOKEN=x\n')
    assert.match(fail(risky, 'roadmap', '--init-commit --auto x'), /\.env/)
    assert.throws(() => sh(risky, 'git', ['rev-parse', '--verify', '-q', 'HEAD']), 'nothing was committed')
  } catch (e) {
    if (e.status !== undefined && e.stderr) e.message += `\n${e.stderr}`
    throw e
  } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }) }
})

test('without --init-commit a directory without commits still stops, and the flag only fits run and roadmap', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'areteloop-init-')))
  try {
    sh(dir, 'git', ['init', '-q', '-b', 'main'])
    assert.throws(() => prepare(parseUserArgs('all', 'x'), dir), /no commits yet.*--init-commit/)
    assert.throws(() => prepare(parseUserArgs('plan', '--init-commit x'), dir), /--init-commit works with \/areteloop:run and \/areteloop:roadmap/)
    assert.throws(() => parseUserArgs('all', '--init-commit=yes x'), /--init-commit takes no value/)
    assert.equal(parseUserArgs('roadmap', 'Build it --init-commit').initCommit, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('--light and --full set the path, which is stored with the run and restored on resume with the scoper\'s evidence', () => {
  assert.equal(parseUserArgs('all', '--light Add x').flags.path, 'light')
  assert.equal(parseUserArgs('all', 'Add x --full').flags.path, 'full')
  assert.throws(() => parseUserArgs('all', '--light --full x'), /not both/)
  const r = tempRepo()
  try {
    const a = prepare(parseUserArgs('all', '--light Add sum'), r.dir)
    assert.equal(a.path, 'light')
    addEvent(r.dir, a.runId, { role: 'scoper', phase: 'define', iteration: 0, output: { spec: { blockingQuestions: [], acceptanceCriteria: [] }, plan: { tasks: [{ id: 'T1' }], checks: [{ name: 'test', command: 'npm test' }] }, size: 'small', sizeReason: '' } })
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 1, output: { status: 'done', completedTaskIds: ['T1'], worktreePath: r.dir } })
    finish(a.runId, { status: 'stopped', terminationReason: 'max_iterations' }, r.dir)
    const res = prepare({ phase: 'resume' }, r.dir)
    assert.equal(res.light, true)
    assert.deepEqual(res.plan.tasks.map(t => t.id), ['T1'])
    assert.deepEqual(res.completedTaskIds, ['T1'])
    assert.equal(res.path, 'light')
  } finally { r.cleanup() }
})

test('a run starts with what passed runs in this repository took, by path, and nothing when there are none', () => {
  const r = tempRepo()
  try {
    const first = JSON.parse(execFileSync('node', [STATE, 'prepare', 'plan'], { cwd: r.dir, input: 'Add x', encoding: 'utf8', env }))
    assert.equal(first.estimate, undefined)
    const done = (path, minutes, agents, tokens) => {
      const a = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
      finish(a.runId, { status: 'ready', terminationReason: 'quality_gate_passed', gatePassed: true, path, agentCalls: agents, tokensSpent: tokens }, r.dir)
      const p = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'run.json')
      const run = JSON.parse(readFileSync(p, 'utf8'))
      run.history[0].durationMs = minutes * 60000
      writeFileSync(p, JSON.stringify(run))
    }
    done('light', 3, 7, 20000)
    done('light', 5, 9, 30000)
    done('full', 12, 16, 90000)
    assert.equal(runEstimate(r.dir), 'Passed runs in this repository before: light path, 2 run(s): 3 to 5 min, 7 to 9 agent calls, 20000 to 30000 output tokens; full path, 1 run(s): 12 min, 16 agent calls, 90000 output tokens.')
    const out = JSON.parse(execFileSync('node', [STATE, 'prepare', 'plan'], { cwd: r.dir, input: '--light Add y', encoding: 'utf8', env }))
    assert.equal(out.path, 'light')
    assert.match(out.estimate, /light path, 2 run\(s\)/)
  } finally { r.cleanup() }
})

test('a milestone\'s minutes count only working time, and tokens come from the agents\' transcripts', () => {
  // Issue #34: M3 showed 270 min although 4 hours of it was the run waiting for a resume, and the
  // token total disagreed with the milestone lines by about 37x.
  const r = tempRepo()
  try {
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare(parseUserArgs('roadmap', 'Build a todo CLI'), r.dir) } finally { process.chdir(cwd) }
    const t = m => new Date(Date.UTC(2026, 11, 1, 20, 0) + m * 60000).toISOString()
    const path = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'run.json')
    const run = JSON.parse(readFileSync(path, 'utf8'))
    // Worked 20 minutes, stopped for 240, resumed and worked 10 more.
    run.history = [
      { phase: 'roadmap', startedAt: t(0), endedAt: t(20), durationMs: 20 * 60000, status: 'stopped', terminationReason: 'needs_clarification' },
      { phase: 'resume', startedAt: t(260), endedAt: t(270), durationMs: 10 * 60000, status: 'ready', terminationReason: 'quality_gate_passed' },
    ]
    run.status = 'ready'
    writeFileSync(path, JSON.stringify(run))
    addEvent(r.dir, a.runId, { at: t(1), role: 'roadmapper', phase: 'roadmap', iteration: 0, output: { summary: 's', questions: [], milestones: [{ id: 'M1', title: 'one' }] } })
    addEvent(r.dir, a.runId, { at: t(5), role: 'definer', phase: 'define', iteration: 0, milestone: 'M1', output: { blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, a.runId, { at: t(19), role: 'judge', phase: 'judge', iteration: 1, milestone: 'M1', output: { verdict: 'BLOCKED' } })
    addEvent(r.dir, a.runId, { at: t(268), role: 'judge', phase: 'judge', iteration: 1, milestone: 'M1', output: { verdict: 'PASS' } })
    addEvent(r.dir, a.runId, { at: t(269), role: 'recorder', phase: 'milestone', iteration: 0, output: { result: { milestone: 'M1', gatePassed: true, requiredChecks: [], tokens: 9, tokensSpent: 10800000 } } })
    const use = (role, milestone, output, input, commands = []) => appendFileSync(join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'usage.jsonl'),
      JSON.stringify({ at: t(1), role, agentId: 'x', phase: 'p', iteration: 1, milestone, turns: 3, tokens: { input: 10, output, cacheRead: input, cacheWrite: 1000 }, commands }) + '\n')
    use('roadmapper', null, 5000, 100000)
    use('builder', 'M1', 20000, 2000000, [{ command: 'pnpm  test:e2e', seconds: 1200 }, { command: 'pnpm tsc', seconds: 30 }])
    use('tester', 'M1', 3000, 300000, [{ command: 'pnpm test:e2e', seconds: 1260 }])
    use('judge', 'M1', 4000, 500000, [{ command: 'pnpm test:e2e', seconds: 1140 }])
    assert.equal(activeMs(run, t(5), t(269)) / 60000, 24)
    const d = statusData(a.runId, r.dir)
    assert.deepEqual(d.milestones.map(m => [m.minutes, m.wallMinutes, m.tokens, m.measured]), [[24, 264, 27000, true]])
    assert.equal(d.usage.total.output, 32000)
    const text = status(a.runId, r.dir)
    assert.match(text, /M1 +passed +one +\(24 min working of 264 elapsed, 3 agent outputs, 27k output and 2\.8m input tokens\)/)
    assert.match(text, /^Tokens, from 4 agent transcript\(s\): 32k output, 2\.9m input \(2\.9m cache read, 4k cache write, 40 uncached\)$/m)
    assert.match(text, /^  builder +1 agent\(s\), 3 turn\(s\), 20k output, 2\.0m input$/m)
    // The same suite, however it was spaced, is one line with its runs by role.
    assert.match(text, /^ +60 min +3 run\(s\) +pnpm test:e2e +\(builder 1, tester 1, judge 1\)$/m)
    assert.doesNotMatch(text, /pnpm tsc/, 'commands under a minute are not listed')
    assert.doesNotMatch(text, /10\.8m|not measured/)
  } finally { r.cleanup() }
})

test('the user\'s notifyCommand runs when a run ends or is stopped; a repository cannot set one', () => {
  // Issue #33: a run waited 4 hours for an answer, visible only by polling.
  const r = tempRepo()
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'areteloop-home-')))
  const before = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = home
  try {
    const log = join(home, 'notified.txt')
    writeFileSync(join(home, 'areteloop.json'), JSON.stringify({ notifyCommand: `printf '%s|%s|%s|%s\\n' "$ARETELOOP_RUN_ID" "$ARETELOOP_STATUS" "$ARETELOOP_REASON" "$ARETELOOP_DETAIL" >> '${log}'` }))
    mkdirSync(join(r.dir, '.claude'), { recursive: true })
    writeFileSync(join(r.dir, '.claude', 'areteloop.json'), JSON.stringify({ notifyCommand: `touch '${join(home, 'from-repo')}'` }))
    sh(r.dir, 'git', ['add', '.claude/areteloop.json'])
    sh(r.dir, 'git', ['commit', '-qm', 'project config'])
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a, b
    try {
      a = prepare(parseUserArgs('all', 'Add sum'), r.dir)
      assert.ok(a.warnings.some(w => /notifyCommand is ignored here/.test(w)))
      finish(a.runId, { status: 'stopped', terminationReason: 'needs_clarification', detail: 'Which table?\nmore' }, r.dir)
      b = prepare(parseUserArgs('all', 'Add product'), r.dir)
      stop(b.runId, r.dir)
    } finally { process.chdir(cwd) }
    const lines = readFileSync(log, 'utf8').trim().split('\n')
    assert.deepEqual(lines, [`${a.runId}|stopped|needs_clarification|Which table?`, `${b.runId}|stopped|stopped_by_user|`])
    assert.ok(!existsSync(join(home, 'from-repo')), 'the repository\'s command never ran')
    // A failing command changes nothing about the run.
    writeFileSync(join(home, 'areteloop.json'), JSON.stringify({ notifyCommand: 'exit 3' }))
    process.chdir(r.dir)
    let c
    try { c = prepare(parseUserArgs('all', 'Add more'), r.dir) } finally { process.chdir(cwd) }
    finish(c.runId, { status: 'ready', terminationReason: 'quality_gate_passed' }, r.dir)
    assert.equal(statusData(c.runId, r.dir).run.status, 'ready')
  } finally {
    process.env.CLAUDE_CONFIG_DIR = before
    r.cleanup()
    rmSync(home, { recursive: true, force: true })
  }
})

test('resuming after a checkpoint tells the roadmap that the answer is about the checkpoint', () => {
  const r = tempRepo()
  try {
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare(parseUserArgs('roadmap', 'Draft videos by email'), r.dir) } finally { process.chdir(cwd) }
    addEvent(r.dir, a.runId, { role: 'roadmapper', phase: 'roadmap', iteration: 0, output: { summary: 's', questions: [], milestones: [{ id: 'M1', title: 'drafts' }, { id: 'M2', title: 'queue' }] } })
    addEvent(r.dir, a.runId, { role: 'recorder', phase: 'milestone', iteration: 0, output: { result: { milestone: 'M1', gatePassed: true, requiredChecks: [] } } })
    finish(a.runId, { status: 'stopped', terminationReason: 'needs_review', detail: 'look at out/drafts' }, r.dir)
    const res = prepare({ phase: 'resume', clarifications: 'Too generic; tune the prompt first.' }, r.dir)
    assert.equal(res.guidance, 'Too generic; tune the prompt first.')
    assert.equal(res.afterCheckpoint, true)
    assert.deepEqual(res.passedMilestones, [{ id: 'M1' }])
    // Any other stop is not a checkpoint.
    finish(a.runId, { status: 'stopped', terminationReason: 'milestone_failed' }, r.dir)
    assert.equal(prepare({ phase: 'resume' }, r.dir).afterCheckpoint, undefined)
  } finally { r.cleanup() }
})

// ---------------------------------------------------------------------------
// What status says about a run's cost (issue #48)
// ---------------------------------------------------------------------------

const PLUGIN_VERSION = JSON.parse(readFileSync(fileURLToPath(new URL('../plugin/.claude-plugin/plugin.json', import.meta.url)), 'utf8')).version

function editRun(dir, runId, fn) {
  const path = join(dir, '.git', 'areteloop', 'runs', runId, 'run.json')
  const run = JSON.parse(readFileSync(path, 'utf8'))
  fn(run)
  writeFileSync(path, JSON.stringify(run))
}

function stampedTranscript(runId, output, milestone = 'M1') {
  const at = s => `2026-12-01T10:00:${String(s).padStart(2, '0')}.000Z`
  return [
    { type: 'user', timestamp: at(1), message: { role: 'user', content: `areteloop run ${runId}, phase build, iteration 1, milestone ${milestone} (1 of 2). Report "run" exactly as ...` } },
    { type: 'assistant', timestamp: at(9), message: { id: 'msg_1', role: 'assistant', usage: { input_tokens: 3, output_tokens: output, cache_read_input_tokens: 900, cache_creation_input_tokens: 100 }, content: [{ type: 'text', text: 'done' }] } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n'
}

test('status names the plugin version of the attempt in progress when it differs from the one that created the run', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    assert.match(status(a.runId, r.dir), new RegExp(`^areteloop run ${a.runId} \\(plugin ${PLUGIN_VERSION.replace(/\./g, '\\.')}\\)$`, 'm'))
    editRun(r.dir, a.runId, run => { run.pluginVersion = '0.2.1' })
    assert.match(status(a.runId, r.dir), new RegExp(`\\(created on plugin 0\\.2\\.1, this attempt on ${PLUGIN_VERSION.replace(/\./g, '\\.')}\\)`))
    // An attempt from before versions were recorded per attempt shows what is known.
    editRun(r.dir, a.runId, run => { delete run.history[0].pluginVersion })
    assert.match(status(a.runId, r.dir), /\(plugin 0\.2\.1\)/)
  } finally { r.cleanup() }
})

test('status says when its token numbers cover only some of the run, and fills them in from transcripts it can find', () => {
  const r = tempRepo()
  const config = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
  const saved = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = config
  try {
    const a = prepare({ phase: 'roadmap', requirement: 'Build a CLI in steps', auto: true }, r.dir)
    const dir = join(r.dir, '.git', 'areteloop', 'runs', a.runId)
    // Two earlier attempts on old versions, and the current one.
    editRun(r.dir, a.runId, run => {
      run.history = [
        { phase: 'roadmap', startedAt: '2026-11-29T10:00:00.000Z', endedAt: '2026-11-29T12:00:00.000Z' },
        { phase: 'resume', startedAt: '2026-11-30T10:00:00.000Z', endedAt: '2026-11-30T12:00:00.000Z' },
        { phase: 'resume', startedAt: '2026-12-01T09:00:00.000Z', pluginVersion: PLUGIN_VERSION },
      ]
    })
    const ev = (agentId, at) => addEvent(r.dir, a.runId, { at, role: 'builder', phase: 'build', iteration: 1, milestone: 'M1', agentId, output: {} })
    ev('a1', '2026-11-29T11:00:00.000Z')
    ev('a2', '2026-11-30T11:00:00.000Z')
    ev('a3', '2026-12-01T10:00:00.000Z')
    ev('a4', '2026-12-01T10:30:00.000Z')
    appendFileSync(join(dir, 'usage.jsonl'), ['a3', 'a4'].map(agentId => JSON.stringify({ at: '2026-12-01T10:31:00.000Z', role: 'builder', agentId, milestone: 'M1', turns: 1, tokens: { input: 0, output: 1000, cacheRead: 0, cacheWrite: 0 }, commands: [] })).join('\n') + '\n')
    let text = status(a.runId, r.dir)
    assert.match(text, /^Tokens, from 2 of the 4 agents that worked on this run \(1 of 3 attempts\), so the run used more than this: 2k output/m)
    assert.match(text, /The others ran before areteloop measured usage \(0\.4\.1\), or their transcripts are gone\./)

    // a1's transcript is still on disk, under the project directory Claude Code keeps for this repository.
    const project = join(config, 'projects', realpathSync(r.dir).replace(/[^A-Za-z0-9]/g, '-'))
    const flows = join(project, 'session-1', 'subagents', 'workflows', 'wf_old-1')
    mkdirSync(flows, { recursive: true })
    writeFileSync(join(flows, 'agent-a1.jsonl'), stampedTranscript(a.runId, 5000))
    // A transcript of another run with a matching agent id is not this run's.
    writeFileSync(join(flows, 'agent-a2.jsonl'), stampedTranscript('20200101-000000-dead', 7000))
    text = status(a.runId, r.dir)
    assert.match(text, /^Tokens, from 3 of the 4 agents that worked on this run \(2 of 3 attempts\), so the run used more than this: 7k output/m)
    const lines = readFileSync(join(dir, 'usage.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.deepEqual(lines.map(l => [l.agentId, !!l.backfilled]), [['a3', false], ['a4', false], ['a1', true]])
    assert.equal(lines[2].tokens.output, 5000)
    assert.equal(lines[2].milestone, 'M1')
    // Idempotent.
    status(a.runId, r.dir)
    assert.equal(readFileSync(join(dir, 'usage.jsonl'), 'utf8').trim().split('\n').length, 3)

    // An agent of the attempt in progress is left to the hook, even when its transcript exists.
    ev('a5', '2026-12-01T11:00:00.000Z')
    writeFileSync(join(flows, 'agent-a5.jsonl'), stampedTranscript(a.runId, 100))
    status(a.runId, r.dir)
    assert.ok(!readFileSync(join(dir, 'usage.jsonl'), 'utf8').includes('"a5"'))
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = saved
    rmSync(config, { recursive: true, force: true })
    r.cleanup()
  }
})

test('roadmap resume hands the next milestone the last passed milestone\'s final test pass', () => {
  // Issue #73: the baseline reuses it when HEAD has not moved.
  const r = tempRepo()
  try {
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare(parseUserArgs('roadmap', 'Build a todo CLI'), r.dir) } finally { process.chdir(cwd) }
    const roadmap = { summary: 's', questions: [], milestones: [{ id: 'M1', title: 'one' }, { id: 'M2', title: 'two' }] }
    addEvent(r.dir, a.runId, { role: 'roadmapper', phase: 'roadmap', iteration: 0, output: roadmap })
    const check = (name, status) => ({ name, command: `npm run ${name}`, exitCode: status === 'passed' ? 0 : 1, status, failures: [], errorKind: 'none', outputExcerpt: 'long output', durationSeconds: 12 })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'test', iteration: 1, milestone: 'M1', output: { headSha: 'b'.repeat(40), checks: [check('test', 'failed')], workingTreeClean: true } })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'test', iteration: 2, milestone: 'M1', output: { headSha: 'c'.repeat(40), checks: [check('test', 'passed')], workingTreeClean: true } })
    // The slow checks run in a stage of their own (#125): the pass is every stage at that HEAD.
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'test', iteration: 2, milestone: 'M1', output: { headSha: 'c'.repeat(40), checks: [check('ui', 'passed')], workingTreeClean: true } })
    addEvent(r.dir, a.runId, { role: 'recorder', phase: 'milestone', iteration: 0, output: { result: { milestone: 'M1', gatePassed: true, requiredChecks: [] } } })
    finish(a.runId, { status: 'stopped', terminationReason: 'interrupted' }, r.dir)
    const res = prepare({ phase: 'resume' }, r.dir)
    assert.equal(res.priorTest.headSha, 'c'.repeat(40))
    assert.deepEqual(res.priorTest.checks, ['test', 'ui'].map(name => ({ name, command: `npm run ${name}`, exitCode: 0, status: 'passed', failures: [], durationSeconds: 12 })))
    assert.equal(res.slowChecks, undefined)
    // The setting is read at every resume.
    mkdirSync(join(r.dir, '.claude'), { recursive: true })
    writeFileSync(join(r.dir, '.claude', 'areteloop.local.json'), '{"slowChecks": "always"}\n')
    finish(a.runId, { status: 'stopped', terminationReason: 'interrupted' }, r.dir)
    assert.equal(prepare({ phase: 'resume' }, r.dir).slowChecks, 'always')
  } finally { r.cleanup() }
})

test('status shows the command an agent is running now, and the last activity after the last finished step', () => {
  // Issue #87: a tester 9 minutes into one command looked like a run stopped at the builder.
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    const dir = join(r.dir, '.git', 'areteloop', 'runs', a.runId)
    const ago = m => new Date(Date.now() - m * 60000).toISOString()
    const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
    run.history[0].startedAt = ago(60)
    writeFileSync(join(dir, 'run.json'), JSON.stringify(run))
    const t = l => appendFileSync(join(dir, 'timings.jsonl'), JSON.stringify(l) + '\n')
    // Before the attempt: ignored. A finished builder's call the hook never saw end: not running.
    t({ at: ago(90), edge: 'start', role: 'tester', agentId: 'old', toolUseId: 'u0', command: 'make old' })
    t({ at: ago(20), edge: 'start', role: 'builder', agentId: 'b1', toolUseId: 'u1', command: 'npm test' })
    addEvent(r.dir, a.runId, { role: 'builder', phase: 'build', iteration: 2, agentId: 'b1', output: { status: 'done' } })
    const events = join(dir, 'events.jsonl')
    const evs = readFileSync(events, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    evs[evs.length - 1].at = ago(13)
    writeFileSync(events, evs.map(e => JSON.stringify(e)).join('\n') + '\n')
    t({ at: ago(9), edge: 'start', role: 'tester', agentId: 't2', toolUseId: 'u2', command: 'make   ios-screenshots' })
    const text = () => execFileSync('node', [STATE, 'status', a.runId], { cwd: r.dir, encoding: 'utf8', env })
    let s = text()
    assert.match(s, /Last finished step: builder in build, iteration 2/)
    assert.match(s, /Running now: tester, `make ios-screenshots` for 9 min/)
    assert.doesNotMatch(s, /make old|`npm test`/)
    assert.equal(JSON.parse(execFileSync('node', [STATE, 'status', a.runId, '--json'], { cwd: r.dir, encoding: 'utf8', env })).activity.running[0].role, 'tester')
    // Once it ended: the last activity, and no stale warning while commands keep coming.
    t({ at: ago(1), edge: 'end', role: 'tester', agentId: 't2', toolUseId: 'u2' })
    s = text()
    assert.doesNotMatch(s, /Running now/)
    assert.match(s, /Last activity: tester ran a command 1 min ago/)
    // Under a minute in seconds, not "0 min".
    t({ at: new Date(Date.now() - 20000).toISOString(), edge: 'start', role: 'tester', agentId: 't3', toolUseId: 'u5', command: 'npm run test:integration' })
    assert.match(text(), /Running now: tester, `npm run test:integration` for 2\d s\n/)
    t({ at: new Date().toISOString(), edge: 'end', role: 'tester', agentId: 't3', toolUseId: 'u5' })
    // A quiet run is still reported as quiet, but a long-running command is not "nothing recorded".
    const quiet = readFileSync(join(dir, 'timings.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.toolUseId === 'u2').map(l => ({ ...l, at: ago(l.edge === 'end' ? 40 : 50) }))
    writeFileSync(join(dir, 'timings.jsonl'), quiet.map(l => JSON.stringify(l)).join('\n') + '\n')
    evs[evs.length - 1].at = ago(35)
    writeFileSync(events, evs.map(e => JSON.stringify(e)).join('\n') + '\n')
    assert.match(text(), /Nothing has been recorded for 35 min/)
    // A command that ran recently counts as activity, even after an old step.
    t({ at: ago(3), edge: 'start', role: 'reviewer', agentId: 'r1', toolUseId: 'u4', command: 'git diff' })
    t({ at: ago(2), edge: 'end', role: 'reviewer', agentId: 'r1', toolUseId: 'u4' })
    assert.doesNotMatch(text(), /Nothing has been recorded/)
    assert.match(text(), /Last activity: reviewer ran a command 2 min ago/)
    t({ at: ago(45), edge: 'start', role: 'judge', agentId: 'j1', toolUseId: 'u3', command: 'make e2e' })
    assert.doesNotMatch(text(), /Nothing has been recorded/)
    assert.match(text(), /Running now: judge, `make e2e` for 45 min/)
  } finally { r.cleanup() }
})

test('each answer is kept apart, with when it was given and the milestone it was for (#113)', () => {
  const r = finishedRoadmap({ passM2: false })
  try {
    // A run from before 0.15.0 kept its answers joined in one text: it stays, as the oldest answer.
    const run = JSON.parse(readFileSync(r.runJson, 'utf8'))
    writeFileSync(r.runJson, JSON.stringify({ ...run, clarifications: 'an old answer' }))
    // M1 passed, so an answer now is for M2, the milestone the roadmap continues with.
    const first = prepare({ phase: 'resume', clarifications: 'retry M2 with a smaller check' }, r.dir)
    assert.equal(first.workflow, 'areteloop:milestones')
    assert.equal(first.clarifications, undefined, 'a roadmap gets the list, not one text')
    assert.deepEqual(first.answers.map(a => [a.milestone, a.text]), [[undefined, 'an old answer'], ['M2', 'retry M2 with a smaller check']])
    assert.match(first.answers[1].at, /^\d{4}-\d\d-\d\dT/)
    assert.equal(first.guidance, 'retry M2 with a smaller check', 'the newest answer still goes apart')
    finish(r.runId, { status: 'stopped', terminationReason: 'milestone_failed' }, r.dir)
    // A resume without an answer adds none; secrets are redacted as before.
    assert.equal(prepare({ phase: 'resume' }, r.dir).answers.length, 2)
    finish(r.runId, { status: 'stopped', terminationReason: 'milestone_failed' }, r.dir)
    const third = prepare({ phase: 'resume', clarifications: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789' }, r.dir)
    assert.equal(third.answers.length, 3)
    assert.doesNotMatch(third.answers[2].text, /ghp_abcdefghijklmnopqrstuvwxyz0123456789/)
    // A checkpoint's answer is for the milestone after it as well.
    finish(r.runId, { status: 'stopped', terminationReason: 'needs_review' }, r.dir)
    assert.equal(prepare({ phase: 'resume', clarifications: 'looks good' }, r.dir).answers[3].milestone, 'M2')
  } finally { r.cleanup() }
})

test('an answer given before any milestone started concerns every milestone; a single run gets every answer (#113)', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'Add a cache' }, r.dir)
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, output: { blockingQuestions: ['Which store?'] } })
    finish(a.runId, { status: 'stopped', terminationReason: 'needs_clarification' }, r.dir)
    assert.equal(prepare({ phase: 'resume', clarifications: 'Redis' }, r.dir).clarifications, 'Redis', 'one answer is its own text')
    finish(a.runId, { status: 'stopped', terminationReason: 'needs_clarification' }, r.dir)
    const res = prepare({ phase: 'resume', clarifications: 'Memcached after all' }, r.dir)
    assert.equal(res.answers, undefined)
    assert.match(res.clarifications, /^Oldest first\. Where a later answer differs from an earlier one, follow the later one\.\n1\. \d{4}-\d\d-\d\d \d\d:\d\d UTC:\n   Redis\n2\. [^\n]+ UTC:\n   Memcached after all$/)
    assert.equal(answersText([{ text: 'a\nb' }, { text: 'c', milestone: 'M1' }]), 'Oldest first. Where a later answer differs from an earlier one, follow the later one.\n1. earlier:\n   a\n   b\n2. earlier, resuming milestone M1:\n   c')
  } finally { r.cleanup() }
  const road = finishedRoadmap({ passM2: false })
  try {
    // No milestone passed and none started: the answer shapes the whole roadmap.
    const evs = join(road.dir, '.git', 'areteloop', 'runs', road.runId, 'events.jsonl')
    writeFileSync(evs, readFileSync(evs, 'utf8').split('\n').filter(l => !/"milestone":"M1"|"phase":"milestone"/.test(l)).join('\n'))
    assert.deepEqual(prepare({ phase: 'resume', clarifications: 'only P1' }, road.dir).answers.map(a => a.milestone), [undefined])
  } finally { road.cleanup() }
})

test('a resume carries how long each check took at most, so one that ran into the limit is split first (#112)', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'Add UI tests' }, r.dir)
    const checks = [{ name: 'ui', command: 'xcodebuild test', kind: 'test', required: true }, { name: 'unit', command: 'npm test', kind: 'test', required: true }]
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, output: specOut() })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, output: planOut({ checks }) })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'baseline', iteration: 0, output: { headSha: 'x', checks: [{ name: 'ui', status: 'passed', exitCode: 0, durationSeconds: 1605 }, { name: 'unit', status: 'passed', exitCode: 0, durationSeconds: 12 }] } })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'test', iteration: 1, output: { headSha: 'y', checks: [{ name: 'ui', status: 'error', errorKind: 'timeout', exitCode: -1, durationSeconds: 1800 }, { name: 'unit', status: 'error', errorKind: 'other', exitCode: -1, durationSeconds: 400 }] } })
    finish(a.runId, { status: 'stopped', terminationReason: 'check_timeout' }, r.dir)
    const res = prepare({ phase: 'resume' }, r.dir)
    // The longest time per check; a timeout counts as unfinished, any other error not at all.
    assert.deepEqual(res.durations, [{ name: 'ui', seconds: 1800, finished: false }, { name: 'unit', seconds: 12, finished: true }])
  } finally { r.cleanup() }
})

test('resuming a run that stopped before checks that take the screen is the go for them, once (#126)', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    assert.equal(a.screenChecks, undefined)
    mkdirSync(join(r.dir, '.claude'), { recursive: true })
    writeFileSync(join(r.dir, '.claude', 'areteloop.local.json'), '{"screenChecks": "ask"}\n')
    finish(a.runId, { status: 'stopped', terminationReason: 'screen_checks_waiting' }, r.dir)
    const res = prepare({ phase: 'resume' }, r.dir)
    assert.deepEqual([res.screenChecks, res.screenGo], ['ask', true])
    finish(a.runId, { status: 'stopped', terminationReason: 'interrupted' }, r.dir)
    assert.equal(prepare({ phase: 'resume' }, r.dir).screenGo, undefined)
  } finally { r.cleanup() }
})

test('a milestone paused before checks that take the screen is paused, not failed, and keeps its iterations', () => {
  const r = tempRepo()
  try {
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare(parseUserArgs('roadmap', 'Build a todo CLI'), r.dir) } finally { process.chdir(cwd) }
    addEvent(r.dir, a.runId, { role: 'roadmapper', phase: 'roadmap', iteration: 0, output: { summary: 's', questions: [], milestones: [{ id: 'M1', title: 'one' }] } })
    addEvent(r.dir, a.runId, { role: 'definer', phase: 'define', iteration: 0, milestone: 'M1', output: { blockingQuestions: [], acceptanceCriteria: [] } })
    addEvent(r.dir, a.runId, { role: 'planner', phase: 'plan', iteration: 0, milestone: 'M1', output: { tasks: [{ id: 'T1' }], checks: [] } })
    addEvent(r.dir, a.runId, { role: 'tester', phase: 'test', iteration: 2, milestone: 'M1', output: { checks: [] } })
    addEvent(r.dir, a.runId, { role: 'recorder', phase: 'milestone', iteration: 0, output: { result: { milestone: 'M1', gatePassed: false, terminationReason: 'screen_checks_waiting' } } })
    finish(a.runId, { status: 'stopped', terminationReason: 'screen_checks_waiting' }, r.dir)
    assert.equal(statusData(a.runId, r.dir).milestones[0].state, 'paused (screen_checks_waiting)')
    const res = prepare({ phase: 'resume' }, r.dir)
    assert.equal(res.resumeMilestone.iterationsUsed, 2)
    assert.equal(res.screenGo, true)
  } finally { r.cleanup() }
})

test('pieces of a record that never became complete are removed when the run stops or resumes (#143)', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    const pieces = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'pieces')
    const leave = () => { mkdirSync(join(pieces, '0123456789abcdef'), { recursive: true }); writeFileSync(join(pieces, '0123456789abcdef', '0'), 'part of') }
    leave()
    stop(a.runId, r.dir)
    assert.ok(!existsSync(pieces), 'stop')
    leave()
    prepare({ phase: 'resume' }, r.dir)
    assert.ok(!existsSync(pieces), 'resume')
  } finally { r.cleanup() }
})

// ---------------------------------------------------------------------------
// What the project says about checking its work (#145)
// ---------------------------------------------------------------------------

test('prepare lists the project\'s verify skills and REVIEW.md files, as committed where the run started', () => {
  const r = tempRepo()
  const put = (path, text = 'x\n') => { mkdirSync(join(r.dir, path, '..'), { recursive: true }); writeFileSync(join(r.dir, path), text) }
  const commit = () => { sh(r.dir, 'git', ['add', '-A', '-f']); sh(r.dir, 'git', ['commit', '-qm', 'more']) }
  try {
    assert.equal('projectGuides' in prepare({ phase: 'plan', requirement: 'x' }, r.dir), false, 'a project without them sees no difference')
    put('packages/웹/.claude/skills/verify-ui/SKILL.md')
    put('.claude/skills/verify/SKILL.md')
    put('REVIEW.md')
    put('packages/api/REVIEW.md')
    // None of these is one.
    for (const f of ['.claude/skills/verify/notes.md', '.claude/skills/verifying/SKILL.md', '.claude/skills/deploy/SKILL.md', 'docs/skills/verify/SKILL.md', 'docs/PREVIEW.md', 'a b/REVIEW.md', 'a$(touch x)/REVIEW.md']) put(f)
    symlinkSync('../README.md', join(r.dir, 'docs', 'REVIEW.md'))
    commit()
    const expected = { verify: ['.claude/skills/verify/SKILL.md', 'packages/웹/.claude/skills/verify-ui/SKILL.md'], review: ['REVIEW.md', 'packages/api/REVIEW.md'] }
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    assert.deepEqual(a.projectGuides, expected)
    assert.equal(a.warnings, undefined)
    // What the run commits later does not count, in a resume either.
    put('src/REVIEW.md')
    sh(r.dir, 'git', ['rm', '-q', '.claude/skills/verify/SKILL.md'])
    commit()
    finish(a.runId, { status: 'stopped', terminationReason: 'max_iterations' }, r.dir)
    assert.deepEqual(prepare({ phase: 'resume' }, r.dir).projectGuides, expected)
  } finally { r.cleanup() }
})

test('at most 20 of each are named, those nearest the root, with a warning that joins the others', () => {
  const r = tempRepo()
  try {
    for (let i = 10; i < 35; i++) { mkdirSync(join(r.dir, `p${i}`, 'deep'), { recursive: true }); writeFileSync(join(r.dir, `p${i}`, 'deep', 'REVIEW.md'), 'x\n') }
    writeFileSync(join(r.dir, 'REVIEW.md'), 'x\n')
    mkdirSync(join(r.dir, 'z'))
    writeFileSync(join(r.dir, 'z', 'REVIEW.md'), 'x\n')
    sh(r.dir, 'git', ['add', '-A']); sh(r.dir, 'git', ['commit', '-qm', 'more'])
    mkdirSync(join(r.dir, '.claude'))
    writeFileSync(join(r.dir, '.claude', 'areteloop.json'), JSON.stringify({ notifyCommand: 'true' }))
    sh(r.dir, 'git', ['add', '-A']); sh(r.dir, 'git', ['commit', '-qm', 'config'])
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    assert.equal(a.projectGuides.review.length, 20)
    assert.deepEqual(a.projectGuides.review.slice(0, 3), ['REVIEW.md', 'z/REVIEW.md', 'p10/deep/REVIEW.md'])
    assert.match(a.warnings.join('\n'), /more verify skills or REVIEW\.md files than areteloop tells its agents about: 7 left out/)
    assert.match(a.warnings.join('\n'), /notifyCommand is ignored here/)
  } finally { r.cleanup() }
})

test('a repository whose list of files is over 1 MiB still has its guides', () => {
  const r = tempRepo()
  try {
    const blob = sh(r.dir, 'git', ['rev-parse', 'HEAD:README.md'])
    const input = Array.from({ length: 5000 }, (_, i) => `100644 blob ${blob}\t${'n'.repeat(200)}${i}\n`).join('') + `100644 blob ${blob}\tREVIEW.md\n`
    const tree = execFileSync('git', ['mktree'], { cwd: r.dir, input, encoding: 'utf8' }).trim()
    const commit = sh(r.dir, 'git', ['commit-tree', '-m', 'big', tree])
    assert.deepEqual(projectGuides(r.dir, commit), { verify: [], review: ['REVIEW.md'], left: 0 })
  } finally { r.cleanup() }
})
