#!/usr/bin/env node
// areteloop run state. The only writer of <git dir>/areteloop/runs/<id>/run.json and result files.
//
//   state.mjs preflight                 inspect the repository (JSON, always exits 0)
//   state.mjs procedure                 print the shared skill procedure (references/procedure.md)
//   state.mjs bootstrap                 first commit of a new project (run only after the user agrees)
//   state.mjs prepare <phase> < args    create or attach a run from the user's raw arguments,
//                                       print Workflow args (JSON)
//   state.mjs note <runId> <key=value>  store a small fact, e.g. workflowRunId
//   state.mjs finish <runId>            store the recorded final report, print the report
//                                       (reads the result JSON on stdin only if none was recorded)
//   state.mjs status [runId] [--json]   print a run report
//   state.mjs stop [runId] [--after-milestone]  mark a run whose workflow is no longer running as stopped, or ask a roadmap to stop after its current milestone

import { existsSync, readFileSync, writeFileSync, rmSync, realpathSync, statSync, readdirSync, lstatSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, relative, sep } from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawnSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  git, commandOk, mainRoot, dirtyFiles, runDir, readJSON, writeJSON, appendJSONL, readJSONL, listRuns,
  ensureExcluded, redact, loadConfig, resolveRegistry, readCurrent, currentFile, SAFE_ID, isEntry, summarizeTranscript, MAX_TRANSCRIPT_BYTES, scratchOf,
  recordedHeads, reportedHead, repoSnapshot, ROLES,
} from './lib.mjs'

const PHASES = ['all', 'define', 'plan', 'build', 'test', 'review', 'simplify', 'ship', 'resume', 'roadmap']
const ATTACH_PHASES = ['build', 'test', 'review', 'simplify', 'ship']
const PLUGIN_VERSION = readJSON(fileURLToPath(new URL('../.claude-plugin/plugin.json', import.meta.url)), {}).version || 'unknown'

class UserError extends Error {}

// ---------------------------------------------------------------------------
// Repository facts
// ---------------------------------------------------------------------------

export function inspect(cwd) {
  const root = mainRoot(cwd)
  if (!root) return { inGitRepo: false, cwd, bootstrap: bootstrapFacts(cwd, false) }
  const head = git(['rev-parse', '--verify', '-q', 'HEAD'], root, { allowFail: true })
  const branch = git(['symbolic-ref', '--short', '-q', 'HEAD'], root, { allowFail: true })
  const dirty = head ? dirtyFiles(root) : []
  const hasRemote = !!git(['remote', 'get-url', 'origin'], root, { allowFail: true })
  return {
    inGitRepo: true,
    root,
    hasCommits: !!head,
    headSha: head,
    branch: branch || null,
    detached: !branch,
    defaultBranch: defaultBranch(root),
    clean: dirty.length === 0,
    dirtyFiles: dirty.slice(0, 20),
    hasRemote,
    ghInstalled: commandOk('gh', ['--version'], root),
    claudeMd: existsSync(join(root, 'CLAUDE.md')) || existsSync(join(root, '.claude', 'CLAUDE.md')),
    activeRun: readCurrent(root),
    latestRun: listRuns(root)[0] || null,
    bootstrap: head ? undefined : bootstrapFacts(root, true),
  }
}

// ---------------------------------------------------------------------------
// Bootstrap: the first commit of a new project, only after the user confirms it.
// ---------------------------------------------------------------------------

const RISKY_FILE = /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]+)?|[^/]*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|[^/]*credentials[^/]*|\.npmrc|\.pypirc|\.netrc)$/i
const HEAVY_DIR = /^(node_modules|\.venv|venv|__pycache__|target|dist|build|\.next|\.nuxt|\.gradle|\.terraform)(\/|$)/

// Files a first commit would include. In a repository, .gitignore applies; outside one,
// the directory is listed without descending into directories that are usually ignored.
function candidateFiles(dir, inRepo) {
  if (inRepo) return git(['ls-files', '--others', '--exclude-standard'], dir).split('\n').filter(Boolean)
  const out = []
  const walk = (rel, depth) => {
    if (out.length > 2000 || depth > 8) return
    let names = []
    try { names = readdirSync(join(dir, rel)) } catch { return }
    for (const name of names) {
      if (name === '.git') continue
      const p = rel ? `${rel}/${name}` : name
      let st
      try { st = lstatSync(join(dir, p)) } catch { continue }
      if (st.isDirectory()) {
        if (HEAVY_DIR.test(p + '/')) { out.push(p + '/'); continue }
        walk(p, depth + 1)
      } else out.push(p)
    }
  }
  walk('', 0)
  return out
}

// A project is never bootstrapped in the home directory or the filesystem root.
function unsafeBootstrapDir(dir) {
  const real = realpathSync(dir)
  return real === sep || real === realpathSync(homedir())
}

function bootstrapFacts(dir, inRepo) {
  if (unsafeBootstrapDir(dir)) return { refused: 'areteloop does not create a repository in the home directory or the filesystem root.' }
  const files = candidateFiles(dir, inRepo)
  const risky = files.filter(f => RISKY_FILE.test(f))
  const heavy = [...new Set(files.filter(f => HEAVY_DIR.test(f)).map(f => f.split('/')[0] + '/'))]
  return { needsInit: !inRepo, fileCount: files.length, files: files.slice(0, 40), risky, heavy }
}

export function bootstrap(cwd) {
  let root = mainRoot(cwd)
  if (root && git(['rev-parse', '--verify', '-q', 'HEAD'], root, { allowFail: true })) {
    throw new UserError('This repository already has commits; there is nothing to bootstrap.')
  }
  if (!git(['config', 'user.name'], cwd, { allowFail: true }) || !git(['config', 'user.email'], cwd, { allowFail: true })) {
    throw new UserError('git has no user.name or user.email. Set them with `git config --global user.name ...` and `git config --global user.email ...`, then try again.')
  }
  const before = bootstrapFacts(root || cwd, !!root)
  if (before.refused) throw new UserError(before.refused)
  if (before.risky.length || before.heavy.length) throw new UserError(riskyMessage(before))
  if (!root) {
    git(['init'], cwd)
    root = mainRoot(cwd)
  }
  // Check again with .gitignore applied by git itself, then commit exactly what was checked.
  const facts = bootstrapFacts(root, true)
  if (facts.risky.length || facts.heavy.length) throw new UserError(riskyMessage(facts))
  if (facts.fileCount) git(['add', '--', ...candidateFiles(root, true)], root)
  git(['commit', '--allow-empty', '-q', '-m', 'chore: initial commit'], root)
  const sha = git(['rev-parse', '--short', 'HEAD'], root)
  return `Created the initial commit ${sha} with ${facts.fileCount} file(s) in ${root}.`
}

function riskyMessage(f) {
  const lines = ['The first commit would include files that should not be committed:']
  for (const x of f.risky) lines.push(`  secret or key: ${x}`)
  for (const x of f.heavy) lines.push(`  generated or dependency folder: ${x}`)
  lines.push('Add them to .gitignore (or move them), then try again.')
  return lines.join('\n')
}

function defaultBranch(root) {
  const ref = git(['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'], root, { allowFail: true })
  if (ref) return ref.replace(/^origin\//, '')
  for (const b of ['main', 'master', 'trunk']) {
    if (git(['rev-parse', '--verify', '-q', `refs/heads/${b}`], root, { allowFail: true })) return b
  }
  return null
}

function newRunId() {
  const d = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  return `${d}-${randomBytes(2).toString('hex')}`
}

// ---------------------------------------------------------------------------
// The user's raw command arguments
// ---------------------------------------------------------------------------

const LIMIT_FLAGS = { '--max-iterations': 'maxIterations', '--max-stalled': 'maxStalled', '--max-agents': 'maxAgents', '--max-parallel': 'maxParallel', '--max-milestones': 'maxMilestones', '--max-minutes': 'maxMinutes', '--max-tokens': 'maxTokens', '--max-work-tokens': 'maxWorkTokens', '--max-total-tokens': 'maxTotalTokens' }
const VALUE_FLAGS = ['--mode', '--model', '--base', '--run', '--until', ...Object.keys(LIMIT_FLAGS)]
const FLAG_LIST = '--mode, --light, --full, --init-commit, --max-iterations, --max-stalled, --max-agents, --max-parallel, --max-milestones, --max-minutes, --max-tokens, --max-work-tokens, --max-total-tokens, --model, --base, --run, --until, --auto'
const MILESTONE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/

// Flags are read only at the start and at the end of the text. Everything between them is the
// requirement (or, for resume, the clarification), kept byte for byte: answers about command-line
// tools contain options such as --project, and quotes and line breaks carry meaning.
export function parseUserArgs(phase, text) {
  const s = String(text || '')
  const input = { phase, flags: { limits: {}, models: {} } }
  const tokens = [...s.matchAll(/\S+/g)].map(m => ({ text: m[0], start: m.index, end: m.index + m[0].length }))

  // Leading flags: every token up to the first word that is not a flag.
  let lo = 0
  while (lo < tokens.length && /^--/.test(tokens[lo].text)) {
    const t = tokens[lo].text
    const eq = t.indexOf('=')
    const name = eq < 0 ? t : t.slice(0, eq)
    if (BOOLEAN_FLAGS.includes(name)) {
      if (eq >= 0) throw new UserError(`${name} takes no value.`)
      setBoolean(input, name)
      lo++
      continue
    }
    if (!VALUE_FLAGS.includes(name)) throw new UserError(`Unknown option ${name}. Options: ${FLAG_LIST}.`)
    const value = eq < 0 ? (tokens[lo + 1] && tokens[lo + 1].text) : t.slice(eq + 1)
    if (value === undefined) throw new UserError(`${name} needs a value.`)
    applyFlag(input, name, value)
    lo += eq < 0 ? 2 : 1
  }

  // Trailing flags: only known flags, read backwards from the end.
  let hi = tokens.length
  while (hi > lo) {
    const t = tokens[hi - 1].text
    const eq = t.indexOf('=')
    const name = eq < 0 ? t : t.slice(0, eq)
    if (BOOLEAN_FLAGS.includes(t)) { setBoolean(input, t); hi--; continue }
    if (BOOLEAN_FLAGS.includes(name)) throw new UserError(`${name} takes no value.`)
    if (eq >= 0 && VALUE_FLAGS.includes(name)) { applyFlag(input, name, t.slice(eq + 1)); hi--; continue }
    if (VALUE_FLAGS.includes(t)) throw new UserError(`${t} needs a value.`)
    const prev = hi - 2 >= lo ? tokens[hi - 2].text : null
    if (prev && VALUE_FLAGS.includes(prev)) { applyFlag(input, prev, t); hi -= 2; continue }
    break
  }

  const body = lo < hi ? unquote(s.slice(tokens[lo].start, tokens[hi - 1].end)) : ''
  if (phase === 'resume') input.clarifications = body
  else input.requirement = body
  if (input.runId !== undefined && !SAFE_ID.test(input.runId)) throw new UserError(`Unknown run id "${input.runId}".`)
  if (input.until !== undefined && !['roadmap', 'resume'].includes(phase)) throw new UserError('--until works with /areteloop:roadmap and /areteloop:resume of a roadmap.')
  return input
}

const BOOLEAN_FLAGS = ['--auto', '--init-commit', '--light', '--full']

function setBoolean(input, name) {
  if (name === '--auto') input.auto = true
  else if (name === '--init-commit') input.initCommit = true
  else {
    const path = name.slice(2)
    if (input.flags.path && input.flags.path !== path) throw new UserError('Use --light or --full, not both.')
    input.flags.path = path
  }
}

function applyFlag(input, name, value) {
  if (name === '--mode') input.flags.mode = value
  else if (TOKEN_LIMITS.some(l => l.flag === name)) {
    // A number of tokens; 500k, 2m and 1g are accepted.
    const l = TOKEN_LIMITS.find(x => x.flag === name)
    const m = /^(\d+)([kKmMgG]?)$/.exec(value)
    if (!m) throw new UserError(`${name} takes a number of ${l.unit}, for example 500000, 500k or 2m.`)
    input.flags.limits[l.key] = Number(m[1]) * ({ k: 1e3, m: 1e6, g: 1e9 }[m[2].toLowerCase()] || 1)
  } else if (LIMIT_FLAGS[name]) {
    if (!/^\d+$/.test(value)) throw new UserError(`${name} must be a whole number.`)
    input.flags.limits[LIMIT_FLAGS[name]] = Number(value)
  } else if (name === '--model') {
    const at = value.indexOf('=')
    const role = at > 0 ? value.slice(0, at) : ''
    const model = value.slice(at + 1)
    if (!role) throw new UserError('--model takes ROLE=MODEL, for example --model builder=sonnet.')
    if (!ROLES.includes(role)) throw new UserError(`--model: unknown role "${role}". Roles: ${ROLES.join(', ')}.`)
    if (!model) throw new UserError(`--model ${role}=: the model is empty; write --model ${role}=MODEL.`)
    // parseUserArgs splits on whitespace, but applyFlag does not rely on it.
    if (/\s/.test(model)) throw new UserError(`--model ${role}: the model name contains whitespace.`)
    if (model.length > 100) throw new UserError(`--model ${role}: the model name is longer than 100 characters.`)
    input.flags.models[role] = model
  } else if (name === '--base') input.base = value
  else if (name === '--until') {
    if (!MILESTONE_ID.test(value)) throw new UserError('--until takes a milestone id, for example --until M3.')
    input.until = value
  } else input.runId = value
}

// Removes one pair of quotes around the whole text, and only when it is the only pair:
// "Change "a" to "b"" or "x" and "y" are left exactly as written.
function unquote(text) {
  for (const q of ['"', "'"]) {
    if (text.length >= 2 && text[0] === q && text[text.length - 1] === q && text.split(q).length === 3) return text.slice(1, -1)
  }
  return text
}

// The first word of a text, which may be quoted, and the rest of the text unchanged.
export function firstWord(text) {
  const s = String(text || '').replace(/^\s+/, '')
  const q = s[0]
  if (q === '"' || q === "'") {
    const end = s.indexOf(q, 1)
    if (end > 0 && (end + 1 === s.length || /\s/.test(s[end + 1]))) return { word: s.slice(1, end), rest: s.slice(end + 1).trim() }
  }
  const m = /^\S*/.exec(s)
  return { word: m[0], rest: s.slice(m[0].length).trim() }
}

// ---------------------------------------------------------------------------
// prepare
// ---------------------------------------------------------------------------

export function prepare(input, cwd) {
  const phase = input.phase || 'all'
  if (!PHASES.includes(phase)) throw new UserError(`Unknown phase "${phase}".`)
  let facts = inspect(cwd)
  if (input.initCommit && !(facts.inGitRepo && facts.hasCommits)) {
    // --init-commit is the user's consent, given up front, to the first commit the skill would
    // otherwise ask about. bootstrap() refuses exactly what it refuses interactively.
    if (!['all', 'roadmap'].includes(phase)) throw new UserError('--init-commit works with /areteloop:run and /areteloop:roadmap.')
    bootstrap(cwd)
    facts = inspect(cwd)
  }
  if (!facts.inGitRepo) throw new UserError('areteloop runs inside a git repository. Run `git init` and commit first, or pass --init-commit to have areteloop create the first commit.')
  if (!facts.hasCommits) throw new UserError('The repository has no commits yet. Make an initial commit first, or pass --init-commit to have areteloop create it.')
  const root = facts.root
  const { config, errors, warnings } = loadConfig(root, input.flags || {})
  if (errors.length) throw new UserError(`Invalid configuration:\n${errors.join('\n')}`)

  refuseWhileRunnerWorks(root, [readCurrent(root), input.runId])
  ensureExcluded(root)

  const out = (() => {
    if (phase === 'resume') return resumeRun(input, facts, config)
    let run = null
    if (ATTACH_PHASES.includes(phase)) run = attachableRun(root, facts, phase, input.runId)
    if (phase === 'build' && !run) throw new UserError('Nothing to build: run /areteloop:plan first, or use /areteloop:run.')
    if (run) return attach(run, phase, input, facts, config)
    // Only a new run reads the registry: an existing run keeps the repositories it recorded.
    if (config.multiRepo) {
      const registry = resolveRegistry(root, config.multiRepo)
      if (registry.errors.length) throw new UserError(`The repositories in multiRepo cannot be used:\n${registry.errors.join('\n')}`)
      warnings.push(...registry.warnings)
      config.registry = registry
    }
    return createRun(phase, input, facts, config)
  })()
  noteStartDir(root, out.runId, cwd)
  const guides = projectGuides(root, out.repo.baseSha)
  if (guides) {
    out.projectGuides = { verify: guides.verify, review: guides.review }
    if (guides.left) warnings.push(`The project has more verify skills or REVIEW.md files than areteloop tells its agents about: ${guides.left} left out.`)
  }
  // After what a resume or a standalone phase already had to say.
  if (warnings.length) out.warnings = [...(out.warnings || []), ...warnings]
  return out
}

const MAX_GUIDES = 20

// What the project itself says about checking its work (#145): skills named verify or verify-*, which
// say how to run the product and look at it, and REVIEW.md files, which say what a review looks for.
// Read from the commit the run started from, so nothing the run changes can change how it is judged;
// only paths are passed on, and agents read them with `git show <base>:<path>`. Those nearest the
// root come first. A path that would need quoting in a shell is left out.
export function projectGuides(root, base) {
  // Node's default of 1 MiB is a repository of about 10,000 files.
  const out = git(['ls-tree', '-r', '-z', base], root, { allowFail: true, trim: false, maxBuffer: 256 * 1024 * 1024 })
  if (!out) return null
  const files = out.split('\0').map(l => /^100\d{3} blob \S+\t([\p{L}\p{N}._@+/-]+)$/u.exec(l)).filter(Boolean).map(m => m[1])
  const depth = f => f.split('/').length
  const pick = re => files.filter(f => re.test(f)).sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1))
  const verify = pick(/(^|\/)\.claude\/skills\/verify(-[^/]+)?\/SKILL\.md$/)
  const review = pick(/(^|\/)REVIEW\.md$/)
  if (!verify.length && !review.length) return null
  const left = Math.max(0, verify.length - MAX_GUIDES) + Math.max(0, review.length - MAX_GUIDES)
  return { verify: verify.slice(0, MAX_GUIDES), review: review.slice(0, MAX_GUIDES), left }
}

// Where this attempt starts: the session's working directory, which every agent the workflow
// starts begins in, and which a `cd` in the session moves (docs/RESEARCH.md). The guard refuses an
// agent's command that starts anywhere else (#106).
function noteStartDir(root, runId, cwd) {
  if (typeof runId !== 'string' || !SAFE_ID.test(runId)) return
  const file = join(runDir(root, runId), 'run.json')
  const run = readJSON(file)
  if (!run) return
  let here = cwd
  try { here = realpathSync(cwd) } catch {}
  if (run.startDir === here) return
  run.startDir = here
  writeJSON(file, run)
}

// The run state version this plugin writes for runs with several repositories. A run without
// stateVersion is a single-repository run and keeps the meaning it always had.
export const STATE_VERSION = 2

// The repository part of a run with registered repositories: who may change what, and where each
// repository stood when the run started.
function coordinated(registry) {
  return {
    stateVersion: STATE_VERSION,
    repos: registry.repos.map(r => ({
      id: r.id, root: r.root, commonDir: r.commonDir, primary: r.primary, access: r.access, visibility: r.visibility, remote: r.remote,
      headSha: git(['rev-parse', '--verify', '-q', 'HEAD'], r.root, { allowFail: true }),
      ...(r.primary || r.access === 'read-write' ? {} : { snapshot: repoSnapshot(r.root) }),
    })),
    dependencies: registry.dependencies,
    ...(registry.confidentialTerms && registry.confidentialTerms.length ? { confidentialTerms: registry.confidentialTerms } : {}),
  }
}

// Refuses a run this plugin cannot read correctly, and a registered repository that is gone or is
// no longer the same repository. Nothing is changed to make it fit.
function refusePr(run, mode) {
  if (run.repos && mode === 'pr') throw new UserError('Runs with several repositories end with local commits; pr mode is not supported for them. Use --mode local.')
}

function checkRunState(run) {
  if (run.stateVersion !== undefined && !(Number.isInteger(run.stateVersion) && run.stateVersion <= STATE_VERSION)) {
    throw new UserError(`Run ${run.runId} was written by a newer areteloop (state version ${run.stateVersion}); update the plugin to continue it.`)
  }
  const gone = goneRepos(run)
  if (gone.length) throw new UserError(gone[0])
}

// A registered repository that is missing, or is no longer the same repository at its path.
function goneRepos(run) {
  const out = []
  for (const r of run.repos || []) {
    const common = existsSync(r.root) ? git(['rev-parse', '--path-format=absolute', '--git-common-dir'], r.root, { allowFail: true }) : null
    let real = null
    try { real = common && realpathSync(common) } catch {}
    if (real !== r.commonDir) out.push(`Repository "${r.id}" is no longer at ${r.root}. Put it back, or start a new run; areteloop does not move a run to another repository.`)
  }
  return out
}

// Writable repositories other than the primary: the ones a run branches, marks and may change.
export function participants(run) {
  return (run.repos || []).filter(r => !r.primary && r.access === 'read-write')
}

// A writable repository holds a marker naming the run that coordinates it, inside its own git
// directory. Nothing else of the run (requirement, evidence) is written there.
function markerPath(r) {
  return join(r.commonDir, 'areteloop', 'participant.json')
}

// The running run, other than this one, that a repository belongs to: as a participant of
// another repository's run, or through a run of its own. A run that ended or was stopped holds
// nothing, so no release step is needed.
function heldBy(r, runId) {
  const m = readJSON(markerPath(r))
  if (m && typeof m.runId === 'string' && SAFE_ID.test(m.runId) && m.runId !== runId && typeof m.coordinator === 'string') {
    const coord = existsSync(m.coordinator) ? readJSON(join(runDir(m.coordinator, m.runId), 'run.json')) : null
    if (coord && coord.status === 'running') return `run ${m.runId} of ${m.coordinator}`
  }
  const own = readCurrent(r.root)
  const ownRun = own && own !== runId ? readJSON(join(runDir(r.root, own), 'run.json')) : null
  if (ownRun && ownRun.status === 'running') return `its own run ${own}`
  return null
}

// Every writable repository must be ready before any branch is made in any repository.
function checkParticipants(run) {
  for (const r of participants(run)) {
    const status = git(['status', '--porcelain', '--untracked-files=all'], r.root, { allowFail: true, trim: false })
    if (status === null) throw new UserError(`Repository "${r.id}" at ${r.root} cannot be read with git.`)
    if (status.trim()) throw new UserError(`Repository "${r.id}" has uncommitted changes (${r.root}). areteloop never overwrites them: commit or stash them there first.`)
    if (!git(['symbolic-ref', '--short', '-q', 'HEAD'], r.root, { allowFail: true })) throw new UserError(`Repository "${r.id}" is on a detached HEAD (${r.root}); switch it to a branch first.`)
    const held = heldBy(r, run.runId)
    if (held) throw new UserError(`Repository "${r.id}" is part of ${held}, which is still running. Stop or finish that run first.`)
  }
}

// Creates the run branch in the primary and in every writable repository, or in none of them:
// whatever was created is undone when a later step fails.
function startBranches(run, facts) {
  const root = facts.root
  const name = `areteloop/${run.runId}`
  checkParticipants(run)
  const made = []
  try {
    git(['switch', '-c', name], root)
    made.push({ root, back: facts.branch ? ['switch', facts.branch] : ['switch', '--detach', facts.headSha] })
    for (const r of participants(run)) {
      const baseBranch = git(['symbolic-ref', '--short', '-q', 'HEAD'], r.root)
      const baseSha = git(['rev-parse', 'HEAD'], r.root)
      git(['switch', '-c', name], r.root)
      made.push({ root: r.root, back: ['switch', baseBranch], marker: markerPath(r) })
      writeJSON(markerPath(r), { runId: run.runId, coordinator: root, at: new Date().toISOString() })
      Object.assign(r, { baseSha, baseBranch, runBranch: name, headSha: baseSha })
    }
  } catch (e) {
    for (const m of made.reverse()) {
      git(m.back, m.root, { allowFail: true })
      git(['branch', '-D', name], m.root, { allowFail: true })
      if (m.marker) rmSync(m.marker, { force: true })
    }
    for (const r of participants(run)) delete r.runBranch
    throw new UserError(`The run branch ${name} could not be created in every repository, so none was kept: ${String(e.message || e).split('\n')[0]}`)
  }
  run.repo.runBranch = name
  run.repo.baseSha = facts.headSha
  run.repo.baseBranch = facts.branch || facts.defaultBranch || 'main'
}

// What keeps a writable repository from going back to its run branch. Nothing is changed to make
// it fit: the user decides what happens to their work.
function participantProblems(run) {
  const out = []
  for (const r of participants(run)) {
    if (!r.runBranch || !existsSync(r.root)) continue
    const held = heldBy(r, run.runId)
    if (held) out.push(`Repository "${r.id}" is now part of ${held}, which is still running. Stop or finish that run first.`)
    if (!git(['rev-parse', '--verify', '-q', `refs/heads/${r.runBranch}`], r.root, { allowFail: true })) out.push(`Repository "${r.id}" no longer has the run branch ${r.runBranch} (${r.root}). Restore it, or start a new run.`)
    const status = git(['status', '--porcelain', '--untracked-files=all'], r.root, { allowFail: true, trim: false }) || ''
    if (!status.trim()) continue
    if (git(['symbolic-ref', '--short', '-q', 'HEAD'], r.root, { allowFail: true }) === r.runBranch) {
      // Another repository's builder would be refused for them, so the run could not go on.
      out.push(`Repository "${r.id}" has uncommitted changes on its run branch (${r.root}). areteloop never overwrites them: commit them there to make them part of the run, or stash them.`)
    } else {
      out.push(`Repository "${r.id}" has uncommitted changes (${r.root}), so areteloop cannot switch it back to ${r.runBranch}. Commit or stash them there first.`)
    }
  }
  return out
}

// On resume or a later phase, each writable repository goes back to its run branch, as the primary
// does, and its marker names this run again. Returns what the user should know.
function switchParticipants(run) {
  const problems = participantProblems(run)
  if (problems.length) throw new UserError(problems.join('\n'))
  const notes = []
  for (const r of participants(run)) {
    if (!r.runBranch) continue
    const m = readJSON(markerPath(r))
    if (m && typeof m.runId === 'string' && m.runId !== run.runId) notes.push(`Repository "${r.id}" was still marked by run ${m.runId}, which is no longer running; it belongs to this run again.`)
    if (git(['symbolic-ref', '--short', '-q', 'HEAD'], r.root, { allowFail: true }) !== r.runBranch) git(['switch', '--no-overwrite-ignore', r.runBranch], r.root)
    writeJSON(markerPath(r), { runId: run.runId, coordinator: run.repo.root, at: new Date().toISOString() })
  }
  return notes
}

// A run that ended or was stopped holds no repository; its markers go (resume writes them again).
function releaseParticipants(run) {
  for (const r of participants(run)) {
    const m = readJSON(markerPath(r))
    if (m && m.runId === run.runId) rmSync(markerPath(r), { force: true })
  }
}

// ---------------------------------------------------------------------------
// Before a run with registered repositories continues (M5)
// ---------------------------------------------------------------------------

// Its repositories may have changed while it was not running. Nothing is restored or reverted:
// the run takes each run branch as it is now, tells the user what moved, and the evidence of work
// whose commits are gone no longer counts. Everything else it recorded stays.

const short = sha => String(sha || '').slice(0, 10)

// The repositories with a run branch, the primary first.
function branched(run) {
  const primary = run.repos.find(r => r.primary)
  return [{ id: primary.id, root: run.repo.root, runBranch: run.repo.runBranch }, ...participants(run)].filter(r => r.runBranch)
}

function isAncestor(root, a, b) {
  return git(['merge-base', '--is-ancestor', a, b], root, { allowFail: true }) !== null
}

// Each run branch against where the run recorded it: unchanged, ahead (commits made outside the run
// on top of it), or rewound (the recorded commit is no longer on it: a reset, rebase or amend).
function branchStates(run, evs) {
  const recorded = recordedHeads(run, evs)
  return branched(run).map(r => {
    const tip = existsSync(r.root) ? git(['rev-parse', '--verify', '-q', `refs/heads/${r.runBranch}`], r.root, { allowFail: true }) : null
    const out = { id: r.id, root: r.root, runBranch: r.runBranch, tip, recorded: recorded[r.id] || null, moved: null, added: 0 }
    if (!tip || !out.recorded) return out
    const full = git(['rev-parse', '--verify', '-q', `${out.recorded}^{commit}`], r.root, { allowFail: true })
    if (full === tip) out.moved = 'none'
    else if (full && isAncestor(r.root, full, tip)) Object.assign(out, { moved: 'ahead', added: Number(git(['rev-list', '--count', `${full}..${tip}`], r.root, { allowFail: true }) || 0) })
    else out.moved = 'rewound'
    return out
  })
}

// Whether an agent's committed work is still on its repository's run branch. Outside runs with
// registered repositories, and for outputs that committed nothing, everything counts as before.
function workKept(run) {
  if (!run.repos || !run.repo.runBranch) return () => true
  const primary = run.repos.find(r => r.primary)
  const byId = new Map(branched(run).filter(r => existsSync(r.root)).map(r => [r.id, r]))
  const seen = new Map()
  return e => {
    const h = reportedHead(e)
    const r = h && byId.get(typeof e.output.repo === 'string' ? e.output.repo : primary.id)
    if (!r) return true
    const key = `${r.id} ${h}`
    if (!seen.has(key)) seen.set(key, isAncestor(r.root, h, `refs/heads/${r.runBranch}`))
    return seen.get(key)
  }
}

// Milestones whose gate passed, by id.
function passedIds(evs) {
  return new Set(evs.filter(e => e.role === 'recorder' && e.phase === 'milestone' && e.output && e.output.result && e.output.result.gatePassed === true).map(e => e.output.result.milestone))
}

// The passed milestones, in roadmap order, whose work is still on the run branches. Every
// milestone after one that lost work was verified on top of it, so none of them counts either.
function intactMilestones(milestones, passed, evs, kept) {
  const out = []
  for (const m of milestones) {
    if (!passed.has(m.id)) continue
    if (!evs.every(e => e.milestone !== m.id || kept(e))) break
    out.push(m)
  }
  return out
}

// Tasks done after the latest plan whose commits are gone.
function lostTasks(evs, kept) {
  const since = afterLastPlan(evs)
  const still = new Set(completedFrom(since, kept))
  return completedFrom(since).filter(id => !still.has(id))
}

// What a resume will do again because its commits are gone.
function lostWork(run, evs, kept) {
  if (run.kind !== 'roadmap') return { milestones: [], tasks: lostTasks(evs, kept) }
  const rm = [...evs].reverse().find(e => e.role === 'roadmapper' && e.output && Array.isArray(e.output.milestones))
  if (!rm) return { milestones: [], tasks: [] }
  const ms = rm.output.milestones
  const passed = passedIds(evs)
  const intact = new Set(intactMilestones(ms, passed, evs, kept).map(m => m.id))
  const milestones = ms.filter(m => passed.has(m.id) && !intact.has(m.id)).map(m => m.id)
  const next = ms.find(m => !intact.has(m.id))
  const tasks = next && !milestones.includes(next.id) ? lostTasks(evs.filter(e => e.milestone === next.id), kept) : []
  return { milestones, tasks }
}

// What changed in the run's repositories since the run last worked in them, for the user.
function repoChanges(run, evs) {
  const notes = []
  const states = run.repo.runBranch ? branchStates(run, evs) : []
  for (const s of states) {
    if (s.moved === 'ahead') notes.push(`Repository "${s.id}": its run branch ${s.runBranch} has ${s.added} commit(s) after ${short(s.recorded)} that the run did not make. They are kept, and tested, reviewed and judged with the run's own changes.`)
    if (s.moved === 'rewound') notes.push(`Repository "${s.id}": its run branch ${s.runBranch} no longer contains ${short(s.recorded)}, where the run left it (reset or rewritten outside the run), and is now at ${short(s.tip)}. Nothing was restored.`)
  }
  const lost = lostWork(run, evs, workKept(run))
  if (lost.milestones.length) notes.push(`Milestone(s) ${lost.milestones.join(', ')} passed before, but not all of their commits are on the run branches any more, so they are built and verified again.`)
  if (lost.tasks.length) notes.push(`Task(s) ${lost.tasks.join(', ')} were done before, but their commits are gone, so they are built again.`)
  for (const r of run.repos.filter(x => !x.primary && x.access !== 'read-write' && x.headSha)) {
    const now = existsSync(r.root) ? git(['rev-parse', '--verify', '-q', 'HEAD'], r.root, { allowFail: true }) : null
    if (now && now !== r.headSha) notes.push(`Repository "${r.id}" (read-only) moved since the run started (${short(r.headSha)} -> ${short(now)}); agents read it as it is now.`)
  }
  return { notes, states, lost }
}

// Where each read-only repository stands now, for the hook to compare later answers with.
function readOnlySnapshots(run) {
  const out = {}
  for (const r of run.repos.filter(x => !x.primary && x.access !== 'read-write')) {
    const s = existsSync(r.root) ? repoSnapshot(r.root) : null
    if (s) out[r.id] = s
  }
  return out
}

// Called once a run's branches are checked out again: records where each one is now, so the hook
// compares later work with that, and returns what the user should know.
function revalidate(run, root) {
  if (!run.repos || !run.repo.runBranch) return []
  const { notes, states } = repoChanges(run, events(root, run.runId))
  run.revalidated = { at: new Date().toISOString(), heads: Object.fromEntries(states.filter(s => s.tip).map(s => [s.id, s.tip])), snapshots: readOnlySnapshots(run) }
  return notes
}

function createRun(phase, input, facts, config) {
  const root = facts.root
  const mode = ['define', 'plan'].includes(phase) ? 'plan' : config.mode
  // Checked before anything changes in the repository.
  if (config.registry) refusePr({ repos: true }, mode)
  let requirement = typeof input.requirement === 'string' ? input.requirement.trim() : ''
  let spec = null
  if (phase === 'roadmap') {
    const { word, rest } = firstWord(requirement)
    spec = specFile(root, word)
    if (spec) requirement = rest
    if (!spec && !requirement) throw new UserError('A specification file or a requirement is needed, e.g. /areteloop:roadmap docs/SPEC.md.')
  }
  if (['all', 'define', 'plan'].includes(phase) && !requirement) throw new UserError('A requirement is needed, e.g. /areteloop:run "Add a --verbose flag".')

  const runId = newRunId()
  let baseSha = facts.headSha
  let runBranch = null
  const baseBranch = facts.branch || facts.defaultBranch || 'main'

  const branchNow = (phase === 'all' || (phase === 'roadmap' && input.auto)) && mode !== 'plan'
  if (branchNow) {
    if (!facts.clean) throw dirty(facts)
  } else if (ATTACH_PHASES.includes(phase)) {
    // A standalone phase without an earlier run works on the current branch.
    if (['simplify', 'ship'].includes(phase)) {
      if (!facts.clean) throw dirty(facts)
      if (!facts.branch || facts.branch === facts.defaultBranch) throw new UserError(`Switch to a feature branch first: areteloop does not commit on ${facts.branch || 'a detached HEAD'}.`)
    }
    runBranch = facts.branch
    baseSha = resolveBase(root, input.base, facts)
  }

  const run = {
    runId,
    pluginVersion: PLUGIN_VERSION,
    createdAt: new Date().toISOString(),
    mode,
    path: config.path,
    requirement: redact(requirement),
    clarifications: input.clarifications ? redact(String(input.clarifications)) : '',
    limits: config.limits,
    models: config.models,
    repo: { root, baseSha, baseBranch, runBranch },
    status: 'running',
    history: [{ phase, startedAt: new Date().toISOString(), pluginVersion: PLUGIN_VERSION }],
  }
  if (config.registry) Object.assign(run, coordinated(config.registry))
  if (branchNow) startBranches(run, facts)
  // A file outside the repository (for example a Claude Code plan) is copied into the run's
  // evidence, so agents can read it and a resume does not depend on it staying where it was.
  const copied = spec && !spec.inRepo ? join(runDir(root, runId), 'spec.md') : undefined
  const specPath = spec ? copied || spec.path : undefined
  if (phase === 'roadmap') Object.assign(run, { kind: 'roadmap', auto: !!input.auto, specPath, specSource: copied ? spec.path : undefined })
  writeJSON(join(runDir(root, runId), 'run.json'), run)
  if (copied) writeFileSync(copied, redact(readFileSync(spec.path, 'utf8')))
  setCurrent(root, runId)
  return workflowArgs(run, phase, facts, phase === 'roadmap' ? { specPath, auto: !!input.auto, ...untilArg(input) } : {})
}

const SPEC_EXTENSIONS = /\.(md|markdown|txt|rst|adoc)$/i
const MAX_SPEC_BYTES = 1024 * 1024

// A specification file named as the first word. Inside the repository it is referenced by its
// relative path; outside it (for example ~/.claude/plans/x.md) it must be a readable text file.
function specFile(root, word) {
  if (!word || !/[./]/.test(word)) return null
  const expanded = word === '~' || word.startsWith('~/') ? join(homedir(), word.slice(1)) : word
  const abs = resolve(process.cwd(), expanded)
  if (!existsSync(abs)) {
    if (SPEC_EXTENSIONS.test(word)) throw new UserError(`The specification file ${word} does not exist.`)
    return null
  }
  const real = realpathSync(abs)
  const realRoot = realpathSync(root)
  if (!statSync(real).isFile()) throw new UserError(`${word} is not a file.`)
  if (real.startsWith(realRoot + sep)) return { inRepo: true, path: relative(realRoot, real).split(sep).join('/') }
  if (!SPEC_EXTENSIONS.test(real)) throw new UserError(`A specification file outside the repository must be a text document (.md, .txt, .rst or .adoc): ${word}`)
  if (statSync(real).size > MAX_SPEC_BYTES) throw new UserError(`The specification file is larger than 1 MB: ${word}`)
  return { inRepo: false, path: real }
}

function attachableRun(root, facts, phase, wanted) {
  const ids = wanted ? [wanted] : listRuns(root)
  for (const id of ids) {
    const run = readJSON(join(runDir(root, id), 'run.json'))
    if (!run) continue
    if (run.repo.runBranch && run.repo.runBranch === facts.branch) return run
    if (phase === 'build' && !run.repo.runBranch && latestOutput(root, id, 'planner')) return run
    if (wanted) throw new UserError(`Run ${id} belongs to branch ${run.repo.runBranch || '(none)'}; switch to it first.`)
  }
  return null
}

function attach(run, phase, input, facts, config) {
  const root = facts.root
  checkRunState(run)
  // The mode this attempt will run in, known before anything changes in the repository.
  refusePr(run, (input.flags && input.flags.mode) || (run.mode === 'plan' ? config.mode : run.mode))
  if (['build', 'simplify', 'ship'].includes(phase) && !facts.clean) throw dirty(facts)
  const shipRoadmap = phase === 'ship' && run.kind === 'roadmap' ? roadmapShip(run, root) : null
  const notes = []
  if (phase === 'build' && !run.repo.runBranch) startBranches(run, facts)
  else if (run.repo.runBranch) notes.push(...switchParticipants(run), ...revalidate(run, root))
  run.mode = (input.flags && input.flags.mode) || (run.mode === 'plan' ? config.mode : run.mode)
  if (run.mode === 'plan') run.mode = 'local'
  Object.assign(run.limits, config.limits)
  Object.assign(run.models, config.models)
  closeOpenAttempt(root, run, 'interrupted')
  const before = { status: run.status, terminationReason: run.terminationReason }
  run.status = 'running'
  delete run.terminationReason
  run.history.push({ phase, startedAt: new Date().toISOString(), pluginVersion: PLUGIN_VERSION, before })
  writeJSON(join(runDir(root, run.runId), 'run.json'), run)
  setCurrent(root, run.runId)
  const extra = {}
  const spec = latestOutput(root, run.runId, 'definer')
  const plan = latestPlan(events(root, run.runId))
  if (spec) extra.spec = spec
  if (plan) extra.plan = plan
  if (phase === 'build') extra.completedTaskIds = completedTasks(run)
  if (shipRoadmap) Object.assign(extra, shipRoadmap)
  return withNotes(workflowArgs(run, phase, inspect(root), extra), notes)
}

// Shipping a roadmap (#105) is shipping its last milestone once every milestone has passed: the
// roadmap workflow verifies it again at HEAD (test, review, judge) and ships, as a resume after the
// last milestone's checkpoint does (#71). The run's requirement is empty when it started from a
// specification file, so the roadmap itself is what the workflow needs. Refused before anything
// changes when a milestone has not passed, or a pull request was already opened.
function roadmapShip(run, root) {
  const evs = events(root, run.runId)
  const opened = evs.find(e => e.role === 'shipper' && e.output && e.output.status === 'shipped')
  if (opened) throw new UserError(`Run ${run.runId} already opened a pull request${opened.output.prUrl ? ` (${opened.output.prUrl})` : ''}; there is nothing more to ship.`)
  const extra = roadmapResume(run, evs)
  const milestones = extra.roadmap ? extra.roadmap.milestones : []
  const passed = new Set((extra.passedMilestones || []).map(m => m.id))
  const left = milestones.filter(m => !passed.has(m.id)).map(m => m.id)
  if (!milestones.length || left.length) {
    throw new UserError(`Run ${run.runId} is a roadmap ${milestones.length ? `whose milestones ${left.join(', ')} have not passed` : 'with no milestones yet'}. Run /areteloop:resume to build them; the last one ships when it passes.`)
  }
  // A local-mode run already ran the last milestone's ship step, which opened no pull request.
  extra.finalMilestone = finalMilestoneOf(milestones[milestones.length - 1], evs, workKept(run))
  return extra
}

// What the user should know before the run continues, shown with prepare's warnings.
function withNotes(args, notes) {
  if (notes.length) args.warnings = notes
  return args
}

function resumeRun(input, facts, config) {
  const root = facts.root
  const id = input.runId || readCurrent(root) || listRuns(root)[0]
  if (!id) throw new UserError('There is no areteloop run to resume in this repository.')
  const run = readJSON(join(runDir(root, id), 'run.json'))
  if (!run) throw new UserError(`Run ${id} was not found.`)
  if (['ready', 'shipped'].includes(run.status)) throw new UserError(`Run ${id} already finished with status ${run.status}.`)
  checkRunState(run)
  refusePr(run, (input.flags && input.flags.mode) || (run.mode === 'plan' ? (config.mode === 'plan' ? 'local' : config.mode) : run.mode))
  // Limits count the whole run: a resume with a limit already reached would only start another
  // agent past it, so it needs a higher limit first (#103).
  const spent = budgetState(root, id, { ...run, limits: { ...(run.limits || {}), ...(config.limits || {}) } })
  if (!spent.within) throw new UserError(`Run ${id} has reached its limit: ${spent.why}. Limits count the whole run, so resume with a higher ${spent.reached.join(' and ')}.`)
  const shipped = events(root, id).find(e => e.role === 'shipper' && e.output.status === 'shipped')
  if (shipped) throw new UserError(`Run ${id} already opened a pull request${shipped.output.prUrl ? ` (${shipped.output.prUrl})` : ''}; it is not resumed, to avoid repeating that.`)

  // Earlier attempts have ended, so their leftover build worktrees and scratch files can go.
  cleanupWorktrees(root, id)
  removeScratch(run)
  if (run.repos && run.repo.runBranch && !git(['rev-parse', '--verify', '-q', `refs/heads/${run.repo.runBranch}`], root, { allowFail: true })) {
    throw new UserError(`Repository "${run.repos.find(r => r.primary).id}" no longer has the run branch ${run.repo.runBranch} (${root}). Restore it, or start a new run.`)
  }
  if (run.repo.runBranch && facts.branch !== run.repo.runBranch) {
    if (!facts.clean) throw dirty(facts)
    // Never let the switch replace the user's ignored files.
    git(['switch', '--no-overwrite-ignore', run.repo.runBranch], root)
  }
  // Each answer is kept apart, with when it was given and, in a roadmap, the milestone it was given
  // for, so later milestones get only the answers that still concern them (#113).
  if (input.clarifications) {
    const answer = { at: new Date().toISOString(), text: redact(String(input.clarifications)) }
    const milestone = run.kind === 'roadmap' ? answerMilestone(run, events(root, id)) : null
    if (milestone) answer.milestone = milestone
    run.answers = [...(Array.isArray(run.answers) ? run.answers : []), answer]
  }
  // Resuming a plan-only run means implementing that plan, in the configured mode.
  if (input.flags && input.flags.mode) run.mode = input.flags.mode
  else if (run.mode === 'plan') run.mode = config.mode === 'plan' ? 'local' : config.mode
  const notes = []
  if (run.mode !== 'plan' && !run.repo.runBranch) {
    if (!facts.clean) throw dirty(facts)
    startBranches(run, facts)
  } else if (run.repo.runBranch) notes.push(...switchParticipants(run), ...revalidate(run, root))
  Object.assign(run.limits, config.limits)
  Object.assign(run.models, config.models)
  if (input.flags && input.flags.path) run.path = input.flags.path
  if (input.until !== undefined && run.kind !== 'roadmap') throw new UserError('--until works only when resuming a roadmap.')
  closeOpenAttempt(root, run, 'interrupted')
  const stoppedFor = run.terminationReason
  const before = { status: run.status, terminationReason: run.terminationReason }
  run.status = 'running'
  delete run.terminationReason
  // A request to stop after a milestone belongs to the attempt it was made in.
  delete run.stopAfterMilestone
  run.history.push({ phase: 'resume', startedAt: new Date().toISOString(), pluginVersion: PLUGIN_VERSION, before })
  writeJSON(join(runDir(root, id), 'run.json'), run)
  setCurrent(root, id)

  // This resume's own answer, apart from all earlier clarifications: it may correct the stored plan.
  const guidance = input.clarifications ? { guidance: redact(String(input.clarifications)) } : {}
  // Resuming a run that stopped before checks that take the screen is the user's go for them, once (#126).
  const screenGo = stoppedFor === 'screen_checks_waiting' ? { screenGo: true } : {}
  if (run.kind === 'roadmap') {
    // A run stopped at a checkpoint for the user to look at a milestone's output: their answer
    // replans the milestones not built yet.
    const checkpoint = stoppedFor === 'needs_review' ? { afterCheckpoint: true } : {}
    return withNotes(workflowArgs(run, 'roadmap', inspect(root), { ...roadmapResume(run, events(root, id)), ...checkpoint, ...screenGo, ...guidance, ...untilArg(input) }), notes)
  }
  return withNotes(workflowArgs(run, 'all', inspect(root), { ...loopResume(events(root, id), workKept(run)), ...screenGo, ...guidance }), notes)
}

// The model copies these args into the Workflow call, so they carry only what the workflow
// uses: a baseline needs check names, statuses, exit codes and failure ids, not output excerpts.
function slimTest(t) {
  return {
    headSha: t.headSha,
    workingTreeClean: t.workingTreeClean,
    notes: '',
    checks: (t.checks || []).map(c => ({ name: c.name, command: c.command, exitCode: c.exitCode, status: c.status, failures: (c.failures || []).map(f => ({ id: f.id, message: '' })), errorKind: c.errorKind || (c.status === 'error' ? 'other' : 'none'), outputExcerpt: '' })),
  }
}

// What one loop already did, derived from its recorded events, so a resume repeats nothing.
// A milestone that stopped for these did not fail: it continues from its evidence.
const PAUSED = ['budget_reached', 'screen_checks_waiting']

function loopResume(evs, kept = () => true) {
  const latest = (role, where = () => true) => {
    const list = evs.filter(e => e.role === role && where(e))
    return list.length ? list[list.length - 1].output : null
  }
  const extra = {}
  // The latest specification, from the definer or from the light path's scoper.
  const specEvent = [...evs].reverse().find(e => e.role === 'definer' || (e.role === 'scoper' && e.output && e.output.spec))
  const spec = specEvent ? (specEvent.role === 'scoper' ? specEvent.output.spec : specEvent.output) : null
  if (spec && !(spec.blockingQuestions || []).length) extra.spec = spec
  if (extra.spec && specEvent.role === 'scoper') extra.light = true
  const plan = extra.spec && latestPlan(evs)
  if (!plan) return extra
  extra.plan = plan
  // A revision may change the command of a check an earlier milestone carried; a first plan may not (#123).
  if (planRevision(evs)) extra.checksRevised = true
  const baseline = latest('tester', e => e.phase === 'baseline')
  if (baseline) {
    // A baseline result for a check whose command was revised since says nothing about the new command.
    const stale = c => plan.checks.some(p => p.name === c.name && p.command !== c.command)
    extra.baseline = slimTest({ ...baseline, checks: (baseline.checks || []).filter(c => !stale(c)) })
  }
  const last = lastPass(evs)
  if (last) extra.lastPass = last
  const judged = evs.findLast(e => e.role === 'judge')
  if (judged && judged.output && judged.output.verdict === 'FAIL' && (judged.output.requiredFixes || []).length) extra.priorFixes = judged.output.requiredFixes
  const since = afterLastPlan(evs)
  extra.completedTaskIds = completedFrom(since, kept)
  if (since.some(e => e.role === 'simplifier' && kept(e))) extra.simplifyDone = true
  const used = evs.filter(e => e.role === 'tester' && e.phase === 'test').reduce((m, e) => Math.max(m, e.iteration), 0)
  if (used) extra.iterationsUsed = used
  // How long each check took at most, so a check that ran into the time limit is split on resume (#112).
  const durations = checkDurations(evs.filter(e => e.role === 'tester' && e.output && Array.isArray(e.output.checks)).flatMap(e => e.output.checks))
  if (durations.length) extra.durations = durations
  return extra
}

// The latest result of each check at the commit the tester last tested, from every pass and stage there: a
// resume that builds nothing does not run again what passed on that commit (#124).
function lastPass(evs) {
  const passes = evs.filter(e => e.role === 'tester' && e.phase === 'test' && e.output && Array.isArray(e.output.checks) && typeof e.output.headSha === 'string')
  if (!passes.length) return null
  const { headSha, heads } = passes[passes.length - 1].output
  const at = JSON.stringify(heads || {})
  const byName = new Map()
  for (const { output } of passes.filter(e => e.output.headSha === headSha && JSON.stringify(e.output.heads || {}) === at)) {
    for (const c of output.checks) {
      // What a pass that left the tree dirty showed was not this commit's alone.
      if (output.workingTreeClean === false) byName.delete(c.name)
      else byName.set(c.name, { name: c.name, command: c.command, exitCode: c.exitCode, status: c.status, failures: Array.isArray(c.failures) ? c.failures.slice(0, 20) : [], durationSeconds: c.durationSeconds })
    }
  }
  return { headSha, ...(heads && typeof heads === 'object' ? { heads } : {}), checks: [...byName.values()] }
}

function checkDurations(checks) {
  const most = new Map()
  for (const c of checks) {
    if (!c || typeof c.name !== 'string' || !Number.isInteger(c.durationSeconds) || c.durationSeconds <= 0) continue
    const finished = c.status !== 'error'
    if (c.status === 'error' && c.errorKind !== 'timeout') continue
    const prev = most.get(c.name)
    if (!prev || prev.seconds < c.durationSeconds) most.set(c.name, { name: c.name, seconds: c.durationSeconds, finished })
  }
  return [...most.values()]
}

// A roadmap resumes after its last passed milestone. Passed milestones are never rebuilt,
// their required checks stay required, and the interrupted milestone continues from its evidence.
function roadmapResume(run, evs) {
  const extra = { specPath: run.specPath || undefined }
  const out = [...evs].reverse().find(e => e.role === 'roadmapper')
  const roadmap = out && !(out.output.questions || []).length ? out.output : null
  if (!roadmap) return Object.assign(extra, { auto: !!run.auto })
  const results = evs.filter(e => e.role === 'recorder' && e.phase === 'milestone' && e.output.result).map(e => e.output.result)
  // A passed milestone whose commits are gone is built again, with every later one (M5).
  const kept = workKept(run)
  const passed = intactMilestones(roadmap.milestones, passedIds(evs), evs, kept)
  const passedSet = new Set(passed.map(m => m.id))
  const carried = []
  for (const m of passed) {
    const r = [...results].reverse().find(x => x.milestone === m.id && x.gatePassed === true)
    // A command this milestone corrected replaces the one an earlier milestone recorded (#123).
    for (const x of r.checkChanges || []) {
      const at = carried.findIndex(c => c.name === x.name)
      if (at < 0) continue
      carried[at] = { ...carried[at], command: x.to }
      delete carried[at].covers
      const now = (r.requiredChecks || []).find(c => c.name === x.name)
      if (now && now.covers) carried[at].covers = now.covers
    }
    for (const c of r.requiredChecks || []) {
      if (!['test', 'lint', 'typecheck', 'build'].includes(c.kind)) continue
      if (!carried.some(x => x.name === c.name || x.command === c.command)) carried.push(Object.assign({}, c, { required: true }))
    }
  }
  Object.assign(extra, {
    auto: true,
    roadmap,
    passedMilestones: passed.map(m => ({ id: m.id })),
    carriedChecks: carried,
  })
  // The last passed milestone's last test pass, so the next milestone's baseline can reuse it when
  // HEAD has not moved since (#73).
  const lastPassed = passed[passed.length - 1]
  const lastTest = lastPassed && lastPass(evs.filter(e => e.milestone === lastPassed.id))
  if (lastTest) extra.priorTest = lastTest
  const next = roadmap.milestones.find(m => !passedSet.has(m.id))
  // Every milestone passed, and the run stopped before shipping (the last one's checkpoint, #71):
  // hand over the last milestone's specification and plan, so the gate can run again before ship.
  if (!next && roadmap.milestones.length) {
    const lastM = roadmap.milestones[roadmap.milestones.length - 1]
    const shipped = evs.some(e => e.role === 'shipper' && e.milestone === lastM.id)
    if (!shipped) extra.finalMilestone = finalMilestoneOf(lastM, evs, kept)
  }
  if (next) {
    const mx = loopResume(evs.filter(e => e.milestone === next.id), kept)
    // A milestone that already failed gets its full iteration budget again on retry.
    if (results.some(r => r.milestone === next.id && r.gatePassed !== true && !PAUSED.includes(r.terminationReason))) delete mx.iterationsUsed
    // So does one that passed before and lost its commits.
    if (results.some(r => r.milestone === next.id && r.gatePassed === true)) delete mx.iterationsUsed
    if (Object.keys(mx).length) extra.resumeMilestone = Object.assign({ id: next.id }, mx)
  }
  return extra
}

// The milestone an answer given on this resume is for: the one the roadmap continues with. None
// while no milestone has started: such an answer shapes the whole roadmap. A checkpoint's answer
// is for the next milestone: the replan turns it into the goals of every milestone after it.
function answerMilestone(run, evs) {
  const r = roadmapResume(run, evs)
  if (!r.roadmap) return null
  if (!r.passedMilestones.length && !r.resumeMilestone) return null
  const passed = new Set(r.passedMilestones.map(m => m.id))
  const next = r.roadmap.milestones.find(m => !passed.has(m.id))
  if (next) return next.id
  return r.finalMilestone ? r.finalMilestone.id : null
}

// Every answer of the run, oldest first. Runs from before 0.15.0 kept them joined in one text.
function answersOf(run) {
  return [...(run.clarifications ? [{ text: run.clarifications }] : []), ...(Array.isArray(run.answers) ? run.answers : [])]
}

// The answers as agents read them. One answer is its own text; several are a dated list, oldest
// first, that says the later one holds. plugin/workflows/milestones.js formats them the same way.
export function answersText(list) {
  if (!list.length) return ''
  if (list.length === 1) return list[0].text
  return ['Oldest first. Where a later answer differs from an earlier one, follow the later one.', ...list.map((a, i) => {
    const when = [a.at ? `${a.at.slice(0, 16).replace('T', ' ')} UTC` : 'earlier', a.milestone ? `resuming milestone ${a.milestone}` : ''].filter(Boolean).join(', ')
    return `${i + 1}. ${when}:\n${String(a.text).replace(/^/gm, '   ')}`
  })].join('\n')
}

// The last milestone's specification, plan and baseline, for verifying it again before ship.
function finalMilestoneOf(m, evs, kept) {
  const mx = loopResume(evs.filter(e => e.milestone === m.id), kept)
  const f = { id: m.id }
  for (const k of ['spec', 'plan', 'baseline']) if (mx[k] !== undefined) f[k] = mx[k]
  return f
}

function untilArg(input) {
  return input.until ? { until: input.until } : {}
}

// A directory outside the repository for files agents need while they work: scripts and screenshots
// to observe the product, logs, a scaffold made elsewhere (issue #58). Read-only roles may write only
// there. Its path is kept in run.json, so the guard never computes it from its own environment, and
// it is removed when the run ends.
// It is inside the project, under .claude/scratch/ (excluded from git like .claude/worktrees/), because
// Claude Code lets an agent read files only in its working directories: in a real iOS run the judge
// saved simulator screenshots in a scratch directory under the OS temp directory and could not open them.
function ensureScratch(run) {
  const path = join(run.repo.root, '.claude', 'scratch', `areteloop-${run.runId}`)
  if (run.scratch !== path) {
    run.scratch = path
    writeJSON(join(runDir(run.repo.root, run.runId), 'run.json'), run)
  }
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return path
}

export function removeScratch(run) {
  const path = scratchOf(run)
  if (path) rmSync(path, { recursive: true, force: true })
}

function workflowArgs(run, phase, facts, extra) {
  const scratch = ensureScratch(run)
  const budgetFacts = {}
  if (run.kind === 'roadmap') {
    const est = estimate(run.repo.root)
    if (est) budgetFacts.estimate = est
  }
  return {
    // Which workflow the skill calls with these args.
    workflow: run.kind === 'roadmap' ? 'areteloop:milestones' : 'areteloop:loop',
    runId: run.runId,
    requirement: run.requirement,
    // A roadmap picks the answers for each milestone itself; a single run gets them all.
    ...(run.kind === 'roadmap' ? { answers: answersOf(run).length ? answersOf(run) : undefined } : { clarifications: answersText(answersOf(run)) || undefined }),
    mode: run.mode,
    phase,
    limits: run.limits,
    models: run.models,
    path: run.path || undefined,
    // Read at every start and resume, so a changed setting applies to the next attempt.
    slowChecks: loadConfig(run.repo.root).config.slowChecks === 'always' ? 'always' : undefined,
    screenChecks: loadConfig(run.repo.root).config.screenChecks === 'ask' ? 'ask' : undefined,
    repo: {
      root: run.repo.root,
      baseSha: run.repo.baseSha,
      headSha: facts.headSha,
      baseBranch: run.repo.baseBranch,
      runBranch: run.repo.runBranch || undefined,
      clean: facts.clean,
      hasRemote: facts.hasRemote,
      ghAuth: run.mode === 'pr' ? commandOk('gh', ['auth', 'status'], run.repo.root) : false,
      scripts: packageScripts(run.repo.root),
      shell: userShell(),
      scratch,
    },
    ...(run.repos ? { repos: run.repos.map(repoArg), dependencies: run.dependencies || [] } : {}),
    ...budgetFacts,
    ...extra,
  }
}

// What the workflow knows of a registered repository. A writable one other than the primary also
// carries its run branch, base and current HEAD, as the primary does in `repo`.
function repoArg(r) {
  const out = { id: r.id, root: r.root, primary: r.primary, access: r.access, visibility: r.visibility }
  if (!r.primary && r.access === 'read-write' && r.runBranch) {
    Object.assign(out, { runBranch: r.runBranch, baseSha: r.baseSha, baseBranch: r.baseBranch, headSha: git(['rev-parse', 'HEAD'], r.root, { allowFail: true }) || r.baseSha })
  }
  return out
}

// The shell Claude Code's Bash tool runs commands in: the user's login shell.
function userShell() {
  const name = String(process.env.SHELL || '').split('/').pop()
  return /^[a-z][a-z0-9]{0,15}$/.test(name) ? name : undefined
}

// The root package.json's scripts, so the workflow, which cannot read files, can tell when one check's
// script only runs other checks (issue #45). Bounded and redacted; anything unusual is left out.
export function packageScripts(root) {
  const pkg = readJSON(join(root, 'package.json'), null)
  const scripts = pkg && pkg.scripts
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return undefined
  const out = {}
  for (const [name, body] of Object.entries(scripts).slice(0, 200)) {
    if (typeof body !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,99}$/.test(name) || body.length > 1000) continue
    out[name] = redact(body)
  }
  return Object.keys(out).length ? out : undefined
}

// ---------------------------------------------------------------------------
// Budget: time and output tokens used by a run across all its attempts
// ---------------------------------------------------------------------------

// Time a run has been working: closed attempts plus the open one. Time between attempts (a
// stopped run waiting for resume) does not count.
// Stretches the machine slept are not working time either (#67).
export function elapsedMs(run, now = Date.now(), sleeps = []) {
  let ms = 0
  for (const h of run.history || []) {
    const start = Date.parse(h.startedAt)
    const end = h.endedAt ? Date.parse(h.endedAt) : now
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) ms += end - start - sleptWithin(sleeps, start, end)
  }
  return Math.max(0, ms)
}

// The stretches the machine slept while the run's keep-awake watcher was running (sleep.jsonl).
export function sleeps(root, runId) {
  return readJSONL(join(runDir(root, runId), 'sleep.jsonl'))
    .map(s => ({ from: Date.parse(s.from), to: Date.parse(s.to) }))
    .filter(s => Number.isFinite(s.from) && Number.isFinite(s.to) && s.to > s.from)
}

function sleptWithin(list, a, b) {
  let ms = 0
  for (const s of list || []) ms += Math.max(0, Math.min(b, s.to) - Math.max(a, s.from))
  return ms
}

// ---------------------------------------------------------------------------
// Usage: what the agents used, as the plugin hook read it from their transcripts (usage.jsonl)
// ---------------------------------------------------------------------------

export function usage(root, runId) {
  return readJSONL(join(runDir(root, runId), 'usage.jsonl'))
}

const TOKEN_KINDS = ['input', 'output', 'cacheRead', 'cacheWrite']

export function sumUsage(list) {
  const t = { agents: list.length, turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const u of list) {
    if (Number.isInteger(u.turns)) t.turns += u.turns
    for (const k of TOKEN_KINDS) if (u.tokens && Number.isInteger(u.tokens[k])) t[k] += u.tokens[k]
  }
  t.allInput = t.input + t.cacheRead + t.cacheWrite
  return t
}

// The token limits a run may have (#103), each with what it counts, from usage.jsonl: output tokens;
// work tokens, the input processed afresh (uncached input and cache writes) and the output; and total
// tokens, work tokens and cache reads. Each harness's counts are as it reports them: Codex counts
// cached input inside its input, and the runner subtracts it, so input here is always uncached.
export const TOKEN_LIMITS = [
  { key: 'maxTokens', flag: '--max-tokens', unit: 'output tokens', label: 'Output token limit', of: t => t.output },
  { key: 'maxWorkTokens', flag: '--max-work-tokens', unit: 'work tokens', label: 'Work token limit (uncached input, cache writes and output)', of: t => t.input + t.cacheWrite + t.output },
  { key: 'maxTotalTokens', flag: '--max-total-tokens', unit: 'total tokens', label: 'Total token limit (work tokens and cache reads)', of: t => t.input + t.cacheWrite + t.output + t.cacheRead },
]

// A token count as written, with thousands separated: a limit's overrun can be smaller than the
// rounding of fmtTokens ("3k of 2k used, 500 over").
export const grouped = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

// The role of the last agent that used any tokens: the one whose call took a run past a limit.
export function lastContributor(list) {
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i].tokens || {}
    if (TOKEN_KINDS.some(k => Number.isInteger(t[k]) && t[k] > 0)) return list[i].role || null
  }
  return null
}

// The workflow cannot read a clock or a file. With a time or token limit, every areteloop agent
// reports withinBudget in its stamp, and the plugin hook accepts only the true answer: working time
// from run.json over all attempts, and tokens measured from the agents' transcripts (usage.jsonl),
// summed over every attempt, so a resume never resets them. If usage is not being measured, a token
// limit cannot be kept, and the answer is false rather than letting the run go on unchecked.
const UNMEASURED_AFTER = 5

export function budgetState(root, runId, run) {
  const limits = run.limits || {}
  const over = []
  const used = []
  // The flags of the limits reached, for the message that asks for a higher one.
  const reached = []
  if (limits.maxMinutes) {
    const minutes = Math.floor(elapsedMs(run, Date.now(), sleeps(root, runId)) / 60000)
    ;(minutes >= limits.maxMinutes ? over : used).push(`${minutes} of ${limits.maxMinutes} minutes used`)
    if (minutes >= limits.maxMinutes) reached.push('--max-minutes')
  }
  const set = TOKEN_LIMITS.filter(l => limits[l.key])
  if (set.length) {
    const use = usage(root, runId)
    const sum = sumUsage(use)
    const unmeasured = !use.length && events(root, runId).length >= UNMEASURED_AFTER
    for (const l of set) {
      const value = l.of(sum)
      const limit = limits[l.key]
      if (value >= limit) over.push(`${grouped(value)} of ${grouped(limit)} ${l.unit} used, ${grouped(value - limit)} over${lastContributor(use) ? `, last added by the ${lastContributor(use)}` : ''}`)
      else if (unmeasured) over.push(`no agent's token use could be measured, so the limit of ${grouped(limit)} ${l.unit} cannot be kept`)
      else { used.push(`${grouped(value)} of ${grouped(limit)} ${l.unit} used`); continue }
      reached.push(l.flag)
    }
  }
  return { within: over.length === 0, why: (over.length ? over : used).join('; '), reached }
}

// The commands agents ran, grouped by command, costliest first, with how often each role ran them.
export function commandStats(list) {
  const by = new Map()
  for (const u of list) {
    for (const c of Array.isArray(u.commands) ? u.commands : []) {
      if (!c || typeof c.command !== 'string') continue
      const key = c.command.trim().replace(/\s+/g, ' ')
      const s = by.get(key) || { command: key, runs: 0, seconds: 0, roles: {} }
      s.runs++
      s.seconds += Number.isInteger(c.seconds) ? c.seconds : 0
      s.roles[u.role] = (s.roles[u.role] || 0) + 1
      by.set(key, s)
    }
  }
  return [...by.values()].sort((a, b) => b.seconds - a.seconds || b.runs - a.runs)
}

// The part of [from, to] that fell inside the run's attempts. Time a stopped run spent waiting
// for a resume is not working time.
export function activeMs(run, from, to, now = Date.now(), slept = []) {
  const a = Date.parse(from)
  const b = Date.parse(to)
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0
  let ms = 0
  for (const h of run.history || []) {
    const start = Date.parse(h.startedAt)
    const end = h.endedAt ? Date.parse(h.endedAt) : now
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    const lo = Math.max(a, start)
    const hi = Math.min(b, end)
    if (hi > lo) ms += hi - lo - sleptWithin(slept, lo, hi)
  }
  return Math.max(0, ms)
}

// What earlier milestones in this repository took, from their recorded evidence: the working time
// from a milestone's first recorded step to its passing record (and the elapsed time, which also
// counts stops), its agent outputs, and its tokens. Tokens are measured from the agents'
// transcripts; runs from before that have only the workflow runtime's output count.
export function milestoneStats(root, runId, evs, run = readJSON(join(runDir(root, runId), 'run.json')), use = usage(root, runId)) {
  const stats = []
  const slept = sleeps(root, runId)
  for (const rec of evs.filter(e => e.role === 'recorder' && e.phase === 'milestone' && e.output && e.output.result && e.output.result.gatePassed === true)) {
    const id = rec.output.result.milestone
    const steps = evs.filter(e => e.milestone === id && e.role !== 'recorder' && e.at && e.at <= rec.at)
    if (!steps.length || !rec.at) continue
    const first = steps.reduce((m, e) => (e.at < m ? e.at : m), steps[0].at)
    const wall = Math.max(1, Math.round((Date.parse(rec.at) - Date.parse(first)) / 60000))
    const minutes = run ? Math.max(1, Math.round(activeMs(run, first, rec.at, Date.now(), slept) / 60000)) : wall
    const mine = use.filter(u => u.milestone === id)
    const measured = mine.length > 0
    const sum = sumUsage(mine)
    const worked = new Set(steps.map(e => e.agentId).filter(Boolean))
    stats.push({
      runId, id, at: rec.at, minutes, wallMinutes: wall, agents: steps.length,
      tokens: measured ? sum.output : Number.isInteger(rec.output.result.tokens) ? rec.output.result.tokens : null,
      inputTokens: measured ? sum.allInput : null,
      measured,
      // How many of the milestone's agents the numbers cover; earlier versions measured none.
      agentsMeasured: new Set(mine.map(u => u.agentId).filter(id => worked.has(id))).size,
      agentsWorked: worked.size,
    })
  }
  return stats
}

// What earlier single runs in this repository took, by path, from their stored results. Shown
// when a run starts, so the user can choose a path knowing its usual cost here.
export function runEstimate(root, exceptId) {
  const by = {}
  for (const id of listRuns(root)) {
    if (id === exceptId) continue
    const dir = runDir(root, id)
    const run = readJSON(join(dir, 'run.json'))
    const result = readJSON(join(dir, 'result.json'))
    if (!run || run.kind === 'roadmap' || !result || result.gatePassed !== true || !['light', 'full'].includes(result.path)) continue
    const minutes = Math.max(1, Math.round(run.history.reduce((s, h) => s + (h.durationMs || 0), 0) / 60000))
    const use = usage(root, id)
    ;(by[result.path] = by[result.path] || []).push({ minutes, agents: result.agentCalls, tokens: use.length ? sumUsage(use).output : result.tokensSpent })
  }
  const span = (list, key, unit) => {
    const v = list.map(x => x[key]).filter(Number.isInteger)
    if (!v.length) return ''
    const lo = Math.min(...v)
    const hi = Math.max(...v)
    return `${lo === hi ? lo : `${lo} to ${hi}`} ${unit}`
  }
  const parts = ['light', 'full'].filter(p => by[p]).map(path => [path, by[path]]).map(([path, list]) => `${path} path, ${list.length} run(s): ${[span(list, 'minutes', 'min'), span(list, 'agents', 'agent calls'), span(list, 'tokens', 'output tokens')].filter(Boolean).join(', ')}`)
  return parts.length ? `Passed runs in this repository before: ${parts.join('; ')}.` : ''
}

// The p-th percentile of ascending values by the nearest-rank method: the value at rank
// ceil(p / 100 * n), counted from 1. It is always one of the values, so minutes stay whole, and
// the median (p 50) of an even count is the lower of the two middle values.
export function percentile(sorted, p) {
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]
}

// How many recent milestones an estimate learns from: older ones were built by earlier versions
// and on a smaller project, and say less about the next one.
const ESTIMATE_SAMPLES = 20

// What a milestone usually takes in this repository, from its 20 most recently passed milestones:
// per measure the median and the middle half (25th to 75th percentile), so one tiny or huge
// milestone does not widen the range (#127). With fewer than 4 values the percentiles mean
// little, so the range is then the full one, and spread says which it is.
export function estimate(root) {
  const all = []
  for (const id of listRuns(root)) all.push(...milestoneStats(root, id, events(root, id)))
  if (!all.length) return null
  const recent = all.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).slice(-ESTIMATE_SAMPLES)
  let full = false
  const median = {}
  const range = key => {
    const v = recent.map(s => s[key]).filter(Number.isInteger).sort((a, b) => a - b)
    median[key] = v.length ? percentile(v, 50) : null
    if (!v.length) return null
    if (v.length < 4) {
      full = true
      return [v[0], v[v.length - 1]]
    }
    return [percentile(v, 25), percentile(v, 75)]
  }
  const out = { milestones: recent.length, minutes: range('minutes'), agents: range('agents'), tokens: range('tokens') }
  return { ...out, median, spread: full ? 'full range' : 'middle half' }
}

// The full workflow args (specification, plan, baseline, roadmap) can be tens of kilobytes on a
// resume. Instead of having the main session copy them into the Workflow call, they are stored
// with the run, and the session passes a small reference that the plugin's PreToolUse hook
// replaces with them (hook.mjs expandWorkflowArgs). The reference names the attempt, so a stale
// one is never expanded.
export function storeWorkflowArgs(args) {
  const root = args.repo.root
  const run = readJSON(join(runDir(root, args.runId), 'run.json'))
  const attempt = run ? run.history.length : 0
  writeJSON(join(runDir(root, args.runId), 'args.json'), { attempt, workflow: args.workflow, args })
  const out = { workflow: args.workflow, runId: args.runId, mode: args.mode, args: { areteloopArgs: { runId: args.runId, attempt } } }
  const lim = args.limits || {}
  const named = [lim.maxMinutes ? `${lim.maxMinutes} minutes` : '', ...TOKEN_LIMITS.filter(l => lim[l.key]).map(l => `${grouped(lim[l.key])} ${l.unit}`)].filter(Boolean)
  if (named.length) out.budget = { maxMinutes: lim.maxMinutes, maxTokens: lim.maxTokens, maxWorkTokens: lim.maxWorkTokens, maxTotalTokens: lim.maxTotalTokens, limits: named }
  if (args.path) out.path = args.path
  const past = args.workflow === 'areteloop:loop' ? runEstimate(root, args.runId) : ''
  if (past) out.estimate = past
  if (args.repo.runBranch) out.runBranch = args.repo.runBranch
  // prepare's warnings were stored with the args but never printed, so the user never saw them.
  if (Array.isArray(args.warnings) && args.warnings.length) out.warnings = args.warnings
  return out
}

// ---------------------------------------------------------------------------
// Keep-awake watcher (awake.mjs, #67)
// ---------------------------------------------------------------------------

const AWAKE_SCRIPT = fileURLToPath(new URL('./awake.mjs', import.meta.url))

// Starts the run's watcher unless the configuration turns it off or one is already running.
// Returns a line for the user: what keeps the machine awake, or how to do it by hand.
export function startKeepAwake(root, runId, { script = AWAKE_SCRIPT, extraArgs = [] } = {}) {
  const keepAwake = loadConfig(root).config.keepAwake
  if (keepAwake === false) return ''
  if (watcherPid(root, runId)) return ''
  const display = keepAwake === 'display'
  const how = process.platform === 'darwin' ? 'caffeinate' : process.platform === 'linux' ? 'systemd-inhibit' : ''
  const manual = process.platform === 'darwin' ? `run \`caffeinate ${display ? '-d -i' : '-i'}\` in a terminal while the run works` : 'keep the machine from sleeping while the run works'
  try {
    const child = spawn(process.execPath, [script, root, runId, ...extraArgs], { detached: true, stdio: 'ignore' })
    child.unref()
  } catch {
    return `Could not start the keep-awake watcher, so the machine may sleep and stop the run: ${manual}.`
  }
  if (!how) return `The machine is not kept awake on this platform: ${manual}.`
  const hint = !display ? ' The screen may still turn off and the session may lock; for checks that open a GUI, set "keepAwake": "display".'
    : how === 'caffeinate' ? ' It keeps the display on as well ("keepAwake": "display"), so checks that need an unlocked screen can run.'
    : ' "keepAwake": "display" is set, but whether it keeps the screen on here is unverified.'
  return `While the run works, ${how} keeps the machine from idle sleep; a closed laptop lid still sleeps it, so keep it open.${hint} Set "keepAwake": false in the areteloop configuration to turn this off.`
}

// The watcher's pid, when it is running for this run.
function watcherPid(root, runId) {
  const m = readJSON(join(runDir(root, runId), 'awake.json'))
  if (!m || !Number.isInteger(m.pid) || m.pid <= 1) return 0
  const r = spawnSync('ps', ['-p', String(m.pid), '-o', 'command='], { encoding: 'utf8' })
  return r.status === 0 && /awake\.mjs/.test(r.stdout) && r.stdout.includes(runId) ? m.pid : 0
}

export function stopKeepAwake(root, runId) {
  const pid = watcherPid(root, runId)
  if (pid) try { process.kill(pid, 'SIGTERM') } catch {}
  return !!pid
}

// ---------------------------------------------------------------------------
// The standalone runner's process (plugin/runner)
// ---------------------------------------------------------------------------

const runnerFile = (root, runId) => join(runDir(root, runId), 'runner.json')
export const runnerLog = (root, runId) => join(runDir(root, runId), 'runner.log')

// Records the process that works on the run's current attempt, so status can say whether it is still
// there and stop can end it. A pid alone may be reused, so its start time is kept with it.
export function noteRunner(root, runId, { pid, harness, log = null }) {
  const run = readJSON(join(runDir(root, runId), 'run.json'))
  writeJSON(runnerFile(root, runId), { pid, started: processStart(pid), harness, attempt: run ? run.history.length : 0, log })
}

// When a process started (ms), 0 when there is no such process, null when this process may not look:
// inside a coding tool's sandbox `ps` is refused.
function processStart(pid) {
  const r = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
  if (r.error || typeof r.status !== 'number') return null
  if (r.status !== 0) return 0
  return Date.parse(`${r.stdout.trim()} UTC`) || null
}

// The runner of a running run: { state: 'working' | 'gone' | 'unknown', pid, harness, log }, or null
// when no runner drives the current attempt (the Claude Code plugin does).
export function runnerOf(root, run) {
  if (!run || run.status !== 'running') return null
  const m = readJSON(runnerFile(root, run.runId))
  if (!m || !Number.isInteger(m.pid) || m.pid <= 1 || m.attempt !== run.history.length) return null
  const out = state => ({ state, pid: m.pid, harness: m.harness, log: m.log })
  try { process.kill(m.pid, 0) } catch (e) { if (e.code === 'ESRCH') return out('gone') }
  const started = processStart(m.pid)
  if (started === 0) return out('gone')
  if (started === null || !Number.isFinite(m.started) || !m.started) return out('unknown')
  // Linux derives the start time from the boot time, which can differ by a second between two reads.
  return out(Math.abs(started - m.started) <= 2000 ? 'working' : 'gone')
}

// Two runners in one working tree would build over each other.
function refuseWhileRunnerWorks(root, ids) {
  for (const id of ids) {
    if (typeof id !== 'string' || !SAFE_ID.test(id)) continue
    const r = runnerOf(root, readJSON(join(runDir(root, id), 'run.json')))
    if (r && r.state !== 'gone') throw new UserError(`Run ${id} is still being worked on by the areteloop runner (process ${r.pid}). Wait for it to finish, or stop it first.`)
  }
}

// How long stop waits for a runner to end the agents it started and exit; it gives them 2 seconds.
const RUNNER_STOP_MS = 10 * 1000

// Ends the run's runner, which ends its agents. Nothing else is changed until it is gone: an agent
// still working could commit after the run is marked stopped.
function stopRunner(root, run) {
  const r = runnerOf(root, run)
  if (!r || r.state === 'gone') return false
  if (r.state === 'unknown') throw new UserError(`Run ${run.runId} has a runner (process ${r.pid}) that cannot be checked from here, so nothing was changed. Run this outside the coding tool's sandbox.`)
  try { process.kill(r.pid, 'SIGTERM') } catch (e) { if (e.code !== 'ESRCH') throw new UserError(`The runner of run ${run.runId} (process ${r.pid}) could not be stopped (${e.code}); nothing was changed.`) }
  const wait = new Int32Array(new SharedArrayBuffer(4))
  for (const end = Date.now() + RUNNER_STOP_MS; Date.now() < end;) {
    if (runnerOf(root, run).state === 'gone') return true
    Atomics.wait(wait, 0, 0, 100)
  }
  throw new UserError(`The runner of run ${run.runId} (process ${r.pid}) did not end within ${RUNNER_STOP_MS / 1000} seconds; the run was not marked stopped.`)
}

function resolveBase(root, base, facts) {
  if (base) {
    const sha = git(['rev-parse', '--verify', '-q', `${base}^{commit}`], root, { allowFail: true })
    if (!sha) throw new UserError(`Unknown base "${base}".`)
    return sha
  }
  const def = facts.defaultBranch
  if (def && def !== facts.branch) {
    const mb = git(['merge-base', 'HEAD', def], root, { allowFail: true })
    if (mb) return mb
  }
  return git(['rev-parse', '--verify', '-q', 'HEAD~1'], root, { allowFail: true }) || facts.headSha
}

function dirty(facts) {
  return new UserError(`The working tree has uncommitted changes, and areteloop never overwrites them:\n${facts.dirtyFiles.map(f => `  ${f}`).join('\n')}\nCommit or stash them yourself, then start again.`)
}

function setCurrent(root, runId) {
  writeFileSync(currentFile(root), runId + '\n')
}

// ---------------------------------------------------------------------------
// Events (written by hooks/hook.mjs) and derived facts
// ---------------------------------------------------------------------------

export function events(root, runId) {
  return readJSONL(join(runDir(root, runId), 'events.jsonl'))
}

function latestOutput(root, runId, role, where = () => true) {
  const list = events(root, runId).filter(e => e.role === role && where(e))
  return list.length ? list[list.length - 1].output : null
}

// A planner output with tasks is a plan; one with only checks revises the latest plan's checks, and
// may add `newTasks` a resume answer asked for (#124).
const isPlan = e => (e.role === 'planner' && e.output && Array.isArray(e.output.tasks)) || (e.role === 'scoper' && e.output && e.output.plan && Array.isArray(e.output.plan.tasks))

// The latest revision of the latest plan's checks: a planner output with checks and no tasks.
function planRevision(evs) {
  const last = evs.findLastIndex(isPlan)
  return last < 0 ? null : evs.slice(last + 1).findLast(e => e.role === 'planner' && e.output && Array.isArray(e.output.checks) && !Array.isArray(e.output.tasks)) || null
}

function latestPlan(evs) {
  let idx = -1
  evs.forEach((e, i) => { if (isPlan(e)) idx = i })
  if (idx < 0) return null
  const revision = planRevision(evs)
  const plan = evs[idx].role === 'scoper' ? evs[idx].output.plan : evs[idx].output
  const added = evs.slice(idx + 1).filter(e => e.role === 'planner' && e.output && Array.isArray(e.output.newTasks)).flatMap(e => e.output.newTasks)
  const tasks = added.length ? { tasks: plan.tasks.concat(added) } : {}
  return revision ? { ...plan, ...tasks, checks: revision.output.checks } : plan
}

// The latest pass of the checks. A check that ran past its time limit runs again on its own in the
// same iteration, so the pass is every tester output of that iteration, the later result winning.
// Checks the plan made optional are marked, so they are not read as verified constraints (issue #46).
function latestVerification(evs, last) {
  const same = e => e.role === 'tester' && e.phase === last.phase && e.iteration === last.iteration && e.milestone === last.milestone
  const checks = []
  for (const e of evs.filter(same)) {
    for (const c of (e.output && e.output.checks) || []) {
      const at = checks.findIndex(x => x.name === c.name)
      if (at < 0) checks.push(c)
      else checks[at] = c
    }
  }
  const plan = latestPlan(evs.filter(e => e.milestone === last.milestone))
  const optional = new Set(plan && Array.isArray(plan.checks) ? plan.checks.filter(c => c.required === false).map(c => c.name) : [])
  return Object.assign({}, last.output, { checks: checks.map(c => optional.has(c.name) ? Object.assign({}, c, { optional: true }) : c) })
}

// Events after the latest plan; task ids restart with every plan, so older ones do not count.
// A revision of the checks keeps the plan's tasks, so it does not restart them.
function afterLastPlan(evs) {
  let start = 0
  evs.forEach((e, idx) => { if (isPlan(e)) start = idx + 1 })
  return evs.slice(start)
}

function completedTasks(run) {
  return completedFrom(afterLastPlan(events(run.repo.root, run.runId)), workKept(run))
}

// Tasks finished in the main tree, plus worktree lanes that were merged into it.
// An unmerged worktree result does not count: its work is not on the run branch, and neither
// does one whose commit is no longer on it (`kept`, for runs with registered repositories).
function completedFrom(evs, kept = () => true) {
  const done = new Set()
  for (const e of evs) {
    if (e.role !== 'builder' || e.phase !== 'build' || !kept(e)) continue
    const o = e.output
    // An integration of several lanes (0.4) or of one lane (earlier versions).
    const merged = o.lanes && typeof o.lanes === 'object' ? Object.values(o.lanes) : Array.isArray(o.taskIds) ? [o] : null
    if (merged) {
      for (const l of merged) if (l && Array.isArray(l.taskIds) && l.merged === true && l.conflict !== true) for (const id of l.taskIds) done.add(id)
      continue
    }
    if (!Array.isArray(o.completedTaskIds) || o.status === 'failed') continue
    if (String(o.worktreePath || '').includes('/.claude/worktrees/')) continue
    for (const id of o.completedTaskIds) done.add(id)
  }
  return [...done]
}

// ---------------------------------------------------------------------------
// finish / note / status
// ---------------------------------------------------------------------------

const RESULT_KEYS = ['status', 'terminationReason', 'detail', 'shipped', 'gatePassed', 'phase', 'iterations', 'agentCalls', 'modelFallbacks', 'head', 'completedTaskIds', 'unresolved', 'preexistingFailures', 'localIntegration', 'nextSteps', 'summary', 'prUrl', 'simplifyOutcome', 'ship', 'simplify', 'trace', 'tokensSpent', 'milestoneStats', 'path']

// The report the workflow's recorder step returned, as recorded by the hook, if it is newer
// than the start of the current phase invocation.
export function recordedReport(root, runId, since) {
  const list = events(root, runId).filter(e => e.role === 'recorder' && e.output && e.output.report && (!since || e.at >= since))
  return list.length ? list[list.length - 1].output.report : null
}

export function finish(runId, fallback, cwd) {
  const root = mainRoot(cwd)
  if (!root) throw new UserError('Not inside a git repository.')
  if (!SAFE_ID.test(String(runId))) throw new UserError(`Unknown run id "${runId}".`)
  const dir = runDir(root, runId)
  const run = readJSON(join(dir, 'run.json'))
  if (!run) throw new UserError(`Run ${runId} was not found.`)
  const startedAt = run.history[run.history.length - 1].startedAt
  const result = recordedReport(root, runId, startedAt) || (typeof fallback === 'function' ? fallback() : fallback)
  if (!validResult(result)) {
    throw new UserError('No final report was recorded for this run. Pass the workflow result JSON on stdin, with at least "status" and "terminationReason".')
  }
  finalizeRun(root, runId, result)
  return status(runId, cwd)
}

function validResult(r) {
  return !!r && typeof r === 'object' && typeof r.status === 'string' && typeof r.terminationReason === 'string'
}

// Stores a run's final result. Called by the hook when the workflow's report is recorded, and by
// finish as a fallback. Idempotent: storing the same outcome twice changes nothing.
export function finalizeRun(root, runId, result) {
  const dir = runDir(root, runId)
  const run = readJSON(join(dir, 'run.json'))
  if (!run || !validResult(result)) return false
  const last = run.history[run.history.length - 1]
  if (last.endedAt && last.status === result.status && last.terminationReason === result.terminationReason) return false
  const kept = {}
  for (const k of RESULT_KEYS) if (result[k] !== undefined) kept[k] = result[k]
  const endedAt = new Date().toISOString()
  last.endedAt = endedAt
  last.durationMs = Date.parse(endedAt) - Date.parse(last.startedAt)
  last.status = kept.status
  last.terminationReason = kept.terminationReason
  const clean = redact(kept)
  appendJSONL(join(dir, 'results.jsonl'), { at: endedAt, ...clean })
  writeJSON(join(dir, 'result.json'), clean)
  run.status = kept.status === 'done' ? 'idle' : kept.status
  run.terminationReason = kept.terminationReason
  // A tester that never reported leaves the screen marked: the run's end is its end too.
  delete run.screen
  // A workflow that refused its arguments dispatched nothing, so the run is as it was before the
  // attempt: a finished run stays finished (#105). The attempt itself stays in the history.
  if (kept.terminationReason === 'invalid_args' && last.before && typeof last.before.status === 'string') {
    run.status = last.before.status
    if (last.before.terminationReason) run.terminationReason = last.before.terminationReason
    else delete run.terminationReason
  }
  writeJSON(join(dir, 'run.json'), run)
  if (readCurrent(root) === runId) rmSync(currentFile(root), { force: true })
  removePieces(root, runId)
  cleanupWorktrees(root, runId)
  removeScratch(run)
  releaseParticipants(run)
  stopKeepAwake(root, runId)
  notify(root, runId, clean)
  return true
}

// The user's notifyCommand (from their own configuration only) runs when a run ends or is
// stopped, so a run waiting for an answer is not found only by polling (issue #33). It gets the
// facts in environment variables, never in the command text, and it cannot affect the run.
const NOTIFY_TIMEOUT_MS = 10000

// ---------------------------------------------------------------------------
// A newer plugin installed while a run works (#69)
// ---------------------------------------------------------------------------

// True when version a is newer than b (numeric dot parts; anything else compares as not newer).
export function newerVersion(a, b) {
  const parse = v => (/^\d+(\.\d+)*$/.test(String(v)) ? String(v).split('.').map(Number) : null)
  const x = parse(a)
  const y = parse(b)
  if (!x || !y) return false
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0)
  }
  return false
}

// A workflow keeps the script it started with, so a plugin update reaches a running run only when
// it is resumed. The line that says so, or '' when the run is not running on an older version.
export function newerPluginNote(run, installed = PLUGIN_VERSION) {
  if (!run || run.status !== 'running') return ''
  const attempt = run.history && run.history[run.history.length - 1]
  const running = attempt && attempt.pluginVersion
  if (!running || !newerVersion(installed, running)) return ''
  const stop = run.kind === 'roadmap' ? '/areteloop:stop --after-milestone' : '/areteloop:stop'
  return `areteloop ${installed} is installed, but this run is on ${running}, so the newer version does not apply to it. To switch: ${stop}, then /areteloop:resume.`
}

// Called by the hook as it records each step: the first time a newer plugin is seen, the run
// records it in run.json and the user's notifyCommand runs, once per installed version.
// Checks that take the screen (#126): every one any plan or revision of the run marked usesScreen,
// in any milestone, so a carried check is known too.
export function screenChecks(evs) {
  const out = []
  for (const e of evs) {
    if (!['planner', 'scoper'].includes(e.role) || !e.output) continue
    const checks = e.role === 'scoper' ? e.output.plan && e.output.plan.checks : e.output.checks
    for (const c of Array.isArray(checks) ? checks : []) {
      if (c && c.usesScreen === true && typeof c.command === 'string' && !out.some(x => x.name === c.name && x.command === c.command)) out.push({ name: c.name, command: c.command })
    }
  }
  return out
}

// The user hears when a check takes the screen and when it is free again, once each: run.json holds
// which tester took it. Started from the hook, which sees the tester's command before it runs.
export function takeScreen(root, runId, agentId, checks) {
  const path = join(runDir(root, runId), 'run.json')
  const run = readJSON(path)
  if (!run || run.screen || !checks.length) return false
  run.screen = { since: new Date().toISOString(), agentId: agentId || null, checks }
  writeJSON(path, run)
  notify(root, runId, { status: 'running', terminationReason: 'screen_taken', detail: `Checks that take the screen, keyboard and mouse started: ${checks.join(', ')}. areteloop tells you when they finish.` })
  return true
}

export function freeScreen(root, runId, agentId) {
  const path = join(runDir(root, runId), 'run.json')
  const run = readJSON(path)
  if (!run || !run.screen || (agentId !== undefined && run.screen.agentId !== agentId)) return false
  const { since, checks } = run.screen
  delete run.screen
  writeJSON(path, run)
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(since)) / 60000))
  notify(root, runId, { status: 'running', terminationReason: 'screen_free', detail: `The screen is free again: ${checks.join(', ')} finished after ${minutes} min.` })
  return true
}

// A roadmap milestone that has worked past the upper end of the estimate the user was given when
// the roadmap started or resumed (#127): said once per milestone, through notifyCommand, with where
// it is and which checks take the time. That is when a user decides whether to go on.
export function noteOverEstimate(root, runId, milestone, iteration) {
  if (typeof milestone !== 'string') return ''
  const dir = runDir(root, runId)
  const run = readJSON(join(dir, 'run.json'))
  if (!run || run.kind !== 'roadmap' || run.status !== 'running' || (run.overEstimate || []).includes(milestone)) return ''
  const stored = readJSON(join(dir, 'args.json'))
  const est = stored && stored.args && stored.args.estimate
  if (!est || !Array.isArray(est.minutes) || !Number.isInteger(est.minutes[1])) return ''
  const mine = events(root, runId).filter(e => e.milestone === milestone && typeof e.at === 'string')
  if (!mine.length) return ''
  const first = mine.reduce((m, e) => (e.at < m ? e.at : m), mine[0].at)
  const minutes = Math.round(activeMs(run, first, new Date().toISOString(), Date.now(), sleeps(root, runId)) / 60000)
  if (minutes <= est.minutes[1]) return ''
  const longest = new Map()
  for (const e of mine.filter(x => x.role === 'tester' && x.output && Array.isArray(x.output.checks))) {
    for (const c of e.output.checks) if (c && Number.isInteger(c.durationSeconds) && !(longest.get(c.name) >= c.durationSeconds)) longest.set(c.name, c.durationSeconds)
  }
  const slow = [...longest].filter(([, s]) => s >= 60).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([name, s]) => `${name} about ${Math.round(s / 60)} min`)
  const range = est.minutes[0] === est.minutes[1] ? `${est.minutes[1]}` : `${est.minutes[0]} to ${est.minutes[1]}`
  const line = `Milestone ${milestone} has worked ${minutes} min, past the usual ${range} min for a milestone here. It is in iteration ${iteration}${slow.length ? `, and its slowest checks took ${slow.join(', ')}` : ''}.`
  run.overEstimate = [...(run.overEstimate || []), milestone]
  writeJSON(join(dir, 'run.json'), run)
  notify(root, runId, { status: 'running', terminationReason: 'over_estimate', detail: line })
  return line
}

export function noteNewerPlugin(root, runId, installed = PLUGIN_VERSION) {
  const path = join(runDir(root, runId), 'run.json')
  const run = readJSON(path)
  const line = newerPluginNote(run, installed)
  if (!line || (run.newerPlugin && run.newerPlugin.installed === installed)) return ''
  const attempt = run.history[run.history.length - 1]
  run.newerPlugin = { installed, running: attempt.pluginVersion, at: new Date().toISOString() }
  writeJSON(path, run)
  notify(root, runId, { status: 'running', terminationReason: 'newer_plugin_installed', detail: line })
  return line
}

export function notify(root, runId, result) {
  const command = loadConfig(root).config.notifyCommand
  if (!command) return false
  const detail = String(result.detail || '').split('\n')[0].slice(0, 300)
  try {
    const r = spawnSync(command, {
      shell: true,
      cwd: root,
      stdio: 'ignore',
      timeout: NOTIFY_TIMEOUT_MS,
      env: { ...process.env, ARETELOOP_RUN_ID: runId, ARETELOOP_STATUS: String(result.status || ''), ARETELOOP_REASON: String(result.terminationReason || ''), ARETELOOP_DETAIL: redact(detail), ARETELOOP_REPO: root },
    })
    return r.status === 0
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Build worktrees
// ---------------------------------------------------------------------------

const WORKFLOW_ID = /^wf_[A-Za-z0-9-]{6,80}$/

// The worktrees and worktree-* branches that this run's workflows created for parallel builders.
// Claude Code names them <workflow run id>-<agent number> in .claude/worktrees/; a nested
// milestone loop uses its parent's id. A merged lane is removed by the workflow itself, so what
// is left is a lane that failed, conflicted or was interrupted, and the workflow rebuilt that
// work in the main tree. Other workflows' and the user's own worktrees are never touched.
export function cleanupWorktrees(root, runId) {
  const run = readJSON(join(runDir(root, runId), 'run.json'))
  if (!run) return []
  const ids = new Set((run.history || []).map(h => h.workflowRunId).filter(id => WORKFLOW_ID.test(String(id || ''))))
  for (const e of events(root, runId)) {
    const m = e.role === 'builder' && /\/\.claude\/worktrees\/(wf_[A-Za-z0-9-]+)-\d+$/.exec(String((e.output && e.output.worktreePath) || ''))
    if (m && WORKFLOW_ID.test(m[1])) ids.add(m[1])
  }
  if (!ids.size) return []
  const ours = name => [...ids].some(id => name.startsWith(`${id}-`) && /^\d+$/.test(name.slice(id.length + 1)))
  const base = join(realpathSync(root), '.claude', 'worktrees')
  const removed = []
  const listed = git(['worktree', 'list', '--porcelain'], root, { allowFail: true }) || ''
  for (const block of listed.split('\n\n')) {
    const path = (/^worktree (.+)$/m.exec(block) || [])[1]
    if (!path || !existsSync(path)) continue
    const real = realpathSync(path)
    const name = real.slice(base.length + 1)
    if (!real.startsWith(base + sep) || name.includes(sep) || !ours(name)) continue
    // Twice --force: a worktree an interrupted agent left locked is still this run's own.
    if (git(['worktree', 'remove', '--force', '--force', real], root, { allowFail: true }) !== null) removed.push(`.claude/worktrees/${name}`)
  }
  git(['worktree', 'prune'], root, { allowFail: true })
  const branches = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/worktree-wf_*'], root, { allowFail: true }) || ''
  for (const b of branches.split('\n').filter(Boolean)) {
    if (ours(b.slice('worktree-'.length)) && git(['branch', '-D', b], root, { allowFail: true }) !== null) removed.push(b)
  }
  return removed
}

// An attempt whose workflow never recorded a result: it was cancelled, or the session ended or
// the computer slept. It is closed at its last recorded step, or at `endedAt` for an explicit stop.
// Pieces of a record that never became complete (hook.mjs collectPiece): nothing else ever reads
// them, and they are redacted only once they are whole.
function removePieces(root, runId) {
  rmSync(join(runDir(root, runId), 'pieces'), { recursive: true, force: true })
}

function closeOpenAttempt(root, run, reason, endedAt) {
  removePieces(root, run.runId)
  const last = run.history[run.history.length - 1]
  if (!last || last.endedAt) return
  const steps = events(root, run.runId).filter(e => e.at && e.at >= last.startedAt)
  last.endedAt = endedAt || (steps.length ? steps[steps.length - 1].at : last.startedAt)
  last.durationMs = Math.max(0, Date.parse(last.endedAt) - Date.parse(last.startedAt))
  last.status = 'stopped'
  last.terminationReason = reason
}

export function stop(runId, cwd, { afterMilestone = false } = {}) {
  const root = mainRoot(cwd)
  if (!root) throw new UserError('Not inside a git repository.')
  const id = runId || readCurrent(root) || listRuns(root)[0]
  if (!id) throw new UserError('There is no areteloop run in this repository.')
  if (!SAFE_ID.test(id)) throw new UserError(`Unknown run id "${id}".`)
  const path = join(runDir(root, id), 'run.json')
  const run = readJSON(path)
  if (!run) throw new UserError(`Run ${id} was not found.`)
  if (run.status !== 'running') return `Run ${id} is not running (status ${run.status}); nothing was changed.`
  if (afterMilestone) {
    // The workflow keeps running: the plugin hook makes the next milestone record carry the request,
    // and the roadmap ends there, after the current milestone's gate (issue #47).
    if (run.kind !== 'roadmap') throw new UserError(`Run ${id} is not a roadmap, so it has no milestones to stop after. Use /areteloop:stop to stop it now.`)
    run.stopAfterMilestone = true
    writeJSON(path, run)
    return `Run ${id} will stop after the milestone in progress passes or fails its quality gate. Nothing else changes; /areteloop:resume builds the next milestone later.`
  }
  const ended = stopRunner(root, run)
  // The runner may have finished the run in the meantime: its own result stands.
  if (ended && readJSON(path).status !== 'running') return `Run ${id} ended before it could be stopped.\n\n${status(id, cwd)}`
  closeOpenAttempt(root, run, 'stopped_by_user', new Date().toISOString())
  run.status = 'stopped'
  run.terminationReason = 'stopped_by_user'
  delete run.screen
  writeJSON(path, run)
  if (readCurrent(root) === id) rmSync(currentFile(root), { force: true })
  const removed = cleanupWorktrees(root, id)
  removeScratch(run)
  // Its commits and run branches stay in every repository; only its markers go.
  releaseParticipants(run)
  stopKeepAwake(root, id)
  notify(root, id, { status: 'stopped', terminationReason: 'stopped_by_user', detail: '' })
  return [`Run ${id} is marked stopped.${ended ? ' Its runner and the agents it started were ended.' : ''}${removed.length ? ` Removed its leftover build worktrees: ${removed.join(', ')}.` : ''}`, '', status(id, cwd)].join('\n')
}

export function note(runId, pair, cwd) {
  const root = mainRoot(cwd)
  const m = /^(workflowRunId)=([A-Za-z0-9_-]{1,80})$/.exec(pair || '')
  if (!m) throw new UserError('note accepts workflowRunId=<id>.')
  const path = join(runDir(root, runId), 'run.json')
  const run = readJSON(path)
  if (!run) throw new UserError(`Run ${runId} was not found.`)
  run.history[run.history.length - 1][m[1]] = m[2]
  writeJSON(path, run)
  return `noted ${m[1]} for ${runId}`
}

export function statusData(runId, cwd) {
  const root = mainRoot(cwd)
  if (!root) throw new UserError('Not inside a git repository.')
  const id = runId || readCurrent(root) || listRuns(root)[0]
  if (!id) return null
  const dir = runDir(root, id)
  const run = readJSON(join(dir, 'run.json'))
  if (!run) throw new UserError(`Run ${id} was not found.`)
  const ev = events(root, id)
  let use = usage(root, id)
  if (backfillUsage(root, id, run, ev, use)) use = usage(root, id)
  const result = readJSON(join(dir, 'result.json'))
  const byRole = {}
  for (const e of ev) byRole[e.role] = (byRole[e.role] || 0) + 1
  const lastEvent = ev[ev.length - 1] || null
  const laneSeeds = laneSeedsOf(dir)
  const activity = run.status === 'running' ? activityOf(dir, run.history[run.history.length - 1], ev, lastEvent) : null
  const lastTestEvent = [...ev].reverse().find(e => e.role === 'tester')
  const lastTest = lastTestEvent ? { output: latestVerification(ev, lastTestEvent) } : null
  const verdicts = ev.filter(e => e.role === 'judge').map(e => ({ iteration: e.iteration, milestone: e.milestone, verdict: e.output.verdict, rootCause: e.output.rootCause }))
  const durationMs = run.history.reduce((s, h) => s + (h.durationMs || 0), 0)
  const attempt = run.history[run.history.length - 1]
  const running = run.status === 'running'
  // result.json belongs to the current attempt only if that attempt ended with it. Otherwise it
  // describes an earlier attempt and must not be shown as the run's current detail.
  const current = !!(result && attempt.endedAt && attempt.status === result.status && attempt.terminationReason === result.terminationReason)
  const previous = result && !current ? [...run.history].reverse().find(h => h.endedAt && h.status === result.status && h.terminationReason === result.terminationReason) : null
  let milestones = null
  let remaining = null
  if (run.kind === 'roadmap') {
    const rm = [...ev].reverse().find(e => e.role === 'roadmapper')
    const results = ev.filter(e => e.role === 'recorder' && e.phase === 'milestone' && e.output.result)
    const passed = new Set(results.filter(e => e.output.result.gatePassed === true).map(e => e.output.result.milestone))
    // Milestones run in order, so a running roadmap is working on the first one not yet passed.
    const active = rm && running ? rm.output.milestones.find(m => !passed.has(m.id)) : null
    const stats = milestoneStats(root, id, ev, run, use)
    milestones = rm ? rm.output.milestones.map(m => {
      const last = [...results].reverse().find(e => e.output.result.milestone === m.id)
      const r = last && last.output.result
      let state = 'pending'
      if (passed.has(m.id)) state = 'passed'
      else if (active && active.id === m.id) state = r && !(last.at >= attempt.startedAt) ? `retrying (last attempt: ${r.terminationReason})` : 'in progress'
      else if (r) state = `${PAUSED.includes(r.terminationReason) ? 'paused' : 'failed'} (${r.terminationReason})`
      const st = stats.find(x => x.id === m.id)
      // "tasks N, lanes M" from the milestone's record (#74); while it runs, the task count of its plan.
      const plan = latestPlan(ev.filter(e => e.milestone === m.id))
      const shape = r && typeof r.shape === 'string' && r.shape ? r.shape : plan ? `tasks ${plan.tasks.length}` : ''
      return { id: m.id, title: m.title, ...(Array.isArray(m.repos) ? { repos: m.repos.filter(x => typeof x === 'string') } : {}), state, shape, minutes: st ? st.minutes : null, wallMinutes: st ? st.wallMinutes : null, agents: st ? st.agents : null, tokens: st ? st.tokens : null, inputTokens: st ? st.inputTokens : null, measured: st ? st.measured : false, agentsMeasured: st ? st.agentsMeasured : 0, agentsWorked: st ? st.agentsWorked : 0 }
    }) : []
    // What the unfinished milestones of a running roadmap would take at the usual pace here (#127):
    // their count times the median, and times the ends of the estimate's range.
    const left = milestones.filter(m => m.state !== 'passed').length
    const est = running && left > 0 ? estimate(root) : null
    if (est && est.minutes && Number.isInteger(est.median.minutes)) {
      remaining = { milestones: left, minutes: left * est.median.minutes, range: [left * est.minutes[0], left * est.minutes[1]], samples: est.milestones, spread: est.spread }
    }
  }
  // How long the checks of the last complete test pass took: every tester step of the iteration the
  // judge last saw, as a pass runs in stages (#125). The judge is called only once every required
  // check ran, so a pass still in its fast stage, or one that stopped early, is never taken for one.
  const lastPassEvent = [...ev].reverse().find(e => e.role === 'judge')
  const passChecks = lastPassEvent ? ev.filter(e => e.role === 'tester' && e.phase === 'test' && e.milestone === lastPassEvent.milestone && e.iteration === lastPassEvent.iteration && e.output && Array.isArray(e.output.checks)).flatMap(e => e.output.checks) : []
  const passSeconds = passChecks.reduce((sum, c) => sum + (c && Number.isInteger(c.durationSeconds) && c.durationSeconds > 0 ? c.durationSeconds : 0), 0) || null
  const head = run.repo.runBranch && git(['rev-parse', '--verify', '-q', `refs/heads/${run.repo.runBranch}`], root, { allowFail: true })
  const change = head && head !== run.repo.baseSha ? diffSplit(root, run.repo.baseSha, head) : null
  const promisesUsers = ev.some(e => e.role === 'definer' && e.output && Array.isArray(e.output.userVisibleChanges) && e.output.userVisibleChanges.length > 0)
  const slept = sleeps(root, id)
  const budgetUse = { elapsedMs: elapsedMs(run, Date.now(), slept), sleptMs: sleptWithin(slept, -Infinity, Infinity), tokens: sumUsage(use).output, maxMinutes: run.limits && run.limits.maxMinutes, maxTokens: run.limits && run.limits.maxTokens, tokenLimits: TOKEN_LIMITS.filter(l => run.limits && run.limits[l.key]).map(l => ({ key: l.key, label: l.label, limit: run.limits[l.key], used: l.of(sumUsage(use)) })), lastRole: lastContributor(use) }
  const usageData = use.length ? { total: sumUsage(use), byRole: byRoleUsage(use), commands: commandStats(use), coverage: usageCoverage(run, ev, use) } : null
  // Where each registered repository stands now. A read-only repository that moved was read at
  // the commit recorded when the run started; status says so instead of hiding it.
  // For each run branch: where the run recorded it, whether it moved since, and the HEAD the latest
  // test pass ran with, so the gate's state can be read per repository.
  const states = run.repos ? (run.repo.runBranch ? branchStates(run, ev) : []) : []
  const tester = [...ev].reverse().find(e => e.role === 'tester' && e.output && typeof e.output.headSha === 'string')
  const testedAt = id => !tester ? null : run.repos.find(r => r.id === id).primary ? tester.output.headSha : (tester.output.heads && typeof tester.output.heads[id] === 'string' ? tester.output.heads[id] : null)
  const repos = run.repos ? run.repos.map(r => {
    const now = existsSync(r.root) ? git(['rev-parse', '--verify', '-q', 'HEAD'], r.root, { allowFail: true }) : null
    const out = { id: r.id, root: r.root, primary: r.primary, access: r.access, visibility: r.visibility, startHead: r.headSha, head: now, present: !!now }
    if (!r.primary && r.runBranch && now) {
      out.runBranch = r.runBranch
      out.baseSha = r.baseSha
      out.branch = git(['symbolic-ref', '--short', '-q', 'HEAD'], r.root, { allowFail: true })
      out.commits = Number(git(['rev-list', '--count', `${r.baseSha}..${r.runBranch}`], r.root, { allowFail: true }) || 0)
    }
    const st = states.find(x => x.id === r.id)
    if (st && st.tip) {
      Object.assign(out, { branchHead: st.tip, recordedHead: st.recorded, moved: st.moved })
      const t = testedAt(r.id)
      if (t) out.testedHead = t
      out.tested = !!t && st.tip.startsWith(t.toLowerCase())
    }
    return out
  }) : undefined
  // What stands in the way of /areteloop:resume, and what it would do differently, for a run that
  // is not running and not finished. The same checks refuse or inform the resume itself.
  let recovery
  if (run.repos && !['running', 'ready', 'shipped'].includes(run.status)) {
    const problems = [...goneRepos(run)]
    if (!problems.length) {
      if (run.repo.runBranch && !git(['rev-parse', '--verify', '-q', `refs/heads/${run.repo.runBranch}`], root, { allowFail: true })) problems.push(`Repository "${run.repos.find(r => r.primary).id}" no longer has the run branch ${run.repo.runBranch} (${root}). Restore it, or start a new run.`)
      problems.push(...participantProblems(run))
    }
    recovery = { problems, notes: problems.length ? [] : repoChanges(run, ev).notes }
  }
  return { repos, recovery, change, promisesUsers, budget: budgetUse, usage: usageData, run, dir, events: ev.length, byRole, lastEvent, activity, laneSeeds, lastTest: lastTest ? lastTest.output : null, lastTestAt: lastTestEvent ? { phase: lastTestEvent.phase, iteration: lastTestEvent.iteration, milestone: lastTestEvent.milestone } : null, verdicts, result: current ? result : null, previousResult: previous ? { status: result.status, terminationReason: result.terminationReason, phase: previous.phase, endedAt: previous.endedAt } : null, attempt, durationMs, milestones, remaining, passSeconds, runner: runnerOf(root, run) }
}

// Usage of agents the hook did not measure: attempts on versions before 0.4.1, or a hook that did
// not run. Their transcripts are found by agent id under Claude Code's project directory for this
// repository (<config dir>/projects/<path with every other character as ->/<session>/subagents/
// workflows/<workflow run id>/agent-<agent id>.jsonl; docs/RESEARCH.md), read the same defensive
// way as the hook reads them, and kept only when their stamp names this run. Agents of the attempt
// in progress are left to the hook, which records them when they stop.
export function backfillUsage(root, runId, run, ev, use) {
  const have = new Set(use.map(u => u.agentId).filter(Boolean))
  const current = run.status === 'running' ? run.history[run.history.length - 1] : null
  const missing = new Map()
  for (const e of ev) {
    if (typeof e.agentId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(e.agentId) || have.has(e.agentId) || missing.has(e.agentId)) continue
    if (current && !(e.at < current.startedAt)) continue
    missing.set(e.agentId, e)
  }
  if (!missing.size) return 0
  const base = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  const real = (() => { try { return realpathSync(root) } catch { return root } })()
  const dirsOf = path => { try { return readdirSync(path, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { return [] } }
  let added = 0
  for (const project of [...new Set([root, real].map(p => join(base, p.replace(/[^A-Za-z0-9]/g, '-'))))]) {
    for (const session of dirsOf(project)) {
      const flows = join(project, session, 'subagents', 'workflows')
      for (const flow of dirsOf(flows)) {
        for (const [agentId, e] of [...missing]) {
          const file = join(flows, flow, `agent-${agentId}.jsonl`)
          let st
          try { st = lstatSync(file) } catch { continue }
          if (!st.isFile() || st.size > MAX_TRANSCRIPT_BYTES) continue
          const u = summarizeTranscript(readFileSync(file, 'utf8'))
          if (!u || u.runId !== runId) continue
          const { runId: _, ...rest } = u
          appendJSONL(join(runDir(root, runId), 'usage.jsonl'), redact({ at: u.endedAt || new Date().toISOString(), role: e.role, agentId, backfilled: true, ...rest }))
          missing.delete(agentId)
          added++
        }
        if (!missing.size) return added
      }
    }
  }
  return added
}

// How much of the run the token numbers cover: agents that recorded output, and attempts in which
// any did, against those whose usage was measured. Runs from before 0.4.1, and agents whose
// transcripts were gone, were never measured, and the numbers must say so (issue #48).
function usageCoverage(run, ev, use) {
  const worked = new Set(ev.map(e => e.agentId).filter(Boolean))
  const measuredIds = new Set(use.map(u => u.agentId).filter(id => worked.has(id)))
  const inAttempt = (h, at) => at && at >= h.startedAt && (!h.endedAt || at <= h.endedAt)
  const attempts = run.history.filter(h => ev.some(e => inAttempt(h, e.at)))
  const measuredAttempts = attempts.filter(h => ev.some(e => inAttempt(h, e.at) && measuredIds.has(e.agentId)))
  return { agents: worked.size, agentsMeasured: measuredIds.size, attempts: attempts.length, attemptsMeasured: measuredAttempts.length }
}

function byRoleUsage(list) {
  const roles = {}
  for (const u of list) (roles[u.role] = roles[u.role] || []).push(u)
  return Object.entries(roles).map(([role, l]) => ({ role, ...sumUsage(l) })).sort((a, b) => b.allInput - a.allInput)
}

const STALE_MS = 30 * 60 * 1000

// What the run is doing between recorded steps (#87): the commands agents started in this attempt
// that have not ended, from the hook's Bash timings, and the last command seen after the last
// recorded step. Agents whose output is already recorded have finished, so their open calls (a
// hook that never saw the end) are not shown as running.
function activityOf(dir, attempt, ev, lastEvent) {
  const since = attempt && attempt.startedAt
  const lines = readJSONL(join(dir, 'timings.jsonl')).filter(l => l && typeof l.at === 'string' && (!since || l.at >= since))
  const done = new Set(ev.map(e => e.agentId).filter(Boolean))
  const ended = new Set(lines.filter(l => l.edge === 'end').map(l => l.toolUseId))
  const running = lines
    .filter(l => l.edge === 'start' && !ended.has(l.toolUseId) && !(l.agentId && done.has(l.agentId)))
    .map(l => ({ role: l.role || 'tester', command: oneLine(l.command), startedAt: l.at }))
  const after = lines.filter(l => !lastEvent || !lastEvent.at || l.at > lastEvent.at)
  const last = after[after.length - 1]
  return { running, last: last ? { role: last.role || 'tester', at: last.at } : null }
}

// What the run's parallel lanes got from the main checkout (seed.mjs, `laneSeed`): per directory, how
// many lanes have a clone of it, and why others do not.
function laneSeedsOf(dir) {
  const files = existsSync(join(dir, 'seeds')) ? readdirSync(join(dir, 'seeds')).sort() : []
  const byPath = new Map()
  for (const f of files) {
    for (const d of (readJSON(join(dir, 'seeds', f)) || {}).directories || []) {
      if (!byPath.has(d.path)) byPath.set(d.path, { path: d.path, lanes: 0, seconds: 0, skipped: {} })
      const p = byPath.get(d.path)
      if (d.skipped) p.skipped[d.skipped] = (p.skipped[d.skipped] || 0) + 1
      else { p.lanes++; p.seconds = Math.max(p.seconds, d.seconds) }
    }
  }
  return [...byPath.values()]
}

function oneLine(command) {
  const c = String(command || '').replace(/\s+/g, ' ').trim()
  return c.length > 80 ? `${c.slice(0, 77)}...` : c
}

// Test files by the common conventions: test directories, *.test.* and *.spec.*, Go and Python test files.
const TEST_PATH = /(^|\/)(tests?|__tests__|specs?|e2e)\/|\.(test|spec)\.[A-Za-z0-9]+$|_test\.go$|(^|\/)test_[^/]+\.py$/

// How much of a run's change is product code and how much is tests, from git. Shown in status
// only: it is a signal for the reader, never a gate condition.
// Lockfiles and generated files are neither product code nor tests: a scaffolding milestone's
// package-lock.json made a change read as "+15758 product code, 2% tests" (issue #56).
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|Podfile\.lock|pubspec\.lock|flake\.lock|gradle\.lockfile|packages\.lock\.json)$/

// Documentation and recorded evidence (benchmark JSON, logs under docs/) are neither product code
// nor tests: a run that recorded its benchmark results under docs/ read as mostly product code
// (issue #107). They are counted apart and left out of the test share.
const DOC_EXT = /\.(md|mdx|markdown|rst|adoc|txt)$/i
const DOC_DIR = /^docs\//

export function diffSplit(root, base, head) {
  const out = git(['diff', '--numstat', `${base}...${head}`], root, { allowFail: true })
  if (out === null) return null
  const split = { product: { added: 0, removed: 0, files: 0 }, tests: { added: 0, removed: 0, files: 0 }, docs: { added: 0, removed: 0, files: 0 }, generated: { added: 0, removed: 0, files: 0 } }
  const rows = out.split('\n').filter(Boolean).map(line => line.split('\t')).filter(([a, , path]) => a !== '-' && path)
  const paths = rows.map(r => r[2])
  const generated = generatedPaths(root, paths)
  const documentation = documentationPaths(root, paths)
  for (const [a, d, path] of rows) {
    const side = LOCKFILE.test(path) || generated.has(path) ? split.generated
      : TEST_PATH.test(path) ? split.tests
        : DOC_EXT.test(path) || DOC_DIR.test(path) || documentation.has(path) ? split.docs
          : split.product
    side.added += Number(a)
    side.removed += Number(d)
    side.files++
  }
  return split
}

// The value of each attribute git check-attr reports for the paths, as [path, attribute, value].
function checkAttr(root, attrs, paths) {
  if (!paths.length) return []
  const out = git(['check-attr', ...attrs, '--', ...paths.slice(0, 2000)], root, { allowFail: true }) || ''
  const rows = []
  for (const line of out.split('\n')) {
    const m = /^(.*): ([^:]+): (\S+)$/.exec(line)
    if (m && attrs.includes(m[2])) rows.push([m[1], m[2], m[3]])
  }
  return rows
}

function attrSet(value) {
  return value !== 'unspecified' && value !== 'unset' && value !== 'false'
}

// Paths the repository marks as generated in .gitattributes (linguist-generated). A path marked
// -diff never gets here: git diff --numstat reports it as binary, and diffSplit skips those.
function generatedPaths(root, paths) {
  const found = new Set()
  for (const [path, , value] of checkAttr(root, ['linguist-generated'], paths)) {
    if (attrSet(value)) found.add(path)
  }
  return found
}

// Paths the repository marks as documentation in .gitattributes (linguist-documentation).
function documentationPaths(root, paths) {
  const found = new Set()
  for (const [path, , value] of checkAttr(root, ['linguist-documentation'], paths)) {
    if (attrSet(value)) found.add(path)
  }
  return found
}

function fmtTokens(n) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}m` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n)
}

function when(iso, now) {
  if (!iso) return ''
  const mins = Math.max(0, Math.round((now - Date.parse(iso)) / 60000))
  const ago = mins < 1 ? 'just now' : mins < 120 ? `${mins} min ago` : `${Math.round(mins / 60)} h ago`
  return `${iso.slice(0, 16).replace('T', ' ')} UTC, ${ago}`
}

// Whether the latest test pass ran with a repository's run branch as it is now.
function testedText(r) {
  if (!r.testedHead) return ''
  return r.tested ? `; tested at its current HEAD ${r.branchHead.slice(0, 10)}` : `; last tested at ${r.testedHead.slice(0, 10)}, now at ${r.branchHead.slice(0, 10)}`
}

export function status(runId, cwd, { asJson = false } = {}) {
  const d = statusData(runId, cwd)
  if (!d) return 'No areteloop runs in this repository yet.'
  if (asJson) return JSON.stringify(d, null, 2)
  const { run, result } = d
  const now = Date.now()
  const lines = []
  // The version that created the run is not necessarily the one running it now (issue #48).
  const now_ = d.attempt.pluginVersion
  lines.push(`areteloop run ${run.runId} (${now_ && now_ !== run.pluginVersion ? `created on plugin ${run.pluginVersion}, this attempt on ${now_}` : `plugin ${run.pluginVersion}`})`)
  const newer = newerPluginNote(run)
  if (newer) lines.push(newer)
  lines.push(`Status: ${run.status}${run.terminationReason ? ` (${run.terminationReason})` : ''}`)
  if (run.status === 'running' && run.stopAfterMilestone) lines.push('Stop requested: the roadmap ends after the milestone in progress.')
  if (run.status === 'running' && run.screen) lines.push(`Screen in use since ${when(run.screen.since, now)}: ${run.screen.checks.join(', ')}`)
  if (d.runner) {
    const { state, pid, harness, log } = d.runner
    const says = state === 'working' ? `working (process ${pid}, ${harness})`
      : state === 'gone' ? `no longer working (process ${pid} is gone, ${harness}). Resume the run to continue it`
      : `process ${pid} (${harness}); whether it is still working cannot be checked from here`
    lines.push(`Runner: ${says}${log ? `; log ${log}` : ''}`)
  }
  const att = d.attempt
  lines.push(`Current attempt: ${att.phase}, started ${when(att.startedAt, now)}${att.endedAt ? `; ended ${when(att.endedAt, now)}` : ''}`)
  if (d.previousResult) lines.push(`Previous attempt (${d.previousResult.phase}) ended ${d.previousResult.status} (${d.previousResult.terminationReason}); its details are no longer current.`)
  lines.push(`Mode: ${run.mode}`)
  if (run.requirement) lines.push(`Requirement: ${run.requirement.split('\n')[0].slice(0, 200)}`)
  lines.push(`Branch: ${run.repo.runBranch || '(none, plan only)'}; base ${String(run.repo.baseSha).slice(0, 10)} on ${run.repo.baseBranch}`)
  if (d.repos) {
    lines.push(`Repositories: ${d.repos.map(r => `${r.id} (${r.primary ? 'primary' : r.access}, ${r.visibility})`).join('; ')}`)
    for (const r of d.repos.filter(x => !x.primary)) {
      if (!r.present) lines.push(`  ${r.id} is missing at ${r.root}.`)
      else if (r.runBranch) lines.push(`  ${r.id} at ${r.root}: branch ${r.runBranch}, ${r.commits} commit(s) since ${String(r.baseSha).slice(0, 10)}${r.branch !== r.runBranch ? `; checked out now: ${r.branch || 'a detached HEAD'}` : ''}${testedText(r)}`)
      else if (r.startHead && r.head !== r.startHead) lines.push(`  ${r.id} has moved since the run started (${r.startHead.slice(0, 10)} -> ${r.head.slice(0, 10)}); agents read it as it is now.`)
      else lines.push(`  ${r.id} at ${r.root}, unchanged since the run started`)
    }
    const primary = d.repos.find(r => r.primary)
    if (primary.branchHead && primary.testedHead) lines.push(`  ${primary.id} (primary)${testedText(primary)}`)
  }
  if (d.recovery && d.recovery.problems.length) {
    lines.push('Before /areteloop:resume can continue:')
    for (const p of d.recovery.problems) lines.push(`  - ${p}`)
  } else if (d.recovery && d.recovery.notes.length) {
    lines.push('Changed in the repositories since the run last worked in them (/areteloop:resume continues from here):')
    for (const n of d.recovery.notes) lines.push(`  - ${n}`)
  }
  if (run.specPath) lines.push(`Specification: ${run.specSource ? `${run.specSource} (copied to ${run.specPath})` : run.specPath}`)
  if (d.lastEvent) lines.push(`Last finished step: ${d.lastEvent.role} in ${d.lastEvent.phase}, iteration ${d.lastEvent.iteration}${d.lastEvent.milestone ? `, milestone ${d.lastEvent.milestone}` : ''}${d.lastEvent.at ? ` (${when(d.lastEvent.at, now)})` : ''}`)
  const act = d.activity
  if (act) {
    // Under a minute in seconds, so a command that just started does not read "0 min".
    const span = at => {
      const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000))
      return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`
    }
    for (const r of act.running) lines.push(`Running now: ${r.role}, \`${r.command}\` for ${span(r.startedAt)}`)
    if (!act.running.length && act.last) lines.push(`Last activity: ${act.last.role} ran a command ${span(act.last.at)} ago`)
  }
  if (run.status === 'running' && !(act && act.running.length)) {
    const lastAt = [d.lastEvent && d.lastEvent.at, att.startedAt, act && act.last && act.last.at].filter(Boolean).sort().pop()
    if (lastAt && now - Date.parse(lastAt) > STALE_MS) {
      lines.push(`Nothing has been recorded for ${Math.round((now - Date.parse(lastAt)) / 60000)} min. A long step can take this long; if the workflow is no longer running (see /workflows), run /areteloop:stop to mark the run stopped, or /areteloop:resume to continue it.`)
    }
  }
  for (const s of d.laneSeeds) {
    const got = s.lanes ? [`cloned into ${s.lanes} lane(s), at most ${s.seconds} s each`] : []
    const not = Object.entries(s.skipped).map(([why, n]) => `not into ${n} lane(s): ${why}`)
    lines.push(`Build output for parallel lanes: ${s.path} ${[...got, ...not].join('; ')}`)
  }
  if (d.milestones && d.milestones.length) {
    lines.push('Milestones:')
    const w = Math.max(...d.milestones.map(m => m.state.length))
    const partial = m => (m.agentsMeasured < m.agentsWorked ? ` from ${m.agentsMeasured} of ${m.agentsWorked} agents` : '')
    const tokens = m => (m.tokens === null ? '' : m.measured ? `, ${fmtTokens(m.tokens)} output and ${fmtTokens(m.inputTokens)} input tokens${partial(m)}` : `, ${fmtTokens(m.tokens)} output tokens (runtime count)`)
    const cost = m => (m.minutes === null ? '' : `  (${m.minutes} min working${m.wallMinutes > m.minutes ? ` of ${m.wallMinutes} elapsed` : ''}, ${m.agents} agent outputs${tokens(m)})`)
    for (const m of d.milestones) lines.push(`  ${m.id.padEnd(4)} ${m.state.padEnd(w)}  ${m.title}${m.repos && m.repos.length ? ` (in ${m.repos.join(', ')})` : ''}${m.shape ? ` [${m.shape}]` : ''}${cost(m)}`)
  }
  if (d.remaining) {
    const r = d.remaining
    const span = r.range[0] === r.range[1] ? `${r.range[0]} min` : `${r.range[0]} to ${r.range[1]} min`
    const pass = d.passSeconds ? `; one test pass takes ${d.passSeconds < 60 ? 'under a minute' : `about ${Math.round(d.passSeconds / 60)} min`}` : ''
    lines.push(`Remaining (estimate): ${r.milestones} milestone(s) x ~${r.minutes / r.milestones} min = about ${r.minutes} min (${span}, ${r.spread}, from ${r.samples} milestone(s))${pass}`)
  }
  lines.push(`Agent outputs recorded: ${d.events}${Object.keys(d.byRole).length ? ` (${Object.entries(d.byRole).map(([r, n]) => `${r} ${n}`).join(', ')})` : ''}`)
  const b = d.budget
  const minutes = Math.round(b.elapsedMs / 60000)
  const sleptMin = Math.round((b.sleptMs || 0) / 60000)
  if (b.elapsedMs) lines.push(`Time working: ${minutes} min${b.maxMinutes ? ` of ${b.maxMinutes}` : ''}, across ${run.history.length} attempt(s)${sleptMin ? `, not counting ${sleptMin} min the machine slept` : ''}`)
  if (d.usage) {
    const u = d.usage.total
    const cov = d.usage.coverage
    const from = cov.agentsMeasured < cov.agents
      ? `from ${cov.agentsMeasured} of the ${cov.agents} agents that worked on this run (${cov.attemptsMeasured} of ${cov.attempts} attempts), so the run used more than this`
      : `from ${u.agents} agent transcript(s)`
    lines.push(`Tokens, ${from}: ${fmtTokens(u.output)} output, ${fmtTokens(u.allInput)} input (${fmtTokens(u.cacheRead)} cache read, ${fmtTokens(u.cacheWrite)} cache write, ${fmtTokens(u.input)} uncached)`)
    if (cov.agentsMeasured < cov.agents) lines.push('  The others ran before areteloop measured usage (0.4.1), or their transcripts are gone.')
    lines.push('By role:')
    const w = Math.max(...d.usage.byRole.map(r => r.role.length))
    for (const r of d.usage.byRole) lines.push(`  ${r.role.padEnd(w)}  ${r.agents} agent(s), ${r.turns} turn(s), ${fmtTokens(r.output)} output, ${fmtTokens(r.allInput)} input`)
    const slow = d.usage.commands.filter(c => c.seconds >= 60).slice(0, 5)
    if (slow.length) {
      lines.push('Commands that took the most time (all roles):')
      for (const c of slow) lines.push(`  ${String(Math.round(c.seconds / 60)).padStart(4)} min  ${String(c.runs).padStart(3)} run(s)  ${c.command.slice(0, 100)}  (${Object.entries(c.roles).map(([r, n]) => `${r} ${n}`).join(', ')})`)
    }
  } else if (d.events) {
    lines.push('Tokens: not measured for this run. areteloop reads them from the agents\' transcripts since 0.4.1.')
  }
  // Each limit with what it counts, and how far past it the run went: a call in flight may finish
  // beyond a limit, and the run stops only before its next iteration, milestone or (in the runner) call.
  for (const l of b.tokenLimits || []) {
    const over = l.used >= l.limit ? `, ${grouped(l.used - l.limit)} over${b.lastRole ? `, last added by the ${b.lastRole}` : ''}` : ''
    lines.push(`${l.label}: ${grouped(l.used)} of ${grouped(l.limit)} used${over}, measured from the agents' transcripts${d.usage && d.usage.coverage.agentsMeasured < d.usage.coverage.agents ? ' that could be read' : ''}`)
  }
  if (d.change && (d.change.product.added || d.change.tests.added)) {
    const c = d.change
    const share = Math.round((100 * c.tests.added) / (c.tests.added + c.product.added))
    const left = c.generated && c.generated.files ? `; ${c.generated.files} lockfile or generated file(s), +${c.generated.added} -${c.generated.removed}, not counted` : ''
    const docs = c.docs && c.docs.files ? `, docs +${c.docs.added} -${c.docs.removed} in ${c.docs.files} file(s)` : ''
    lines.push(`Change: product code +${c.product.added} -${c.product.removed} in ${c.product.files} file(s), tests +${c.tests.added} -${c.tests.removed} in ${c.tests.files} file(s) (${share}% of added lines are tests)${docs}${left}`)
    if (d.promisesUsers && share > 70 && c.tests.added + c.product.added >= 50) {
      lines.push('Most of this change is tests, although the specification promised changes users will notice. Check those changes in the judge\'s verdict before you merge.')
    }
  } else if (d.change && ((d.change.docs && d.change.docs.files) || (d.change.generated && d.change.generated.files))) {
    // A change of documentation (or generated files) only has no test share, but is still shown.
    const c = d.change
    const parts = []
    if (c.docs && c.docs.files) parts.push(`docs +${c.docs.added} -${c.docs.removed} in ${c.docs.files} file(s)`)
    if (c.generated && c.generated.files) parts.push(`${c.generated.files} lockfile or generated file(s), +${c.generated.added} -${c.generated.removed}, not counted`)
    lines.push(`Change: no product code or tests; ${parts.join('; ')}`)
  }
  if (d.lastTest) {
    const at = d.lastTestAt
    lines.push(`Latest verification (${at.milestone ? `milestone ${at.milestone}, ` : ''}${at.phase === 'baseline' ? 'baseline before changes' : `${at.phase}, iteration ${at.iteration}`}):`)
    for (const c of d.lastTest.checks) lines.push(`  ${c.status.padEnd(6)} exit ${String(c.exitCode).padEnd(3)} ${c.name}${c.optional ? ' (optional)' : ''}: ${c.command}`)
  }
  if (d.verdicts.length) lines.push(`Judge verdicts: ${d.verdicts.map(v => `${v.milestone ? `${v.milestone} ` : ''}#${v.iteration} ${v.verdict}`).join(', ')}`)
  if (result) {
    const prUrl = result.prUrl || (result.ship && result.ship.prUrl)
    if (prUrl) lines.push(`Pull request: ${prUrl}`)
    if (result.modelFallbacks && result.modelFallbacks.length) lines.push(`Model fallbacks: ${result.modelFallbacks.map(f => `${f.role} ${f.from} -> ${f.to}`).join(', ')}`)
    if (result.detail) lines.push(`Detail: ${result.detail}`)
    const sum = result.summary || {}
    const list = (title, items) => { if (items && items.length) { lines.push(title); for (const x of items) lines.push(`  - ${x}`) } }
    if (run.status === 'planned' || result.phase === 'define' || result.phase === 'plan') {
      list('Acceptance criteria:', sum.acceptanceCriteria)
      list('Tasks:', sum.tasks)
      list('Required checks:', sum.checks)
    }
    list('Questions:', sum.questions)
    list('Checks that ran once because another check ran the same thing:', sum.mergedChecks)
    list('Checks not run again, because no code changed since they passed:', sum.testReused)
    list('Checks of earlier milestones whose command was corrected (old -> new):', sum.changedChecks)
    list('Planned checks that cannot fail, given to the reviewer and judge to read instead:', sum.readOnlyChecks)
    list('Review findings:', sum.findings)
    list('Changes nobody asked for, which the judge let stay (keep or revert them yourself):', sum.remarks)
    if (sum.verdict) lines.push(`Judge: ${sum.verdict.split('\n')[0].slice(0, 300)}`)
    if (result.preexistingFailures && result.preexistingFailures.length) {
      lines.push('Pre-existing failures (also failing before the run, not blocking):')
      for (const p of result.preexistingFailures) lines.push(`  - ${p.name}: ${p.failures.join(', ')}`)
    }
    if (Array.isArray(result.localIntegration) && result.localIntegration.length) {
      lines.push('Verified only locally:')
      for (const u of result.localIntegration) lines.push(`  - ${u}`)
    }
    if (result.unresolved && result.unresolved.length) {
      lines.push('Unresolved:')
      for (const u of result.unresolved) lines.push(`  - ${u}`)
    }
    if (result.nextSteps && result.nextSteps.length) {
      lines.push('Next steps:')
      for (const s of result.nextSteps) lines.push(`  - ${s}`)
    }
  }
  if (!result && ['stopped_by_user', 'interrupted'].includes(run.terminationReason)) {
    lines.push('Next steps:')
    const blocked = d.recovery && d.recovery.problems.length
    lines.push(`  - ${blocked ? 'Resolve what is listed under "Before /areteloop:resume can continue", then run' : 'Run'} /areteloop:resume to continue from the recorded evidence. Nothing on the run ${d.repos ? 'branches' : 'branch'} was changed or deleted.`)
  }
  lines.push(`Evidence: ${d.dir}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function readStdin() {
  try {
    return readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function parseJSON(text, what) {
  try {
    return JSON.parse(text)
  } catch {
    throw new UserError(`${what} must be JSON.`)
  }
}

// What each way of running areteloop supports. The runner refuses what it does not support.
export const CAPABILITIES = {
  plugin: { multiRepo: { register: true, readOnlyRepositories: true, writeOtherRepositories: true, integrationChecks: true, publish: false } },
  // The runner has no hook before each command: what an agent changed in any repository is found
  // after the call, and stops the run.
  runner: { multiRepo: { register: true, readOnlyRepositories: true, writeOtherRepositories: true, integrationChecks: true, publish: false, checkBeforeEachCommand: false } },
}

// preflight shows the registered repositories, so a mistake is visible before a run starts.
function withRegistry(facts) {
  if (!facts.inGitRepo) return facts
  const { config, errors } = loadConfig(facts.root)
  if (errors.length || !config.multiRepo) return facts
  const r = resolveRegistry(facts.root, config.multiRepo)
  return { ...facts, registry: { primary: r.primary, repos: r.repos.map(x => ({ id: x.id, root: x.root, access: x.access, visibility: x.visibility })), dependencies: r.dependencies, errors: r.errors, warnings: r.warnings } }
}

function main(argv) {
  const [cmd, ...rest] = argv
  const cwd = process.cwd()
  switch (cmd) {
    case 'preflight':
      return JSON.stringify(withRegistry(inspect(cwd)), null, 2)
    case 'capabilities':
      return JSON.stringify(CAPABILITIES, null, 2)
    case 'bootstrap':
      return bootstrap(cwd)
    case 'procedure':
      // Skills inject this through the state script, which their allowed-tools permit;
      // `cat` of a plugin file is blocked in manual mode because the plugin is outside the project.
      return readFileSync(fileURLToPath(new URL('../references/procedure.md', import.meta.url)), 'utf8').trimEnd()
    case 'prepare':
      if (!PHASES.includes(rest[0])) throw new UserError(`prepare needs a phase: ${PHASES.join(', ')}.`)
    {
      const out = storeWorkflowArgs(prepare(parseUserArgs(rest[0], readStdin()), cwd))
      const root = mainRoot(cwd)
      const awake = root ? startKeepAwake(root, out.runId) : ''
      if (awake) out.keepAwake = awake
      return JSON.stringify(out)
    }
    case 'note':
      return note(rest[0], rest[1], cwd)
    case 'finish':
      return finish(rest[0], () => { const t = readStdin().trim(); return t ? parseJSON(t, 'The workflow result') : null }, cwd)
    case 'stop': {
      // The run id comes on stdin, from the skill's quoted heredoc, or as an argument.
      const words = rest.length ? rest : readStdin().trim().split(/\s+/).filter(Boolean)
      const afterMilestone = words.includes('--after-milestone')
      const unknown = words.find(w => w.startsWith('--') && w !== '--after-milestone')
      if (unknown) throw new UserError(`Unknown option ${unknown}. /areteloop:stop takes a run id and --after-milestone.`)
      return stop(words.find(w => !w.startsWith('--')), cwd, { afterMilestone })
    }
    case 'status': {
      const asJson = rest.includes('--json')
      const id = rest.find(a => !a.startsWith('--'))
      return status(id, cwd, { asJson })
    }
    default:
      throw new UserError('usage: state.mjs preflight | capabilities | procedure | bootstrap | prepare <phase> | note <runId> <k=v> | finish <runId> | status [runId] [--json] | stop [runId] [--after-milestone]')
  }
}

if (isEntry(import.meta.url)) {
  try {
    process.stdout.write(main(process.argv.slice(2)) + '\n')
  } catch (e) {
    if (process.argv[2] === 'preflight') {
      process.stdout.write(JSON.stringify({ error: e.message }) + '\n')
      process.exit(0)
    }
    process.stderr.write(`areteloop: ${e.message}\n`)
    process.exit(e instanceof UserError ? 2 : 1)
  }
}
