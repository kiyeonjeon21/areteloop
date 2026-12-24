// Shared helpers for areteloop scripts. Node.js built-ins only.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, readdirSync, statSync, renameSync, realpathSync } from 'node:fs'
import { join, dirname, basename, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/
export const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._\-[\]]{0,80}$/
// Documentation, for deciding that a slow check's last result still holds (#125): Markdown,
// reStructuredText and AsciiDoc outside test and fixture directories. Not .txt (requirements.txt,
// CMakeLists.txt) and not .mdx, which can hold code.
export function onlyDocs(files) {
  return files.every(f => /\.(md|rst|adoc)$/i.test(f) && !/(^|\/)(tests?|__tests__|specs?|fixtures?|e2e|snapshots?|__snapshots__)\//i.test(f))
}

export const ROLES = ['definer', 'planner', 'builder', 'tester', 'reviewer', 'simplifier', 'judge', 'shipper', 'roadmapper', 'scoper']
export const PATHS = ['auto', 'light', 'full']
export const MODES = ['plan', 'local', 'pr']
export const LIMIT_RANGES = { maxIterations: [1, 20], maxStalled: [1, 10], maxAgents: [5, 500], maxParallel: [1, 8], maxMilestones: [1, 20], maxMinutes: [1, 2880], maxTokens: [1000, 1000000000], maxWorkTokens: [1000, 1000000000000], maxTotalTokens: [1000, 1000000000000] }
// Paths areteloop itself creates in the working tree; they never count as user changes.
// areteloop's own directories inside a project: agent worktrees, and each run's scratch directory.
// Both are listed in .git/info/exclude, so they never show up as changes.
export const OWN_PATHS = ['.claude/worktrees/', '.claude/scratch/', '.claude/areteloop.local.json']
// This machine's own configuration: paths to other repositories and the access granted to them.
export const LOCAL_CONFIG = '.claude/areteloop.local.json'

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

export function git(args, cwd, { allowFail = false, trim = true, maxBuffer } = {}) {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, ...(maxBuffer ? { maxBuffer } : {}) })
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

// How a repository the run must not change looks: its HEAD, the files git shows as changed, and a
// digest of the changes themselves (git status, the diff of tracked files from HEAD, and the content
// of up to 200 untracked files), so the hook notices when an agent's command changed it. null when
// git cannot read it.
export function repoSnapshot(root) {
  const status = git(['status', '--porcelain', '--untracked-files=all'], root, { allowFail: true, trim: false })
  if (status === null) return null
  const head = git(['rev-parse', '--verify', '-q', 'HEAD'], root, { allowFail: true }) || ''
  const hash = createHash('sha256').update(head).update('\0').update(status).update('\0')
  hash.update(git(['diff', '--no-ext-diff', '--binary', 'HEAD'], root, { allowFail: true, trim: false }) || '')
  const lines = status.split('\n').filter(Boolean)
  for (const l of lines.filter(x => x.startsWith('?? ')).slice(0, 200)) {
    try { hash.update('\0').update(readFileSync(join(root, l.slice(3).replace(/^"|"$/g, '')))) } catch {}
  }
  return { head, files: lines.map(l => l.slice(3)).slice(0, 50), digest: hash.digest('hex').slice(0, 20) }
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

// The digest workflows give the text they record in pieces (loop.js recordPieces).
export function digest(text) {
  let a = 0x811c9dc5
  let b = 0x1b873593
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193)
    b = Math.imul(b ^ text.charCodeAt(i), 0x5bd1e995) ^ (b >>> 15)
  }
  return [a, b].map(n => (n >>> 0).toString(16).padStart(8, '0')).join('')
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
// Configuration: user file < project file < local file < command-line flags
// ---------------------------------------------------------------------------

export function configPaths(root) {
  const base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  return [join(base, 'areteloop.json'), join(root, '.claude', 'areteloop.json'), join(root, LOCAL_CONFIG)]
}

export const ACCESS = ['read-only', 'read-write']
export const VISIBILITY = ['public', 'private', 'internal', 'unknown']
export const REPO_ID = /^[a-z][a-z0-9-]{0,39}$/

function validateMultiRepo(m, source) {
  const errors = []
  if (!m || typeof m !== 'object' || Array.isArray(m)) return [`${source}: multiRepo must be an object`]
  for (const k of Object.keys(m)) if (!['primary', 'repositories', 'dependencies', 'confidentialTerms'].includes(k)) errors.push(`${source}: unknown key "multiRepo.${k}"`)
  if (m.confidentialTerms !== undefined && !(Array.isArray(m.confidentialTerms) && m.confidentialTerms.length <= 100 && m.confidentialTerms.every(t => typeof t === 'string' && t.trim().length >= 3 && t.length <= 200 && !t.includes('\n')))) {
    errors.push(`${source}: multiRepo.confidentialTerms must be a list of up to 100 words or phrases, each 3 to 200 characters on one line`)
  }
  if (m.primary !== undefined && (typeof m.primary !== 'string' || !REPO_ID.test(m.primary))) errors.push(`${source}: multiRepo.primary must be a repository id`)
  if (m.repositories !== undefined && !Array.isArray(m.repositories)) errors.push(`${source}: multiRepo.repositories must be a list`)
  const ids = new Set()
  for (const [i, r] of (Array.isArray(m.repositories) ? m.repositories : []).entries()) {
    const at = `${source}: multiRepo.repositories[${i}]`
    if (!r || typeof r !== 'object' || Array.isArray(r)) { errors.push(`${at} must be an object`); continue }
    for (const k of Object.keys(r)) if (!['id', 'path', 'access', 'visibility'].includes(k)) errors.push(`${at}: unknown key "${k}"`)
    if (typeof r.id !== 'string' || !REPO_ID.test(r.id)) errors.push(`${at}: id must be lowercase letters, digits and hyphens, starting with a letter`)
    else if (ids.has(r.id)) errors.push(`${at}: the id "${r.id}" is listed twice`)
    else ids.add(r.id)
    if (r.path !== undefined && (typeof r.path !== 'string' || !r.path.trim() || r.path.length > 4096 || r.path.includes('\0'))) errors.push(`${at}: path must be a non-empty path`)
    if (r.access !== undefined && !ACCESS.includes(r.access)) errors.push(`${at}: access must be one of ${ACCESS.join(', ')}`)
    if (r.visibility !== undefined && !VISIBILITY.includes(r.visibility)) errors.push(`${at}: visibility must be one of ${VISIBILITY.join(', ')}`)
  }
  if (m.dependencies !== undefined && !Array.isArray(m.dependencies)) errors.push(`${source}: multiRepo.dependencies must be a list`)
  for (const [i, d] of (Array.isArray(m.dependencies) ? m.dependencies : []).entries()) {
    const at = `${source}: multiRepo.dependencies[${i}]`
    if (!d || typeof d !== 'object' || Array.isArray(d)) { errors.push(`${at} must be an object`); continue }
    for (const k of Object.keys(d)) if (!['consumer', 'provider'].includes(k)) errors.push(`${at}: unknown key "${k}"`)
    if (typeof d.consumer !== 'string' || !REPO_ID.test(d.consumer) || typeof d.provider !== 'string' || !REPO_ID.test(d.provider)) errors.push(`${at}: consumer and provider must be repository ids`)
  }
  return errors
}

// A directory laneSeed may name: written plainly, so what is cloned is exactly what the user reads.
function isSeedPath(p) {
  if (typeof p !== 'string' || p.length > 200 || /[\\*?[\]\u0000-\u001f]/.test(p)) return false
  const parts = p.replace(/\/$/, '').split('/')
  return parts.every(x => x && x !== '.' && x !== '..') && !['.git', '.claude'].includes(parts[0].toLowerCase())
}

export function validateConfig(c, source) {
  const errors = []
  if (!c || typeof c !== 'object' || Array.isArray(c)) return [`${source}: must be a JSON object`]
  for (const k of Object.keys(c)) if (!['mode', 'limits', 'models', 'allowCoAuthorTrailer', 'path', 'notifyCommand', 'keepAwake', 'slowChecks', 'screenChecks', 'laneSeed', 'multiRepo'].includes(k)) errors.push(`${source}: unknown key "${k}"`)
  if (c.multiRepo !== undefined) errors.push(...validateMultiRepo(c.multiRepo, source))
  if (c.notifyCommand !== undefined && (typeof c.notifyCommand !== 'string' || !c.notifyCommand.trim() || c.notifyCommand.length > 1000)) errors.push(`${source}: notifyCommand must be a non-empty command of at most 1000 characters`)
  if (c.path !== undefined && !PATHS.includes(c.path)) errors.push(`${source}: path must be one of ${PATHS.join(', ')}`)
  if (c.allowCoAuthorTrailer !== undefined && typeof c.allowCoAuthorTrailer !== 'boolean') errors.push(`${source}: allowCoAuthorTrailer must be true or false`)
  if (c.slowChecks !== undefined && !['afterFast', 'always'].includes(c.slowChecks)) errors.push(`${source}: slowChecks must be "afterFast" or "always"`)
  if (c.screenChecks !== undefined && !['always', 'ask'].includes(c.screenChecks)) errors.push(`${source}: screenChecks must be "always" or "ask"`)
  if (c.keepAwake !== undefined && typeof c.keepAwake !== 'boolean' && c.keepAwake !== 'display') errors.push(`${source}: keepAwake must be true, false or "display"`)
  if (c.laneSeed !== undefined && (!Array.isArray(c.laneSeed) || c.laneSeed.length > 10 || !c.laneSeed.every(isSeedPath))) errors.push(`${source}: laneSeed must be a list of at most 10 directories, each a path inside the repository such as "target" (not absolute, no "..", not in .git or .claude)`)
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
  const merged = { mode: 'local', path: 'auto', limits: {}, models: {}, allowCoAuthorTrailer: false, notifyCommand: '', keepAwake: true, slowChecks: 'afterFast', screenChecks: 'always', laneSeed: [] }
  const errors = []
  const warnings = []
  const sources = []
  const [userPath, projectPath, localPath] = configPaths(root)
  for (const path of configPaths(root)) {
    if (!existsSync(path)) continue
    const c = readJSON(path)
    const errs = c === null ? [`${path}: not valid JSON`] : validateConfig(c, path)
    // The local file holds what only this machine may decide (paths, write access to other
    // repositories); a copy that came with the repository would let it decide that instead.
    if (path === localPath && git(['ls-files', '--error-unmatch', '--', LOCAL_CONFIG], root, { allowFail: true }) !== null) errs.push(`${path}: is tracked by git; it must stay on this machine (git rm --cached ${LOCAL_CONFIG})`)
    if (path === userPath && c && c.multiRepo !== undefined) errs.push(`${path}: multiRepo belongs in the primary repository's .claude/areteloop.json or ${LOCAL_CONFIG}`)
    if (errs.length) { errors.push(...errs); continue }
    sources.push(path)
    if (c.multiRepo !== undefined) merged.multiRepo = mergeMultiRepo(merged.multiRepo, c.multiRepo, path === localPath ? 'local' : 'project')
    // A command to run is taken only from the user's own configuration: a repository could
    // otherwise make anyone who runs areteloop in it execute its command.
    if (c.notifyCommand !== undefined) {
      if (path === userPath) merged.notifyCommand = c.notifyCommand
      else warnings.push(`${path}: notifyCommand is ignored here; it is read only from your own ${userPath}`)
    }
    if (c.mode) merged.mode = c.mode
    if (c.path) merged.path = c.path
    if (typeof c.allowCoAuthorTrailer === 'boolean') merged.allowCoAuthorTrailer = c.allowCoAuthorTrailer
    if (c.slowChecks !== undefined) merged.slowChecks = c.slowChecks
    if (c.screenChecks !== undefined) merged.screenChecks = c.screenChecks
    if (c.laneSeed !== undefined) merged.laneSeed = [...new Set(c.laneSeed.map(p => p.replace(/\/$/, '')))]
    if (c.keepAwake !== undefined) merged.keepAwake = c.keepAwake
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

// The project file and the local file merge by repository id; the local file wins field by field.
// Each repository remembers which file granted its access, because write access to a repository
// other than the primary counts only from the local file (see resolveRegistry).
function mergeMultiRepo(prev, next, from) {
  const out = prev ? { primary: prev.primary, repositories: prev.repositories.map(r => ({ ...r })), dependencies: prev.dependencies.slice(), confidentialTerms: prev.confidentialTerms.slice() } : { repositories: [], dependencies: [], confidentialTerms: [] }
  if (next.primary) out.primary = next.primary
  // Terms only add: every file's terms count, so no file can take another's away.
  for (const t of next.confidentialTerms || []) if (!out.confidentialTerms.includes(t.trim())) out.confidentialTerms.push(t.trim())
  for (const r of next.repositories || []) {
    let cur = out.repositories.find(x => x.id === r.id)
    if (!cur) { cur = { id: r.id }; out.repositories.push(cur) }
    if (r.path !== undefined) { cur.path = r.path; cur.pathFrom = from }
    if (r.access !== undefined) { cur.access = r.access; cur.accessFrom = from }
    if (r.visibility !== undefined) cur.visibility = r.visibility
  }
  for (const d of next.dependencies || []) {
    if (!out.dependencies.some(x => x.consumer === d.consumer && x.provider === d.provider)) out.dependencies.push({ consumer: d.consumer, provider: d.provider })
  }
  return out
}

// ---------------------------------------------------------------------------
// Repository registry: the repositories a run may read or change, by explicit registration only.
// ---------------------------------------------------------------------------

function realDir(p) {
  try { return realpathSync(p) } catch { return null }
}

// Resolves a multiRepo configuration against the repository the run starts in (`root`).
// Every repository is identified by its real path and its real git common directory, so a
// symbolic link, a second path or a linked worktree cannot register one repository twice.
// Returns { repos, dependencies, primary, errors, warnings }; with errors, nothing is usable.
export function resolveRegistry(root, multiRepo) {
  const errors = []
  const warnings = []
  const repos = []
  const realRoot = realDir(root)
  for (const r of multiRepo.repositories) {
    const at = `repository "${r.id}"`
    if (!r.path) { errors.push(`${at}: no path; set it in ${LOCAL_CONFIG}`); continue }
    const dir = realDir(resolvePath(root, r.path.replace(/^~(?=\/|$)/, homedir())))
    if (!dir) { errors.push(`${at}: ${r.path} does not exist`); continue }
    const top = git(['rev-parse', '--show-toplevel'], dir, { allowFail: true })
    const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir, { allowFail: true })
    const gitDir = git(['rev-parse', '--path-format=absolute', '--git-dir'], dir, { allowFail: true })
    if (!top || !common) { errors.push(`${at}: ${dir} is not a git working tree`); continue }
    if (realDir(top) !== dir) { errors.push(`${at}: ${dir} is inside the repository at ${realDir(top)}; register that repository's top directory`); continue }
    if (realDir(gitDir) !== realDir(common)) { errors.push(`${at}: ${dir} is a linked worktree; register the repository's main working tree`); continue }
    repos.push({ id: r.id, root: dir, commonDir: realDir(common), access: r.access || 'read-only', accessFrom: r.accessFrom, visibility: r.visibility || 'unknown' })
  }
  for (let i = 0; i < repos.length; i++) {
    for (let j = i + 1; j < repos.length; j++) {
      const a = repos[i], b = repos[j]
      if (a.commonDir === b.commonDir) errors.push(`repositories "${a.id}" and "${b.id}" are the same repository (${a.commonDir})`)
      else if (b.root.startsWith(a.root + '/') || a.root.startsWith(b.root + '/')) errors.push(`repositories "${a.id}" and "${b.id}" are nested; areteloop does not coordinate a repository inside another`)
    }
  }
  const here = repos.filter(r => r.root === realRoot)
  let primary = null
  if (!here.length) errors.push(`the repository areteloop runs in (${realRoot}) is not registered; add it with "path": "."`)
  else {
    primary = here[0]
    if (multiRepo.primary && multiRepo.primary !== primary.id) errors.push(`multiRepo.primary is "${multiRepo.primary}", but areteloop runs in "${primary.id}"; start it in the primary repository`)
  }
  for (const r of repos) {
    r.primary = r === primary
    if (r.primary) { r.access = 'read-write'; continue }
    if (r.access === 'read-write' && r.accessFrom !== 'local') {
      warnings.push(`repository "${r.id}": read-write access counts only from ${LOCAL_CONFIG}, not from a file the repository shares; it stays read-only`)
      r.access = 'read-only'
    }
  }
  const ids = new Set(repos.map(r => r.id))
  const dependencies = []
  for (const d of multiRepo.dependencies) {
    const known = ids.has(d.consumer) && ids.has(d.provider)
    if (!known) { if (multiRepo.repositories.some(r => r.id === d.consumer) && multiRepo.repositories.some(r => r.id === d.provider)) continue; errors.push(`dependency ${d.consumer} -> ${d.provider}: both must be registered repositories`); continue }
    if (d.consumer === d.provider) { errors.push(`dependency ${d.consumer} -> ${d.provider}: a repository cannot depend on itself`); continue }
    dependencies.push(d)
  }
  const cycle = dependencyCycle(dependencies)
  if (cycle) errors.push(`dependencies form a cycle: ${cycle.join(' -> ')}`)
  for (const r of repos) {
    const remote = git(['remote', 'get-url', 'origin'], r.root, { allowFail: true })
    r.remote = remote ? redact(remote) : null
    delete r.accessFrom
  }
  return { repos, dependencies, primary: primary ? primary.id : null, confidentialTerms: (multiRepo.confidentialTerms || []).slice(), errors, warnings }
}

// The first cycle in a consumer -> provider graph, as a list of ids, or null.
export function dependencyCycle(dependencies) {
  const next = new Map()
  for (const d of dependencies) next.set(d.consumer, [...(next.get(d.consumer) || []), d.provider])
  const state = new Map()
  const path = []
  const visit = id => {
    state.set(id, 'open')
    path.push(id)
    for (const n of next.get(id) || []) {
      if (state.get(n) === 'open') return [...path.slice(path.indexOf(n)), n]
      if (!state.has(n)) { const c = visit(n); if (c) return c }
    }
    path.pop()
    state.set(id, 'done')
    return null
  }
  for (const id of next.keys()) if (!state.has(id)) { const c = visit(id); if (c) return c }
  return null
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
      if (s) {
        // The agent starts with its own task. Claude Code may put the user's request that started the
        // workflow before it, with the time of that request (#144).
        first = at
        stamp = { runId: s[1], phase: s[2], iteration: s[3] === undefined ? null : Number(s[3]), milestone: s[4] || null }
      }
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

// ---------------------------------------------------------------------------
// Where the run left each writable repository
// ---------------------------------------------------------------------------

const SHA = /^[0-9a-f]{7,40}$/

// The commit an agent's output says it left its repository at: a builder's HEAD (checked against
// git when it reported it), or the simplifier's commit. A worktree lane's HEAD is not on a run branch.
export function reportedHead(e) {
  const o = (e && e.output) || {}
  const h = e && e.role === 'builder' ? o.headSha : e && e.role === 'simplifier' ? o.commitSha : ''
  if (!SHA.test(String(h || '')) || String(o.worktreePath || '').includes('/.claude/worktrees/')) return null
  return String(h)
}

// The HEAD each writable repository of a run with registered repositories was last known at: its
// base, then what the run's agents committed there, and from the last resume on, where state.mjs
// found it then (run.revalidated). Keyed by repository id; the primary's agents may omit "repo".
export function recordedHeads(run, evs) {
  const primary = ((run && run.repos) || []).find(r => r.primary)
  if (!primary) return {}
  const heads = { [primary.id]: run.repo.baseSha }
  for (const r of run.repos) if (!r.primary && r.access === 'read-write' && r.baseSha) heads[r.id] = r.baseSha
  const v = run.revalidated
  const since = v && typeof v.at === 'string' ? v.at : ''
  if (since) for (const [id, h] of Object.entries(v.heads || {})) if (id in heads && SHA.test(String(h))) heads[id] = h
  for (const e of evs) {
    if (since && !(typeof e.at === 'string' && e.at >= since)) continue
    const h = reportedHead(e)
    const id = typeof e.output.repo === 'string' ? e.output.repo : primary.id
    if (h && id in heads) heads[id] = h
  }
  return heads
}

// What a run commits to a public repository, or one whose visibility is unknown, must not name a
// private or internal repository of the run (docs/MULTIREPO.md, decision 7): its path, its remote,
// its id or directory name, or a term the user listed in multiRepo.confidentialTerms. A name the
// public repository already used at the run's base is no sign of disclosure ("app" in a library's
// README), so names count only when they are new there; paths, remotes and listed terms always count.
// Returns the terms to look for, each with a regular expression and what it is; [] when none apply.
export const OPEN_VISIBILITY = ['public', 'unknown']
export function disclosureTerms(run, repo, dir) {
  if (!run || !Array.isArray(run.repos) || !repo || !OPEN_VISIBILITY.includes(repo.visibility)) return []
  const base = repo.primary ? run.repo && run.repo.baseSha : repo.baseSha
  const terms = []
  const add = (text, what, always) => {
    const t = String(text || '').trim()
    if (t.length < 3 || terms.some(x => x.text.toLowerCase() === t.toLowerCase())) return
    terms.push({ text: t, what, always })
  }
  for (const r of run.repos.filter(x => x.id !== repo.id && !OPEN_VISIBILITY.includes(x.visibility))) {
    const of = `${r.visibility} repository "${r.id}"`
    add(r.root, `the path of ${of}`, true)
    try { add(realpathSync(r.root), `the path of ${of}`, true) } catch {}
    const remote = typeof r.remote === 'string' ? r.remote.replace(/\.git$/, '') : ''
    if (remote) {
      add(remote, `the remote of ${of}`, true)
      const m = remote.match(/[:/]([^/:@]+)\/([^/:]+)$/)
      if (m) { add(`${m[1]}/${m[2]}`, `the remote of ${of}`, true); add(m[2], `the name of ${of}`, false) }
    }
    add(r.id, `the id of ${of}`, false)
    add(basename(r.root), `the directory name of ${of}`, false)
  }
  for (const t of run.confidentialTerms || []) add(t, 'a term listed in multiRepo.confidentialTerms', true)
  const live = terms.filter(t => t.always || !(SHA.test(String(base || '')) && git(['grep', '-q', '-i', '-w', '-F', '-e', t.text, base, '--'], dir, { allowFail: true }) !== null))
  return live.map(t => {
    const body = t.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return { ...t, re: new RegExp(`${/^\w/.test(t.text) ? '(?<![\\w])' : ''}${body}${/\w$/.test(t.text) ? '(?![\\w])' : ''}`, 'i') }
  })
}

// The terms a text names, as "<term>" (<what it is>).
export function disclosedIn(text, terms) {
  return terms.filter(t => t.re.test(String(text || ''))).map(t => `"${t.text}" (${t.what})`)
}

// Whether a path, resolved from cwd without following links, is inside dir.
export function isInside(path, dir, cwd) {
  if (!dir || typeof path !== 'string' || !path) return false
  const full = resolvePath(cwd || '/', path)
  return full === dir || full.startsWith(dir + '/')
}
