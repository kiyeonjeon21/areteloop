// OpenCode: `opencode run --format json`, one session per agent call.
// Verified with opencode 1.3.13 (docs/RESEARCH.md): the answer arrives as `text` parts and token counts
// on `step_finish` parts; there is no schema option, so the answer format is part of the prompt and the
// runner validates it. The process exits 0 even when the model call fails, so errors come from events.
// OpenCode has no OS sandbox: read-only roles use its `plan` agent, which denies edits, and the
// runner's before-and-after check is what enforces the rest.

import { runProcess, extractJson, TOOL_NOTE, schemaInstruction, timeoutError, DEFAULT_TIMEOUT_MS } from './common.mjs'

export const name = 'opencode'

export async function run({ role, instructions, prompt, schema, readOnly, cwd, model, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (!model) return { output: null, error: 'OpenCode needs a model: pass --harness-model provider/model', usage: emptyUsage(), text: '' }
  const message = [`# Your role: areteloop ${role}`, instructions, TOOL_NOTE, '', prompt, '', schemaInstruction(schema)].join('\n')
  const args = ['run', '--format', 'json', '--dir', cwd, '-m', model, '--agent', readOnly ? 'plan' : 'build', message]
  const r = await runProcess('opencode', args, { cwd, timeoutMs })
  // Whether an event names the model that answered is not verified (docs/RESEARCH.md), so the result
  // carries no model and the runner records it as unknown.
  const usage = emptyUsage()
  const texts = []
  let error = ''
  for (const line of r.stdout.split('\n')) {
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (e.type === 'text' && e.part && typeof e.part.text === 'string') texts.push(e.part.text)
    if (e.type === 'step_finish' && e.part && e.part.tokens) {
      const t = e.part.tokens
      usage.turns++
      usage.input += t.input || 0
      usage.output += (t.output || 0) + (t.reasoning || 0)
      if (t.cache) { usage.cacheRead += t.cache.read || 0; usage.cacheWrite += t.cache.write || 0 }
    }
    if (e.type === 'error') error = String((e.error && e.error.data && e.error.data.message) || (e.error && e.error.name) || 'opencode reported an error')
  }
  const text = texts.length ? texts[texts.length - 1] : ''
  if (r.timedOut) return { output: null, error: timeoutError('opencode', timeoutMs), usage, text, timedOut: true }
  const output = extractJson(text)
  if (!output && !error) error = r.code !== 0 ? `opencode exited ${r.code}` : 'opencode returned no JSON answer'
  return { output, error: output ? '' : error, usage, text }
}

function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 }
}
