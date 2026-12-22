// The Codex side of the plugin: its manifest and its skills, which only start the runner.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { main } from '../plugin/runner/cli.mjs'
import { parseUserArgs, prepare, statusData } from '../plugin/scripts/state.mjs'
import { tempRepo } from './helpers.mjs'
import { fakeAdapter, CONFIG_OFF } from './fake-tools.mjs'

process.env.CLAUDE_CONFIG_DIR = CONFIG_OFF
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PLUGIN = join(ROOT, 'plugin')
const json = path => JSON.parse(readFileSync(join(ROOT, path), 'utf8'))
const manifest = json('plugin/.codex-plugin/plugin.json')
const SKILLS = join(PLUGIN, manifest.skills)
const names = readdirSync(SKILLS).sort()
const skill = name => readFileSync(join(SKILLS, name, 'SKILL.md'), 'utf8')
const PROCEDURE = readFileSync(join(PLUGIN, 'codex', 'references', 'procedure.md'), 'utf8')

test('both manifests and package.json name the same plugin and version', () => {
  const claude = json('plugin/.claude-plugin/plugin.json')
  assert.equal(manifest.name, claude.name)
  assert.equal(manifest.version, claude.version)
  assert.equal(json('package.json').version, claude.version)
})

test('Codex is given its own skills and none of the Claude Code hooks', () => {
  assert.equal(manifest.skills, './codex/skills/')
  // An empty object keeps hooks/hooks.json out; an empty list or no field does not (docs/RESEARCH.md).
  assert.deepEqual(manifest.hooks, {})
  assert.deepEqual(names, ['resume', 'roadmap', 'run', 'status', 'stop'])
  const workflows = readdirSync(join(PLUGIN, 'workflows')).map(f => f.replace(/\.js$/, ''))
  for (const n of names) {
    assert.match(skill(n), new RegExp(`^---\\nname: ${n}\\ndescription: ".+"\\n---\\n`))
    assert.ok(!workflows.includes(n), n)
  }
})

test('the Codex skills use nothing only Claude Code has', () => {
  for (const [name, text] of [...names.map(n => [n, skill(n)]), ['procedure', PROCEDURE]]) {
    for (const foreign of ['CLAUDE_PLUGIN_ROOT', '$ARGUMENTS', '!`', 'Workflow', 'AskUserQuestion', 'allowed-tools']) assert.ok(!text.includes(foreign), `${name}: ${foreign}`)
  }
})

test('every file and command the Codex skills name exists where they say', async () => {
  for (const n of ['run', 'roadmap', 'resume']) {
    assert.match(skill(n), new RegExp(`^- COMMAND: \`${n}\`$`, 'm'))
    const ref = /Read `([^`]+)`, relative to this file/.exec(skill(n))[1]
    assert.equal(resolve(SKILLS, n, ref), join(PLUGIN, 'codex', 'references', 'procedure.md'))
  }
  for (const n of ['status', 'stop']) {
    assert.match(skill(n), new RegExp(`^node <plugin-root>/runner/cli\\.mjs ${n}$`, 'm'))
    assert.match(skill(n), /three levels above this file's directory/)
    assert.equal(resolve(SKILLS, n, '../../..'), PLUGIN)
  }
  assert.match(PROCEDURE, /two levels above this file's directory/)
  assert.ok(existsSync(join(PLUGIN, 'runner', 'cli.mjs')))

  // The command line of the procedure, as the runner reads it: all of it is understood.
  const line = /^node <plugin-root>\/runner\/cli\.mjs <COMMAND> (.+) <<'ARETELOOP_ARGS'$/m.exec(PROCEDURE)[1]
  assert.equal(line, '- --harness codex --detach')
  const r = tempRepo()
  try {
    const words = line.split(' ').filter(w => w !== '--detach')
    assert.equal(await main(['plan', ...words], { cwd: r.dir, out: () => {}, err: () => {}, adapters: { codex: fakeAdapter() }, stdin: () => '--full\nAdd "sum"\n' }), 0)
    assert.equal(statusData(undefined, r.dir).run.requirement, 'Add "sum"')
  } finally { r.cleanup() }
})

test('every flag the Codex skills offer is one areteloop reads', () => {
  const value = { '--mode': 'plan', '--until': 'M1', '--run': 'r1' }
  for (const [n, phase] of [['run', 'all'], ['roadmap', 'roadmap'], ['resume', 'resume']]) {
    const flags = [...new Set(skill(n).match(/`--[a-z-]+/g).map(f => f.slice(1)))]
    assert.ok(flags.length > 2, n)
    for (const f of flags) {
      const takes = new RegExp(`\`${f} (plan|N|<)`).test(skill(n))
      assert.doesNotThrow(() => parseUserArgs(phase, `${f}${takes ? ` ${value[f] || '5'}` : ''}\nthe text`), `${n} ${f}`)
    }
  }
})

test('a resume without answers starts from empty text', () => {
  const r = tempRepo()
  try {
    prepare({ phase: 'plan', requirement: 'x', flags: { limits: {}, models: {} } }, r.dir)
    assert.equal(parseUserArgs('resume', '\n\n').clarifications, '')
  } finally { r.cleanup() }
})
