import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { prepare } from '../plugin/scripts/state.mjs'
import { runWorkflow } from '../runner/run.mjs'
import { main } from '../runner/cli.mjs'
import { strictSchema, dropNulls } from '../runner/adapters/codex.mjs'
import { extractJson } from '../runner/adapters/common.mjs'
import { spec, plan, testOut, check, reviewOut, verdict, noSimplify, shipped } from './harness.mjs'
import { tempRepo, sh } from './helpers.mjs'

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
function fakeAdapter(over = {}) {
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
        simplifier: () => noSimplify,
        judge: () => verdict('PASS'),
        shipper: () => shipped(),
        ...over,
      }
      const f = by[req.role]
      if (!f) return { output: null, error: `no fake for ${req.role}`, usage: {} }
      const v = await f(req)
      if (v && v.raw) return { output: v.raw, error: '', usage: { output: 10, turns: 1 } }
      return { output: v ? stamped(req.schema, v) : null, error: v ? '' : 'nothing', usage: { input: 100, output: 10, cacheRead: 5, cacheWrite: 1, turns: 1 } }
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
    const result = await runWorkflow(args, adapter, { log: () => {} })
    assert.equal(result.status, 'ready')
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
