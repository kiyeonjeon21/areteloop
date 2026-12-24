#!/usr/bin/env node
// Gives a parallel worktree lane the main checkout's build output (#141), for the directories the
// user named in `laneSeed`. A lane is a fresh checkout, so without it every lane compiles all
// dependencies again, at the same time as the others.
//
// Runs as a PreToolUse hook of its own on a lane's first step (`git reset --keep <commit>`), next to
// the guard's hook: copying may take longer than the guard's timeout, and it decides nothing. It
// prints nothing, and whatever goes wrong only leaves the lane as it was, with the reason recorded.
//
// Only a clone (blocks shared, modification times kept) is used, never a plain copy. Cargo judges
// what is up to date by modification times: with a plain copy, which gets the time of the copy, it
// ran a program built from older sources than the lane's (docs/RESEARCH.md). A plain copy
// would also take the directory's full size on disk for every lane.

import { readFileSync, writeFileSync, mkdirSync, existsSync, lstatSync, realpathSync, renameSync, rmSync, statSync, statfsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { git, commandOk, mainRoot, runDir, readCurrent, readJSON, loadConfig, isEntry, redact } from './lib.mjs'

const LANE_START = /(^|[;&|\n])\s*git\s+reset\s+--keep\s+[0-9a-f]{7,40}(?![\w./-])/
// Below the hook's own timeout (300 s in hooks.json), so a slow clone is still cleaned up here.
const CLONE_TIMEOUT_MS = 240000

export const seedsDir = (root, runId) => join(runDir(root, runId), 'seeds')

// The lane a builder's call comes from: { root, runId, lane, id }, or null for every other call.
export function laneOf(input) {
  if (input.agent_type !== 'areteloop:builder' || input.tool_name !== 'Bash') return null
  if (!LANE_START.test(String((input.tool_input && input.tool_input.command) || ''))) return null
  const root = mainRoot(input.cwd || process.cwd())
  const lane = root && git(['rev-parse', '--show-toplevel'], input.cwd || process.cwd(), { allowFail: true })
  if (!lane) return null
  const prefix = `${realpathSync(root)}/.claude/worktrees/`
  const real = realpathSync(lane)
  const id = real.startsWith(prefix) ? real.slice(prefix.length) : ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return null
  const runId = readCurrent(root)
  const run = runId && readJSON(join(runDir(root, runId), 'run.json'))
  return run && run.status === 'running' ? { root: realpathSync(root), runId, lane: real, id } : null
}

// Whether `src` can be cloned to `dir`. On macOS this must be known beforehand: `cp -c` makes a plain
// copy by itself where it cannot clone, and Node.js has no copy mode there that fails instead. Cloning
// needs one volume, and APFS, which the startup volume of every supported macOS uses. Elsewhere
// `cp --reflink=always` fails by itself.
export function canClone(src, dir) {
  if (process.platform !== 'darwin') return true
  return statSync(src).dev === statSync(dir).dev && statfsSync(dir).type === statfsSync('/').type
}

function cloneDirectory(src, dest) {
  const args = process.platform === 'darwin' ? ['-c', '-R', '-p'] : ['--reflink=always', '-R', '-p']
  execFileSync('cp', [...args, src, dest], { stdio: ['ignore', 'ignore', 'pipe'], timeout: CLONE_TIMEOUT_MS })
}

// Why a directory is not cloned into the lane, or '' when it may be.
function refusal(root, lane, path) {
  const src = join(root, path)
  if (!existsSync(src)) return 'the main checkout does not have it yet'
  if (!lstatSync(src).isDirectory() || realpathSync(src) !== src) return 'it is not a plain directory of the repository'
  if (!commandOk('git', ['check-ignore', '-q', '--', path], root)) return 'git does not ignore it, or tracks files in it'
  if (existsSync(join(lane, path))) return 'the lane already has it'
  if (!existsSync(dirname(join(lane, path)))) return 'its parent directory is not in the lane'
  return ''
}

export function seedLane(input, { cloneable = canClone, clone = cloneDirectory } = {}) {
  const at = laneOf(input)
  if (!at) return null
  const paths = loadConfig(at.root).config.laneSeed
  if (!paths.length) return null
  // Once per lane, also if its builder removes the directory and repeats the step.
  mkdirSync(seedsDir(at.root, at.runId), { recursive: true })
  const file = join(seedsDir(at.root, at.runId), `${at.id}.json`)
  const save = (record, flag) => writeFileSync(file, JSON.stringify(redact(record)) + '\n', { flag })
  const record = { at: new Date().toISOString(), lane: at.id, directories: [] }
  try { save(record, 'wx') } catch (e) { if (e.code === 'EEXIST') return null; throw e }
  // Cloned next to the lane's git data first, so a clone that is cut off never stands in for the
  // directory: git removes what is left there together with the worktree.
  const holding = git(['rev-parse', '--absolute-git-dir'], at.lane)
  for (const path of paths) {
    const started = Date.now()
    const temp = join(holding, 'areteloop-seed')
    let skipped
    try {
      skipped = refusal(at.root, at.lane, path)
      if (!skipped && !cloneable(join(at.root, path), holding)) skipped = 'this file system cannot clone it'
      if (!skipped) {
        clone(join(at.root, path), temp)
        renameSync(temp, join(at.lane, path))
      }
    } catch (e) {
      skipped = `the clone failed: ${String(e.stderr || e.message).trim().split('\n')[0].slice(0, 200)}`
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
    record.directories.push(skipped ? { path, skipped } : { path, seconds: Math.round((Date.now() - started) / 100) / 10 })
    save(record, 'w')
  }
  return record
}

if (isEntry(import.meta.url)) {
  try {
    seedLane(JSON.parse(readFileSync(0, 'utf8')))
  } catch (e) {
    process.stderr.write(`areteloop seed: ${e.message}\n`)
  }
  process.exit(0)
}
