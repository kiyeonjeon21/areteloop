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
import { fileURLToPath } from 'node:url'
import { mainRoot, runDir, appendJSONL, readJSON, redact, SAFE_ID } from './lib.mjs'
import { decide, deny } from './guard.mjs'
import { finalizeRun } from './state.mjs'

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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let input = null
  try {
    input = JSON.parse(readFileSync(0, 'utf8'))
    if (input.hook_event_name === 'PreToolUse' && input.tool_name === 'Workflow') {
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
