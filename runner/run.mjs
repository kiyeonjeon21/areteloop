// Runs areteloop's workflow scripts outside Claude Code, with any coding-agent CLI behind an adapter.
//
// The scripts (plugin/workflows/*.js) hold all orchestration and are shared with the Claude Code plugin.
// This file stands in for what Claude Code provides there:
// - the workflow runtime: agent(), parallel(), workflow(), budget, phase(), log();
// - the plugin hook: outputs are validated against their schema and screened by the hook's own checks
//   (hook.mjs screenOutput), evidence is recorded with hook.mjs record(), usage goes to usage.jsonl;
// - the guard: each tool's sandbox, then a before-and-after check of git and run state (invariants.mjs),
//   because no hook sees each command before it runs.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { loadWorkflow, validate } from '../plugin/scripts/runtime.mjs'
import { screenOutput, record } from '../plugin/scripts/hook.mjs'
import { finalizeRun, budgetState } from '../plugin/scripts/state.mjs'
import { READ_ONLY_ROLES } from '../plugin/scripts/guard.mjs'

// Read-only roles that run the project's checks, which may write output in the repositories they cover.
const RUNS_CHECKS = ['tester', 'judge']
import { appendJSONL, runDir, readJSON, redact } from '../plugin/scripts/lib.mjs'
import { snapshot, violation, untouched } from './invariants.mjs'
import { DEFAULT_TIMEOUT_MS } from './adapters/common.mjs'

const PLUGIN = fileURLToPath(new URL('../plugin/', import.meta.url))
const WORKFLOWS = { 'areteloop:loop': join(PLUGIN, 'workflows', 'loop.js'), 'areteloop:milestones': join(PLUGIN, 'workflows', 'milestones.js') }
const MAX_ATTEMPTS = 3

// The role's instructions: its agent file without the frontmatter.
export function roleInstructions(role) {
  const text = readFileSync(join(PLUGIN, 'agents', `${role}.md`), 'utf8')
  return text.replace(/^---\n[\s\S]*?\n---\n/, '').trim()
}

// The model one agent call asks for: the role's own model (the workflow passes it, or 'inherit' for none),
// else the run's --harness-model, else the tool's default. source says which, for the log and usage.jsonl.
export function resolveModel(roleModel, runModel) {
  if (typeof roleModel === 'string' && roleModel && roleModel !== 'inherit') return { model: roleModel, source: 'role' }
  if (typeof runModel === 'string' && runModel) return { model: runModel, source: 'run' }
  return { model: undefined, source: 'default' }
}

// args: what state.mjs prepare() returned. adapter: { name, run() }. Returns the workflow's result.
export async function runWorkflow(args, adapter, { model, log = m => process.stderr.write(`${m}\n`), concurrency = 1, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const root = args.repo.root
  const runId = args.runId
  // The primary first, then every registered repository; one entry without registered repositories.
  const primary = (args.repos || []).find(r => r.primary)
  const repos = [{ id: primary ? primary.id : 'primary', root, runBranch: args.repo.runBranch, writable: true }]
  for (const r of args.repos || []) if (!r.primary) repos.push({ id: r.id, root: r.root, runBranch: r.runBranch, writable: r.access === 'read-write' })
  let calls = 0
  let outputTokens = 0
  // Set when an agent broke the guard or ran past its time limit. The workflow's own retry would hand
  // the run to another agent, so every later call fails at once and the runner records the stop itself.
  // The first reason is kept; a call checks the guard before its time limit, so a guard violation wins there.
  let stop = null
  const stopFor = (reason, detail, nextSteps) => {
    if (!stop) stop = { reason, detail, nextSteps }
    return new Error(detail)
  }

  const agent = async (prompt, opts = {}) => {
    const role = String(opts.agentType || '').replace(/^areteloop:/, '')
    if (!role || role === opts.agentType) throw new Error(`the runner only runs areteloop's own agents (got ${opts.agentType || 'none'})`)
    if (opts.isolation === 'worktree') throw new Error('the runner builds in one working tree; parallel worktree lanes are not supported')
    if (stop) {
      if (role === 'recorder') return null
      throw new Error(stop.detail)
    }
    const id = `runner-${++calls}`
    const schema = opts.schema
    if (role === 'recorder') return recordConstant(schema, id)

    // Resolved once, so a retry inside this call asks the same model; the workflow's own fallback
    // to another model is a new call.
    const chosen = resolveModel(opts.model, model)
    const readOnly = READ_ONLY_ROLES.includes(role)
    const instructions = roleInstructions(role)
    // A builder in another writable repository works there (its schema names it); every other agent
    // starts in the primary. The tool's sandbox is opened to that repository, and the others are
    // compared before and after the call.
    const named = schema && schema.properties && schema.properties.repo && schema.properties.repo.const
    const target = (named && repos.find(r => r.id === named)) || repos[0]
    const others = repos.filter(r => r !== target)
    const writableDirs = RUNS_CHECKS.includes(role) ? others.filter(r => r.writable).map(r => r.root) : []
    const readDirs = others.map(r => r.root)
    let ask = prompt
    let last = null
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      // No agent call starts past a limit, a retry included (#103): here a retry is a new call that does
      // the whole job again. The call in flight when the limit was crossed still finishes.
      const spent = budgetState(root, runId, readJSON(join(runDir(root, runId), 'run.json'), {}))
      if (!spent.within) throw stopFor('budget_reached', `the run reached its limit before ${attempt > 1 ? `attempt ${attempt} of the ${role}` : `the ${role}'s call`}: ${spent.why}. That call was not started, and the work so far is kept.`, [`Limits count the whole run: resume with a higher ${spent.reached.join(' and ')}.`])
      log(`${opts.label || role}: ${adapter.name}, ${chosen.model || 'harness default'} (${chosen.source})${attempt > 1 ? `, attempt ${attempt}` : ''}`)
      const before = repos.map(x => snapshot(x.root, x === repos[0] ? runId : null))
      const r = await adapter.run({ role, instructions, prompt: ask, schema, readOnly, cwd: target.root, model: chosen.model, scratch: args.repo.scratch, readDirs, writableDirs, timeoutMs })
      const after = repos.map(x => snapshot(x.root, x === repos[0] ? runId : null))
      let why = ''
      for (let i = 0; i < repos.length && !why; i++) {
        const x = repos[i]
        // Run state lives in the primary, whoever the target is.
        if (x === repos[0] && before[i].state !== after[i].state) why = `the ${role} changed areteloop's run state`
        else if (x === target) why = violation(role, before[i], after[i], { root: x.root, runBranch: x.runBranch })
        else why = untouched(role, x.id, before[i], after[i], { writable: x.writable })
      }
      noteUsage(role, id, r, chosen)
      if (why) throw stopFor('guard_violation', `${why}. Its output was not used, and what it changed was left for you to inspect.`, ['An agent changed something its role may not change (see detail). Inspect the repository and the run branch by hand before resuming.'])
      if (r.timedOut) {
        const minutes = Math.round(timeoutMs / 60000)
        log(`  timed out after ${minutes} minutes`)
        throw stopFor('agent_timeout', `the ${role} was still working at the limit for one agent call, ${minutes} minutes, and was stopped. Its output was not used, and what it changed was left for you to inspect.`, [`Raise the limit with --agent-timeout (now ${minutes} minutes), or split the work into smaller requirements, then resume.`])
      }
      const problems = r.output ? check(role, id, schema, r.output) : [r.error || 'no answer']
      if (!problems.length) {
        record({ agent_type: `areteloop:${role}`, tool_name: 'StructuredOutput', tool_input: r.output, cwd: root, agent_id: id, tool_use_id: id })
        return r.output
      }
      last = problems
      log(`  not accepted: ${problems.join('; ').replace(/\s+/g, ' ').slice(0, 300)}`)
      ask = `${prompt}\n\nYour previous answer was not accepted:\n${problems.map(p => `- ${p}`).join('\n')}\n${r.output ? `Previous answer:\n${JSON.stringify(r.output)}\n` : ''}Return a corrected answer.`
    }
    throw new Error(`the ${role} gave no acceptable answer in ${MAX_ATTEMPTS} attempts: ${last.join('; ')}`)
  }

  // Schema first, then the plugin hook's own screens (checks the guard would refuse, a builder's HEAD,
  // the budget answer, a stop request, the tester's durations), exactly as in the plugin.
  const check = (role, id, schema, output) => {
    const errors = validate(schema, output)
    if (errors.length) return errors.slice(0, 10)
    const d = screenOutput({ hook_event_name: 'PreToolUse', agent_type: `areteloop:${role}`, tool_name: 'StructuredOutput', tool_input: output, cwd: root, agent_id: id })
    return d ? [d.hookSpecificOutput.permissionDecisionReason] : []
  }

  // The recorder only returns constants the schema fixes; the runner writes them itself. The stop
  // request comes from run.json, as the plugin hook would insist.
  const recordConstant = (schema, id) => {
    const value = {}
    for (const [k, s] of Object.entries(schema.properties)) {
      if (k === 'run') continue
      value[k] = s.const
    }
    const stamp = {}
    for (const [k, s] of Object.entries(schema.properties.run.properties)) if (s.const !== undefined) stamp[k] = s.const
    const runJson = readJSON(join(runDir(root, runId), 'run.json'), {})
    if ('stopAfterMilestone' in schema.properties.run.properties) stamp.stopAfterMilestone = runJson.stopAfterMilestone === true
    const output = { run: stamp, ...value }
    // No model ran, so it used nothing; the line says so, and status counts the run as fully measured.
    appendJSONL(join(runDir(root, runId), 'usage.jsonl'), { at: new Date().toISOString(), role: 'recorder', agentId: id, harness: 'runner', phase: stamp.phase, iteration: stamp.iteration, turns: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, commands: [] })
    record({ agent_type: 'areteloop:recorder', tool_name: 'StructuredOutput', tool_input: output, cwd: root, agent_id: id, tool_use_id: id })
    return output
  }

  // model.reported is only what the tool said it used, never the model asked for.
  const noteUsage = (role, id, r, chosen) => {
    const u = r.usage || {}
    outputTokens += u.output || 0
    const stamp = (r.output && r.output.run) || {}
    appendJSONL(join(runDir(root, runId), 'usage.jsonl'), redact({
      at: new Date().toISOString(), role, agentId: id, harness: adapter.name,
      phase: stamp.phase, iteration: stamp.iteration, milestone: stamp.milestone,
      turns: u.turns || 0,
      tokens: { input: u.input || 0, output: u.output || 0, cacheRead: u.cacheRead || 0, cacheWrite: u.cacheWrite || 0 },
      commands: [],
      model: { requested: chosen.model ?? null, source: chosen.source, reported: typeof r.model === 'string' && r.model ? r.model : 'unknown' },
    }))
  }

  const parallel = async thunks => {
    const results = new Array(thunks.length).fill(null)
    let next = 0
    const lane = async () => {
      while (next < thunks.length) {
        const i = next++
        try { results[i] = await thunks[i]() } catch { results[i] = null }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, thunks.length) }, lane))
    return results
  }
  const pipeline = async () => { throw new Error('pipeline is not used by areteloop') }
  const budget = { total: null, spent: () => outputTokens, remaining: () => Infinity }
  const phase = title => log(`== ${title}`)

  let nested = false
  const workflow = async (name, childArgs) => {
    if (nested) throw new Error('nesting is one level only')
    if (!WORKFLOWS[name]) throw new Error(`workflow('${name}'): no workflow with that name`)
    nested = true
    try {
      return await loadWorkflow(WORKFLOWS[name])(agent, parallel, pipeline, phase, log, childArgs, budget, async () => { throw new Error('nesting is one level only') })
    } finally {
      nested = false
    }
  }

  const script = WORKFLOWS[args.workflow]
  if (!script) throw new Error(`unknown workflow ${args.workflow}`)
  let result
  try {
    result = await loadWorkflow(script)(agent, parallel, pipeline, phase, log, args, budget, workflow)
  } catch (e) {
    result = { status: 'stopped', terminationReason: 'unrecoverable_error', detail: String((e && e.message) || e) }
  }
  if (stop) {
    result = { ...(result || {}), status: 'stopped', terminationReason: stop.reason, detail: stop.detail, gatePassed: false, shipped: false, nextSteps: stop.nextSteps }
  }
  // The scripts record their own report through the recorder; this covers a script that failed before
  // it could, and a guard or timeout stop, whose report the runner does not let the script write.
  if (result && result.recorded !== true) finalizeRun(root, runId, result)
  return result
}
