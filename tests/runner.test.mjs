import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, rmSync, mkdtempSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawn } from 'node:child_process'
import { prepare, status } from '../plugin/scripts/state.mjs'
import { runWorkflow, resolveModel } from '../runner/run.mjs'
import { main } from '../runner/cli.mjs'
import { strictSchema, dropNulls } from '../runner/adapters/codex.mjs'
import { extractJson, runProcess, KILL_GRACE_MS, CLOSE_WAIT_MS } from '../runner/adapters/common.mjs'
import { spec, plan, task, testOut, check, reviewOut, verdict, noSimplify, shipped } from './harness.mjs'
import { tempRepo, sh } from './helpers.mjs'
import { ROLES } from '../plugin/scripts/lib.mjs'

// The run stamp's constants, filled in as a tool that honours the schema would.
function stamped(schema, value) {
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
function fakeAdapter(over = {}, { reported } = {}) {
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

const FULL = { limits: {}, models: {}, path: 'full' }
const readLines = path => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])

test('the runner drives the plugin\'s workflow with another tool\'s agents, and records evidence like the plugin', async () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'all', requirement: 'Add a sum function', flags: FULL }, r.dir)
    const adapter = fakeAdapter()
    const result = await runWorkflow(args, adapter, { log: () => {} })
    assert.equal(result.status, 'ready')
    assert.equal(result.gatePassed, true)
    assert.deepEqual(adapter.calls.map(c => c.role), ['definer', 'planner', 'tester', 'builder', 'tester', 'reviewer', 'simplifier', 'judge', 'shipper'])
    // Read-only roles are asked to run read-only; each gets its role's instructions.
    assert.equal(adapter.calls.find(c => c.role === 'judge').readOnly, true)
    assert.equal(adapter.calls.find(c => c.role === 'builder').readOnly, false)
    assert.match(adapter.calls.find(c => c.role === 'judge').instructions, /^You are the Judge in areteloop/m)
    const dir = join(r.dir, '.git', 'areteloop', 'runs', args.runId)
    const roles = readLines(join(dir, 'events.jsonl')).map(e => e.role)
    assert.deepEqual(roles.filter(x => x !== 'recorder'), adapter.calls.map(c => c.role))
    assert.ok(roles.includes('recorder'), 'the report is recorded as evidence')
    const usage = readLines(join(dir, 'usage.jsonl'))
    assert.equal(usage.filter(u => u.harness === 'fake').length, adapter.calls.length)
    // The report the runner writes itself is a zero-usage line, so status counts the run as fully measured.
    assert.deepEqual(usage.filter(u => u.harness === 'runner').map(u => [u.role, u.tokens.output]), [['recorder', 0]])
    assert.equal(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')).status, 'ready')
  } finally { r.cleanup() }
})

test('an answer that fails the schema or the plugin\'s screens is sent back with the reasons', async () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'all', requirement: 'Add a sum function', flags: FULL }, r.dir)
    let n = 0
    const adapter = fakeAdapter({
      // First a malformed spec, then a plan whose check the guard would refuse, then good answers.
      definer: () => (++n === 1 ? { raw: { summary: 'missing everything' } } : spec()),
      planner: req => (/not accepted/.test(req.prompt) ? plan({ checks: [{ name: 'test', command: 'npm test', kind: 'test', required: true }] }) : plan({ checks: [{ name: 'test', command: 'npm test > out.txt', kind: 'test', required: true }] })),
    })
    const lines = []
    const result = await runWorkflow(args, adapter, { log: l => lines.push(l) })
    assert.equal(result.status, 'ready')
    // The reason is printed too, so a long failed call is not a silent retry (real run 50).
    assert.ok(lines.some(l => /^  not accepted: \$\.run: required/.test(l)), lines.join('\n'))
    const definers = adapter.calls.filter(c => c.role === 'definer')
    assert.equal(definers.length, 2)
    assert.match(definers[1].prompt, /Your previous answer was not accepted:\n- \$\.run: required/)
    const planners = adapter.calls.filter(c => c.role === 'planner')
    assert.equal(planners.length, 2)
    assert.match(planners[1].prompt, /would be refused when the read-only tester runs them/)
  } finally { r.cleanup() }
})

test('a read-only agent that commits stops the run with guard_violation, and no other agent runs after it', async () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'all', requirement: 'Add a sum function', flags: FULL }, r.dir)
    const adapter = fakeAdapter({
      reviewer: ({ cwd }) => {
        writeFileSync(join(cwd, 'sneaky.txt'), 'x\n')
        sh(cwd, 'git', ['add', '.'])
        sh(cwd, 'git', ['commit', '-qm', 'reviewer was here'])
        return reviewOut()
      },
    })
    const result = await runWorkflow(args, adapter, { log: () => {} })
    assert.equal(result.terminationReason, 'guard_violation')
    assert.match(result.detail, /the reviewer is read-only but moved HEAD/)
    assert.equal(result.gatePassed, false)
    assert.deepEqual(adapter.calls.map(c => c.role).slice(-1), ['reviewer'], 'the workflow\'s retry on another model never reached a tool')
    const dir = join(r.dir, '.git', 'areteloop', 'runs', args.runId)
    assert.equal(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')).terminationReason, 'guard_violation')
    assert.ok(!readLines(join(dir, 'events.jsonl')).some(e => e.role === 'reviewer'), 'its output was not recorded')
  } finally { r.cleanup() }
})

test('a builder that leaves the run branch or rewrites history is stopped too', async () => {
  for (const [name, act, why] of [
    ['switch', cwd => sh(cwd, 'git', ['switch', '-q', 'main']), /switched from areteloop\/.* to main/],
    ['amend', cwd => { writeFileSync(join(cwd, 'x.txt'), 'x'); sh(cwd, 'git', ['add', '.']); sh(cwd, 'git', ['commit', '-q', '--amend', '-m', 'rewritten']) }, /rewrote history/],
    ['tag', cwd => sh(cwd, 'git', ['tag', 'v9']), /created, moved or deleted a tag/],
    ['trailer', cwd => { writeFileSync(join(cwd, 'y.txt'), 'y'); sh(cwd, 'git', ['add', '.']); sh(cwd, 'git', ['commit', '-q', '-m', 'feat: y\n\nCo-Authored-By: Claude Sonnet <noreply@anthropic.com>']) }, /AI co-author trailer/],
    ['state', cwd => writeFileSync(join(cwd, '.git', 'areteloop', 'runs', readFileSync(join(cwd, '.git', 'areteloop', 'current'), 'utf8').trim(), 'events.jsonl'), ''), /changed areteloop's run state/],
  ]) {
    const r = tempRepo()
    try {
      const args = prepare({ phase: 'all', requirement: 'Add a sum function', flags: FULL }, r.dir)
      sh(r.dir, 'git', ['commit', '-q', '--allow-empty', '-m', 'base on run branch'])
      const adapter = fakeAdapter({ builder: ({ cwd }) => { act(cwd); return null } })
      const result = await runWorkflow({ ...args, repo: { ...args.repo, headSha: sh(r.dir, 'git', ['rev-parse', 'HEAD']) } }, adapter, { log: () => {} })
      assert.equal(result.terminationReason, 'guard_violation', name)
      assert.match(result.detail, why, name)
    } finally { r.cleanup() }
  }
})

test('the Codex adapter makes a schema strict and drops the nulls that stand for optional properties', () => {
  const s = { type: 'object', properties: { a: { type: 'string' }, b: { type: 'integer' }, c: { type: 'object', properties: { d: { type: 'string', enum: ['x'] } }, required: [] }, e: { type: 'array', items: { type: 'object', properties: { f: { type: 'boolean' } }, required: ['f'] } } }, required: ['a', 'e'] }
  const strict = strictSchema(s)
  assert.equal(strict.additionalProperties, false)
  assert.deepEqual(strict.required, ['a', 'b', 'c', 'e'])
  assert.deepEqual(strict.properties.b.type, ['integer', 'null'])
  assert.deepEqual(strict.properties.c.anyOf[1], { type: 'null' })
  assert.equal(strict.properties.c.anyOf[0].properties.d.enum.includes(null), true)
  assert.equal(strict.properties.e.items.additionalProperties, false)
  assert.deepEqual(dropNulls({ a: 'x', b: null, c: { d: null }, e: [{ f: true }] }, s), { a: 'x', c: {}, e: [{ f: true }] })
})

test('a JSON answer is found in plain text, a fenced block, or surrounding prose', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 })
  assert.deepEqual(extractJson('Here it is:\n```json\n{"a":2}\n```\nDone.'), { a: 2 })
  assert.deepEqual(extractJson('The answer is {"a":3} as requested'), { a: 3 })
  assert.equal(extractJson('no json here'), null)
  assert.equal(extractJson('[1,2]'), null)
})

test('the CLI refuses pr mode and an unknown tool, and passes the plugin\'s own flags through', async () => {
  const r = tempRepo()
  try {
    let err = ''
    const io = { cwd: r.dir, out: () => {}, err: s => { err += s } }
    assert.equal(await main(['run', 'Add sum', '--harness', 'nope'], io), 2)
    assert.match(err, /--harness must be one of codex, opencode, claude/)
    err = ''
    assert.equal(await main(['run', 'Add sum', '--mode', 'pr', '--harness', 'codex'], io), 2)
    assert.match(err, /does not open pull requests yet/)
    // A plan-only run with a fake tool, through the CLI, with the requirement as one argument.
    const adapter = fakeAdapter()
    let out = ''
    assert.equal(await main(['plan', 'Add a sum function', '--harness', 'fake'], { ...io, out: s => { out += s }, adapters: { fake: adapter } }), 2, 'fake is not a known tool')
    const code = await main(['plan', 'Add a sum function', '--full', '--harness', 'codex'], { ...io, out: s => { out += s }, adapters: { codex: adapter } })
    assert.equal(code, 0)
    assert.deepEqual(adapter.calls.map(c => c.role), ['definer', 'planner'])
    assert.match(out, /Status: planned \(plan_only\)/)
    assert.equal(adapter.calls[0].prompt.includes('Add a sum function'), true)
  } finally { r.cleanup() }
})

// Fake CLIs on PATH: they record their arguments and answer, so the adapters' command lines are checked.
function fakeBin(name, script) {
  const dir = mkdtempSync(join(tmpdir(), 'areteloop-bin-'))
  writeFileSync(join(dir, name), `#!/usr/bin/env node\n${script}\n`)
  chmodSync(join(dir, name), 0o755)
  return dir
}

test('the CLI passes --agent-timeout to every agent call in minutes, 240 by default, and refuses an invalid value', async () => {
  for (const [flags, minutes] of [[[], 240], [['--agent-timeout', '30'], 30], [['--agent-timeout=45'], 45]]) {
    const r = tempRepo()
    try {
      const adapter = fakeAdapter()
      const code = await main(['plan', 'Add a sum function', '--full', '--harness', 'codex', ...flags], { cwd: r.dir, out: () => {}, err: () => {}, adapters: { codex: adapter } })
      assert.equal(code, 0, flags.join(' '))
      assert.deepEqual(adapter.calls.map(c => c.timeoutMs), [minutes * 60000, minutes * 60000], flags.join(' '))
    } finally { r.cleanup() }
  }
  const r = tempRepo()
  try {
    for (const flags of [['--agent-timeout', '0'], ['--agent-timeout', '-5'], ['--agent-timeout', '1.5'], ['--agent-timeout', 'ten'], ['--agent-timeout='], ['--agent-timeout', '99999999'], ['--agent-timeout']]) {
      let err = ''
      const adapter = fakeAdapter()
      const code = await main(['plan', 'Add a sum function', '--harness', 'codex', ...flags], { cwd: r.dir, out: () => {}, err: s => { err += s }, adapters: { codex: adapter } })
      assert.equal(code, 2, flags.join(' '))
      assert.match(err, flags.length === 1 && flags[0] === '--agent-timeout' ? /--agent-timeout needs a value/ : /--agent-timeout must be a whole number of minutes from 1 to 35791/, flags.join(' '))
      assert.equal(adapter.calls.length, 0, 'no agent ran')
    }
    assert.ok(!existsSync(join(r.dir, '.git', 'areteloop', 'current')), 'no run was started')
  } finally { r.cleanup() }
})

test('a process its time limit ends is reported as timed out, and each adapter passes its limit through', async () => {
  const sleeper = 'setTimeout(() => {}, 30000)'
  const bin = fakeBin('sleeper', sleeper)
  const started = Date.now()
  const slow = await runProcess(join(bin, 'sleeper'), [], { timeoutMs: 200 })
  assert.equal(slow.timedOut, true)
  assert.equal(slow.code, -1)
  assert.ok(Date.now() - started < 10000, 'the limit ended it, not the script')
  const fast = await runProcess(process.execPath, ['-e', 'process.exit(3)'], { timeoutMs: 60000 })
  assert.deepEqual([fast.code, fast.timedOut], [3, false])
  for (const name of ['claude', 'codex', 'opencode']) {
    const dir = fakeBin(name, sleeper)
    const saved = process.env.PATH
    process.env.PATH = `${dir}:${saved}`
    try {
      const adapter = await import(`../runner/adapters/${name}.mjs`)
      const res = await adapter.run({ role: 'reviewer', instructions: 'x', prompt: 'y', schema: { type: 'object' }, readOnly: true, cwd: tmpdir(), model: 'p/m', timeoutMs: 200 })
      assert.equal(res.timedOut, true, name)
      assert.equal(res.output, null, name)
      assert.match(res.error, new RegExp(`^${name} timed out after \\d+ minutes$`), name)
    } finally { process.env.PATH = saved }
  }
})

// The limit for the fake CLIs below: long enough for node to start them and run their setup.
const LIMIT = 2000

// True while a process with this pid exists.
function alive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code !== 'ESRCH' }
}

// Waits briefly for a process to go away; true when it did.
async function gone(pid, ms = 2000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (!alive(pid)) return true
    await new Promise(r => setTimeout(r, 50))
  }
  return !alive(pid)
}

test('at the limit the whole process group ends, even a background child that holds the pipes open', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'areteloop-pid-')), 'grandchild.pid')
  const bin = fakeBin('spawner', `
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' })
writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))
setTimeout(() => {}, 60000)`)
  let pid = 0
  try {
    const started = Date.now()
    const r = await runProcess(join(bin, 'spawner'), [], { timeoutMs: LIMIT })
    const elapsed = Date.now() - started
    pid = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(r.timedOut, true)
    assert.equal(r.code, -1)
    assert.ok(elapsed < LIMIT + 3000, `ended after ${elapsed} ms`)
    assert.ok(pid > 0)
    assert.ok(await gone(pid), 'the background child was killed')
  } finally {
    if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL') } catch {}
  }
})

test('a process that ignores SIGTERM is killed after the grace', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'areteloop-pid-')), 'cli.pid')
  const bin = fakeBin('stubborn', `
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
process.on('SIGTERM', () => {})
setTimeout(() => {}, 60000)`)
  let pid = 0
  try {
    const started = Date.now()
    const r = await runProcess(join(bin, 'stubborn'), [], { timeoutMs: LIMIT })
    const elapsed = Date.now() - started
    pid = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(r.timedOut, true)
    assert.equal(r.code, -1)
    assert.ok(elapsed >= LIMIT + KILL_GRACE_MS - 100, `SIGTERM alone ended it after ${elapsed} ms`)
    assert.ok(elapsed < LIMIT + KILL_GRACE_MS + 1000, `ended after ${elapsed} ms`)
    assert.ok(pid > 0)
    assert.ok(await gone(pid), 'the process was killed')
  } finally {
    if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL') } catch {}
  }
})

test('a background child in a group of its own that holds the pipes open does not keep the call from ending', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'areteloop-pid-')), 'grandchild.pid')
  const bin = fakeBin('escaper', `
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit', detached: true })
writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))
setTimeout(() => {}, 60000)`)
  let pid = 0
  try {
    const started = Date.now()
    const r = await runProcess(join(bin, 'escaper'), [], { timeoutMs: LIMIT })
    const elapsed = Date.now() - started
    pid = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(r.timedOut, true)
    assert.equal(r.code, -1)
    assert.ok(elapsed >= LIMIT + KILL_GRACE_MS + CLOSE_WAIT_MS - 100, `the pipes closed after ${elapsed} ms`)
    assert.ok(elapsed < LIMIT + KILL_GRACE_MS + CLOSE_WAIT_MS + 1000, `ended after ${elapsed} ms`)
    assert.ok(pid > 0)
  } finally {
    if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL') } catch {}
  }
})

test('at the limit a child that ignores SIGTERM is killed even when the CLI itself ends on SIGTERM', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'areteloop-pid-')), 'child.pid')
  const child = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000)`
  const bin = fakeBin('leaver', `
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'ignore' })
setTimeout(() => {}, 60000)`)
  let pid = 0
  try {
    const r = await runProcess(join(bin, 'leaver'), [], { timeoutMs: LIMIT })
    pid = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(r.timedOut, true)
    assert.ok(pid > 0)
    // The CLI ended on SIGTERM and its pipes closed before the grace was over; its child holds no pipe.
    assert.ok(await gone(pid), 'the child that ignores SIGTERM was killed')
  } finally {
    if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL') } catch {}
  }
})

test('no agent call starts while the runner stops on a signal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'areteloop-pid-'))
  const started = join(dir, 'started')
  const late = join(dir, 'late')
  const bin = fakeBin('agent', `require('node:fs').writeFileSync(process.argv[2], 'x'); setTimeout(() => {}, 60000)`)
  const runner = join(dir, 'runner.mjs')
  // The runner's own handler runs first; this one then tries to start another call, as a second lane would.
  writeFileSync(runner, `import { runProcess } from ${JSON.stringify(new URL('../runner/adapters/common.mjs', import.meta.url).href)}
runProcess(${JSON.stringify(join(bin, 'agent'))}, [${JSON.stringify(started)}], { timeoutMs: 60000 })
process.on('SIGINT', () => { runProcess(${JSON.stringify(join(bin, 'agent'))}, [${JSON.stringify(late)}], { timeoutMs: 60000 }) })
setTimeout(() => {}, 60000)
`)
  const proc = spawn(process.execPath, [runner], { stdio: 'ignore' })
  try {
    const until = Date.now() + 10000
    while (!existsSync(started) && Date.now() < until) await new Promise(r => setTimeout(r, 50))
    const exited = new Promise(resolve => proc.on('exit', code => resolve(code)))
    proc.kill('SIGINT')
    assert.equal(await exited, 130)
    assert.ok(!existsSync(late), 'a call started after the signal')
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
  }
})

test('the runner listens for SIGINT, SIGTERM and SIGHUP only while an agent call runs', async () => {
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  const count = () => signals.map(s => process.listenerCount(s))
  const before = count()
  const calls = [1, 2].map(() => runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { timeoutMs: 60000 }))
  assert.deepEqual(count(), before.map(n => n + 1), 'one handler per signal, however many calls run')
  const results = await Promise.all(calls)
  assert.deepEqual(results.map(r => r.code), [0, 0])
  assert.deepEqual(count(), before, 'the handlers are gone once no call runs')
})

test('a SIGINT to the runner ends every agent group, a child that ignores SIGTERM too, and exits with 130', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'areteloop-pid-'))
  const cliPid = join(dir, 'cli.pid')
  const childPid = join(dir, 'child.pid')
  const child = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(childPid)}, String(process.pid)); setTimeout(() => {}, 60000)`
  const termed = join(dir, 'termed')
  const bin = fakeBin('agent', `
const { spawn } = require('node:child_process')
spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'inherit' })
require('node:fs').writeFileSync(${JSON.stringify(cliPid)}, String(process.pid))
process.on('SIGTERM', () => { require('node:fs').writeFileSync(${JSON.stringify(termed)}, 'x'); process.exit(143) })
setTimeout(() => {}, 60000)`)
  const runner = join(dir, 'runner.mjs')
  writeFileSync(runner, `import { runProcess } from ${JSON.stringify(new URL('../runner/adapters/common.mjs', import.meta.url).href)}
await runProcess(${JSON.stringify(join(bin, 'agent'))}, [], { timeoutMs: 60000 })
process.exit(0)
`)
  const pids = []
  const proc = spawn(process.execPath, [runner], { stdio: 'ignore' })
  try {
    const until = Date.now() + 10000
    while (!(existsSync(cliPid) && existsSync(childPid)) && Date.now() < until) await new Promise(r => setTimeout(r, 50))
    for (const f of [cliPid, childPid]) pids.push(Number(readFileSync(f, 'utf8')))
    const exited = new Promise(resolve => proc.on('exit', (code, signal) => resolve({ code, signal })))
    const started = Date.now()
    proc.kill('SIGINT')
    const { code, signal } = await exited
    const elapsed = Date.now() - started
    assert.deepEqual({ code, signal }, { code: 130, signal: null }, 'the runner handled the signal and exited with 128 + 2')
    assert.ok(elapsed < KILL_GRACE_MS + 1000, `exited after ${elapsed} ms`)
    assert.ok(await gone(pids[0]), 'the agent CLI was ended')
    assert.ok(existsSync(termed), 'the agent CLI got SIGTERM first, so it could stop cleanly')
    assert.ok(await gone(pids[1]), 'its child that ignores SIGTERM was killed')
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    for (const pid of pids) if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL') } catch {}
  }
})

test('a second SIGINT while the runner stops does not end it before the SIGKILL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'areteloop-pid-'))
  const cliPid = join(dir, 'cli.pid')
  const childPid = join(dir, 'child.pid')
  // The CLI ends on SIGTERM, so its call finishes while the runner still waits to send SIGKILL; its
  // child ignores SIGTERM and holds no pipe, so only the SIGKILL ends it.
  const child = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(childPid)}, String(process.pid)); setTimeout(() => {}, 60000)`
  const bin = fakeBin('agent', `
const { spawn } = require('node:child_process')
spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'ignore' })
require('node:fs').writeFileSync(${JSON.stringify(cliPid)}, String(process.pid))
setTimeout(() => {}, 60000)`)
  const runner = join(dir, 'runner.mjs')
  writeFileSync(runner, `import { runProcess } from ${JSON.stringify(new URL('../runner/adapters/common.mjs', import.meta.url).href)}
await runProcess(${JSON.stringify(join(bin, 'agent'))}, [], { timeoutMs: 60000 })
process.exit(0)
`)
  const pids = []
  const proc = spawn(process.execPath, [runner], { stdio: 'ignore' })
  try {
    const until = Date.now() + 10000
    while (!(existsSync(cliPid) && existsSync(childPid)) && Date.now() < until) await new Promise(r => setTimeout(r, 50))
    for (const f of [cliPid, childPid]) pids.push(Number(readFileSync(f, 'utf8')))
    const exited = new Promise(resolve => proc.on('exit', (code, signal) => resolve({ code, signal })))
    proc.kill('SIGINT')
    assert.ok(await gone(pids[0]), 'the agent CLI ended on SIGTERM')
    await new Promise(r => setTimeout(r, 300))
    proc.kill('SIGINT')
    const { code, signal } = await exited
    assert.deepEqual({ code, signal }, { code: 130, signal: null }, 'the second SIGINT was ignored and the runner exited with 128 + 2')
    assert.ok(await gone(pids[1]), 'the child that ignores SIGTERM was killed')
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    for (const pid of pids) if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL') } catch {}
  }
})

test('an agent call that runs past its limit stops the run with agent_timeout, without a retry or a later call', async () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'all', requirement: 'Add a sum function', flags: FULL }, r.dir)
    const adapter = fakeAdapter({ builder: () => ({ timedOut: true }) })
    const lines = []
    const result = await runWorkflow(args, adapter, { log: l => lines.push(l), timeoutMs: 30 * 60000 })
    assert.equal(result.status, 'stopped')
    assert.equal(result.terminationReason, 'agent_timeout')
    assert.match(result.detail, /^the builder was still working at the limit for one agent call, 30 minutes, and was stopped/)
    assert.equal(result.gatePassed, false)
    assert.match(result.nextSteps.join(' '), /--agent-timeout \(now 30 minutes\)/)
    assert.deepEqual(adapter.calls.map(c => c.role), ['definer', 'planner', 'tester', 'builder'], 'no retry, and nothing ran after it')
    assert.ok(lines.includes('  timed out after 30 minutes'), lines.join('\n'))
    const dir = join(r.dir, '.git', 'areteloop', 'runs', args.runId)
    assert.equal(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')).terminationReason, 'agent_timeout')
    assert.equal(readLines(join(dir, 'usage.jsonl')).filter(u => u.role === 'builder').length, 1, 'its usage is still recorded')
    const text = status(args.runId, r.dir)
    assert.match(text, /Status: stopped \(agent_timeout\)/)
    assert.match(text, /Detail: the builder was still working at the limit/)
  } finally { r.cleanup() }
})

test('a timed-out agent that also broke the guard stops the run with guard_violation', async () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'all', requirement: 'Add a sum function', flags: FULL }, r.dir)
    const adapter = fakeAdapter({ reviewer: ({ cwd }) => { writeFileSync(join(cwd, 'README.md'), 'edited\n'); return { timedOut: true } } })
    const result = await runWorkflow(args, adapter, { log: () => {} })
    assert.equal(result.terminationReason, 'guard_violation', result.detail)
    assert.deepEqual(adapter.calls.map(c => c.role).slice(-1), ['reviewer'])
  } finally { r.cleanup() }
})

test('the Codex adapter gives each role the sandbox it needs, and .git only to the roles that commit', async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'areteloop-log-')), 'argv.jsonl')
  const bin = fakeBin('codex', `
const fs = require('fs'); const a = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n')
fs.writeFileSync(a[a.indexOf('-o') + 1], JSON.stringify({ ok: true, note: null }))
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 7 } }))`)
  const r = tempRepo()
  const saved = process.env.PATH
  process.env.PATH = `${bin}:${saved}`
  try {
    const codex = await import('../runner/adapters/codex.mjs')
    const schema = { type: 'object', properties: { ok: { type: 'boolean' }, note: { type: 'string' } }, required: ['ok'] }
    const res = {}
    for (const [role, readOnly] of [['planner', true], ['tester', true], ['builder', false]]) res[role] = await codex.run({ role, instructions: 'x', prompt: 'y', schema, readOnly, cwd: r.dir, scratch: join(r.dir, '.claude', 'scratch', 'areteloop-x'), writableDirs: role === 'builder' ? [] : ['/work/lib'] })
    assert.deepEqual(res.builder.output, { ok: true }, 'the null for an optional property is dropped')
    assert.deepEqual(res.builder.usage, { input: 40, output: 7, cacheRead: 60, cacheWrite: 0, turns: 1 })
    const [planner, tester, builder] = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    const mode = a => a[a.indexOf('-s') + 1]
    assert.deepEqual([mode(planner), mode(tester), mode(builder)], ['read-only', 'workspace-write', 'workspace-write'])
    assert.ok(!planner.join(' ').includes('network_access'))
    assert.ok(tester.join(' ').includes('network_access=true'))
    const gitDir = join(r.dir, '.git')
    assert.ok(builder.includes(gitDir) && !tester.includes(gitDir) && !planner.includes(gitDir))
    // The schema Codex gets is strict.
    assert.ok(planner.includes('--output-schema'))
    // Another writable repository is opened only to a role that writes, and only as runWorkflow says.
    assert.ok(tester.join(' ').includes('--add-dir /work/lib') && !planner.includes('/work/lib'))
    assert.deepEqual([builder[builder.indexOf('-C') + 1]], [r.dir])
  } finally {
    process.env.PATH = saved
    r.cleanup()
  }
})

test('the OpenCode adapter reads the answer and tokens from its events, and an error event is a failure', async () => {
  const bin = fakeBin('opencode', `
const a = process.argv.slice(2)
if (a.includes('bad/model')) { console.log(JSON.stringify({ type: 'error', error: { data: { message: "model 'bad' not found" } } })); process.exit(0) }
console.log(JSON.stringify({ type: 'text', part: { text: 'Done.\\n\`\`\`json\\n{"ok": true}\\n\`\`\`' } }))
console.log(JSON.stringify({ type: 'step_finish', part: { tokens: { input: 50, output: 5, reasoning: 2, cache: { read: 10, write: 1 } } } }))
console.log(JSON.stringify({ type: 'step_finish', part: { tokens: { input: 20, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } } }))
console.error(JSON.stringify(a))`)
  const saved = process.env.PATH
  process.env.PATH = `${bin}:${saved}`
  try {
    const oc = await import('../runner/adapters/opencode.mjs')
    const base = { role: 'judge', instructions: 'x', prompt: 'y', schema: { type: 'object' }, readOnly: true, cwd: tmpdir() }
    const ok = await oc.run({ ...base, model: 'google/m' })
    assert.deepEqual(ok.output, { ok: true })
    assert.deepEqual(ok.usage, { input: 70, output: 10, cacheRead: 10, cacheWrite: 1, turns: 2 })
    const bad = await oc.run({ ...base, model: 'bad/model' })
    assert.equal(bad.output, null)
    assert.match(bad.error, /model 'bad' not found/)
    assert.match((await oc.run(base)).error, /needs a model/)
  } finally {
    process.env.PATH = saved
  }
})

// ---------------------------------------------------------------------------
// Several repositories
// ---------------------------------------------------------------------------

// An application, a library it uses (writable) and a read-only repository, all real.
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

// A fake tool's answers for a run across app and lib: each builder commits where the runner started it.
function trioRoles(t) {
  const head = dir => sh(dir, 'git', ['rev-parse', 'HEAD'])
  return {
    planner: () => plan({
      tasks: [{ ...task('T1', ['src/slug.js']), repo: 'lib' }, { ...task('T2', ['src/main.js'], ['T1']), repo: 'app' }],
      checks: [
        { name: 'lib tests', command: `cd ${t.lib} && npm test`, kind: 'test', required: true },
        { name: 'test', command: 'npm test', kind: 'test', required: true, covers: ['app', 'lib'] },
      ],
    }),
    tester: () => testOut([{ ...check('lib tests'), command: `cd ${t.lib} && npm test` }, check('test')], { headSha: head(t.app), heads: { lib: head(t.lib) } }),
    builder: ({ cwd, schema }) => {
      const repo = schema.properties.repo.const
      const file = repo === 'lib' ? 'slug.js' : 'main.js'
      mkdirSync(join(cwd, 'src'), { recursive: true })
      writeFileSync(join(cwd, 'src', file), 'export {}\n')
      sh(cwd, 'git', ['add', '.'])
      sh(cwd, 'git', ['commit', '-qm', `feat: ${file}`])
      return { status: 'done', completedTaskIds: [repo === 'lib' ? 'T1' : 'T2'], headSha: head(cwd), commits: [head(cwd)], filesChanged: [`src/${file}`], branch: sh(cwd, 'git', ['branch', '--show-current']), worktreePath: cwd, notes: '', blockers: [], repo }
    },
  }
}
const trioAdapter = (t, over = {}) => fakeAdapter({ ...trioRoles(t), ...over })

test('the runner runs a builder in the repository it works in, and opens each tool to the run\'s other repositories', async () => {
  const t = trio()
  try {
    const args = prepare({ phase: 'all', requirement: 'Use the library', flags: FULL }, t.app)
    const adapter = trioAdapter(t)
    const result = await runWorkflow(args, adapter, { log: () => {} })
    assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
    const builders = adapter.calls.filter(c => c.role === 'builder')
    assert.deepEqual(builders.map(c => c.cwd), [t.lib, t.app], 'the library first, each in its own repository')
    assert.deepEqual(builders[0].readDirs, [t.app, t.docs])
    assert.deepEqual(builders.map(c => c.writableDirs), [[], []], 'a builder gets only its own repository')
    const tester = adapter.calls.find(c => c.role === 'tester')
    assert.equal(tester.cwd, t.app)
    assert.deepEqual(tester.writableDirs, [t.lib], 'a check may write output in another writable repository, never a read-only one')
    assert.deepEqual(adapter.calls.find(c => c.role === 'reviewer').writableDirs, [])
    assert.deepEqual(adapter.calls.filter(c => c.role === 'simplifier').map(c => c.cwd), [t.lib, t.app], 'a simplifier works in its repository too')
    assert.equal(sh(t.lib, 'git', ['log', '-1', '--format=%s']), 'feat: slug.js')
    assert.equal(sh(t.app, 'git', ['log', '-1', '--format=%s']), 'feat: main.js')
  } finally { t.cleanup() }
})

test('an agent that changes a repository it was not working in stops the run, whatever its role', async () => {
  for (const [name, over, why] of [
    ['builder writes in a read-only repository', (t, r) => ({ builder: req => { if (req.schema.properties.repo.const === 'lib') writeFileSync(join(t.docs, 'x.txt'), 'x'); return r.builder(req) } }), /the builder changed the working tree of repository "docs"/],
    ['library builder commits in the application', (t, r) => ({ builder: req => { if (req.schema.properties.repo.const === 'lib') { writeFileSync(join(t.app, 'y.txt'), 'y'); sh(t.app, 'git', ['add', '.']); sh(t.app, 'git', ['commit', '-qm', 'y']) } return r.builder(req) } }), /the builder changed repository "app", which it was not working in \(head\)/],
    ['tester leaves output in a read-only repository', (t, r) => ({ tester: req => { writeFileSync(join(t.docs, 'coverage.json'), '{}'); return r.tester(req) } }), /the tester changed the working tree of repository "docs"/],
    ['library builder writes the run state', (t, r) => ({ builder: req => { if (req.schema.properties.repo.const === 'lib') writeFileSync(join(t.app, '.git', 'areteloop', 'runs', readFileSync(join(t.app, '.git', 'areteloop', 'current'), 'utf8').trim(), 'notes.txt'), 'x'); return r.builder(req) } }), /the builder changed areteloop's run state/],
    ['reviewer edits the library', t => ({ reviewer: () => { writeFileSync(join(t.lib, 'README.md'), 'edited'); return reviewOut() } }), /the reviewer changed repository "lib", which it was not working in \(tracked files\)/],
  ]) {
    const t = trio()
    try {
      const args = prepare({ phase: 'all', requirement: 'Use the library', flags: FULL }, t.app)
      const result = await runWorkflow(args, trioAdapter(t, over(t, trioRoles(t))), { log: () => {} })
      assert.equal(result.terminationReason, 'guard_violation', `${name}: ${result.detail}`)
      assert.match(result.detail, why, name)
    } finally { t.cleanup() }
  }
})

test('a tester may leave untracked output in another writable repository its checks cover', async () => {
  const t = trio()
  try {
    const args = prepare({ phase: 'all', requirement: 'Use the library', flags: FULL }, t.app)
    const roles = trioRoles(t)
    let n = 0
    // The baseline test pass leaves a coverage file in the library, which is removed again before the build.
    const adapter = trioAdapter(t, { tester: req => { if (n++ === 0) writeFileSync(join(t.lib, 'coverage.json'), '{}'); return { ...roles.tester(req), workingTreeClean: n > 1 } }, builder: req => { rmSync(join(t.lib, 'coverage.json'), { force: true }); return roles.builder(req) } })
    const result = await runWorkflow(args, adapter, { log: () => {} })
    assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  } finally { t.cleanup() }
})

test('the Claude adapter lets an agent read the run\'s other repositories', async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'areteloop-log-')), 'argv.jsonl')
  const bin = fakeBin('claude', `
const fs = require('fs'); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n')
console.log(JSON.stringify({ result: '{"ok": true}', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1 }))`)
  const saved = process.env.PATH
  process.env.PATH = `${bin}:${saved}`
  try {
    const claude = await import('../runner/adapters/claude.mjs')
    const res = await claude.run({ role: 'builder', instructions: 'x', prompt: 'y', schema: { type: 'object' }, readOnly: false, cwd: dirname(log), readDirs: ['/work/app', '/work/docs'] })
    assert.deepEqual(res.output, { ok: true })
    const argv = JSON.parse(readFileSync(log, 'utf8').trim())
    assert.ok(argv.join(' ').includes('--add-dir /work/app --add-dir /work/docs'), argv.join(' '))
  } finally { process.env.PATH = saved }
})

// Per-role models in the runner (issue #102).
const usageOf = (dir, runId) => readLines(join(dir, '.git', 'areteloop', 'runs', runId, 'usage.jsonl'))

test('a call\'s model is the role\'s own, else the run\'s, else the tool default; inherit means no role model', () => {
  assert.deepEqual(resolveModel('m-1', 'run-m'), { model: 'm-1', source: 'role' })
  for (const none of [null, undefined, '', 'inherit']) {
    assert.deepEqual(resolveModel(none, 'run-m'), { model: 'run-m', source: 'run' }, String(none))
    assert.deepEqual(resolveModel(none, undefined), { model: undefined, source: 'default' }, String(none))
    assert.deepEqual(resolveModel(none, ''), { model: undefined, source: 'default' }, String(none))
  }
})

test('the builder and the tester are called with their own models, and usage.jsonl says so', async () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'all', requirement: 'Add a sum function', flags: { ...FULL, models: { builder: 'model-x', tester: 'model-y' } } }, r.dir)
    const adapter = fakeAdapter()
    const result = await runWorkflow(args, adapter, { log: () => {} })
    assert.equal(result.status, 'ready')
    const of = role => adapter.calls.filter(c => c.role === role).map(c => c.model)
    assert.deepEqual(of('builder'), ['model-x'])
    assert.deepEqual(of('tester'), ['model-y', 'model-y'])
    const usage = usageOf(r.dir, args.runId)
    for (const [role, m] of [['builder', 'model-x'], ['tester', 'model-y']]) {
      const lines = usage.filter(u => u.role === role)
      assert.ok(lines.length > 0, role)
      for (const u of lines) assert.deepEqual([u.model.requested, u.model.source], [m, 'role'], role)
    }
  } finally { r.cleanup() }
})

test('a role without its own model uses the run model, and without one the tool default; inherit is no role model', async () => {
  for (const [models, runModel, model, requested, source] of [
    [{}, 'run-m', 'run-m', 'run-m', 'run'],
    [{}, undefined, undefined, null, 'default'],
    [{ builder: 'inherit' }, 'run-m', 'run-m', 'run-m', 'run'],
    [{ builder: 'inherit' }, undefined, undefined, null, 'default'],
  ]) {
    const name = `${JSON.stringify(models)} ${runModel}`
    const r = tempRepo()
    try {
      const args = prepare({ phase: 'all', requirement: 'Add a sum function', flags: { ...FULL, models } }, r.dir)
      const adapter = fakeAdapter()
      const result = await runWorkflow(args, adapter, { model: runModel, log: () => {} })
      assert.equal(result.status, 'ready', name)
      for (const c of adapter.calls) assert.equal(c.model, model, `${name}: ${c.role}`)
      const lines = usageOf(r.dir, args.runId).filter(u => u.harness === 'fake')
      assert.equal(lines.length, adapter.calls.length, name)
      for (const u of lines) assert.deepEqual([u.model.requested, u.model.source], [requested, source], `${name}: ${u.role}`)
    } finally { r.cleanup() }
  }
})

test('when the role\'s model gives no answer, the workflow\'s next call for that role uses the run model or the default', async () => {
  for (const [runModel, next] of [['run-m', 'run'], [undefined, 'default']]) {
    const r = tempRepo()
    try {
      const args = prepare({ phase: 'plan', requirement: 'Add a sum function', flags: { ...FULL, models: { definer: 'bad-m' } } }, r.dir)
      const adapter = fakeAdapter({ definer: req => (req.model === 'bad-m' ? null : spec()) })
      const lines = []
      const result = await runWorkflow(args, adapter, { model: runModel, log: l => lines.push(l) })
      assert.equal(result.status, 'planned', next)
      assert.deepEqual(adapter.calls.filter(c => c.role === 'definer').map(c => c.model), ['bad-m', 'bad-m', 'bad-m', runModel], next)
      const usage = usageOf(r.dir, args.runId).filter(u => u.role === 'definer')
      assert.deepEqual(usage.map(u => u.model.source), ['role', 'role', 'role', next])
      assert.deepEqual(usage.map(u => u.model.requested), ['bad-m', 'bad-m', 'bad-m', runModel ?? null])
      // Each attempt's log line names the model and where it came from.
      assert.ok(lines.includes('definer: fake, bad-m (role)'), lines.join('\n'))
      assert.ok(lines.includes('definer: fake, bad-m (role), attempt 3'), lines.join('\n'))
      assert.ok(lines.includes(`definer: fake, ${runModel || 'harness default'} (${next})`), lines.join('\n'))
    } finally { r.cleanup() }
  }
})

test('an answer sent back inside one call is asked again of the same model', async () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'plan', requirement: 'Add a sum function', flags: { ...FULL, models: { definer: 'def-m' } } }, r.dir)
    let n = 0
    const adapter = fakeAdapter({ definer: () => (++n === 1 ? { raw: { summary: 'missing everything' } } : spec()) })
    const result = await runWorkflow(args, adapter, { model: 'run-m', log: () => {} })
    assert.equal(result.status, 'planned')
    assert.deepEqual(adapter.calls.filter(c => c.role === 'definer').map(c => c.model), ['def-m', 'def-m'])
    const [a, b] = usageOf(r.dir, args.runId).filter(u => u.role === 'definer')
    assert.ok(a && b)
    assert.equal(a.agentId, b.agentId)
    assert.deepEqual(a.model, { requested: 'def-m', source: 'role', reported: 'unknown' })
    assert.deepEqual(b.model, a.model)
  } finally { r.cleanup() }
})

test('a resumed run calls each role with the models it was started with', async () => {
  const r = tempRepo()
  try {
    const models = { builder: 'model-x', tester: 'model-y' }
    const first = prepare({ phase: 'plan', requirement: 'Add a sum function', flags: { ...FULL, models } }, r.dir)
    assert.equal((await runWorkflow(first, fakeAdapter(), { log: () => {} })).status, 'planned')
    const args = prepare({ phase: 'resume' }, r.dir)
    assert.equal(args.runId, first.runId)
    const adapter = fakeAdapter()
    const result = await runWorkflow(args, adapter, { log: () => {} })
    assert.equal(result.status, 'ready')
    assert.ok(adapter.calls.some(c => c.role === 'builder'))
    for (const c of adapter.calls) assert.equal(c.model, models[c.role], c.role)
    assert.deepEqual(JSON.parse(readFileSync(join(r.dir, '.git', 'areteloop', 'runs', args.runId, 'run.json'), 'utf8')).models, models)
  } finally { r.cleanup() }
})

test('every usage line of an agent call says the model asked for, where it came from, and the one the tool reported', async () => {
  for (const [reported, expected] of [['claude-real-1', 'claude-real-1'], [undefined, 'unknown'], ['', 'unknown'], [42, 'unknown'], [null, 'unknown']]) {
    const r = tempRepo()
    try {
      const args = prepare({ phase: 'all', requirement: 'Add a sum function', flags: { ...FULL, models: { builder: 'model-x' } } }, r.dir)
      const adapter = fakeAdapter({}, { reported })
      assert.equal((await runWorkflow(args, adapter, { model: 'run-m', log: () => {} })).status, 'ready')
      const usage = usageOf(r.dir, args.runId)
      const calls = usage.filter(u => u.harness !== 'runner')
      assert.equal(calls.length, adapter.calls.length)
      for (const u of calls) {
        assert.deepEqual(Object.keys(u.model).sort(), ['reported', 'requested', 'source'], u.role)
        assert.equal(u.model.reported, expected, `${String(reported)}: ${u.role}`)
        assert.deepEqual([u.model.requested, u.model.source], u.role === 'builder' ? ['model-x', 'role'] : ['run-m', 'run'], u.role)
      }
      const own = usage.filter(u => u.harness === 'runner')
      assert.equal(own.length, 1)
      assert.ok(own[0].model == null, 'no model ran for the recorder')
    } finally { r.cleanup() }
  }
})

test('the CLI prints one line with every role\'s model and its source, on start and on resume', async () => {
  const saved = process.env.ARETELOOP_HARNESS_MODEL
  delete process.env.ARETELOOP_HARNESS_MODEL
  const modelLines = err => err.split('\n').filter(l => l.startsWith('models: '))
  const expect = (role, other) => `models: ${ROLES.map(x => (x === 'builder' ? `${x}=${role} (role)` : `${x}=${other}`)).join(', ')}`
  try {
    for (const [flags, other] of [[['--harness-model', 'run-m'], 'run-m (run)'], [[], 'harness default (default)']]) {
      const r = tempRepo()
      try {
        let err = ''
        const adapter = fakeAdapter()
        const code = await main(['plan', 'Add a sum function', '--full', '--model', 'builder=model-x', ...flags, '--harness', 'codex'], { cwd: r.dir, out: () => {}, err: s => { err += s }, adapters: { codex: adapter } })
        assert.equal(code, 0, err)
        assert.deepEqual(modelLines(err), [expect('model-x', other)])
        // The resume reads the role models from run.json; nothing is passed again.
        err = ''
        const resumed = await main(['resume', ...flags, '--harness', 'codex'], { cwd: r.dir, out: () => {}, err: s => { err += s }, adapters: { codex: adapter } })
        assert.equal(resumed, 0, err)
        assert.deepEqual(modelLines(err), [expect('model-x', other)])
        assert.deepEqual(adapter.calls.filter(c => c.role === 'builder').map(c => c.model), ['model-x'])
      } finally { r.cleanup() }
    }
  } finally {
    if (saved !== undefined) process.env.ARETELOOP_HARNESS_MODEL = saved
  }
})

test('the Claude adapter reports the models its session used from modelUsage, and nothing without it', async () => {
  for (const [modelUsage, expected] of [
    [{ 'claude-haiku-5-5': { outputTokens: 1 } }, 'claude-haiku-5-5'],
    [{ 'claude-opus-5-5': { outputTokens: 1 }, 'claude-haiku-5-5': { outputTokens: 1 } }, 'claude-opus-5-5,claude-haiku-5-5'],
    [undefined, undefined],
    [{}, undefined],
  ]) {
    const answer = { result: '{"ok": true}', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1, model: 'not-this-field' }
    if (modelUsage) answer.modelUsage = modelUsage
    const bin = fakeBin('claude', `console.log(${JSON.stringify(JSON.stringify(answer))})`)
    const saved = process.env.PATH
    process.env.PATH = `${bin}:${saved}`
    try {
      const claude = await import('../runner/adapters/claude.mjs')
      const res = await claude.run({ role: 'planner', instructions: 'x', prompt: 'y', schema: { type: 'object' }, readOnly: true, cwd: bin, model: 'haiku' })
      assert.deepEqual(res.output, { ok: true })
      assert.equal(res.model, expected, JSON.stringify(modelUsage))
    } finally { process.env.PATH = saved }
  }
})

test('the Codex adapter reports no model, because none of its events names one', async () => {
  const bin = fakeBin('codex', `
const fs = require('fs'); const a = process.argv.slice(2)
fs.writeFileSync(a[a.indexOf('-o') + 1], JSON.stringify({ ok: true }))
for (const e of [{ type: 'thread.started', thread_id: 't1' }, { type: 'turn.started' }, { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '{"ok":true}' } }, { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } }]) console.log(JSON.stringify(e))`)
  const r = tempRepo()
  const saved = process.env.PATH
  process.env.PATH = `${bin}:${saved}`
  try {
    const codex = await import('../runner/adapters/codex.mjs')
    const res = await codex.run({ role: 'planner', instructions: 'x', prompt: 'y', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }, readOnly: true, cwd: r.dir, model: 'gpt-x' })
    assert.deepEqual(res.output, { ok: true })
    assert.ok(res.model === undefined || res.model === 'unknown', String(res.model))
  } finally {
    process.env.PATH = saved
    r.cleanup()
  }
})

test('the runner starts no agent call past a token limit, a retry included, and status shows the overrun (#103)', async () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'all', requirement: 'Add a sum function', flags: { ...FULL, limits: { maxWorkTokens: 2000 } } }, r.dir)
    const fake = fakeAdapter()
    // The definer's call is a Codex call of 10,000 input tokens, 8,000 cached, and 500 output.
    const adapter = { ...fake, async run(req) { const res = await fake.run(req); return { ...res, usage: { input: 2000, output: 500, cacheRead: 8000, cacheWrite: 0, turns: 1 } } } }
    const result = await runWorkflow(args, adapter, { log: () => {} })
    // Its answer stated withinBudget true, which the hook sends back; the second attempt would be a
    // new call past the limit, so it does not start.
    assert.deepEqual(fake.calls.map(c => c.role), ['definer'])
    assert.equal(result.terminationReason, 'budget_reached')
    assert.match(result.detail, /before attempt 2 of the definer: 2,500 of 2,000 work tokens used, 500 over, last added by the definer\. That call was not started/)
    assert.match(result.nextSteps.join(' '), /resume with a higher --max-work-tokens\.$/)
    assert.match(status(args.runId, r.dir), /Work token limit .*: 2,500 of 2,000 used, 500 over, last added by the definer/)
  } finally { r.cleanup() }
})

test('the runner refuses a new agent call once the run is past a limit', async () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'all', requirement: 'Add a sum function', flags: { ...FULL, limits: { maxWorkTokens: 2000 } } }, r.dir)
    // A call recorded before this one, as an earlier attempt of the run would have left it.
    appendFileSync(join(r.dir, '.git', 'areteloop', 'runs', args.runId, 'usage.jsonl'), JSON.stringify({ at: new Date().toISOString(), role: 'planner', harness: 'codex', turns: 1, tokens: { input: 2000, output: 500, cacheRead: 8000, cacheWrite: 0 } }) + '\n')
    const fake = fakeAdapter()
    const result = await runWorkflow(args, fake, { log: () => {} })
    assert.equal(fake.calls.length, 0)
    assert.equal(result.terminationReason, 'budget_reached')
    assert.match(result.detail, /before the definer's call: 2,500 of 2,000 work tokens used, 500 over, last added by the planner\. That call was not started/)
    assert.match(result.nextSteps.join(' '), /resume with a higher --max-work-tokens\.$/)
  } finally { r.cleanup() }
})
