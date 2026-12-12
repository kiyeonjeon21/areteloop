// Shared by the adapters: running a CLI, reading a JSON answer out of text, and the note every
// non-Claude agent gets about tool names.

import { spawn } from 'node:child_process'

// The default limit for one agent call: 4 hours.
export const DEFAULT_TIMEOUT_MS = 4 * 60 * 60 * 1000

// Runs a command to completion. Never throws: a failure to start is an exit code of -1.
// timedOut is true when the limit ended the process.
export function runProcess(command, args, { cwd, input, env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let done = false
    let timedOut = false
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = setTimeout(() => { if (!done) { timedOut = true; child.kill('SIGTERM') } }, timeoutMs)
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', e => { if (done) return; done = true; clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + String(e.message), timedOut }) })
    child.on('close', code => { if (done) return; done = true; clearTimeout(timer); resolve({ code: code === null ? -1 : code, stdout, stderr, timedOut }) })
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
