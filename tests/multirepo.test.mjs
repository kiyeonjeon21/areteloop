// Repositories registered with multiRepo (M1): explicit registration, canonical identity, and
// repositories other than the primary that agents may read but never change.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { prepare, parseUserArgs, stop, status, statusData, CAPABILITIES } from '../plugin/scripts/state.mjs'
import { decide } from '../plugin/scripts/hook.mjs'
import { resolveRegistry, loadConfig, dependencyCycle } from '../plugin/scripts/lib.mjs'
import { main as runnerMain } from '../runner/cli.mjs'
import { runLoop, runRoadmap, baseArgs, happy, plan, task, spec } from './harness.mjs'
import { tempRepo, sh } from './helpers.mjs'

const CONFIG_HOME = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
writeFileSync(join(CONFIG_HOME, 'areteloop.json'), '{"keepAwake": false}\n')
process.on('exit', () => rmSync(CONFIG_HOME, { recursive: true, force: true }))
process.env.CLAUDE_CONFIG_DIR = CONFIG_HOME
const STATE = fileURLToPath(new URL('../plugin/scripts/state.mjs', import.meta.url))

const bash = (role, command, cwd) => decide({ agent_type: `areteloop:${role}`, tool_name: 'Bash', tool_input: { command }, cwd })
const write = (role, file_path, cwd) => decide({ agent_type: `areteloop:${role}`, tool_name: 'Write', tool_input: { file_path }, cwd })
const denied = d => !!d && d.hookSpecificOutput.permissionDecision === 'deny'

function config(dir, file, multiRepo) {
  mkdirSync(join(dir, '.claude'), { recursive: true })
  writeFileSync(join(dir, '.claude', file), JSON.stringify({ multiRepo }))
}
const local = (dir, multiRepo) => config(dir, 'areteloop.local.json', multiRepo)

// An application and a library in unrelated temporary directories.
function pair() {
  const app = tempRepo()
  const lib = tempRepo()
  return { app: app.dir, lib: lib.dir, cleanup: () => { app.cleanup(); lib.cleanup() } }
}
const registered = (p, extra = {}) => ({
  primary: 'app',
  repositories: [{ id: 'app', path: '.', visibility: 'private' }, { id: 'lib', path: p.lib, access: 'read-only', visibility: 'public' }],
  dependencies: [{ consumer: 'app', provider: 'lib' }],
  ...extra,
})
const snapshot = dir => ({
  head: sh(dir, 'git', ['rev-parse', 'HEAD']),
  branches: sh(dir, 'git', ['for-each-ref', '--format=%(refname)']),
  status: sh(dir, 'git', ['status', '--porcelain', '--untracked-files=all', '--ignored']),
  state: existsSync(join(dir, '.git', 'areteloop')),
})

test('two independent repositories register; the run records both and changes only the primary', () => {
  const p = pair()
  try {
    local(p.app, registered(p))
    const before = snapshot(p.lib)
    const args = prepare({ phase: 'all', requirement: 'Use the library' }, p.app)
    assert.deepEqual(args.repos, [
      { id: 'app', root: p.app, primary: true, access: 'read-write', visibility: 'private' },
      { id: 'lib', root: p.lib, primary: false, access: 'read-only', visibility: 'public' },
    ])
    assert.deepEqual(args.dependencies, [{ consumer: 'app', provider: 'lib' }])
    const run = JSON.parse(readFileSync(join(p.app, '.git', 'areteloop', 'runs', args.runId, 'run.json'), 'utf8'))
    assert.equal(run.stateVersion, 2)
    assert.equal(run.repos[1].headSha, before.head)
    assert.equal(run.repos[1].commonDir, realpathSync(join(p.lib, '.git')))
    assert.equal(sh(p.app, 'git', ['branch', '--show-current']), args.repo.runBranch)
    assert.deepEqual(snapshot(p.lib), before, 'no branch, no state, no file in the read-only repository')
    assert.equal(sh(p.app, 'git', ['status', '--porcelain']), '', 'the local file is excluded from git')
  } finally { p.cleanup() }
})

test('a path relative to the primary works, as in a committed project file next to sibling checkouts', () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'areteloop-siblings-')))
  try {
    for (const name of ['app', 'lib']) {
      mkdirSync(join(parent, name))
      sh(join(parent, name), 'git', ['init', '-qb', 'main'])
      sh(join(parent, name), 'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
    }
    config(join(parent, 'app'), 'areteloop.json', { repositories: [{ id: 'app', path: '.' }, { id: 'lib', path: '../lib' }] })
    sh(join(parent, 'app'), 'git', ['add', '.claude'])
    sh(join(parent, 'app'), 'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'config'])
    const reg = resolveRegistry(join(parent, 'app'), loadConfig(join(parent, 'app')).config.multiRepo)
    assert.deepEqual(reg.errors, [])
    assert.deepEqual(reg.repos.map(r => [r.id, r.root, r.access, r.visibility]), [
      ['app', join(parent, 'app'), 'read-write', 'unknown'],
      ['lib', join(parent, 'lib'), 'read-only', 'unknown'],
    ], 'access defaults to read-only and visibility to unknown')
  } finally { rmSync(parent, { recursive: true, force: true }) }
})

test('one repository cannot be registered twice, partly, or inside another', () => {
  const p = pair()
  const errorsFor = repositories => resolveRegistry(p.app, { repositories, dependencies: [] }).errors.join('\n')
  try {
    const alias = join(mkdtempSync(join(tmpdir(), 'areteloop-alias-')), 'lib-link')
    symlinkSync(p.lib, alias)
    mkdirSync(join(p.lib, 'src'))
    sh(p.lib, 'git', ['worktree', 'add', '-qb', 'side', join(p.lib, '..', `${p.lib.split('/').pop()}-wt`)])
    const app = { id: 'app', path: '.' }
    assert.match(errorsFor([app, { id: 'lib', path: p.lib }, { id: 'again', path: alias }]), /"lib" and "again" are the same repository/)
    assert.match(errorsFor([app, { id: 'lib', path: join(p.lib, 'src') }]), /is inside the repository at .*register that repository's top directory/)
    assert.match(errorsFor([app, { id: 'lib', path: `${p.lib}-wt` }]), /is a linked worktree; register the repository's main working tree/)
    const nested = join(p.app, 'vendor', 'inner')
    mkdirSync(nested, { recursive: true })
    sh(nested, 'git', ['init', '-qb', 'main'])
    assert.match(errorsFor([app, { id: 'inner', path: nested }]), /"app" and "inner" are nested/)
    assert.match(errorsFor([app, { id: 'lib', path: join(p.lib, 'missing') }]), /does not exist/)
    assert.match(errorsFor([app, { id: 'lib', path: tmpdir() }]), /is not a git working tree/)
    assert.match(errorsFor([{ id: 'lib', path: p.lib }]), /the repository areteloop runs in .* is not registered/)
    assert.match(resolveRegistry(p.app, { primary: 'lib', repositories: [app, { id: 'lib', path: p.lib }], dependencies: [] }).errors.join('\n'), /start it in the primary repository/)
    rmSync(alias, { force: true })
    sh(p.lib, 'git', ['worktree', 'remove', '--force', `${p.lib}-wt`])
  } finally { p.cleanup() }
})

test('dependencies name registered repositories and form no cycle', () => {
  const p = pair()
  try {
    const repositories = [{ id: 'app', path: '.' }, { id: 'lib', path: p.lib }]
    const errorsFor = dependencies => resolveRegistry(p.app, { repositories, dependencies }).errors.join('\n')
    assert.match(errorsFor([{ consumer: 'app', provider: 'sdk' }]), /both must be registered repositories/)
    assert.match(errorsFor([{ consumer: 'app', provider: 'app' }]), /cannot depend on itself/)
    assert.match(errorsFor([{ consumer: 'app', provider: 'lib' }, { consumer: 'lib', provider: 'app' }]), /form a cycle: (app -> lib -> app|lib -> app -> lib)/)
    assert.deepEqual(dependencyCycle([{ consumer: 'a', provider: 'b' }, { consumer: 'b', provider: 'c' }, { consumer: 'a', provider: 'c' }]), null)
    assert.deepEqual(dependencyCycle([{ consumer: 'a', provider: 'b' }, { consumer: 'b', provider: 'c' }, { consumer: 'c', provider: 'b' }]), ['b', 'c', 'b'])
  } finally { p.cleanup() }
})

test('a registry that cannot be used stops before anything changes, in any repository', () => {
  const p = pair()
  try {
    local(p.app, { repositories: [{ id: 'app', path: '.' }, { id: 'lib', path: join(p.lib, 'nope') }], dependencies: [] })
    const app = snapshot(p.app)
    assert.throws(() => prepare({ phase: 'all', requirement: 'x' }, p.app), /cannot be used:\n.*does not exist/)
    const after = snapshot(p.app)
    assert.deepEqual([after.head, after.branches], [app.head, app.branches], 'no run branch')
    assert.match(after.status, /^!! \.claude\/areteloop\.local\.json$/m, 'the local file is excluded from git even so')
    assert.equal(existsSync(join(p.app, '.git', 'areteloop', 'current')), false, 'no active run')

    local(p.app, registered(p))
    assert.throws(() => prepare({ phase: 'all', requirement: 'x', flags: { mode: 'pr' } }, p.app), /pr mode is not supported/)
    assert.equal(sh(p.app, 'git', ['branch', '--show-current']), 'main', 'refused before the run branch')
  } finally { p.cleanup() }
})

test('write access to another repository counts only from this machine\'s file', () => {
  const p = pair()
  try {
    config(p.app, 'areteloop.json', { repositories: [{ id: 'app', path: '.' }, { id: 'lib', path: p.lib, access: 'read-write' }] })
    const shared = resolveRegistry(p.app, loadConfig(p.app).config.multiRepo)
    assert.deepEqual(shared.errors, [])
    assert.match(shared.warnings.join('\n'), /read-write access counts only from \.claude\/areteloop\.local\.json/)
    assert.equal(shared.repos[1].access, 'read-only')

    local(p.app, { repositories: [{ id: 'lib', access: 'read-write' }] })
    const merged = loadConfig(p.app).config.multiRepo
    assert.equal(merged.repositories.find(r => r.id === 'lib').path, p.lib, 'the local file overrides field by field')
    const granted = resolveRegistry(p.app, merged)
    assert.deepEqual([granted.errors, granted.warnings], [[], []])
    assert.equal(granted.repos.find(r => r.id === 'lib').access, 'read-write')
  } finally { p.cleanup() }
})

test('the local file must stay local, and the user file cannot register repositories', () => {
  const p = pair()
  const home = mkdtempSync(join(tmpdir(), 'areteloop-home-'))
  try {
    local(p.app, registered(p))
    sh(p.app, 'git', ['add', '-f', '.claude/areteloop.local.json'])
    assert.match(loadConfig(p.app).errors.join('\n'), /is tracked by git; it must stay on this machine/)
    sh(p.app, 'git', ['rm', '-q', '--cached', '.claude/areteloop.local.json'])
    assert.deepEqual(loadConfig(p.app).errors, [])

    writeFileSync(join(home, 'areteloop.json'), JSON.stringify({ multiRepo: registered(p) }))
    process.env.CLAUDE_CONFIG_DIR = home
    assert.match(loadConfig(p.app).errors.join('\n'), /multiRepo belongs in the primary repository/)
  } finally { process.env.CLAUDE_CONFIG_DIR = CONFIG_HOME; rmSync(home, { recursive: true, force: true }); p.cleanup() }
})

test('the configuration refuses unknown fields and values in multiRepo', () => {
  const p = pair()
  try {
    local(p.app, { repositories: [{ id: 'App', path: '.' }, { id: 'lib', path: p.lib, access: 'write', visibility: 'secret', remote: 'x' }, { id: 'lib', path: p.lib }], dependencies: [{ consumer: 'app' }], extra: 1 })
    const errors = loadConfig(p.app).errors.join('\n')
    for (const m of [/unknown key "multiRepo.extra"/, /id must be lowercase/, /access must be one of read-only, read-write/, /visibility must be one of public, private, internal, unknown/, /unknown key "remote"/, /"lib" is listed twice/, /consumer and provider must be repository ids/]) assert.match(errors, m)
  } finally { p.cleanup() }
})

test('agents read registered repositories but never change them, or any unregistered one', () => {
  const p = pair()
  const third = tempRepo()
  try {
    local(p.app, registered(p))
    prepare({ phase: 'all', requirement: 'Use the library' }, p.app)
    for (const c of [
      `git -C ${p.lib} commit -m x`, `git -C ${p.lib} add a.txt`, `cd ${p.lib} && git commit -m x`, `cd ${p.lib} && git restore -- a.txt`,
      `git -C ${p.lib} branch -D worktree-x`, `GIT_DIR=${p.lib}/.git git commit -m x`, `git -C ${third.dir} add a.txt`, `cd ${third.dir} && git commit -m x`,
    ]) assert.ok(denied(bash('builder', c, p.app)), c)
    assert.ok(denied(write('builder', join(p.lib, 'src', 'index.js'), p.app)), 'Write into the read-only repository')
    assert.ok(denied(write('simplifier', join(third.dir, 'a.txt'), p.app)), 'Write into an unregistered repository')
    for (const role of ['builder', 'planner', 'reviewer', 'judge']) {
      for (const c of [`git -C ${p.lib} log --oneline -5`, `git -C ${p.lib} show HEAD:README.md`, `cat ${p.lib}/README.md`, `git -C ${p.lib} grep -n sample`]) assert.equal(bash(role, c, p.app), null, `${role}: ${c}`)
    }
    assert.equal(bash('builder', 'git add README.md && git commit -m x', p.app), null, 'the primary stays writable')
  } finally { p.cleanup(); third.cleanup() }
})

test('a run is not continued from state it cannot read, or when a repository is gone', () => {
  const p = pair()
  try {
    local(p.app, registered(p))
    const args = prepare({ phase: 'all', requirement: 'Use the library' }, p.app)
    stop(args.runId, p.app)
    const file = join(p.app, '.git', 'areteloop', 'runs', args.runId, 'run.json')
    const run = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...run, stateVersion: 3 }))
    assert.throws(() => prepare(parseUserArgs('resume', ''), p.app), /written by a newer areteloop \(state version 3\)/)
    writeFileSync(file, JSON.stringify(run))
    const moved = `${p.lib}-moved`
    execFileSync('mv', [p.lib, moved])
    try {
      assert.throws(() => prepare(parseUserArgs('resume', ''), p.app), /Repository "lib" is no longer at/)
    } finally { execFileSync('mv', [moved, p.lib]) }
    assert.equal(prepare(parseUserArgs('resume', ''), p.app).runId, args.runId)
  } finally { p.cleanup() }
})

test('prompts name the run\'s repository and the read-only ones, and nothing changes without them', async () => {
  const repos = [
    { id: 'app', root: '/tmp/repo', primary: true, access: 'read-write', visibility: 'public' },
    { id: 'core', root: '/work/core', primary: false, access: 'read-only', visibility: 'private' },
  ]
  const { calls, result } = await runLoop(baseArgs({ repos, dependencies: [{ consumer: 'app', provider: 'core' }] }), happy({ planner: plan({ tasks: [{ ...task('T1', ['src/sum.js']), repo: 'app' }] }) }))
  assert.equal(result.status, 'ready', 'a plan that changes only the primary is built as usual')
  assert.deepEqual(result.nextSteps, ['Review the commits on areteloop/20261129-120000-ab12, then merge it yourself. Runs with registered repositories do not open pull requests.'], 'never a --mode pr it would refuse')
  assert.deepEqual(calls.map(c => c.role), ['definer', 'planner', 'tester', 'builder', 'tester', 'reviewer', 'simplifier', 'judge', 'shipper'])
  for (const c of calls) {
    assert.match(c.prompt, /This run changes only repository "app" \(public\), at the root above\./, c.role)
    assert.match(c.prompt, /- core: \/work\/core \(private\)/)
    assert.match(c.prompt, /Dependencies: app uses core\./)
    assert.match(c.prompt, /Repository "app" is public: never copy the code, names, paths, plans or other content of the private repositories/)
  }
  const plain = await runLoop(baseArgs(), happy())
  assert.ok(plain.calls.every(c => !/registered for this run|This run changes only repository/.test(c.prompt)))
  const noCheckpoint = { needed: false, showUser: '', question: '' }
  const oneStep = { summary: 's', milestones: [{ id: 'M1', title: 'M1', goal: 'M1', scope: ['M1'], acceptanceOutline: ['M1'], userOutcome: '', dependsOn: [], checksRiskiestAssumption: false, checkpoint: noCheckpoint }], questions: [], riskiestAssumption: { statement: '', why: '', cheapCheck: '' }, qualityDependent: false, openEnded: false, problems: [] }
  const rm = await runRoadmap({ ...baseArgs({ specPath: 'docs/SPEC.md', repos, dependencies: [] }), requirement: undefined, auto: true }, happy({ roadmapper: oneStep, planner: plan({ tasks: [{ ...task('T1', ['src/sum.js']), repo: 'app' }] }) }))
  assert.equal(rm.result.terminationReason, 'quality_gate_passed', rm.result.detail)
  assert.deepEqual(rm.result.nextSteps, ['Every milestone passed. Review the commits on areteloop/20261129-120000-ab12, then merge it yourself. Runs with registered repositories do not open pull requests.'])

  const roadmap = await runRoadmap({ ...baseArgs({ specPath: 'docs/SPEC.md', repos, dependencies: [] }), requirement: undefined }, happy({ roadmapper: { summary: 's', milestones: [], questions: [], riskiestAssumption: { statement: '', why: '', cheapCheck: '' }, qualityDependent: false, openEnded: false, problems: [] } }))
  assert.match(roadmap.calls[0].prompt, /- core: \/work\/core \(private\)/)
})

test('the workflows refuse repository arguments this version cannot honor', async () => {
  const primary = { id: 'app', root: '/tmp/repo', primary: true, access: 'read-write', visibility: 'private' }
  const cases = [
    [[primary, { id: 'lib', root: '/work/lib', primary: false, access: 'read-write', visibility: 'public' }], /writable repository lib needs its runBranch, baseSha, baseBranch and headSha/],
    [[primary, { id: 'lib', root: '/work/lib', primary: false, access: 'read-write', visibility: 'public', runBranch: 'main', baseSha: 'a'.repeat(40), baseBranch: 'main', headSha: 'a'.repeat(40) }], /needs its runBranch/],
    [[{ ...primary, root: '/elsewhere' }], /exactly one primary repository/],
    [[primary, { ...primary, id: 'two' }], /exactly one primary repository/],
    [[primary, { id: 'lib', root: 'relative', primary: false, access: 'read-only', visibility: 'public' }], /list of \{id, root, primary, access, visibility\}/],
  ]
  for (const [repos, why] of cases) {
    const { result } = await runLoop(baseArgs({ repos }), happy())
    assert.equal(result.terminationReason, 'invalid_args', String(why))
    assert.match(result.detail, why)
  }
  const pr = await runLoop(baseArgs({ mode: 'pr', repos: [primary] }), happy())
  assert.match(pr.result.detail, /pr mode is not supported/)
  const bad = await runRoadmap({ ...baseArgs({ specPath: 'docs/SPEC.md', repos: [primary], dependencies: [{ consumer: 'app', provider: 'x' }] }), requirement: undefined }, happy())
  assert.match(bad.result.detail, /dependencies must name registered repositories/)
})

test('preflight shows the registry, capabilities say what each path supports, and the runner refuses multiRepo before any change', async () => {
  const p = pair()
  try {
    local(p.app, registered(p))
    const env = { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_HOME }
    const pre = JSON.parse(execFileSync('node', [STATE, 'preflight'], { cwd: p.app, encoding: 'utf8', env }))
    assert.equal(pre.registry.primary, 'app')
    assert.deepEqual(pre.registry.repos.map(r => [r.id, r.access]), [['app', 'read-write'], ['lib', 'read-only']])
    assert.deepEqual(pre.registry.errors, [])
    const caps = JSON.parse(execFileSync('node', [STATE, 'capabilities'], { cwd: p.app, encoding: 'utf8', env }))
    assert.deepEqual(caps, CAPABILITIES)
    assert.equal(caps.runner.multiRepo, false)
    assert.equal(caps.plugin.multiRepo.writeOtherRepositories, true)

    let err = ''
    const code = await runnerMain(['run', 'Use the library', '--harness', 'codex'], { cwd: p.app, out: () => {}, err: s => { err += s }, adapters: { codex: {} } })
    assert.equal(code, 2)
    assert.match(err, /does not support multiRepo yet/)
    assert.equal(sh(p.app, 'git', ['branch', '--show-current']), 'main')
    assert.equal(existsSync(join(p.app, '.git', 'areteloop', 'current')), false)
  } finally { p.cleanup() }
})

test('status lists the repositories and says when a read-only one moved or is missing', () => {
  const p = pair()
  try {
    local(p.app, registered(p))
    const args = prepare({ phase: 'all', requirement: 'Use the library' }, p.app)
    let text = status(args.runId, p.app)
    assert.match(text, /Repositories: app \(primary, private\); lib \(read-only, public\)/)
    assert.match(text, /lib at .*, unchanged since the run started/)
    sh(p.lib, 'git', ['commit', '-q', '--allow-empty', '-m', 'upstream moved'])
    text = status(args.runId, p.app)
    assert.match(text, /lib has moved since the run started \([0-9a-f]{10} -> [0-9a-f]{10}\); agents read it as it is now\./)
    assert.equal(statusData(args.runId, p.app).repos[1].present, true)
    const moved = `${p.lib}-moved`
    execFileSync('mv', [p.lib, moved])
    try { assert.match(status(args.runId, p.app), /lib is missing at /) } finally { execFileSync('mv', [moved, p.lib]) }
    const single = tempRepo()
    try {
      const a = prepare({ phase: 'all', requirement: 'x' }, single.dir)
      assert.doesNotMatch(status(a.runId, single.dir), /Repositories:/)
      assert.equal(statusData(a.runId, single.dir).repos, undefined)
    } finally { single.cleanup() }
  } finally { p.cleanup() }
})

test('a plan that changes a read-only repository stops before anything is built, on either path', async () => {
  const repos = [
    { id: 'app', root: '/tmp/repo', primary: true, access: 'read-write', visibility: 'private' },
    { id: 'textkit', root: '/work/textkit', primary: false, access: 'read-only', visibility: 'public' },
  ]
  const never = role => () => { throw new Error(`${role} must not be called`) }
  const upstream = [{ ...task('T1', ['src/index.js']), title: 'add slugify', repo: 'textkit' }, { ...task('T2', ['src/main.js'], ['T1']), repo: 'app' }]
  const full = await runLoop(baseArgs({ repos }), happy({ planner: plan({ tasks: upstream }), builder: never('builder'), tester: never('tester') }))
  assert.equal(full.result.terminationReason, 'read_only_repository')
  assert.match(full.result.detail, /The plan changes "textkit", which this run may only read: T1 \(add slugify\)\./)
  assert.match(full.result.nextSteps.join(' '), /Give it "access": "read-write" in \.claude\/areteloop\.local\.json and rerun, make that change yourself first, or narrow the requirement/)
  assert.deepEqual(full.roles, ['definer', 'planner'])
  assert.match(full.calls[1].prompt, /plan that task in that repository anyway/)

  const light = await runLoop(baseArgs({ repos, path: 'auto' }), happy({
    scoper: { spec: spec(), plan: plan({ tasks: [{ ...task('T1', ['src/index.js'], [], 'small'), repo: 'textkit' }] }), size: 'small', sizeReason: 'one function' },
    builder: never('builder'), tester: never('tester'),
  }))
  assert.equal(light.result.terminationReason, 'read_only_repository')
  assert.deepEqual(light.roles, ['scoper'])

  const bad = await runLoop(baseArgs({ repos }), happy({ planner: plan({ tasks: [{ ...task('T1', ['x.js']), repo: 'elsewhere' }] }), builder: never('builder') }))
  assert.equal(bad.result.terminationReason, 'invalid_agent_output', 'a repository that is not registered is refused by the schema')
  const none = await runLoop(baseArgs({ repos }), happy({ planner: plan({ tasks: [task('T1', ['x.js'])] }), builder: never('builder') }))
  assert.equal(none.result.terminationReason, 'invalid_agent_output', 'so is a task that names no repository')
})

test('found in review: a revised plan, the scoper\'s questions, pr mode from the configuration, and the runner on resume', async () => {
  const repos = [
    { id: 'app', root: '/tmp/repo', primary: true, access: 'read-write', visibility: 'private' },
    { id: 'textkit', root: '/work/textkit', primary: false, access: 'read-only', visibility: 'public' },
  ]
  const never = role => () => { throw new Error(`${role} must not be called`) }
  const inApp = (t, repo = 'app') => ({ ...t, repo })
  // The plan revised for documentation-only links moves a task into the read-only repository.
  const chain = plan({ tasks: [inApp(task('T1', ['src/a.js', 'CLAUDE.md'])), inApp(task('T2', ['src/b.js', 'CLAUDE.md'], ['T1'])), inApp(task('T3', ['src/c.js', 'docs/s.md'], ['T2'])), inApp(task('T4', ['src/d.js', 'docs/s.md'], ['T3']))] })
  const revised = plan({ tasks: [inApp(task('T1', ['src/a.js']), 'textkit'), inApp(task('T2', ['src/b.js']))] })
  const r = await runLoop(baseArgs({ repos }), happy({ planner: [chain, revised], builder: never('builder'), tester: never('tester') }))
  assert.equal(r.result.terminationReason, 'read_only_repository')
  assert.equal(r.calls[2].label, 'revise plan')

  // The scoper's questions reach the user even when its draft plan has such a task.
  const asked = await runLoop(baseArgs({ repos, path: 'auto' }), happy({
    scoper: { spec: spec({ blockingQuestions: ['Should textkit get slugify first?'] }), plan: plan({ tasks: [inApp(task('T1', ['src/index.js'], [], 'small'), 'textkit')] }), size: 'small', sizeReason: 'one function' },
    builder: never('builder'), tester: never('tester'),
  }))
  assert.equal(asked.result.terminationReason, 'needs_clarification')

  const ms = await runRoadmap({ ...baseArgs({ specPath: 'docs/SPEC.md', mode: 'pr', repos: [repos[0]], dependencies: [] }), requirement: undefined }, happy())
  assert.match(ms.result.detail, /pr mode is not supported/)

  const p = pair()
  try {
    // pr mode from the configuration, reached by building or resuming a plan-only run.
    mkdirSync(join(p.app, '.claude'), { recursive: true })
    writeFileSync(join(p.app, '.claude', 'areteloop.local.json'), JSON.stringify({ mode: 'pr', multiRepo: registered(p) }))
    const planned = prepare({ phase: 'plan', requirement: 'Use the library' }, p.app)
    assert.equal(planned.mode, 'plan')
    writeFileSync(join(p.app, '.git', 'areteloop', 'runs', planned.runId, 'events.jsonl'), JSON.stringify({ role: 'planner', phase: 'plan', iteration: 1, output: { tasks: [] } }) + '\n')
    assert.throws(() => prepare({ phase: 'build' }, p.app), /pr mode is not supported/)
    assert.throws(() => prepare(parseUserArgs('resume', ''), p.app), /pr mode is not supported/)
    assert.equal(sh(p.app, 'git', ['branch', '--show-current']), 'main', 'refused before any branch')

    // The runner follows the run on resume, not the configuration of the moment.
    writeFileSync(join(p.app, '.claude', 'areteloop.local.json'), JSON.stringify({}))
    let err = ''
    const code = await runnerMain(['resume', '--harness', 'codex'], { cwd: p.app, out: () => {}, err: s => { err += s }, adapters: { codex: {} } })
    assert.equal(code, 2)
    assert.match(err, /does not support multiRepo yet/)
  } finally { p.cleanup() }
})

test('agents cannot change areteloop\'s configuration, which grants what they may do', () => {
  const r = tempRepo()
  try {
    for (const path of [join(r.dir, '.claude', 'areteloop.local.json'), join(r.dir, '.claude', 'areteloop.json'), join(CONFIG_HOME, 'areteloop.json')]) {
      assert.ok(denied(write('builder', path, r.dir)), path)
    }
    for (const c of ['echo {} > .claude/areteloop.local.json', 'cp x.json .claude/areteloop.json', 'cd .claude && tee areteloop.local.json < x', `mv x ${CONFIG_HOME}/areteloop.json`]) {
      assert.ok(denied(bash('builder', c, r.dir)), c)
    }
    // Found in a real run: a judge read it with cat, inside a loop over files.
    for (const c of ['cat .claude/areteloop.json', 'for f in a.txt .claude/areteloop.json; do cat $f; done', 'jq . .claude/areteloop.local.json', 'git diff -- .claude/areteloop.json', 'sh -c "cat .claude/areteloop.json"', 'grep mode < .claude/areteloop.json']) {
      for (const role of ['judge', 'builder']) assert.equal(bash(role, c, r.dir), null, `${role}: ${c}`)
    }
    for (const c of ['sed -i s/a/b/ .claude/areteloop.json', 'git checkout -- .claude/areteloop.json', 'git diff --output=.claude/areteloop.json', 'sh -c "echo {} > .claude/areteloop.json"', 'cat x >> .claude/areteloop.local.json', 'rm .claude/areteloop.json', 'ln -sf x .claude/areteloop.local.json']) {
      assert.ok(denied(bash('builder', c, r.dir)), c)
    }
    assert.equal(write('builder', join(r.dir, 'src', 'config.json'), r.dir), null)
  } finally { r.cleanup() }
})
