// Single-repository and monorepo behavior that multi-repository support must not change.
// Repository identity is the git boundary: a monorepo with many packages is still one repository.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepare, parseUserArgs, stop, statusData } from '../plugin/scripts/state.mjs'
import { decide } from '../plugin/scripts/hook.mjs'
import { runLoop, runRoadmap, baseArgs, happy, plan, task, check, testOut } from './harness.mjs'
import { tempRepo, sh } from './helpers.mjs'

const CONFIG_HOME = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
writeFileSync(join(CONFIG_HOME, 'areteloop.json'), '{"keepAwake": false}\n')
process.on('exit', () => rmSync(CONFIG_HOME, { recursive: true, force: true }))
process.env.CLAUDE_CONFIG_DIR = CONFIG_HOME

const GOLDEN = fileURLToPath(new URL('./fixtures/single-repo-calls.json', import.meta.url))
const bash = (role, command, cwd) => decide({ agent_type: `areteloop:${role}`, tool_name: 'Bash', tool_input: { command }, cwd })
const write = (role, file_path, cwd) => decide({ agent_type: `areteloop:${role}`, tool_name: 'Write', tool_input: { file_path }, cwd })

function files(dir, tree) {
  for (const [path, content] of Object.entries(tree)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  sh(dir, 'git', ['add', '.'])
  sh(dir, 'git', ['commit', '-qm', 'layout'])
}

const TOPOLOGIES = {
  'a Cargo workspace': {
    tree: {
      'Cargo.toml': '[workspace]\nmembers = ["crates/core", "crates/cli"]\nresolver = "2"\n',
      'crates/core/Cargo.toml': '[package]\nname = "core"\nversion = "0.1.0"\nedition = "2021"\n',
      'crates/core/src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n',
      'crates/cli/Cargo.toml': '[package]\nname = "cli"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\ncore = { path = "../core" }\n',
      'crates/cli/src/main.rs': 'fn main() { println!("{}", core::add(1, 2)); }\n',
    },
    member: 'crates/core', file: 'crates/core/src/lib.rs', checks: ['cargo test -p core', 'cargo test --workspace'],
  },
  'a JavaScript and TypeScript workspace': {
    tree: {
      'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'], scripts: { test: 'npm test --workspaces', build: 'tsc -b' } }),
      'packages/lib/package.json': JSON.stringify({ name: '@x/lib', scripts: { test: 'node --test' } }),
      'packages/lib/src/index.ts': 'export const add = (a: number, b: number) => a + b\n',
      'packages/app/package.json': JSON.stringify({ name: '@x/app', dependencies: { '@x/lib': '*' }, scripts: { test: 'node --test' } }),
      'tsconfig.json': '{ "files": [], "references": [{ "path": "packages/lib" }, { "path": "packages/app" }] }\n',
    },
    member: 'packages/lib', file: 'packages/lib/src/index.ts', checks: ['npm test --workspace @x/lib', 'npm test'],
  },
  'a repository of several services': {
    tree: {
      'Makefile': 'test:\n\t$(MAKE) -C services/api test\n\t$(MAKE) -C services/web test\n',
      'docker-compose.yml': 'services:\n  api:\n    build: services/api\n  web:\n    build: services/web\n',
      'services/api/go.mod': 'module example.com/api\n\ngo 1.22\n',
      'services/api/main.go': 'package main\n\nfunc main() {}\n',
      'services/api/Makefile': 'test:\n\tgo test ./...\n',
      'services/web/package.json': JSON.stringify({ name: 'web', scripts: { test: 'node --test' } }),
      'services/web/Makefile': 'test:\n\tnpm test\n',
    },
    member: 'services/api', file: 'services/api/main.go', checks: ['make -C services/api test', 'cd services/web && npm test', 'make test'],
  },
}

for (const [name, t] of Object.entries(TOPOLOGIES)) {
  test(`${name} is one repository: one run, one branch, from the root or a member directory`, () => {
    const r = tempRepo()
    try {
      files(r.dir, t.tree)
      const fromMember = prepare({ phase: 'all', requirement: 'Change one member' }, join(r.dir, t.member))
      assert.equal(fromMember.repo.root, r.dir, 'the git root, not the member directory')
      assert.deepEqual(Object.keys(fromMember.repo).filter(k => fromMember.repo[k] !== undefined).sort(), ['baseBranch', 'baseSha', 'clean', 'ghAuth', 'hasRemote', 'headSha', 'root', 'runBranch', 'scratch', 'shell', ...(fromMember.repo.scripts ? ['scripts'] : [])].sort())
      assert.equal(fromMember.repos, undefined, 'no repository list for a single git root')
      const run = JSON.parse(readFileSync(join(r.dir, '.git', 'areteloop', 'runs', fromMember.runId, 'run.json'), 'utf8'))
      assert.deepEqual(Object.keys(run.repo).sort(), ['baseBranch', 'baseSha', 'root', 'runBranch'])
      assert.equal(sh(r.dir, 'git', ['branch', '--show-current']), fromMember.repo.runBranch)
      assert.equal(existsSync(join(r.dir, t.member, '.git')), false, 'nothing written in the member')

      // Agents start in the member directory the session started the run in, and work across members.
      const member = join(r.dir, t.member)
      const up = relative(member, r.dir)
      for (const c of ['git add . && git commit -m x', `git -C ${up} add .`, `cd ${up} && git add ${t.file} && git commit -m x`]) {
        assert.equal(bash('builder', c, member), null, c)
      }
      assert.equal(write('builder', join(r.dir, t.file), member), null, 'from a member directory')
      for (const c of t.checks) assert.equal(bash('tester', `cd ${up} && ${c}`, member), null, c)
      // Once the session's shell moved to the root, agents started there are refused (#106).
      assert.match(bash('builder', 'git status', r.dir).hookSpecificOutput.permissionDecisionReason, /the session's working directory moved/)

      // Stop and resume keep the same run and branch.
      stop(fromMember.runId, r.dir)
      const resumed = prepare(parseUserArgs('resume', ''), member)
      assert.equal(resumed.runId, fromMember.runId)
      assert.equal(resumed.repo.runBranch, fromMember.repo.runBranch)
      assert.equal(statusData(resumed.runId, r.dir).run.repo.root, r.dir)

      // Resumed from the root, agents work from the root.
      stop(fromMember.runId, r.dir)
      assert.equal(prepare(parseUserArgs('resume', ''), r.dir).runId, fromMember.runId)
      for (const c of [`cd ${t.member} && git add . && git commit -m x`, `git -C ${t.member} add .`, `git add ${t.file} && git commit -m x`]) {
        assert.equal(bash('builder', c, r.dir), null, c)
      }
      assert.equal(write('builder', join(r.dir, t.file), r.dir), null)
      for (const c of t.checks) assert.equal(bash('tester', c, r.dir), null, c)
    } finally { r.cleanup() }
  })
}

test('a run recorded by 0.8.1, without any newer field, is still shown and resumed', () => {
  const r = tempRepo()
  try {
    const runId = '20261201-090000-0a1b'
    const runBranch = `areteloop/${runId}`
    const base = sh(r.dir, 'git', ['rev-parse', 'HEAD'])
    sh(r.dir, 'git', ['switch', '-qc', runBranch])
    const dir = join(r.dir, '.git', 'areteloop', 'runs', runId)
    mkdirSync(dir, { recursive: true })
    // The exact shape 0.8.1 wrote (state.mjs createRun), after one stopped attempt.
    writeFileSync(join(dir, 'run.json'), JSON.stringify({
      runId, pluginVersion: '0.8.1', createdAt: '2026-12-01T09:00:00.000Z', mode: 'local', path: 'auto',
      requirement: 'Add sum', clarifications: '', limits: {}, models: {},
      repo: { root: r.dir, baseSha: base, baseBranch: 'main', runBranch },
      status: 'stopped', terminationReason: 'stopped_by_user',
      history: [{ phase: 'all', startedAt: '2026-12-01T09:00:00.000Z', pluginVersion: '0.8.1', endedAt: '2026-12-01T09:10:00.000Z', durationMs: 600000, status: 'stopped', terminationReason: 'stopped_by_user' }],
    }))
    writeFileSync(join(dir, 'events.jsonl'), '')
    const data = statusData(runId, r.dir)
    assert.equal(data.run.repo.runBranch, runBranch)
    const resumed = prepare(parseUserArgs('resume', `--run ${runId}`), r.dir)
    assert.equal(resumed.runId, runId)
    assert.equal(resumed.repo.runBranch, runBranch)
    assert.equal(resumed.repo.baseSha, base)
    assert.equal(resumed.repos, undefined)
  } finally { r.cleanup() }
})

// Every agent prompt and option of a single-repository run, compared with a stored copy.
// A change here changes what single-repository users send to the model: review the diff in
// tests/fixtures/single-repo-calls.json, and regenerate it with UPDATE_GOLDEN=1 npm test.
test('single-repository runs send the same prompts as before', async () => {
  const snap = calls => calls.map(c => ({ role: c.role, label: c.label, phase: c.phase, model: c.model, isolation: c.isolation, prompt: c.prompt }))
  const full = await runLoop(baseArgs(), happy())
  const ms = id => ({ id, title: `title ${id}`, goal: `goal ${id}`, scope: [`scope ${id}`], acceptanceOutline: [`done ${id}`], userOutcome: '', dependsOn: id === 'M2' ? ['M1'] : [], checksRiskiestAssumption: false, checkpoint: { needed: false, showUser: '', question: '' } })
  const roadmapArgs = baseArgs({ specPath: 'docs/SPEC.md', auto: true })
  delete roadmapArgs.requirement
  const roadmap = await runRoadmap(roadmapArgs, happy({
    roadmapper: { summary: 'two steps', milestones: [ms('M1'), ms('M2')], questions: [], riskiestAssumption: { statement: '', why: '', cheapCheck: '' }, qualityDependent: false, openEnded: false, problems: [] },
    planner: ({ prompt }) => {
      const id = /milestone (M\d)/.exec(prompt)[1]
      return plan({ tasks: [task('T1', [`src/${id}.js`])], checks: [{ name: `test-${id}`, command: `npm test -- ${id}`, kind: 'test', required: true }] })
    },
    tester: ({ prompt }) => testOut([...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => check(m[1]))),
  }))
  const now = JSON.parse(JSON.stringify({ full: snap(full.calls), roadmap: snap(roadmap.calls) }))
  if (process.env.UPDATE_GOLDEN === '1' || !existsSync(GOLDEN)) writeFileSync(GOLDEN, JSON.stringify(now, null, 2) + '\n')
  assert.deepEqual(now, JSON.parse(readFileSync(GOLDEN, 'utf8')))
})
