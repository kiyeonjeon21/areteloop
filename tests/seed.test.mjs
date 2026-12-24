// Parallel lanes get the main checkout's build output (#141): plugin/scripts/seed.mjs, against
// throwaway repositories with real worktrees.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, lstatSync, symlinkSync, utimesSync, rmSync, realpathSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { tempRepo, sh } from './helpers.mjs'
import { seedLane, laneOf, canClone } from '../plugin/scripts/seed.mjs'
import { validateConfig, loadConfig } from '../plugin/scripts/lib.mjs'
import { status } from '../plugin/scripts/state.mjs'

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin')
const RUN = '20261224-000000-abcd'
const OLD = new Date('2026-01-02T03:04:05.000Z')

function put(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

// A running run in a repository with an ignored, built target/ and lanes to seed.
function fixture({ laneSeed = ['target'], lanes = ['wf_1-2'], runStatus = 'running' } = {}) {
  const r = tempRepo()
  const dir = realpathSync(r.dir)
  put(join(dir, '.gitignore'), '/target\n/.cache\nlinked\n')
  put(join(dir, 'crates/a/src.rs'), 'fn main() {}\n')
  sh(dir, 'git', ['add', '-A'])
  sh(dir, 'git', ['commit', '-qm', 'project'])
  put(join(dir, '.git/info/exclude'), '.claude/\n')
  put(join(dir, '.claude/areteloop.json'), JSON.stringify({ laneSeed }))
  put(join(dir, 'target/debug/deps/lib.a'), 'compiled')
  for (const p of ['target/debug/deps/lib.a', 'target/debug/deps']) utimesSync(join(dir, p), OLD, OLD)
  const runPath = join(dir, '.git/areteloop/runs', RUN)
  put(join(runPath, 'run.json'), JSON.stringify({ runId: RUN, status: runStatus, mode: 'local', history: [{ phase: 'all', startedAt: '2026-12-24T00:00:00.000Z', pluginVersion: '0.20.0' }], repo: { root: dir } }))
  put(join(dir, '.git/areteloop/current'), RUN)
  for (const l of lanes) sh(dir, 'git', ['worktree', 'add', '-q', '-b', `worktree-${l}`, join(dir, '.claude/worktrees', l)])
  const lane = (l = lanes[0]) => join(dir, '.claude/worktrees', l)
  const head = sh(dir, 'git', ['rev-parse', 'HEAD']).trim()
  const call = (over = {}) => ({ hook_event_name: 'PreToolUse', agent_type: 'areteloop:builder', tool_name: 'Bash', tool_input: { command: `git reset --keep ${head}` }, cwd: lane(), ...over })
  return { ...r, dir, runPath, lane, head, call }
}

const CLONES = (() => {
  const f = fixture()
  try { return !seedLane(f.call()).directories[0].skipped } finally { f.cleanup() }
})()
// Every macOS that runs these tests has APFS; Linux needs Btrfs, XFS or the like.
if (process.platform === 'darwin') assert.ok(CLONES, 'macOS clones')
const needsClones = CLONES ? {} : { skip: 'this file system cannot clone files' }
const holdings = f => readdirSync(join(f.dir, '.git/worktrees', 'wf_1-2')).filter(n => n.startsWith('areteloop'))

test('a lane gets a clone of the directories laneSeed names, with their modification times', needsClones, () => {
  const f = fixture({ laneSeed: ['target/'], lanes: ['wf_1-2', 'wf_1-3'] })
  try {
    for (const l of ['wf_1-2', 'wf_1-3']) {
      const rec = seedLane(f.call({ cwd: f.lane(l) }))
      assert.deepEqual(rec.directories.map(d => [d.path, d.skipped]), [['target', undefined]])
      const file = join(f.lane(l), 'target/debug/deps/lib.a')
      assert.equal(readFileSync(file, 'utf8'), 'compiled')
      // Cargo takes the copy's time for the build's time: a new time would make old output look current.
      assert.equal(statSync(file).mtimeMs, OLD.getTime())
      assert.equal(statSync(dirname(file)).mtimeMs, OLD.getTime())
    }
    // Each lane has its own: writing in one changes neither the other nor the main checkout.
    writeFileSync(join(f.lane(), 'target/debug/deps/lib.a'), 'lane')
    assert.equal(readFileSync(join(f.lane('wf_1-3'), 'target/debug/deps/lib.a'), 'utf8'), 'compiled')
    assert.equal(readFileSync(join(f.dir, 'target/debug/deps/lib.a'), 'utf8'), 'compiled')
    assert.deepEqual(holdings(f), [])
    assert.equal(sh(f.lane(), 'git', ['status', '--porcelain']), '')
    assert.match(status(RUN, f.dir), /Build output for parallel lanes: target cloned into 2 lane\(s\), at most [\d.]+ s each/)
  } finally { f.cleanup() }
})

test('a lane is seeded once, also when its builder removes the directory and repeats the step', needsClones, () => {
  const f = fixture()
  try {
    assert.ok(seedLane(f.call()))
    rmSync(join(f.lane(), 'target'), { recursive: true })
    assert.equal(seedLane(f.call()), null)
    assert.equal(existsSync(join(f.lane(), 'target')), false)
  } finally { f.cleanup() }
})

test('only the first step of a builder in a lane of the running run seeds', () => {
  const f = fixture()
  try {
    assert.equal(laneOf(f.call()).id, 'wf_1-2')
    assert.ok(laneOf(f.call({ cwd: join(f.lane(), 'crates/a') })), 'from inside the lane')
    assert.ok(laneOf(f.call({ tool_input: { command: `cd . && git reset --keep ${f.head} && git status` } })))
    for (const over of [
      { agent_type: 'areteloop:tester' }, { agent_type: undefined }, { agent_type: 'general-purpose' },
      { tool_name: 'Edit' }, { cwd: f.dir },
      ...['git status', 'git reset --hard HEAD', `echo git reset --keep ${f.head}`, 'git reset --keep HEAD~1', 'git reset --keep main'].map(command => ({ tool_input: { command } })),
    ]) assert.equal(laneOf(f.call(over)), null, JSON.stringify(over))
    const outside = join(dirname(f.dir), `outside-${process.pid}`)
    sh(f.dir, 'git', ['worktree', 'add', '-q', '-b', 'other', outside])
    try { assert.equal(laneOf(f.call({ cwd: outside })), null, 'a worktree of the user') } finally { rmSync(outside, { recursive: true, force: true }) }
  } finally { f.cleanup() }
  const ended = fixture({ runStatus: 'stopped' })
  try { assert.equal(laneOf(ended.call()), null, 'no run is working') } finally { ended.cleanup() }
})

test('without laneSeed nothing is cloned or recorded', () => {
  const f = fixture({ laneSeed: [] })
  try {
    assert.equal(seedLane(f.call()), null)
    assert.equal(existsSync(join(f.lane(), 'target')), false)
    assert.equal(existsSync(join(f.runPath, 'seeds')), false)
    assert.doesNotMatch(status(RUN, f.dir), /Build output/)
  } finally { f.cleanup() }
})

test('a directory is cloned only when it is ignored, untracked, plain, and not in the lane yet', () => {
  const f = fixture({ laneSeed: ['crates', 'missing', 'linked', 'linked/inner', 'target', '.cache', 'nowhere/target'] })
  try {
    put(join(f.dir, 'elsewhere/inner/x'), 'x')
    symlinkSync(join(f.dir, 'elsewhere'), join(f.dir, 'linked'))
    put(join(f.lane(), 'target/own'), 'the lane\'s own')
    put(join(f.dir, '.cache/tracked'), 'x')
    sh(f.dir, 'git', ['add', '-f', '.cache/tracked'])
    put(join(f.dir, 'nowhere/target/x'), 'x')
    writeFileSync(join(f.dir, '.gitignore'), '/target\n/.cache\nlinked\nnowhere\n')
    const rec = seedLane(f.call(), { cloneable: () => true, clone: () => assert.fail('nothing may be cloned') })
    assert.deepEqual(rec.directories, [
      { path: 'crates', skipped: 'git does not ignore it, or tracks files in it' },
      { path: 'missing', skipped: 'the main checkout does not have it yet' },
      { path: 'linked', skipped: 'it is not a plain directory of the repository' },
      { path: 'linked/inner', skipped: 'it is not a plain directory of the repository' },
      { path: 'target', skipped: 'the lane already has it' },
      { path: '.cache', skipped: 'git does not ignore it, or tracks files in it' },
      { path: 'nowhere/target', skipped: 'its parent directory is not in the lane' },
    ])
    assert.equal(readFileSync(join(f.lane(), 'target/own'), 'utf8'), 'the lane\'s own')
  } finally { f.cleanup() }
})

test('where files cannot be cloned, nothing is copied instead', () => {
  const f = fixture()
  try {
    const rec = seedLane(f.call(), { cloneable: () => false, clone: () => assert.fail('must not copy') })
    assert.deepEqual(rec.directories, [{ path: 'target', skipped: 'this file system cannot clone it' }])
    assert.equal(existsSync(join(f.lane(), 'target')), false)
    assert.match(status(RUN, f.dir), /Build output for parallel lanes: target not into 1 lane\(s\): this file system cannot clone it/)
  } finally { f.cleanup() }
})

test('on macOS, another volume or another file system than APFS cannot be cloned to', { skip: process.platform !== 'darwin' }, () => {
  // `cp -c` would make a plain copy there and report success.
  assert.equal(canClone(PLUGIN, PLUGIN), true)
  assert.equal(canClone(PLUGIN, '/System/Volumes/Preboot'), false, 'another volume, also APFS')
  assert.equal(canClone(PLUGIN, '/dev'), false)
  assert.equal(canClone('/dev', '/dev'), false, 'one volume, not APFS')
})

test('a clone that is cut off leaves no half directory behind', () => {
  const f = fixture()
  try {
    let during
    const rec = seedLane(f.call(), {
      cloneable: () => true,
      clone: (src, dest) => { put(join(dest, 'debug/half'), 'x'); during = existsSync(join(f.lane(), 'target')); throw new Error('spawnSync cp ETIMEDOUT') },
    })
    assert.equal(during, false, 'the lane never sees a directory still being cloned')
    assert.deepEqual(rec.directories, [{ path: 'target', skipped: 'the clone failed: spawnSync cp ETIMEDOUT' }])
    assert.equal(existsSync(join(f.lane(), 'target')), false)
    assert.deepEqual(holdings(f), [])
  } finally { f.cleanup() }
})

test('laneSeed takes plain directories inside the repository; the last file wins', () => {
  for (const ok of [[], ['target'], ['target/', 'crates/x/target', '.build']]) assert.deepEqual(validateConfig({ laneSeed: ok }, 'c'), [], JSON.stringify(ok))
  for (const bad of ['target', ['/tmp/x'], ['../other/target'], ['a/../../b'], [''], ['.'], ['./target'], ['.git'], ['.git/hooks'], ['.Claude/worktrees'], ['*'], ['a//b'], ['a\nb'], [1], Array(11).fill('target')]) {
    assert.match(validateConfig({ laneSeed: bad }, 'c').join(), /laneSeed must be a list/, JSON.stringify(bad))
  }
  const f = fixture({ laneSeed: ['target/', 'target'] })
  try {
    assert.deepEqual(loadConfig(f.dir).config.laneSeed, ['target'])
    writeFileSync(join(f.dir, '.claude/areteloop.local.json'), '{"laneSeed":[]}')
    assert.deepEqual(loadConfig(f.dir).config.laneSeed, [], 'this machine can turn it off')
  } finally { f.cleanup() }
})

test('the hook is one of its own, only for a lane\'s first step, and never answers', () => {
  const entries = JSON.parse(readFileSync(join(PLUGIN, 'hooks/hooks.json'), 'utf8')).hooks.PreToolUse
  const seed = entries.flatMap(e => e.hooks.map(h => ({ ...h, matcher: e.matcher }))).filter(h => h.command.includes('seed.mjs'))
  assert.equal(seed.length, 1)
  assert.equal(seed[0].matcher, 'Bash')
  assert.equal(seed[0].if, 'Bash(git reset --keep *)')
  assert.ok(seed[0].timeout >= 300)
  assert.ok(entries.some(e => e.hooks.length === 1 && e.hooks[0].command.includes('hook.mjs') && e.hooks[0].timeout === 20), 'the guard keeps its own entry')
  const f = fixture()
  const run = input => spawnSync('node', [join(PLUGIN, 'scripts/seed.mjs')], { input, encoding: 'utf8' })
  try {
    for (const input of [JSON.stringify(f.call()), JSON.stringify(f.call({ cwd: '/nonexistent' })), 'not json']) {
      const out = run(input)
      assert.equal(out.status, 0)
      assert.equal(out.stdout, '')
    }
    assert.equal(existsSync(join(f.lane(), 'target')), CLONES)
    if (CLONES) assert.ok(lstatSync(join(f.lane(), 'target')).isDirectory())
  } finally { f.cleanup() }
})
