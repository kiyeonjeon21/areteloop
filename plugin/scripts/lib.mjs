// Shared helpers for areteloop scripts. Node.js built-ins only.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, readdirSync, statSync, renameSync, realpathSync } from 'node:fs'
import { join, dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/
export const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._\-[\]]{0,80}$/
export const ROLES = ['definer', 'planner', 'builder', 'tester', 'reviewer', 'simplifier', 'judge', 'shipper', 'roadmapper', 'scoper']
export const PATHS = ['auto', 'light', 'full']
export const MODES = ['plan', 'local', 'pr']
export const LIMIT_RANGES = { maxIterations: [1, 20], maxStalled: [1, 10], maxAgents: [5, 500], maxParallel: [1, 8], maxMilestones: [1, 20], maxMinutes: [1, 2880], maxTokens: [1000, 1000000000] }
// Paths areteloop itself creates in the working tree; they never count as user changes.
// areteloop's own directories inside a project: agent worktrees, and each run's scratch directory.
// Both are listed in .git/info/exclude, so they never show up as changes.
export const OWN_PATHS = ['.claude/worktrees/', '.claude/scratch/']

// Whether a module is the script node was started with. Both paths are resolved first: when the
// plugin is reached through a symbolic link (for example /var -> /private/var on macOS, or a
// linked ~/.claude), process.argv[1] keeps the link while import.meta.url is the real path, and
// a plain comparison would silently skip the hook and the guard.
export function isEntry(moduleUrl) {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}

export function git(args, cwd, { allowFail = false, trim = true } = {}) {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 })
    return trim ? out.trim() : out
  } catch (e) {
    if (allowFail) return null
    const msg = (e.stderr || e.message || '').toString().trim()
    throw new Error(`git ${args.join(' ')} failed: ${msg}`)
  }
}

export function commandOk(cmd, args, cwd) {
  try {
    execFileSync(cmd, args, { cwd, stdio: 'ignore', timeout: 15000 })
    return true
  } catch {
    return false
  }
}

// The main repository root, also when cwd is inside a linked worktree.
export function mainRoot(cwd) {
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd, { allowFail: true })
  if (!common) return null
  if (common.endsWith('/.git')) return dirname(common)
  return git(['rev-parse', '--show-toplevel'], cwd, { allowFail: true })
}

export function dirtyFiles(root) {
  // Porcelain lines start with a two-column status, so the output must not be trimmed.
  const out = git(['status', '--porcelain', '--untracked-files=all'], root, { trim: false })
  return out
    .split('\n')
    .filter(Boolean)
    .map(l => l.slice(3))
    .filter(p => !OWN_PATHS.some(own => p.replace(/^"|"$/g, '').startsWith(own)))
}

// Run state lives in the repository's git directory, shared by all worktrees. It is never
// part of the working tree, so it cannot be committed and does not show up as a file change.
const stateDirs = new Map()
export function stateDir(root) {
  if (!stateDirs.has(root)) {
    const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root)
    stateDirs.set(root, join(common, 'areteloop'))
  }
  return stateDirs.get(root)
}

export function runsDir(root) {
  return join(stateDir(root), 'runs')
}

export function currentFile(root) {
  return join(stateDir(root), 'current')
}

export function readCurrent(root) {
  const p = currentFile(root)
  if (!existsSync(p)) return null
  const id = readFileSync(p, 'utf8').trim()
  return SAFE_ID.test(id) ? id : null
}

export function runDir(root, runId) {
  if (!SAFE_ID.test(runId)) throw new Error(`unsafe run id: ${runId}`)
  return join(runsDir(root), runId)
}

export function readJSON(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJSON(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
  renameSync(tmp, path)
}

export function appendJSONL(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, JSON.stringify(value) + '\n')
}

export function readJSONL(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean)
}

export function listRuns(root) {
  const dir = runsDir(root)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(id => SAFE_ID.test(id) && existsSync(join(dir, id, 'run.json')))
    .map(id => ({ id, mtime: statSync(join(dir, id, 'run.json')).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .map(r => r.id)
}

// Make sure areteloop's own files never show up as changes, without touching .gitignore.
export function ensureExcluded(root) {
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root)
  const file = join(common, 'info', 'exclude')
  const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const missing = OWN_PATHS.filter(p => !current.split('\n').includes(p))
  if (!missing.length) return
  mkdirSync(dirname(file), { recursive: true })
  const prefix = current && !current.endsWith('\n') ? '\n' : ''
  appendFileSync(file, `${prefix}# areteloop's own directories\n${missing.join('\n')}\n`)
}

// ---------------------------------------------------------------------------
// Secret redaction for everything written to run state
// ---------------------------------------------------------------------------

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]'],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
  [/\bnpm_[A-Za-z0-9]{30,}/g, '[REDACTED]'],
  [/\bhf_[A-Za-z0-9]{30,}/g, '[REDACTED]'],
  [/(\bBasic\s+)[A-Za-z0-9+/=]{12,}/g, '$1[REDACTED]'],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, '[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]'],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '[REDACTED]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED JWT]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[REDACTED]'],
  [/(\b[A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?)[^\s"',;}]{6,}/gi, '$1[REDACTED]'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, '$1[REDACTED]@'],
]

export function redact(value) {
  if (typeof value === 'string') {
    let s = value
    for (const [re, rep] of SECRET_PATTERNS) s = s.replace(re, rep)
    return s
  }
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = redact(v)
    return out
  }
  return value
}

// ---------------------------------------------------------------------------
// Configuration: user file < project file < command-line flags
// ---------------------------------------------------------------------------

export function configPaths(root) {
  const base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  return [join(base, 'areteloop.json'), join(root, '.claude', 'areteloop.json')]
}

export function validateConfig(c, source) {
  const errors = []
  if (!c || typeof c !== 'object' || Array.isArray(c)) return [`${source}: must be a JSON object`]
  for (const k of Object.keys(c)) if (!['mode', 'limits', 'models', 'allowCoAuthorTrailer', 'path', 'notifyCommand', 'keepAwake'].includes(k)) errors.push(`${source}: unknown key "${k}"`)
  if (c.notifyCommand !== undefined && (typeof c.notifyCommand !== 'string' || !c.notifyCommand.trim() || c.notifyCommand.length > 1000)) errors.push(`${source}: notifyCommand must be a non-empty command of at most 1000 characters`)
  if (c.path !== undefined && !PATHS.includes(c.path)) errors.push(`${source}: path must be one of ${PATHS.join(', ')}`)
  if (c.allowCoAuthorTrailer !== undefined && typeof c.allowCoAuthorTrailer !== 'boolean') errors.push(`${source}: allowCoAuthorTrailer must be true or false`)
  if (c.keepAwake !== undefined && typeof c.keepAwake !== 'boolean') errors.push(`${source}: keepAwake must be true or false`)
  if (c.mode !== undefined && !MODES.includes(c.mode)) errors.push(`${source}: mode must be one of ${MODES.join(', ')}`)
  if (c.limits !== undefined) {
    for (const [k, v] of Object.entries(c.limits || {})) {
      const r = LIMIT_RANGES[k]
      if (!r) errors.push(`${source}: unknown limit "${k}"`)
      else if (!Number.isInteger(v) || v < r[0] || v > r[1]) errors.push(`${source}: limits.${k} must be an integer from ${r[0]} to ${r[1]}`)
    }
  }
  if (c.models !== undefined) {
    for (const [k, v] of Object.entries(c.models || {})) {
      if (!ROLES.includes(k)) errors.push(`${source}: unknown role "${k}" in models`)
      else if (typeof v !== 'string' || !SAFE_MODEL.test(v)) errors.push(`${source}: models.${k} is not a valid model name`)
    }
  }
  return errors
}

export function loadConfig(root, flags = {}) {
  const merged = { mode: 'local', path: 'auto', limits: {}, models: {}, allowCoAuthorTrailer: false, notifyCommand: '', keepAwake: true }
  const errors = []
  const warnings = []
  const sources = []
  const [userPath] = configPaths(root)
  for (const path of configPaths(root)) {
    if (!existsSync(path)) continue
    const c = readJSON(path)
    const errs = c === null ? [`${path}: not valid JSON`] : validateConfig(c, path)
    if (errs.length) { errors.push(...errs); continue }
    sources.push(path)
    // A command to run is taken only from the user's own configuration: a repository could
    // otherwise make anyone who runs areteloop in it execute its command.
    if (c.notifyCommand !== undefined) {
      if (path === userPath) merged.notifyCommand = c.notifyCommand
      else warnings.push(`${path}: notifyCommand is ignored here; it is read only from your own ${userPath}`)
    }
    if (c.mode) merged.mode = c.mode
    if (c.path) merged.path = c.path
    if (typeof c.allowCoAuthorTrailer === 'boolean') merged.allowCoAuthorTrailer = c.allowCoAuthorTrailer
    if (typeof c.keepAwake === 'boolean') merged.keepAwake = c.keepAwake
    Object.assign(merged.limits, c.limits || {})
    Object.assign(merged.models, c.models || {})
  }
  const errs = validateConfig(flags, 'flags')
  if (errs.length) errors.push(...errs)
  else {
    if (flags.mode) merged.mode = flags.mode
    if (flags.path) merged.path = flags.path
    Object.assign(merged.limits, flags.limits || {})
    Object.assign(merged.models, flags.models || {})
  }
  return { config: merged, errors, warnings, sources }
}

// ---------------------------------------------------------------------------
// Agent transcripts
// ---------------------------------------------------------------------------

// What an agent used, from its transcript. The transcript's format is not a documented interface
// (docs/RESEARCH.md), so everything here is defensive: a line or field that does not look as
// expected is skipped, and a transcript without a run stamp yields nothing.
// - The run comes from the stamp every areteloop prompt starts with ("areteloop run <id>, phase ...").
// - An API response is written as several lines with the same message id: each id counts once.
// - A Bash call's time runs from its tool_use line to the tool_result line that answers it.
const STAMP = /areteloop run ([A-Za-z0-9_-]+), phase ([a-z]+)(?:, iteration (\d+))?(?:, milestone ([A-Za-z0-9_-]+))?/
export const MAX_TRANSCRIPT_BYTES = 200 * 1024 * 1024

export function summarizeTranscript(text) {
  const messages = new Map()
  const bash = new Map()
  const commands = []
  let stamp = null
  let first = null
  let last = null
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (!e || typeof e !== 'object') continue
    const at = typeof e.timestamp === 'string' && Number.isFinite(Date.parse(e.timestamp)) ? e.timestamp : null
    if (at) { if (!first || at < first) first = at; if (!last || at > last) last = at }
    const m = e.message && typeof e.message === 'object' ? e.message : null
    if (!m) continue
    const blocks = Array.isArray(m.content) ? m.content : []
    if (e.type === 'user' && !stamp) {
      const text = typeof m.content === 'string' ? m.content : blocks.filter(b => b && b.type === 'text').map(b => b.text).join('\n')
      const s = STAMP.exec(text || '')
      if (s) stamp = { runId: s[1], phase: s[2], iteration: s[3] === undefined ? null : Number(s[3]), milestone: s[4] || null }
    }
    if (e.type === 'assistant' && typeof m.id === 'string' && m.usage && typeof m.usage === 'object') {
      const prev = messages.get(m.id) || {}
      const u = m.usage
      const n = k => (Number.isInteger(u[k]) && u[k] >= 0 ? u[k] : 0)
      messages.set(m.id, {
        input: Math.max(prev.input || 0, n('input_tokens')),
        output: Math.max(prev.output || 0, n('output_tokens')),
        cacheRead: Math.max(prev.cacheRead || 0, n('cache_read_input_tokens')),
        cacheWrite: Math.max(prev.cacheWrite || 0, n('cache_creation_input_tokens')),
      })
    }
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue
      if (e.type === 'assistant' && b.type === 'tool_use' && b.name === 'Bash' && typeof b.id === 'string' && at && !bash.has(b.id) && b.input && typeof b.input.command === 'string') {
        bash.set(b.id, { command: b.input.command, at })
      }
      if (e.type === 'user' && b.type === 'tool_result' && bash.has(b.tool_use_id) && at) {
        const call = bash.get(b.tool_use_id)
        bash.delete(b.tool_use_id)
        commands.push({ command: call.command.trim().slice(0, 300), seconds: Math.max(0, Math.round((Date.parse(at) - Date.parse(call.at)) / 1000)) })
      }
    }
  }
  if (!stamp || !SAFE_ID.test(stamp.runId)) return null
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const v of messages.values()) for (const k of Object.keys(tokens)) tokens[k] += v[k]
  return { ...stamp, startedAt: first, endedAt: last, turns: messages.size, tokens, commands }
}

// ---------------------------------------------------------------------------
// The run's scratch directory
// ---------------------------------------------------------------------------

// The scratch path recorded in run.json, only when it has the shape state.mjs gives it: an absolute
// path whose last part is areteloop-<run id>. Anything else is treated as no scratch directory.
export function scratchOf(run) {
  const p = run && run.scratch
  if (typeof p !== 'string' || !p.startsWith('/') || !SAFE_ID.test(String(run.runId))) return null
  const parts = p.split('/')
  if (parts.includes('..') || parts[parts.length - 1] !== `areteloop-${run.runId}` || parts.length < 3) return null
  return p
}

// Whether a path, resolved from cwd without following links, is inside dir.
export function isInside(path, dir, cwd) {
  if (!dir || typeof path !== 'string' || !path) return false
  const full = resolvePath(cwd || '/', path)
  return full === dir || full.startsWith(dir + '/')
}
