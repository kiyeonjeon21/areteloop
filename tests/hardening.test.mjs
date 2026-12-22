// Hardening (M6): the guard against commands built to get around it, the hook's checks after each
// answer that catch what the guard cannot read, and the disclosure check between public and private
// repositories of one run.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepare, stop } from '../plugin/scripts/state.mjs'
import { decide, screenOutput } from '../plugin/scripts/hook.mjs'
import { loadConfig, resolveRegistry } from '../plugin/scripts/lib.mjs'
import { tempRepo, sh } from './helpers.mjs'

const CONFIG_HOME = mkdtempSync(join(tmpdir(), 'areteloop-config-'))
writeFileSync(join(CONFIG_HOME, 'areteloop.json'), '{"keepAwake": false}\n')
process.on('exit', () => rmSync(CONFIG_HOME, { recursive: true, force: true }))
process.env.CLAUDE_CONFIG_DIR = CONFIG_HOME

const bash = (role, command, cwd) => decide({ agent_type: `areteloop:${role}`, tool_name: 'Bash', tool_input: { command }, cwd })
const denied = d => !!d && d.hookSpecificOutput.permissionDecision === 'deny'
const reason = d => (d ? d.hookSpecificOutput.permissionDecisionReason : '')
const output = (role, out, cwd) => screenOutput({ agent_type: `areteloop:${role}`, tool_name: 'StructuredOutput', tool_input: out, cwd })
const head = dir => sh(dir, 'git', ['rev-parse', 'HEAD'])
const commit = (dir, file, text = 'x', message = `change ${file}`) => { writeFileSync(join(dir, file), text); sh(dir, 'git', ['add', file]); sh(dir, 'git', ['commit', '-qm', message]); return head(dir) }
const runOf = (app, runId) => JSON.parse(readFileSync(join(app, '.git', 'areteloop', 'runs', runId, 'run.json'), 'utf8'))

// An application (private), a library it uses (writable, public), and a read-only repository.
function trio({ terms } = {}) {
  const repos = [tempRepo(), tempRepo(), tempRepo()]
  const [app, lib, docs] = repos.map(r => r.dir)
  mkdirSync(join(app, '.claude'), { recursive: true })
  writeFileSync(join(app, '.claude', 'areteloop.local.json'), JSON.stringify({
    multiRepo: {
      primary: 'app',
      repositories: [
        { id: 'app', path: '.', visibility: 'private' },
        { id: 'lib', path: lib, access: 'read-write', visibility: 'public' },
        { id: 'docs', path: docs, access: 'read-only', visibility: 'internal' },
      ],
      dependencies: [{ consumer: 'app', provider: 'lib' }],
      ...(terms ? { confidentialTerms: terms } : {}),
    },
  }))
  return { app, lib, docs, cleanup: () => repos.forEach(r => r.cleanup()) }
}

// ---------------------------------------------------------------------------
// The guard: commands that run other commands
// ---------------------------------------------------------------------------

test('the guard checks what find -exec, xargs, parallel, watch and flock run, in every run', () => {
  const r = tempRepo()
  try {
    prepare({ phase: 'all', requirement: 'x' }, r.dir)
    for (const c of [
      'find . -maxdepth 0 -exec git push origin HEAD \\;',
      'find . -name x -execdir git commit -m x \\;', // runs in each file's directory
      'xargs -a list.txt git push origin', // -a takes a value; the command is git push
      'parallel git push ::: origin',
      'parallel ::: "git push origin"',
      'watch -n 5 git push',
      "watch 'git push origin'",
      'watch -c git push',
      'flock /tmp/l git push',
      "flock /tmp/l -c 'git push'",
      'setsid git push',
      'ls | parallel', // commands read from input
    ]) assert.ok(denied(bash('builder', c, r.dir)), c)
    for (const c of [
      'git ls-files | xargs grep -n foo',
      'git ls-files -z | xargs -0 -n 1 echo',
      'find . -name "*.md" -exec grep -l x {} +',
      'find . -name "*.js" -exec git add {} +',
      'ls | parallel echo',
      'watch -n 1 ls',
      'flock -w 3 /tmp/l git status',
    ]) assert.equal(bash('builder', c, r.dir), null, c)
    assert.equal(bash('tester', 'find . -name "*.md" -exec grep -l x {} +', r.dir), null)
    assert.ok(denied(bash('tester', 'find . -name x -exec rm {} \\;', r.dir)), 'read-only roles stay read-only inside find -exec')
  } finally { r.cleanup() }
})

test('a command the shell runs is never skipped as a heredoc body', () => {
  // The lexer skipped every heredoc body, and read `<<` as a heredoc where the shell does not.
  const r = tempRepo()
  try {
    for (const role of ['tester', 'reviewer', 'builder']) {
      for (const c of [
        'cat <<EOF\n$(git push origin main)\nEOF', // an unquoted body runs its command substitutions
        'cat <<EOF\n`git push origin main`\nEOF',
        'cat <<EOF\nx ${y:-$(git push origin main)} \'$(git push origin main)\'\nEOF',
        'cat <<-EOF\n\t$(( $(git push origin main) ))\n\tEOF',
        'echo hi # <<E\ngit push origin main\nE', // a comment starts no heredoc
        '(( a = 1 << 2 ))\ngit push origin main\n2', // a shift in an arithmetic command
        'for (( i = 1 << 2; i < 0; i++ )); do :; done\ngit push origin main\n2',
        'echo ${x:-<<E}\ngit push origin main\nE', // text in a parameter expansion
        'echo ${x:-"<<E"}\ngit push origin main\nE',
      ]) {
        const d = bash(role, c, r.dir)
        assert.ok(denied(d), `${role}: ${JSON.stringify(c)}`)
        assert.match(reason(d), /only the shipper may push/, `${role}: ${JSON.stringify(c)}`)
      }
    }
    // Real heredocs keep working: a quoted body is text, an unquoted one without commands only expands variables.
    for (const c of [
      "cat <<'EOF'\n$(git push origin main)\nEOF",
      'cat <<\\EOF\n`git push origin main`\nEOF',
      'cat <<EOF\nrun git push origin main by hand, then $HOME\nEOF',
      'cat <<EOF\nescaped \\$(git push origin main)\nEOF',
      'echo "a#b" <<E\ngit push origin main\nE',
      'echo $# <<E\ngit push origin main\nE',
    ]) assert.equal(bash('tester', c, r.dir), null, JSON.stringify(c))
    // An unterminated parameter expansion cannot be read safely.
    assert.match(reason(bash('tester', 'echo ${x:-a\ngit push origin main', r.dir)), /could not be parsed safely/)
  } finally { r.cleanup() }
})

test('the guard reads each wrapper\'s options as that wrapper does', () => {
  // One list of valued options for every wrapper read caffeinate's -d as xargs's -d, and hid the push.
  const r = tempRepo()
  try {
    for (const role of ['tester', 'reviewer', 'builder']) {
      for (const c of [
        'caffeinate -d git push origin main', 'caffeinate -s git push origin main', 'caffeinate -u git push origin main',
        'caffeinate -di git push origin main', 'caffeinate -w 1 git push origin main', 'caffeinate -w $P git push origin main', 'caffeinate -dw $P git push origin main', 'caffeinate -t 5 git push origin main',
        'stdbuf -o L git push origin main', 'stdbuf -e 0 git push origin main', 'stdbuf -oL git push origin main', 'stdbuf --output L git push origin main', 'stdbuf --output=L git push origin main',
        'time -o out git push origin main', 'time -p git push origin main', 'time -f %e git push origin main',
        'timeout -s KILL 5 git push origin main', 'timeout --foreground 5 git push origin main', 'timeout -v 5 git push origin main',
        'timeout 0.5 git push origin main', 'timeout 1.5m git push origin main', 'timeout -k 1 .5 git push origin main', 'timeout $D git push origin main', 'timeout -v 0.5 git push origin main',
        'nice -n 5 git push origin main', 'ionice -c 3 git push origin main', 'ionice -t git push origin main',
        'env -u HOME git push origin main', 'env -P /usr/bin git push origin main', 'env -i git push origin main',
        'exec -a x git push origin main', 'exec -c git push origin main', 'setsid -w git push origin main', 'chronic -e git push origin main',
        'xargs -0 git push origin main', 'xargs -t git push origin main', 'xargs --replace git push origin main',
      ]) {
        const d = bash(role, c, r.dir)
        assert.ok(denied(d), `${role}: ${c}`)
        assert.match(reason(d), /only the shipper may push/, `${role}: ${c}`)
      }
      // Options of rlwrap are too many to list: with any, the command is refused.
      assert.match(reason(bash(role, 'rlwrap -a git push origin main', r.dir)), /could not be parsed safely/)
    }
    // A judge in run 60 had `caffeinate -w $SP` refused as a program from a variable.
    for (const c of ['caffeinate -w $SP', 'sleep 6 & SP=$!; caffeinate -d -i -w $SP & CP=$!; wait $SP', 'caffeinate -t $T', 'stdbuf -oL npm test', 'stdbuf -o L npm test', 'timeout -s KILL 5 npm test', 'timeout $D npm test', 'timeout 2.5 npm test', 'env -u X npm test', 'nice -n 5 npm test', 'rlwrap node', 'time -o /dev/null npm test']) {
      assert.equal(bash('tester', c, r.dir), null, c)
    }
  } finally { r.cleanup() }
})

test('a variable a wrapper sets is never read as one of its options', () => {
  // `env LANG=C git reset --hard` was allowed: the C at the end of LANG=C was read as env -C, which
  // takes a value, so git was skipped as that value. A random test directory ending in u made a
  // guard test fail now and then the same way.
  const r = tempRepo()
  try {
    for (const role of ['tester', 'builder']) {
      for (const c of [
        'env LANG=C git reset --hard', 'env X=u git push --force origin main', 'env X=P git push origin main', 'env X=S git push origin main',
        'env A=1 B=u git push origin main', 'env -i X=u git push origin main', 'env X=u rm -rf /',
        'stdbuf X=o git push origin main', 'xargs X=n git push origin main', 'ionice X=c git push origin main', 'caffeinate X=w git push origin main',
        'timeout X=u git push origin main', 'nice X=n git push origin main',
      ]) assert.ok(denied(bash(role, c, r.dir)), `${role}: ${c}`)
    }
    assert.match(reason(bash('builder', 'env GIT_WORK_TREE=/tmp/u git add a.txt', r.dir)), /may not run with GIT_DIR/)
    for (const c of ['env LANG=C npm test', 'env X=u npm test', 'env -u X Y=u npm test']) assert.equal(bash('tester', c, r.dir), null, c)
  } finally { r.cleanup() }
})

test('in a run with several repositories, what xargs or find fill in is a directory no one can read', () => {
  const t = trio()
  try {
    prepare({ phase: 'all', requirement: 'x' }, t.app)
    for (const c of [
      `echo ${t.docs} | xargs -I{} git -C {} commit -am x`,
      `echo ${t.docs} | xargs -n 1 sh -c 'git -C "$0" commit -am x'`,
      `echo ${t.docs} commit -am x | xargs git -C`, // the subcommand comes from input too
      `find ${t.docs} -maxdepth 0 -exec git -C {} commit -am x \\;`,
    ]) assert.ok(denied(bash('builder', c, t.app)), c)
    assert.equal(bash('builder', `echo a.txt | xargs git -C ${t.lib} add`, t.app), null, 'a literal -C with names from input')
  } finally { t.cleanup() }
})

// ---------------------------------------------------------------------------
// The guard: shell commands that write into another repository
// ---------------------------------------------------------------------------

test('shell commands may not write into a read-only or unregistered repository, by path or symbolic link', () => {
  const t = trio()
  const stranger = tempRepo()
  const links = mkdtempSync(join(tmpdir(), 'areteloop-links-'))
  try {
    const args = prepare({ phase: 'all', requirement: 'x' }, t.app)
    symlinkSync(t.docs, join(links, 'docs'))
    const scratch = runOf(t.app, args.runId).scratch
    for (const c of [
      `rm -rf ${t.docs}/src`, `rm ${t.docs}/README.md`, `cp a.txt ${t.docs}/a.txt`, `cp -t ${t.docs} a.txt`, `mv ${t.docs}/README.md b.md`,
      `echo x > ${t.docs}/a.txt`, `echo x >> ${t.docs}/README.md`, `tee ${t.docs}/a.txt < a.txt`, `sed -i '' s/a/b/ ${t.docs}/README.md`,
      `touch ${t.docs}/a`, `mkdir ${t.docs}/new`, `ln -s /etc ${t.docs}/etc`, `dd if=a.txt of=${t.docs}/a.txt`, `chmod +x ${t.docs}/README.md`,
      `cd ${t.docs} && echo x > a.txt`, `echo x > ${join(links, 'docs')}/a.txt`, `echo x > ${stranger.dir}/a.txt`, `rm ${stranger.dir}/README.md`,
      // A path named once in a variable is checked as that path.
      `D=${t.docs}; echo x > $D/a.txt`, `D=${t.docs} && rm -rf \${D}/src`, `R=${t.docs}; D=$R/src; mkdir -p $D/new`,
    ]) assert.ok(denied(bash('builder', c, t.app)), c)
    assert.match(reason(bash('builder', `echo x > ${t.docs}/a.txt`, t.app)), /repository "docs" is read-only for this run/)
    for (const c of [
      `echo x > ${t.lib}/a.txt`, `cp ${t.docs}/README.md notes.md`, `cp ${t.docs}/README.md ${t.lib}/NOTES.md`, 'echo x > a.txt',
      `echo x > ${scratch}/out.txt`, 'echo x > /dev/null', 'npm test 2>&1 | tee /dev/stderr', `echo x > ${links}/plain.txt`,
      `cat ${t.docs}/README.md > copy.md`, 'echo x > "$TMPDIR/out.txt"', `L=${t.lib}; echo x > $L/a.txt`,
    ]) assert.equal(bash('builder', c, t.app), null, c)
  } finally { t.cleanup(); stranger.cleanup(); rmSync(links, { recursive: true, force: true }) }
})

test('a single-repository run keeps writing outside the repository as before', () => {
  const r = tempRepo()
  const other = tempRepo()
  try {
    prepare({ phase: 'all', requirement: 'x' }, r.dir)
    assert.equal(bash('builder', `echo x > ${other.dir}/a.txt`, r.dir), null)
  } finally { r.cleanup(); other.cleanup() }
})

// ---------------------------------------------------------------------------
// The hook: read-only repositories after each answer
// ---------------------------------------------------------------------------

test('a builder\'s answer is refused while a read-only repository differs from where the run found it', () => {
  const t = trio()
  try {
    writeFileSync(join(t.docs, 'scratch.txt'), 'the user\'s own untracked file')
    const args = prepare({ phase: 'all', requirement: 'x' }, t.app)
    const stamp = { runId: args.runId, phase: 'build', iteration: 1 }
    const libHead = commit(t.lib, 'a.txt')
    const report = over => ({ run: stamp, status: 'done', completedTaskIds: ['T1'], headSha: libHead, commits: [libHead], filesChanged: ['a.txt'], branch: '', worktreePath: '', notes: '', blockers: [], repo: 'lib', ...over })
    assert.equal(output('builder', report(), t.app), null, 'an untracked file that was there before is fine')

    // A script wrote there: changed content of the existing untracked file, then a new file, then a commit.
    writeFileSync(join(t.docs, 'scratch.txt'), 'changed by a script')
    assert.match(reason(output('builder', report(), t.app)), /read-only repositories of the run changed.*\n- docs .*changed files now: scratch\.txt/s)
    writeFileSync(join(t.docs, 'scratch.txt'), 'the user\'s own untracked file')
    assert.equal(output('builder', report(), t.app), null)
    writeFileSync(join(t.docs, 'gen.js'), 'x')
    assert.match(reason(output('builder', report(), t.app)), /changed files now: .*gen\.js/)
    rmSync(join(t.docs, 'gen.js'))
    writeFileSync(join(t.docs, 'README.md'), 'edited')
    assert.match(reason(output('builder', report(), t.app)), /- docs .*README\.md/)
    sh(t.docs, 'git', ['commit', '-qam', 'by a script'])
    assert.match(reason(output('builder', report(), t.app)), /- docs .*HEAD moved from/)

    // A builder that did not do it says so, and the run stops; a passing verdict waits.
    assert.equal(output('builder', report({ status: 'failed', blockers: ['docs changed; not by me'] }), t.app), null)
    const verdict = v => ({ run: { ...stamp, phase: 'judge' }, verdict: v, criteria: [], unrelatedChanges: [], rationale: '', rootCause: 'none', requiredFixes: [] })
    assert.match(reason(output('judge', verdict('PASS'), t.app)), /A run cannot pass while they differ.*Report verdict BLOCKED/s)
    assert.equal(output('judge', verdict('BLOCKED'), t.app), null)

    // Resuming takes the repository as it is now.
    stop(args.runId, t.app)
    prepare({ phase: 'resume', runId: args.runId }, t.app)
    assert.ok(runOf(t.app, args.runId).revalidated.snapshots.docs)
    assert.equal(output('builder', report(), t.app), null)
  } finally { t.cleanup() }
})

test('the reviewer and the judge must leave every writable repository clean, and may undo what they wrote there', () => {
  const t = trio()
  try {
    const args = prepare({ phase: 'all', requirement: 'x' }, t.app)
    const runDir = join(t.app, '.git', 'areteloop', 'runs', args.runId)
    writeFileSync(join(runDir, 'events.jsonl'), JSON.stringify({ role: 'tester', output: { workingTreeClean: true, headSha: head(t.app) } }) + '\n')
    const review = { run: { runId: args.runId, phase: 'review', iteration: 1 }, findings: [], summary: '' }
    assert.equal(output('reviewer', review, t.app), null)
    writeFileSync(join(t.lib, 'README.md'), 'rewritten by a formatter')
    writeFileSync(join(t.lib, 'coverage.json'), '{}')
    assert.match(reason(output('reviewer', review, t.app)), new RegExp(`working trees changed.*README\\.md \\(in ${t.lib}\\).*coverage\\.json \\(in ${t.lib}\\).*git -C <repository> restore`, 's'))

    const scratch = runOf(t.app, args.runId).scratch
    mkdirSync(scratch, { recursive: true })
    assert.equal(bash('reviewer', `git -C ${t.lib} restore -- README.md`, t.app), null)
    assert.equal(bash('reviewer', `mv ${t.lib}/coverage.json ${scratch}/`, t.app), null)
    assert.ok(denied(bash('reviewer', `git -C ${t.lib} restore -- .`, t.app)), 'never in bulk')
    assert.ok(denied(bash('reviewer', `git -C ${t.lib} restore -- a.txt`, t.app)), 'only a file that changed')
    assert.ok(denied(bash('reviewer', `mv ${t.lib}/README.md ${scratch}/`, t.app)), 'only a new file is moved away')
    assert.ok(denied(bash('reviewer', `git -C ${t.docs} restore -- README.md`, t.app)), 'never in a read-only repository')
    sh(t.lib, 'git', ['restore', '--', 'README.md'])
    rmSync(join(t.lib, 'coverage.json'))
    assert.equal(output('reviewer', review, t.app), null)
  } finally { t.cleanup() }
})

// ---------------------------------------------------------------------------
// Disclosure: a public repository must not name a private one
// ---------------------------------------------------------------------------

test('a commit to a public repository that names a private one of the run is refused before it is made', () => {
  const t = trio({ terms: ['Project Falcon'] })
  try {
    commit(t.lib, 'USERS.md', 'Known users: the docs team.\n') // "docs" is used in the library before the run
    const args = prepare({ phase: 'all', requirement: 'x' }, t.app)
    const dirName = t.app.split('/').pop()
    writeFileSync(join(t.lib, 'a.js'), 'export const a = 1\n')
    sh(t.lib, 'git', ['add', 'a.js'])
    assert.equal(bash('builder', `git -C ${t.lib} commit -m "feat: add a"`, t.app), null)
    assert.match(reason(bash('builder', `git -C ${t.lib} commit -m "feat: add a for the app"`, t.app)), /repository "lib" is public.*the commit message names "app" \(the id of private repository "app"\)/s)
    assert.match(reason(bash('builder', `git -C ${t.lib} commit -m "feat: ready for project falcon"`, t.app)), /"Project Falcon" \(a term listed in multiRepo\.confidentialTerms\)/)
    assert.equal(bash('builder', `git -C ${t.lib} commit -m "feat: add a for docs"`, t.app), null, 'a name the library used before the run')
    assert.equal(bash('builder', `git -C ${t.lib} commit -m "feat: the happy path, as an application expects"`, t.app), null, 'whole words only')
    writeFileSync(join(t.lib, 'msg.txt'), `feat: a\n\nTested in ${dirName}.\n`)
    assert.match(reason(bash('builder', `git -C ${t.lib} commit -F msg.txt`, t.app)), /the directory name of private repository "app"/)
    assert.match(reason(bash('builder', `git -C ${t.lib} commit -F - <<'EOF'\nfeat: a\n\nSee ${t.app}/src.\nEOF`, t.app)), /the path of private repository "app"/)
    assert.match(reason(bash('builder', `git -C ${t.lib} commit -m "$(cat <<'EOF'\nfeat: a\n\nFor the app.\nEOF\n)"`, t.app)), /the commit message names "app"/)
    // The run's scratch directory is inside the private application: its path is not the message.
    const scratch = runOf(t.app, args.runId).scratch
    mkdirSync(scratch, { recursive: true })
    writeFileSync(join(scratch, 'msg.txt'), 'feat: add a\n')
    assert.equal(bash('builder', `git -C ${t.lib} commit -F ${scratch}/msg.txt`, t.app), null)
    assert.equal(bash('builder', `cd ${t.lib} && npm test && git -C ${t.lib} commit -m "feat: add a"`, t.app), null)
    // A real builder checked its own commit in the same command (run 46): the check is not the message.
    assert.equal(bash('builder', `git -C ${t.lib} commit -q -m "feat: add a" -m "Upper-cases letters." && git -C ${t.lib} rev-parse HEAD; ! git -C ${t.lib} log HEAD~1..HEAD | grep -iqE 'falcon|\\.\\./app|${t.app}' && echo clean`, t.app), null)

    // What the commit adds: staged or not, and a file's name.
    writeFileSync(join(t.lib, 'a.js'), `// mirrors the app's parser\nexport const a = 1\n`)
    assert.match(reason(bash('builder', `git -C ${t.lib} commit -am "feat: a"`, t.app)), /- a\.js: `\/\/ mirrors the app's parser` names "app"/)
    writeFileSync(join(t.lib, 'a.js'), 'export const a = 1\n')
    writeFileSync(join(t.lib, `${dirName}.md`), 'notes\n')
    sh(t.lib, 'git', ['add', `${dirName}.md`])
    assert.match(reason(bash('builder', `git -C ${t.lib} commit -m "docs: notes"`, t.app)), /the file name .* names/)
    sh(t.lib, 'git', ['rm', '-q', '--cached', `${dirName}.md`])
    rmSync(join(t.lib, `${dirName}.md`))

    // The private application may name the public library; an internal one counts as private.
    writeFileSync(join(t.app, 'b.js'), '// uses lib\n')
    sh(t.app, 'git', ['add', 'b.js'])
    assert.equal(bash('builder', 'git commit -m "feat: use lib, documented in docs"', t.app), null)
    assert.equal(bash('builder', `git commit -m "feat: see ${t.docs}"`, t.app), null, 'a private repository may name an internal one')
    writeFileSync(join(t.lib, 'b.js'), `// see ${t.docs}\n`)
    sh(t.lib, 'git', ['add', 'b.js'])
    assert.match(reason(bash('builder', `git -C ${t.lib} commit -m "feat: b"`, t.app)), /the path of internal repository "docs"/)
  } finally { t.cleanup() }
})

test('a commit a script made in a public repository is caught after the answer, and the builder can only report failure', () => {
  const t = trio()
  try {
    const args = prepare({ phase: 'all', requirement: 'x' }, t.app)
    const stamp = { runId: args.runId, phase: 'build', iteration: 1 }
    const report = (h, over) => ({ run: stamp, status: 'done', completedTaskIds: ['T1'], headSha: h, commits: [h], filesChanged: [], branch: '', worktreePath: '', notes: '', blockers: [], repo: 'lib', ...over })
    let h = commit(t.lib, 'a.js', 'export const a = 1\n')
    assert.equal(output('builder', report(h), t.app), null)
    h = commit(t.lib, 'b.js', 'export const b = 2\n', 'feat: b, as the app needs it')
    assert.match(reason(output('builder', report(h), t.app)), /run's commits there name another repository.*commit [0-9a-f]+, its message: names "app".*never rewrites commits.*Report status "failed"/s)
    h = commit(t.lib, 'c.js', `// ported from ${t.app.split('/').pop()}\n`, 'feat: c')
    assert.match(reason(output('builder', report(h), t.app)), /c\.js: .*the directory name of private repository "app"/)
    sh(t.lib, 'git', ['rm', '-q', 'c.js'])
    sh(t.lib, 'git', ['commit', '-qm', 'drop c'])
    assert.match(reason(output('builder', report(head(t.lib)), t.app)), /commit [0-9a-f]+, c\.js/, 'removed again, it stays in the commit that added it')
    assert.equal(output('builder', report(head(t.lib), { status: 'failed', blockers: ['commits name app'] }), t.app), null)
  } finally { t.cleanup() }
})

test('confidential terms are validated, add up across files, and are kept with the run', () => {
  const t = trio({ terms: ['Project Falcon'] })
  try {
    mkdirSync(join(t.app, '.claude'), { recursive: true })
    commit(t.app, '.claude/areteloop.json', JSON.stringify({ multiRepo: { confidentialTerms: ['acme-internal', 'Project Falcon'] } }))
    const { config, errors } = loadConfig(t.app)
    assert.deepEqual(errors, [])
    assert.deepEqual(config.multiRepo.confidentialTerms, ['acme-internal', 'Project Falcon'])
    assert.deepEqual(resolveRegistry(t.app, config.multiRepo).confidentialTerms, ['acme-internal', 'Project Falcon'])
    const args = prepare({ phase: 'all', requirement: 'x' }, t.app)
    assert.deepEqual(runOf(t.app, args.runId).confidentialTerms, ['acme-internal', 'Project Falcon'])
    for (const bad of [['ab'], 'Falcon', [3], ['a\nb c']]) {
      writeFileSync(join(t.app, '.claude', 'areteloop.json'), JSON.stringify({ multiRepo: { confidentialTerms: bad } }))
      assert.match(loadConfig(t.app).errors.join('\n'), /confidentialTerms must be a list/, JSON.stringify(bad))
    }
  } finally { t.cleanup() }
})

test('a single-repository run has nothing to disclose and keeps its state as before', () => {
  const r = tempRepo()
  try {
    const args = prepare({ phase: 'all', requirement: 'x' }, r.dir)
    const run = runOf(r.dir, args.runId)
    assert.equal(run.repos, undefined)
    assert.equal(run.confidentialTerms, undefined)
    writeFileSync(join(r.dir, 'a.js'), 'x')
    sh(r.dir, 'git', ['add', 'a.js'])
    assert.equal(bash('builder', 'git commit -m "feat: for the private app at /srv/app"', r.dir), null)
  } finally { r.cleanup() }
})
