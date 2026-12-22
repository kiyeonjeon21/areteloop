// The keep-awake watcher (plugin/scripts/awake.mjs, issue #67). The platform's inhibitor is replaced
// by fake caffeinate and systemd-inhibit executables that log their arguments, so no test keeps the
// machine awake.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdirSync, existsSync, mkdtempSync, rmSync, chmodSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { inhibitor, endReason, slept, onPath, SLEEP_GAP_MS, lastActivity } from '../plugin/scripts/awake.mjs'
import { prepare, statusData, startKeepAwake, stopKeepAwake, activeMs, elapsedMs, finish, stop } from '../plugin/scripts/state.mjs'
import { validateConfig, loadConfig } from '../plugin/scripts/lib.mjs'
import { tempRepo } from './helpers.mjs'

const AWAKE = fileURLToPath(new URL('../plugin/scripts/awake.mjs', import.meta.url))
const STATE = fileURLToPath(new URL('../plugin/scripts/state.mjs', import.meta.url))
const CONFIG_ON = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
const CONFIG_OFF = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
const CONFIG_DISPLAY = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
writeFileSync(join(CONFIG_OFF, 'areteloop.json'), '{"keepAwake": false}\n')
writeFileSync(join(CONFIG_DISPLAY, 'areteloop.json'), '{"keepAwake": "display"}\n')
process.env.CLAUDE_CONFIG_DIR = CONFIG_ON

// A bin directory whose caffeinate and systemd-inhibit log their arguments and then wait.
const BIN = mkdtempSync(join(tmpdir(), 'areteloop-bin-'))
const LOG = join(BIN, 'calls.log')
for (const name of ['caffeinate', 'systemd-inhibit']) {
  writeFileSync(join(BIN, name), `#!/bin/sh\necho "${name} $*" >> "${LOG}"\ntrap 'kill $! 2>/dev/null; exit 0' TERM\nsleep 30 &\nwait\n`)
  chmodSync(join(BIN, name), 0o755)
}
const PATH = `${BIN}:${process.env.PATH}`
process.on('exit', () => { for (const d of [CONFIG_ON, CONFIG_OFF, CONFIG_DISPLAY, BIN]) rmSync(d, { recursive: true, force: true }) })

// Every watcher a test starts is killed when the test ends, so a watcher that never ends fails its
// test instead of keeping the test process alive.
const started = new Set()
const watcher = (args, env = {}) => {
  const w = spawn(process.execPath, [AWAKE, ...args], { stdio: 'ignore', env: { ...process.env, PATH, ...env } })
  started.add(w.pid)
  return w
}
const killAll = () => { for (const pid of started) try { process.kill(pid, 'SIGKILL') } catch {} started.clear() }
process.on('exit', killAll)
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const waitFor = async (cond, ms = 5000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (cond()) return true; await new Promise(r => setTimeout(r, 25)) }
  return cond()
}
const runFile = (dir, id) => join(dir, '.git', 'areteloop', 'runs', id, 'run.json')

test('the inhibitor is caffeinate tied to the watcher on macOS, systemd-inhibit around tail on Linux, and none elsewhere', () => {
  const all = () => true
  assert.deepEqual(inhibitor('darwin', 42, all), { command: 'caffeinate', args: ['-i', '-w', '42'] })
  const linux = inhibitor('linux', 42, all)
  assert.equal(linux.command, 'systemd-inhibit')
  assert.ok(linux.args.includes('--what=idle:sleep') && linux.args.includes('--pid=42'))
  assert.equal(inhibitor('linux', 42, n => n !== 'systemd-inhibit'), null)
  assert.equal(inhibitor('darwin', 42, () => false), null)
  assert.equal(inhibitor('win32', 42, all), null)
  assert.equal(onPath('caffeinate', BIN), true)
  assert.equal(onPath('no-such-tool-areteloop', BIN), false)
})

test('keepAwake "display" also keeps the display on with caffeinate -d, and changes nothing on Linux', () => {
  const all = () => true
  assert.deepEqual(inhibitor('darwin', 42, all, 'display'), { command: 'caffeinate', args: ['-d', '-i', '-w', '42'] })
  assert.deepEqual(inhibitor('darwin', 42, all, true), { command: 'caffeinate', args: ['-i', '-w', '42'] })
  assert.deepEqual(inhibitor('linux', 42, all, 'display'), inhibitor('linux', 42, all, true))
  assert.deepEqual(inhibitor('linux', 42, all, 'display'), inhibitor('linux', 42, all))
  assert.equal(inhibitor('win32', 42, all, 'display'), null)
})

test('keepAwake takes true, false or "display", and nothing else', () => {
  for (const v of [true, false, 'display']) assert.deepEqual(validateConfig({ keepAwake: v }, 'f'), [], String(v))
  for (const v of ['screen', 'Display', 'true', '', 1, 0, null, {}, []]) {
    assert.deepEqual(validateConfig({ keepAwake: v }, 'f'), ['f: keepAwake must be true, false or "display"'], JSON.stringify(v))
  }
})

test('slowChecks takes "afterFast" or "always", and nothing else', () => {
  for (const v of ['afterFast', 'always']) assert.deepEqual(validateConfig({ slowChecks: v }, 'f'), [])
  for (const v of ['never', '', true, null]) assert.deepEqual(validateConfig({ slowChecks: v }, 'f'), ['f: slowChecks must be "afterFast" or "always"'])
})

test('screenChecks takes "always" or "ask", and nothing else (#126)', () => {
  for (const v of ['always', 'ask']) assert.deepEqual(validateConfig({ screenChecks: v }, 'f'), [])
  for (const v of ['never', '', true, null]) assert.deepEqual(validateConfig({ screenChecks: v }, 'f'), ['f: screenChecks must be "always" or "ask"'])
})

test('the watcher ends when the run stops, its state is gone, or nothing was recorded for its idle limit', () => {
  const now = Date.parse('2026-12-06T12:00:00Z')
  assert.equal(endReason({ status: 'running' }, now - 1000, now), '')
  assert.match(endReason({ status: 'needs_review' }, now, now), /needs_review/)
  assert.match(endReason(null, now, now), /gone/)
  assert.match(endReason({ status: 'running' }, now - 3 * 3600 * 1000 - 1, now), /nothing was recorded for 180 minutes/)
  assert.equal(endReason({ status: 'running' }, NaN, now), '')
})

test('a command an agent runs counts as activity, so a long check does not end the watcher', () => {
  // The hook records every agent's Bash calls (#87), in timings.jsonl.
  const dir = mkdtempSync(join(tmpdir(), 'areteloop-act-'))
  try {
    writeFileSync(join(dir, 'events.jsonl'), '')
    const before = lastActivity(dir)
    writeFileSync(join(dir, 'timings.jsonl'), '{}\n')
    assert.ok(lastActivity(dir) >= before)
    rmSync(join(dir, 'events.jsonl'))
    assert.ok(Number.isFinite(lastActivity(dir)), 'timings.jsonl alone is activity')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a tick that came much later than due records the stretch the machine slept', () => {
  const t = Date.parse('2026-12-06T12:00:00Z')
  assert.equal(slept(t, t + 60000, 60000), null)
  assert.equal(slept(t, t + 60000 + SLEEP_GAP_MS, 60000), null)
  assert.deepEqual(slept(t, t + 60000 + 3600000, 60000), { from: '2026-12-06T12:00:00.000Z', to: '2026-12-06T13:00:00.000Z', ms: 3600000 })
})

test('a running watcher keeps its inhibitor while the run works, and ends with it when the run stops', async () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
    writeFileSync(LOG, '')
    const w = watcher([r.dir, a.runId, '40'])
    const marker = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'awake.json')
    assert.ok(await waitFor(() => existsSync(marker) && readFileSync(LOG, 'utf8').length > 0))
    const m = JSON.parse(readFileSync(marker, 'utf8'))
    assert.equal(m.pid, w.pid)
    const expected = process.platform === 'darwin' ? `caffeinate -i -w ${w.pid}` : `systemd-inhibit --what=idle:sleep`
    if (['darwin', 'linux'].includes(process.platform)) assert.match(readFileSync(LOG, 'utf8'), new RegExp(expected))
    await new Promise(res => setTimeout(res, 200))
    assert.ok(alive(w.pid), 'still running while the run works')
    const run = JSON.parse(readFileSync(runFile(r.dir, a.runId), 'utf8'))
    writeFileSync(runFile(r.dir, a.runId), JSON.stringify({ ...run, status: 'needs_review' }))
    assert.ok(await waitFor(() => w.exitCode !== null), 'ended after the run stopped for a person')
    assert.equal(existsSync(marker), false)
    const inhibitorGone = spawnSync('pgrep', ['-f', `${BIN}/caffeinate|${BIN}/systemd-inhibit`]).stdout.toString().trim()
    assert.equal(inhibitorGone, '', 'the inhibitor ended with it')
  } finally { killAll(); r.cleanup() }
})

test('a watcher reads keepAwake from the configuration, and "display" keeps the display on as well', async () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
    writeFileSync(LOG, '')
    const w = watcher([r.dir, a.runId, '60000'], { CLAUDE_CONFIG_DIR: CONFIG_DISPLAY })
    const marker = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'awake.json')
    assert.ok(await waitFor(() => existsSync(marker) && readFileSync(LOG, 'utf8').length > 0))
    if (process.platform === 'darwin') assert.match(readFileSync(LOG, 'utf8'), new RegExp(`caffeinate -d -i -w ${w.pid}`))
    if (process.platform === 'linux') assert.match(readFileSync(LOG, 'utf8'), /systemd-inhibit --what=idle:sleep/)
  } finally { killAll(); r.cleanup() }
})

test('the start line offers "display" by default, and says the display stays on when it is set', async () => {
  const r = tempRepo()
  const savedPath = process.env.PATH
  process.env.PATH = PATH
  try {
    const startOne = () => {
      const a = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
      const line = startKeepAwake(r.dir, a.runId, { extraArgs: ['60000'] })
      return { line, marker: join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'awake.json') }
    }
    const base = /keeps the machine from idle sleep; a closed laptop lid still sleeps it[\s\S]*"keepAwake": false/
    const d = startOne()
    if (['darwin', 'linux'].includes(process.platform)) {
      assert.match(d.line, base)
      assert.match(d.line, /The screen may still turn off and the session may lock; for checks that open a GUI, set "keepAwake": "display"\./)
    }
    assert.ok(await waitFor(() => existsSync(d.marker)))
    started.add(JSON.parse(readFileSync(d.marker, 'utf8')).pid)

    process.env.CLAUDE_CONFIG_DIR = CONFIG_DISPLAY
    const s = startOne()
    if (['darwin', 'linux'].includes(process.platform)) {
      assert.match(s.line, base)
      assert.doesNotMatch(s.line, /The screen may still turn off and the session may lock/)
      assert.doesNotMatch(s.line, /set "keepAwake": "display"/i)
    }
    if (process.platform === 'darwin') assert.match(s.line, /caffeinate keeps the machine from idle sleep[\s\S]*keeps the display on as well \("keepAwake": "display"\)/)
    if (process.platform === 'linux') assert.match(s.line, /"keepAwake": "display" is set, but whether it keeps the screen on here is unverified/)
    assert.ok(await waitFor(() => existsSync(s.marker)))
    started.add(JSON.parse(readFileSync(s.marker, 'utf8')).pid)

  } finally {
    process.env.PATH = savedPath
    process.env.CLAUDE_CONFIG_DIR = CONFIG_ON
    killAll()
    r.cleanup()
  }
})

test('the start line for "display" says what each platform does, on any host', async () => {
  const r = tempRepo()
  const savedPath = process.env.PATH
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  process.env.PATH = PATH
  process.env.CLAUDE_CONFIG_DIR = CONFIG_DISPLAY
  try {
    const lineOn = async name => {
      Object.defineProperty(process, 'platform', { ...platform, value: name })
      const a = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
      const line = startKeepAwake(r.dir, a.runId, { extraArgs: ['60000'] })
      Object.defineProperty(process, 'platform', platform)
      const marker = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'awake.json')
      assert.ok(await waitFor(() => existsSync(marker)))
      started.add(JSON.parse(readFileSync(marker, 'utf8')).pid)
      return line
    }
    const linux = await lineOn('linux')
    assert.match(linux, /^While the run works, systemd-inhibit keeps the machine from idle sleep; a closed laptop lid still sleeps it[\s\S]*"keepAwake": false/)
    assert.match(linux, /"keepAwake": "display" is set, but whether it keeps the screen on here is unverified\./)
    assert.doesNotMatch(linux, /keeps the display on as well/)
    const darwin = await lineOn('darwin')
    assert.match(darwin, /^While the run works, caffeinate keeps the machine from idle sleep[\s\S]*keeps the display on as well \("keepAwake": "display"\)[\s\S]*"keepAwake": false/)
    assert.doesNotMatch(darwin, /unverified/)
  } finally {
    Object.defineProperty(process, 'platform', platform)
    process.env.PATH = savedPath
    process.env.CLAUDE_CONFIG_DIR = CONFIG_ON
    killAll()
    r.cleanup()
  }
})

test('a later configuration file overrides keepAwake "display", in both directions', () => {
  const r = tempRepo()
  const user = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
  process.env.CLAUDE_CONFIG_DIR = user
  try {
    mkdirSync(join(r.dir, '.claude'), { recursive: true })
    const project = join(r.dir, '.claude', 'areteloop.json')
    const local = join(r.dir, '.claude', 'areteloop.local.json')
    const keepAwake = () => { const { config, errors } = loadConfig(r.dir); assert.deepEqual(errors, []); return config.keepAwake }
    assert.equal(keepAwake(), true)
    writeFileSync(join(user, 'areteloop.json'), '{"keepAwake": "display"}\n')
    assert.equal(keepAwake(), 'display')
    writeFileSync(project, '{"keepAwake": false}\n')
    assert.equal(keepAwake(), false)
    writeFileSync(local, '{"keepAwake": "display"}\n')
    assert.equal(keepAwake(), 'display')
    writeFileSync(local, '{"keepAwake": true}\n')
    assert.equal(keepAwake(), true)
    writeFileSync(local, '{}\n')
    assert.equal(keepAwake(), false)
  } finally {
    process.env.CLAUDE_CONFIG_DIR = CONFIG_ON
    rmSync(user, { recursive: true, force: true })
    r.cleanup()
  }
})

test('when the watcher cannot start on macOS, the line names the caffeinate command to run by hand', () => {
  const r = tempRepo()
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  try {
    // An argument with a NUL byte makes spawn throw before any process starts.
    const fail = () => startKeepAwake(r.dir, prepare({ phase: 'plan', requirement: 'x' }, r.dir).runId, { extraArgs: ['\0'] })
    assert.match(fail(), /^Could not start the keep-awake watcher[\s\S]*run `caffeinate -i` in a terminal/)
    process.env.CLAUDE_CONFIG_DIR = CONFIG_DISPLAY
    assert.match(fail(), /^Could not start the keep-awake watcher[\s\S]*run `caffeinate -d -i` in a terminal/)
  } finally {
    Object.defineProperty(process, 'platform', platform)
    process.env.CLAUDE_CONFIG_DIR = CONFIG_ON
    r.cleanup()
  }
})

test('a watcher whose run went quiet for the idle limit, or whose state is gone, ends by itself', async () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
    const quiet = watcher([r.dir, a.runId, '40', '1'])
    assert.ok(await waitFor(() => quiet.exitCode !== null), 'idle')
    const b = prepare({ phase: 'plan', requirement: 'y' }, r.dir)
    const orphan = watcher([r.dir, b.runId, '40'])
    await new Promise(res => setTimeout(res, 150))
    rmSync(join(r.dir, '.git', 'areteloop', 'runs', b.runId), { recursive: true, force: true })
    assert.ok(await waitFor(() => orphan.exitCode !== null), 'state gone')
  } finally { killAll(); r.cleanup() }
})

test('prepare starts one watcher per run unless keepAwake is false, and finishing or stopping the run ends it', async () => {
  const r = tempRepo()
  const savedPath = process.env.PATH
  process.env.PATH = PATH
  try {
    const a = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
    const marker = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'awake.json')
    // A long tick, so only finishing or stopping the run can end these watchers within the test.
    const line = startKeepAwake(r.dir, a.runId, { extraArgs: ['60000'] })
    if (['darwin', 'linux'].includes(process.platform)) assert.match(line, /keeps the machine from idle sleep; a closed laptop lid still sleeps it[\s\S]*"keepAwake": false/)
    assert.ok(await waitFor(() => existsSync(marker)))
    const pid = JSON.parse(readFileSync(marker, 'utf8')).pid
    started.add(pid)
    assert.equal(startKeepAwake(r.dir, a.runId, { extraArgs: ['60000'] }), '', 'one watcher per run')
    finish(a.runId, () => ({ status: 'planned', terminationReason: 'plan_only' }), r.dir)
    assert.ok(await waitFor(() => !alive(pid)), 'finishing ends it')

    const b = prepare({ phase: 'plan', requirement: 'y' }, r.dir)
    startKeepAwake(r.dir, b.runId, { extraArgs: ['60000'] })
    const mb = join(r.dir, '.git', 'areteloop', 'runs', b.runId, 'awake.json')
    assert.ok(await waitFor(() => existsSync(mb)))
    const pb = JSON.parse(readFileSync(mb, 'utf8')).pid
    started.add(pb)
    stop(b.runId, r.dir)
    assert.ok(await waitFor(() => !alive(pb)), '/areteloop:stop ends it')
    assert.equal(stopKeepAwake(r.dir, b.runId), false, 'nothing left to stop')

    process.env.CLAUDE_CONFIG_DIR = CONFIG_OFF
    const c = prepare({ phase: 'plan', requirement: 'z' }, r.dir)
    assert.equal(startKeepAwake(r.dir, c.runId, { extraArgs: ['40'] }), '')
    await new Promise(res => setTimeout(res, 300))
    assert.equal(existsSync(join(r.dir, '.git', 'areteloop', 'runs', c.runId, 'awake.json')), false)
  } finally {
    process.env.PATH = savedPath
    process.env.CLAUDE_CONFIG_DIR = CONFIG_ON
    killAll()
    r.cleanup()
  }
})

test('time the machine slept is not working time, and the status says how much was left out', () => {
  const run = { history: [{ startedAt: '2026-12-06T10:00:00Z', endedAt: '2026-12-06T14:00:00Z' }] }
  const s = [{ from: Date.parse('2026-12-06T11:00:00Z'), to: Date.parse('2026-12-06T13:00:00Z') }]
  assert.equal(elapsedMs(run, Date.now(), s), 2 * 3600000)
  assert.equal(activeMs(run, '2026-12-06T12:00:00Z', '2026-12-06T14:00:00Z', Date.now(), s), 3600000)
  // Sleep outside the attempt does not count against it.
  assert.equal(elapsedMs(run, Date.now(), [{ from: Date.parse('2026-12-06T15:00:00Z'), to: Date.parse('2026-12-06T16:00:00Z') }]), 4 * 3600000)
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
    const dir = join(r.dir, '.git', 'areteloop', 'runs', a.runId)
    const start = Date.parse(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).history[0].startedAt)
    appendFileSync(join(dir, 'sleep.jsonl'), JSON.stringify({ from: new Date(start + 1000).toISOString(), to: new Date(start + 1000 + 25 * 60000).toISOString(), ms: 25 * 60000 }) + '\n')
    const d = statusData(a.runId, r.dir)
    assert.equal(d.budget.sleptMs, 25 * 60000)
    const text = execFileSync('node', [STATE, 'status', a.runId], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_OFF } })
    assert.match(text, /not counting 25 min the machine slept/)
  } finally { r.cleanup() }
})

test('prepare prints its warnings and the keep-awake line, so the user sees them', () => {
  // The warnings were stored with the run but never printed (found with #67).
  const r = tempRepo()
  try {
    mkdirSync(join(r.dir, '.claude'))
    writeFileSync(join(r.dir, '.claude', 'areteloop.json'), '{"notifyCommand": "echo hi"}\n')
    execFileSync('git', ['add', '.'], { cwd: r.dir }); execFileSync('git', ['commit', '-qm', 'cfg'], { cwd: r.dir })
    const out = JSON.parse(execFileSync('node', [STATE, 'prepare', 'plan'], { cwd: r.dir, input: 'Add x', encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_OFF } }))
    assert.ok(out.warnings.some(w => /notifyCommand is ignored here/.test(w)))
    assert.equal(out.keepAwake, undefined, 'turned off')
  } finally { r.cleanup() }
})
