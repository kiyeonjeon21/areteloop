import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync, appendFileSync, mkdtempSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { decide, record, screenOutput, expandWorkflowArgs, screenBudget, screenHead, summarizeTranscript, recordUsage, noteBashTiming, screenAttribution } from '../plugin/scripts/hook.mjs'
import { prepare, storeWorkflowArgs, stop } from '../plugin/scripts/state.mjs'
import { redact, digest } from '../plugin/scripts/lib.mjs'
import { tempRepo, sh } from './helpers.mjs'

process.env.CLAUDE_CONFIG_DIR = '/nonexistent-areteloop-test'
const HOOK = fileURLToPath(new URL('../plugin/scripts/hook.mjs', import.meta.url))
const bash = (role, command, cwd = '/tmp') => decide({ agent_type: `areteloop:${role}`, tool_name: 'Bash', tool_input: { command }, cwd })
const denied = d => d && d.hookSpecificOutput.permissionDecision === 'deny'
const whyOf = d => (d ? d.hookSpecificOutput.permissionDecisionReason : '')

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
  // Outside any repository: without a cwd the guard reads the process's, which may hold a live run.
  for (const role of ['builder', 'simplifier']) {
    assert.equal(decide({ agent_type: `areteloop:${role}`, tool_name: 'Edit', tool_input: {}, cwd: '/tmp' }), null)
  }
})

function repoWithRun({ mode = 'pr', verdict = 'PASS', onRunBranch = true } = {}) {
  const r = tempRepo()
  const runId = '20261129-000000-abcd'
  const runBranch = `areteloop/${runId}`
  if (onRunBranch) sh(r.dir, 'git', ['switch', '-qc', runBranch])
  const dir = join(r.dir, '.git', 'areteloop', 'runs', runId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ runId, mode, repo: { root: r.dir, baseBranch: 'main', runBranch } }))
  writeFileSync(join(r.dir, '.git', 'areteloop', 'current'), runId)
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

test('agent commits with an AI co-author trailer are denied unless the configuration allows them', () => {
  // Found in real runs (issue #3): 48 of 92 builder commits carried the trailer despite the user's CLAUDE.md.
  const r = tempRepo()
  try {
    sh(r.dir, 'git', ['switch', '-qc', 'feature'])
    writeFileSync(join(r.dir, 'msg.txt'), 'feat: x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n')
    const withTrailer = [
      `git commit -m "feat: x" -m "Co-Authored-By: Claude <noreply@anthropic.com>"`,
      "git commit -m \"$(cat <<'EOF'\nfeat: x\n\nCo-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>\nEOF\n)\"",
      "git commit -F - <<'EOF'\nfeat: x\n\nco-authored-by: Claude Code <x@y.z>\nEOF",
      'git commit -F msg.txt',
      'git commit --file=msg.txt',
      'git add a.js && git commit -m "feat: x\n\nCo-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"',
    ]
    for (const c of withTrailer) for (const role of ['builder', 'simplifier']) {
      const d = bash(role, c, r.dir)
      assert.ok(denied(d), `${role}: ${c}`)
      assert.match(d.hookSpecificOutput.permissionDecisionReason, /Commit again without it/)
    }
    // Ordinary commits, a person's trailer, and a message that only mentions the word pass.
    for (const c of ['git commit -m "feat: x"', 'git commit -m "feat: x" -m "Co-Authored-By: Ada Lovelace <ada@example.com>"', 'git commit -m "docs: explain how Co-Authored-By: Claude lines are handled"']) {
      assert.equal(bash('builder', c, r.dir), null, c)
    }
    mkdirSync(join(r.dir, '.claude'))
    writeFileSync(join(r.dir, '.claude', 'areteloop.json'), JSON.stringify({ allowCoAuthorTrailer: true }))
    for (const c of withTrailer) assert.equal(bash('builder', c, r.dir), null, `allowed: ${c}`)
  } finally { r.cleanup() }
})

test('Claude-Session and "Generated with Claude Code" lines are refused like an AI co-author trailer', () => {
  // Issue #76: four simplifier commits ended with a Claude-Session trailer.
  const r = repoWithRun({ verdict: null })
  try {
    for (const c of [
      'git commit -m "refactor: x" -m "Claude-Session: https://claude.ai/code/session_abc"',
      "git commit -F - <<'EOF'\nrefactor: x\n\nClaude-Session: https://claude.ai/code/session_abc\nEOF",
      'git commit -m "feat: x" -m "🤖 Generated with [Claude Code](https://claude.com/claude-code)"',
      'git commit -m "feat: x" -m "Generated with Claude Code"',
    ]) {
      const d = bash('simplifier', c, r.dir)
      assert.ok(denied(d), c)
      assert.match(d.hookSpecificOutput.permissionDecisionReason, /agent attribution line/)
    }
    assert.equal(bash('builder', 'git commit -m "docs: say that sessions are linked in the PR, not in commits"', r.dir), null)
  } finally { r.cleanup() }
})

test('a builder may amend only to remove an attribution line from the newest unpushed commit, with nothing staged', () => {
  const r = repoWithRun({ verdict: null })
  try {
    const commit = msg => { writeFileSync(join(r.dir, `f${Math.random()}.txt`), 'x'); sh(r.dir, 'git', ['add', '.']); sh(r.dir, 'git', ['commit', '-qm', msg]) }
    const amend = 'git commit --amend -m "feat: x"'
    commit('feat: x')
    assert.ok(denied(bash('builder', amend, r.dir)), 'no attribution line to remove')
    commit('feat: x\n\nClaude-Session: https://claude.ai/code/session_abc')
    assert.equal(bash('builder', amend, r.dir), null, 'removes the line')
    assert.equal(bash('builder', "git commit --amend -F - <<'EOF'\nfeat: x\nEOF", r.dir), null)
    assert.ok(denied(bash('builder', 'git commit --amend -m "feat: x" -m "Claude-Session: y"', r.dir)), 'keeps a line')
    assert.ok(denied(bash('builder', 'git commit --amend --no-edit', r.dir)), 'message unchanged')
    assert.ok(denied(bash('builder', 'git commit --amend -am "feat: x"', r.dir)), 'would stage changes')
    assert.ok(denied(bash('builder', 'git commit --amend -a -m "feat: x"', r.dir)), 'would stage changes (-a)')
    assert.ok(denied(bash('builder', 'git commit --amend --all -m "feat: x"', r.dir)), 'would stage changes (--all)')
    assert.ok(denied(bash('reviewer', amend, r.dir)), 'read-only role')
    writeFileSync(join(r.dir, 'staged.txt'), 'y'); sh(r.dir, 'git', ['add', 'staged.txt'])
    assert.ok(denied(bash('builder', amend, r.dir)), 'something staged')
    sh(r.dir, 'git', ['reset', '-q', 'staged.txt'])
    // Pushed: a remote branch contains HEAD.
    sh(r.dir, 'git', ['update-ref', 'refs/remotes/origin/x', 'HEAD'])
    assert.ok(denied(bash('builder', amend, r.dir)), 'already pushed')
  } finally { r.cleanup() }
})

test('a builder or simplifier output is refused while the newest commit has an attribution line', () => {
  const r = repoWithRun({ verdict: null })
  try {
    writeFileSync(join(r.dir, 'a.txt'), 'a'); sh(r.dir, 'git', ['add', '.']); sh(r.dir, 'git', ['commit', '-qm', 'feat: a\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>'])
    const head = sh(r.dir, 'git', ['rev-parse', 'HEAD'])
    const so = (role, out) => screenOutput({ agent_type: `areteloop:${role}`, tool_name: 'StructuredOutput', tool_input: { run: { runId: r.runId, phase: 'build', iteration: 1 }, ...out }, cwd: r.dir })
    assert.match(so('builder', { headSha: head }).hookSpecificOutput.permissionDecisionReason, /has an agent attribution line[\s\S]*git commit --amend -m/)
    assert.match(so('simplifier', { commitSha: head }).hookSpecificOutput.permissionDecisionReason, /agent attribution line/)
    sh(r.dir, 'git', ['commit', '-q', '--amend', '-m', 'feat: a'])
    assert.equal(so('builder', { headSha: sh(r.dir, 'git', ['rev-parse', 'HEAD']) }), null)
    assert.equal(screenAttribution(r.dir), null)
  } finally { r.cleanup() }
})

test('an attribution line in the commit the run started from is not the run\'s to remove (#101)', () => {
  const r = repoWithRun({ verdict: null, onRunBranch: false })
  try {
    // The user's base commit carries the line, perhaps already pushed; no agent may amend it.
    sh(r.dir, 'git', ['commit', '-q', '--amend', '-m', 'feat: base\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>'])
    const base = sh(r.dir, 'git', ['rev-parse', 'HEAD'])
    sh(r.dir, 'git', ['switch', '-qc', r.runBranch])
    const runJson = join(r.dir, '.git', 'areteloop', 'runs', r.runId, 'run.json')
    writeFileSync(runJson, JSON.stringify({ ...JSON.parse(readFileSync(runJson, 'utf8')), repo: { root: r.dir, baseSha: base, baseBranch: 'main', runBranch: r.runBranch } }))
    const so = (role, out) => screenOutput({ agent_type: `areteloop:${role}`, tool_name: 'StructuredOutput', tool_input: { run: { runId: r.runId, phase: 'build', iteration: 1 }, ...out }, cwd: r.dir })
    // A task that made no commit reports the base as its HEAD.
    assert.equal(so('builder', { headSha: base, completedTaskIds: ['T1'] }), null)
    assert.equal(so('simplifier', { changed: false, commitSha: base }), null)
    assert.equal(screenAttribution(r.dir, base), null)
    // Without a known base, HEAD is checked as before.
    assert.match(screenAttribution(r.dir).hookSpecificOutput.permissionDecisionReason, /agent attribution line/)
    // A commit the run made with the line is still refused.
    writeFileSync(join(r.dir, 'b.txt'), 'b'); sh(r.dir, 'git', ['add', '.']); sh(r.dir, 'git', ['commit', '-qm', 'feat: b\n\nClaude-Session: https://claude.ai/code/session_abc'])
    const head = sh(r.dir, 'git', ['rev-parse', 'HEAD'])
    assert.match(so('builder', { headSha: head }).hookSpecificOutput.permissionDecisionReason, /commit [0-9a-f]+ has an agent attribution line/)
    // So is one without it on top of the base: only the newest commit is read, and it is the run's.
    sh(r.dir, 'git', ['commit', '-q', '--amend', '-m', 'feat: b'])
    assert.equal(so('builder', { headSha: sh(r.dir, 'git', ['rev-parse', 'HEAD']) }), null)
  } finally { r.cleanup() }
})

test('agents never commit on the base or default branch', () => {
  const r = repoWithRun({ onRunBranch: false })
  try {
    assert.ok(denied(bash('builder', 'git commit -m x', r.dir)))
    sh(r.dir, 'git', ['switch', '-qc', r.runBranch])
    assert.equal(bash('builder', 'git commit -m x', r.dir), null)
  } finally { r.cleanup() }
})

test('agents change only the repository the run works in, whatever directory a command moves to', () => {
  // A builder on the run branch could commit to a sibling repository's main with `cd ../b && git commit`,
  // because the guard judged every command by the hook's cwd.
  const r = repoWithRun({ verdict: null })
  const other = tempRepo()
  const edit = (role, file_path, cwd = r.dir) => decide({ agent_type: `areteloop:${role}`, tool_name: 'Write', tool_input: { file_path }, cwd })
  try {
    sh(r.dir, 'git', ['worktree', 'add', '-qb', 'worktree-wf_1-1', join(r.dir, '.claude', 'worktrees', 'wf_1-1')])
    const o = other.dir
    for (const c of [
      `cd ${o} && git commit -m x`, `(cd ${o}; git commit -m x)`, `bash -c 'cd ${o} && git add a.txt'`, `pushd ${o} && git add a.txt`,
      `git -C ${o} add a.txt`, `git -C ${o} branch -D worktree-x`, `git -C ${o} restore -- a.txt`, `cd ${o}; cd ${r.dir}; git commit -m x`,
      `GIT_DIR=${o}/.git git commit -m x`, `env GIT_WORK_TREE=${o} git add a.txt`, `export GIT_DIR=${o}/.git; git commit -m x`,
      `GIT_INDEX_FILE=/tmp/i git add a.txt`, `CDPATH=${dirname(o)} cd x && git add a.txt`, `git --git-dir=${o}/.git add a.txt`,
      'cd $SOMEWHERE && git add a.txt', 'cd - && git commit -m x', 'popd && git commit -m x', `git -C "$X" add a.txt`,
      // Found in review: env changes directory or splits a string into a command itself.
      `env --chdir=${o} git commit -am x`, `env -C ${o} git commit -am x`, `env -C${o} git add a.txt`, `env -S 'git -C ${o} commit -am x'`,
      `env --split-string="git -C ${o} add a.txt"`, `env -C "$D" git commit -m x`,
      // ... and an inline alias or other setting runs anything.
      `git -c alias.ci='!git -C ${o} commit -am x' ci`, `git -calias.ci=!sh ci`, `git -c core.hooksPath=/x commit -m x`, `git -c core.worktree=${o} add a.txt`,
      'git -c "$CFG" commit -m x', 'git --config-env=alias.x=V x', `GIT_CONFIG_PARAMETERS="'alias.ci=!x'" git ci`,
    ]) assert.ok(denied(bash('builder', c, r.dir)), c)
    assert.ok(denied(bash('tester', `cd ${o} && git restore -- a.txt`, r.dir)), 'a read-only restore in another repository')
    const onMain = join(r.dir, '.claude', 'worktrees', 'main-checkout')
    sh(r.dir, 'git', ['worktree', 'add', '-q', onMain, 'main'])
    assert.ok(denied(bash('builder', `cd ${onMain} && git commit -m x`, r.dir)), 'the same repository, but a working tree on main')
    assert.ok(denied(bash('builder', `mkdir -p ${onMain}/newdir && cd ${onMain}/newdir && git commit -m x`, r.dir)), 'and a directory not created yet inside it')
    for (const c of [
      'git add a.txt && git commit -m x', 'git -C . add a.txt', 'cd src && git add a.txt', `cd ${r.dir} && git commit -m x`,
      `cd .claude/worktrees/wf_1-1 && git commit -m x`, `git -C .claude/worktrees/wf_1-1 add a.txt`,
      `cd ${o} && git log --oneline`, `git -C ${o} diff`, `cd ${o} && npm test`, 'git branch --show-current',
      // Found in review: these were refused although they stay in the run's repository.
      'cd src && npm test && cd .. && git add -A && git commit -m x', 'mkdir newpkg && cd newpkg && git add . && git commit -m x',
      'git commit -m "docs: explain GIT_DIR=... handling"', 'git -c user.name=Bot -c user.email=b@x commit -m x', 'git -c core.quotepath=false status',
      'env -C src npm test', 'env -S "npm test"',
    ]) assert.equal(bash('builder', c, r.dir), null, c)
    const lane = join(r.dir, '.claude', 'worktrees', 'wf_1-1')
    assert.equal(bash('builder', 'git commit -m x', lane), null, 'a lane builder commits in its worktree')
    assert.equal(bash('builder', `cd ${r.dir} && git cherry-pick a..b`, lane), null, 'and may reach the main working tree of the same repository')

    assert.ok(denied(edit('builder', join(o, 'a.txt'))), 'Write into another repository')
    assert.ok(denied(edit('simplifier', '../outside.txt')), 'a relative path out of the repository')
    symlinkSync(o, join(r.dir, 'link'))
    assert.ok(denied(edit('builder', join(r.dir, 'link', 'a.txt'))), 'a symbolic link out of the repository')
    assert.equal(edit('builder', join(r.dir, 'src', 'new.txt')), null)
    assert.equal(edit('builder', join(r.dir, '.claude', 'worktrees', 'wf_1-1', 'a.txt')), null)
    assert.equal(edit('builder', join(r.dir, '.claude', 'worktrees', 'wf_1-1', 'a.txt'), join(r.dir, '.claude', 'worktrees', 'wf_1-1')), null)
  } finally { r.cleanup(); other.cleanup() }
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

test('redaction covers JSON-quoted keys, provider tokens, Basic auth and truncated keys', () => {
  const s = JSON.stringify(redact({
    a: '{"api_key": "abcd1234efgh5678"}', b: '"password": "hunter2hunter2"', c: 'sk_live_abcdefghijklmnop1234', d: 'AIzaSyA1234567890abcdefghijklmnopqrstu',
    e: 'glpat-abcdefghijklmnop1234', f: 'npm_abcdefghijklmnopqrstuvwxyz0123456789', g: 'Authorization: Basic dXNlcjpwYXNzd29yZA==',
    h: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n(truncated)',
  }))
  for (const leak of ['abcd1234efgh5678', 'hunter2hunter2', 'sk_live_abcdef', 'AIzaSyA123', 'glpat-abc', 'npm_abcdef', 'dXNlcjpw', 'MIIEowIBAAKCAQEA']) {
    assert.ok(!s.includes(leak), leak)
  }
})

test('redaction removes common secret shapes', () => {
  const s = redact({ a: 'key sk-ant-api03-abcdefghijklmnop', b: ['AKIAABCDEFGHIJKLMNOP', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz'], c: 'DB_PASSWORD=hunter2hunter2', d: 'https://user:pa55word@example.com/x', e: 'plain text stays' })
  assert.doesNotMatch(JSON.stringify(s), /sk-ant-api03|AKIAABCDEFGHIJKLMNOP|abcdefghijklmnopqrstuvwxyz|hunter2|pa55word/)
  assert.equal(s.e, 'plain text stays')
})

// Bypasses found by an independent review of the first guard. Each must be denied.
test('review bypasses: push and publish forms are denied for non-shippers', () => {
  const cases = [
    'git -C . push --force origin +main', 'git -c x=y push origin main', '"git" push origin main', 'g\\it push origin main',
    'p=push; git $p origin main', 'git send-pack origin main', 'gh -R o/r pr create --title x', 'gh pr new --title x',
    'ls\ngit push origin main', 'echo $(git push origin main)', 'echo `git push origin main`', 'bash -c "git push origin main"',
    'sh -c \'git push -f\'', 'eval git push origin main', 'env FOO=1 git push', 'command git push', '/usr/bin/git push',
    'xargs git push < /dev/null', 'timeout 10 git push origin main', 'git --git-dir=.git push origin main',
    'g=git; $g push origin main', '${GIT:-git} push origin main', '"$(which git)" push origin main',
  ]
  for (const c of cases) for (const role of ['builder', 'simplifier', 'tester']) assert.ok(denied(bash(role, c)), `${role}: ${c}`)
})

test('review bypasses: read-only roles cannot write through shell tricks', () => {
  const cases = [
    'echo x > a.txt', 'echo x >> a.txt', 'printf x | tee a.txt', 'cat > a.txt <<EOF\nx\nEOF', 'dd of=a.txt', 'find . -delete',
    'find . -name x -exec rm {} ;', 'git -C . add a.txt', 'git -c user.name=x commit -m x', 'ls\nrm a.txt', 'xargs rm < list',
    '(rm a.txt)', 'ls $(rm a.txt)', 'sed -e s/a/b/ -i a.txt', 'perl -p -i -e s/a/b/ a.txt', 'git config alias.p push',
    'git update-ref refs/heads/main HEAD~1', 'git fetch', 'npm ci', 'echo x &> a.txt', 'cp a b', 'touch a', 'git apply x.patch',
    'git stash', 'git checkout main', 'git merge x', 'bash -c "echo x > a.txt"',
  ]
  for (const role of ['tester', 'judge', 'reviewer', 'shipper']) for (const c of cases) assert.ok(denied(bash(role, c)), `${role}: ${c}`)
})

test('every role may list tags and stashes, and no role may create, move or delete one', () => {
  // Found in a real run: a judge's `git -C textkit tag` was refused, although it only lists tags.
  for (const role of ['judge', 'builder']) {
    for (const c of ['git tag', 'git tag -l', "git tag --list 'v*'", 'git tag -n --sort=-creatordate', 'git tag --contains HEAD', 'git -C ../lib tag']) assert.equal(bash(role, c), null, `${role}: ${c}`)
    for (const c of ['git tag v1', 'git tag -a v1 -m x', 'git tag -d v1', 'git tag -f v1 HEAD', 'git tag v1 --list', 'git tag -l -d v1']) assert.ok(denied(bash(role, c)), `${role}: ${c}`)
    for (const c of ['git stash list', 'git stash show', 'git stash show -p stash@{0}']) assert.equal(bash(role, c), null, `${role}: ${c}`)
    for (const c of ['git stash', 'git stash push', 'git stash pop', 'git stash drop', 'git stash clear', 'git stash -- list', 'git stash save list', 'git stash apply']) assert.ok(denied(bash(role, c)), `${role}: ${c}`)
  }
})

test('read-only roles may still run real verification commands', () => {
  const ok = [
    'npm test', 'npm run lint 2>&1', 'node --test > /dev/null', 'node -e "import(\'./src/a.js\').then(m => process.exit(m.f() ? 0 : 1))"',
    'pytest -q 2>&1 | tail -20', 'git diff abc...HEAD', 'git -C . log --oneline -5', 'git status --porcelain', 'git branch --show-current',
    'test -z "$(git diff --name-only abc | grep -v -x -e src/a.js)"', 'grep -rn "x" src', 'cat <<EOF | node -\nconsole.log(1 > 0)\nEOF',
    'git config --get user.name', 'git remote -v', 'git worktree list', 'gh pr view 1', 'gh auth status',
  ]
  for (const c of ok) assert.equal(bash('tester', c), null, c)
})

test('review bypasses: the shipper can only push the run branch by name', () => {
  const ok = repoWithRun()
  try {
    for (const c of [`git push origin ${ok.runBranch}:main`, `git push origin ${ok.runBranch} main`, `git push --all origin # ${ok.runBranch}`,
      `git push origin HEAD:refs/heads/main ${ok.runBranch}`, 'gh pr ready 1', 'gh pr edit 1 --base main', 'gh pr create --title x',
      `gh pr create --draft --head main`, 'gh pr merge 1', 'gh api repos/o/r', 'gh release create v1', `git -C . push -u origin ${ok.runBranch}`]) {
      assert.ok(denied(bash('shipper', c, ok.dir)), c)
    }
    assert.equal(bash('shipper', `git push --set-upstream origin ${ok.runBranch}`, ok.dir), null)
    assert.equal(bash('shipper', `gh pr create --draft --base main --head ${ok.runBranch} --title x --body-file - <<'EOF'\nbody\nEOF`, ok.dir), null)
  } finally { ok.cleanup() }
})

test('publishing is denied when code changed after the last PASS', () => {
  const r = repoWithRun()
  try {
    appendFileSync(r.events, JSON.stringify({ role: 'builder', phase: 'build', iteration: 2, output: { status: 'done' } }) + '\n')
    assert.ok(denied(bash('shipper', `git push -u origin ${r.runBranch}`, r.dir)))
  } finally { r.cleanup() }
})

test('no agent may touch run state', () => {
  for (const role of ['builder', 'simplifier']) {
    assert.ok(denied(decide({ agent_type: `areteloop:${role}`, tool_name: 'Write', tool_input: { file_path: '/r/.git/areteloop/runs/x/events.jsonl' } })))
    assert.ok(denied(decide({ agent_type: `areteloop:${role}`, tool_name: 'Edit', tool_input: { file_path: '/r/.git/hooks/pre-commit' } })))
    assert.ok(denied(bash(role, 'echo {} >> .git/areteloop/runs/x/events.jsonl')))
    assert.ok(denied(bash(role, 'echo {} >> "$(git rev-parse --git-common-dir)/areteloop/runs/x/events.jsonl"')))
    assert.ok(denied(bash(role, 'cd .git && echo x > areteloop/current')))
    assert.ok(denied(bash(role, 'rm -rf .git/areteloop')))
  }
})

test('review bypasses: ignored files and other worktrees are protected', () => {
  for (const c of ['git clean --force -x', 'git clean -xdf', 'git worktree remove --force /x', 'git worktree remove -f /x', 'git branch -d main', 'git branch -d feature', 'git reset --soft HEAD~1', 'git switch main']) {
    assert.ok(denied(bash('builder', c)), c)
  }
})

test('the guard denies commands it cannot parse', () => {
  assert.ok(denied(bash('builder', 'echo "unterminated')))
  assert.ok(denied(bash('builder', 'echo $(ls')))
  assert.ok(denied(bash('builder', "echo $(echo ')")))
})

test('parentheses that are quoted or escaped inside a command substitution do not end it', () => {
  // Found in a real roadmap run: a planned check with an escaped \( in a grep pattern was denied as unparsable, twice, and failed the milestone.
  const ok = [
    String.raw`test "$(grep -cE "addEventListener\(['\"](push|notificationclick)" public/sw.js)" -eq 2`,
    String.raw`test $(grep -c '(' a.txt) -eq 1`,
    String.raw`test "$(grep -c ')' a.txt)" -eq 1`,
    String.raw`echo "$(echo "a)b")"`,
    String.raw`echo $(echo \))`,
    'echo $(echo `echo )`)',
    'echo "$(echo "$(echo "(")")"',
  ]
  for (const c of ok) assert.equal(bash('tester', c), null, c)
})

test('a quoted parenthesis cannot hide a command inside a command substitution', () => {
  const pushes = ["echo $(echo ')'; git push origin main)", 'echo "$(echo "(" ; git push origin main)"', String.raw`echo $(echo \(; git push origin main)`]
  for (const c of pushes) for (const role of ['builder', 'tester']) assert.ok(denied(bash(role, c)), `${role}: ${c}`)
  const writes = ["ls $(echo ')' ; rm a.txt)", 'ls "$(echo ")" && rm a.txt)"', 'ls "$(echo "(" ; echo x > a.txt)"']
  for (const c of writes) assert.ok(denied(bash('tester', c)), c)
})

test('recording the workflow report finalizes the run without any later command', () => {
  const r = repoWithRun({ verdict: null })
  try {
    const input = { hook_event_name: 'PostToolUse', tool_name: 'StructuredOutput', cwd: r.dir, agent_type: 'areteloop:recorder',
      tool_input: { run: { runId: r.runId, phase: 'report', iteration: 1 }, report: { status: 'ready', terminationReason: 'quality_gate_passed', nextSteps: ['merge'] } } }
    const run0 = JSON.parse(readFileSync(join(r.dir, '.git', 'areteloop', 'runs', r.runId, 'run.json'), 'utf8'))
    run0.history = [{ phase: 'all', startedAt: new Date().toISOString() }]
    writeFileSync(join(r.dir, '.git', 'areteloop', 'runs', r.runId, 'run.json'), JSON.stringify(run0))
    assert.equal(record(input), true)
    const dir = join(r.dir, '.git', 'areteloop', 'runs', r.runId)
    assert.equal(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')).terminationReason, 'quality_gate_passed')
    assert.equal(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).status, 'ready')
    assert.ok(!existsSync(join(r.dir, '.git', 'areteloop', 'current')), 'the active run is cleared')
    record(input)
    assert.equal(readFileSync(join(dir, 'results.jsonl'), 'utf8').trim().split('\n').length, 1, 'finalizing twice changes nothing')
  } finally { r.cleanup() }
})

// A recorder's outputs for a value split into pieces of `size` characters (loop.js recordPieces).
function piecesOf(runId, phase, value, size = 40) {
  const text = JSON.stringify(value)
  const texts = text.match(new RegExp(`[^]{1,${size}}`, 'gu'))
  return texts.map((t, index) => ({ run: { runId, phase, iteration: 0 }, id: digest(text), index, count: texts.length, text: `piece: ${t} :end` }))
}
const lines = f => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])

test('a record that arrives in pieces, in any order, becomes one event when the last one is there (#143)', () => {
  const r = repoWithRun({ verdict: null })
  try {
    const dir = dirname(r.events)
    const send = tool_input => record({ hook_event_name: 'PostToolUse', tool_name: 'StructuredOutput', cwd: r.dir, agent_type: 'areteloop:recorder', tool_input })
    const value = { result: { milestone: 'M1', gatePassed: true, detail: 'a "quoted" line\nand 🙂 more, with a token ghp_abcdefghijklmnopqrstuvwxyz0123456789' } }
    const p = piecesOf(r.runId, 'milestone', value)
    assert.ok(p.length > 3)
    for (const x of [p[2], ...p.slice(3), p[0], p[0]]) send(x)
    assert.deepEqual(lines(r.events), [], 'nothing is recorded while a piece is missing')
    send(p[1])
    const [e, ...rest] = lines(r.events)
    assert.deepEqual(rest, [])
    assert.deepEqual([e.role, e.phase], ['recorder', 'milestone'])
    assert.equal(e.output.result.gatePassed, true)
    assert.match(e.output.result.detail, /^a "quoted" line\nand 🙂 more/)
    assert.doesNotMatch(JSON.stringify(e), /ghp_abc/, 'redacted as a whole, though a piece boundary may cut a secret')
    assert.ok(!existsSync(join(dir, 'pieces', p[0].id)), 'the pieces are gone')
    // Pieces of another value never complete this one.
    const other = piecesOf(r.runId, 'milestone', { result: { ...value.result, milestone: 'M2' } })
    send(p[0])
    for (const x of other.slice(1)) send(x)
    assert.equal(lines(r.events).length, 1)
    // Pieces that are not what the workflow sends are ignored; other roles cannot record any.
    for (const bad of [{ id: '../../x' }, { index: -1 }, { index: 99 }, { count: 0 }, { count: 1.5 }, { text: 'no marks' }]) {
      const before = readdirSync(join(dir, 'pieces'), { recursive: true }).sort()
      send({ ...p[0], ...bad })
      assert.deepEqual(readdirSync(join(dir, 'pieces'), { recursive: true }).sort(), before, JSON.stringify(bad))
      assert.ok(p[0].text.includes(readFileSync(join(dir, 'pieces', p[0].id, '0'), 'utf8')), 'the piece already there is not replaced')
      assert.deepEqual(readdirSync(dirname(dir)), [r.runId], 'nothing is written outside the run')
    }
    const one = piecesOf(r.runId, 'milestone', { result: { milestone: 'M3', gatePassed: true } }, 1000)[0]
    record({ tool_name: 'StructuredOutput', cwd: r.dir, agent_type: 'areteloop:builder', tool_input: one })
    assert.ok(!lines(r.events).some(x => x.output.result && x.output.result.milestone === 'M3'))
    assert.throws(() => send({ ...one, text: one.text.replace('M3', 'M4') }), /do not make up the value/)
    assert.ok(!lines(r.events).some(x => x.output.result && x.output.result.milestone === 'M4'))
  } finally { r.cleanup() }
})

test('recorders that finish at the same time record a report once, and finalize the run (#143)', async () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    const dir = join(r.dir, '.git', 'areteloop', 'runs', a.runId)
    const report = { status: 'ready', terminationReason: 'quality_gate_passed', nextSteps: Array.from({ length: 12 }, (_, i) => `step ${i} of the list`) }
    // A leftover of a record that never became complete.
    mkdirSync(join(dir, 'pieces', '0123456789abcdef'), { recursive: true })
    await Promise.all(piecesOf(a.runId, 'report', { report }).map(tool_input => new Promise((resolve, reject) => {
      const c = spawn('node', [HOOK], { stdio: ['pipe', 'inherit', 'inherit'] })
      c.on('error', reject)
      c.on('close', resolve)
      c.stdin.end(JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'StructuredOutput', cwd: r.dir, agent_type: 'areteloop:recorder', tool_input }))
    })))
    assert.equal(lines(join(dir, 'events.jsonl')).filter(e => e.role === 'recorder').length, 1)
    assert.equal(lines(join(dir, 'results.jsonl')).length, 1)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')).nextSteps, report.nextSteps)
    assert.ok(!existsSync(join(dir, 'pieces')), 'no piece is left')
  } finally { r.cleanup() }
})

test('read-only roles may pipe through tee or redirect to terminal streams, never into files', () => {
  // Found in a real roadmap run: a planned check used `tee /dev/stderr`, and blocking it made the tester improvise.
  for (const c of ["node --test 2>&1 | tee /dev/stderr | grep -Eq '^. pass [1-9]'", 'npm test > /dev/stdout', 'npm test 2> /dev/stderr', 'npm test | tee /dev/null', 'echo x >&2', 'npm test 1>/dev/fd/2']) {
    assert.equal(bash('tester', c), null, c)
  }
  for (const c of ['npm test | tee out.log', 'npm test | tee /dev/stderr out.log', 'npm test > /dev/sda', 'tee -a notes.txt < x', 'npm test > ./dev/stdout']) {
    assert.ok(denied(bash('tester', c)), c)
  }
})

test('the hook replaces the main session\'s Workflow args reference with the stored run context, and nothing else', () => {
  const r = tempRepo()
  try {
    const full = JSON.parse(JSON.stringify(prepare({ phase: 'all', requirement: 'Add sum' }, r.dir)))
    const ref = storeWorkflowArgs(full)
    const call = (name, args, cwd = r.dir) => expandWorkflowArgs({ hook_event_name: 'PreToolUse', tool_name: 'Workflow', tool_input: { name, args }, cwd })
    const d = call('areteloop:loop', ref.args)
    assert.deepEqual(d.hookSpecificOutput.updatedInput, { name: 'areteloop:loop', args: full })
    assert.equal(d.hookSpecificOutput.permissionDecision, undefined, 'the user\'s permission rules still decide')
    assert.deepEqual(call('areteloop:loop', JSON.stringify(ref.args)).hookSpecificOutput.updatedInput.args, full)
    // Left alone: another workflow, the other areteloop workflow, a stale attempt, an unsafe id, plain args.
    assert.equal(call('other:loop', ref.args), null)
    assert.equal(call('areteloop:milestones', ref.args), null)
    assert.equal(call('areteloop:loop', { areteloopArgs: { runId: full.runId, attempt: 99 } }), null)
    assert.equal(call('areteloop:loop', { areteloopArgs: { runId: '../x', attempt: 1 } }), null)
    assert.equal(call('areteloop:loop', full), null)
    // Through the hook process, as Claude Code runs it.
    const out = execFileSync('node', [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Workflow', tool_input: { name: 'areteloop:loop', args: ref.args }, cwd: r.dir }), encoding: 'utf8' })
    assert.equal(JSON.parse(out).hookSpecificOutput.updatedInput.args.requirement, 'Add sum')
    // The hook is registered for Workflow calls.
    const hooks = JSON.parse(readFileSync(fileURLToPath(new URL('../plugin/hooks/hooks.json', import.meta.url)), 'utf8'))
    assert.match(hooks.hooks.PreToolUse[0].matcher, /(^|\|)Workflow(\||$)/)
  } finally { r.cleanup() }
})

test('a plan whose checks the tester could not run is sent back to the planner before it is accepted', () => {
  // Issue #8: a planned check the guard refuses was only discovered by the tester, three times.
  const so = (role, output) => screenOutput({ hook_event_name: 'PreToolUse', agent_type: `areteloop:${role}`, tool_name: 'StructuredOutput', tool_input: output, cwd: '/tmp' })
  const checks = [{ name: 'test', command: 'npm test', kind: 'test', required: true }, { name: 'report', command: 'npm test > report.txt', kind: 'other', required: true }]
  const d = so('planner', { approach: 'x', tasks: [], checks })
  assert.ok(denied(d))
  assert.match(d.hookSpecificOutput.permissionDecisionReason, /report: `npm test > report\.txt`: .*read-only/)
  assert.doesNotMatch(d.hookSpecificOutput.permissionDecisionReason, /- test:/)
  assert.equal(so('planner', { approach: 'x', tasks: [], checks: checks.slice(0, 1) }), null)
  assert.ok(denied(so('planner', { checks, notes: 'a revision of the checks only' })))
  // Other roles' outputs are not screened this way.
  assert.equal(so('definer', { checks }), null)
  // The tester must report a refused check as blocked, and only such a check.
  const t = c => so('tester', { headSha: 'x', workingTreeClean: true, notes: '', checks: [c] })
  const refused = { name: 'report', command: 'npm test > report.txt', exitCode: 0, status: 'passed', failures: [], errorKind: 'none', outputExcerpt: '' }
  assert.match(t(refused).hookSpecificOutput.permissionDecisionReason, /report it with status error, errorKind blocked/)
  assert.equal(t({ ...refused, status: 'error', exitCode: -1, errorKind: 'blocked' }), null)
  assert.match(t({ ...refused, command: 'npm test', status: 'error', exitCode: -1, errorKind: 'blocked' }).hookSpecificOutput.permissionDecisionReason, /does not refuse/)
  assert.equal(t({ ...refused, command: 'npm test' }), null)
  // Through the hook process, for the PreToolUse event on StructuredOutput.
  const out = execFileSync('node', [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', agent_type: 'areteloop:planner', tool_name: 'StructuredOutput', tool_input: { checks }, cwd: '/tmp' }), encoding: 'utf8' })
  assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, 'deny')
  const hooks = JSON.parse(readFileSync(fileURLToPath(new URL('../plugin/hooks/hooks.json', import.meta.url)), 'utf8'))
  assert.match(hooks.hooks.PreToolUse[0].matcher, /(^|\|)StructuredOutput(\||$)/)
})

test('a milestone record\'s stopAfterMilestone is accepted only when it matches the user\'s request', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'roadmap', requirement: 'Build a CLI in steps', auto: true }, r.dir)
    const so = stopAfterMilestone => screenOutput({ agent_type: 'areteloop:recorder', tool_name: 'StructuredOutput', tool_input: { run: { runId: a.runId, phase: 'milestone', iteration: 0, stopAfterMilestone }, result: {} }, cwd: r.dir })
    assert.equal(so(false), null)
    assert.match(so(true).hookSpecificOutput.permissionDecisionReason, /stopAfterMilestone is false .*no stop was requested/)
    assert.match(stop(a.runId, r.dir, { afterMilestone: true }), /will stop after the milestone in progress/)
    assert.equal(so(true), null)
    assert.match(so(false).hookSpecificOutput.permissionDecisionReason, /stopAfterMilestone is true .*the user asked the roadmap to stop after this milestone.*Submit again with stopAfterMilestone true/)
  } finally { r.cleanup() }
})

test('every agent\'s withinBudget is accepted only when true, from the run\'s working time and measured tokens', () => {
  // The workflow cannot read a clock or a file; the hook knows the run's time from run.json and
  // its output tokens from usage.jsonl.
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x', flags: { limits: { maxMinutes: 60, maxTokens: 50000 }, models: {} } }, r.dir)
    const dir = join(r.dir, '.git', 'areteloop', 'runs', a.runId)
    const setHistory = h => { const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')); run.history = h; writeFileSync(join(dir, 'run.json'), JSON.stringify(run)) }
    const ago = m => new Date(Date.now() - m * 60000).toISOString()
    const so = (withinBudget, role = 'builder') => screenOutput({ hook_event_name: 'PreToolUse', agent_type: `areteloop:${role}`, tool_name: 'StructuredOutput', tool_input: { run: { runId: a.runId, phase: 'test', iteration: 2, withinBudget }, checks: [] }, cwd: r.dir })
    const useTokens = output => appendFileSync(join(dir, 'usage.jsonl'), JSON.stringify({ role: 'builder', turns: 1, tokens: { input: 0, output, cacheRead: 0, cacheWrite: 0 }, commands: [] }) + '\n')
    // 10 minutes and no tokens so far: within, for every role.
    setHistory([{ phase: 'all', startedAt: ago(10) }])
    assert.equal(so(true), null)
    assert.equal(so(true, 'tester'), null)
    assert.match(so(false, 'judge').hookSpecificOutput.permissionDecisionReason, /withinBudget is true .*10 of 60 minutes used; 0 of 50,000 output tokens used/)
    // Measured output tokens reach the limit.
    useTokens(30000)
    assert.equal(so(true), null)
    useTokens(20000)
    assert.match(so(true).hookSpecificOutput.permissionDecisionReason, /withinBudget is false .*50,000 of 50,000 output tokens used, 0 over.*Submit again with withinBudget false/)
    assert.equal(so(false), null)
    rmSync(join(dir, 'usage.jsonl'))
    // 40 minutes in an earlier attempt (and a long pause, which does not count) plus 25 now: over.
    setHistory([{ phase: 'all', startedAt: ago(300), endedAt: ago(260) }, { phase: 'resume', startedAt: ago(25) }])
    assert.equal(so(false), null)
    assert.match(so(true).hookSpecificOutput.permissionDecisionReason, /65 of 60 minutes used/)
    // An output without the field (no limit, or a record) is not screened, and unknown runs are refused.
    assert.equal(screenOutput({ agent_type: 'areteloop:recorder', tool_input: { run: { runId: a.runId, phase: 'report' }, report: {} }, cwd: r.dir }), null)
    assert.ok(denied(screenBudget({ run: { runId: '20200101-000000-dead', withinBudget: true } }, r.dir)))
  } finally { r.cleanup() }
})

test('when no agent\'s usage can be measured, a token limit fails closed instead of going unchecked', () => {
  const r = tempRepo()
  try {
    const a = prepare({ phase: 'all', requirement: 'x', flags: { limits: { maxTokens: 50000 }, models: {} } }, r.dir)
    const dir = join(r.dir, '.git', 'areteloop', 'runs', a.runId)
    const so = withinBudget => screenOutput({ agent_type: 'areteloop:reviewer', tool_name: 'StructuredOutput', tool_input: { run: { runId: a.runId, phase: 'review', iteration: 1, withinBudget }, findings: [] }, cwd: r.dir })
    for (let i = 0; i < 4; i++) appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({ role: 'tester', output: {} }) + '\n')
    assert.equal(so(true), null, 'the first agents may still be running')
    appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({ role: 'builder', output: {} }) + '\n')
    assert.match(so(true).hookSpecificOutput.permissionDecisionReason, /no agent's token use could be measured/)
  } finally { r.cleanup() }
})

test('a builder must report the real HEAD where it worked, or submit again', () => {
  // Issue #21: a malformed headSha passed the schema and halted a run whose code was complete.
  const r = tempRepo()
  try {
    const head = sh(r.dir, 'git', ['rev-parse', 'HEAD'])
    const so = (output, cwd = r.dir) => screenOutput({ hook_event_name: 'PreToolUse', agent_type: 'areteloop:builder', tool_name: 'StructuredOutput', tool_input: { run: { runId: 'x', phase: 'build', iteration: 1 }, ...output }, cwd })
    assert.equal(so({ status: 'done', headSha: head }), null)
    assert.equal(so({ merged: true, headSha: head.slice(0, 7) }), null, 'a short sha of HEAD is fine')
    // The last one differs from HEAD in its last character, whatever that character is.
    for (const bad of ['HEAD', 'abc1234', head.slice(0, 6), head.slice(0, 39) + (head.endsWith('0') ? '1' : '0')]) {
      const d = so({ status: 'done', headSha: bad })
      assert.ok(denied(d), bad)
      assert.match(d.hookSpecificOutput.permissionDecisionReason, new RegExp(`HEAD of your working directory, ${head}`))
    }
    // In a worktree, HEAD is the worktree's, not the main repository's.
    const wt = join(r.dir, '.claude', 'worktrees', 'wf_aaaaaaaa-bbb-1')
    sh(r.dir, 'git', ['worktree', 'add', '-q', '-b', 'worktree-wf_aaaaaaaa-bbb-1', wt, 'HEAD'])
    writeFileSync(join(wt, 'a.txt'), 'a')
    sh(wt, 'git', ['add', 'a.txt'])
    sh(wt, 'git', ['commit', '-qm', 'lane'])
    const laneHead = sh(wt, 'git', ['rev-parse', 'HEAD'])
    assert.equal(so({ status: 'done', headSha: laneHead }, wt), null)
    assert.ok(denied(so({ status: 'done', headSha: head }, wt)), 'the main repository HEAD is wrong inside the worktree')
    // Outside a repository nothing can be checked, so nothing is refused here.
    assert.equal(screenHead({ headSha: 'abc1234' }, '/'), null)
    // Other roles are not checked this way.
    assert.equal(screenOutput({ agent_type: 'areteloop:tester', tool_input: { headSha: 'x', checks: [] }, cwd: r.dir }), null)
  } finally { r.cleanup() }
})

test('the hook and the state script still run when the plugin is reached through a symbolic link', () => {
  // Found while benchmarking: under /var (a link to /private/var on macOS) both scripts printed
  // nothing, so the guard silently allowed everything. A linked ~/.claude would do the same.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'areteloop-link-')))
  try {
    const link = join(dir, 'plugin')
    symlinkSync(fileURLToPath(new URL('../plugin', import.meta.url)), link)
    const out = execFileSync('node', [join(link, 'scripts', 'hook.mjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', agent_type: 'areteloop:builder', tool_name: 'Bash', tool_input: { command: 'git reset --hard' }, cwd: '/tmp' }), encoding: 'utf8' })
    assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, 'deny')
    const pre = execFileSync('node', [join(link, 'scripts', 'state.mjs'), 'preflight'], { cwd: '/', encoding: 'utf8' })
    assert.equal(JSON.parse(pre).inGitRepo, false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the scoper\'s planned checks are screened against the tester\'s guard like the planner\'s', () => {
  const so = output => screenOutput({ hook_event_name: 'PreToolUse', agent_type: 'areteloop:scoper', tool_name: 'StructuredOutput', tool_input: output, cwd: '/tmp' })
  const checks = [{ name: 'test', command: 'npm test', kind: 'test', required: true }]
  assert.equal(so({ spec: {}, plan: { tasks: [], checks }, size: 'small', sizeReason: '' }), null)
  const d = so({ spec: {}, plan: { tasks: [], checks: [...checks, { name: 'out', command: 'npm test > out.txt', kind: 'other', required: true }] }, size: 'small', sizeReason: '' })
  assert.match(d.hookSpecificOutput.permissionDecisionReason, /out: `npm test > out\.txt`/)
  // The scoper is read-only.
  assert.ok(denied(decide({ agent_type: 'areteloop:scoper', tool_name: 'Edit', tool_input: { file_path: '/tmp/x' } })))
})

// A subagent transcript with the shapes Claude Code 2.1.333 writes (docs/RESEARCH.md): one API
// response split over several lines with the same message id, tool calls answered by user lines.
function transcript(runId, { milestone = 'M2' } = {}) {
  const at = s => `2026-12-01T13:47:${String(s).padStart(2, '0')}.000Z`
  const usage = (output, read) => ({ input_tokens: 2, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: 1000 })
  const lines = [
    { type: 'user', timestamp: at(30), message: { role: 'user', content: `[Workflow harness] The computed task text follows:\n  areteloop run ${runId}, phase test, iteration 2, milestone ${milestone} (2 of 3). Report "run" exactly as ...\n  Run the checks.` } },
    { type: 'attachment', timestamp: at(30) },
    { type: 'assistant', timestamp: at(31), message: { id: 'msg_1', role: 'assistant', usage: usage(91, 0), content: [{ type: 'text', text: 'running' }] } },
    { type: 'assistant', timestamp: at(32), message: { id: 'msg_1', role: 'assistant', usage: usage(177, 4308), content: [{ type: 'tool_use', id: 'toolu_a', name: 'Bash', input: { command: 'npm  test', description: 'tests' } }] } },
    { type: 'assistant', message: { id: 'msg_1', role: 'assistant', usage: usage(177, 4308), content: [{ type: 'tool_use', id: 'toolu_a', name: 'Bash', input: { command: 'npm  test' } }] } },
    { type: 'user', timestamp: at(52), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: 'ok TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123' }] } },
    'not json',
    { type: 'assistant', timestamp: at(55), message: { id: 'msg_2', role: 'assistant', usage: usage(51, 4301), content: [{ type: 'tool_use', id: 'toolu_b', name: 'StructuredOutput', input: {} }] } },
    { type: 'user', timestamp: at(56), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'done' }] } },
  ]
  return lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n'
}

test('an agent\'s transcript is summarized once per API response, with each command\'s time', () => {
  const u = summarizeTranscript(transcript('20261129-000000-abcd'))
  assert.deepEqual(u.tokens, { input: 4, output: 177 + 51, cacheRead: 4308 + 4301, cacheWrite: 2000 })
  assert.equal(u.turns, 2)
  assert.deepEqual([u.runId, u.phase, u.iteration, u.milestone], ['20261129-000000-abcd', 'test', 2, 'M2'])
  assert.deepEqual(u.commands, [{ command: 'npm  test', seconds: 20 }])
  assert.equal(u.startedAt, '2026-12-01T13:47:30.000Z')
  assert.equal(u.endedAt, '2026-12-01T13:47:56.000Z')
  // A transcript without areteloop's stamp is not attributed to any run.
  assert.equal(summarizeTranscript(transcript('20261129-000000-abcd').replace(/areteloop run/, 'some run')), null)
  assert.equal(summarizeTranscript('garbage\n{}'), null)
})

test('an agent starts when it gets its own task, not when the request relayed before it was typed (#144)', () => {
  const relayed = { type: 'user', timestamp: '2026-12-01T12:00:00.000Z', message: { role: 'user', content: '[Workflow harness] The harness relays, verbatim, the user request that triggered this workflow:\n  /areteloop:roadmap docs/SPEC.md' } }
  const u = summarizeTranscript(JSON.stringify(relayed) + '\n' + transcript('20261129-000000-abcd'))
  assert.equal(u.startedAt, '2026-12-01T13:47:30.000Z')
  assert.equal(u.endedAt, '2026-12-01T13:47:56.000Z')
})

test('SubagentStop records an areteloop agent\'s usage in its run, and prints nothing', () => {
  const r = repoWithRun({ verdict: null })
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'areteloop-transcript-')))
  try {
    const path = join(dir, 'agent-a1.jsonl')
    writeFileSync(path, transcript(r.runId))
    const usagePath = join(r.dir, '.git', 'areteloop', 'runs', r.runId, 'usage.jsonl')
    const input = { hook_event_name: 'SubagentStop', agent_type: 'areteloop:tester', agent_id: 'a1', agent_transcript_path: path, cwd: r.dir }
    assert.equal(recordUsage({ ...input, agent_type: 'other:tester' }), false)
    assert.equal(recordUsage({ ...input, agent_transcript_path: join(dir, 'missing.jsonl') }), false)
    const out = execFileSync('node', [HOOK], { input: JSON.stringify(input), encoding: 'utf8' })
    assert.equal(out, '')
    const lines = readFileSync(usagePath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(lines.length, 1)
    assert.equal(lines[0].role, 'tester')
    assert.equal(lines[0].agentId, 'a1')
    assert.equal(lines[0].milestone, 'M2')
    assert.equal(lines[0].tokens.output, 228)
    // An agent already recorded (status may have filled it in from its transcript) is not counted twice.
    assert.equal(recordUsage(input), false)
    assert.equal(readFileSync(usagePath, 'utf8').trim().split('\n').length, 1)
    // A transcript for a run that does not exist here records nothing.
    writeFileSync(path, transcript('20261129-000000-zzzz'))
    assert.equal(recordUsage(input), false)
  } finally { r.cleanup(); rmSync(dir, { recursive: true, force: true }) }
})

test('builders, the simplifier and the judge leave slow checks to the tester; narrower runs stay allowed', () => {
  // Issue #37: the full end-to-end suite was started about 230 times in five milestones.
  const r = repoWithRun({ verdict: null })
  try {
    appendFileSync(r.events, JSON.stringify({ role: 'planner', phase: 'plan', output: { checks: [
      { name: 'unit', command: 'npm test', kind: 'test' },
      { name: 'e2e', command: 'npx playwright test', kind: 'e2e' },
      { name: 'integration', command: 'npm run test:int', kind: 'other', slow: true },
      { name: 'world', command: 'npm run test:world', kind: 'test' },
    ] } }) + '\n')
    // world was measured slow by the tester.
    appendFileSync(r.events, JSON.stringify({ role: 'tester', phase: 'baseline', output: { checks: [{ name: 'world', command: 'npm run test:world', durationSeconds: 95 }, { name: 'unit', command: 'npm test', durationSeconds: 4 }] } }) + '\n')
    for (const role of ['builder', 'simplifier', 'judge']) {
      for (const cmd of ['npx playwright test', '  npx  playwright test ', 'npm run test:int', 'npm run test:world']) {
        const d = bash(role, cmd, r.dir)
        assert.ok(denied(d), `${role}: ${cmd}`)
      }
      assert.match(bash(role, 'npx playwright test', r.dir).hookSpecificOutput.permissionDecisionReason, /slow check "e2e" to the tester/)
      assert.equal(bash(role, 'npm test', r.dir), null, `${role}: fast check`)
      assert.equal(bash(role, 'npx playwright test tests/login.spec.ts', r.dir), null, `${role}: narrower run`)
      // A live judge ran the suite as `time npm run test:integration; echo "exit=$?"`: still the check.
      for (const cmd of ['time npm run test:int; echo "exit=$?"', 'npm run test:world 2>&1 | tail -30', 'cd . && env CI=1 npx playwright test', 'bash -c "npm run test:int"']) {
        assert.ok(denied(bash(role, cmd, r.dir)), `${role}: ${cmd}`)
      }
      assert.equal(bash(role, 'npm run test:int -- --grep login; echo $?', r.dir), null, `${role}: narrower run with a status echo`)
    }
    assert.equal(bash('tester', 'npx playwright test', r.dir), null)
    assert.equal(bash('reviewer', 'npm run test:world', r.dir), null)
  } finally { r.cleanup() }
  // Outside a run nothing is slow.
  assert.equal(bash('builder', 'npx playwright test', '/tmp'), null)
})

test('a tester\'s durations are checked against the Bash calls the hook timed', () => {
  // A live tester reported 1 s for a 320 s suite: it had no way to time it.
  const r = repoWithRun({ verdict: null })
  const timings = join(r.dir, '.git', 'areteloop', 'runs', r.runId, 'timings.jsonl')
  try {
    const call = (id, command, seconds, background = false, agent = 'a7') => {
      const start = new Date(Date.parse('2026-12-02T03:00:00.000Z') + id.length * 1000)
      appendFileSync(timings, JSON.stringify({ at: start.toISOString(), edge: 'start', agentId: agent, toolUseId: id, command }) + '\n')
      appendFileSync(timings, JSON.stringify({ at: new Date(start.getTime() + seconds * 1000).toISOString(), edge: 'end', agentId: agent, toolUseId: id, background }) + '\n')
    }
    call('t1', 'npm run test:integration; echo "exit $?"', 320)
    call('t22', 'npm test', 1)
    call('t333', 'npm run e2e', 600, true)
    call('t4444', 'npm run lint && npm run typecheck', 90)
    call('t55555', 'npm run test:integration', 330, false, 'another-agent')
    const c = (name, command, durationSeconds, status = 'passed') => ({ name, command, exitCode: 0, status, failures: [], errorKind: 'none', outputExcerpt: '', durationSeconds, attempts: 1 })
    const so = checks => screenOutput({ agent_type: 'areteloop:tester', agent_id: 'a7', tool_name: 'StructuredOutput', tool_input: { run: { runId: r.runId, phase: 'test', iteration: 1 }, headSha: 'x', checks, workingTreeClean: true, notes: '' }, cwd: r.dir })
    const reason = so([c('integration', 'npm run test:integration', 1), c('unit', 'npm test', 1), c('e2e', 'npm run e2e', 30), c('lint', 'npm run lint', 1), c('types', 'npm run typecheck', 1)]).hookSpecificOutput.permissionDecisionReason
    assert.match(reason, /- integration: its Bash call ran 320 s\n- e2e: its Bash call ran 600 s or more \(it went on in the background\)/)
    // Fast checks, and checks timed only together, are not attributed.
    assert.doesNotMatch(reason, /unit|lint|types/)
    assert.equal(so([c('integration', 'npm run test:integration', 300), c('e2e', 'npm run e2e', 660)]), null, 'close enough, or longer')
    // A check that could not run has no duration to check.
    assert.equal(so([{ ...c('integration', 'npm run test:integration', 0, 'error'), errorKind: 'timeout' }]), null)
  } finally { r.cleanup() }
})

test('the hook times every areteloop agent\'s Bash calls, with its role, in the active run', () => {
  const r = repoWithRun({ verdict: null })
  const timings = join(r.dir, '.git', 'areteloop', 'runs', r.runId, 'timings.jsonl')
  try {
    const input = (role, edge) => ({ hook_event_name: edge === 'start' ? 'PreToolUse' : 'PostToolUse', agent_type: `areteloop:${role}`, agent_id: 'a1', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'npm test TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123' }, tool_response: edge === 'end' ? { stdout: '', backgroundTaskId: 'b1' } : undefined, cwd: r.dir })
    // Issue #87: status shows what any agent is running, so every areteloop role is recorded.
    assert.equal(noteBashTiming({ ...input('builder', 'start'), agent_id: 'b1', tool_use_id: 'toolu_b' }, 'start'), true)
    assert.equal(noteBashTiming({ ...input('builder', 'start'), agent_type: 'general-purpose' }, 'start'), false, 'not an areteloop agent')
    assert.equal(JSON.parse(readFileSync(timings, 'utf8').trim()).role, 'builder')
    rmSync(timings)
    // Through the hook process: PreToolUse records the start, PostToolUse the end.
    execFileSync('node', [HOOK], { input: JSON.stringify(input('tester', 'start')), encoding: 'utf8' })
    execFileSync('node', [HOOK], { input: JSON.stringify(input('tester', 'end')), encoding: 'utf8' })
    const lines = readFileSync(timings, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.deepEqual(lines.map(l => [l.edge, l.role, l.agentId, l.toolUseId]), [['start', 'tester', 'a1', 'toolu_1'], ['end', 'tester', 'a1', 'toolu_1']])
    assert.equal(lines[1].background, true)
    assert.doesNotMatch(lines[0].command, /ghp_abcdefghijklmnopqrstuvwxyz0123/)
    const hooks = JSON.parse(readFileSync(fileURLToPath(new URL('../plugin/hooks/hooks.json', import.meta.url)), 'utf8'))
    assert.match(hooks.hooks.PostToolUse[0].matcher, /(^|\|)Bash(\||$)/)
  } finally { r.cleanup() }
  // Outside a run nothing is written.
  assert.equal(noteBashTiming({ agent_type: 'areteloop:tester', tool_name: 'Bash', tool_use_id: 'x', cwd: '/tmp' }, 'start'), false)
})

test('a tester report that calls a shell rejection a failing check is sent back', () => {
  // Issue #55.
  const r = repoWithRun({ verdict: null })
  try {
    const c = (status, outputExcerpt, errorKind = 'none') => ({ name: 'no network', command: '! grep -rn fetch --include=*.ts src', exitCode: 1, status, failures: [{ id: 'x', message: outputExcerpt }], errorKind, outputExcerpt, durationSeconds: 1, attempts: 1 })
    const so = check => screenOutput({ agent_type: 'areteloop:tester', agent_id: 'a1', tool_name: 'StructuredOutput', tool_input: { run: { runId: r.runId, phase: 'test', iteration: 1 }, headSha: 'x', checks: [check], workingTreeClean: true, notes: '' }, cwd: r.dir })
    for (const text of ['zsh: no matches found: --include=*.ts', '(eval):1: parse error near `)\'', 'bash: syntax error near unexpected token `fi\'']) {
      assert.match(so(c('failed', text)).hookSpecificOutput.permissionDecisionReason, /report it with status error and errorKind shell/, text)
    }
    assert.equal(so(c('error', 'zsh: no matches found: --include=*.ts', 'shell')), null)
    assert.equal(so(c('failed', 'AssertionError: expected 2 to equal 3')), null, 'a real failure stays a failure')
  } finally { r.cleanup() }
})

test('read-only roles may write in the run\'s scratch directory, and nowhere else', () => {
  // Issue #58: a judge observing the app left scripts and screenshots in /tmp and in test-results/.
  const r = repoWithRun({ verdict: null })
  const S = realpathSync(mkdtempSync(join(tmpdir(), 'areteloop-scratch-parent-'))) + `/areteloop-${r.runId}`
  try {
    mkdirSync(S)
    const runJson = join(r.dir, '.git', 'areteloop', 'runs', r.runId, 'run.json')
    const run = JSON.parse(readFileSync(runJson, 'utf8'))
    writeFileSync(runJson, JSON.stringify({ ...run, scratch: S }))
    for (const cmd of [
      `cat > ${S}/observe.cjs <<'EOF'\nconsole.log(1)\nEOF`,
      `node ${S}/observe.cjs > ${S}/out.txt 2>&1`,
      `rm -rf ${S}/shots`,
      `cp src/app.ts ${S}/app.ts`,
      `npm run build 2>&1 | tee ${S}/build.log`,
      `touch ${S}/a ${S}/b`,
    ]) assert.equal(bash('judge', cmd, r.dir), null, cmd)
    for (const cmd of [
      'cat > observe.cjs <<\'EOF\'\nx\nEOF',
      'rm -r test-results/judge-m1',
      `rm -r ${S}/../elsewhere`,
      `cp ${S}/app.ts src/app.ts`,
      `rm -rf ${S} $HOME/x`,
      `node x.js > /tmp/out.txt`,
      `ln -s / ${S}/root`,
      `node x.js > ${S}-other/out.txt`,
    ]) {
      const d = bash('judge', cmd, r.dir)
      assert.ok(denied(d), cmd)
      assert.match(d.hookSpecificOutput.permissionDecisionReason, new RegExp(`write only inside the run's scratch directory ${S.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), cmd)
    }
    // A scratch path that is not the run's own shape is ignored.
    writeFileSync(runJson, JSON.stringify({ ...run, scratch: '/var/tmp' }))
    assert.ok(denied(bash('judge', 'node x.js > /var/tmp/out.txt', r.dir)))
  } finally { r.cleanup(); rmSync(dirname(S), { recursive: true, force: true }) }
})

test('arithmetic expansion is not a command, but the commands inside it are checked', () => {
  // A tester's `$(( $(date +%s) - S ))` was refused as a program from a variable.
  for (const cmd of ['echo $(( 1 + 2 ))', 'S=$(date +%s); npm test; echo "took $(( $(date +%s) - S ))s"', 'echo $(( `date +%s` - 1 ))', 'echo $((a)+(b))']) {
    assert.equal(bash('tester', cmd), null, cmd)
  }
  for (const [cmd, why] of [
    ['echo $(( $(git push origin main) + 1 ))', /only the shipper may push/],
    ['echo "$(( `git push` + 1 ))"', /only the shipper may push/],
    ['echo $(( $(( $(git commit -am x) )) ))', /cannot run git commit/],
    ['echo $( (git reset --hard) )', /git reset --hard is not allowed/],
    ['echo $(( "$(git push)" ))', /could not be parsed safely/],
  ]) assert.match(whyOf(bash('tester', cmd)), why, cmd)
})

test('a literal path named once in a variable is checked as that path', () => {
  // A reviewer's and a judge's `S=<scratch>; cat > $S/x` were refused as an unknown path.
  const r = repoWithRun({ verdict: null })
  const S = join(r.dir, '.claude', 'scratch', `areteloop-${r.runId}`)
  try {
    const runJson = join(r.dir, '.git', 'areteloop', 'runs', r.runId, 'run.json')
    writeFileSync(runJson, JSON.stringify({ ...JSON.parse(readFileSync(runJson, 'utf8')), scratch: S }))
    for (const cmd of [
      `S=${S}; mkdir -p $S && npm test > $S/check.log 2>&1; echo "exit $?"`,
      `R=${r.dir}; S=$R/.claude/scratch/areteloop-${r.runId}; cat > \${S}/gc.mjs <<'EOF'\nconsole.log(1)\nEOF`,
      `cd ${r.dir} && S=.claude/scratch/areteloop-${r.runId} && mkdir -p $S && node x.js > "$S/out.txt"`,
      `S='${S}'; touch $S/a`,
      // A quoted heredoc's body is text: a judge's script that names its own S was refused.
      `S=${S}; mkdir -p $S\ncat > $S/observe.mjs <<'EOF'\nconst S = process.argv[2]\nS = join(S, 'x')\nEOF\ncd $S && node observe.mjs $S`,
      `S=${S}\ncat > $S/a.sh <<\\EOF\nS=/etc\nEOF`,
      `S=${S}\ncat > $S/a.sh <<-"EOF"\n\tS=/etc\n\tEOF`,
    ]) assert.equal(bash('reviewer', cmd, r.dir), null, cmd)
    // Wherever the shell may not use that value, the path stays unknown and is refused.
    for (const cmd of [
      `false && S=${S}; cat > $S/y`,
      `S=${S} || true; cat > $S/y`,
      `S=${S} | cat; cat > $S/y`,
      `S=${S} & cat > $S/y`,
      `S=${S}; S=/etc; cat > $S/y`,
      `S=${S}; read S; cat > $S/y`,
      `S=${S}; eval "$X"; cat > $S/y`,
      `S=${S}; . ./env.sh; cat > $S/y`,
      `S=${S}; export S=/etc; cat > $S/y`,
      `S=${S}; printf -v S %s /etc; cat > $S/y`,
      `f() { S=/etc; }; S=${S}; f; cat > $S/y`,
      `for i in 1; do S=${S}; done; cat > $S/y`,
      `if true; then S=${S}; fi; cat > $S/y`,
      `( S=${S} ); cat > $S/y`,
      `S=${S}; ( S=/etc ); cat > $S/y`,
      `S=${S}; cat > \${S:-/etc}/y`,
      `S=${S}; cat > '$S/y'`,
      `S=${S}; cat > \\$S/y`,
      `S=${S}; sh -c 'cat > $S/y'`,
      `S=$(mktemp -d); cat > $S/y`,
      `S="${S} x"; cat > $S/y`,
      `S=${S}*; cat > $S/y`,
      `S=~/x; cat > $S/y`,
      `IFS=/; cat > $IFS/y`,
      `S=${S}; cat > $Sx/y`,
      // Each of these would write outside the scratch directory if the guard read $S as the value.
      `for i in $(seq 0); do\nS=${S}\ndone\ncat > $S/y`, // a loop body may never run
      `S=${S}; trap "$X" DEBUG; cat > $S/y`, // a trap may set S before each command
      `alias f='S=/etc'\nS=${S}\nf\ncat > $S/y`, // zsh expands an alias defined on an earlier line
      `S=${S}; : \${S::=/etc}; cat > $S/y`, // zsh assigns with \${S::=...} whatever S was
      `S=${S}/sub; cat > $S:h:h/y`, // zsh: $S:h is S's directory, so this is the scratch directory's parent
      `S="${S}/a x"; cat > $S/y`, // zsh does not split $S, so the path has a space where the guard would see two words
      `RANDOM=${S}; cat > $RANDOM/y`, // $RANDOM is a number, not what was assigned
      `S='${S};x'; cat > $S/y`, // one word to the shell, a directory beside the scratch directory
      `S=${S}\ncat <<EOF\n\${S::=/etc}\nEOF\ncat > $S/y`, // an unquoted heredoc's body is expanded
      // What only looks like a quoted heredoc runs: a comment, quotes, arithmetic, a parameter expansion.
      `S=${S} # <<'E'\nS=/etc\nE\ncat > $S/y`,
      `S=${S}; echo "<<'E'"\nS=/etc\nE\ncat > $S/y`,
      `S=${S}; (( x = 1 << 2 ))\nS=/etc\n2\ncat > $S/y`,
      `S=${S}; echo \${x:-<<'E'}\nS=/etc\nE\ncat > $S/y`,
    ]) assert.ok(denied(bash('reviewer', cmd, r.dir)), cmd)
    // The value is what is checked: a literal path outside the scratch directory is refused as that path.
    assert.match(whyOf(bash('reviewer', 'S=/etc; cat > $S/y', r.dir)), /cannot redirect output into files/)
  } finally { r.cleanup() }
})

test('builders and the simplifier may run a slow build, but not in a worktree lane; the judge may not', () => {
  // Issue #64: the native Release build was a slow check, so builders never saw the app they changed.
  const r = repoWithRun({ verdict: null })
  try {
    const BUILD = 'npx expo run:ios --configuration Release --device "iPhone 17 Pro" --no-bundler'
    appendFileSync(r.events, JSON.stringify({ role: 'planner', phase: 'plan', milestone: 'M1', output: { checks: [
      { name: 'Release build', command: BUILD, kind: 'build', slow: true },
      { name: 'Maestro flow', command: 'maestro test .maestro/', kind: 'e2e', slow: true },
      { name: 'gradle', command: './gradlew assembleRelease', kind: 'build' },
    ] } }) + '\n')
    // A later milestone's plan labels the same build e2e: it stays a build.
    appendFileSync(r.events, JSON.stringify({ role: 'planner', phase: 'plan', milestone: 'M2', output: { checks: [
      { name: 'Release build again', command: `  ${BUILD} `, kind: 'e2e', slow: true },
    ] } }) + '\n')
    // The tester measured the Gradle build at two minutes, so it is slow too, and still a build.
    appendFileSync(r.events, JSON.stringify({ role: 'tester', phase: 'test', output: { checks: [{ name: 'gradle', command: './gradlew assembleRelease', durationSeconds: 120 }] } }) + '\n')
    for (const role of ['builder', 'simplifier']) {
      assert.equal(bash(role, BUILD, r.dir), null, `${role}: build`)
      assert.equal(bash(role, `time ${BUILD}; echo "exit $?"`, r.dir), null, `${role}: wrapped build`)
      assert.equal(bash(role, './gradlew assembleRelease', r.dir), null, `${role}: measured slow build`)
      assert.ok(denied(bash(role, 'maestro test .maestro/', r.dir)), `${role}: the UI flow suite`)
      assert.equal(bash(role, 'maestro test .maestro/add.yaml', r.dir), null, `${role}: one flow file`)
      // A command that also runs the flow suite is refused for the suite.
      assert.match(bash(role, `${BUILD} && maestro test .maestro/`, r.dir).hookSpecificOutput.permissionDecisionReason, /slow check "Maestro flow" to the tester/)
    }
    assert.match(bash('judge', BUILD, r.dir).hookSpecificOutput.permissionDecisionReason, /leaves the slow build "Release build" to the tester/)
    // In a parallel worktree lane, a build is refused: lanes share one device.
    const lane = join(r.dir, '.claude', 'worktrees', 'wf_abc-1')
    mkdirSync(lane, { recursive: true })
    sh(r.dir, 'git', ['worktree', 'add', '-q', '-b', 'worktree-wf_abc-1', lane])
    assert.match(bash('builder', BUILD, lane).hookSpecificOutput.permissionDecisionReason, /does not run the slow build "Release build" in a parallel worktree lane/)
  } finally { r.cleanup() }
})

test('the tester and judge may clone this repository into the scratch directory, and nothing else', () => {
  // Issue #75: "works from a fresh clone" had no way to be a check.
  const r = repoWithRun({ verdict: null })
  try {
    const S = join(r.dir, '.claude', 'scratch', `areteloop-${r.runId}`)
    mkdirSync(S, { recursive: true })
    const runJson = join(r.dir, '.git', 'areteloop', 'runs', r.runId, 'run.json')
    writeFileSync(runJson, JSON.stringify({ ...JSON.parse(readFileSync(runJson, 'utf8')), scratch: S }))
    for (const role of ['tester', 'judge']) {
      for (const c of [`git clone -q . ${S}/fresh`, `git clone --no-hardlinks --depth 1 ${r.dir} ${S}/fresh`, `git clone -q . ${S}/fresh && cd ${S}/fresh && make test`, `git clone file://${r.dir} ${S}/f2`]) {
        assert.equal(bash(role, c, r.dir), null, `${role}: ${c}`)
      }
      for (const c of [`git clone -q . /tmp/elsewhere`, `git clone -q . fresh`, `git clone https://github.com/o/r ${S}/x`, `git clone -q ../other ${S}/x`, `git clone --upload-pack=evil . ${S}/x`, `git clone -c core.hooksPath=x . ${S}/x`, `git clone -q .`]) {
        assert.ok(denied(bash(role, c, r.dir)), `${role}: ${c}`)
      }
    }
  } finally { r.cleanup() }
})

test('an agent whose command starts anywhere but where the run started is refused, with the way back (#106)', () => {
  // Agents start in the session's working directory, and a `cd` in the session moves it for every
  // agent started after it: a tester's fresh-clone check then cloned an earlier clone.
  const r = repoWithRun({ verdict: null })
  try {
    const root = realpathSync(r.dir)
    const S = join(root, '.claude', 'scratch', `areteloop-${r.runId}`)
    mkdirSync(S, { recursive: true })
    const runJson = join(r.dir, '.git', 'areteloop', 'runs', r.runId, 'run.json')
    const setRun = over => writeFileSync(runJson, JSON.stringify({ ...JSON.parse(readFileSync(runJson, 'utf8')), scratch: S, ...over }))
    setRun({ startDir: root })
    sh(r.dir, 'git', ['clone', '-q', '.', join(S, 'f')])
    const sub = join(r.dir, 'src')
    mkdirSync(sub, { recursive: true })
    const lane = join(r.dir, '.claude', 'worktrees', 'wf_abc-1')
    sh(r.dir, 'git', ['worktree', 'add', '-q', '-b', 'worktree-wf_abc-1', lane])
    const edit = (role, cwd) => decide({ agent_type: `areteloop:${role}`, tool_name: 'Edit', tool_input: { file_path: join(r.dir, 'a.js') }, cwd })
    const why = d => (d ? d.hookSpecificOutput.permissionDecisionReason : '')
    const moved = /^the session's working directory moved: agents start in it, and this command would start in .* instead of .*, where this areteloop run started\..* The user runs `cd [^`]+` in the session that started the run, then \/areteloop:resume\.$/

    // Where the run started, and in a lane's worktree: as before.
    assert.equal(bash('tester', `git clone -q . ${S}/g && cd ${S}/g && make test`, r.dir), null)
    // The same directory through a symbolic link is the same place.
    const links = mkdtempSync(join(tmpdir(), 'areteloop-link-'))
    try {
      symlinkSync(root, join(links, 'repo'))
      assert.equal(bash('tester', 'make test', join(links, 'repo')), null, 'through a link')
    } finally { rmSync(links, { recursive: true, force: true }) }
    assert.equal(bash('builder', 'git commit -qm x', r.dir), null)
    assert.equal(bash('builder', 'git commit -qm x', lane), null)
    assert.equal(edit('builder', r.dir), null)
    // Inside an earlier clone, where the run cannot be found: every command, of every role.
    for (const [role, c] of [['tester', `rm -rf ${S}/f && git clone -q . ${S}/f && cd ${S}/f && make test`], ['tester', 'git status'], ['builder', 'git commit -qm x'], ['judge', 'cat README.md']]) {
      const d = bash(role, c, join(S, 'f'))
      assert.ok(denied(d), `${role}: ${c}`)
      assert.match(why(d), moved)
      assert.ok(why(d).includes(`instead of ${root}`) && why(d).includes(`\`cd ${root}\``), why(d))
    }
    assert.match(why(edit('builder', join(S, 'f'))), moved)
    // In a subdirectory: the run is found, and the command still starts in the wrong place.
    assert.match(why(bash('tester', 'make test', sub)), moved)
    assert.match(why(edit('builder', sub)), moved)
    // A session started in a subdirectory (a package of a monorepo) is where its agents belong.
    setRun({ startDir: realpathSync(sub) })
    assert.equal(bash('tester', 'make test', sub), null)
    assert.match(why(bash('tester', 'make test', r.dir)), moved)
    // A run from an older plugin, without startDir, is not checked in its repository; a scratch
    // clone is still refused, with the repository as the way back.
    setRun({ startDir: undefined })
    assert.equal(bash('tester', 'make test', sub), null)
    assert.ok(why(bash('tester', 'git status', join(S, 'f'))).includes(`\`cd ${root}\``))
    // Once the run is no longer current, a directory named like a scratch directory is not its.
    rmSync(join(r.dir, '.git', 'areteloop', 'current'))
    assert.equal(bash('tester', 'git status', join(S, 'f')), null)
    // Agents other than areteloop's are not areteloop's to check.
    assert.equal(decide({ agent_type: 'general-purpose', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: join(S, 'f') }), null)
  } finally { r.cleanup() }
})

test('a reviewer or judge that left the tree changed after a clean test pass is refused until it undoes it', () => {
  // Issue #72: a judge's command rewrote two tracked pictures after its PASS, and ship failed.
  const r = repoWithRun({ verdict: null })
  try {
    const S = join(r.dir, '.claude', 'scratch', `areteloop-${r.runId}`)
    mkdirSync(S, { recursive: true })
    appendFileSync(join(r.dir, '.git', 'info', 'exclude'), '.claude/scratch/\n')
    const runJson = join(r.dir, '.git', 'areteloop', 'runs', r.runId, 'run.json')
    writeFileSync(runJson, JSON.stringify({ ...JSON.parse(readFileSync(runJson, 'utf8')), scratch: S }))
    mkdirSync(join(r.dir, 'public'))
    writeFileSync(join(r.dir, 'public', 'og.jpg'), 'original')
    sh(r.dir, 'git', ['add', '.']); sh(r.dir, 'git', ['commit', '-qm', 'pictures'])
    appendFileSync(r.events, JSON.stringify({ role: 'tester', phase: 'test', output: { checks: [], workingTreeClean: true } }) + '\n')
    const so = role => screenOutput({ agent_type: `areteloop:${role}`, tool_name: 'StructuredOutput', tool_input: { run: { runId: r.runId, phase: 'judge', iteration: 1 }, verdict: 'PASS' }, cwd: r.dir })
    assert.equal(so('judge'), null, 'clean tree')
    // The judge's command rewrote a tracked file and left a new one.
    writeFileSync(join(r.dir, 'public', 'og.jpg'), 'reshot')
    writeFileSync(join(r.dir, 'public', 'og-night.jpg'), 'new')
    for (const role of ['judge', 'reviewer']) {
      const reason = so(role).hookSpecificOutput.permissionDecisionReason
      assert.match(reason, /M public\/og\.jpg/)
      assert.match(reason, /\?\? public\/og-night\.jpg/)
    }
    // It may undo exactly that, and nothing more.
    assert.equal(bash('judge', 'git restore -- public/og.jpg', r.dir), null)
    assert.equal(bash('judge', 'git checkout -- public/og.jpg', r.dir), null)
    assert.ok(denied(bash('judge', 'git restore -- README.md', r.dir)), 'an unchanged file')
    assert.ok(denied(bash('judge', 'git restore -- .', r.dir)), 'in bulk')
    assert.ok(denied(bash('judge', "git restore -- 'public/*'", r.dir)), 'a pattern')
    assert.ok(denied(bash('judge', 'git restore --source=HEAD~1 -- public/og.jpg', r.dir)), 'from another commit')
    assert.equal(bash('judge', `mv public/og-night.jpg ${S}/`, r.dir), null)
    assert.ok(denied(bash('judge', `mv README.md ${S}/`, r.dir)), 'a tracked file')
    assert.ok(denied(bash('judge', 'mv public/og-night.jpg /tmp/', r.dir)), 'out of the project')
    sh(r.dir, 'git', ['restore', '--', 'public/og.jpg'])
    sh(r.dir, 'mv', ['public/og-night.jpg', `${S}/`])
    assert.equal(so('judge'), null, 'undone')
    // When the tester already reported a dirty tree, the gate handles it; no refusal here.
    writeFileSync(join(r.dir, 'public', 'og.jpg'), 'dirty')
    appendFileSync(r.events, JSON.stringify({ role: 'tester', phase: 'test', output: { checks: [], workingTreeClean: false } }) + '\n')
    assert.equal(so('judge'), null)
  } finally { r.cleanup() }
})

test('a wait loop on pgrep -f with a plain pattern is refused, because it matches its own shell', () => {
  // Issue #70: the definer and the planner both hung waiting like this in one milestone.
  for (const c of [
    'until ! pgrep -f "playwright test" >/dev/null; do sleep 10; done; tail -30 base-e2e.log',
    "until ! pgrep -f 'vitest run --project world' >/dev/null; do sleep 5; done",
    'while pgrep -f node >/dev/null; do sleep 2; done',
    'while pkill -0 -f "npm run e2e"; do sleep 3; done',
    'while ps aux | grep "playwright test" >/dev/null; do sleep 5; done',
  ]) {
    const d = bash('definer', c)
    assert.ok(denied(d), c)
    assert.match(d.hookSpecificOutput.permissionDecisionReason, /this wait loop would never end[\s\S]*kill -0 <pid>/)
  }
  for (const c of [
    'until ! pgrep -f "[p]laywright test" >/dev/null; do sleep 10; done',
    'until ! pgrep -fx "playwright test"; do sleep 5; done',
    'npm run e2e & P=$!; until ! kill -0 $P 2>/dev/null; do sleep 5; done',
    'pgrep -f playwright',
    'while ps aux | grep -v grep | grep -q x; do sleep 1; done',
  ]) assert.equal(bash('builder', c), null, c)
})

test('the definer, planner and scoper leave slow suites to the tester too', () => {
  const r = repoWithRun({ verdict: null })
  try {
    appendFileSync(r.events, JSON.stringify({ role: 'planner', phase: 'plan', output: { checks: [{ name: 'e2e', command: 'pnpm test:e2e', kind: 'e2e' }, { name: 'build', command: 'pnpm build:ios', kind: 'build', slow: true }] } }) + '\n')
    for (const role of ['definer', 'planner', 'scoper']) {
      assert.ok(denied(bash(role, 'pnpm test:e2e', r.dir)), `${role}: suite`)
      assert.ok(denied(bash(role, 'pnpm build:ios', r.dir)), `${role}: slow build`)
      assert.equal(bash(role, 'pnpm test:e2e -- login.spec.ts', r.dir), null, `${role}: narrower run`)
    }
  } finally { r.cleanup() }
})

test('a simplifier\'s filesChanged must be exactly what changed since the tested commit, and its commitSha HEAD', () => {
  // Issue #73: a documentation-only simplification is not tested again, so its word is checked.
  const r = repoWithRun({ verdict: null })
  try {
    const tested = sh(r.dir, 'git', ['rev-parse', 'HEAD']).trim()
    appendFileSync(r.events, JSON.stringify({ role: 'tester', phase: 'test', output: { headSha: tested, checks: [], workingTreeClean: true } }) + '\n')
    writeFileSync(join(r.dir, 'README.md'), 'tidier\n')
    mkdirSync(join(r.dir, 'src'), { recursive: true })
    writeFileSync(join(r.dir, 'src', 'a.js'), 'x\n')
    sh(r.dir, 'git', ['add', '.']); sh(r.dir, 'git', ['commit', '-qm', 'simplify'])
    const head = sh(r.dir, 'git', ['rev-parse', 'HEAD']).trim()
    const so = (filesChanged, commitSha = head) => screenOutput({ agent_type: 'areteloop:simplifier', tool_name: 'StructuredOutput', tool_input: { run: { runId: r.runId, phase: 'simplify' }, changed: true, commitSha, filesChanged, rationale: '' }, cwd: r.dir })
    assert.equal(so(['src/a.js', 'README.md']), null)
    assert.match(so(['README.md']).hookSpecificOutput.permissionDecisionReason, /Missing: src\/a\.js/)
    assert.match(so(['README.md', 'src/a.js', 'docs/x.md']).hookSpecificOutput.permissionDecisionReason, /Not changed: docs\/x\.md/)
    assert.match(so(['src/a.js', 'README.md'], tested).hookSpecificOutput.permissionDecisionReason, /commitSha must be the HEAD/)
  } finally { r.cleanup() }
})

test('branch flags are refused inside bundles too, such as -Dq', () => {
  // Found while changing lane integration (#68): `git branch -Dq feature` force-deleted a branch.
  for (const c of ['git branch -Dq feature', 'git branch -qD feature', 'git branch -dq feature', 'git branch -qm feature x', 'git branch -fq main HEAD~1', 'git branch -dq worktree-x main']) {
    assert.ok(denied(bash('builder', c)), c)
  }
  for (const c of ['git branch -dq worktree-x', 'git branch -vv', 'git branch --list']) assert.equal(bash('builder', c), null, c)
})

test('a lane applied with cherry-pick may have its worktree branch force-deleted, and only then', () => {
  // Issue #68: cherry-picked commits are copies, so `git branch -d` refuses the lane branch.
  const r = repoWithRun({ verdict: null })
  try {
    const run = sh(r.dir, 'git', ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
    sh(r.dir, 'git', ['switch', '-q', '-c', 'worktree-lane1'])
    writeFileSync(join(r.dir, 'a.txt'), 'lane work\n')
    sh(r.dir, 'git', ['add', 'a.txt']); sh(r.dir, 'git', ['commit', '-qm', 'feat: lane work'])
    sh(r.dir, 'git', ['switch', '-q', run])
    sh(r.dir, 'git', ['branch', 'worktree-lane2', 'worktree-lane1'])
    // Not yet on the run branch: refused, since its work would be lost.
    assert.ok(denied(bash('builder', 'git branch -D worktree-lane1', r.dir)))
    assert.equal(bash('builder', `git cherry-pick ${run}..worktree-lane1`, r.dir), null)
    assert.equal(bash('builder', 'git cherry-pick --abort', r.dir), null)
    sh(r.dir, 'git', ['cherry-pick', `${run}..worktree-lane1`])
    assert.equal(sh(r.dir, 'git', ['rev-list', '--merges', 'HEAD']).trim(), '', 'the run branch stays linear')
    assert.equal(bash('builder', 'git branch -D worktree-lane1', r.dir), null)
    assert.equal(bash('builder', 'git branch -D worktree-lane1 worktree-lane2', r.dir), null)
    assert.ok(denied(bash('builder', `git branch -D ${run}`, r.dir)), 'not a worktree branch')
    assert.ok(denied(bash('builder', 'git branch -D -f worktree-lane1', r.dir)), 'other flags')
    assert.ok(denied(bash('builder', 'git branch -D worktree-missing', r.dir)), 'no such branch')
    assert.ok(denied(bash('reviewer', 'git branch -D worktree-lane1', r.dir)), 'read-only role')
  } finally { r.cleanup() }
})

test('onlyDocsSince is what git says between the two commits, never the tester\'s word (#125)', () => {
  const r = tempRepo()
  try {
    const commit = files => {
      for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(r.dir, f)), { recursive: true }); writeFileSync(join(r.dir, f), text) }
      sh(r.dir, 'git', ['add', '-A']); sh(r.dir, 'git', ['commit', '-qm', 'x'])
    }
    const since = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r.dir, encoding: 'utf8' }).trim()
    const say = (slowPassedAt, onlyDocsSince) => screenOutput({ agent_type: 'areteloop:tester', tool_input: { run: { slowPassedAt, onlyDocsSince } }, cwd: r.dir })
    const is = (base, value, what) => {
      assert.equal(say(base, value), null, what)
      assert.match(whyOf(say(base, !value)), new RegExp(`onlyDocsSince is ${value}`), what)
    }
    commit({ 'src/long.js': 'export const a = 1\nexport const b = 2\nexport const c = 3\n' })
    const base = since()
    is(base, true, 'the same commit')
    commit({ 'README.md': 'new\n', 'docs/a.rst': 'new\n' })
    is(base, true, 'documentation')
    commit({ 'src/x.js': '1\n' })
    is(base, false, 'code, with documentation')
    for (const f of ['requirements.txt', 'CMakeLists.txt', 'site/page.mdx', 'tests/fixtures/a.md']) {
      const at = since(); commit({ [f]: 'x\n' }); is(at, false, f)
    }
    const at = since()
    sh(r.dir, 'git', ['mv', 'src/long.js', 'long.md']); commit({})
    is(at, false, 'code renamed to a document')
    is('0'.repeat(40), false, 'an unknown commit')
    is('--output=x', false, 'not a commit')
    assert.equal(screenOutput({ agent_type: 'areteloop:tester', tool_input: { run: {} }, cwd: r.dir }), null)
  } finally { r.cleanup() }
})

test('a simplifier that renames code to a document has to list the code file too', () => {
  // Git lists only the new name of a rename, so the change looked like documentation and skipped the re-test (#73).
  const r = tempRepo()
  try {
    mkdirSync(join(r.dir, 'src'))
    writeFileSync(join(r.dir, 'src/long.js'), 'export const a = 1\nexport const b = 2\nexport const c = 3\n')
    sh(r.dir, 'git', ['add', '-A']); sh(r.dir, 'git', ['commit', '-qm', 'code'])
    const headOf = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r.dir, encoding: 'utf8' }).trim()
    const cwd = process.cwd()
    process.chdir(r.dir)
    let a
    try { a = prepare({ phase: 'all', requirement: 'x' }, r.dir) } finally { process.chdir(cwd) }
    const run = { runId: a.runId }
    appendFileSync(join(r.dir, '.git', 'areteloop', 'runs', a.runId, 'events.jsonl'), JSON.stringify({ role: 'tester', phase: 'test', iteration: 1, output: { headSha: headOf(), checks: [], workingTreeClean: true } }) + '\n')
    sh(r.dir, 'git', ['mv', 'src/long.js', 'long.md']); sh(r.dir, 'git', ['commit', '-qm', 'tidy'])
    const say = filesChanged => screenOutput({ agent_type: 'areteloop:simplifier', tool_input: { run, changed: true, commitSha: headOf(), filesChanged }, cwd: r.dir })
    assert.match(whyOf(say(['long.md'])), /Missing: src\/long\.js/)
    assert.equal(say(['long.md', 'src/long.js']), null)
  } finally { r.cleanup() }
})

test('read-only roles may read the project\'s guides at the base commit (#145)', () => {
  for (const role of ['definer', 'scoper', 'judge', 'reviewer', 'builder']) {
    for (const f of ['.claude/skills/verify/SKILL.md', 'packages/웹/REVIEW.md']) assert.equal(bash(role, `git show ${'a'.repeat(40)}:${f}`), null, `${role} ${f}`)
  }
})
