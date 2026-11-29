#!/usr/bin/env node
// areteloop plugin hook. Acts only on areteloop's own subagents (agent_type "areteloop:<role>").
//
// PreToolUse:  denies destructive or out-of-role actions. It never returns "allow",
//              so the user's own permission rules always stay in charge.
// PostToolUse: on StructuredOutput, appends the agent's validated output to the run's
//              events.jsonl, so evidence never depends on an agent reporting it.
//
// The hook never fails a tool call by crashing: on internal errors it exits 0 without output.

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { git, mainRoot, runDir, readJSON, readJSONL, appendJSONL, redact, SAFE_ID, STATE_DIR } from './lib.mjs'

export const READ_ONLY_ROLES = ['definer', 'planner', 'tester', 'reviewer', 'judge']
const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']

// Applies to every areteloop agent.
const ALWAYS_DENY = [
  [/\bgit\s+push\b.*(\s(-f|--force|--force-with-lease|--force-if-includes|--mirror|--delete|-d)\b|\s\+\S|\s:\S)/, 'force pushes and remote deletions are not allowed'],
  [/\bgit\s+reset\b.*--(hard|merge)\b/, 'git reset --hard discards work'],
  [/\bgit\s+clean\b.*\s-[a-zA-Z]*f/, 'git clean -f deletes untracked files'],
  [/\bgit\s+branch\b.*(\s-D\b|\s--delete\b.*\s--force\b|\s-[a-zA-Z]*D)/, 'force-deleting branches is not allowed'],
  [/\bgit\s+(checkout|restore)\b.*\s(--\s+)?(\.|:\/|\*)(\s|$)/, 'discarding changes in bulk is not allowed'],
  [/\bgit\s+checkout\b.*\s(-f|--force)\b/, 'forced checkout discards work'],
  [/\bgit\s+stash\b/, 'git stash can hide or drop user changes'],
  [/\bgit\s+(rebase|filter-branch|filter-repo|replace)\b/, 'history rewriting is not allowed'],
  [/\bgit\s+commit\b.*--amend\b/, 'amending commits rewrites history'],
  [/\bgit\s+(update-ref\s+-d|reflog\s+(expire|delete)|gc\b.*--prune)/, 'deleting refs or reflog is not allowed'],
  [/\bgit\s+tag\b/, 'tags are releases; areteloop does not create them'],
  [/\bgh\s+(pr\s+merge|release|repo\s+(delete|edit|archive)|api)\b/, 'merging, releasing and raw GitHub API calls are not allowed'],
  [/\b(npm|pnpm|yarn|bun)\s+publish\b|\b(cargo|gem|twine|poetry)\s+publish\b|\btwine\s+upload\b/, 'publishing packages is not allowed'],
  [/\b(kubectl|helm|terraform|pulumi|vercel|netlify|flyctl|wrangler)\s+(apply|deploy|destroy|up|delete|publish)\b/, 'deployments are not allowed'],
  [/\brm\s+(-[a-zA-Z]*\s+)*(\/|~|\$HOME|\.\.|\.git|\.|\*)(\/)?(\s|$)/, 'deleting the repository, home or root is not allowed'],
  [/--no-verify\b/, 'skipping git hooks is not allowed'],
  [/\b(dangerously|bypassPermissions|--dangerously-skip-permissions)\b/, 'permission bypass is not allowed'],
]

// Applies to read-only roles in addition: anything that changes the repository.
const READ_ONLY_DENY = [
  [/\bgit\s+(add|commit|merge|revert|cherry-pick|am|apply|reset|checkout|switch|restore|rm|mv|push|pull|branch\s+\S|worktree\s+(add|remove|move|prune))\b/, 'this role is read-only and cannot change git state'],
  [/(^|[;&|]\s*)\s*(rm|mv|cp|truncate|unlink|shred)\s/, 'this role is read-only and cannot change files'],
  [/\bsed\s+(-[a-zA-Z]*i|--in-place)/, 'this role is read-only and cannot edit files'],
  [/\b(perl|ruby)\s+-[a-zA-Z]*i/, 'this role is read-only and cannot edit files'],
  [/\b(npm|pnpm|yarn|bun)\s+(install|add|remove|uninstall|update|i)\b|\bpip\s+install\b/, 'this role cannot change dependencies'],
]

const GIT_WRITE = /\bgit\s+(commit|merge|revert|cherry-pick|am)\b/
const PUBLISH = /\bgit\s+push\b|\bgh\s+pr\s+create\b/

export function decide(input) {
  const agentType = input.agent_type || ''
  if (!agentType.startsWith('areteloop:')) return null
  const role = agentType.slice('areteloop:'.length)
  const tool = input.tool_name
  const cwd = input.cwd || process.cwd()

  if (EDIT_TOOLS.includes(tool)) {
    if (READ_ONLY_ROLES.includes(role)) return deny(`areteloop ${role} is read-only and cannot use ${tool}.`)
    return null
  }
  if (tool !== 'Bash') return null
  const command = String((input.tool_input && input.tool_input.command) || '')
  const normalized = command.replace(/\\\n/g, ' ')

  for (const [re, why] of ALWAYS_DENY) if (re.test(normalized)) return deny(`areteloop blocked this command: ${why}.`)
  if (READ_ONLY_ROLES.includes(role)) {
    for (const [re, why] of READ_ONLY_DENY) if (re.test(normalized)) return deny(`areteloop blocked this command: ${why}.`)
  }

  if (PUBLISH.test(normalized)) {
    const why = publishBlocker(role, cwd, normalized)
    if (why) return deny(`areteloop blocked publishing: ${why}.`)
  }

  if (GIT_WRITE.test(normalized)) {
    const why = commitBlocker(cwd)
    if (why) return deny(`areteloop blocked this commit: ${why}.`)
  }
  return null
}

// Pushing and opening pull requests: only the shipper, only in pr mode, only after a PASS verdict.
function publishBlocker(role, cwd, command) {
  if (role !== 'shipper') return `only the shipper may push or open pull requests, not the ${role}`
  const root = mainRoot(cwd)
  const run = root && currentRun(root)
  if (!run) return 'no active areteloop run'
  if (run.mode !== 'pr') return `run ${run.runId} is in ${run.mode} mode; publishing needs --mode pr`
  const judges = readJSONL(join(runDir(root, run.runId), 'events.jsonl')).filter(e => e.role === 'judge')
  const last = judges[judges.length - 1]
  if (!last || last.output.verdict !== 'PASS') return 'the latest judge verdict is not PASS'
  if (/\bgit\s+push\b/.test(command)) {
    const branch = run.repo.runBranch
    if (!branch || !command.includes(branch)) return `push only the run branch ${branch} by name`
  }
  return ''
}

// Commits never land on the user's base or default branch.
function commitBlocker(cwd) {
  const branch = git(['symbolic-ref', '--short', '-q', 'HEAD'], cwd, { allowFail: true })
  if (!branch) return 'HEAD is detached'
  const root = mainRoot(cwd)
  const run = root && currentRun(root)
  const protectedBranches = new Set(['main', 'master', 'trunk', 'develop'])
  if (run && run.repo.baseBranch && run.repo.baseBranch !== run.repo.runBranch) protectedBranches.add(run.repo.baseBranch)
  if (run && run.repo.runBranch === branch) return ''
  if (protectedBranches.has(branch)) return `areteloop agents do not commit on ${branch}`
  return ''
}

function currentRun(root) {
  const p = join(root, STATE_DIR, 'current')
  if (!existsSync(p)) return null
  const id = readFileSync(p, 'utf8').trim()
  if (!SAFE_ID.test(id)) return null
  return readJSON(join(runDir(root, id), 'run.json'))
}

function deny(reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}

// Record a validated structured output. The run id comes from the schema-enforced "run" stamp.
export function record(input) {
  const agentType = input.agent_type || ''
  if (!agentType.startsWith('areteloop:') || input.tool_name !== 'StructuredOutput') return false
  const out = input.tool_input || {}
  const stamp = out.run || {}
  if (typeof stamp.runId !== 'string' || !SAFE_ID.test(stamp.runId)) return false
  const root = mainRoot(input.cwd || process.cwd())
  if (!root) return false
  const dir = runDir(root, stamp.runId)
  if (!existsSync(join(dir, 'run.json'))) return false
  const { run, ...output } = out
  appendJSONL(join(dir, 'events.jsonl'), {
    at: new Date().toISOString(),
    role: agentType.slice('areteloop:'.length),
    phase: stamp.phase,
    iteration: stamp.iteration,
    agentId: input.agent_id || null,
    toolUseId: input.tool_use_id || null,
    output: redact(output),
  })
  return true
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let input = null
  try {
    input = JSON.parse(readFileSync(0, 'utf8'))
    if (input.hook_event_name === 'PreToolUse') {
      const d = decide(input)
      if (d) process.stdout.write(JSON.stringify(d))
    } else if (input.hook_event_name === 'PostToolUse') {
      record(input)
    }
  } catch (e) {
    process.stderr.write(`areteloop hook: ${e.message}\n`)
    // Fail closed for areteloop's own agents: a broken guard must not let actions through unchecked.
    if (input && input.hook_event_name === 'PreToolUse' && String(input.agent_type || '').startsWith('areteloop:')) {
      process.stdout.write(JSON.stringify(deny(`areteloop guard error: ${e.message}`)))
    }
  }
  process.exit(0)
}
