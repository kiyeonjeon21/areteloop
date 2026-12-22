#!/usr/bin/env node
// areteloop outside Claude Code:
//   areteloop run "<requirement>" --harness codex [areteloop flags]
//   areteloop roadmap docs/SPEC.md --auto --harness opencode --harness-model google/gemini-3.6-flash
//   areteloop resume [answers] --harness codex
//   areteloop plan "<requirement>" --harness codex
//   areteloop run - --harness codex --detach < text     requirement and areteloop flags on stdin,
//                                                       and the run goes on after this command returns
//   areteloop status [run id]
//   areteloop stop [run id] [--after-milestone]
//
// Run state, evidence, the gate and the reports are the plugin's own (plugin/scripts, plugin/workflows);
// only the agents come from another tool. Interactive confirmations the plugin's skills ask for are
// not available here: pass --init-commit to create a first commit.

import { closeSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseUserArgs, prepare, status, stop, storeWorkflowArgs, startKeepAwake, noteRunner, runnerLog } from '../scripts/state.mjs'
import { ROLES, SAFE_ID, loadConfig, mainRoot, readJSON, runDir } from '../scripts/lib.mjs'
import { runWorkflow, resolveModel } from './run.mjs'
import { DEFAULT_TIMEOUT_MS } from './adapters/common.mjs'

const self = fileURLToPath(import.meta.url)
const HARNESSES = ['codex', 'opencode', 'claude']
const MAX_TIMEOUT_MINUTES = Math.floor((2 ** 31 - 1) / 60000)
const PHASES = { run: 'all', define: 'define', plan: 'plan', roadmap: 'roadmap', resume: 'resume' }
const USAGE = `usage: areteloop <run|plan|define|roadmap|resume> <text | -> --harness ${HARNESSES.join('|')} [--harness-model MODEL] [--agent-timeout MINUTES] [--detach] [areteloop flags]
       areteloop status [run id] [--json]
       areteloop stop [run id] [--after-milestone]`

const NO_PR = 'The runner does not open pull requests yet: its agents run without network access to your remote. Use --mode local, then push the run branch yourself.\n'

// Codex sets these for the commands it runs. From inside its sandbox no agent can work: there is no
// network, .git is read-only, and an agent's own sandbox cannot be set up within another. But a command
// the user approved to run outside it can carry them too, so they only say that it is worth trying: a
// second sandbox starts inside another only in the same mode, never in both (docs/RESEARCH.md).
const SANDBOX_VARS = ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED']
function insideSandbox(env) {
  if (!SANDBOX_VARS.some(v => env[v])) return false
  return ['read-only', 'workspace-write'].some(mode => spawnSync('codex', ['sandbox', '-c', `sandbox_mode="${mode}"`, '--', 'true'], { env, stdio: 'ignore', timeout: 20 * 1000 }).status !== 0)
}

export async function main(argv, { cwd = process.cwd(), out = s => process.stdout.write(s), err = s => process.stderr.write(s), adapters, env = process.env, stdin = () => readFileSync(0, 'utf8') } = {}) {
  const [command, ...rest] = argv
  if (command === CONTINUE) return continueRun(rest, { cwd, out, err, adapters })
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
  let detach = false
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
    else if (a === '--detach') detach = true
    else words.push(a)
  }
  if (!HARNESSES.includes(harness)) { err(`--harness must be one of ${HARNESSES.join(', ')}\n${USAGE}\n`); return 2 }
  // Node's timers fire at once for delays past 2^31-1 ms, so the limit stops there (about 24 days).
  if (!/^[1-9][0-9]*$/.test(timeout) || Number(timeout) > MAX_TIMEOUT_MINUTES) { err(`--agent-timeout must be a whole number of minutes from 1 to ${MAX_TIMEOUT_MINUTES} (got ${JSON.stringify(timeout)})\n${USAGE}\n`); return 2 }
  if (words.includes('-') && words.length > 1) { err('- reads the text and the areteloop flags from standard input, so nothing else may go with it on the command line\n'); return 2 }
  if (insideSandbox(env)) {
    err('areteloop cannot start inside a coding tool\'s sandbox: its agents need the network and a sandbox of their own. Nothing was started. Run this same command outside the sandbox (approve it when asked), or in a terminal.\n')
    return 2
  }
  // Outside it they are untrue, and the agents' own commands would inherit them.
  for (const v of SANDBOX_VARS) delete env[v]

  const input = words[0] === '-' ? parseUserArgs(PHASES[command], stdin()) : parseWords(PHASES[command], words)
  // Refused before a run exists; a resumed run's own mode is known only after.
  const root = mainRoot(cwd)
  if (command !== 'resume' && (input.flags.mode || (root && loadConfig(root).config.mode)) === 'pr') { err(NO_PR); return 2 }
  const args = prepare(input, cwd)
  if (args.mode === 'pr') { stop(args.runId, cwd); err(NO_PR); return 2 }
  for (const w of args.warnings || []) err(`warning: ${w}\n`)
  // One working tree: the runner has no isolated worktrees for parallel lanes.
  args.limits = Object.assign({}, args.limits, { maxParallel: 1 })
  // So that no report advises a mode the runner refuses.
  args.noPullRequest = true
  const stored = storeWorkflowArgs(args)
  const at = args.repo.root
  const how = { harness, model, timeout }
  err(`areteloop run ${args.runId} on ${harness}${model ? ` (${model})` : ''}${args.repo.runBranch ? `, branch ${args.repo.runBranch}` : ''}\n`)
  // The plan for each role; the workflow may still fall back to another model, which usage.jsonl records.
  err(`models: ${ROLES.map(role => { const c = resolveModel((args.models || {})[role], model); return `${role}=${c.model || 'harness default'} (${c.source})` }).join(', ')}\n`)
  if (stored.budget) err(`limits: ${stored.budget.limits.join(', ')}\n`)
  if (stored.estimate) err(`${stored.estimate}\n`)
  const awake = startKeepAwake(at, args.runId)
  if (awake) err(`${awake}\n`)
  if (!detach) {
    noteRunner(at, args.runId, { pid: process.pid, harness })
    return work(args, how, { cwd, out, err, adapters })
  }

  const log = runnerLog(at, args.runId)
  const fd = openSync(log, 'a')
  const child = spawn(process.execPath, [self, CONTINUE, args.runId, String(stored.args.areteloopArgs.attempt), harness, model, timeout], { cwd: at, env, detached: true, stdio: ['ignore', fd, fd] })
  closeSync(fd)
  let ended = ''
  child.on('error', e => { ended = e.message })
  child.on('exit', code => { ended = `it exited with ${code}` })
  // The runner records itself before its first agent call; from then on status and stop know it.
  const noted = () => { const m = readJSON(join(runDir(at, args.runId), 'runner.json')); return !!m && m.pid === child.pid }
  for (const end = Date.now() + START_WAIT_MS; !noted() && !ended && Date.now() < end;) await new Promise(r => setTimeout(r, 25))
  if (!noted()) {
    if (!ended) child.kill('SIGKILL')
    stop(args.runId, cwd)
    err(`areteloop: the runner did not start: ${ended || `nothing was heard from it in ${START_WAIT_MS / 1000} seconds`}. See ${log}\n`)
    return 1
  }
  child.unref()
  out(`Run ${args.runId} started and goes on in the background (process ${child.pid}).\nBranch: ${args.repo.runBranch || '(none yet)'}\nLog: ${log}\n`)
  return 0
}

// The detached half of --detach: it takes up exactly the attempt that was prepared for it.
const CONTINUE = 'continue-detached'
const START_WAIT_MS = 30 * 1000

async function continueRun([runId, attempt, harness, model, timeout], io) {
  const root = mainRoot(io.cwd)
  if (!root || !SAFE_ID.test(runId || '') || !HARNESSES.includes(harness)) { io.err(`${USAGE}\n`); return 2 }
  const stored = readJSON(join(runDir(root, runId), 'args.json'))
  const run = readJSON(join(runDir(root, runId), 'run.json'))
  if (!stored || !run || run.status !== 'running' || String(stored.attempt) !== attempt || run.history.length !== stored.attempt) {
    io.err(`Run ${runId} is no longer waiting for this runner; nothing was done.\n`)
    return 2
  }
  noteRunner(root, runId, { pid: process.pid, harness, log: runnerLog(root, runId) })
  return work(stored.args, { harness, model, timeout }, io)
}

async function work(args, { harness, model, timeout }, { cwd, out, err, adapters }) {
  const adapter = (adapters || await loadAdapters())[harness]
  const result = await runWorkflow(args, adapter, { model: model || undefined, log: m => err(`  ${m}\n`), timeoutMs: Number(timeout) * 60000 })
  out(`${status(args.runId, cwd)}\n`)
  return result && (result.status === 'ready' || result.status === 'shipped' || result.status === 'planned') ? 0 : 1
}

// The words of a command line as areteloop's argument text. A word with whitespace is the user's text,
// never a flag, so it goes through the parser as a placeholder and comes back exactly as given.
function parseWords(phase, words) {
  const texts = []
  const input = parseUserArgs(phase, words.map(w => (/\s/.test(w) ? `\0${texts.push(w) - 1}\0` : w)).join(' '))
  const restore = s => s.replace(/\0(\d+)\0/g, (_, i) => texts[i])
  if (input.requirement) input.requirement = restore(input.requirement)
  if (input.clarifications) input.clarifications = restore(input.clarifications)
  return input
}

async function loadAdapters() {
  const out = {}
  for (const h of HARNESSES) out[h] = await import(`./adapters/${h}.mjs`)
  return out
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self)) {
  main(process.argv.slice(2)).then(code => process.exit(code), e => {
    process.stderr.write(`areteloop: ${(e && e.message) || e}\n`)
    process.exit(e && e.constructor && e.constructor.name === 'UserError' ? 2 : 1)
  })
}
