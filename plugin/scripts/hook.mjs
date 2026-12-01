#!/usr/bin/env node
// areteloop plugin hook. Acts only on areteloop's own subagents (agent_type "areteloop:<role>").
//
// PreToolUse:  scripts/guard.mjs denies destructive or out-of-role actions. It never
//              returns "allow", so the user's own permission rules always stay in charge.
//              For the main session's Workflow call it replaces the small args reference that
//              state.mjs prepare printed with the stored run context (no permission decision).
// PostToolUse: on StructuredOutput, appends the agent's validated output to the run's
//              events.jsonl, so evidence never depends on an agent reporting it.

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { git, mainRoot, runDir, appendJSONL, readJSON, redact, SAFE_ID, isEntry } from './lib.mjs'
import { decide, deny } from './guard.mjs'
import { finalizeRun, elapsedMs } from './state.mjs'

export { decide }

const WORKFLOWS = ['areteloop:loop', 'areteloop:milestones']

// Replaces {areteloopArgs: {runId, attempt}} with the args state.mjs stored for that attempt. It
// returns no permissionDecision, so the user's permission rules still decide the call, evaluated
// on the replaced input. Anything that does not match exactly is left alone, and the workflow
// then stops with invalid_args instead of running without its context.
export function expandWorkflowArgs(input) {
  const ti = input.tool_input || {}
  if (!WORKFLOWS.includes(ti.name)) return null
  let a = ti.args
  if (typeof a === 'string') { try { a = JSON.parse(a) } catch { return null } }
  const ref = a && a.areteloopArgs
  if (!ref || typeof ref !== 'object' || typeof ref.runId !== 'string' || !SAFE_ID.test(ref.runId)) return null
  const root = mainRoot(input.cwd || process.cwd())
  if (!root) return null
  const stored = readJSON(join(runDir(root, ref.runId), 'args.json'))
  if (!stored || stored.attempt !== ref.attempt || stored.workflow !== ti.name || !stored.args || stored.args.runId !== ref.runId) return null
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...ti, args: stored.args } } }
}

const isDenied = d => !!(d && d.hookSpecificOutput && d.hookSpecificOutput.permissionDecision === 'deny')
const asTester = (command, cwd) => decide({ agent_type: 'areteloop:tester', tool_name: 'Bash', tool_input: { command }, cwd })

// A builder's reported HEAD is used in later git steps, so it must be the real one where the
// builder worked (its worktree, or the main repository for integration and revert steps).
// Where git cannot answer, nothing is refused: the schema and the workflow still check the format.
export function screenHead(out, cwd) {
  const head = git(['rev-parse', 'HEAD'], cwd, { allowFail: true })
  if (!head || !/^[0-9a-f]{40}$/.test(head)) return null
  const got = out.headSha.trim().toLowerCase()
  if (got.length >= 7 && head.startsWith(got)) return null
  return deny(`headSha must be the HEAD of your working directory, ${head}. Submit again with that value.`)
}

// The workflow cannot read a clock, so a budget check asks a recorder whether the run is still
// within its time limit, and only the true answer, computed here from run.json, is accepted.
// Without a time limit every answer is true.
export function screenBudget(out, cwd) {
  const runId = out.run.runId
  if (typeof runId !== 'string' || !SAFE_ID.test(runId)) return deny('unknown run')
  const root = mainRoot(cwd)
  const run = root && readJSON(join(runDir(root, runId), 'run.json'))
  if (!run) return deny(`run ${runId} was not found`)
  const max = run.limits && run.limits.maxMinutes
  const within = !max || elapsedMs(run) < max * 60000
  if (out.withinTime === within) return null
  return deny(`withinTime is ${within} for this run (${Math.floor(elapsedMs(run) / 60000)} of ${max} minutes used). Submit again with withinTime ${within}.`)
}

// Screens a plan and a test report against the guard before they are accepted. A denied
// StructuredOutput makes the agent correct its output and submit it again (docs/RESEARCH.md).
// - planner: every check must be a command the read-only tester is allowed to run;
// - tester: a check the guard refuses must be reported as blocked, and only such a check.
export function screenOutput(input) {
  const role = String(input.agent_type || '')
  const out = input.tool_input || {}
  const cwd = input.cwd || process.cwd()
  if (role === 'areteloop:recorder' && out.run && out.run.phase === 'budget') return screenBudget(out, cwd)
  if (role === 'areteloop:builder' && typeof out.headSha === 'string') return screenHead(out, cwd)
  // The light path's scoper plans checks too, inside its plan.
  const planned = role === 'areteloop:scoper' ? out.plan && out.plan.checks : out.checks
  if (!Array.isArray(planned)) return null
  const bad = []
  if (role === 'areteloop:planner' || role === 'areteloop:scoper') {
    for (const c of planned) {
      if (!c || typeof c.command !== 'string') continue
      const d = asTester(c.command, cwd)
      if (isDenied(d)) bad.push(`- ${c.name}: \`${c.command}\`: ${d.hookSpecificOutput.permissionDecisionReason}`)
    }
    if (bad.length) return deny(`these checks would be refused when the read-only tester runs them:\n${bad.join('\n')}\nRewrite each one so the tester can run it exactly as written (it must not write files or change git state, and its quoting must be plain enough to parse), then submit again.`)
  }
  if (role === 'areteloop:tester') {
    for (const c of out.checks) {
      if (!c || typeof c.command !== 'string') continue
      const refused = isDenied(asTester(c.command, cwd))
      if (refused && !(c.status === 'error' && c.errorKind === 'blocked')) bad.push(`- ${c.name}: the plugin refuses \`${c.command}\`, so report it with status error, errorKind blocked and exit code -1, never with the result of another command`)
      if (!refused && c.errorKind === 'blocked') bad.push(`- ${c.name}: the plugin does not refuse \`${c.command}\`; run it, or report the real reason it could not run`)
    }
    if (bad.length) return deny(`the test report does not match what the plugin allows:\n${bad.join('\n')}\nCorrect the report and submit it again.`)
  }
  return null
}

// Record a validated structured output. The run id comes from the schema-enforced "run" stamp.
export function record(input) {
  const agentType = String(input.agent_type || '')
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
    milestone: typeof stamp.milestone === 'string' ? stamp.milestone : undefined,
    agentId: input.agent_id || null,
    toolUseId: input.tool_use_id || null,
    output: redact(output),
  })
  // The workflow's final report: store the run's result now, so the main session needs no
  // later command (whose permission the skill no longer grants) to finish the run.
  if (agentType === 'areteloop:recorder' && stamp.phase === 'report' && output.report) finalizeRun(root, stamp.runId, output.report)
  return true
}

if (isEntry(import.meta.url)) {
  let input = null
  try {
    input = JSON.parse(readFileSync(0, 'utf8'))
    if (input.hook_event_name === 'PreToolUse' && input.tool_name === 'StructuredOutput') {
      const d = screenOutput(input)
      if (d) process.stdout.write(JSON.stringify(d))
    } else if (input.hook_event_name === 'PreToolUse' && input.tool_name === 'Workflow') {
      const d = expandWorkflowArgs(input)
      if (d) process.stdout.write(JSON.stringify(d))
    } else if (input.hook_event_name === 'PreToolUse') {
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
