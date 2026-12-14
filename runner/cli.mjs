#!/usr/bin/env node
// areteloop outside Claude Code:
//   areteloop run "<requirement>" --harness codex [areteloop flags]
//   areteloop roadmap docs/SPEC.md --auto --harness opencode --harness-model google/gemini-3.6-flash
//   areteloop resume [answers] --harness codex
//   areteloop plan "<requirement>" --harness codex
//   areteloop status [run id]
//   areteloop stop [run id] [--after-milestone]
//
// Run state, evidence, the gate and the reports are the plugin's own (plugin/scripts, plugin/workflows);
// only the agents come from another tool. Interactive confirmations the plugin's skills ask for are
// not available here: pass --init-commit to create a first commit.

import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseUserArgs, prepare, status, stop } from '../plugin/scripts/state.mjs'
import { ROLES } from '../plugin/scripts/lib.mjs'
import { runWorkflow, resolveModel } from './run.mjs'
import { DEFAULT_TIMEOUT_MS } from './adapters/common.mjs'

const HARNESSES = ['codex', 'opencode', 'claude']
const MAX_TIMEOUT_MINUTES = Math.floor((2 ** 31 - 1) / 60000)
const PHASES = { run: 'all', define: 'define', plan: 'plan', roadmap: 'roadmap', resume: 'resume' }
const USAGE = `usage: areteloop <run|plan|define|roadmap|resume> <text> --harness ${HARNESSES.join('|')} [--harness-model MODEL] [--agent-timeout MINUTES] [areteloop flags]
       areteloop status [run id] [--json]
       areteloop stop [run id] [--after-milestone]`

export async function main(argv, { cwd = process.cwd(), out = s => process.stdout.write(s), err = s => process.stderr.write(s), adapters } = {}) {
  const [command, ...rest] = argv
  if (command === 'status') {
    out(`${status(rest.find(a => !a.startsWith('--')), cwd, { asJson: rest.includes('--json') })}\n`)
    return 0
  }
  if (command === 'stop') {
    out(`${stop(rest.find(a => !a.startsWith('--')), cwd, { afterMilestone: rest.includes('--after-milestone') })}\n`)
    return 0
  }
  if (!PHASES[command]) { err(`${USAGE}\n`); return 2 }

  // The runner's own flags; everything else is the plugin's own argument text, parsed by state.mjs.
  let harness = process.env.ARETELOOP_HARNESS || ''
  let model = process.env.ARETELOOP_HARNESS_MODEL || ''
  // The limit for one agent call, in minutes.
  let timeout = String(DEFAULT_TIMEOUT_MS / 60000)
  const words = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--harness' || a === '--harness-model' || a === '--agent-timeout') {
      const v = rest[++i]
      if (v === undefined) { err(`${a} needs a value\n`); return 2 }
      if (a === '--harness') harness = v
      else if (a === '--harness-model') model = v
      else timeout = v
    } else if (a.startsWith('--harness=')) harness = a.slice('--harness='.length)
    else if (a.startsWith('--harness-model=')) model = a.slice('--harness-model='.length)
    else if (a.startsWith('--agent-timeout=')) timeout = a.slice('--agent-timeout='.length)
    else words.push(a)
  }
  if (!HARNESSES.includes(harness)) { err(`--harness must be one of ${HARNESSES.join(', ')}\n${USAGE}\n`); return 2 }
  // Node's timers fire at once for delays past 2^31-1 ms, so the limit stops there (about 24 days).
  if (!/^[1-9][0-9]*$/.test(timeout) || Number(timeout) > MAX_TIMEOUT_MINUTES) { err(`--agent-timeout must be a whole number of minutes from 1 to ${MAX_TIMEOUT_MINUTES} (got ${JSON.stringify(timeout)})\n${USAGE}\n`); return 2 }
  const timeoutMs = Number(timeout) * 60000

  const input = parseUserArgs(PHASES[command], words.map(w => (/\s/.test(w) ? JSON.stringify(w) : w)).join(' '))
  const args = prepare(input, cwd)
  for (const w of args.warnings || []) err(`warning: ${w}\n`)
  if (args.mode === 'pr') {
    err('The runner does not open pull requests yet: its agents run without network access to your remote. Use --mode local, then push the run branch yourself.\n')
    return 2
  }
  // One working tree: the runner has no isolated worktrees for parallel lanes.
  args.limits = Object.assign({}, args.limits, { maxParallel: 1 })
  const adapter = (adapters || await loadAdapters())[harness]
  err(`areteloop run ${args.runId} on ${harness}${model ? ` (${model})` : ''}${args.repo.runBranch ? `, branch ${args.repo.runBranch}` : ''}\n`)
  // The plan for each role; the workflow may still fall back to another model, which usage.jsonl records.
  err(`models: ${ROLES.map(role => { const c = resolveModel((args.models || {})[role], model); return `${role}=${c.model || 'harness default'} (${c.source})` }).join(', ')}\n`)
  const result = await runWorkflow(args, adapter, { model: model || undefined, log: m => err(`  ${m}\n`), timeoutMs })
  out(`${status(args.runId, cwd)}\n`)
  return result && (result.status === 'ready' || result.status === 'shipped' || result.status === 'planned') ? 0 : 1
}

async function loadAdapters() {
  const out = {}
  for (const h of HARNESSES) out[h] = await import(`./adapters/${h}.mjs`)
  return out
}

const self = fileURLToPath(import.meta.url)
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self)) {
  main(process.argv.slice(2)).then(code => process.exit(code), e => {
    process.stderr.write(`areteloop: ${(e && e.message) || e}\n`)
    process.exit(e && e.constructor && e.constructor.name === 'UserError' ? 2 : 1)
  })
}
