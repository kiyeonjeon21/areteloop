// Runs the areteloop workflows outside Claude Code with mocked runtime globals.
// Mock agent outputs are validated against the schema the script passes,
// the same way the real runtime validates StructuredOutput. Every schema is also measured against the
// size auto mode allows from 2027-02-16 (#143): one over it would make the call resolve to null.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadWorkflow, validate } from '../plugin/scripts/runtime.mjs'
import { digest } from '../plugin/scripts/lib.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('../plugin/workflows/loop.js', import.meta.url))
const ROADMAP_PATH = fileURLToPath(new URL('../plugin/workflows/milestones.js', import.meta.url))
export { validate }

export function loadScript(path = SCRIPT_PATH) {
  return loadWorkflow(path)
}

// responders: { role: fn(ctx) | value | [values...] }, where ctx = { prompt, opts, call, roleCall, calls }
function makeRuntime(responders, budget) {
  const calls = []
  const logs = []
  const roleCounts = {}
  const workflows = []
  const oversized = []
  const agent = async (prompt, opts = {}) => {
    if (budget && budget.tick) budget.tick()
    const role = (opts.agentType || '').replace(/^areteloop:/, '')
    roleCounts[role] = (roleCounts[role] || 0) + 1
    const ctx = { prompt, opts, role, call: calls.length, roleCall: roleCounts[role] - 1, calls }
    const entry = { role, label: opts.label, phase: opts.phase, model: opts.model, isolation: opts.isolation, prompt }
    calls.push(entry)
    const size = schemaChars(opts.schema)
    if (size > MAX_SCHEMA_CHARS) oversized.push(`${role} (${opts.label}): ${size}`)
    let r = responders[role]
    if (r === undefined) throw new Error(`no mock for role ${role}`)
    if (Array.isArray(r)) r = r[Math.min(ctx.roleCall, r.length - 1)]
    if (typeof r === 'function') r = await r(ctx)
    if (r === null || r === undefined) { entry.result = null; return null }
    if (r instanceof Error) throw r
    const run = {}
    for (const [k, s] of Object.entries(opts.schema.properties.run.properties)) run[k] = s.const
    // withinBudget is not a constant: the plugin hook enforces it. Scenarios set it with a
    // `withinBudget` responder; otherwise the run is within its limits.
    if ('withinBudget' in opts.schema.properties.run.properties) run.withinBudget = responders.withinBudget ? !!responders.withinBudget(ctx) : true
    // So is stopAfterMilestone: set it with a `stopAfterMilestone` responder; otherwise no stop was asked.
    if ('stopAfterMilestone' in opts.schema.properties.run.properties) run.stopAfterMilestone = responders.stopAfterMilestone ? !!responders.stopAfterMilestone(ctx) : false
    // And onlyDocsSince: set it with an `onlyDocsSince` responder; otherwise code changed.
    if ('onlyDocsSince' in opts.schema.properties.run.properties) run.onlyDocsSince = responders.onlyDocsSince ? !!responders.onlyDocsSince({ ...ctx, since: run.slowPassedAt }) : false
    const value = { run, ...r }
    const errors = validate(opts.schema, value)
    if (errors.length) throw new Error(`mock for ${role} does not match schema: ${errors.join('; ')}`)
    entry.result = value
    return value
  }
  const parallel = async thunks => Promise.all(thunks.map(t => Promise.resolve().then(t).catch(() => null)))
  const pipeline = async () => { throw new Error('pipeline is not used by areteloop') }
  // Child workflows run the real script with the same agent mocks, like the runtime does.
  const workflow = async (name, childArgs) => {
    if (name !== 'areteloop:loop') throw new Error(`workflow('${name}'): no workflow with that name`)
    workflows.push({ name, args: childArgs })
    const child = loadScript(SCRIPT_PATH)
    return child(agent, parallel, pipeline, () => {}, m => logs.push(m), childArgs, budget, nested)
  }
  const nested = async () => { throw new Error('nesting is one level only') }
  return { agent, parallel, pipeline, workflow, calls, logs, workflows, oversized }
}

// What the plugin hook makes of the recorder's pieces: each complete value with its run stamp.
function assembled(recorded) {
  const byId = new Map()
  for (const c of recorded.filter(c => c.result)) {
    const { run, ...part } = c.result
    const g = byId.get(part.id) || { run, texts: Array(part.count).fill(null) }
    byId.set(part.id, g)
    if (part.index === 0) g.run = run
    g.texts[part.index] = /^piece: ([^]*) :end$/.exec(part.text)[1]
  }
  return [...byId].filter(([, g]) => g.texts.every(t => t !== null)).map(([id, g]) => {
    const text = g.texts.join('')
    if (digest(text) !== id) throw new Error('the workflow and lib.mjs compute different digests')
    return { run: g.run, ...JSON.parse(text) }
  })
}

async function execute(path, args, responders, budget) {
  const rt = makeRuntime(responders, budget)
  const fn = loadScript(path)
  const result = await fn(rt.agent, rt.parallel, rt.pipeline, () => {}, m => rt.logs.push(m), args, budget, rt.workflow)
  // Checked here, not where it happens: the workflows treat an agent() error as a failed attempt.
  if (rt.oversized.length) throw new Error(`schemas over ${MAX_SCHEMA_CHARS} characters: ${rt.oversized.join('; ')}`)
  // The recorder is bookkeeping, not work: keep it out of the call list that scenarios assert on.
  const recorded = rt.calls.filter(c => c.role === 'recorder')
  const work = rt.calls.filter(c => c.role !== 'recorder')
  return { result, calls: work, recorded, records: assembled(recorded), logs: rt.logs, roles: work.map(c => c.role), workflows: rt.workflows }
}

// 4,096 characters without descriptions (https://code.claude.com/docs/en/workflows.md).
export const MAX_SCHEMA_CHARS = 4096
const withoutDescriptions = s => (Array.isArray(s) ? s.map(withoutDescriptions)
  : s && typeof s === 'object' ? Object.fromEntries(Object.entries(s).filter(([k, v]) => !(k === 'description' && typeof v === 'string')).map(([k, v]) => [k, withoutDescriptions(v)])) : s)
export const schemaChars = schema => JSON.stringify(withoutDescriptions(schema)).length

const DEFAULT_BUDGET = { total: null, spent: () => 0, remaining: () => Infinity }

export async function runLoop(args, responders, { budget = DEFAULT_BUDGET } = {}) {
  return execute(SCRIPT_PATH, args, responders, budget)
}

export async function runRoadmap(args, responders, { budget = DEFAULT_BUDGET } = {}) {
  return execute(ROADMAP_PATH, args, responders, budget)
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

export const BASE = 'a'.repeat(40)
export const sha = n => String(n).padStart(40, '0')

export function baseArgs(over = {}) {
  return {
    runId: '20261129-120000-ab12',
    requirement: 'Add a sum function with tests',
    mode: 'local',
    // Most scenarios are about the full path; the light path has its own tests with path 'auto'.
    path: 'full',
    repo: { root: '/tmp/repo', baseSha: BASE, baseBranch: 'main', runBranch: 'areteloop/20261129-120000-ab12', clean: true, hasRemote: true, ghAuth: true },
    ...over,
  }
}

export const spec = (over = {}) => ({
  summary: 'Add sum()',
  projectContext: 'Node project, node --test',
  functional: ['sum adds numbers'],
  nonFunctional: [],
  acceptanceCriteria: [
    { id: 'AC-1', description: 'sum(1,2) returns 3', verification: 'npm test', required: true },
    { id: 'AC-2', description: 'documented in README', verification: 'read README', required: false },
  ],
  scope: ['src/sum.js'],
  nonGoals: [],
  assumptions: [],
  constraints: [],
  risks: [],
  blockingQuestions: [],
  userVisibleChanges: [],
  noUserVisibleChangeReason: 'a library helper with no user interface',
  ...over,
})

export const task = (id, files = [], dependsOn = [], size = 'medium') => ({ id, title: `task ${id}`, description: 'do it', files, dependsOn, acceptanceCriteria: ['AC-1'], size })

export const plan = (over = {}) => ({
  approach: 'small module',
  tasks: [task('T1', ['src/sum.js', 'test/sum.test.js'])],
  checks: [
    { name: 'test', command: 'npm test', kind: 'test', required: true },
    { name: 'lint', command: 'npm run lint', kind: 'lint', required: false },
  ],
  testStrategy: 'unit tests',
  risks: [],
  ...over,
})

export const check = (name, status = 'passed', failures = [], exitCode) => ({
  name,
  command: name === 'test' ? 'npm test' : `npm run ${name}`,
  exitCode: exitCode !== undefined ? exitCode : status === 'passed' ? 0 : 1,
  status,
  failures,
  errorKind: status === 'error' ? 'other' : 'none',
  outputExcerpt: '',
})

// A required check that could not run: kind is blocked, usage, missing_tool or other.
export const unrunnableCheck = (name, errorKind, command) => ({ ...check(name, 'error', [], -1), errorKind, ...(command ? { command } : {}) })

export const testOut = (checks, over = {}) => ({ headSha: sha(9), checks, workingTreeClean: true, notes: '', ...over })
export const green = () => testOut([check('test'), check('lint')])
export const red = (ids = ['sum adds']) => testOut([check('test', 'failed', ids.map(id => ({ id, message: 'boom' }))), check('lint')])

export const built = (ids, head = sha(1), over = {}) => ({ status: 'done', completedTaskIds: ids, headSha: head, commits: [head], filesChanged: ['src/sum.js'], branch: 'areteloop/20261129-120000-ab12', worktreePath: '/tmp/repo', notes: '', blockers: [], ...over })

export const finding = (id, over = {}) => ({ id, severity: 'high', category: 'correctness', blocking: true, file: 'src/sum.js', line: 3, evidence: 'returns a - b', recommendation: 'use a + b', ...over })
export const reviewOut = (findings = []) => ({ summary: 'ok', findings })

export const noSimplify = { changed: false, commitSha: '', filesChanged: [], rationale: 'already simple' }

export const verdict = (v = 'PASS', over = {}) => ({
  verdict: v,
  criteria: [{ id: 'AC-1', status: v === 'PASS' ? 'met' : 'unmet', evidence: 'npm test exit 0' }, { id: 'AC-2', status: 'unknown', evidence: '' }],
  unrelatedChanges: [],
  unjustifiedComplexity: [],
  requiredFixes: v === 'PASS' ? [] : [{ title: 'fix sum', details: 'wrong operator', files: ['src/sum.js'] }],
  rootCause: v === 'PASS' ? 'none' : 'implementation',
  rationale: 'evidence reviewed',
  userVisible: [],
  confidence: 0.9,
  ...over,
})

export const shipped = (over = {}) => ({ status: 'prepared', branch: 'areteloop/20261129-120000-ab12', headSha: sha(1), commits: [sha(1)], prUrl: '', title: 'feat: add sum', body: 'Adds sum', notes: '', ...over })

// A full set of responders for a run that passes on the first iteration.
export function happy(over = {}) {
  return {
    definer: spec(),
    planner: plan(),
    tester: green(),
    builder: built(['T1']),
    reviewer: reviewOut(),
    // Across several repositories each simplifier call names its repository, as the real one is told to.
    simplifier: ({ opts }) => (opts.schema.properties.repo ? { ...noSimplify, repo: opts.schema.properties.repo.const } : noSimplify),
    judge: verdict('PASS'),
    shipper: shipped(),
    // The recorder returns the schema's constants, as the real one is forced to.
    recorder: ({ opts }) => Object.fromEntries(Object.entries(opts.schema.properties).filter(([k]) => k !== 'run').map(([k, v]) => [k, v.const])),
    ...over,
  }
}

// A runtime budget whose spent() grows by `perCall` output tokens with every agent call.
export function countingBudget(perCall = 1000) {
  let calls = 0
  return { total: null, spent: () => calls * perCall, remaining: () => Infinity, tick: () => { calls++ } }
}

// An integration answer built from the schema: every lane merged, unless named in `conflicts`
// (lane key -> conflicting files); lanes after a conflict are not merged.
export function integrated(opts, conflicts = {}, head = sha(7)) {
  const lanes = {}
  let stopped = false
  for (const [key, s] of Object.entries(opts.schema.properties.lanes.properties)) {
    const files = conflicts[key]
    lanes[key] = { taskIds: s.properties.taskIds.const, merged: !stopped && !files, conflict: !stopped && !!files, conflictFiles: !stopped && files ? files : [] }
    if (files) stopped = true
  }
  return { lanes, headSha: head, notes: '' }
}
