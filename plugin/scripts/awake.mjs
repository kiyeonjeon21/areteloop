#!/usr/bin/env node
// Keeps the machine from idle sleep while a run is working (#67), and records when it slept anyway.
//
// state.mjs starts one detached watcher per run when the run is prepared or resumed. The watcher
// runs the platform's sleep inhibitor as its child, tied to its own process id, so the inhibitor
// cannot outlive it: `caffeinate -i -w <pid>` on macOS (`caffeinate -d -i -w <pid>` when keepAwake
// is "display", so the display stays on and the session unlocked for GUI checks, #111), and on
// Linux `systemd-inhibit` around `tail --pid=<pid>` for either value. The watcher reads keepAwake
// from the configuration itself. Once a minute it checks the run and ends itself when the run is no longer
// running, its state is gone, or nothing was recorded for three hours (a session that died without
// ending the run). A clock that jumped far past the minute means the machine slept regardless (a
// closed lid, or no inhibitor); that stretch goes to sleep.jsonl and is not counted as working time.
//
// This is the plugin's one process that outlives a command. It holds no data and serves nothing,
// and the rules above bound its life (docs/DESIGN.md).

import { spawn } from 'node:child_process'
import { accessSync, constants, statSync, writeFileSync, rmSync, readFileSync, realpathSync } from 'node:fs'
import { join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runDir, readJSON, appendJSONL, SAFE_ID, loadConfig } from './lib.mjs'

export const TICK_MS = 60 * 1000
export const IDLE_MS = 3 * 60 * 60 * 1000
// A tick that came this much later than due means the machine was asleep in between.
export const SLEEP_GAP_MS = 90 * 1000
// Files the run's workflow and hook write; the watcher's own files are not activity.
const ACTIVITY_FILES = ['run.json', 'events.jsonl', 'usage.jsonl', 'timings.jsonl', 'results.jsonl', 'args.json']

// The command that keeps the machine awake while process `pid` lives, or null where there is none.
// keepAwake "display" also keeps the display on where the platform has a flag for it (macOS).
export function inhibitor(platform, pid, onPath, keepAwake = true) {
  if (platform === 'darwin' && onPath('caffeinate')) return { command: 'caffeinate', args: [...(keepAwake === 'display' ? ['-d'] : []), '-i', '-w', String(pid)] }
  if (platform === 'linux' && onPath('systemd-inhibit') && onPath('tail')) {
    return { command: 'systemd-inhibit', args: ['--what=idle:sleep', '--who=areteloop', '--why=an areteloop run is working', '--mode=block', 'tail', `--pid=${pid}`, '-f', '/dev/null'] }
  }
  return null
}

export function onPath(name, path = process.env.PATH || '') {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue
    try {
      accessSync(join(dir, name), constants.X_OK)
      return true
    } catch {}
  }
  return false
}

// Why the watcher should end now, or ''.
export function endReason(run, lastActivity, now, idleMs = IDLE_MS) {
  if (!run) return 'the run state is gone'
  if (run.status !== 'running') return `the run is ${run.status}`
  if (Number.isFinite(lastActivity) && now - lastActivity > idleMs) return `nothing was recorded for ${Math.round(idleMs / 60000)} minutes`
  return ''
}

// The stretch the machine slept between two ticks, as {from, to}, or null. A timer does not advance
// while the machine sleeps, but the wall clock does, so the excess over the tick is sleep.
export function slept(prevWall, nowWall, tickMs = TICK_MS) {
  const excess = nowWall - prevWall - tickMs
  if (!(excess > SLEEP_GAP_MS)) return null
  return { from: new Date(prevWall).toISOString(), to: new Date(prevWall + excess).toISOString(), ms: excess }
}

export function lastActivity(dir) {
  let last = NaN
  for (const f of ACTIVITY_FILES) {
    try {
      const t = statSync(join(dir, f)).mtimeMs
      if (!(last >= t)) last = t
    } catch {}
  }
  return last
}

export function watch(root, runId, { tickMs = TICK_MS, idleMs = IDLE_MS, platform = process.platform, path = process.env.PATH, keepAwake = true } = {}) {
  const dir = runDir(root, runId)
  const marker = join(dir, 'awake.json')
  const how = inhibitor(platform, process.pid, name => onPath(name, path), keepAwake)
  let child = null
  if (how) {
    child = spawn(how.command, how.args, { stdio: 'ignore' })
    child.on('error', () => { child = null })
  }
  writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), inhibitor: how ? how.command : null }) + '\n')
  const end = () => {
    if (child) try { child.kill() } catch {}
    try {
      const m = JSON.parse(readFileSync(marker, 'utf8'))
      if (m.pid === process.pid) rmSync(marker, { force: true })
    } catch {}
    process.exit(0)
  }
  process.on('SIGTERM', end)
  process.on('SIGINT', end)
  let prev = Date.now()
  const tick = () => {
    const now = Date.now()
    const gap = slept(prev, now, tickMs)
    if (gap) appendJSONL(join(dir, 'sleep.jsonl'), gap)
    prev = now
    if (endReason(readJSON(join(dir, 'run.json')), lastActivity(dir), now, idleMs)) return end()
    setTimeout(tick, tickMs)
  }
  setTimeout(tick, tickMs)
}

const invoked = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } })()
if (invoked) {
  const [root, runId, tick, idle] = process.argv.slice(2)
  if (!root || !SAFE_ID.test(String(runId))) process.exit(2)
  const opts = {}
  if (/^\d+$/.test(String(tick || ''))) opts.tickMs = Number(tick)
  if (/^\d+$/.test(String(idle || ''))) opts.idleMs = Number(idle)
  opts.keepAwake = loadConfig(root).config.keepAwake
  watch(root, runId, opts)
}
