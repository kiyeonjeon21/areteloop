// Shared by the adapters: running a CLI, reading a JSON answer out of text, and the note every
// non-Claude agent gets about tool names.

import { spawn } from 'node:child_process'
import { constants } from 'node:os'

// The default limit for one agent call: 4 hours.
export const DEFAULT_TIMEOUT_MS = 4 * 60 * 60 * 1000

// How long a process group gets to end after SIGTERM before SIGKILL.
export const KILL_GRACE_MS = 2000
// How long to wait for the pipes to close after SIGKILL before giving up on them.
export const CLOSE_WAIT_MS = 500

// Each agent runs in its own process group, so a Ctrl-C at the terminal reaches only the runner. While
// any call runs, the runner catches these signals and ends every live group before it exits itself.
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']
// The function that signals each live group.
const liveGroups = new Set()
let stopping = false

function track(killGroup) {
  liveGroups.add(killGroup)
  if (liveGroups.size === 1) for (const s of STOP_SIGNALS) process.on(s, stopAll)
}

// Once the runner is stopping, the handlers stay until it exits: without them a second Ctrl-C would
// end the runner on the spot, before the SIGKILL reaches what is left of the groups.
function untrack(killGroup) {
  if (!liveGroups.delete(killGroup) || liveGroups.size > 0 || stopping) return
  for (const s of STOP_SIGNALS) process.off(s, stopAll)
}

// SIGTERM to every live group, SIGKILL after the grace to whatever is left of them, then the exit code
// a shell gives a process the signal ended. A group whose command already exited can still hold
// processes it started, so every group seen at the signal gets both.
function stopAll(signal) {
  stopping = true
  const groups = [...liveGroups]
  for (const kill of groups) kill('SIGTERM')
  setTimeout(() => {
    for (const kill of groups) kill('SIGKILL')
    process.exit(128 + constants.signals[signal])
  }, KILL_GRACE_MS)
}

// Runs a command to completion. Never throws: a failure to start is an exit code of -1.
// timedOut is true when the limit ended the process. The command runs in its own process group, so
// at the limit SIGTERM and then SIGKILL reach everything it started, and the result comes back
// within the grace and a short wait even when something still holds the pipes open. Once the runner
// is stopping on a signal, no call starts or reports back: the process is about to exit, and an agent
// the signal ended must not read as an agent failure.
export function runProcess(command, args, { cwd, input, env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    if (stopping) return
    let stdout = ''
    let stderr = ''
    let done = false
    let timedOut = false
    const timers = []
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    const killGroup = signal => { if (child.pid) try { process.kill(-child.pid, signal) } catch {} }
    track(killGroup)
    const finish = (code, extra = '') => {
      if (done) return
      done = true
      for (const t of timers) clearTimeout(t)
      // Whatever the command started and left in its group goes with it.
      if (timedOut) killGroup('SIGKILL')
      untrack(killGroup)
      if (stopping) return
      resolve({ code, stdout, stderr: stderr + extra, timedOut })
    }
    timers.push(setTimeout(() => {
      timedOut = true
      killGroup('SIGTERM')
      timers.push(setTimeout(() => {
        killGroup('SIGKILL')
        timers.push(setTimeout(() => {
          // Closing them ends the call: 'close' comes once the process has exited and its pipes are shut.
          for (const p of [child.stdout, child.stderr, child.stdin]) p.destroy()
        }, CLOSE_WAIT_MS))
      }, KILL_GRACE_MS))
    }, timeoutMs))
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', e => finish(-1, String(e.message)))
    child.on('close', code => finish(code === null ? -1 : code))
    child.stdin.on('error', () => {})
    child.stdin.end(input || '')
  })
}

// The JSON object in a model's text answer: the whole text, a fenced block, or the outermost braces.
export function extractJson(text) {
  const t = String(text || '').trim()
  const tries = [t]
  const fence = /```(?:json)?\s*\n([\s\S]*?)\n```/g
  let m
  while ((m = fence.exec(t))) tries.push(m[1])
  const first = t.indexOf('{')
  const last = t.lastIndexOf('}')
  if (first >= 0 && last > first) tries.push(t.slice(first, last + 1))
  for (const x of tries) {
    try {
      const v = JSON.parse(x)
      if (v && typeof v === 'object' && !Array.isArray(v)) return v
    } catch {}
  }
  return null
}

// areteloop's role instructions name Claude Code's tools (Bash, Read, TaskStop). Other tools have their
// own; the rules about what to do and not do stay the same.
export const TOOL_NOTE = 'These instructions were written for Claude Code and name its tools (Bash, Read, Glob, Grep, Edit, Write, TaskStop). Use your own equivalent tools; every rule about what you may and may not do applies unchanged.'

// The answer format, for tools that cannot enforce a schema themselves.
export function schemaInstruction(schema) {
  return `When you are done, reply with only one JSON object that matches this JSON Schema, and no other text:\n${JSON.stringify(schema)}`
}

// The error an adapter reports for a call its time limit ended.
export function timeoutError(tool, timeoutMs) {
  return `${tool} timed out after ${Math.round(timeoutMs / 60000)} minutes`
}
