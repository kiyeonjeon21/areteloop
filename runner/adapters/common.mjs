// Shared by the adapters: running a CLI, reading a JSON answer out of text, and the note every
// non-Claude agent gets about tool names.

import { spawn } from 'node:child_process'

// The default limit for one agent call: 4 hours.
export const DEFAULT_TIMEOUT_MS = 4 * 60 * 60 * 1000

// How long a process group gets to end after SIGTERM before SIGKILL.
export const KILL_GRACE_MS = 2000
// How long to wait for the pipes to close after SIGKILL before giving up on them.
const CLOSE_WAIT_MS = 500

// Runs a command to completion. Never throws: a failure to start is an exit code of -1.
// timedOut is true when the limit ended the process. The command runs in its own process group, so
// at the limit SIGTERM and then SIGKILL reach everything it started, and the result comes back
// within the grace and a short wait even when something still holds the pipes open.
export function runProcess(command, args, { cwd, input, env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let done = false
    let timedOut = false
    const timers = []
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    const killGroup = signal => { if (child.pid) try { process.kill(-child.pid, signal) } catch {} }
    const finish = (code, extra = '') => {
      if (done) return
      done = true
      for (const t of timers) clearTimeout(t)
      // Whatever the command started and left in its group goes with it.
      if (timedOut) killGroup('SIGKILL')
      resolve({ code, stdout, stderr: stderr + extra, timedOut })
    }
    timers.push(setTimeout(() => {
      timedOut = true
      killGroup('SIGTERM')
      timers.push(setTimeout(() => {
        killGroup('SIGKILL')
        timers.push(setTimeout(() => {
          for (const p of [child.stdout, child.stderr, child.stdin]) p.destroy()
          finish(-1)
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
