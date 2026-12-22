// The runner's guard. Outside Claude Code there is no hook that sees each command before it runs, so
// the runner checks what an agent left behind: it takes a snapshot of the repository's git state and
// areteloop's run state before every agent call and compares it after. An agent that changed what its
// role may not change has its output thrown away, and the run stops.
//
// In a run with several repositories every registered repository is compared: the one a builder or
// simplifier works in by the rules below, and every other one must not change at all (untouched).
//
// Each tool's own sandbox is the first layer (read-only roles run without write access where the tool
// supports it); this is the second, and it does not depend on the tool.

import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { git, runDir, loadConfig, readJSON } from '../scripts/lib.mjs'
import { READ_ONLY_ROLES, AI_TRAILER } from '../scripts/guard.mjs'

// Roles that may change files and commit, on the run branch only.
const WRITERS = ['builder', 'simplifier']
// Read-only roles whose checks may leave untracked or ignored files (test output, a built app).
const RUNS_CHECKS = ['tester', 'judge']

export function snapshot(root, runId) {
  const out = (args) => git(args, root, { allowFail: true }) || ''
  return {
    branch: out(['symbolic-ref', '--short', '-q', 'HEAD']),
    head: out(['rev-parse', 'HEAD']),
    status: out(['status', '--porcelain', '--untracked-files=all']),
    tracked: out(['diff', 'HEAD', '--stat']),
    heads: out(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']),
    tags: out(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags']),
    remotes: out(['remote', '-v']),
    stash: out(['stash', 'list']),
    state: stateFingerprint(root, runId),
  }
}

// What other processes may write while an agent works: the keep-awake watcher's files and the runner's
// own log. None of them is evidence.
const NOT_EVIDENCE = ['awake.json', 'sleep.jsonl', 'runner.log']

// Names and sizes of the run's state files: the runner writes them, never an agent. run.json is
// compared by content, without the user's request to stop after the milestone, which arrives from
// another terminal at any time.
function stateFingerprint(root, runId) {
  if (!runId) return ''
  const dir = runDir(root, runId)
  try {
    return readdirSync(dir).filter(f => !NOT_EVIDENCE.includes(f)).sort().map(f => {
      if (f !== 'run.json') return `${f}:${statSync(join(dir, f)).size}`
      const { stopAfterMilestone, ...run } = readJSON(join(dir, f), {})
      return `${f}:${JSON.stringify(run)}`
    }).join(',')
  } catch {
    return ''
  }
}

// Returns why the change between two snapshots is not allowed for the role, or ''.
export function violation(role, before, after, { root, runBranch }) {
  if (before.state !== after.state) return `the ${role} changed areteloop's run state`
  if (before.remotes !== after.remotes) return `the ${role} changed the git remotes`
  if (before.stash !== after.stash) return `the ${role} changed the git stash`
  if (before.tags !== after.tags) return `the ${role} created, moved or deleted a tag`
  if (before.branch !== after.branch) return `the ${role} switched from ${before.branch || 'a detached HEAD'} to ${after.branch || 'a detached HEAD'}`

  if (WRITERS.includes(role)) {
    if (runBranch && after.branch !== runBranch) return `the ${role} is not on the run branch ${runBranch}`
    if (before.head !== after.head && !isAncestor(root, before.head, after.head)) return `the ${role} rewrote history on ${after.branch}: ${before.head.slice(0, 10)} is no longer an ancestor of HEAD`
    const others = ref => ref.split('\n').filter(l => l && !l.startsWith(`refs/heads/${runBranch} `) && !/^refs\/heads\/worktree-/.test(l)).join('\n')
    if (others(before.heads) !== others(after.heads)) return `the ${role} changed a branch other than the run branch`
    // The plugin's guard refuses such a commit before it is made; here it can only be found after.
    if (before.head !== after.head && loadConfig(root).config.allowCoAuthorTrailer !== true) {
      const messages = git(['log', '--format=%B%x00', `${before.head}..${after.head}`], root, { allowFail: true }) || ''
      if (messages.split('\0').some(m => AI_TRAILER.test(m))) return `the ${role} made a commit with an AI co-author trailer (Co-Authored-By), which your configuration does not allow (allowCoAuthorTrailer)`
    }
    return ''
  }

  if (!READ_ONLY_ROLES.includes(role)) return `unknown role ${role}`
  if (before.head !== after.head) return `the ${role} is read-only but moved HEAD`
  if (before.heads !== after.heads) return `the ${role} is read-only but changed a branch`
  if (before.tracked !== after.tracked) return `the ${role} is read-only but changed tracked files`
  // A tester or judge runs the project's checks and the app, which may leave untracked files; the
  // gate's clean-tree condition reports those. Other read-only roles leave the tree as it was.
  if (!RUNS_CHECKS.includes(role) && before.status !== after.status) return `the ${role} is read-only but changed the working tree`
  return ''
}

// A repository the agent was not working in must look exactly as before, for every role: its HEAD,
// branches, tags, remotes, stash, tracked and untracked files. A tester's or judge's checks may leave
// untracked files in another writable repository they cover; read-only repositories get nothing.
export function untouched(role, id, before, after, { writable = false } = {}) {
  for (const k of ['branch', 'head', 'heads', 'tags', 'remotes', 'stash', 'tracked']) {
    if (before[k] !== after[k]) return `the ${role} changed repository "${id}", which it was not working in (${k === 'tracked' ? 'tracked files' : k})`
  }
  if (before.status !== after.status && !(writable && RUNS_CHECKS.includes(role))) return `the ${role} changed the working tree of repository "${id}", which it was not working in`
  return ''
}

function isAncestor(root, a, b) {
  return git(['merge-base', '--is-ancestor', a, b], root, { allowFail: true }) !== null
}
