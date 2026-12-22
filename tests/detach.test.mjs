// The runner's own process: detached runs, what status and stop know of it, and how it is started.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync, rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { prepare, status, statusData, stop, noteRunner, runnerOf } from '../plugin/scripts/state.mjs'
import { main } from '../plugin/runner/cli.mjs'
import { snapshot } from '../plugin/runner/invariants.mjs'
import { tempRepo } from './helpers.mjs'
import { fakeAdapter, fakeBin, CONFIG_OFF } from './fake-tools.mjs'

process.env.CLAUDE_CONFIG_DIR = CONFIG_OFF
const FULL = { limits: {}, models: {}, path: 'full' }
const CLI = fileURLToPath(new URL('../plugin/runner/cli.mjs', import.meta.url))
const HARNESS = new URL('./harness.mjs', import.meta.url).href

// A fake `codex exec` for the definer and planner. With HANG set it records its pid there and never answers.
const fakeCodex = () => fakeBin('codex', `
const fs = require('fs')
if (process.env.HANG) { fs.writeFileSync(process.env.HANG, String(process.pid)); setInterval(() => {}, 1000) }
else import(${JSON.stringify(HARNESS)}).then(({ spec, plan }) => {
  const input = fs.readFileSync(0, 'utf8')
  const arg = n => process.argv[process.argv.indexOf(n) + 1]
  const schema = JSON.parse(fs.readFileSync(arg('--output-schema'), 'utf8'))
  const run = {}
  for (const [k, s] of Object.entries(schema.properties.run.properties)) run[k] = s.const !== undefined ? s.const : k === 'withinBudget' ? true : null
  const body = /areteloop definer/.test(input) ? spec() : plan({ checks: [{ name: 'test', command: 'npm test', kind: 'test', required: true }] })
  fs.writeFileSync(arg('-o'), JSON.stringify({ run, ...body }))
})`)

function cli(args, { cwd, bin, input = '', env = {} }) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } })
    let out = ''
    let err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('close', code => resolve({ code, out, err }))
    child.stdin.end(input)
  })
}

async function until(what, f, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = f(); if (v) return v; await new Promise(r => setTimeout(r, 50)) }
  assert.fail(`timed out waiting for ${what}`)
}
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

test('--detach returns at once with the run id, and the run goes on to its end in the background', async () => {
  const r = tempRepo()
  const bin = fakeCodex()
  try {
    // The text on stdin keeps its quotes, line breaks and options; only its flags at the end are flags.
    const input = 'Add a "sum" function\nthat takes --detach and --harness x as text, not flags.\n--full\n'
    const p = await cli(['plan', '-', '--harness', 'codex', '--detach'], { cwd: r.dir, bin, input })
    assert.equal(p.code, 0, p.err)
    const id = /^Run (\S+) started and goes on in the background \(process \d+\)\./.exec(p.out)[1]
    const log = /^Log: (.*)$/m.exec(p.out)[1]
    await until('the run to end', () => statusData(id, r.dir).run.status !== 'running')
    const d = statusData(id, r.dir)
    assert.equal(d.run.status, 'planned', readFileSync(log, 'utf8'))
    assert.equal(d.run.requirement, 'Add a "sum" function\nthat takes --detach and --harness x as text, not flags.')
    assert.equal(d.runner, null, 'a finished run has no runner')
    await until('the log to have the report', () => /Status: planned/.test(readFileSync(log, 'utf8')))
  } finally { r.cleanup(); rmSync(bin, { recursive: true, force: true }) }
})

test('status shows a working runner, nothing starts beside it, and stop ends it with its agents', async () => {
  const r = tempRepo()
  const bin = fakeCodex()
  const pidFile = join(bin, 'agent.pid')
  try {
    const p = await cli(['run', 'Add sum', '--full', '--harness', 'codex', '--detach'], { cwd: r.dir, bin, env: { HANG: pidFile } })
    assert.equal(p.code, 0, p.err)
    const agent = Number(await until('the agent', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8')))
    const d = statusData(undefined, r.dir)
    const id = d.run.runId
    assert.equal(d.runner.state, 'working')
    assert.match(status(id, r.dir), new RegExp(`^Runner: working \\(process ${d.runner.pid}, codex\\); log .*runner\\.log$`, 'm'))
    for (const args of [['resume'], ['run', 'Another'], ['resume', '--run', id]]) {
      const again = await cli([...args, '--harness', 'codex'], { cwd: r.dir, bin })
      assert.equal(again.code, 2)
      assert.match(again.err, /still being worked on by the areteloop runner/)
    }
    assert.equal(statusData(undefined, r.dir).run.runId, id, 'no other run was made')
    const said = stop(id, r.dir)
    assert.match(said, /is marked stopped\. Its runner and the agents it started were ended\./)
    assert.equal(alive(d.runner.pid), false)
    assert.equal(alive(agent), false)
    assert.equal(statusData(id, r.dir).run.terminationReason, 'stopped_by_user')
  } finally {
    if (existsSync(pidFile)) { const a = Number(readFileSync(pidFile, 'utf8')); if (alive(a)) process.kill(a, 'SIGKILL') }
    r.cleanup(); rmSync(bin, { recursive: true, force: true })
  }
})

test('a runner whose process is gone, or whose pid now belongs to another process, is not working, and stop leaves that process alone', async () => {
  const r = tempRepo()
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  try {
    const a = prepare({ phase: 'plan', requirement: 'x', flags: FULL }, r.dir)
    const file = join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'runner.json')
    const run = () => statusData(a.runId, r.dir).run
    assert.equal(runnerOf(r.dir, run()), null, 'a run the plugin drives has no runner')
    noteRunner(r.dir, a.runId, { pid: other.pid, harness: 'codex' })
    assert.equal(runnerOf(r.dir, run()).state, 'working')
    const m = JSON.parse(readFileSync(file, 'utf8'))
    // The start time could not be read when it was recorded: nothing is claimed, and stop changes nothing.
    writeFileSync(file, JSON.stringify({ ...m, started: null }))
    assert.equal(runnerOf(r.dir, run()).state, 'unknown')
    assert.throws(() => stop(a.runId, r.dir), /cannot be checked from here, so nothing was changed/)
    assert.equal(run().status, 'running')
    // An earlier attempt's runner says nothing about this one.
    writeFileSync(file, JSON.stringify({ ...m, attempt: m.attempt + 1 }))
    assert.equal(runnerOf(r.dir, run()), null)
    writeFileSync(file, JSON.stringify({ ...m, started: m.started - 60000 }))
    assert.equal(runnerOf(r.dir, run()).state, 'gone')
    assert.match(status(a.runId, r.dir), /^Runner: no longer working .*Resume the run to continue it$/m)
    assert.doesNotMatch(stop(a.runId, r.dir), /Its runner/)
    assert.equal(alive(other.pid), true)
  } finally { other.kill('SIGKILL'); r.cleanup() }
})

test('the detached half takes up only the attempt it was started for', async () => {
  const r = tempRepo()
  try {
    let err = ''
    const adapter = fakeAdapter()
    const io = { cwd: r.dir, out: () => {}, err: s => { err += s }, adapters: { codex: adapter } }
    assert.equal(await main(['plan', 'Add sum', '--full', '--harness', 'codex'], io), 0)
    const id = statusData(undefined, r.dir).run.runId
    const calls = adapter.calls.length
    for (const attempt of ['1', '2']) assert.equal(await main(['continue-detached', id, attempt, 'codex', '', '240'], io), 2)
    prepare({ phase: 'define', requirement: 'y', flags: FULL }, r.dir)
    const next = statusData(undefined, r.dir).run.runId
    writeFileSync(join(r.dir, '.git', 'areteloop', 'runs', next, 'args.json'), JSON.stringify({ attempt: 1, args: {} }))
    assert.equal(await main(['continue-detached', next, '2', 'codex', '', '240'], io), 2, 'another attempt')
    assert.equal(adapter.calls.length, calls)
    assert.match(err, /no longer waiting for this runner; nothing was done/)
  } finally { r.cleanup() }
})

test('inside a coding tool\'s sandbox nothing starts, and the message says what to do', async () => {
  const r = tempRepo()
  try {
    // In a sandbox, a second one starts only in the mode of the first.
    for (const [mark, works] of [[{ CODEX_SANDBOX: 'seatbelt' }, 'read-only'], [{ CODEX_SANDBOX_NETWORK_DISABLED: '1' }, 'workspace-write']]) {
      const bin = fakeBin('codex', `process.exit(process.argv.includes('sandbox_mode="${works}"') ? 0 : 71)`)
      const env = { ...process.env, ...mark, PATH: `${bin}:${process.env.PATH}` }
      let err = ''
      const adapter = fakeAdapter()
      assert.equal(await main(['plan', 'Add sum', '--harness', 'codex'], { cwd: r.dir, out: () => {}, err: s => { err += s }, adapters: { codex: adapter }, env }), 2)
      assert.match(err, /cannot start inside a coding tool's sandbox[\s\S]*outside the sandbox/)
      assert.equal(adapter.calls.length, 0)
    }
    assert.equal(existsSync(join(r.dir, '.git', 'areteloop')), false)
  } finally { r.cleanup() }
})

test('a command approved to run outside the sandbox starts, though Codex\'s sandbox variables are still set', async () => {
  const r = tempRepo()
  const bin = fakeBin('codex', 'process.exit(process.argv[2] === "sandbox" ? 0 : 1)')
  try {
    const env = { ...process.env, CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1', PATH: `${bin}:${process.env.PATH}` }
    assert.equal(await main(['plan', 'Add sum', '--full', '--harness', 'codex'], { cwd: r.dir, out: () => {}, err: () => {}, adapters: { codex: fakeAdapter() }, env }), 0)
    assert.equal(env.CODEX_SANDBOX, undefined, 'the agents do not inherit them')
    assert.equal(env.CODEX_SANDBOX_NETWORK_DISABLED, undefined)
  } finally { r.cleanup(); rmSync(bin, { recursive: true, force: true }) }
})

test('the runner keeps the user\'s text exactly, and - takes nothing beside it', async () => {
  const r = tempRepo()
  try {
    const io = { cwd: r.dir, out: () => {}, err: () => {}, adapters: { codex: fakeAdapter() } }
    const text = 'Print "a\tb"\nand support --light'
    assert.equal(await main(['plan', text, '--full', '--harness', 'codex'], io), 0)
    assert.equal(statusData(undefined, r.dir).run.requirement, text)
    let err = ''
    assert.equal(await main(['plan', '-', 'more', '--harness', 'codex'], { ...io, err: s => { err += s }, stdin: () => 'x' }), 2)
    assert.match(err, /nothing else may go with it/)
  } finally { r.cleanup() }
})

test('a run that passed is not told to use pr mode, which the runner refuses', async () => {
  const r = tempRepo()
  try {
    let out = ''
    assert.equal(await main(['run', 'Add sum', '--full', '--harness', 'codex'], { cwd: r.dir, out: s => { out += s }, err: () => {}, adapters: { codex: fakeAdapter() } }), 0)
    assert.match(out, /Status: ready/)
    assert.match(out, /Review the commits on areteloop\/\S+, then merge it yourself\.$/m)
    assert.doesNotMatch(out, /--mode pr/)
  } finally { r.cleanup() }
})

test('refusing pr mode leaves no run behind, and a refused resume leaves the run stopped', async () => {
  const r = tempRepo()
  try {
    let err = ''
    const io = { cwd: r.dir, out: () => {}, err: s => { err += s }, adapters: { codex: fakeAdapter() } }
    assert.equal(await main(['run', 'Add sum', '--mode', 'pr', '--harness', 'codex'], io), 2)
    assert.equal(statusData(undefined, r.dir), null)
    assert.equal(await main(['plan', 'Add sum', '--full', '--harness', 'codex'], io), 0)
    err = ''
    assert.equal(await main(['resume', '--mode', 'pr', '--harness', 'codex'], io), 2)
    assert.match(err, /does not open pull requests yet/)
    assert.equal(statusData(undefined, r.dir).run.status, 'stopped')
  } finally { r.cleanup() }
})

test('a request to stop after the milestone, the keep-awake watcher and the log are not an agent\'s tampering; anything else in the run state is', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'roadmap', requirement: 'x', flags: FULL }, r.dir)
    const dir = join(r.dir, '.git', 'areteloop', 'runs', a.runId)
    const state = () => snapshot(r.dir, a.runId).state
    const before = state()
    stop(a.runId, r.dir, { afterMilestone: true })
    for (const f of ['awake.json', 'sleep.jsonl', 'runner.log']) writeFileSync(join(dir, f), 'x')
    assert.equal(state(), before)
    const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
    // The same size, other content.
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ ...run, mode: 'lacol' }))
    assert.notEqual(state(), before)
    writeFileSync(join(dir, 'run.json'), JSON.stringify(run))
    assert.equal(state(), before)
    writeFileSync(join(dir, 'events.jsonl'), '{}\n')
    assert.notEqual(state(), before)
  } finally { r.cleanup() }
})

test('the runner starts the keep-awake watcher, and says so', async () => {
  const r = tempRepo()
  const on = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
  process.env.CLAUDE_CONFIG_DIR = on
  try {
    let err = ''
    assert.equal(await main(['plan', 'Add sum', '--full', '--harness', 'codex'], { cwd: r.dir, out: () => {}, err: s => { err += s }, adapters: { codex: fakeAdapter() } }), 0)
    assert.match(err, /"keepAwake": false|Could not start the keep-awake|not kept awake on this platform/)
  } finally { process.env.CLAUDE_CONFIG_DIR = CONFIG_OFF; r.cleanup(); rmSync(on, { recursive: true, force: true }) }
})
