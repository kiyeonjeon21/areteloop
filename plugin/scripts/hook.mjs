#!/usr/bin/env node
// areteloop plugin hook. Acts only on areteloop's own subagents (agent_type "areteloop:<role>").
//
// PreToolUse:  scripts/guard.mjs denies destructive or out-of-role actions. It never
//              returns "allow", so the user's own permission rules always stay in charge.
//              On StructuredOutput it screens what agents report: the run's budget
//              (withinBudget), a builder's HEAD, planned checks and test reports.
//              For the main session's Workflow call it replaces the small args reference that
//              state.mjs prepare printed with the stored run context (no permission decision).
// PostToolUse: on StructuredOutput, appends the agent's validated output to the run's
//              events.jsonl, so evidence never depends on an agent reporting it.
// SubagentStop: appends what the agent used (tokens, turns, commands and their time), read from
//              its transcript, to the run's usage.jsonl. It never blocks the agent.

import { readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { git, mainRoot, runDir, appendJSONL, readJSON, redact, SAFE_ID, isEntry } from './lib.mjs'
import { decide, deny } from './guard.mjs'
import { finalizeRun, elapsedMs, usage, sumUsage, events } from './state.mjs'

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

// The workflow cannot read a clock or a file. With a time or token limit, every areteloop agent
// reports withinBudget in its stamp, and only the true answer is accepted: working time from
// run.json over all attempts, and output tokens from the usage measured from the agents'
// transcripts (usage.jsonl). If usage is not being measured, the token limit cannot be kept, and
// the answer is false rather than letting the run go on unchecked.
const UNMEASURED_AFTER = 5

export function budgetState(root, runId, run) {
  const limits = run.limits || {}
  const over = []
  const used = []
  if (limits.maxMinutes) {
    const minutes = Math.floor(elapsedMs(run) / 60000)
    ;(minutes >= limits.maxMinutes ? over : used).push(`${minutes} of ${limits.maxMinutes} minutes used`)
  }
  if (limits.maxTokens) {
    const use = usage(root, runId)
    const output = sumUsage(use).output
    if (output >= limits.maxTokens) over.push(`${output} of ${limits.maxTokens} output tokens used`)
    else if (!use.length && events(root, runId).length >= UNMEASURED_AFTER) over.push(`no agent's token use could be measured, so the limit of ${limits.maxTokens} output tokens cannot be kept`)
    else used.push(`${output} of ${limits.maxTokens} output tokens used`)
  }
  return { within: over.length === 0, why: (over.length ? over : used).join('; ') }
}

export function screenBudget(out, cwd) {
  const claimed = out.run && out.run.withinBudget
  if (typeof claimed !== 'boolean') return null
  const runId = out.run.runId
  if (typeof runId !== 'string' || !SAFE_ID.test(runId)) return deny('unknown run')
  const root = mainRoot(cwd)
  const run = root && readJSON(join(runDir(root, runId), 'run.json'))
  if (!run) return deny(`run ${runId} was not found`)
  const { within, why } = budgetState(root, runId, run)
  if (claimed === within) return null
  return deny(`withinBudget is ${within} for this run (${why}). Submit again with withinBudget ${within}.`)
}

// A roadmap the user asked to stop after its current milestone (/areteloop:stop --after-milestone).
// The milestone record carries stopAfterMilestone, and only the value in run.json is accepted, so
// the workflow, which cannot read files, learns of the request at the milestone boundary.
export function screenStopRequest(out, cwd) {
  const claimed = out.run && out.run.stopAfterMilestone
  if (typeof claimed !== 'boolean') return null
  const runId = out.run.runId
  if (typeof runId !== 'string' || !SAFE_ID.test(runId)) return deny('unknown run')
  const root = mainRoot(cwd)
  const run = root && readJSON(join(runDir(root, runId), 'run.json'))
  if (!run) return deny(`run ${runId} was not found`)
  const requested = run.stopAfterMilestone === true
  if (claimed === requested) return null
  return deny(`stopAfterMilestone is ${requested} for this run (${requested ? 'the user asked the roadmap to stop after this milestone' : 'no stop was requested'}). Submit again with stopAfterMilestone ${requested}.`)
}

// Screens a plan and a test report against the guard before they are accepted. A denied
// StructuredOutput makes the agent correct its output and submit it again (docs/RESEARCH.md).
// - planner: every check must be a command the read-only tester is allowed to run;
// - tester: a check the guard refuses must be reported as blocked, and only such a check.
export function screenOutput(input) {
  const role = String(input.agent_type || '')
  const out = input.tool_input || {}
  const cwd = input.cwd || process.cwd()
  const budget = screenBudget(out, cwd) || screenStopRequest(out, cwd)
  if (budget) return budget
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

// What an agent used, from its transcript. The transcript's format is not a documented interface
// (docs/RESEARCH.md), so everything here is defensive: a line or field that does not look as
// expected is skipped, and a transcript without a run stamp yields nothing.
// - The run comes from the stamp every areteloop prompt starts with ("areteloop run <id>, phase ...").
// - An API response is written as several lines with the same message id: each id counts once.
// - A Bash call's time runs from its tool_use line to the tool_result line that answers it.
const STAMP = /areteloop run ([A-Za-z0-9_-]+), phase ([a-z]+)(?:, iteration (\d+))?(?:, milestone ([A-Za-z0-9_-]+))?/
const MAX_TRANSCRIPT_BYTES = 200 * 1024 * 1024

export function summarizeTranscript(text) {
  const messages = new Map()
  const bash = new Map()
  const commands = []
  let stamp = null
  let first = null
  let last = null
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (!e || typeof e !== 'object') continue
    const at = typeof e.timestamp === 'string' && Number.isFinite(Date.parse(e.timestamp)) ? e.timestamp : null
    if (at) { if (!first || at < first) first = at; if (!last || at > last) last = at }
    const m = e.message && typeof e.message === 'object' ? e.message : null
    if (!m) continue
    const blocks = Array.isArray(m.content) ? m.content : []
    if (e.type === 'user' && !stamp) {
      const text = typeof m.content === 'string' ? m.content : blocks.filter(b => b && b.type === 'text').map(b => b.text).join('\n')
      const s = STAMP.exec(text || '')
      if (s) stamp = { runId: s[1], phase: s[2], iteration: s[3] === undefined ? null : Number(s[3]), milestone: s[4] || null }
    }
    if (e.type === 'assistant' && typeof m.id === 'string' && m.usage && typeof m.usage === 'object') {
      const prev = messages.get(m.id) || {}
      const u = m.usage
      const n = k => (Number.isInteger(u[k]) && u[k] >= 0 ? u[k] : 0)
      messages.set(m.id, {
        input: Math.max(prev.input || 0, n('input_tokens')),
        output: Math.max(prev.output || 0, n('output_tokens')),
        cacheRead: Math.max(prev.cacheRead || 0, n('cache_read_input_tokens')),
        cacheWrite: Math.max(prev.cacheWrite || 0, n('cache_creation_input_tokens')),
      })
    }
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue
      if (e.type === 'assistant' && b.type === 'tool_use' && b.name === 'Bash' && typeof b.id === 'string' && at && !bash.has(b.id) && b.input && typeof b.input.command === 'string') {
        bash.set(b.id, { command: b.input.command, at })
      }
      if (e.type === 'user' && b.type === 'tool_result' && bash.has(b.tool_use_id) && at) {
        const call = bash.get(b.tool_use_id)
        bash.delete(b.tool_use_id)
        commands.push({ command: call.command.trim().slice(0, 300), seconds: Math.max(0, Math.round((Date.parse(at) - Date.parse(call.at)) / 1000)) })
      }
    }
  }
  if (!stamp || !SAFE_ID.test(stamp.runId)) return null
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const v of messages.values()) for (const k of Object.keys(tokens)) tokens[k] += v[k]
  return { ...stamp, startedAt: first, endedAt: last, turns: messages.size, tokens, commands }
}

export function recordUsage(input) {
  const agentType = String(input.agent_type || '')
  if (!agentType.startsWith('areteloop:')) return false
  const path = input.agent_transcript_path
  if (typeof path !== 'string' || !path.endsWith('.jsonl') || !existsSync(path) || statSync(path).size > MAX_TRANSCRIPT_BYTES) return false
  const u = summarizeTranscript(readFileSync(path, 'utf8'))
  if (!u) return false
  const root = mainRoot(input.cwd || process.cwd())
  if (!root) return false
  const dir = runDir(root, u.runId)
  if (!existsSync(join(dir, 'run.json'))) return false
  const { runId, ...rest } = u
  appendJSONL(join(dir, 'usage.jsonl'), redact({ at: new Date().toISOString(), role: agentType.slice('areteloop:'.length), agentId: input.agent_id || null, ...rest }))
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
    } else if (input.hook_event_name === 'SubagentStop') {
      // Prints nothing: a SubagentStop output could keep the agent running.
      recordUsage(input)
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
