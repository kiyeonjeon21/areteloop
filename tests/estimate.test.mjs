// A milestone past the estimate the user was given is said once, through notifyCommand (issue #127).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdtempSync, rmSync, appendFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepare, parseUserArgs, finish, noteOverEstimate } from '../plugin/scripts/state.mjs'
import { record } from '../plugin/scripts/hook.mjs'
import { tempRepo } from './helpers.mjs'

const HOME = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
const LOG = join(HOME, 'notified.log')
writeFileSync(join(HOME, 'areteloop.json'), JSON.stringify({ notifyCommand: `echo "$ARETELOOP_REASON|$ARETELOOP_DETAIL" >> "${LOG}"` }) + '\n')
process.env.CLAUDE_CONFIG_DIR = HOME
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }))
const notified = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean) : [])

const ago = m => new Date(Date.now() - m * 60000).toISOString()
const timed = (name, s) => ({ name, command: `npm run ${name}`, exitCode: 0, status: 'passed', failures: [], durationSeconds: s })

// A running roadmap that started `started` minutes ago, with the estimate it was given.
function roadmap(fn, { started = 120, estimate = { milestones: 8, minutes: [20, 40], median: { minutes: 30 }, spread: 'middle half' } } = {}) {
  const r = tempRepo()
  rmSync(LOG, { force: true })
  try {
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare(parseUserArgs('roadmap', 'Build a todo CLI'), r.dir) } finally { process.chdir(cwd) }
    const dir = join(r.dir, '.git', 'areteloop', 'runs', a.runId)
    const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
    run.history[0].startedAt = ago(started)
    writeFileSync(join(dir, 'run.json'), JSON.stringify(run))
    // What `state.mjs prepare` stores for the Workflow call, with the estimate the user saw.
    writeFileSync(join(dir, 'args.json'), JSON.stringify({ attempt: 1, workflow: 'areteloop:milestones', args: { ...a, ...(estimate ? { estimate } : {}) } }))
    const add = e => appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(e) + '\n')
    fn({ r, a, dir, add, run: () => JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) })
  } finally { r.cleanup() }
}

test('a milestone past the upper end of its estimate is said once, with its iteration and slowest checks', () => {
  roadmap(({ r, a, add, run }) => {
    add({ at: ago(100), role: 'definer', phase: 'define', iteration: 0, milestone: 'M2', output: {} })
    // The longest run of each check counts, the longest first.
    add({ at: ago(60), role: 'tester', phase: 'test', iteration: 2, milestone: 'M2', output: { checks: [timed('unit', 300), timed('lint', 30), timed('ui', 2400)] } })
    add({ at: ago(30), role: 'tester', phase: 'test', iteration: 3, milestone: 'M2', output: { checks: [timed('ui', 1500)] } })
    const line = noteOverEstimate(r.dir, a.runId, 'M2', 3)
    assert.match(line, /^Milestone M2 has worked (99|100|101) min, past the usual 20 to 40 min for a milestone here\. It is in iteration 3, and its slowest checks took ui about 40 min, unit about 5 min\.$/)
    assert.deepEqual(notified(), [`over_estimate|${line}`])
    assert.deepEqual(run().overEstimate, ['M2'])
    assert.equal(noteOverEstimate(r.dir, a.runId, 'M2', 4), '', 'once per milestone')
    assert.equal(notified().length, 1)
  })
})

test('nothing is said within the estimate, without one, outside a running roadmap, or without a milestone', () => {
  roadmap(({ r, a, add }) => {
    // A step of the roadmap itself belongs to no milestone.
    add({ at: ago(100), role: 'roadmapper', phase: 'roadmap', iteration: 0, output: {} })
    add({ at: ago(30), role: 'definer', phase: 'define', iteration: 0, milestone: 'M1', output: {} })
    assert.equal(noteOverEstimate(r.dir, a.runId, 'M1', 1), '', 'within')
    assert.equal(noteOverEstimate(r.dir, a.runId, undefined, 1), '')
    assert.equal(noteOverEstimate(r.dir, a.runId, 'M9', 1), '', 'no steps yet')
  })
  roadmap(({ r, a, add }) => {
    add({ at: ago(100), role: 'definer', phase: 'define', iteration: 0, milestone: 'M1', output: {} })
    assert.equal(noteOverEstimate(r.dir, a.runId, 'M1', 1), '')
  }, { estimate: null })
  roadmap(({ r, a, add }) => {
    add({ at: ago(100), role: 'definer', phase: 'define', iteration: 0, milestone: 'M1', output: {} })
    finish(a.runId, { status: 'stopped', terminationReason: 'interrupted' }, r.dir)
    assert.equal(noteOverEstimate(r.dir, a.runId, 'M1', 1), '')
  })
  // Time the run was stopped does not count: 100 minutes ago, but working only since 30.
  roadmap(({ r, a, add }) => {
    add({ at: ago(100), role: 'definer', phase: 'define', iteration: 0, milestone: 'M1', output: {} })
    assert.equal(noteOverEstimate(r.dir, a.runId, 'M1', 1), '')
  }, { started: 30 })
  assert.deepEqual(notified(), [])
})

test('the hook checks it each time it records a milestone\'s step', () => {
  roadmap(({ r, a, add, run }) => {
    add({ at: ago(100), role: 'definer', phase: 'define', iteration: 0, milestone: 'M1', output: {} })
    // Checks under a minute are not worth naming.
    add({ at: ago(50), role: 'tester', phase: 'test', iteration: 1, milestone: 'M1', output: { checks: [timed('lint', 30)] } })
    const out = { run: { runId: a.runId, phase: 'review', iteration: 2, milestone: 'M1' }, summary: 'ok', findings: [] }
    assert.equal(record({ agent_type: 'areteloop:reviewer', tool_name: 'StructuredOutput', tool_input: out, cwd: r.dir }), true)
    assert.match(notified()[0], /^over_estimate\|Milestone M1 has worked \d+ min, past the usual 20 to 40 min for a milestone here\. It is in iteration 2\.$/)
    assert.deepEqual(run().overEstimate, ['M1'])
  })
})
