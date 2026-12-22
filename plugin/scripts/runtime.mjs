// The parts of Claude Code's workflow runtime areteloop relies on, for running its workflow scripts
// outside Claude Code: by the standalone runner (plugin/runner/) and by the tests. A workflow script is plain
// JavaScript whose body runs with agent, parallel, pipeline, phase, log, args, budget and workflow in
// scope; validate() checks a structured output against the subset of JSON Schema the scripts use.

import { readFileSync } from 'node:fs'

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

export function loadWorkflow(path) {
  const source = readFileSync(path, 'utf8')
  if (!source.startsWith('export const meta = {')) throw new Error('meta must be the first statement')
  return new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow',
    source.replace(/^export const meta/, 'const meta'))
}

export function validate(schema, value, path = '$') {
  const errors = []
  const check = (s, v, p) => {
    if (s.const !== undefined && JSON.stringify(v) !== JSON.stringify(s.const)) errors.push(`${p}: expected const ${JSON.stringify(s.const)}`)
    if (s.enum && !s.enum.includes(v)) errors.push(`${p}: ${JSON.stringify(v)} not in enum`)
    switch (s.type) {
      case 'object':
        if (!v || typeof v !== 'object' || Array.isArray(v)) { errors.push(`${p}: expected object`); return }
        for (const k of s.required || []) if (!(k in v)) errors.push(`${p}.${k}: required`)
        for (const [k, sub] of Object.entries(s.properties || {})) if (k in v) check(sub, v[k], `${p}.${k}`)
        break
      case 'array':
        if (!Array.isArray(v)) { errors.push(`${p}: expected array`); return }
        v.forEach((x, i) => check(s.items || {}, x, `${p}[${i}]`))
        break
      case 'string':
        if (typeof v !== 'string') errors.push(`${p}: expected string`)
        else if (s.pattern && !new RegExp(s.pattern).test(v)) errors.push(`${p}: ${JSON.stringify(v)} does not match ${s.pattern}`)
        break
      case 'boolean': if (typeof v !== 'boolean') errors.push(`${p}: expected boolean`); break
      case 'integer': if (!Number.isInteger(v)) errors.push(`${p}: expected integer`); break
      case 'number': if (typeof v !== 'number') errors.push(`${p}: expected number`); break
    }
  }
  check(schema, value, path)
  return errors
}
