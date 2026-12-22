// Claude Code in print mode: `claude -p --output-format json`, one session per agent call.
// The role's instructions go in as an appended system prompt. Read-only roles get no edit tools, and
// the runner validates the answer, because print mode has no schema option.
// This adapter exists to compare the runner with the plugin, which drives the same agents through
// Claude Code's own workflow runtime and hooks; the plugin remains the way to use areteloop in Claude Code.

import { runProcess, extractJson, schemaInstruction, timeoutError, DEFAULT_TIMEOUT_MS } from './common.mjs'

export const name = 'claude'

export async function run({ role, instructions, prompt, schema, readOnly, cwd, model, scratch, readDirs = [], timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const tools = readOnly ? ['Bash', 'Read', 'Glob', 'Grep'] : ['Bash', 'Read', 'Glob', 'Grep', 'Edit', 'Write']
  // Claude Code adds an AI co-author trailer to commits by default; areteloop does not allow one unless
  // configured (allowCoAuthorTrailer), and the runner stops a run that has one.
  const args = ['-p', '--output-format', 'json', '--settings', JSON.stringify({ includeCoAuthoredBy: false, attribution: { commit: '', pr: '' } }), '--append-system-prompt', `You are the areteloop ${role}.\n${instructions}`, '--allowedTools', ...tools]
  if (readOnly) args.push('--disallowedTools', 'Edit', 'Write', 'NotebookEdit')
  else args.push('--permission-mode', 'acceptEdits')
  if (scratch) args.push('--add-dir', scratch)
  // The run's other repositories, which Claude Code would otherwise not let the agent read.
  for (const d of readDirs) args.push('--add-dir', d)
  if (model) args.push('--model', model)
  const r = await runProcess('claude', args, { cwd, input: `${prompt}\n\n${schemaInstruction(schema)}`, timeoutMs })
  let res = null
  try { res = JSON.parse(r.stdout) } catch {}
  const u = (res && res.usage) || {}
  const usage = { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0, turns: (res && res.num_turns) || 0 }
  const text = res && typeof res.result === 'string' ? res.result : ''
  const output = extractJson(text)
  // The models the session used: modelUsage is keyed by the real model ID (docs/RESEARCH.md), one key
  // per model, so a session that also ran a helper model names both.
  const mu = res && res.modelUsage
  const ids = mu && typeof mu === 'object' && !Array.isArray(mu) ? Object.keys(mu) : []
  const used = ids.length > 0 ? { model: ids.join(',') } : {}
  if (r.timedOut) return { output: null, error: timeoutError('claude', timeoutMs), usage, text, timedOut: true, ...used }
  const error = output ? '' : res && res.is_error ? `claude reported an error: ${text.slice(0, 300)}` : r.code !== 0 ? `claude exited ${r.code}: ${r.stderr.trim().slice(-300)}` : 'claude returned no JSON answer'
  return { output, error, usage, text, ...used }
}
