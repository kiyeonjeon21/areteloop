// The user hears when a check takes the screen, and when it is free again (issue #126).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdtempSync, rmSync, appendFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { prepare, finish, status, stop } from '../plugin/scripts/state.mjs'
import { noteScreen } from '../plugin/scripts/hook.mjs'
import { tempRepo } from './helpers.mjs'

const HOOK = fileURLToPath(new URL('../plugin/scripts/hook.mjs', import.meta.url))
// The user's configuration: a notifyCommand that logs each call.
const HOME = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
const LOG = join(HOME, 'notified.log')
writeFileSync(join(HOME, 'areteloop.json'), JSON.stringify({ notifyCommand: `echo "$ARETELOOP_REASON|$ARETELOOP_DETAIL" >> "${LOG}"` }) + '\n')
process.env.CLAUDE_CONFIG_DIR = HOME
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }))
const notified = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean) : [])
const reset = () => rmSync(LOG, { force: true })

const XCUI = 'xcodebuild test -scheme UI -destination "platform=macOS"'
function withRun(fn) {
  const r = tempRepo()
  reset()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    const dir = join(r.dir, '.git', 'areteloop', 'runs', a.runId)
    const plan = { tasks: [{ id: 'T1' }], checks: [{ name: 'xcui', command: XCUI, kind: 'e2e', required: true, usesScreen: true }, { name: 'lint', command: 'npm run lint', kind: 'lint', required: true }] }
    appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({ role: 'planner', phase: 'plan', iteration: 0, output: plan }) + '\n')
    const bash = (command, agent_id = 'a1', agent_type = 'areteloop:tester') => noteScreen({ agent_type, agent_id, tool_name: 'Bash', tool_input: { command }, cwd: r.dir }, 'start')
    const done = (agent_id = 'a1') => noteScreen({ agent_type: 'areteloop:tester', agent_id, cwd: r.dir }, 'end')
    const run = () => JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
    fn({ r, a, bash, done, run })
  } finally { r.cleanup() }
}

test('the screen is taken when a tester starts a check that uses it, once, and free when that tester reports', () => {
  withRun(({ r, a, bash, done, run }) => {
    assert.equal(bash('npm run lint'), false)
    assert.equal(bash(XCUI, 'a1', 'areteloop:builder'), false, 'only the tester runs checks')
    assert.deepEqual(notified(), [])
    assert.equal(bash(`${XCUI} 2>&1 | tail -50`), true)
    assert.equal(bash(XCUI), false, 'a retry of the same check')
    assert.deepEqual(notified(), ['screen_taken|Checks that take the screen, keyboard and mouse started: xcui. areteloop tells you when they finish.'])
    assert.deepEqual(run().screen.checks, ['xcui'])
    assert.match(status(a.runId, r.dir), /^Screen in use since .*: xcui$/m)
    assert.equal(done('other'), false, 'another tester')
    assert.equal(done(), true)
    assert.equal(done(), false)
    assert.match(notified()[1], /^screen_free\|The screen is free again: xcui finished after \d+ min\.$/)
    assert.equal(run().screen, undefined)
    assert.doesNotMatch(status(a.runId, r.dir), /Screen in use/)
  })
})

test('the run\'s end or a stop frees the screen without a second notice', () => {
  withRun(({ r, a, bash, run }) => {
    bash(XCUI)
    finish(a.runId, { status: 'stopped', terminationReason: 'interrupted' }, r.dir)
    assert.equal(run().screen, undefined)
  })
  withRun(({ r, a, bash, run }) => {
    bash(XCUI)
    stop(a.runId, r.dir)
    assert.equal(run().screen, undefined)
  })
})

test('the hook process notices both edges: the Bash call, then the tester\'s report or its stop', () => {
  withRun(({ r, a, run }) => {
    const hook = input => execFileSync('node', [HOOK], { input: JSON.stringify({ cwd: r.dir, agent_type: 'areteloop:tester', agent_id: 'a9', ...input }), encoding: 'utf8' })
    hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: XCUI } })
    assert.deepEqual(run().screen.checks, ['xcui'])
    hook({ hook_event_name: 'PostToolUse', tool_name: 'StructuredOutput', tool_use_id: 't2', tool_input: { run: { runId: a.runId, phase: 'test', iteration: 1 }, headSha: 'x', checks: [], workingTreeClean: true, notes: '' } })
    assert.equal(run().screen, undefined)
    hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't3', tool_input: { command: XCUI } })
    hook({ hook_event_name: 'SubagentStop' })
    assert.equal(run().screen, undefined)
    assert.deepEqual(notified().map(l => l.split('|')[0]), ['screen_taken', 'screen_free', 'screen_taken', 'screen_free'])
  })
})
