// OpenAI Codex CLI: `codex exec`, one ephemeral session per agent call.
// Verified with codex-cli 0.169.0 (docs/RESEARCH.md): --output-schema enforces the answer, in OpenAI's
// strict mode, so every object needs additionalProperties false and every property required; optional
// properties become nullable here and the nulls are dropped before areteloop validates the answer.

import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runProcess, TOOL_NOTE, timeoutError, DEFAULT_TIMEOUT_MS } from './common.mjs'
import { git } from '../../plugin/scripts/lib.mjs'

export const name = 'codex'

// Codex's sandbox modes per role (docs/RESEARCH.md): workspace-write keeps .git read-only, so only the
// roles that commit get the git directory as a writable root. The tester and judge run the project's
// checks and the app, which write output, so they get the workspace too; the runner's before-and-after
// check stops them if they change tracked files or git state.
const COMMITS = ['builder', 'simplifier']
const RUNS_THINGS = ['tester', 'judge']

export async function run({ role, instructions, prompt, schema, readOnly, cwd, model, scratch, writableDirs = [], timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const dir = mkdtempSync(join(tmpdir(), 'areteloop-codex-'))
  try {
    const schemaFile = join(dir, 'schema.json')
    const lastFile = join(dir, 'last.txt')
    writeFileSync(schemaFile, JSON.stringify(strictSchema(schema)))
    const writes = COMMITS.includes(role) || RUNS_THINGS.includes(role) || !readOnly
    const args = ['exec', '-C', cwd, '-s', writes ? 'workspace-write' : 'read-only', '--output-schema', schemaFile, '-o', lastFile, '--json', '--ephemeral', '--skip-git-repo-check', '-c', 'approval_policy="never"']
    // Builders install dependencies, testers and the judge start local servers; the others get no network.
    if (writes) args.push('-c', 'sandbox_workspace_write.network_access=true')
    if (writes && scratch) args.push('--add-dir', scratch)
    // A tester or judge running a check across repositories may write its output in the other
    // writable ones (never their .git). Codex reads every directory in any mode, so reading needs nothing.
    if (writes) for (const d of writableDirs) args.push('--add-dir', d)
    if (COMMITS.includes(role)) {
      const gitDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd, { allowFail: true })
      if (gitDir) args.push('--add-dir', gitDir)
    }
    if (model) args.push('-m', model)
    args.push('-')
    const input = [`# Your role: areteloop ${role}`, instructions, TOOL_NOTE, '', prompt].join('\n')
    const r = await runProcess('codex', args, { cwd, input, timeoutMs })
    // No event names the model that answered (codex-cli 0.177.3, docs/RESEARCH.md), so the result
    // carries no model and the runner records it as unknown.
    const events = r.stdout.split('\n').map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 }
    let error = ''
    for (const e of events) {
      if (e.type === 'turn.completed' && e.usage) {
        const u = e.usage
        usage.turns++
        usage.cacheRead += u.cached_input_tokens || 0
        usage.input += Math.max(0, (u.input_tokens || 0) - (u.cached_input_tokens || 0))
        usage.cacheWrite += u.cache_write_input_tokens || 0
        usage.output += u.output_tokens || 0
      }
      if (e.type === 'turn.failed' || e.type === 'error') error = String((e.error && e.error.message) || e.message || 'codex reported an error')
    }
    let text = ''
    try { text = readFileSync(lastFile, 'utf8') } catch {}
    if (r.timedOut) return { output: null, error: timeoutError('codex', timeoutMs), usage, text, timedOut: true }
    let output = null
    try { output = dropNulls(JSON.parse(text), schema) } catch {}
    if (!output && !error) error = r.code !== 0 ? `codex exited ${r.code}: ${r.stderr.trim().split('\n').slice(-3).join(' ')}` : 'codex returned no JSON answer'
    return { output, error: output ? '' : error, usage, text }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// The strict form of a schema: every object closed and every property required, optional ones nullable.
export function strictSchema(s) {
  if (!s || typeof s !== 'object') return s
  const out = { ...s }
  if (s.type === 'object' || s.properties) {
    const required = new Set(s.required || [])
    out.type = 'object'
    out.additionalProperties = false
    out.properties = {}
    for (const [k, sub] of Object.entries(s.properties || {})) out.properties[k] = required.has(k) ? strictSchema(sub) : nullable(strictSchema(sub))
    out.required = Object.keys(out.properties)
  }
  if (s.type === 'array' && s.items) out.items = strictSchema(s.items)
  return out
}

function nullable(s) {
  if (typeof s.type === 'string' && ['string', 'integer', 'number', 'boolean'].includes(s.type) && s.const === undefined) {
    const n = { ...s, type: [s.type, 'null'] }
    if (Array.isArray(s.enum)) n.enum = [...s.enum, null]
    return n
  }
  return { anyOf: [s, { type: 'null' }] }
}

// Removes the nulls that stand for "not given" in optional properties.
export function dropNulls(value, s) {
  if (!s || typeof s !== 'object' || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return s.items ? value.map(v => dropNulls(v, s.items)) : value
  const required = new Set(s.required || [])
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    const sub = s.properties && s.properties[k]
    if (v === null && !required.has(k)) continue
    out[k] = sub ? dropNulls(v, sub) : v
  }
  return out
}
