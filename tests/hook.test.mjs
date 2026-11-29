import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { decide, record } from '../scripts/hook.mjs'
import { redact } from '../scripts/lib.mjs'
import { tempRepo, sh } from './helpers.mjs'

const HOOK = fileURLToPath(new URL('../scripts/hook.mjs', import.meta.url))
const bash = (role, command, cwd = '/tmp') => decide({ agent_type: `areteloop:${role}`, tool_name: 'Bash', tool_input: { command }, cwd })
const denied = d => d && d.hookSpecificOutput.permissionDecision === 'deny'

test('the guard ignores the main session and other plugins', () => {
  assert.equal(decide({ tool_name: 'Bash', tool_input: { command: 'git reset --hard' } }), null)
  assert.equal(decide({ agent_type: 'other:builder', tool_name: 'Bash', tool_input: { command: 'git reset --hard' } }), null)
})

test('the guard never returns allow', () => {
  for (const cmd of ['ls', 'npm test', 'git status', 'git diff HEAD~1']) {
    assert.equal(bash('builder', cmd), null)
  }
})

test('destructive git commands are denied for every role', () => {
  const cases = [
    'git push --force origin x', 'git push -f', 'git push origin +x', 'git push origin :x', 'git push --delete origin x',
    'git reset --hard HEAD~1', 'git clean -fd', 'git clean -xdf', 'git branch -D x', 'git checkout -- .', 'git restore .',
    'git checkout -f main', 'git stash', 'git stash drop', 'git rebase -i main', 'git commit --amend -m x', 'git tag v1',
    'gh pr merge 1', 'gh release create v1', 'npm publish', 'rm -rf /', 'rm -rf ~', 'rm -rf .', 'rm -rf ..', 'rm -rf .git',
    'git commit --no-verify -m x', 'claude --dangerously-skip-permissions', 'terraform apply', 'kubectl apply -f x.yaml',
    'echo ok && git reset --hard',
  ]
  for (const c of cases) for (const role of ['builder', 'simplifier', 'shipper', 'tester']) {
    assert.ok(denied(bash(role, c)), `${role}: ${c}`)
  }
})

test('builders may do ordinary safe git and file work on a feature branch', () => {
  const r = tempRepo()
  try {
    sh(r.dir, 'git', ['switch', '-qc', 'feature'])
    for (const c of ['git add src/a.js', 'git reset --keep abc1234', 'rm -rf dist', 'git revert --no-edit abc1234', 'git merge --no-ff --no-edit worktree-x', 'git branch -d worktree-x', 'git worktree remove /tmp/x']) {
      assert.equal(bash('builder', c, r.dir), null, c)
    }
  } finally { r.cleanup() }
})

test('read-only roles cannot edit files or change git state', () => {
  for (const role of ['definer', 'planner', 'tester', 'reviewer', 'judge']) {
    for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) {
      assert.ok(denied(decide({ agent_type: `areteloop:${role}`, tool_name: tool, tool_input: {} })), `${role} ${tool}`)
    }
    for (const c of ['git add .', 'git commit -m x', 'git checkout src/a.js', 'rm test/a.test.js', 'sed -i s/a/b/ x.js', 'mv a b', 'npm install left-pad']) {
      assert.ok(denied(bash(role, c)), `${role}: ${c}`)
    }
    for (const c of ['npm test', 'git diff main...HEAD', 'git log --oneline', 'cat package.json', 'pytest -q']) {
      assert.equal(bash(role, c), null, `${role}: ${c}`)
    }
  }
})

test('builders and simplifiers may edit files', () => {
  for (const role of ['builder', 'simplifier']) {
    assert.equal(decide({ agent_type: `areteloop:${role}`, tool_name: 'Edit', tool_input: {} }), null)
  }
})

function repoWithRun({ mode = 'pr', verdict = 'PASS', onRunBranch = true } = {}) {
  const r = tempRepo()
  const runId = '20261129-000000-abcd'
  const runBranch = `areteloop/${runId}`
  if (onRunBranch) sh(r.dir, 'git', ['switch', '-qc', runBranch])
  const dir = join(r.dir, '.areteloop', 'runs', runId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ runId, mode, repo: { root: r.dir, baseBranch: 'main', runBranch } }))
  writeFileSync(join(r.dir, '.areteloop', 'current'), runId)
  if (verdict) writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ role: 'judge', phase: 'judge', iteration: 1, output: { verdict } }) + '\n')
  return { ...r, runId, runBranch, events: join(dir, 'events.jsonl') }
}

test('publishing needs the shipper, pr mode and a PASS verdict', () => {
  const ok = repoWithRun()
  try {
    assert.equal(bash('shipper', `git push -u origin ${ok.runBranch}`, ok.dir), null)
    assert.equal(bash('shipper', 'gh pr create --draft --title x --body y', ok.dir), null)
    assert.ok(denied(bash('shipper', 'git push -u origin main', ok.dir)), 'wrong branch')
    assert.ok(denied(bash('builder', `git push -u origin ${ok.runBranch}`, ok.dir)), 'builder')
  } finally { ok.cleanup() }

  const local = repoWithRun({ mode: 'local' })
  try { assert.ok(denied(bash('shipper', `git push -u origin ${local.runBranch}`, local.dir))) } finally { local.cleanup() }

  const failed = repoWithRun({ verdict: 'FAIL' })
  try { assert.ok(denied(bash('shipper', 'gh pr create --draft', failed.dir))) } finally { failed.cleanup() }

  const none = repoWithRun({ verdict: null })
  try { assert.ok(denied(bash('shipper', 'gh pr create --draft', none.dir))) } finally { none.cleanup() }
})

test('agents never commit on the base or default branch', () => {
  const r = repoWithRun({ onRunBranch: false })
  try {
    assert.ok(denied(bash('builder', 'git commit -m x', r.dir)))
    sh(r.dir, 'git', ['switch', '-qc', r.runBranch])
    assert.equal(bash('builder', 'git commit -m x', r.dir), null)
  } finally { r.cleanup() }
})

test('the recorder appends stamped outputs, redacted, and ignores everything else', () => {
  const r = repoWithRun({ verdict: null })
  try {
    const base = { hook_event_name: 'PostToolUse', tool_name: 'StructuredOutput', cwd: r.dir, agent_id: 'a1', tool_use_id: 't1' }
    assert.equal(record({ ...base, agent_type: 'areteloop:tester', tool_input: { run: { runId: r.runId, phase: 'test', iteration: 2 }, notes: 'token=ghp_abcdefghijklmnopqrstuvwxyz0123' } }), true)
    assert.equal(record({ ...base, agent_type: 'other:tester', tool_input: { run: { runId: r.runId } } }), false)
    assert.equal(record({ ...base, agent_type: 'areteloop:tester', tool_input: { run: { runId: '../../etc' } } }), false)
    assert.equal(record({ ...base, agent_type: 'areteloop:tester', tool_input: { run: { runId: 'unknown-run' } } }), false)
    const lines = readFileSync(r.events, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(lines.length, 1)
    assert.equal(lines[0].role, 'tester')
    assert.equal(lines[0].iteration, 2)
    assert.equal(lines[0].output.run, undefined)
    assert.doesNotMatch(lines[0].output.notes, /ghp_/)
  } finally { r.cleanup() }
})

test('the recorder finds the main repository from inside a worktree', () => {
  const r = repoWithRun({ verdict: null })
  try {
    const wt = join(r.dir, '.claude', 'worktrees', 'w1')
    sh(r.dir, 'git', ['worktree', 'add', '-q', '-b', 'worktree-w1', wt])
    assert.equal(record({ hook_event_name: 'PostToolUse', tool_name: 'StructuredOutput', cwd: wt, agent_type: 'areteloop:builder', tool_input: { run: { runId: r.runId, phase: 'build', iteration: 1 }, status: 'done' } }), true)
    assert.ok(existsSync(r.events))
  } finally { r.cleanup() }
})

test('the hook process prints a deny decision and exits 0', () => {
  const out = execFileSync('node', [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', agent_type: 'areteloop:judge', tool_name: 'Write', tool_input: {} }), encoding: 'utf8' })
  assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, 'deny')
  const none = execFileSync('node', [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: {} }), encoding: 'utf8' })
  assert.equal(none, '')
})

test('redaction removes common secret shapes', () => {
  const s = redact({ a: 'key sk-ant-api03-abcdefghijklmnop', b: ['AKIAABCDEFGHIJKLMNOP', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz'], c: 'DB_PASSWORD=hunter2hunter2', d: 'https://user:pa55word@example.com/x', e: 'plain text stays' })
  assert.doesNotMatch(JSON.stringify(s), /sk-ant-api03|AKIAABCDEFGHIJKLMNOP|abcdefghijklmnopqrstuvwxyz|hunter2|pa55word/)
  assert.equal(s.e, 'plain text stays')
})
