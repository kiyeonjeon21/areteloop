// Writable repositories other than the primary (M3): a run branch in each, builders one repository
// at a time, the guard's limits, the hook's checks after each builder, and the gate.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepare, parseUserArgs, stop, status, statusData } from '../plugin/scripts/state.mjs'
import { decide, screenOutput } from '../plugin/scripts/hook.mjs'
import { runLoop, runRoadmap, baseArgs, happy, plan, task, spec, testOut, check, built, verdict, sha, BASE, finding, reviewOut } from './harness.mjs'
import { tempRepo, sh } from './helpers.mjs'

const CONFIG_HOME = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
writeFileSync(join(CONFIG_HOME, 'areteloop.json'), '{"keepAwake": false}\n')
process.on('exit', () => rmSync(CONFIG_HOME, { recursive: true, force: true }))
process.env.CLAUDE_CONFIG_DIR = CONFIG_HOME

const bash = (role, command, cwd) => decide({ agent_type: `areteloop:${role}`, tool_name: 'Bash', tool_input: { command }, cwd })
const write = (role, file_path, cwd) => decide({ agent_type: `areteloop:${role}`, tool_name: 'Write', tool_input: { file_path }, cwd })
const denied = d => !!d && d.hookSpecificOutput.permissionDecision === 'deny'
const reason = d => (d ? d.hookSpecificOutput.permissionDecisionReason : '')
const output = (role, out, cwd) => screenOutput({ agent_type: `areteloop:${role}`, tool_name: 'StructuredOutput', tool_input: out, cwd })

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
const branch = dir => sh(dir, 'git', ['branch', '--show-current'])
const branches = dir => sh(dir, 'git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
const commit = (dir, file, text = 'x') => { writeFileSync(join(dir, file), text); sh(dir, 'git', ['add', file]); sh(dir, 'git', ['commit', '-qm', `change ${file}`]); return sh(dir, 'git', ['rev-parse', 'HEAD']) }

// ---------------------------------------------------------------------------
// State: branches in every writable repository, or none
// ---------------------------------------------------------------------------

test('a run branches every writable repository, marks it, and passes its branch, base and HEAD on', () => {
  const t = trio()
  try {
    const libBase = sh(t.lib, 'git', ['rev-parse', 'HEAD'])
    const docsBefore = [sh(t.docs, 'git', ['rev-parse', 'HEAD']), branches(t.docs)]
    const args = prepare({ phase: 'all', requirement: 'Use the library' }, t.app)
    const name = `areteloop/${args.runId}`
    assert.equal(branch(t.app), name)
    assert.equal(branch(t.lib), name)
    assert.deepEqual([sh(t.docs, 'git', ['rev-parse', 'HEAD']), branches(t.docs)], docsBefore, 'a read-only repository gets no branch')
    assert.equal(existsSync(join(t.docs, '.git', 'areteloop')), false)
    const lib = args.repos.find(r => r.id === 'lib')
    assert.deepEqual(lib, { id: 'lib', root: t.lib, primary: false, access: 'read-write', visibility: 'public', runBranch: name, baseSha: libBase, baseBranch: 'main', headSha: libBase })
    assert.deepEqual(Object.keys(args.repos.find(r => r.id === 'docs')).sort(), ['access', 'id', 'primary', 'root', 'visibility'])
    const marker = JSON.parse(readFileSync(join(t.lib, '.git', 'areteloop', 'participant.json'), 'utf8'))
    assert.deepEqual([marker.runId, marker.coordinator], [args.runId, t.app])
    assert.equal(sh(t.lib, 'git', ['status', '--porcelain', '--untracked-files=all']), '', 'nothing of the run is in the library\'s working tree')
    assert.match(status(args.runId, t.app), new RegExp(`lib at ${t.lib}: branch ${name}, 0 commit\\(s\\) since`))
    commit(t.lib, 'b.txt')
    assert.equal(statusData(args.runId, t.app).repos.find(r => r.id === 'lib').commits, 1)
  } finally { t.cleanup() }
})

test('a writable repository that is not ready stops the run before any repository changes', () => {
  const cases = [
    ['uncommitted changes', t => writeFileSync(join(t.lib, 'wip.txt'), 'x'), /Repository "lib" has uncommitted changes/],
    ['a detached HEAD', t => sh(t.lib, 'git', ['switch', '-q', '--detach', 'HEAD']), /Repository "lib" is on a detached HEAD/],
    ['its own running run', t => { prepare({ phase: 'all', requirement: 'Something in lib' }, t.lib); sh(t.lib, 'git', ['switch', '-q', 'main']) }, /Repository "lib" is part of its own run/],
  ]
  for (const [what, setUp, why] of cases) {
    const t = trio()
    try {
      setUp(t)
      const before = [branches(t.app), branches(t.lib), branch(t.lib)]
      assert.throws(() => prepare({ phase: 'all', requirement: 'Use the library' }, t.app), why, what)
      assert.deepEqual([branches(t.app), branches(t.lib), branch(t.lib)], before, what)
      assert.equal(branch(t.app), 'main', what)
      assert.equal(existsSync(join(t.app, '.git', 'areteloop', 'current')), false, what)
    } finally { t.cleanup() }
  }
})

test('when a branch cannot be made in one repository, the ones already made are undone', () => {
  const t = trio()
  try {
    // A branch named "areteloop" keeps git from creating areteloop/<run id> in the library.
    sh(t.lib, 'git', ['branch', 'areteloop'])
    const before = [branches(t.app), branches(t.lib)]
    assert.throws(() => prepare({ phase: 'all', requirement: 'Use the library' }, t.app), /could not be created in every repository, so none was kept/)
    assert.deepEqual([branches(t.app), branches(t.lib)], before)
    assert.deepEqual([branch(t.app), branch(t.lib)], ['main', 'main'])
    assert.equal(existsSync(join(t.lib, '.git', 'areteloop', 'participant.json')), false)
    assert.equal(existsSync(join(t.app, '.git', 'areteloop', 'current')), false)
  } finally { t.cleanup() }
})

test('a repository belongs to one running run at a time; stopping the run releases it, and resume takes it back', () => {
  const t = trio()
  const other = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'Use the library' }, t.app)
    sh(t.lib, 'git', ['switch', '-q', 'main'])
    mkdirSync(join(other.dir, '.claude'), { recursive: true })
    writeFileSync(join(other.dir, '.claude', 'areteloop.local.json'), JSON.stringify({ multiRepo: { repositories: [{ id: 'web', path: '.' }, { id: 'lib', path: t.lib, access: 'read-write' }] } }))
    assert.throws(() => prepare({ phase: 'all', requirement: 'Also use it' }, other.dir), new RegExp(`Repository "lib" is part of run ${a.runId} of ${t.app}`))
    assert.equal(branch(other.dir), 'main')

    stop(a.runId, t.app)
    const b = prepare({ phase: 'all', requirement: 'Also use it' }, other.dir)
    assert.equal(branch(t.lib), `areteloop/${b.runId}`)
    stop(b.runId, other.dir)
    sh(t.lib, 'git', ['switch', '-q', 'main'])

    // Resume switches the library back to this run's branch and marks it again.
    const resumed = prepare(parseUserArgs('resume', ''), t.app)
    assert.equal(resumed.runId, a.runId)
    assert.equal(branch(t.lib), `areteloop/${a.runId}`)
    assert.equal(JSON.parse(readFileSync(join(t.lib, '.git', 'areteloop', 'participant.json'), 'utf8')).runId, a.runId)

    // ... but not over uncommitted work, and not without its branch.
    stop(a.runId, t.app)
    sh(t.lib, 'git', ['switch', '-q', 'main'])
    writeFileSync(join(t.lib, 'wip.txt'), 'x')
    assert.throws(() => prepare(parseUserArgs('resume', ''), t.app), /has uncommitted changes .* cannot switch it back/)
    rmSync(join(t.lib, 'wip.txt'))
    sh(t.lib, 'git', ['branch', '-D', `areteloop/${a.runId}`])
    assert.throws(() => prepare(parseUserArgs('resume', ''), t.app), /no longer has the run branch/)
  } finally { t.cleanup(); other.cleanup() }
})

test('a later phase on the run branch takes each writable repository back to its run branch', () => {
  const t = trio()
  try {
    const args = prepare({ phase: 'all', requirement: 'Use the library' }, t.app)
    sh(t.lib, 'git', ['switch', '-q', 'main'])
    prepare({ phase: 'review' }, t.app)
    assert.equal(branch(t.lib), `areteloop/${args.runId}`)
  } finally { t.cleanup() }
})

test('a plan-only run branches every writable repository when it is built', () => {
  const t = trio()
  try {
    const planned = prepare({ phase: 'plan', requirement: 'Use the library' }, t.app)
    assert.deepEqual([branch(t.app), branch(t.lib)], ['main', 'main'])
    assert.equal(planned.repos.find(r => r.id === 'lib').runBranch, undefined)
    writeFileSync(join(t.app, '.git', 'areteloop', 'runs', planned.runId, 'events.jsonl'), JSON.stringify({ role: 'planner', phase: 'plan', iteration: 1, output: { tasks: [] } }) + '\n')
    const build = prepare({ phase: 'build' }, t.app)
    assert.deepEqual([branch(t.app), branch(t.lib)], [`areteloop/${planned.runId}`, `areteloop/${planned.runId}`])
    assert.equal(build.repos.find(r => r.id === 'lib').runBranch, `areteloop/${planned.runId}`)
  } finally { t.cleanup() }
})

// ---------------------------------------------------------------------------
// Guard and hook
// ---------------------------------------------------------------------------

test('agents change the writable repositories only on their run branches, and never a read-only or unregistered one', () => {
  const t = trio()
  const stranger = tempRepo()
  try {
    prepare({ phase: 'all', requirement: 'Use the library' }, t.app)
    for (const c of [
      `git -C ${t.lib} add src/a.js && git -C ${t.lib} commit -m "feat: a"`, `git -C ${t.lib} commit -am x`, `git -C ${t.lib} status`,
      `cd ${t.lib} && npm test`, 'git add a.txt && git commit -m x', 'git -C src commit -m x',
    ]) assert.equal(bash('builder', c, t.app), null, c)
    assert.equal(write('builder', join(t.lib, 'src', 'a.js'), t.app), null)
    for (const c of [`git -C ${t.docs} commit -am x`, `git -C ${stranger.dir} commit -am x`, `cd ${t.docs} && git add . && git commit -m x`, `git -C ${t.docs} add a.txt`]) {
      assert.ok(denied(bash('builder', c, t.app)), c)
    }
    assert.ok(denied(write('builder', join(t.docs, 'a.md'), t.app)))
    assert.ok(denied(write('builder', join(stranger.dir, 'a.md'), t.app)))
    assert.ok(denied(bash('tester', `git -C ${t.lib} commit -am x`, t.app)), 'read-only roles stay read-only there')
    assert.ok(denied(bash('builder', `git -C ${t.lib} --git-dir=${t.lib}/.git commit -am x`, t.app)))

    // Only that repository's run branch: not its base branch, not a worktree branch.
    sh(t.lib, 'git', ['switch', '-q', 'main'])
    assert.match(reason(bash('builder', `git -C ${t.lib} commit -am x`, t.app)), /commits in repository "lib" go only on its run branch areteloop\/.*, not on main/)
    sh(t.lib, 'git', ['switch', '-q', '-c', 'worktree-wf_1-1'])
    assert.ok(denied(bash('builder', `git -C ${t.lib} commit -am x`, t.app)))
  } finally { t.cleanup(); stranger.cleanup() }
})

test('the attribution exception and the commit message checks apply in the repository git -C names', () => {
  const t = trio()
  try {
    const args = prepare({ phase: 'all', requirement: 'Use the library' }, t.app)
    writeFileSync(join(t.lib, 'a.txt'), 'x')
    sh(t.lib, 'git', ['add', 'a.txt'])
    sh(t.lib, 'git', ['commit', '-qm', 'feat: a\n\nCo-Authored-By: Claude <noreply@anthropic.com>'])
    assert.equal(bash('builder', `git -C ${t.lib} commit --amend -m "feat: a"`, t.app), null, 'removing the line from the library\'s newest commit')
    assert.ok(denied(bash('builder', 'git commit --amend -m "feat: a"', t.app)), 'the application\'s newest commit has no such line')
    writeFileSync(join(t.lib, 'msg.txt'), 'feat: b\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n')
    assert.ok(denied(bash('builder', `git -C ${t.lib} commit -F msg.txt`, t.app)), 'a message file is read where git -C runs')
    assert.ok(args.runId)
  } finally { t.cleanup() }
})

test('a builder\'s report is checked in its own repository, and refused when another writable repository changed', () => {
  const t = trio()
  try {
    const args = prepare({ phase: 'all', requirement: 'Use the library' }, t.app)
    const stamp = { runId: args.runId, phase: 'build', iteration: 1 }
    const libHead = commit(t.lib, 'a.txt')
    const report = over => ({ run: stamp, status: 'done', completedTaskIds: ['T1'], headSha: libHead, commits: [libHead], filesChanged: ['a.txt'], branch: '', worktreePath: '', notes: '', blockers: [], repo: 'lib', ...over })
    assert.equal(output('builder', report(), t.app), null)
    assert.match(reason(output('builder', report({ headSha: args.repo.baseSha }), t.app)), new RegExp(`headSha must be the HEAD of your working directory, ${libHead}`))
    assert.match(reason(output('builder', report({ repo: undefined }), t.app)), /reports the repository it worked in/)
    assert.match(reason(output('builder', report({ repo: 'docs' }), t.app)), /repository "docs" is not one this run may change/)

    // The application changed while the builder worked in the library: committed or not.
    writeFileSync(join(t.app, 'stray.txt'), 'x')
    assert.match(reason(output('builder', report(), t.app)), /other repositories of the run changed:\n- app .*uncommitted changes in stray\.txt/)
    sh(t.app, 'git', ['add', 'stray.txt'])
    sh(t.app, 'git', ['commit', '-qm', 'stray'])
    assert.match(reason(output('builder', report(), t.app)), /- app .*HEAD moved from/)
    sh(t.app, 'git', ['reset', '-q', '--hard', 'HEAD~1'])
    assert.equal(output('builder', report(), t.app), null)

    // A builder of the application leaves the library as the library's builder reported it.
    const appHead = commit(t.app, 'b.txt')
    const appReport = { ...report({ repo: 'app', headSha: appHead, commits: [appHead] }) }
    assert.match(reason(output('builder', appReport, t.app)), /- lib .*HEAD moved from/, 'no builder reported the library\'s new HEAD yet')
    writeFileSync(join(t.app, '.git', 'areteloop', 'runs', args.runId, 'events.jsonl'), JSON.stringify({ role: 'builder', output: { repo: 'lib', headSha: libHead } }) + '\n')
    assert.equal(output('builder', appReport, t.app), null)
  } finally { t.cleanup() }
})

test('a test report names each writable repository\'s real HEAD and its real state', () => {
  const t = trio()
  try {
    const args = prepare({ phase: 'all', requirement: 'Use the library' }, t.app)
    const libHead = sh(t.lib, 'git', ['rev-parse', 'HEAD'])
    const report = over => ({ run: { runId: args.runId, phase: 'test', iteration: 1 }, headSha: args.repo.baseSha, checks: [], workingTreeClean: true, notes: '', heads: { lib: libHead }, ...over })
    assert.equal(output('tester', report(), t.app), null)
    assert.match(reason(output('tester', report({ heads: { lib: sha(4) } }), t.app)), new RegExp(`heads\\.lib must be the HEAD of ${t.lib}`))
    writeFileSync(join(t.lib, 'wip.txt'), 'x')
    assert.match(reason(output('tester', report(), t.app)), /repository lib has uncommitted changes \(wip\.txt\)/)
    assert.equal(output('tester', report({ workingTreeClean: false }), t.app), null)
  } finally { t.cleanup() }
})

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

const LIB = '/work/lib'
const REPOS = [
  { id: 'app', root: '/tmp/repo', primary: true, access: 'read-write', visibility: 'private' },
  { id: 'lib', root: LIB, primary: false, access: 'read-write', visibility: 'public', runBranch: 'areteloop/20261129-120000-ab12', baseSha: 'b'.repeat(40), baseBranch: 'main', headSha: 'b'.repeat(40) },
  { id: 'docs', root: '/work/docs', primary: false, access: 'read-only', visibility: 'internal' },
]
const twoRepoPlan = (over = {}) => plan({
  tasks: [{ ...task('T1', ['src/slug.js']), repo: 'lib' }, { ...task('T2', ['src/main.js'], ['T1']), repo: 'app' }],
  checks: [
    { name: 'lib tests', command: `cd ${LIB} && npm test`, kind: 'test', required: true },
    { name: 'test', command: 'npm test', kind: 'test', required: true },
  ],
  ...over,
})
const tested = (libHead, over = {}) => testOut([check('lib tests'), check('test')], { heads: { lib: libHead }, ...over })
const libBuilt = head => built(['T1'], head, { repo: 'lib', filesChanged: ['src/slug.js'] })
const appBuilt = head => built(['T2'], head, { repo: 'app' })
const byRepo = ({ opts }) => (opts.schema.properties.repo.const === 'lib' ? libBuilt(sha(3)) : appBuilt(sha(4)))

test('a run builds each repository with its own builder, providers first, and passes once every changed repository is tested', async () => {
  const { result, calls } = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), happy({
    planner: twoRepoPlan(), builder: byRepo, tester: tested(sha(3)), simplifier: () => { throw new Error('the simplifier is not run across several repositories') },
  }))
  assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  const builds = calls.filter(c => c.role === 'builder')
  assert.deepEqual(builds.map(c => c.label), ['build T1 in lib', 'build T2 in app'])
  assert.match(builds[0].prompt, new RegExp(`Implement the tasks in repository "lib" at ${LIB}, on its run branch areteloop/20261129-120000-ab12`))
  assert.match(builds[0].prompt, new RegExp(`git -C ${LIB} commit`))
  assert.match(builds[0].prompt, /never `cd <its path> && git \.\.\.`/)
  assert.match(builds[1].prompt, /Implement the tasks on the run branch .* in the main repository and commit them there\. Report "repo": "app"/)
  assert.deepEqual([result.head, result.heads], [sha(4), { lib: sha(3) }])
  const tester = calls.find(c => c.role === 'tester' && c.label === 'test #1')
  assert.match(tester.prompt, new RegExp(`Also report heads: the HEAD of each other writable repository after the checks .*lib at ${LIB}`))
  for (const role of ['reviewer', 'judge']) assert.match(calls.find(c => c.role === role).prompt, new RegExp(`lib: \`git -C ${LIB} diff ${'b'.repeat(40)}\\.\\.\\.HEAD\``), role)
  assert.match(calls.find(c => c.role === 'shipper').prompt, new RegExp(`lib \\(${LIB}\\): areteloop/20261129-120000-ab12 at ${sha(3)}`))
  assert.ok(result.trace.some(x => x.event === 'simplify_skipped'))
  assert.equal(result.simplify.outcome, 'skipped: several writable repositories')
  assert.ok(!calls.some(c => c.isolation === 'worktree'), 'no worktree lanes across repositories')
  assert.deepEqual(result.nextSteps, [`Review the commits on each repository's run branch and merge them yourself, a repository others use first: lib (${LIB}) areteloop/20261129-120000-ab12; app (/tmp/repo) areteloop/20261129-120000-ab12. Runs with several repositories do not open pull requests.`])
})

test('independent tasks in two repositories still build the repository others use first', async () => {
  const p = twoRepoPlan({ tasks: [{ ...task('T2', ['src/main.js']), repo: 'app' }, { ...task('T1', ['src/slug.js']), repo: 'lib' }] })
  const { calls } = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), happy({ planner: p, builder: byRepo, tester: tested(sha(3)) }))
  assert.deepEqual(calls.filter(c => c.role === 'builder').map(c => c.label), ['build T1 in lib', 'build T2 in app'])
})

test('the gate stays closed while a changed repository is untested at its HEAD, or no check runs in it', async () => {
  const stale = await runLoop(baseArgs({ repos: REPOS, limits: { maxIterations: 1 } }), happy({ planner: twoRepoPlan(), builder: byRepo, tester: tested('b'.repeat(40)) }))
  assert.equal(stale.result.terminationReason, 'max_iterations')
  assert.ok(stale.result.unresolved.some(r => /repository lib at 00000000 was not tested \(the last test pass saw bbbbbbbb\)/.test(r)), stale.result.unresolved.join('\n'))
  assert.ok(!stale.calls.some(c => c.role === 'shipper'))

  // A plan without a check in the library goes back to the planner once, then stops.
  const noLibCheck = twoRepoPlan({ checks: [{ name: 'test', command: 'npm test', kind: 'test', required: true }] })
  const revised = { checks: twoRepoPlan().checks, notes: 'added the library tests' }
  const fixed = await runLoop(baseArgs({ repos: REPOS }), happy({ planner: [noLibCheck, revised], builder: byRepo, tester: tested(sha(3)) }))
  const revise = fixed.calls.find(c => c.label === 'revise checks')
  assert.match(revise.prompt, new RegExp(`The plan changes "lib", but no required check runs there.*\`cd <its path> && <command>\`: lib at ${LIB}`))
  assert.equal(fixed.result.terminationReason, 'quality_gate_passed')
  const never = await runLoop(baseArgs({ repos: REPOS }), happy({ planner: [noLibCheck, { checks: noLibCheck.checks, notes: '' }], builder: byRepo, tester: tested(sha(3)) }))
  assert.equal(never.result.terminationReason, 'no_verification_command')
  assert.match(never.result.detail, /changes lib, but no required check runs there, even after a revision/)
  assert.ok(!never.calls.some(c => c.role === 'builder'))
})

test('an unchanged writable repository needs no check of its own, and a check only names a repository by its exact root', async () => {
  const appOnly = twoRepoPlan({ tasks: [{ ...task('T2', ['src/main.js']), repo: 'app' }], checks: [{ name: 'test', command: 'npm test', kind: 'test', required: true }, { name: 'near', command: `cd ${LIB}rary && npm test`, kind: 'test', required: true }] })
  const { result } = await runLoop(baseArgs({ repos: REPOS }), happy({ planner: appOnly, builder: appBuilt(sha(4)), tester: testOut([check('test'), check('near')], { heads: { lib: 'b'.repeat(40) } }) }))
  assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  const near = await runLoop(baseArgs({ repos: REPOS }), happy({ planner: [twoRepoPlan({ checks: appOnly.checks }), { checks: appOnly.checks, notes: '' }], builder: byRepo }))
  assert.equal(near.result.terminationReason, 'no_verification_command', `${LIB}rary is not ${LIB}`)
})

test('a roadmap passes each writable repository\'s HEAD on to the next milestone', async () => {
  const noCheckpoint = { needed: false, showUser: '', question: '' }
  const ms = id => ({ id, title: id, goal: id, scope: [id], acceptanceOutline: [id], userOutcome: '', dependsOn: id === 'M2' ? ['M1'] : [], checksRiskiestAssumption: false, checkpoint: noCheckpoint })
  const roadmap = { summary: 'two steps', milestones: [ms('M1'), ms('M2')], questions: [], riskiestAssumption: { statement: '', why: '', cheapCheck: '' }, qualityDependent: false, openEnded: false, problems: [] }
  let n = 0
  const r = await runRoadmap({ ...baseArgs({ specPath: 'docs/SPEC.md', repos: REPOS, dependencies: [] }), requirement: undefined, auto: true }, happy({
    roadmapper: roadmap, planner: twoRepoPlan(), builder: ({ opts }) => (opts.schema.properties.repo.const === 'lib' ? libBuilt(sha(10 + ++n)) : appBuilt(sha(20 + n))),
    tester: () => tested(sha(10 + n)),
  }))
  assert.equal(r.result.terminationReason, 'quality_gate_passed', r.result.detail)
  const m2 = r.workflows.find(w => w.args.milestone.id === 'M2')
  assert.equal(m2.args.repos.find(x => x.id === 'lib').headSha, sha(11))
  assert.equal(m2.args.repo.headSha, sha(21))
  assert.match(r.result.nextSteps[0], /Every milestone passed\. Review the commits on each repository's run branch and merge them yourself: app \(\/tmp\/repo\) areteloop\/20261129-120000-ab12; lib \(\/work\/lib\) areteloop\/20261129-120000-ab12\. Runs with several repositories do not open pull requests\./)
})

test('prompts list writable and read-only repositories apart, and say who can make one writable', async () => {
  const { calls } = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), happy({ planner: twoRepoPlan(), builder: byRepo, tester: tested(sha(3)) }))
  const definer = calls.find(c => c.role === 'definer').prompt
  assert.match(definer, /This run changes repository "app" \(private\), at the root above, and the other writable repositories below/)
  assert.match(definer, new RegExp(`- lib: ${LIB} \\(public\\), run branch areteloop/20261129-120000-ab12, base b{40}, current HEAD b{40}`))
  assert.match(definer, /read-only: read their files by absolute path[^\n]*\n- docs: \/work\/docs \(internal\)/)
  assert.match(definer, /Only the user can make a read-only repository writable, in their own \.claude\/areteloop\.local\.json/)
  assert.match(definer, /Repository "lib" is public: never copy the code, names, paths, plans or other content of the private repositories into its files/)
  const judge = calls.find(c => c.role === 'judge').prompt
  assert.match(judge, new RegExp(`- lib: ${LIB} \\(public\\), run branch .*current HEAD ${sha(3)}`), 'prompts carry the repository\'s HEAD as the run moves it')
})

test('every fix goes to the builder of the repository it is in', async () => {
  const fixes = [
    tested('b'.repeat(40)),
    testOut([check('lib tests', 'failed', [{ id: 'slug trims', message: 'no' }]), check('test')], { heads: { lib: sha(3) } }),
    tested(sha(5)),
  ]
  const r = await runLoop(baseArgs({ repos: REPOS }), happy({
    planner: twoRepoPlan(), tester: fixes,
    builder: ({ opts }) => (opts.schema.properties.repo.const === 'lib' ? built(['T1', 'F1.1'], sha(5), { repo: 'lib' }) : appBuilt(sha(4))),
  }))
  assert.equal(r.result.terminationReason, 'quality_gate_passed', r.result.detail)
  assert.deepEqual(r.calls.filter(c => c.role === 'builder').map(c => c.label), ['build T1 in lib', 'build T2 in app', 'build F1.1 in lib #2'])

  // Findings and required fixes name their repository; anything else goes to the primary, which says
  // when the fix belongs elsewhere instead of reaching into it.
  const review = reviewOut([finding('R1', { repo: 'lib', file: 'src/slug.js' })])
  const judged = verdict('FAIL', { requiredFixes: [{ title: 'wire it up', details: 'call slugify', files: ['src/main.js'], repo: 'app' }] })
  const r2 = await runLoop(baseArgs({ repos: REPOS, limits: { maxIterations: 2 } }), happy({
    planner: twoRepoPlan(), tester: tested(sha(3)), builder: byRepo, reviewer: [review, reviewOut()], judge: [judged, verdict('FAIL', { requiredFixes: [], criteria: [{ id: 'AC-1', status: 'unmet', evidence: 'x' }, { id: 'AC-2', status: 'unknown', evidence: '' }] })],
  }))
  const labels = r2.calls.filter(c => c.role === 'builder').map(c => c.label)
  assert.deepEqual(labels.slice(2), ['build F1.1 in lib #2'])
  const reviewer = r2.calls.find(c => c.role === 'reviewer')
  assert.match(reviewer.prompt, /Give each finding the repository it is in \(repo\), with file paths relative to that repository's root/)

  const r3 = await runLoop(baseArgs({ repos: REPOS, limits: { maxIterations: 3 } }), happy({
    planner: twoRepoPlan(), tester: tested(sha(3)), builder: byRepo, judge: [judged, verdict('FAIL', { requiredFixes: [], criteria: [{ id: 'AC-1', status: 'unmet', evidence: 'x' }, { id: 'AC-2', status: 'unknown', evidence: '' }] }), verdict('PASS')],
  }))
  const later = r3.calls.filter(c => c.role === 'builder').slice(2)
  assert.deepEqual(later.map(c => c.label), ['build F1.1 in app #2', 'build F2.1,F2.2 in app #3'])
  assert.match(later[1].prompt, /If this needs a change in another repository of the run, change nothing and report status partial/)
  assert.doesNotMatch(later[0].prompt, /report status partial, naming that repository/)

  // Uncommitted changes: each repository's builder cleans up its own.
  const dirty = await runLoop(baseArgs({ repos: REPOS, limits: { maxIterations: 2 } }), happy({ planner: twoRepoPlan(), builder: byRepo, tester: [tested('b'.repeat(40)), tested(sha(3), { workingTreeClean: false }), tested(sha(3))] }))
  assert.deepEqual(dirty.calls.filter(c => c.role === 'builder').slice(2).map(c => c.label), ['build F1.1-app in app #2', 'build F1.1-lib in lib #2'])
})

test('a broken check reported by another repository\'s builder goes to the planner and keeps that repository\'s HEAD apart', async () => {
  const failing = testOut([check('lib tests', 'failed', [{ id: 'SyntaxError', message: 'missing ) after argument list' }]), check('test')], { heads: { lib: sha(3) } })
  const broken = built([], sha(3), { repo: 'lib', status: 'failed', commits: [], blockers: ['the check is broken'], brokenChecks: [{ name: 'lib tests', why: 'its node -e script does not parse' }] })
  const revised = { checks: twoRepoPlan().checks.map(c => (c.name === 'lib tests' ? { ...c, command: `${c.command} --fixed` } : c)), notes: 'fixed quoting' }
  const r = await runLoop(baseArgs({ repos: REPOS }), happy({
    planner: [twoRepoPlan(), revised], tester: [tested('b'.repeat(40)), failing, tested(sha(3))],
    builder: [libBuilt(sha(3)), appBuilt(sha(4)), broken],
  }))
  assert.equal(r.result.terminationReason, 'quality_gate_passed', r.result.detail)
  assert.deepEqual(r.calls.filter(c => c.role === 'builder' || c.label === 'revise checks').map(c => c.label), ['build T1 in lib', 'build T2 in app', 'build F1.1 in lib #2', 'revise checks'])
  assert.deepEqual([r.result.head, r.result.heads], [sha(4), { lib: sha(3) }])
})

test('the gate refuses a changed repository that no required check runs in, however it came to change', async () => {
  // The plan changes only the application; a review fix then changes the library.
  const appOnly = twoRepoPlan({ tasks: [{ ...task('T2', ['src/main.js']), repo: 'app' }], checks: [{ name: 'test', command: 'npm test', kind: 'test', required: true }] })
  const r = await runLoop(baseArgs({ repos: REPOS, limits: { maxIterations: 2 } }), happy({
    planner: appOnly, builder: byRepo, reviewer: [reviewOut([finding('R1', { repo: 'lib' })]), reviewOut()],
    tester: [testOut([check('test')], { heads: { lib: 'b'.repeat(40) } }), testOut([check('test')], { heads: { lib: 'b'.repeat(40) } }), testOut([check('test')], { heads: { lib: sha(3) } })],
  }))
  assert.ok(r.result.unresolved.includes('repository lib changed, but no required check runs in it'), r.result.unresolved.join('\n'))
  assert.notEqual(r.result.terminationReason, 'quality_gate_passed')
})

test('a milestone reuses the previous test pass as its baseline only when every writable repository is where it was tested', async () => {
  const prior = heads => ({ headSha: sha(5), heads, workingTreeClean: true, checks: twoRepoPlan().checks.map(c => ({ name: c.name, command: c.command, exitCode: 0, status: 'passed', failures: [], durationSeconds: 1 })) })
  const args = heads => baseArgs({ repos: REPOS.map(r => (r.id === 'lib' ? { ...r, headSha: sha(3) } : r)), repo: { ...baseArgs().repo, headSha: sha(5) }, milestone: { id: 'M2', title: 'M2', index: 1, total: 2, last: false }, priorTest: prior(heads) })
  const same = await runLoop(args({ lib: sha(3) }), happy({ planner: twoRepoPlan(), builder: byRepo, tester: tested(sha(3)) }))
  assert.ok(!same.calls.some(c => c.label === 'baseline'))
  const moved = await runLoop(args({ lib: 'b'.repeat(40) }), happy({ planner: twoRepoPlan(), builder: byRepo, tester: tested(sha(3)) }))
  assert.ok(moved.calls.some(c => c.label === 'baseline'))
})
