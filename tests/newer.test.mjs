// A newer plugin installed while a run works (issue #69).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { prepare, newerVersion, newerPluginNote, noteNewerPlugin } from '../plugin/scripts/state.mjs'
import { record } from '../plugin/scripts/hook.mjs'
import { tempRepo } from './helpers.mjs'

const STATE = fileURLToPath(new URL('../plugin/scripts/state.mjs', import.meta.url))
const INSTALLED = JSON.parse(readFileSync(new URL('../plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8')).version
// The user's configuration: a notifyCommand that logs each call.
const HOME = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
const LOG = join(HOME, 'notified.log')
writeFileSync(join(HOME, 'areteloop.json'), JSON.stringify({ notifyCommand: `echo "$ARETELOOP_REASON|$ARETELOOP_DETAIL" >> "${LOG}"` }) + '\n')
process.env.CLAUDE_CONFIG_DIR = HOME
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }))

const runPath = (dir, id) => join(dir, '.git', 'areteloop', 'runs', id, 'run.json')
const onVersion = (dir, id, v, extra = {}) => {
  const run = JSON.parse(readFileSync(runPath(dir, id), 'utf8'))
  run.history[run.history.length - 1].pluginVersion = v
  writeFileSync(runPath(dir, id), JSON.stringify({ ...run, ...extra }))
}

test('versions compare by their numeric parts', () => {
  assert.equal(newerVersion('0.8.0', '0.7.1'), true)
  assert.equal(newerVersion('0.10.0', '0.9.9'), true)
  assert.equal(newerVersion('1.0', '0.9.9'), true)
  assert.equal(newerVersion('0.7.1', '0.7.1'), false)
  assert.equal(newerVersion('0.7.0', '0.7.1'), false)
  assert.equal(newerVersion('unknown', '0.7.1'), false)
  assert.equal(newerVersion('0.8.0', undefined), false)
})

test('the note names both versions and how to switch, only while a run is running on an older version', () => {
  const run = (over = {}) => ({ status: 'running', history: [{ pluginVersion: '0.7.1' }], ...over })
  assert.match(newerPluginNote(run({ kind: 'roadmap' }), '0.8.0'), /areteloop 0\.8\.0 is installed, but this run is on 0\.7\.1[\s\S]*\/areteloop:stop --after-milestone, then \/areteloop:resume/)
  assert.match(newerPluginNote(run(), '0.8.0'), /To switch: \/areteloop:stop, then/)
  assert.equal(newerPluginNote(run(), '0.7.1'), '')
  assert.equal(newerPluginNote(run(), '0.7.0'), '')
  assert.equal(newerPluginNote(run({ status: 'stopped' }), '0.8.0'), '')
})

test('the first step recorded after an update notes it in run.json and notifies once; status shows it', () => {
  const r = tempRepo()
  try {
    writeFileSync(LOG, '')
    const a = prepare({ phase: 'roadmap', requirement: 'Build a todo CLI' }, r.dir)
    onVersion(r.dir, a.runId, '0.0.1')
    const step = phase => record({ agent_type: 'areteloop:tester', tool_name: 'StructuredOutput', cwd: r.dir, tool_input: { run: { runId: a.runId, phase, iteration: 1 }, checks: [] } })
    assert.equal(step('test'), true)
    const run = JSON.parse(readFileSync(runPath(r.dir, a.runId), 'utf8'))
    assert.deepEqual([run.newerPlugin.installed, run.newerPlugin.running], [INSTALLED, '0.0.1'])
    step('test')
    const calls = readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(calls.length, 1, 'notified once')
    assert.match(calls[0], new RegExp(`^newer_plugin_installed\\|areteloop ${INSTALLED.replace(/\./g, '\\.')} is installed, but this run is on 0\\.0\\.1`))
    const text = execFileSync('node', [STATE, 'status', a.runId], { cwd: r.dir, encoding: 'utf8' })
    assert.match(text, /is installed, but this run is on 0\.0\.1[\s\S]*--after-milestone/)
    // Nothing to say on the same version.
    const b = prepare({ phase: 'plan', requirement: 'x' }, r.dir)
    assert.equal(noteNewerPlugin(r.dir, b.runId), '')
    assert.equal(JSON.parse(readFileSync(runPath(r.dir, b.runId), 'utf8')).newerPlugin, undefined)
    assert.doesNotMatch(execFileSync('node', [STATE, 'status', b.runId], { cwd: r.dir, encoding: 'utf8' }), /is installed, but/)
    // A later update is noted again.
    assert.match(noteNewerPlugin(r.dir, a.runId, '99.0.0'), /99\.0\.0 is installed/)
    assert.equal(readFileSync(LOG, 'utf8').trim().split('\n').length, 2)
  } finally { r.cleanup() }
})
