// Resume, stop and status of runs with several repositories (M5): what changed in the repositories
// while a run was not running is checked before it continues, reported, and only the evidence of
// work whose commits are gone stops counting.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, appendFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepare, parseUserArgs, stop, status, statusData, finalizeRun } from '../plugin/scripts/state.mjs'
import { screenOutput } from '../plugin/scripts/hook.mjs'
import { spec, plan, task } from './harness.mjs'
import { tempRepo, sh } from './helpers.mjs'

const CONFIG_HOME = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
writeFileSync(join(CONFIG_HOME, 'areteloop.json'), '{"keepAwake": false}\n')
process.on('exit', () => rmSync(CONFIG_HOME, { recursive: true, force: true }))
process.env.CLAUDE_CONFIG_DIR = CONFIG_HOME

const reason = d => (d ? d.hookSpecificOutput.permissionDecisionReason : '')
const output = (role, out, cwd) => screenOutput({ agent_type: `areteloop:${role}`, tool_name: 'StructuredOutput', tool_input: out, cwd })
const head = dir => sh(dir, 'git', ['rev-parse', 'HEAD'])
const branch = dir => sh(dir, 'git', ['branch', '--show-current'])
const commit = (dir, file, text = 'x') => { writeFileSync(join(dir, file), text); sh(dir, 'git', ['add', file]); sh(dir, 'git', ['commit', '-qm', `change ${file}`]); return head(dir) }
const marker = dir => join(dir, '.git', 'areteloop', 'participant.json')

// An application, a library it uses (writable), and a third repository registered read-only.
function trio() {
  const repos = [tempRepo(), tempRepo(), tempRepo()]
  const [app, lib, docs] = repos.map(r => r.dir)
  mkdirSync(join(app, '.claude'), { recursive: true })
  writeFileSync(join(app, '.claude', 'areteloop.local.json'), JSON.stringify({
    multiRepo: {
      primary: 'app',
      repositories: [
        { id: 'app', path: '.', visibility: 'private' },
        { id: 'lib', path: lib, access: 'read-write', visibility: 'public' },
        { id: 'docs', path: docs, access: 'read-only', visibility: 'internal' },
      ],
      dependencies: [{ consumer: 'app', provider: 'lib' }],
    },
  }))
  return { app, lib, docs, cleanup: () => repos.forEach(r => r.cleanup()) }
}

// Recorded evidence, as the hook appends it, at times before the run's next attempt.
let clock = 0
function record(root, runId, e) {
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString()
  appendFileSync(join(root, '.git', 'areteloop', 'runs', runId, 'events.jsonl'), JSON.stringify({ at, iteration: 1, ...e }) + '\n')
}
const builder = (repo, headSha, ids, extra = {}) => ({ role: 'builder', phase: 'build', ...extra, output: { status: 'done', completedTaskIds: ids, headSha, commits: [headSha], filesChanged: [], branch: '', worktreePath: '', notes: '', blockers: [], repo } })
const twoTasks = plan({ tasks: [{ ...task('T1', ['a.txt']), repo: 'lib' }, { ...task('T2', ['b.txt'], ['T1']), repo: 'app' }] })
const appReport = (runId, headSha) => ({ run: { runId, phase: 'build', iteration: 1 }, status: 'done', completedTaskIds: ['T2'], headSha, commits: [headSha], filesChanged: ['c.txt'], branch: '', worktreePath: '', notes: '', blockers: [], repo: 'app' })

// A run that built T1 in the library and T2 in the application, then was stopped.
function builtAndStopped(t) {
  const a = prepare({ phase: 'all', requirement: 'Use the library' }, t.app)
  record(t.app, a.runId, { role: 'definer', phase: 'define', output: spec() })
  record(t.app, a.runId, { role: 'planner', phase: 'plan', output: twoTasks })
  const lib = commit(t.lib, 'a.txt')
  record(t.app, a.runId, builder('lib', lib, ['T1']))
  const app = commit(t.app, 'b.txt')
  record(t.app, a.runId, builder('app', app, ['T2']))
  stop(a.runId, t.app)
  return { runId: a.runId, lib, app, base: a.repo.baseSha, libBase: a.repos.find(r => r.id === 'lib').baseSha }
}

test('commits made on a run branch while the run was stopped are kept, reported, and do not block the next builder', () => {
  const t = trio()
  try {
    const r = builtAndStopped(t)
    const theirs = commit(t.lib, 'theirs.txt')
    assert.match(status(r.runId, t.app), /Changed in the repositories since the run last worked in them[^\n]*:\n  - Repository "lib": its run branch areteloop\/\S+ has 1 commit\(s\) after \w+ that the run did not make\./)
    // A warning about the configuration does not replace what the resume has to say.
    writeFileSync(join(t.app, '.claude', 'areteloop.json'), JSON.stringify({ notifyCommand: 'true' }))
    const resumed = prepare(parseUserArgs('resume', ''), t.app)
    assert.match(resumed.warnings.join('\n'), /Repository "lib": its run branch areteloop\/\S+ has 1 commit\(s\) after .* They are kept, and tested, reviewed and judged with the run's own changes\./)
    assert.match(resumed.warnings.join('\n'), /notifyCommand is ignored here/)
    assert.deepEqual(resumed.completedTaskIds, ['T1', 'T2'], 'nothing was lost')
    assert.equal(resumed.repos.find(x => x.id === 'lib').headSha, theirs, 'the run continues from the branch as it is')
    assert.equal(head(t.lib), theirs, 'nothing was reverted')

    // The application's next builder is judged against where the library is now, not where the
    // run's last builder left it: before M5 every builder's report was refused from here on.
    const next = commit(t.app, 'c.txt')
    assert.equal(reason(output('builder', appReport(r.runId, next), t.app)), '')
    // Later changes are still caught.
    commit(t.lib, 'stray.txt')
    assert.match(reason(output('builder', appReport(r.runId, next), t.app)), /- lib .*HEAD moved from/)
  } finally { t.cleanup() }
})

test('a run branch reset outside the run loses only the work whose commits are gone', () => {
  const t = trio()
  try {
    const r = builtAndStopped(t)
    sh(t.lib, 'git', ['reset', '-q', '--hard', r.libBase])
    const before = status(r.runId, t.app)
    assert.match(before, /Repository "lib": its run branch \S+ no longer contains \w+, where the run left it \(reset or rewritten outside the run\), and is now at \w+\. Nothing was restored\./)
    assert.match(before, /Task\(s\) T1 were done before, but their commits are gone, so they are built again\./)
    const resumed = prepare(parseUserArgs('resume', ''), t.app)
    assert.deepEqual(resumed.completedTaskIds, ['T2'], 'the application\'s task stays done')
    assert.match(resumed.warnings.join('\n'), /Task\(s\) T1 were done before/)
    assert.equal(head(t.lib), r.libBase, 'the lost commit is not restored')
    assert.ok(resumed.plan && resumed.spec, 'the specification and plan stay')

    // The run's next builders work from the reset branch.
    const next = commit(t.app, 'c.txt')
    assert.equal(reason(output('builder', appReport(r.runId, next), t.app)), '')
    // The rewound commit stays lost on the next resume too.
    stop(r.runId, t.app)
    assert.deepEqual(prepare(parseUserArgs('resume', ''), t.app).completedTaskIds, ['T2'])
  } finally { t.cleanup() }
})

// M1 changes the library, M2 only the application.
test('a roadmap builds again the first passed milestone that lost commits, and every milestone after it', () => {
  for (const [what, reset, passed, lost] of [
    ['the application', t => sh(t.app, 'git', ['reset', '-q', '--hard', 'HEAD~1']), ['M1'], 'M2'],
    ['the library', (t, r) => sh(t.lib, 'git', ['reset', '-q', '--hard', r.libBase]), [], 'M1, M2'],
  ]) {
    const t = trio()
    try {
      const a = prepare({ phase: 'roadmap', requirement: 'Build it in steps', auto: true }, t.app)
      const m = (id, repos) => ({ id, title: id, goal: id, scope: [id], acceptanceOutline: [id], userOutcome: '', dependsOn: [], checksRiskiestAssumption: false, checkpoint: { needed: false, showUser: '', question: '' }, repos })
      record(t.app, a.runId, { role: 'roadmapper', phase: 'roadmap', output: { summary: '', milestones: [m('M1', ['lib']), m('M2', ['app']), m('M3', ['app'])], questions: [], riskiestAssumption: { statement: '', why: '', cheapCheck: '' }, qualityDependent: false, openEnded: false, problems: [] } })
      const passedM = id => record(t.app, a.runId, { role: 'recorder', phase: 'milestone', milestone: id, output: { result: { milestone: id, gatePassed: true, terminationReason: 'quality_gate_passed', requiredChecks: [{ name: `${id} tests`, command: 'npm test', kind: 'test', required: true }] } } })
      for (const id of ['M1', 'M2']) {
        record(t.app, a.runId, { role: 'definer', phase: 'define', milestone: id, output: spec() })
        record(t.app, a.runId, { role: 'planner', phase: 'plan', milestone: id, output: twoTasks })
      }
      record(t.app, a.runId, builder('lib', commit(t.lib, 'm1.txt'), ['T1'], { milestone: 'M1' }))
      const m1Test = { headSha: head(t.app), heads: { lib: head(t.lib) }, checks: [], workingTreeClean: true, notes: '' }
      record(t.app, a.runId, { role: 'tester', phase: 'test', milestone: 'M1', output: m1Test })
      passedM('M1')
      record(t.app, a.runId, builder('app', commit(t.app, 'm2.txt'), ['T2'], { milestone: 'M2' }))
      record(t.app, a.runId, { role: 'tester', phase: 'test', iteration: 3, milestone: 'M2', output: { headSha: head(t.app), heads: { lib: head(t.lib) }, checks: [], workingTreeClean: true, notes: '' } })
      passedM('M2')
      stop(a.runId, t.app)
      const r = { libBase: a.repos.find(x => x.id === 'lib').baseSha }
      assert.match(status(a.runId, t.app), /M1 +passed +M1 \(in lib\)/, 'status names each milestone\'s repositories')
      reset(t, r)
      assert.match(status(a.runId, t.app), new RegExp(`Milestone\\(s\\) ${lost} passed before, but not all of their commits are on the run branches any more, so they are built and verified again\\.`), what)
      const resumed = prepare(parseUserArgs('resume', ''), t.app)
      assert.deepEqual(resumed.passedMilestones.map(x => x.id), passed, what)
      assert.deepEqual(resumed.carriedChecks.map(c => c.name), passed.map(id => `${id} tests`), 'only passed milestones carry their checks')
      assert.equal(resumed.resumeMilestone && resumed.resumeMilestone.id, passed.length ? 'M2' : 'M1')
      assert.equal(resumed.resumeMilestone.iterationsUsed, undefined, 'a milestone built again gets its whole iteration budget')
      assert.deepEqual(resumed.resumeMilestone.completedTaskIds, [], `${what}: the milestone's own task lost its commit too`)
      // The last test pass offered for reuse is the last intact milestone's, with every repository's HEAD.
      assert.deepEqual(resumed.priorTest && { headSha: resumed.priorTest.headSha, heads: resumed.priorTest.heads }, passed.length ? { headSha: m1Test.headSha, heads: m1Test.heads } : undefined, what)
    } finally { t.cleanup() }
  }
})

test('status lists what stops a resume, and resume refuses it with the same words', () => {
  const t = trio()
  try {
    const r = builtAndStopped(t)
    const blocked = (why, re) => {
      const text = status(r.runId, t.app)
      assert.match(text, new RegExp(`Before /areteloop:resume can continue:\\n  - ${re.source}`), why)
      assert.deepEqual(statusData(r.runId, t.app).recovery.notes, [], 'nothing else is promised while a resume cannot happen')
      assert.match(text, /Next steps:\n  - Resolve what is listed under "Before \/areteloop:resume can continue", then run \/areteloop:resume to continue from the recorded evidence\. Nothing on the run branches was changed or deleted\./)
      assert.throws(() => prepare(parseUserArgs('resume', ''), t.app), re, why)
    }
    // Uncommitted changes on the library's run branch: every other builder would be refused for them.
    writeFileSync(join(t.lib, 'wip.txt'), 'x')
    blocked('uncommitted work', /Repository "lib" has uncommitted changes on its run branch \(.*\)\. areteloop never overwrites them: commit them there to make them part of the run, or stash them\./)
    assert.ok(existsSync(join(t.lib, 'wip.txt')), 'the user\'s work is untouched')
    rmSync(join(t.lib, 'wip.txt'))

    // The application's own run branch is gone.
    sh(t.app, 'git', ['switch', '-q', 'main'])
    sh(t.app, 'git', ['branch', '-q', '-D', `areteloop/${r.runId}`])
    blocked('the primary branch', /Repository "app" no longer has the run branch areteloop\/\S+ \(.*\)\. Restore it, or start a new run\./)
    sh(t.app, 'git', ['branch', '-q', `areteloop/${r.runId}`, r.app])

    // The library is gone.
    sh(t.lib, 'git', ['switch', '-q', 'main'])
    const moved = `${t.lib}-moved`
    sh(t.app, 'mv', [t.lib, moved])
    try { blocked('a missing repository', /Repository "lib" is no longer at .*\. Put it back, or start a new run/) } finally { sh(t.app, 'mv', [moved, t.lib]) }

    // Nothing in the way, and the read-only repository moved meanwhile.
    const docs = commit(t.docs, 'new.txt')
    assert.equal(statusData(r.runId, t.app).recovery.problems.length, 0)
    const resumed = prepare(parseUserArgs('resume', ''), t.app)
    assert.match(resumed.warnings.join('\n'), new RegExp(`Repository "docs" \\(read-only\\) moved since the run started \\(\\w+ -> ${docs.slice(0, 10)}\\); agents read it as it is now\\.`))
    assert.equal(branch(t.lib), `areteloop/${r.runId}`)
    assert.equal(statusData(r.runId, t.app).recovery, undefined, 'a running run lists no recovery')
  } finally { t.cleanup() }
})

test('stopping or ending a run releases its repositories and keeps their commits; a stale marker is replaced on resume', () => {
  const t = trio()
  try {
    const r = builtAndStopped(t)
    assert.equal(existsSync(marker(t.lib)), false, 'stop removed the marker naming the run')
    assert.equal(sh(t.lib, 'git', ['rev-parse', `areteloop/${r.runId}`]), r.lib, 'the run branch and its commit stay')
    // A marker left by a run that never released it (for example one that ended before 0.12).
    writeJSON(marker(t.lib), { runId: '20260101-000000-dead', coordinator: t.app, at: '2026-01-01T00:00:00.000Z' })
    const resumed = prepare(parseUserArgs('resume', ''), t.app)
    assert.match(resumed.warnings.join('\n'), /Repository "lib" was still marked by run 20260101-000000-dead, which is no longer running; it belongs to this run again\./)
    assert.equal(JSON.parse(readFileSync(marker(t.lib), 'utf8')).runId, r.runId)
    const result = { status: 'ready', terminationReason: 'quality_gate_passed', detail: '', shipped: false, gatePassed: true, phase: 'all', iterations: 1, agentCalls: 5, head: r.app, unresolved: [], preexistingFailures: [], nextSteps: [], summary: {} }
    assert.equal(finalizeRun(t.app, r.runId, result), true)
    assert.equal(existsSync(marker(t.lib)), false, 'the end of the run releases it too')
    // A marker naming another run is never removed.
    prepare({ phase: 'review' }, t.app)
    assert.equal(JSON.parse(readFileSync(marker(t.lib), 'utf8')).runId, r.runId)
    writeJSON(marker(t.lib), { runId: '20260101-000000-beef', coordinator: t.app, at: '2026-01-01T00:00:00.000Z' })
    assert.match(stop(r.runId, t.app), /is marked stopped/)
    assert.equal(JSON.parse(readFileSync(marker(t.lib), 'utf8')).runId, '20260101-000000-beef')
  } finally { t.cleanup() }
})

test('status says per repository whether the latest test pass ran with its run branch as it is now', () => {
  const t = trio()
  try {
    const r = builtAndStopped(t)
    record(t.app, r.runId, { role: 'tester', phase: 'test', output: { headSha: r.app, heads: { lib: r.lib }, checks: [], workingTreeClean: true, notes: '' } })
    let text = status(r.runId, t.app)
    assert.match(text, new RegExp(`lib at .*: branch areteloop/\\S+, 1 commit\\(s\\) since \\w+; tested at its current HEAD ${r.lib.slice(0, 10)}`))
    assert.match(text, new RegExp(`  app \\(primary\\); tested at its current HEAD ${r.app.slice(0, 10)}`))
    const now = commit(t.lib, 'later.txt')
    text = status(r.runId, t.app)
    assert.match(text, new RegExp(`lib at .*; last tested at ${r.lib.slice(0, 10)}, now at ${now.slice(0, 10)}`))
    const lib = JSON.parse(status(r.runId, t.app, { asJson: true })).repos.find(x => x.id === 'lib')
    assert.deepEqual([lib.branchHead, lib.testedHead, lib.tested, lib.recordedHead, lib.moved], [now, r.lib, false, r.lib, 'ahead'])
  } finally { t.cleanup() }
})

test('with only read-only repositories registered, the primary\'s lost commits count the same way, the simplifier\'s too', () => {
  const app = tempRepo()
  const docs = tempRepo()
  try {
    mkdirSync(join(app.dir, '.claude'), { recursive: true })
    writeFileSync(join(app.dir, '.claude', 'areteloop.local.json'), JSON.stringify({ multiRepo: { repositories: [{ id: 'app', path: '.' }, { id: 'docs', path: docs.dir }] } }))
    const a = prepare({ phase: 'all', requirement: 'Document the flag' }, app.dir)
    record(app.dir, a.runId, { role: 'definer', phase: 'define', output: spec() })
    record(app.dir, a.runId, { role: 'planner', phase: 'plan', output: plan({ tasks: [task('T1', ['a.txt'])] }) })
    const built = commit(app.dir, 'a.txt')
    // Without other writable repositories, a builder does not name its repository.
    record(app.dir, a.runId, { role: 'builder', phase: 'build', output: { status: 'done', completedTaskIds: ['T1'], headSha: built, commits: [built], filesChanged: ['a.txt'], branch: '', worktreePath: '', notes: '' } })
    record(app.dir, a.runId, { role: 'simplifier', phase: 'simplify', output: { changed: true, commitSha: commit(app.dir, 'simpler.txt'), filesChanged: ['simpler.txt'], rationale: '' } })
    stop(a.runId, app.dir)
    let resumed = prepare(parseUserArgs('resume', ''), app.dir)
    assert.deepEqual([resumed.completedTaskIds, resumed.simplifyDone, resumed.warnings], [['T1'], true, undefined])
    stop(a.runId, app.dir)
    sh(app.dir, 'git', ['reset', '-q', '--hard', 'HEAD~1'])
    resumed = prepare(parseUserArgs('resume', ''), app.dir)
    assert.deepEqual([resumed.completedTaskIds, resumed.simplifyDone], [['T1'], undefined], 'only the simplification is done again')
    assert.match(resumed.warnings.join('\n'), /Repository "app": its run branch \S+ no longer contains/)
  } finally { app.cleanup(); docs.cleanup() }
})

test('a single-repository run resumes exactly as before, whatever happened to its branch', () => {
  const repo = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'Add a flag' }, repo.dir)
    record(repo.dir, a.runId, { role: 'definer', phase: 'define', output: spec() })
    record(repo.dir, a.runId, { role: 'planner', phase: 'plan', output: plan({ tasks: [task('T1', ['a.txt'])] }) })
    const built = commit(repo.dir, 'a.txt')
    record(repo.dir, a.runId, { role: 'builder', phase: 'build', output: { status: 'done', completedTaskIds: ['T1'], headSha: built, commits: [built], filesChanged: ['a.txt'], branch: '', worktreePath: '', notes: '' } })
    stop(a.runId, repo.dir)
    sh(repo.dir, 'git', ['reset', '-q', '--hard', 'HEAD~1'])
    assert.equal(statusData(a.runId, repo.dir).recovery, undefined)
    const resumed = prepare(parseUserArgs('resume', ''), repo.dir)
    assert.deepEqual(resumed.completedTaskIds, ['T1'])
    assert.equal(resumed.warnings, undefined)
    assert.equal(JSON.parse(readFileSync(join(repo.dir, '.git', 'areteloop', 'runs', a.runId, 'run.json'), 'utf8')).revalidated, undefined)
  } finally { repo.cleanup() }
})

function writeJSON(path, value) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}
