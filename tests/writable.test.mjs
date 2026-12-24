// Writable repositories other than the primary (M3): a run branch in each, builders one repository
// at a time, the guard's limits, the hook's checks after each builder, and the gate.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { prepare, parseUserArgs, stop, status, statusData, finalizeRun } from '../plugin/scripts/state.mjs'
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
function trio(visibility = {}) {
  const repos = [tempRepo(), tempRepo(), tempRepo()]
  const [app, lib, docs] = repos.map(r => r.dir)
  mkdirSync(join(app, '.claude'), { recursive: true })
  writeFileSync(join(app, '.claude', 'areteloop.local.json'), JSON.stringify({
    multiRepo: {
      primary: 'app',
      repositories: [
        { id: 'app', path: '.', visibility: visibility.app || 'private' },
        { id: 'lib', path: lib, access: 'read-write', visibility: visibility.lib || 'public' },
        { id: 'docs', path: docs, access: 'read-only', visibility: visibility.docs || 'internal' },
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

    // The final report keeps which repositories were verified only against an unmerged branch.
    const note = `app was verified only against lib's unmerged run branch ${name}: merge lib first.`
    const result = { status: 'ready', terminationReason: 'quality_gate_passed', detail: '', shipped: false, gatePassed: true, phase: 'all', iterations: 1, agentCalls: 5, head: sha(4), unresolved: [], preexistingFailures: [], localIntegration: [note], nextSteps: [], summary: {} }
    assert.equal(finalizeRun(t.app, args.runId, result), true)
    assert.match(status(args.runId, t.app), new RegExp(`Verified only locally:\n  - ${note.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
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

test('an attribution line in another writable repository\'s base commit is not the run\'s to remove (#101)', () => {
  const t = trio()
  try {
    // The library's base commit carries the line; the run starts from it.
    writeFileSync(join(t.lib, 'base.txt'), 'x'); sh(t.lib, 'git', ['add', 'base.txt'])
    sh(t.lib, 'git', ['commit', '-qm', 'feat: base\n\nCo-Authored-By: Claude <noreply@anthropic.com>'])
    const libBase = sh(t.lib, 'git', ['rev-parse', 'HEAD'])
    const args = prepare({ phase: 'all', requirement: 'Use the library' }, t.app)
    const stamp = { runId: args.runId, phase: 'build', iteration: 1 }
    const report = over => ({ run: stamp, status: 'done', completedTaskIds: ['T1'], headSha: libBase, commits: [], filesChanged: [], branch: '', worktreePath: '', notes: '', blockers: [], repo: 'lib', ...over })
    assert.equal(output('builder', report(), t.app), null, 'a task that made no commit in the library')
    writeFileSync(join(t.lib, 'a.txt'), 'x'); sh(t.lib, 'git', ['add', 'a.txt'])
    sh(t.lib, 'git', ['commit', '-qm', 'feat: a\n\nCo-Authored-By: Claude <noreply@anthropic.com>'])
    const head = sh(t.lib, 'git', ['rev-parse', 'HEAD'])
    assert.match(reason(output('builder', report({ headSha: head, commits: [head], filesChanged: ['a.txt'] }), t.app)), /has an agent attribution line/, 'a commit the run made')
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

test('a simplifier\'s report is checked in the repository it names, against the HEAD tested there', () => {
  const t = trio()
  try {
    const args = prepare({ phase: 'all', requirement: 'Use the library' }, t.app)
    const events = join(t.app, '.git', 'areteloop', 'runs', args.runId, 'events.jsonl')
    const stamp = { runId: args.runId, phase: 'simplify', iteration: 1 }
    // The library's builder committed a.txt and the tester ran there; then the simplifier changed it.
    const built = commit(t.lib, 'a.txt')
    writeFileSync(events, [
      { role: 'builder', output: { repo: 'lib', headSha: built } },
      { role: 'tester', output: { headSha: args.repo.baseSha, heads: { lib: built } } },
    ].map(e => JSON.stringify(e)).join('\n') + '\n')
    const simplified = commit(t.lib, 'a.txt', 'simpler')
    const report = over => ({ run: stamp, changed: true, commitSha: simplified, filesChanged: ['a.txt'], rationale: 'inline', repo: 'lib', ...over })
    assert.equal(output('simplifier', report(), t.app), null)
    assert.match(reason(output('simplifier', report({ commitSha: args.repo.baseSha }), t.app)), new RegExp(`commitSha must be the HEAD of your working directory, ${simplified}`), 'the library\'s HEAD, not the application\'s')
    assert.match(reason(output('simplifier', report({ filesChanged: [] }), t.app)), new RegExp(`between the tested commit ${built.slice(0, 10)} and HEAD\\. Missing: a\\.txt`))
    assert.match(reason(output('simplifier', report({ repo: undefined }), t.app)), /a builder or simplifier reports the repository it worked in/)
    assert.match(reason(output('simplifier', report({ changed: false, commitSha: '', filesChanged: [], repo: 'docs' }), t.app)), /repository "docs" is not one this run may change/)

    // The application changed while the simplifier worked in the library.
    writeFileSync(join(t.app, 'stray.txt'), 'x')
    assert.match(reason(output('simplifier', report(), t.app)), /other repositories of the run changed:\n- app .*uncommitted changes in stray\.txt/)
    rmSync(join(t.app, 'stray.txt'))

    // A path to the application, committed by the library's simplifier, is refused.
    const local = commit(t.lib, 'package.json', JSON.stringify({ dependencies: { app: `file:${t.app}` } }))
    assert.match(reason(output('simplifier', report({ commitSha: local, filesChanged: ['a.txt', 'package.json'] }), t.app)), /commits in repository "lib" add a path to another repository of the run[\s\S]*package\.json.*points to repository app/)
  } finally { t.cleanup() }
})

test('a commit that adds a path to another repository of the run is refused, wherever the builder worked', () => {
  // All public, so only the path rule applies (names of private repositories: tests/hardening.test.mjs).
  const t = trio({ app: 'public', docs: 'public' })
  try {
    // A path the library already had before the run is the user's, not the run's.
    commit(t.lib, 'deps.toml', `docs = { path = "${relative(t.lib, t.docs)}" }\n`)
    const args = prepare({ phase: 'all', requirement: 'Use the library' }, t.app)
    const stamp = { runId: args.runId, phase: 'build', iteration: 1 }
    const report = (repo, head) => ({ run: stamp, status: 'done', completedTaskIds: ['T1'], headSha: head, commits: [head], filesChanged: [], branch: '', worktreePath: '', notes: '', blockers: [], repo })
    const rel = relative(t.app, t.lib)
    const libReal = realpathSync(t.lib)

    // A local file: dependency in a manifest, relative to the manifest's directory.
    mkdirSync(join(t.app, 'pkg'))
    let head = commit(t.app, 'pkg/package.json', `{ "dependencies": { "lib": "file:../${rel}" } }\n`)
    assert.match(reason(output('builder', report('app', head), t.app)), new RegExp(`commits in repository "app" add a path to another repository of the run.*\n- pkg/package\\.json: .*points to repository lib`, 's'))
    // Removed again in a new commit: the run's net change no longer has it.
    sh(t.app, 'git', ['rm', '-q', 'pkg/package.json'])
    sh(t.app, 'git', ['commit', '-qm', 'drop it'])
    head = sh(t.app, 'git', ['rev-parse', 'HEAD'])
    assert.equal(output('builder', report('app', head), t.app), null)

    // Documentation may mention a sibling checkout by relative path, but not by absolute path; and
    // a read-only repository counts as much as a writable one.
    head = commit(t.app, 'README.md', `Clone the library next to this one, at ${rel} (see its README).\n`)
    assert.equal(output('builder', report('app', head), t.app), null)
    head = commit(t.app, 'NOTES.md', `Built against ${libReal}/src.\n`)
    assert.match(reason(output('builder', report('app', head), t.app)), /NOTES\.md: .*points to repository lib/)
    sh(t.app, 'git', ['rm', '-q', 'NOTES.md'])
    sh(t.app, 'git', ['commit', '-qm', 'drop notes'])
    head = commit(t.app, 'go.mod', `replace example.com/docs => ${relative(t.app, t.docs)}\n`)
    assert.match(reason(output('builder', report('app', head), t.app)), /go\.mod: .*points to repository docs/)
    sh(t.app, 'git', ['rm', '-q', 'go.mod'])
    sh(t.app, 'git', ['commit', '-qm', 'drop go.mod'])

    // In the library, a path back to the application is refused too; a similar name is not a path to it.
    writeFileSync(join(t.app, '.git', 'areteloop', 'runs', args.runId, 'events.jsonl'), JSON.stringify({ role: 'builder', output: { repo: 'app', headSha: sh(t.app, 'git', ['rev-parse', 'HEAD']) } }) + '\n')
    const libHead = commit(t.lib, 'Cargo.toml', `[dependencies]\napp = { path = "${relative(t.lib, t.app)}" }\n`)
    assert.match(reason(output('builder', report('lib', libHead), t.app)), /commits in repository "lib" .*\n- Cargo\.toml: .*points to repository app/s)
    sh(t.lib, 'git', ['rm', '-q', 'Cargo.toml'])
    sh(t.lib, 'git', ['commit', '-qm', 'drop'])
    const fine = commit(t.lib, 'x.js', `const p = '${realpathSync(t.app)}x/other'\nimport a from './a.js'\n`)
    assert.equal(output('builder', report('lib', fine), t.app), null)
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
    { name: 'test', command: 'npm test', kind: 'test', required: true, covers: ['app', 'lib'] },
  ],
  ...over,
})
const tested = (libHead, over = {}) => testOut([check('lib tests'), check('test')], { heads: { lib: libHead }, ...over })
const libBuilt = head => built(['T1'], head, { repo: 'lib', filesChanged: ['src/slug.js'] })
const appBuilt = head => built(['T2'], head, { repo: 'app' })
const byRepo = ({ opts }) => (opts.schema.properties.repo.const === 'lib' ? libBuilt(sha(3)) : appBuilt(sha(4)))

test('a run builds each repository with its own builder, providers first, and passes once every changed repository is tested', async () => {
  const { result, calls } = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), happy({
    planner: twoRepoPlan(), builder: byRepo, tester: tested(sha(3)),
  }))
  assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  const builds = calls.filter(c => c.role === 'builder')
  assert.deepEqual(builds.map(c => c.label), ['build T1 in lib', 'build T2 in app'])
  assert.match(builds[0].prompt, new RegExp(`Implement the tasks in repository "lib" at ${LIB}, on its run branch areteloop/20261129-120000-ab12`))
  assert.match(builds[0].prompt, new RegExp(`git -C ${LIB} commit`))
  assert.match(builds[0].prompt, /never `cd <its path> && git \.\.\.`.*and never a path from a shell variable/)
  assert.match(builds[1].prompt, /Implement the tasks on the run branch .* in the main repository and commit them there\. Report "repo": "app"/)
  assert.deepEqual([result.head, result.heads], [sha(4), { lib: sha(3) }])
  const tester = calls.find(c => c.role === 'tester' && c.label === 'test #1')
  assert.match(tester.prompt, new RegExp(`Also report heads: the HEAD of each other writable repository after the checks .*lib at ${LIB}`))
  for (const role of ['reviewer', 'judge']) assert.match(calls.find(c => c.role === role).prompt, new RegExp(`lib: \`git -C ${LIB} diff ${'b'.repeat(40)}\\.\\.\\.HEAD\``), role)
  assert.match(calls.find(c => c.role === 'shipper').prompt, new RegExp(`lib \\(${LIB}\\): areteloop/20261129-120000-ab12 at ${sha(3)}`))
  // One simplifier per changed repository, a repository others use first, each told where it works.
  const simplifiers = calls.filter(c => c.role === 'simplifier')
  assert.deepEqual(simplifiers.map(c => c.label), ['simplify lib #1', 'simplify app #1'])
  assert.match(simplifiers[0].prompt, new RegExp(`Simplify the changes in repository "lib" at ${LIB} between ${'b'.repeat(40)} and its HEAD`))
  assert.match(simplifiers[0].prompt, new RegExp(`git -C ${LIB} commit`))
  assert.match(simplifiers[1].prompt, new RegExp(`Simplify the changes between ${BASE} and HEAD in the main repository`))
  assert.equal(result.simplify.outcome, 'unchanged')
  assert.deepEqual(result.simplify.repos.map(r => [r.repo, r.outcome]), [['lib', 'unchanged'], ['app', 'unchanged']])
  assert.equal(calls.filter(c => c.role === 'tester').length, 2, 'nothing changed, so the checks are not run again')
  assert.ok(!calls.some(c => c.isolation === 'worktree'), 'no worktree lanes across repositories')
  assert.deepEqual(result.nextSteps, [`Review the commits on each repository's run branch and merge them yourself, a repository others use first: lib (${LIB}) areteloop/20261129-120000-ab12; app (/tmp/repo) areteloop/20261129-120000-ab12. Runs with several repositories do not open pull requests.`])
})

// A run across app and lib whose simplifiers change both repositories: lib to sha(7), app to sha(8).
// The tester reports lib's HEAD as it is at each pass; `failAfterSimplify` makes the pass after the
// simplifications fail, and `revert` answers each revert.
function simplifiedRun({ failAfterSimplify = false, revert = () => ({ reverted: true, notes: '' }), only = null } = {}) {
  let lib = 'b'.repeat(40)
  let testers = 0
  return happy({
    planner: twoRepoPlan(),
    builder: ctx => {
      const repo = ctx.opts.schema.properties.repo.const
      if (/^revert/.test(ctx.opts.label)) {
        const r = revert(repo)
        const head = repo === 'lib' ? sha(17) : sha(18)
        if (r.reverted && repo === 'lib') lib = head
        return { ...r, headSha: head, repo }
      }
      if (repo === 'lib') lib = sha(3)
      return byRepo(ctx)
    },
    simplifier: ({ opts }) => {
      const repo = opts.schema.properties.repo.const
      if (only && repo !== only) return { changed: false, commitSha: '', filesChanged: [], rationale: 'already simple', repo }
      if (only) return { changed: true, commitSha: sha(8), filesChanged: ['README.md'], rationale: 'clearer usage', repo }
      const commit = repo === 'lib' ? sha(7) : sha(8)
      if (repo === 'lib') lib = commit
      return { changed: true, commitSha: commit, filesChanged: [repo === 'lib' ? 'src/slug.js' : 'src/main.js'], rationale: 'inline', repo }
    },
    tester: () => {
      testers++
      const failing = failAfterSimplify && testers === 3
      return testOut([check('lib tests'), failing ? check('test', 'failed', [{ id: 'joined', message: 'boom' }]) : check('test')], { heads: { lib } })
    },
  })
}

test('the simplifier runs in each changed repository, and the checks run once after it', async () => {
  const { result, calls } = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), simplifiedRun())
  assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  const labels = calls.map(c => c.label)
  assert.deepEqual(labels.slice(labels.indexOf('review #1')), ['review #1', 'simplify lib #1', 'simplify app #1', 'test #1', 'judge #1', 'ship'])
  assert.deepEqual([result.head, result.heads], [sha(8), { lib: sha(7) }])
  assert.equal(result.simplify.outcome, 'kept')
  assert.deepEqual(result.simplify.repos.map(r => [r.repo, r.outcome, r.commitSha]), [['lib', 'kept', sha(7)], ['app', 'kept', sha(8)]])
})

test('across repositories, the checks run again after any simplification, even one of documentation only', async () => {
  // In one repository a documentation-only simplification keeps the last test pass (#73); across
  // several, the primary's tested HEAD is not tracked per repository, so the checks run again.
  const { result, calls } = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), simplifiedRun({ only: 'app' }))
  assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  const labels = calls.map(c => c.label)
  assert.deepEqual(labels.slice(labels.indexOf('review #1')), ['review #1', 'simplify lib #1', 'simplify app #1', 'test #1', 'judge #1', 'ship'])
  assert.deepEqual(result.simplify.repos.map(r => [r.repo, r.outcome]), [['lib', 'unchanged'], ['app', 'kept']])
  assert.ok(!result.trace.some(t => t.event === 'simplify_docs_only'))
})

test('a simplification that breaks a check is reverted in every repository it changed, last first', async () => {
  const { result, calls } = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), simplifiedRun({ failAfterSimplify: true }))
  assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  const reverts = calls.filter(c => c.role === 'builder' && /^revert/.test(c.label))
  assert.deepEqual(reverts.map(c => c.label), ['revert simplify app #1', 'revert simplify lib #1'])
  assert.match(reverts[0].prompt, new RegExp(`Run \`git revert --no-edit ${sha(8)}\``))
  assert.match(reverts[1].prompt, new RegExp(`Undo it in repository "lib" at ${LIB}.*\n.*git -C ${LIB} revert --no-edit ${sha(7)}`))
  assert.deepEqual([result.head, result.heads], [sha(18), { lib: sha(17) }])
  assert.equal(result.simplify.outcome, 'reverted')
  assert.deepEqual(result.simplify.repos.map(r => r.outcome), ['reverted', 'reverted'])
  assert.ok(result.trace.some(t => t.event === 'simplify_regression_reverted' && t.repos.join() === 'lib,app'))
  // The checks ran again after the reverts, before the judge.
  const labels = calls.map(c => c.label)
  assert.deepEqual(labels.slice(labels.indexOf('review #1')), ['review #1', 'simplify lib #1', 'simplify app #1', 'test #1', 'revert simplify app #1', 'revert simplify lib #1', 'test #1', 'judge #1', 'ship'])
})

test('a simplification that cannot be reverted in one repository stops the run', async () => {
  const { result } = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), simplifiedRun({ failAfterSimplify: true, revert: repo => (repo === 'lib' ? { reverted: false, notes: 'conflict' } : { reverted: true, notes: '' }) }))
  assert.equal(result.terminationReason, 'revert_failed')
  assert.match(result.detail, /could not be reverted in lib: conflict/)
  assert.ok(!result.gatePassed)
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
  const { result, calls } = await runLoop(baseArgs({ repos: REPOS }), happy({ planner: appOnly, builder: appBuilt(sha(4)), tester: testOut([check('test'), check('near')], { heads: { lib: 'b'.repeat(40) } }) }))
  assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  assert.deepEqual(calls.filter(c => c.role === 'simplifier').map(c => c.label), ['simplify app #1'], 'a repository the run did not change is not simplified')
  const near = await runLoop(baseArgs({ repos: REPOS }), happy({ planner: [twoRepoPlan({ checks: appOnly.checks }), { checks: appOnly.checks, notes: '' }], builder: byRepo }))
  assert.equal(near.result.terminationReason, 'no_verification_command', `${LIB}rary is not ${LIB}`)
})

test('a check runs where it changes directory to, not in every repository whose path it mentions', async () => {
  // A Codex planner's integration check (real run 48): it runs in the application and asserts that
  // the library resolves to its local checkout, naming the library's root.
  const asserts = { name: 'local lib', command: `test "$(node -e "console.log(require('fs').realpathSync('node_modules/lib'))")" = "${LIB}" && npm test`, kind: 'other', required: true, covers: ['app', 'lib'] }
  const p = twoRepoPlan({ checks: [{ name: 'lib tests', command: `npm --prefix ${LIB} test`, kind: 'test', required: true }, asserts] })
  const { result } = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), happy({ planner: p, builder: byRepo, tester: testOut([check('lib tests'), check('local lib')], { heads: { lib: sha(3) } }) }))
  assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  // Only mentioned, the library has no check of its own.
  const mentioned = twoRepoPlan({ checks: [{ name: 'lib tests', command: `npm test -- ${LIB}/test`, kind: 'test', required: true }, asserts] })
  const none = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), happy({ planner: [mentioned, { checks: mentioned.checks, notes: '' }], builder: byRepo }))
  assert.equal(none.result.terminationReason, 'no_verification_command')
  assert.match(none.result.detail, /lib/)
})

test('a check is followed through its command to the repositories it runs in', async () => {
  const deps = { repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }
  const passes = async command => {
    const p = twoRepoPlan({ checks: [{ name: 'lib tests', command: `cd ${LIB} && npm test`, kind: 'test', required: true }, { name: 'joint', command, kind: 'test', required: true, covers: ['app', 'lib'] }] })
    const { result } = await runLoop(baseArgs(deps), happy({ planner: [p, { checks: p.checks, notes: '' }], builder: byRepo, tester: testOut([check('lib tests'), check('joint')], { heads: { lib: sha(3) } }) }))
    return result.terminationReason
  }
  // Real run 49 (Codex): it asserts where the library resolves, tests the application, then the library.
  assert.equal(await passes(`test "$(node --input-type=module -e "import fs from 'node:fs'; console.log(fs.realpathSync(new URL(import.meta.resolve('lib'))))")" = "$(realpath ${LIB}/src/index.js)" && npm test && cd ${LIB} && npm test`), 'quality_gate_passed')
  assert.equal(await passes('cd ../lib && npm test && cd ../repo && npm test'), 'quality_gate_passed', 'relative cd, from the primary at /tmp/repo')
  // Runs only in the library: the application, which uses it, does not run the check.
  assert.equal(await passes(`cd ${LIB} && npm test`), 'no_verification_command')
  assert.equal(await passes(`(cd ${LIB} && npm run build); npm --prefix ${LIB} test`), 'no_verification_command', 'a subshell cd ends with it, but nothing runs in the application')
  assert.equal(await passes(`(cd ${LIB} && npm run build); npm test`), 'quality_gate_passed')
  assert.equal(await passes(`cd ${LIB} && grep -q "x; cd /tmp/repo; y" README.md`), 'no_verification_command', 'a cd inside quotes is text')
})

test('a roadmap passes each writable repository\'s HEAD on to the next milestone', async () => {
  const noCheckpoint = { needed: false, showUser: '', question: '' }
  const ms = id => ({ id, title: id, goal: id, scope: [id], acceptanceOutline: [id], userOutcome: '', dependsOn: id === 'M2' ? ['M1'] : [], checksRiskiestAssumption: false, checkpoint: noCheckpoint, repos: ['lib', 'app'] })
  const roadmap = { summary: 'two steps', milestones: [ms('M1'), ms('M2')], questions: [], riskiestAssumption: { statement: '', why: '', cheapCheck: '' }, qualityDependent: false, openEnded: false, problems: [] }
  let n = 0
  let rmSchema = null
  const r = await runRoadmap({ ...baseArgs({ specPath: 'docs/SPEC.md', repos: REPOS, dependencies: [] }), requirement: undefined, auto: true }, happy({
    roadmapper: ({ opts }) => { rmSchema = opts.schema; return roadmap }, planner: twoRepoPlan(), builder: ({ opts }) => (opts.schema.properties.repo.const === 'lib' ? libBuilt(sha(10 + ++n)) : appBuilt(sha(20 + n))),
    tester: () => tested(sha(10 + n)),
  }))
  assert.equal(r.result.terminationReason, 'quality_gate_passed', r.result.detail)
  // Each milestone names the repositories it changes, and its loop is told.
  const item = rmSchema.properties.milestones.items
  assert.ok(item.required.includes('repos'))
  assert.deepEqual(item.properties.repos.items.enum, ['app', 'lib'], 'a read-only repository is not one a milestone can change')
  assert.match(r.workflows[0].args.requirement, /Repositories this milestone changes, as the roadmap planned it: lib, app\./)
  const none = await runRoadmap({ ...baseArgs({ specPath: 'docs/SPEC.md', repos: REPOS, dependencies: [] }), requirement: undefined, auto: true }, happy({ roadmapper: { ...roadmap, milestones: [{ ...ms('M1'), repos: [] }] } }))
  assert.deepEqual([none.result.terminationReason, none.result.detail], ['invalid_roadmap', 'Milestone M1 names no repository it changes.'])
  const m2 = r.workflows.find(w => w.args.milestone.id === 'M2')
  assert.equal(m2.args.repos.find(x => x.id === 'lib').headSha, sha(11))
  assert.equal(m2.args.repo.headSha, sha(21))
  assert.deepEqual(m2.args.carriedChecks.find(c => c.name === 'test').covers, ['app', 'lib'], 'the integration check keeps what it covers')
  assert.equal(r.result.localIntegration, undefined, 'no dependency was declared')
  n = 0
  const dep = await runRoadmap({ ...baseArgs({ specPath: 'docs/SPEC.md', repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), requirement: undefined, auto: true }, happy({
    roadmapper: roadmap, planner: twoRepoPlan(), builder: ({ opts }) => (opts.schema.properties.repo.const === 'lib' ? libBuilt(sha(10 + ++n)) : appBuilt(sha(20 + n))),
    tester: () => tested(sha(10 + n)),
  }))
  assert.match(dep.result.localIntegration.join('\n'), /^app was verified only against lib's unmerged run branch/)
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

test('repositories that change together need a check that runs them together, in the one that uses the other', async () => {
  const deps = { repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }
  const separate = twoRepoPlan({ checks: [{ name: 'lib tests', command: `cd ${LIB} && npm test`, kind: 'test', required: true }, { name: 'test', command: 'npm test', kind: 'test', required: true }] })
  const together = { checks: twoRepoPlan().checks, notes: 'the app tests use the local library' }
  let revisionSchema = null
  const fixed = await runLoop(baseArgs(deps), happy({ planner: ({ opts }) => (opts.label === 'revise checks' ? ((revisionSchema = opts.schema), together) : separate), builder: byRepo, tester: tested(sha(3)) }))
  assert.equal(fixed.result.terminationReason, 'quality_gate_passed', fixed.result.detail)
  const revise = fixed.calls.find(c => c.label === 'revise checks')
  assert.match(revise.prompt, /Repositories that change together need a required check that runs them together: app uses lib and both change, but no required check covers both and runs in app\. Such a check lists in "covers"/)
  assert.ok(revisionSchema.properties.checks.items.properties.covers, 'a revision may set covers')

  const never = await runLoop(baseArgs(deps), happy({ planner: [separate, { checks: separate.checks, notes: '' }], builder: byRepo, tester: tested(sha(3)) }))
  assert.equal(never.result.terminationReason, 'no_verification_command')
  assert.match(never.result.detail, /No required check proves the changed repositories work together, even after a revision: app uses lib and both change/)
  assert.ok(!never.calls.some(c => c.role === 'builder'))

  // Covering both is not enough: it must run in the repository that uses the other.
  const wrongPlace = twoRepoPlan({ checks: [{ name: 'lib tests', command: `cd ${LIB} && npm test`, kind: 'test', required: true, covers: ['lib', 'app'] }, { name: 'test', command: 'npm test', kind: 'test', required: true }] })
  const r = await runLoop(baseArgs(deps), happy({ planner: [wrongPlace, { checks: wrongPlace.checks, notes: '' }], builder: byRepo }))
  assert.equal(r.result.terminationReason, 'no_verification_command')
  // Without a declared dependency, any required check that covers both will do; one that runs in
  // neither of the repositories it names does not.
  const nowhere = twoRepoPlan({ checks: [...separate.checks, { name: 'e2e', command: 'cd /work/docs && npm test', kind: 'test', required: true, covers: ['app', 'lib'] }] })
  const r2 = await runLoop(baseArgs({ repos: REPOS }), happy({ planner: [nowhere, { checks: nowhere.checks, notes: '' }], builder: byRepo }))
  assert.match(r2.result.detail, /check e2e covers app, lib but runs in none of them; app, lib change, but no required check covers two of them together/)
  const anyOrder = twoRepoPlan({ checks: [{ name: 'lib tests', command: `cd ${LIB} && npm test`, kind: 'test', required: true, covers: ['lib', 'app'] }, { name: 'test', command: 'npm test', kind: 'test', required: true }] })
  const r3 = await runLoop(baseArgs({ repos: REPOS }), happy({ planner: anyOrder, builder: byRepo, tester: tested(sha(3)) }))
  assert.equal(r3.result.terminationReason, 'quality_gate_passed', r3.result.detail)
  // A plan that changes one repository needs no integration check.
  const libOnly = twoRepoPlan({ tasks: [{ ...task('T1', ['src/slug.js']), repo: 'lib' }], checks: separate.checks })
  const one = await runLoop(baseArgs(deps), happy({ planner: libOnly, builder: libBuilt(sha(3)), tester: tested(sha(3)) }))
  assert.equal(one.result.terminationReason, 'quality_gate_passed', one.result.detail)
  assert.ok(!one.calls.some(c => c.label === 'revise checks'))
})

test('every repository\'s own checks pass while the integration check fails: the gate stays closed and each repository\'s builder gets the fix', async () => {
  const deps = { repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }
  const broken = testOut([check('lib tests'), check('test', 'failed', [{ id: 'title --slug', message: 'slugify is not a function' }])], { heads: { lib: sha(3) } })
  const r = await runLoop(baseArgs(deps), happy({
    planner: twoRepoPlan(), tester: [tested('b'.repeat(40)), broken, tested(sha(5))],
    builder: [libBuilt(sha(3)), appBuilt(sha(4)), built(['F1.1-lib'], sha(5), { repo: 'lib' }), built(['F1.1-app'], sha(4), { repo: 'app', commits: [] })],
  }))
  assert.equal(r.result.terminationReason, 'quality_gate_passed', r.result.detail)
  const fixes = r.calls.filter(c => c.role === 'builder').slice(2)
  assert.deepEqual(fixes.map(c => c.label), ['build F1.1-lib in lib #2', 'build F1.1-app in app #2'])
  assert.match(fixes[0].prompt, /This check runs app and lib together, and the builder of each gets this task in turn, a repository others use first\. Fix the cause only if it is in this repository\. If it is not, change nothing, report the task completed with no commits/)
  assert.deepEqual(r.result.localIntegration, ['app was verified only against lib\'s unmerged run branch areteloop/20261129-120000-ab12: merge lib first, and publish it before app if app gets it as a released package.'])

  // The same failure at the baseline is no excuse for an integration check: the gate stays closed.
  const same = testOut([check('lib tests'), check('test', 'failed', [{ id: 'title --slug', message: 'not yet' }])], { heads: { lib: sha(3) } })
  const stuck = await runLoop(baseArgs({ ...deps, limits: { maxIterations: 1 } }), happy({ planner: twoRepoPlan(), builder: byRepo, tester: [testOut([check('lib tests'), check('test', 'failed', [{ id: 'title --slug', message: 'not yet' }])], { heads: { lib: 'b'.repeat(40) } }), same] }))
  assert.equal(stuck.result.terminationReason, 'max_iterations')
  assert.ok(stuck.result.unresolved.includes('check test failed: title --slug'), stuck.result.unresolved.join('\n'))
  assert.ok(!stuck.calls.some(c => c.role === 'shipper'))
  // A check of one repository with the same failure at the baseline stays pre-existing, as before.
  // (Naming only its own repository in covers does not make it an integration check.)
  const ownPlan = twoRepoPlan({ checks: twoRepoPlan().checks.map(c => (c.name === 'lib tests' ? { ...c, covers: ['lib'] } : c)) })
  const own = await runLoop(baseArgs({ ...deps, limits: { maxIterations: 1 } }), happy({ planner: ownPlan, builder: byRepo, tester: [testOut([check('lib tests', 'failed', [{ id: 'old', message: 'x' }]), check('test')], { heads: { lib: 'b'.repeat(40) } }), testOut([check('lib tests', 'failed', [{ id: 'old', message: 'x' }]), check('test')], { heads: { lib: sha(3) } })] }))
  assert.equal(own.result.terminationReason, 'quality_gate_passed', own.result.detail)
})

test('an integration check counts only where it ran: an unchanged repository it covers must still be at that HEAD', async () => {
  const appOnly = twoRepoPlan({ tasks: [{ ...task('T2', ['src/main.js']), repo: 'app' }] })
  const r = await runLoop(baseArgs({ repos: REPOS, limits: { maxIterations: 1 } }), happy({ planner: appOnly, builder: appBuilt(sha(4)), tester: [tested('b'.repeat(40)), tested('c'.repeat(40))] }))
  assert.equal(r.result.terminationReason, 'max_iterations')
  assert.ok(r.result.unresolved.includes('integration check test ran with lib at cccccccc, but it is at bbbbbbbb'), r.result.unresolved.join('\n'))
  assert.equal(r.result.localIntegration, undefined, 'the library did not change')

  // A report without the integration check leaves it unproven.
  const missing = await runLoop(baseArgs({ repos: REPOS, limits: { maxIterations: 1 } }), happy({ planner: appOnly, builder: appBuilt(sha(4)), tester: [tested('b'.repeat(40)), testOut([check('lib tests')], { heads: { lib: 'b'.repeat(40) } })] }))
  assert.ok(missing.result.unresolved.includes('check test failed: not-run'), missing.result.unresolved.join('\n'))
  assert.notEqual(missing.result.terminationReason, 'quality_gate_passed')
})

test('integration checks keep what they cover across milestones', async () => {
  const integration = { name: 'test', command: 'npm test', kind: 'test', required: true, covers: ['app', 'lib'] }
  const loop = await runLoop(baseArgs({ repos: REPOS, carriedChecks: [integration] }), happy({ planner: twoRepoPlan({ checks: [{ name: 'lib tests', command: `cd ${LIB} && npm test`, kind: 'test', required: true }] }), builder: byRepo, tester: tested(sha(3)) }))
  assert.equal(loop.result.terminationReason, 'quality_gate_passed', loop.result.detail)
  assert.deepEqual(loop.result.requiredChecks.find(c => c.name === 'test').covers, ['app', 'lib'])
  assert.ok(!loop.calls.some(c => c.label === 'revise checks'), 'the carried check covers both')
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

  // The same with a check in the library: both now changed, and nothing ran them together.
  const withLib = twoRepoPlan({ tasks: [{ ...task('T2', ['src/main.js']), repo: 'app' }], checks: [{ name: 'lib tests', command: `cd ${LIB} && npm test`, kind: 'test', required: true }, { name: 'test', command: 'npm test', kind: 'test', required: true }] })
  const r2 = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }], limits: { maxIterations: 2 } }), happy({
    planner: withLib, builder: byRepo, reviewer: [reviewOut([finding('R1', { repo: 'lib' })]), reviewOut()],
    tester: [tested('b'.repeat(40)), tested('b'.repeat(40)), tested(sha(3))],
  }))
  assert.ok(r2.result.unresolved.includes('app uses lib and both change, but no required check covers both and runs in app'), r2.result.unresolved.join('\n'))
  assert.notEqual(r2.result.terminationReason, 'quality_gate_passed')
})

test('a milestone reuses the previous test pass as its baseline only when every writable repository is where it was tested', async () => {
  const prior = heads => ({ headSha: sha(5), heads, workingTreeClean: true, checks: twoRepoPlan().checks.map(c => ({ name: c.name, command: c.command, exitCode: 0, status: 'passed', failures: [], durationSeconds: 1 })) })
  const args = heads => baseArgs({ repos: REPOS.map(r => (r.id === 'lib' ? { ...r, headSha: sha(3) } : r)), repo: { ...baseArgs().repo, headSha: sha(5) }, milestone: { id: 'M2', title: 'M2', index: 1, total: 2, last: false }, priorTest: prior(heads) })
  const same = await runLoop(args({ lib: sha(3) }), happy({ planner: twoRepoPlan(), builder: byRepo, tester: tested(sha(3)) }))
  assert.ok(!same.calls.some(c => c.label === 'baseline'))
  const moved = await runLoop(args({ lib: 'b'.repeat(40) }), happy({ planner: twoRepoPlan(), builder: byRepo, tester: tested(sha(3)) }))
  assert.ok(moved.calls.some(c => c.label === 'baseline'))
})

test('across several writable repositories the slow checks stay in every pass (issue #125)', async () => {
  const slowPlan = twoRepoPlan({ checks: twoRepoPlan().checks.map(c => (c.name === 'test' ? { ...c, slow: true } : c)) })
  const { result, calls } = await runLoop(baseArgs({ repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), happy({ planner: slowPlan, builder: byRepo, tester: tested(sha(3)) }))
  assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  const order = calls.filter(c => ['tester', 'reviewer'].includes(c.role) && !/^baseline/.test(c.label)).map(c => c.label)
  assert.deepEqual(order.slice(0, 3), ['test #1', 'test #1, slow checks', 'review #1'])
})

test('the project\'s guides are the primary repository\'s: a builder of another repository is not sent to them (#145)', async () => {
  const projectGuides = { verify: ['.claude/skills/verify/SKILL.md'], review: ['REVIEW.md'] }
  const { calls } = await runLoop(baseArgs({ projectGuides, repos: REPOS, dependencies: [{ consumer: 'app', provider: 'lib' }] }), happy({ planner: twoRepoPlan(), builder: byRepo, tester: tested(sha(3)) }))
  const builds = calls.filter(c => c.role === 'builder')
  assert.deepEqual(builds.map(c => [c.result.repo, /skills\/verify\/SKILL\.md/.test(c.prompt)]), [['lib', false], ['app', true]])
  assert.match(builds[1].prompt, /see whether it works \(in the primary repository\): \.claude/)
})
