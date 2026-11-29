import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

export function sh(cwd, cmd, args) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

// A throwaway repository with one commit on main. Returns its real path and a cleanup function.
export function tempRepo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'areteloop-test-')))
  sh(dir, 'git', ['init', '-q', '-b', 'main'])
  sh(dir, 'git', ['config', 'user.email', 'test@example.com'])
  sh(dir, 'git', ['config', 'user.name', 'Test'])
  sh(dir, 'git', ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(dir, 'README.md'), '# sample\n')
  sh(dir, 'git', ['add', '.'])
  sh(dir, 'git', ['commit', '-qm', 'init'])
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}
