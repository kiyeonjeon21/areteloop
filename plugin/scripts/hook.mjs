#!/usr/bin/env node
// areteloop plugin hook. Acts only on areteloop's own subagents (agent_type "areteloop:<role>").
//
// PreToolUse:  scripts/guard.mjs denies destructive or out-of-role actions. It never
//              returns "allow", so the user's own permission rules always stay in charge.
//              On StructuredOutput it screens what agents report: the run's budget
//              (withinBudget), a builder's HEAD, planned checks and test reports.
//              For the main session's Workflow call it replaces the small args reference that
//              state.mjs prepare printed with the stored run context (no permission decision).
// PostToolUse: on StructuredOutput, appends the agent's validated output to the run's
//              events.jsonl, so evidence never depends on an agent reporting it.
// SubagentStop: appends what the agent used (tokens, turns, commands and their time), read from
//              its transcript, to the run's usage.jsonl. It never blocks the agent.

import { readFileSync, existsSync, statSync, realpathSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { git, commandOk, mainRoot, runDir, appendJSONL, readJSON, readJSONL, readCurrent, redact, SAFE_ID, isEntry, summarizeTranscript, MAX_TRANSCRIPT_BYTES, loadConfig, dirtyFiles, recordedHeads, repoSnapshot, disclosureTerms, disclosedIn, onlyDocs, digest } from './lib.mjs'

export { summarizeTranscript }
import { decide, deny, runsCheck, AI_TRAILER } from './guard.mjs'
import { finalizeRun, elapsedMs, sleeps, usage, sumUsage, events, noteNewerPlugin, participants, budgetState, screenChecks, takeScreen, freeScreen, noteOverEstimate } from './state.mjs'

export { decide }

const WORKFLOWS = ['areteloop:loop', 'areteloop:milestones']

// Replaces {areteloopArgs: {runId, attempt}} with the args state.mjs stored for that attempt. It
// returns no permissionDecision, so the user's permission rules still decide the call, evaluated
// on the replaced input. Anything that does not match exactly is left alone, and the workflow
// then stops with invalid_args instead of running without its context.
export function expandWorkflowArgs(input) {
  const ti = input.tool_input || {}
  if (!WORKFLOWS.includes(ti.name)) return null
  let a = ti.args
  if (typeof a === 'string') { try { a = JSON.parse(a) } catch { return null } }
  const ref = a && a.areteloopArgs
  if (!ref || typeof ref !== 'object' || typeof ref.runId !== 'string' || !SAFE_ID.test(ref.runId)) return null
  const root = mainRoot(input.cwd || process.cwd())
  if (!root) return null
  const stored = readJSON(join(runDir(root, ref.runId), 'args.json'))
  if (!stored || stored.attempt !== ref.attempt || stored.workflow !== ti.name || !stored.args || stored.args.runId !== ref.runId) return null
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...ti, args: stored.args } } }
}

const isDenied = d => !!(d && d.hookSpecificOutput && d.hookSpecificOutput.permissionDecision === 'deny')
const asTester = (command, cwd) => decide({ agent_type: 'areteloop:tester', tool_name: 'Bash', tool_input: { command }, cwd })

// A builder's reported HEAD is used in later git steps, so it must be the real one where the
// builder worked (its worktree, or the main repository for integration and revert steps).
// Where git cannot answer, nothing is refused: the schema and the workflow still check the format.
// The guard refuses a commit with an agent attribution line before it is made; this catches one that
// got through anyway (#76): the newest commit on HEAD must not have one, unless the user allows it.
// Only a commit the run made counts: while HEAD is still the run's base (or behind it), the newest
// commit is the user's, already published perhaps, and no agent may rewrite it (#101). Without a
// known base, HEAD is checked as before.
export function screenAttribution(cwd, base) {
  const message = git(['log', '-1', '--format=%B'], cwd, { allowFail: true }) || ''
  if (!AI_TRAILER.test(message)) return null
  if (typeof base === 'string' && /^[0-9a-f]{7,40}$/.test(base) && commandOk('git', ['merge-base', '--is-ancestor', 'HEAD', base], cwd)) return null
  const root = mainRoot(cwd)
  if (root && loadConfig(root).config.allowCoAuthorTrailer === true) return null
  const sha = (git(['rev-parse', '--short', 'HEAD'], cwd, { allowFail: true }) || 'HEAD').trim()
  return deny(`commit ${sha} has an agent attribution line (Co-Authored-By, Claude-Session or "Generated with Claude Code"), which the user's configuration does not allow. Remove it with \`git commit --amend -m "<the message without that line>"\` (nothing staged; the plugin allows exactly this), then submit again with the new HEAD.`)
}

// The reviewer and the judge run project commands, and some of them write (#72). After the tester
// reported a clean tree, theirs must still be clean, or their report is refused until they undo what
// their commands changed: tracked files restored by name, new files moved into the scratch directory.
export function screenTree(cwd, out) {
  const root = mainRoot(cwd)
  const runId = out.run && out.run.runId
  if (!root || typeof runId !== 'string' || !SAFE_ID.test(runId)) return null
  const testers = events(root, runId).filter(e => e.role === 'tester' && e.output)
  const last = testers[testers.length - 1]
  if (!last || last.output.workingTreeClean === false) return null
  const status = (git(['status', '--porcelain', '--untracked-files=all'], root, { allowFail: true }) || '').split('\n').filter(Boolean)
  // With other writable repositories, the tester found each of them clean too (screenTestedHeads).
  const run = readJSON(join(runDir(root, runId), 'run.json'))
  const others = []
  for (const r of run ? participants(run) : []) {
    const lines = (git(['status', '--porcelain', '--untracked-files=all'], r.root, { allowFail: true }) || '').split('\n').filter(Boolean)
    for (const l of lines) others.push(`  ${l} (in ${r.root})`)
  }
  if (!status.length && !others.length) return null
  if (!others.length) return deny(`the working tree changed after the tester found it clean, so your report is not accepted yet:\n${status.slice(0, 15).map(l => `  ${l}`).join('\n')}\nA command you ran wrote these files. Undo exactly that: \`git restore -- <file> ...\` for each modified file (named one by one), and \`mv <new file> <the scratch directory>/\` for each new one. Then submit again. Send any command's output into the scratch directory, never into the project.`)
  const all = [...status.map(l => `  ${l} (in ${root})`), ...others]
  return deny(`the working trees changed after the tester found them clean, so your report is not accepted yet:\n${all.slice(0, 15).join('\n')}\nA command you ran wrote these files. Undo exactly that, in the repository named: \`git -C <repository> restore -- <file> ...\` for each modified file (named one by one, relative to that repository), and \`mv <repository>/<new file> <the scratch directory>/\` for each new one. Then submit again. Send any command's output into the scratch directory, never into a repository.`)
}

export function screenHead(out, cwd) {
  const head = git(['rev-parse', 'HEAD'], cwd, { allowFail: true })
  if (!head || !/^[0-9a-f]{40}$/.test(head)) return null
  const got = out.headSha.trim().toLowerCase()
  if (got.length >= 7 && head.startsWith(got)) return null
  return deny(`headSha must be the HEAD of your working directory, ${head}. Submit again with that value.`)
}

// The workflow skips the re-test after a simplification that changed only documentation (#73), so
// the simplifier's filesChanged must be exactly what changed since the commit the tester last tested,
// and its commitSha must be HEAD. Its word alone would let a code change through untested.
// Across several repositories it is checked in the repository it names, against the HEAD the tester
// reported for that repository.
export function screenSimplified(out, cwd, target = {}) {
  const root = mainRoot(cwd)
  const runId = out.run && out.run.runId
  if (!root || typeof runId !== 'string' || !SAFE_ID.test(runId)) return null
  const dir = target.dir || cwd
  const other = target.repo && !target.repo.primary ? target.repo.id : null
  const head = git(['rev-parse', 'HEAD'], dir, { allowFail: true })
  if (!head || !/^[0-9a-f]{40}$/.test(head)) return null
  const sha = String(out.commitSha || '').trim().toLowerCase()
  if (sha.length < 7 || !head.startsWith(sha)) return deny(`commitSha must be the HEAD of your working directory, ${head}. Submit again with that value.`)
  const testedIn = e => (other ? (e.output.heads || {})[other] : e.output.headSha)
  const testers = events(root, runId).filter(e => e.role === 'tester' && e.output && typeof testedIn(e) === 'string' && /^[0-9a-f]{7,40}$/.test(testedIn(e)))
  const tested = testers.length ? testedIn(testers[testers.length - 1]) : ''
  if (!tested) return null
  const actual = (git(['diff', '--name-only', '--no-renames', tested, head], dir, { allowFail: true }) || '').split('\n').filter(Boolean).sort()
  const said = [...new Set((Array.isArray(out.filesChanged) ? out.filesChanged : []).map(f => String(f).replace(/^\.\//, '')))].sort()
  if (actual.join('\n') === said.join('\n')) return null
  const missing = actual.filter(f => !said.includes(f))
  const extra = said.filter(f => !actual.includes(f))
  return deny(`filesChanged must list exactly the files that changed between the tested commit ${tested.slice(0, 10)} and HEAD.${missing.length ? ` Missing: ${missing.join(', ')}.` : ''}${extra.length ? ` Not changed: ${extra.join(', ')}.` : ''} Submit again with the exact list.`)
}

// The run an output belongs to, when it has writable repositories besides the primary, and the
// directory the agent worked in: the named repository's root, or cwd for the primary (or without
// several writable repositories, where nothing changes).
// The commit the run started from in the repository the agent worked in: the primary's base, or
// that of the other writable repository its call names.
function runBase(out, cwd, target) {
  if (target.repo && !target.repo.primary) return target.repo.baseSha
  const runId = out.run && out.run.runId
  const root = mainRoot(cwd)
  const run = target.run || (root && typeof runId === 'string' && SAFE_ID.test(runId) ? readJSON(join(runDir(root, runId), 'run.json')) : null)
  return run && run.repo && run.repo.baseSha
}

export function targetOf(out, cwd) {
  const runId = out.run && out.run.runId
  const root = mainRoot(cwd)
  const run = root && typeof runId === 'string' && SAFE_ID.test(runId) ? readJSON(join(runDir(root, runId), 'run.json')) : null
  if (!run || !participants(run).length) return { dir: cwd, run: null }
  if (typeof out.repo !== 'string') return { dir: cwd, run, repo: null }
  const r = run.repos.find(x => x.id === out.repo)
  if (!r || (!r.primary && r.access !== 'read-write')) return { refuse: deny(`repository "${out.repo}" is not one this run may change`) }
  return { dir: r.primary ? cwd : r.root, run, repo: r }
}

// After a builder worked in one repository, every other writable repository must be as it was: at
// the HEAD the run recorded for it (lib.mjs recordedHeads) and without uncommitted changes. The guard
// refuses git changes elsewhere, but a script can still write anywhere; this catches it afterwards.
export function screenOtherRepositories(target, cwd) {
  const run = target.run
  if (!target.repo) return deny('in a run with several writable repositories a builder or simplifier reports the repository it worked in ("repo")')
  const root = mainRoot(cwd)
  const recorded = recordedHeads(run, events(root, run.runId))
  const primary = run.repos.find(r => r.primary)
  const writable = [{ id: primary.id, root }, ...participants(run).map(r => ({ id: r.id, root: r.root }))]
  const changed = []
  for (const w of writable) {
    if (w.id === target.repo.id) continue
    const head = git(['rev-parse', 'HEAD'], w.root, { allowFail: true }) || ''
    const expected = recorded[w.id]
    const dirty = (() => { try { return dirtyFiles(w.root) } catch { return [] } })()
    if (expected && !head.startsWith(expected)) changed.push(`- ${w.id} (${w.root}): HEAD moved from ${expected.slice(0, 10)} to ${head.slice(0, 10)}`)
    if (dirty.length) changed.push(`- ${w.id} (${w.root}): uncommitted changes in ${dirty.slice(0, 8).join(', ')}`)
  }
  if (!changed.length) return null
  return deny(`you were to change only repository "${target.repo.id}", but other repositories of the run changed:\n${changed.join('\n')}\nUndo exactly what you did there (\`git -C <path> restore -- <file>\` for each modified file, move new files to the scratch directory, \`git -C <path> reset --keep <sha>\` only for a commit you made), then submit again.`)
}

// A path to another repository of the run works only on this machine: a \`file:../lib\` dependency,
// a Cargo \`path\`, a go.mod \`replace\`, or an absolute path committed for a local integration
// would break every other checkout. What the run's commits add in the builder's repository (from
// its base to HEAD, so a line removed again no longer counts) must name no other registered
// repository: by absolute path anywhere, or by a relative path outside documentation.
const DOCS = /\.(md|mdx|markdown|rst|txt|adoc)$/i
export function screenLocalPaths(out, cwd, target = {}) {
  const runId = out.run && out.run.runId
  const root = mainRoot(cwd)
  const run = target.run || (root && typeof runId === 'string' && SAFE_ID.test(runId) ? readJSON(join(runDir(root, runId), 'run.json')) : null)
  if (!run || !Array.isArray(run.repos) || run.repos.length < 2) return null
  const mine = target.repo || run.repos.find(r => r.primary)
  const dir = target.dir || cwd
  const base = mine.primary ? run.repo && run.repo.baseSha : mine.baseSha
  if (typeof base !== 'string' || !/^[0-9a-f]{7,40}$/.test(base)) return null
  const diff = git(['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0', base, 'HEAD'], dir, { allowFail: true })
  if (!diff) return null
  const real = p => { try { return realpathSync(p) } catch { return p } }
  const here = real(dir)
  const others = run.repos.filter(r => r.id !== mine.id).map(r => ({ id: r.id, roots: [...new Set([r.root, real(r.root)])] }))
  const inside = (p, roots) => roots.some(x => p === x || p.startsWith(`${x}/`))
  const hits = []
  let file = ''
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) { file = line.slice(4).replace(/^b\//, ''); continue }
    if (!line.startsWith('+') || line.startsWith('+++')) continue
    const text = line.slice(1)
    for (const o of others) {
      const absolute = o.roots.some(x => new RegExp(`(^|[^\\w./-])${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`).test(text))
      const relative = !DOCS.test(file) && [...text.matchAll(/(?:^|[^\w.\/~-])((?:\.\.?\/)+[\w.@+\/-]*)/g)].some(m => {
        const p = m[1].replace(/\/+$/, '')
        return [join(here, dirname(file)), here].some(from => { const at = resolve(from, p); return inside(at, o.roots) || inside(real(at), o.roots) })
      })
      if (absolute || relative) hits.push(`- ${file}: \`${text.trim().slice(0, 160)}\` points to repository ${o.id}`)
    }
  }
  if (!hits.length) return null
  return deny(`this run's commits in repository "${mine.id}" add a path to another repository of the run, which works only on this machine:\n${[...new Set(hits)].slice(0, 10).join('\n')}\nRemove it in a new commit (history is never rewritten). To use another repository's local code, link it only in files git ignores (for example \`npm link\` or a symbolic link in node_modules), or keep the dependency as the repository already declares it. Then submit again.`)
}

// After a builder or simplifier: the guard checked each git commit it ran, but a script can commit
// too. Every commit the run made in a public repository (or one of unknown visibility), its message
// and every line it added, must name no private or internal repository of the run (lib.mjs
// disclosureTerms). A commit is never rewritten, so the agent cannot fix this: it reports failure,
// and the user decides.
export function screenDisclosure(out, cwd, target = {}) {
  const runId = out.run && out.run.runId
  const root = mainRoot(cwd)
  const run = target.run || (root && typeof runId === 'string' && SAFE_ID.test(runId) ? readJSON(join(runDir(root, runId), 'run.json')) : null)
  if (!run || !Array.isArray(run.repos) || out.status === 'failed') return null
  const mine = target.repo || run.repos.find(r => r.primary)
  const dir = target.dir || cwd
  const base = mine.primary ? run.repo && run.repo.baseSha : mine.baseSha
  if (typeof base !== 'string' || !/^[0-9a-f]{7,40}$/.test(base)) return null
  const terms = disclosureTerms(run, mine, dir)
  if (!terms.length) return null
  const log = git(['-c', 'core.quotePath=false', 'log', '-p', '--no-color', '--no-ext-diff', '--unified=0', '--format=%x00%h%x00%B%x00', `${base}..HEAD`], dir, { allowFail: true, trim: false }) || ''
  const hits = []
  const parts = log.split('\0')
  for (let i = 1; i + 1 < parts.length; i += 3) {
    const sha = parts[i]
    const message = disclosedIn(parts[i + 1], terms)
    if (message.length) hits.push(`- commit ${sha}, its message: names ${message.join(', ')}`)
    let file = ''
    for (const line of String(parts[i + 2] || '').split('\n')) {
      if (line.startsWith('+++ ')) { file = line.slice(4).replace(/^b\//, ''); const n = disclosedIn(file, terms); if (n.length) hits.push(`- commit ${sha}, file name ${file}: names ${n.join(', ')}`); continue }
      if (!line.startsWith('+')) continue
      const n = disclosedIn(line.slice(1), terms)
      if (n.length) hits.push(`- commit ${sha}, ${file}: \`${line.slice(1).trim().slice(0, 120)}\` names ${n.join(', ')}`)
    }
  }
  if (!hits.length) return null
  return deny(`repository "${mine.id}" is ${mine.visibility}, and the run's commits there name another repository of the run that is not:\n${[...new Set(hits)].slice(0, 10).join('\n')}\nareteloop never rewrites commits, so this cannot be undone here. Report status "failed" with a blocker naming these commits; the user decides what to do with them.`)
}

// A read-only repository must look after a builder's or simplifier's answer as it did when the run
// started or was last resumed (state.mjs readOnlySnapshots). The guard refuses the commands it can
// read; this catches what a script or a path from a variable changed.
export function screenReadOnly(out, cwd) {
  const runId = out.run && out.run.runId
  const root = mainRoot(cwd)
  const run = root && typeof runId === 'string' && SAFE_ID.test(runId) ? readJSON(join(runDir(root, runId), 'run.json')) : null
  if (!run || !Array.isArray(run.repos) || out.status === 'failed') return null
  const since = (run.revalidated && run.revalidated.snapshots) || {}
  const changed = []
  for (const r of run.repos.filter(x => !x.primary && x.access !== 'read-write')) {
    const before = since[r.id] || r.snapshot
    if (!before || !existsSync(r.root)) continue
    const now = repoSnapshot(r.root)
    if (!now || now.digest === before.digest) continue
    const what = now.head !== before.head ? `HEAD moved from ${before.head.slice(0, 10)} to ${now.head.slice(0, 10)}` : `changed files now: ${now.files.slice(0, 8).join(', ') || 'none'}${before.files.length ? `; before: ${before.files.slice(0, 8).join(', ')}` : ''}`
    changed.push(`- ${r.id} (${r.root}): ${what}`)
  }
  if (!changed.length) return null
  const list = `read-only repositories of the run changed, and this run may not change them:\n${changed.join('\n')}\n`
  // The judge cannot undo anything there; a passing verdict waits until the repositories are back.
  if (out.verdict) return deny(`${list}A run cannot pass while they differ from where it started. Report verdict BLOCKED, naming them.`)
  return deny(`${list}Undo exactly what your commands did there (restore each file you changed, remove each file you added; never commit, reset or check out there), then submit again. If you did not change them (the user may be working there), report status "failed" with a blocker that says so.`)
}

// The tester reports the HEAD of every writable repository other than the primary (\`heads\`), and
// the gate holds each repository's changes untested unless the report matches its current HEAD.
// Its word is checked against git, as is its claim of a clean tree in each.
export function screenTestedHeads(out, run) {
  const bad = []
  for (const r of participants(run)) {
    const head = git(['rev-parse', 'HEAD'], r.root, { allowFail: true }) || ''
    const said = out.heads && typeof out.heads[r.id] === 'string' ? out.heads[r.id].trim().toLowerCase() : ''
    if (said && !(said.length >= 7 && head.startsWith(said))) bad.push(`- heads.${r.id} must be the HEAD of ${r.root}, ${head}`)
    if (out.workingTreeClean === true) {
      const dirty = (() => { try { return dirtyFiles(r.root) } catch { return [] } })()
      if (dirty.length) bad.push(`- workingTreeClean is false: repository ${r.id} has uncommitted changes (${dirty.slice(0, 8).join(', ')})`)
    }
  }
  return bad.length ? deny(`the test report does not match the repositories:\n${bad.join('\n')}\nCorrect it and submit again.`) : null
}

export function screenBudget(out, cwd) {
  const claimed = out.run && out.run.withinBudget
  if (typeof claimed !== 'boolean') return null
  const runId = out.run.runId
  if (typeof runId !== 'string' || !SAFE_ID.test(runId)) return deny('unknown run')
  const root = mainRoot(cwd)
  const run = root && readJSON(join(runDir(root, runId), 'run.json'))
  if (!run) return deny(`run ${runId} was not found`)
  const { within, why } = budgetState(root, runId, run)
  if (claimed === within) return null
  return deny(`withinBudget is ${within} for this run (${why}). Submit again with withinBudget ${within}.`)
}

// A roadmap the user asked to stop after its current milestone (/areteloop:stop --after-milestone).
// The milestone record carries stopAfterMilestone, and only the value in run.json is accepted, so
// the workflow, which cannot read files, learns of the request at the milestone boundary.
export function screenStopRequest(out, cwd) {
  const claimed = out.run && out.run.stopAfterMilestone
  if (typeof claimed !== 'boolean') return null
  const runId = out.run.runId
  if (typeof runId !== 'string' || !SAFE_ID.test(runId)) return deny('unknown run')
  const root = mainRoot(cwd)
  const run = root && readJSON(join(runDir(root, runId), 'run.json'))
  if (!run) return deny(`run ${runId} was not found`)
  const requested = run.stopAfterMilestone === true
  if (claimed === requested) return null
  return deny(`stopAfterMilestone is ${requested} for this run (${requested ? 'the user asked the roadmap to stop after this milestone' : 'no stop was requested'}). Submit again with stopAfterMilestone ${requested}.`)
}

// The tester's onlyDocsSince decides whether the slow checks' last results stand (#125), so only the
// answer git gives is accepted. Both names of a renamed file count: code renamed to .md is a change
// to code. A commit git cannot compare means false.
export function screenDocsSince(out, cwd) {
  const { onlyDocsSince: claimed, slowPassedAt: since } = out.run || {}
  if (typeof claimed !== 'boolean') return null
  const known = typeof since === 'string' && /^[0-9a-f]{7,40}$/.test(since)
  const changed = known ? git(['diff', '--name-only', '--no-renames', since, 'HEAD', '--'], cwd, { allowFail: true }) : null
  const actual = typeof changed === 'string' && onlyDocs(changed.split('\n').filter(Boolean))
  if (claimed === actual) return null
  return deny(`onlyDocsSince is ${actual}: ${actual ? 'only documentation changed' : 'more than documentation changed'} between ${known ? since.slice(0, 10) : 'that commit'} and HEAD. Submit again with onlyDocsSince ${actual}.`)
}

// Screens a plan and a test report against the guard before they are accepted. A denied
// StructuredOutput makes the agent correct its output and submit it again (docs/RESEARCH.md).
// - planner: every check must be a command the read-only tester is allowed to run;
// - tester: a check the guard refuses must be reported as blocked, and only such a check.
export function screenOutput(input) {
  const role = String(input.agent_type || '')
  const out = input.tool_input || {}
  const cwd = input.cwd || process.cwd()
  const budget = screenBudget(out, cwd) || screenStopRequest(out, cwd) || screenDocsSince(out, cwd)
  if (budget) return budget
  // In a run with several writable repositories a builder works in the one its call names
  // (\`repo\`, a schema constant), so its HEAD and commits are checked there.
  const target = targetOf(out, cwd)
  if (target.refuse) return target.refuse
  if ((role === 'areteloop:builder' || role === 'areteloop:simplifier') && (typeof out.headSha === 'string' || typeof out.commitSha === 'string')) {
    const attribution = screenAttribution(target.dir, runBase(out, cwd, target))
    if (attribution) return attribution
  }
  const wrote = (role === 'areteloop:builder' && typeof out.headSha === 'string') || (role === 'areteloop:simplifier' && typeof out.changed === 'boolean')
  if (wrote && target.run) {
    const others = screenOtherRepositories(target, cwd)
    if (others) return others
  }
  if (wrote) {
    const paths = screenLocalPaths(out, cwd, target)
    if (paths) return paths
  }
  if ((role === 'areteloop:builder' && typeof out.headSha === 'string') || (role === 'areteloop:simplifier' && typeof out.changed === 'boolean')) {
    const disclosed = screenDisclosure(out, cwd, target.run ? target : {})
    if (disclosed) return disclosed
  }
  if ((role === 'areteloop:builder' && typeof out.headSha === 'string') || (role === 'areteloop:simplifier' && typeof out.changed === 'boolean') || (role === 'areteloop:judge' && out.verdict === 'PASS')) {
    const readOnly = screenReadOnly(out, cwd)
    if (readOnly) return readOnly
  }
  if (role === 'areteloop:tester' && target.run) {
    const heads = screenTestedHeads(out, target.run)
    if (heads) return heads
  }
  if (role === 'areteloop:reviewer' || role === 'areteloop:judge') {
    const tree = screenTree(cwd, out)
    if (tree) return tree
  }
  if (role === 'areteloop:builder' && typeof out.headSha === 'string') return screenHead(out, target.dir)
  if (role === 'areteloop:simplifier' && out.changed === true) return screenSimplified(out, cwd, target)
  // The light path's scoper plans checks too, inside its plan.
  const planned = role === 'areteloop:scoper' ? out.plan && out.plan.checks : out.checks
  if (!Array.isArray(planned)) return null
  const bad = []
  if (role === 'areteloop:planner' || role === 'areteloop:scoper') {
    for (const c of planned) {
      if (!c || typeof c.command !== 'string') continue
      const d = asTester(c.command, cwd)
      if (isDenied(d)) bad.push(`- ${c.name}: \`${c.command}\`: ${d.hookSpecificOutput.permissionDecisionReason}`)
    }
    if (bad.length) return deny(`these checks would be refused when the read-only tester runs them:\n${bad.join('\n')}\nRewrite each one so the tester can run it exactly as written (it must not write files or change git state, and its quoting must be plain enough to parse), then submit again.`)
  }
  if (role === 'areteloop:tester') {
    const short = durationShortfalls(out, cwd, input.agent_id)
    if (short.length) return deny(`durationSeconds is shorter than the plugin measured for:\n${short.map(s => `- ${s.name}: its Bash call ran ${s.measured} s${s.background ? ' or more (it went on in the background)' : ''}`).join('\n')}\nReport each check's durationSeconds as at least the measured time, then submit again.`)
    for (const c of out.checks) {
      if (!c || typeof c.command !== 'string') continue
      const refused = isDenied(asTester(c.command, cwd))
      if (refused && !(c.status === 'error' && c.errorKind === 'blocked')) bad.push(`- ${c.name}: the plugin refuses \`${c.command}\`, so report it with status error, errorKind blocked and exit code -1, never with the result of another command`)
      if (!refused && c.errorKind === 'blocked') bad.push(`- ${c.name}: the plugin does not refuse \`${c.command}\`; run it, or report the real reason it could not run`)
      if (c.status === 'failed' && shellRejected(c)) bad.push(`- ${c.name}: its output shows the shell rejected the command line before running it, so report it with status error and errorKind shell; a builder cannot fix that`)
    }
    if (bad.length) return deny(`the test report does not match what the plugin allows:\n${bad.join('\n')}\nCorrect the report and submit it again.`)
  }
  return null
}

// What zsh and bash print when they reject a command line before running anything (issue #55:
// "zsh: no matches found: --include=*.ts" was reported as a failing check and sent to a builder).
const SHELL_REJECTED = /(no matches found: |parse error near |syntax error near unexpected token|bad substitution|unmatched ['"`]|unexpected EOF while looking for matching)/
function shellRejected(c) {
  const text = [c.outputExcerpt, ...(Array.isArray(c.failures) ? c.failures.map(f => f && f.message) : [])].filter(x => typeof x === 'string').join('\n')
  return SHELL_REJECTED.test(text)
}

// How long the tester's checks ran, from its Bash calls as the hook saw them start and end
// (timings.jsonl), not from the tester's own account: limits, the slow list and hang detection are
// derived from these numbers. A live run's tester reported 1 s for a 320 s suite, because it had no
// way to time it. Only a report well below the measured time is refused; a call that ran several
// checks at once is not attributed to any of them.
// Every areteloop agent's Bash calls are recorded, with its role, so status can show what is
// running now (#87); the tester's duration check reads only the tester's own calls, by agent id.
export function noteBashTiming(input, edge) {
  const agentType = String(input.agent_type || '')
  if (!agentType.startsWith('areteloop:') || input.tool_name !== 'Bash' || typeof input.tool_use_id !== 'string') return false
  const root = mainRoot(input.cwd || process.cwd())
  const runId = root && readCurrent(root)
  if (!runId || !existsSync(join(runDir(root, runId), 'run.json'))) return false
  const line = { at: new Date().toISOString(), edge, role: agentType.slice('areteloop:'.length), agentId: input.agent_id || null, toolUseId: input.tool_use_id }
  if (edge === 'start') line.command = String((input.tool_input && input.tool_input.command) || '').slice(0, 2000)
  if (edge === 'end') line.background = !!(input.tool_response && input.tool_response.backgroundTaskId)
  appendJSONL(join(runDir(root, runId), 'timings.jsonl'), redact(line))
  return true
}

// A tester about to run a check that takes the screen (#126): the user hears it now, and again when
// that tester reports or stops. The command is matched to the plans' checks as the guard does.
export function noteScreen(input, edge) {
  if (input.agent_type !== 'areteloop:tester') return false
  const root = mainRoot(input.cwd || process.cwd())
  const runId = root && readCurrent(root)
  if (!runId || !existsSync(join(runDir(root, runId), 'run.json'))) return false
  if (edge === 'end') return freeScreen(root, runId, input.agent_id || null)
  const command = String((input.tool_input && input.tool_input.command) || '')
  const checks = screenChecks(events(root, runId)).filter(c => runsCheck(command, c.command)).map(c => c.name)
  return takeScreen(root, runId, input.agent_id || null, checks)
}

export function durationShortfalls(out, cwd, agentId) {
  const runId = out.run && out.run.runId
  const root = mainRoot(cwd)
  if (!root || typeof runId !== 'string' || !SAFE_ID.test(runId) || !agentId || !Array.isArray(out.checks)) return []
  const lines = readJSONL(join(runDir(root, runId), 'timings.jsonl')).filter(l => l.agentId === agentId)
  const calls = []
  for (const s of lines.filter(l => l.edge === 'start')) {
    const e = lines.find(l => l.edge === 'end' && l.toolUseId === s.toolUseId)
    if (e) calls.push({ command: s.command, startedAt: s.at, seconds: Math.round((Date.parse(e.at) - Date.parse(s.at)) / 1000), background: !!e.background })
  }
  const short = []
  for (const c of out.checks) {
    if (!c || typeof c.command !== 'string' || c.status === 'error' || !Number.isInteger(c.durationSeconds)) continue
    const mine = calls.filter(k => runsCheck(k.command, c.command) && out.checks.filter(o => o && typeof o.command === 'string' && runsCheck(k.command, o.command)).length === 1)
    const last = mine.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1)).pop()
    if (last && c.durationSeconds < last.seconds - Math.max(5, Math.round(last.seconds / 5))) short.push({ name: c.name, measured: last.seconds, background: last.background })
  }
  return short
}

// A recorder's piece of a longer value (#143, loop.js recordPieces). Each piece is kept in a file of its
// own until all of them are there, in any order; then the value is returned, once. Recorders run at
// the same time, each with its own hook process: every process writes before it looks, so the last one
// sees all pieces, and renaming the directory lets only one of them take it.
export function collectPiece(dir, part) {
  const { id, index, count } = part
  const [, text] = /^piece: ([^]*) :end$/.exec(part.text) || []
  if (!/^[0-9a-f]{16}$/.test(id) || !Number.isInteger(count) || count < 1 || count > 1000 || !Number.isInteger(index) || index < 0 || index >= count || typeof text !== 'string') return null
  const mine = join(dir, 'pieces', id)
  const file = i => join(mine, String(i))
  mkdirSync(mine, { recursive: true, mode: 0o700 })
  const tmp = `${file(index)}.tmp-${process.pid}`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, file(index))
  const all = Array.from({ length: count }, (_, i) => i)
  if (!all.every(i => existsSync(file(i)))) return null
  const taken = `${mine}.taken-${process.pid}`
  try {
    renameSync(mine, taken)
  } catch {
    return null
  }
  const whole = all.map(i => readFileSync(join(taken, String(i)), 'utf8')).join('')
  rmSync(taken, { recursive: true, force: true })
  if (digest(whole) !== id) throw new Error('the recorded pieces do not make up the value they belong to')
  return JSON.parse(whole)
}

// Record a validated structured output. The run id comes from the schema-enforced "run" stamp.
export function record(input) {
  const agentType = String(input.agent_type || '')
  if (!agentType.startsWith('areteloop:') || input.tool_name !== 'StructuredOutput') return false
  const out = input.tool_input || {}
  const stamp = out.run || {}
  if (typeof stamp.runId !== 'string' || !SAFE_ID.test(stamp.runId)) return false
  const root = mainRoot(input.cwd || process.cwd())
  if (!root) return false
  const dir = runDir(root, stamp.runId)
  if (!existsSync(join(dir, 'run.json'))) return false
  let { run, ...output } = out
  if (agentType === 'areteloop:recorder' && typeof output.text === 'string') {
    output = collectPiece(dir, output)
    if (!output) return true
  }
  appendJSONL(join(dir, 'events.jsonl'), {
    at: new Date().toISOString(),
    role: agentType.slice('areteloop:'.length),
    phase: stamp.phase,
    iteration: stamp.iteration,
    milestone: typeof stamp.milestone === 'string' ? stamp.milestone : undefined,
    agentId: input.agent_id || null,
    toolUseId: input.tool_use_id || null,
    output: redact(output),
  })
  // The workflow's final report: store the run's result now, so the main session needs no
  // later command (whose permission the skill no longer grants) to finish the run.
  if (agentType === 'areteloop:recorder' && stamp.phase === 'report' && output.report) finalizeRun(root, stamp.runId, output.report)
  // After /reload-plugins this hook runs the newly installed version while the workflow keeps its
  // old script (#69): the first step recorded after an update notes it in run.json and notifies.
  else {
    noteNewerPlugin(root, stamp.runId)
    noteOverEstimate(root, stamp.runId, stamp.milestone, stamp.iteration)
  }
  return true
}

export function recordUsage(input) {
  const agentType = String(input.agent_type || '')
  if (!agentType.startsWith('areteloop:')) return false
  const path = input.agent_transcript_path
  if (typeof path !== 'string' || !path.endsWith('.jsonl') || !existsSync(path) || statSync(path).size > MAX_TRANSCRIPT_BYTES) return false
  const u = summarizeTranscript(readFileSync(path, 'utf8'))
  if (!u) return false
  const root = mainRoot(input.cwd || process.cwd())
  if (!root) return false
  const dir = runDir(root, u.runId)
  if (!existsSync(join(dir, 'run.json'))) return false
  // Status may have filled it in from the transcript already.
  if (input.agent_id && usage(root, u.runId).some(x => x.agentId === input.agent_id)) return false
  const { runId, ...rest } = u
  appendJSONL(join(dir, 'usage.jsonl'), redact({ at: new Date().toISOString(), role: agentType.slice('areteloop:'.length), agentId: input.agent_id || null, ...rest }))
  return true
}

if (isEntry(import.meta.url)) {
  let input = null
  try {
    input = JSON.parse(readFileSync(0, 'utf8'))
    if (input.hook_event_name === 'PreToolUse' && input.tool_name === 'StructuredOutput') {
      const d = screenOutput(input)
      if (d) process.stdout.write(JSON.stringify(d))
    } else if (input.hook_event_name === 'PreToolUse' && input.tool_name === 'Workflow') {
      const d = expandWorkflowArgs(input)
      if (d) process.stdout.write(JSON.stringify(d))
    } else if (input.hook_event_name === 'PreToolUse') {
      const d = decide(input)
      if (d) process.stdout.write(JSON.stringify(d))
      else if (noteBashTiming(input, 'start')) noteScreen(input, 'start')
    } else if (input.hook_event_name === 'PostToolUse') {
      if (input.tool_name === 'Bash') noteBashTiming(input, 'end')
      else if (record(input)) noteScreen(input, 'end')
    } else if (input.hook_event_name === 'SubagentStop') {
      // Prints nothing: a SubagentStop output could keep the agent running.
      recordUsage(input)
      noteScreen(input, 'end')
    }
  } catch (e) {
    process.stderr.write(`areteloop hook: ${e.message}\n`)
    // Fail closed for areteloop's own agents: a broken guard must not let actions through unchecked.
    if (input && input.hook_event_name === 'PreToolUse' && String(input.agent_type || '').startsWith('areteloop:')) {
      process.stdout.write(JSON.stringify(deny(`areteloop guard error: ${e.message}`)))
    }
  }
  process.exit(0)
}
