import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  runLoop, runRoadmap, baseArgs, happy, spec, plan, task, check, testOut, green, red, built, finding, reviewOut,
  noSimplify, verdict, shipped, sha, unrunnableCheck, countingBudget, integrated,
} from './harness.mjs'

const never = role => () => { throw new Error(`${role} must not be called`) }

test('successful first-pass implementation reaches Ship', async () => {
  const { result, roles } = await runLoop(baseArgs(), happy())
  assert.equal(result.status, 'ready')
  assert.equal(result.terminationReason, 'quality_gate_passed')
  assert.equal(result.iterations, 1)
  assert.deepEqual(roles, ['definer', 'planner', 'tester', 'builder', 'tester', 'reviewer', 'simplifier', 'judge', 'shipper'])
  // Issue #57: local mode pushes nothing, so nothing is shipped although the gate passed.
  assert.equal(result.shipped, false)
  assert.equal(result.gatePassed, true)
})

test('every agent is told the run\'s scratch directory', async () => {
  const { calls } = await runLoop(baseArgs({ repo: { ...baseArgs().repo, scratch: '/var/tmp/areteloop-20261129-120000-ab12' } }), happy())
  for (const c of calls) assert.match(c.prompt, /Scratch directory: \/var\/tmp\/areteloop-20261129-120000-ab12\. Put any file you need outside the repository there/, c.label)
  const plain = await runLoop(baseArgs(), happy())
  assert.doesNotMatch(plain.calls[0].prompt, /Scratch directory/)
})

test('pr mode reports shipped and asks the shipper for a draft pull request', async () => {
  const { result, calls } = await runLoop(baseArgs({ mode: 'pr' }), happy({ shipper: shipped({ status: 'shipped', prUrl: 'https://github.com/o/r/pull/1' }) }))
  assert.equal(result.status, 'shipped')
  assert.equal(result.shipped, true)
  assert.match(calls.at(-1).prompt, /draft pull request/)
})

test('pr mode without a created pull request is ready, not shipped', async () => {
  const { result } = await runLoop(baseArgs({ mode: 'pr' }), happy({ shipper: shipped({ status: 'prepared', notes: 'gh: no GitHub remote' }) }))
  assert.equal(result.status, 'ready')
  assert.equal(result.terminationReason, 'pr_not_created')
  assert.match(result.detail, /no GitHub remote/)
  assert.match(result.nextSteps[0], /no pull request was opened/)
  assert.equal(result.shipped, false)
  assert.equal(result.gatePassed, true)
})

test('a failed ship stops without claiming success', async () => {
  const { result } = await runLoop(baseArgs(), happy({ shipper: shipped({ status: 'failed', notes: 'dirty tree' }) }))
  assert.equal(result.terminationReason, 'ship_failed')
  assert.equal(result.shipped, false)
})

test('failed test followed by successful remediation', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({
    tester: [green(), red(), green()],
    builder: [built(['T1']), built([])],
  }))
  assert.equal(result.status, 'ready')
  assert.equal(result.iterations, 2)
  const fix = calls.filter(c => c.role === 'builder')[1]
  assert.match(fix.prompt, /Make check \\"test\\" pass|Make check "test" pass/)
  assert.match(fix.prompt, /never weaken, skip or delete tests/)
  // Review does not run while checks fail.
  assert.equal(calls.filter(c => c.role === 'reviewer').length, 1)
})

test('blocking review finding followed by a fix', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({
    reviewer: [reviewOut([finding('R1')]), reviewOut()],
    builder: [built(['T1']), built([])],
  }))
  assert.equal(result.status, 'ready')
  assert.equal(result.iterations, 2)
  assert.match(calls.filter(c => c.role === 'builder')[1].prompt, /Fix review finding R1/)
  // The judge never runs while a blocking finding is open.
  const firstJudge = calls.findIndex(c => c.role === 'judge')
  const secondReview = calls.map(c => c.role).lastIndexOf('reviewer')
  assert.ok(firstJudge > secondReview)
})

test('findings without evidence or below high severity never block', async () => {
  const { result } = await runLoop(baseArgs(), happy({
    reviewer: reviewOut([
      finding('R1', { evidence: ' ' }),
      finding('R2', { severity: 'medium' }),
      finding('R3', { severity: 'nit', category: 'maintainability' }),
      finding('R4', { blocking: false }),
    ]),
  }))
  assert.equal(result.status, 'ready')
  assert.equal(result.iterations, 1)
})

test('regression introduced by simplification is reverted and re-verified', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({
    tester: [green(), green(), red(['simplified away']), green()],
    simplifier: { changed: true, commitSha: sha(5), filesChanged: ['src/sum.js'], rationale: 'inline' },
    builder: [built(['T1']), { reverted: true, headSha: sha(6), notes: '' }],
  }))
  assert.equal(result.status, 'ready')
  assert.equal(result.simplify.outcome, 'reverted')
  const revert = calls.find(c => c.label === 'revert simplify #1')
  assert.match(revert.prompt, new RegExp(`git revert --no-edit ${sha(5)}`))
  assert.ok(result.trace.some(t => t.event === 'simplify_regression_reverted'))
  // Verification ran again after the revert, before the judge.
  const roles = calls.map(c => c.role)
  assert.deepEqual(roles.slice(roles.indexOf('simplifier')), ['simplifier', 'tester', 'builder', 'tester', 'judge', 'shipper'])
})

test('a baseline on the commit the previous milestone last tested reuses its results, and runs only what it lacks', async () => {
  const prior = { headSha: sha(3), checks: [{ name: 'test', command: 'npm test', exitCode: 0, status: 'passed', failures: [], durationSeconds: 40 }] }
  const repo = { ...baseArgs().repo, headSha: sha(3) }
  const milestone = { id: 'M2', index: 1, total: 3, last: false }
  const one = await runLoop(baseArgs({ repo, milestone, priorTest: prior }), happy())
  const b = one.calls.find(c => c.label === 'baseline')
  assert.deepEqual([...b.prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1]), ['lint'])
  assert.doesNotMatch(b.prompt, /again/)
  assert.deepEqual(one.result.summary.baselineReused, ['test'])
  assert.ok(one.result.trace.some(t => t.event === 'baseline_reused'))
  // The report hands this milestone's last test pass to the next one.
  assert.equal(one.result.finalTest.headSha, sha(9))
  // Everything reused: no baseline call at all.
  const both = { ...prior, checks: prior.checks.concat([{ name: 'lint', command: 'npm run lint', exitCode: 0, status: 'passed', failures: [], durationSeconds: 3 }]) }
  const two = await runLoop(baseArgs({ repo, milestone, priorTest: both }), happy())
  assert.ok(!two.calls.some(c => c.label === 'baseline'))
  // Another commit: the whole baseline runs.
  const three = await runLoop(baseArgs({ repo: { ...repo, headSha: sha(4) }, milestone, priorTest: both }), happy())
  assert.deepEqual([...three.calls.find(c => c.label === 'baseline').prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1]), ['test', 'lint'])
  assert.deepEqual(three.result.summary.baselineReused, [])
})

test('a simplification that changed only documentation is not tested again; one that changed anything else is', async () => {
  const docs = await runLoop(baseArgs(), happy({ simplifier: { changed: true, commitSha: sha(5), filesChanged: ['README.md', 'docs/usage.md'], rationale: 'tidy' } }))
  assert.equal(docs.result.status, 'ready')
  const roles = docs.calls.map(c => c.role)
  assert.deepEqual(roles.slice(roles.indexOf('simplifier')), ['simplifier', 'judge', 'shipper'])
  assert.ok(docs.result.trace.some(t => t.event === 'simplify_docs_only'))
  // In a roadmap, the next milestone may still reuse the pass: the report names the docs-only commit.
  const milestone = { id: 'M1', index: 0, total: 2, last: false }
  const ms = await runLoop(baseArgs({ milestone }), happy({ simplifier: { changed: true, commitSha: sha(5), filesChanged: ['README.md'], rationale: 'tidy' } }))
  assert.equal(ms.result.finalTest.docsOnlyHead, sha(5))
  const next = await runLoop(baseArgs({ repo: { ...baseArgs().repo, headSha: sha(5) }, milestone: { ...milestone, id: 'M2', index: 1 }, priorTest: ms.result.finalTest }), happy())
  assert.ok(!next.calls.some(c => c.label === 'baseline'))
  // requirements.txt, CMakeLists.txt and MDX pages are not documentation: they change what is built.
  for (const files of [['README.md', 'src/sum.js'], ['test/fixtures/expected.md'], ['requirements.txt'], ['CMakeLists.txt'], ['site/page.mdx'], []]) {
    const r = await runLoop(baseArgs(), happy({ simplifier: { changed: true, commitSha: sha(5), filesChanged: files, rationale: 'tidy' } }))
    const rs = r.calls.map(c => c.role)
    assert.deepEqual(rs.slice(rs.indexOf('simplifier'), rs.indexOf('simplifier') + 2), ['simplifier', 'tester'], files.join(','))
  }
})

test('a chain of tasks linked only by shared documentation is sent back to the planner once', async () => {
  // Issue #74: four tasks each touching CLAUDE.md became one lane; the planner may keep a real chain.
  const chain = plan({ tasks: [task('T1', ['src/a.js', 'CLAUDE.md']), task('T2', ['src/b.js', 'CLAUDE.md'], ['T1']), task('T3', ['src/c.js', 'docs/status.md'], ['T2']), task('T4', ['src/d.js', 'docs/status.md'], ['T3'])] })
  const fixed = plan({ tasks: [task('T1', ['src/a.js']), task('T2', ['src/b.js']), task('T3', ['src/c.js']), task('T4', ['src/d.js']), task('T5', ['CLAUDE.md', 'docs/status.md'], ['T1', 'T2', 'T3', 'T4'], 'small')] })
  const { result, calls } = await runLoop(baseArgs(), happy({ planner: [chain, fixed], builder: built(['T1', 'T2', 'T3', 'T4', 'T5']) }))
  const re = calls.find(c => c.label === 'revise plan')
  assert.ok(re)
  assert.match(re.prompt, /"sharedFiles": \[\s*"CLAUDE\.md"\s*\]/)
  assert.equal(calls.filter(c => c.role === 'planner').length, 2)
  const t = result.trace.find(x => x.event === 'plan_chain_revised')
  assert.deepEqual([t.before, t.after], ['tasks 4, lanes 1', 'tasks 5, lanes 4'])
  assert.equal(result.summary.shape, 'tasks 5, lanes 4')
  // The planner's second answer stands, even if it keeps the chain.
  const kept = await runLoop(baseArgs(), happy({ planner: [chain, chain], builder: built(['T1', 'T2', 'T3', 'T4']) }))
  assert.equal(kept.calls.filter(c => c.role === 'planner').length, 2)
  assert.equal(kept.result.summary.shape, 'tasks 4, lanes 1')
  // The issue's case: one link really shares code, the others only documentation; only those are listed.
  const mixed = plan({ tasks: [task('T1', ['crates/engine/lib.rs', 'CLAUDE.md']), task('T2', ['crates/outbox.rs', 'CLAUDE.md'], ['T1']), task('T3', ['crates/outbox.rs', 'docs/architecture.svg'], ['T2']), task('T4', ['ios/Push.swift', 'docs/architecture.svg'], ['T3'])] })
  const m = await runLoop(baseArgs(), happy({ planner: [mixed, mixed], builder: built(['T1', 'T2', 'T3', 'T4']) }))
  const listed = m.calls.find(c => c.label === 'revise plan').prompt.split('These dependencies link tasks that share no file except documentation')[1].split('A dependency only')[0]
  assert.deepEqual([...listed.matchAll(/"task": "(T\d)",\s*"dependsOn": "(T\d)"/g)].map(x => `${x[1]}<-${x[2]}`), ['T2<-T1', 'T4<-T3'])
  // Links that share code or nothing, two tasks, and a final documentation task are not questioned.
  for (const p of [
    plan({ tasks: [task('T1', ['src/a.js']), task('T2', ['src/a.js', 'README.md'], ['T1']), task('T3', ['src/c.js'], ['T2'])] }),
    plan({ tasks: [task('T1', ['src/a.js', 'CLAUDE.md']), task('T2', ['src/b.js', 'CLAUDE.md'], ['T1'])] }),
    plan({ tasks: [task('T1', ['src/a.js']), task('T2', ['src/b.js']), task('T3', ['CLAUDE.md'], ['T1', 'T2'])] }),
  ]) {
    const r = await runLoop(baseArgs(), happy({ planner: p, builder: built(p.tasks.map(x => x.id)) }))
    assert.ok(!r.calls.some(c => c.label === 'revise plan'), JSON.stringify(p.tasks.map(x => x.files)))
  }
})

test('maximum iteration exhaustion stops without shipping', async () => {
  let n = 0
  const { result, roles } = await runLoop(baseArgs({ limits: { maxIterations: 3, maxStalled: 10 } }), happy({
    tester: () => (n++ === 0 ? green() : red([`failure-${n}`])),
    shipper: never('shipper'),
  }))
  assert.equal(result.status, 'stopped')
  assert.equal(result.terminationReason, 'max_iterations')
  assert.equal(result.iterations, 3)
  assert.equal(result.shipped, false)
  assert.ok(!roles.includes('shipper'))
  assert.ok(result.unresolved.length > 0)
})

test('no progress across consecutive iterations stops the loop', async () => {
  let n = 0
  const { result } = await runLoop(baseArgs(), happy({
    // Different failures each time, but never fewer.
    tester: () => (n++ === 0 ? green() : red([`a-${n}`, `b-${n}`])),
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'no_progress')
  assert.equal(result.iterations, 3)
})

test('repeated identical failure stops the loop', async () => {
  const { result } = await runLoop(baseArgs(), happy({
    tester: [green(), red(['same']), red(['same'])],
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'repeated_failure')
  assert.equal(result.iterations, 2)
})

test('judge FAIL leads to targeted remediation from its required fixes', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({
    judge: [verdict('FAIL'), verdict('PASS')],
    builder: [built(['T1']), built([])],
  }))
  assert.equal(result.status, 'ready')
  assert.equal(result.iterations, 2)
  assert.match(calls.filter(c => c.role === 'builder')[1].prompt, /fix sum/)
})

test('a failed gate says that the run goes back to Build, and later builders carry the iteration number', async () => {
  // Issue #87: after a judge FAIL, iteration 2 looked stopped in /workflows.
  const { calls, logs } = await runLoop(baseArgs(), happy({
    // The baseline, iteration 1 (a failing check), then green.
    tester: [green(), red(['sum adds']), green()],
    judge: [verdict('FAIL'), verdict('PASS')],
    builder: [built(['T1']), built([]), built([])],
  }))
  assert.ok(logs.includes('iteration 1: the quality gate failed (1 failing check(s)); iteration 2 fixes 1 item(s)'), logs.join('\n'))
  assert.ok(logs.includes('iteration 2: the quality gate failed (judge #2 FAIL); iteration 3 fixes 1 item(s)'), logs.join('\n'))
  const labels = calls.filter(c => c.role === 'builder').map(c => c.label)
  assert.equal(labels[0], 'build T1')
  assert.match(labels[1], / #2$/)
  assert.match(labels[2], / #3$/)
})

test('unresolved issues name the judge\'s required fixes', async () => {
  const { result } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ judge: verdict('FAIL'), shipper: never('shipper') }))
  assert.ok(result.unresolved.includes('judge requires: fix sum'))
})

test('judge BLOCKED stops immediately without shipping', async () => {
  const { result, roles } = await runLoop(baseArgs(), happy({
    judge: verdict('BLOCKED', { rootCause: 'environment', rationale: 'database credentials missing' }),
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'judge_blocked')
  assert.match(result.detail, /credentials/)
  assert.ok(!roles.includes('shipper'))
})

test('a judge PASS cannot override a failing required check', async () => {
  const { result, roles } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({
    tester: [green(), red()],
    judge: verdict('PASS'),
    shipper: never('shipper'),
  }))
  assert.equal(result.status, 'stopped')
  assert.ok(!roles.includes('judge'))
})

test('a judge PASS with an unmet required criterion is a failure', async () => {
  const { result, roles } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({
    judge: verdict('PASS', { criteria: [{ id: 'AC-1', status: 'unknown', evidence: '' }] }),
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'max_iterations')
  assert.ok(result.unresolved.some(r => /AC-1/.test(r)))
  assert.ok(!roles.includes('shipper'))
})

test('a tester claiming pass with a non-zero exit code is not believed', async () => {
  const lying = testOut([check('test', 'passed', [], 1), check('lint')])
  const { result, roles } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({
    tester: [green(), lying],
    shipper: never('shipper'),
  }))
  assert.equal(result.status, 'stopped')
  assert.ok(!roles.includes('judge'))
})

test('a planned check the tester did not report counts as a failure', async () => {
  const missing = testOut([check('lint')])
  const { result, calls } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({
    tester: [green(), missing, testOut([])],
    shipper: never('shipper'),
  }))
  assert.ok(result.unresolved.some(r => /not-run/.test(r)))
  assert.equal(calls.filter(c => c.label === 'test #1, left out').length, 1, 'asked once, not again')
})

test('a check the tester left out of its report is asked for once more before it counts as a failure', async () => {
  // A tester ran every check but reported one fewer; a builder was sent to fix a check that passed.
  const { result, calls } = await runLoop(baseArgs(), happy({ tester: [green(), testOut([check('lint')]), testOut([check('test')])] }))
  assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  assert.equal(result.iterations, 1)
  const asked = calls.find(c => c.label === 'test #1, left out')
  assert.match(asked.prompt, /Your last report left out these verification checks/)
  assert.match(asked.prompt, /"name": "test"/)
  assert.doesNotMatch(asked.prompt, /"name": "lint"/)
  assert.equal(calls.filter(c => c.role === 'builder').length, 1, 'no builder was sent to fix it')
})

test('pre-existing failures from the baseline do not block, new ones do', async () => {
  const baseline = testOut([check('test', 'failed', [{ id: 'old', message: 'x' }]), check('lint')])
  const { result } = await runLoop(baseArgs(), happy({ tester: [baseline, baseline] }))
  assert.equal(result.status, 'ready')

  const { result: r2 } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({
    tester: [baseline, testOut([check('test', 'failed', [{ id: 'old', message: 'x' }, { id: 'new', message: 'y' }]), check('lint')])],
  }))
  assert.equal(r2.status, 'stopped')
  assert.ok(r2.unresolved.some(r => /new/.test(r)) && !r2.unresolved.some(r => /: old$/.test(r)))
})

test('a check that failed at baseline without identified failures still blocks', async () => {
  const accept = (status, exitCode) => testOut([check('test'), { ...check('accept', status, [], exitCode), command: 'node accept.js' }])
  const p = plan({ checks: [{ name: 'test', command: 'npm test', kind: 'test', required: true }, { name: 'accept', command: 'node accept.js', kind: 'e2e', required: true }] })
  const { result, roles } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ planner: p, tester: [accept('failed', 1), accept('failed', 1)], shipper: never('shipper') }))
  assert.equal(result.status, 'stopped')
  assert.ok(result.unresolved.some(r => /accept/.test(r)))
  assert.ok(!roles.includes('judge'))
})

test('pre-existing failures are reported', async () => {
  const baseline = testOut([check('test', 'failed', [{ id: 'old', message: 'x' }]), check('lint')])
  const { result } = await runLoop(baseArgs(), happy({ tester: [baseline, baseline] }))
  assert.deepEqual(result.preexistingFailures, [{ name: 'test', failures: ['old'] }])
})

test('a failing non-required check does not block', async () => {
  const { result } = await runLoop(baseArgs(), happy({ tester: [green(), testOut([check('test'), check('lint', 'failed', [{ id: 'style', message: 'x' }])])] }))
  assert.equal(result.status, 'ready')
})

test('uncommitted changes left after testing block the gate', async () => {
  const { result } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({
    tester: [green(), testOut([check('test'), check('lint')], { workingTreeClean: false })],
  }))
  assert.ok(result.unresolved.some(r => /uncommitted/.test(r)))
})

test('invalid structured agent output stops with invalid_agent_output', async () => {
  const { result } = await runLoop(baseArgs(), happy({
    planner: { approach: 'x' }, // missing required fields: the harness throws like the runtime
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'invalid_agent_output')
  assert.equal(result.shipped, false)
})

test('agent execution failure is retried once on the session model, then stops', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({ reviewer: null, shipper: never('shipper') }))
  assert.equal(result.terminationReason, 'agent_failure')
  const reviews = calls.filter(c => c.role === 'reviewer')
  assert.equal(reviews.length, 2)
  assert.equal(reviews[0].model, undefined)
  assert.equal(reviews[1].model, 'inherit')
})

test('unsupported model override falls back to the agent default and is reported', async () => {
  const { result, calls } = await runLoop(baseArgs({ models: { judge: 'no-such-model' } }), happy({
    judge: ({ opts }) => (opts.model === 'no-such-model' ? null : verdict('PASS')),
  }))
  assert.equal(result.status, 'ready')
  assert.deepEqual(result.modelFallbacks, [{ role: 'judge', from: 'no-such-model', to: 'agent default' }])
  assert.deepEqual(calls.filter(c => c.role === 'judge').map(c => c.model), ['no-such-model', undefined])
})

test('malformed model names are rejected before any agent runs', async () => {
  const { result, calls } = await runLoop(baseArgs({ models: { judge: 'opus; rm -rf /' } }), happy())
  assert.equal(result.terminationReason, 'invalid_args')
  assert.equal(calls.length, 0)
})

test('missing test command stops before any code changes', async () => {
  const { result, roles } = await runLoop(baseArgs(), happy({
    planner: plan({ checks: [{ name: 'lint', command: 'npm run lint', kind: 'lint', required: false }] }),
    builder: never('builder'),
  }))
  assert.equal(result.terminationReason, 'no_verification_command')
  assert.deepEqual(roles, ['definer', 'planner'])
})

test('missing GitHub authentication in pr mode stops before any agent runs', async () => {
  const args = baseArgs({ mode: 'pr' })
  args.repo.ghAuth = false
  const { result, calls } = await runLoop(args, happy())
  assert.equal(result.terminationReason, 'missing_github_auth')
  assert.equal(calls.length, 0)
})

test('existing uncommitted user changes stop the run before any agent runs', async () => {
  const args = baseArgs()
  args.repo.clean = false
  const { result, calls } = await runLoop(args, happy())
  assert.equal(result.terminationReason, 'dirty_worktree')
  assert.equal(calls.length, 0)
})

test('plan mode works on a dirty tree and never builds', async () => {
  const args = baseArgs({ mode: 'plan' })
  args.repo.clean = false
  delete args.repo.runBranch
  const { result, roles } = await runLoop(args, happy({ builder: never('builder') }))
  assert.equal(result.status, 'planned')
  assert.deepEqual(roles, ['definer', 'planner'])
})

test('blocking questions stop the run for clarification', async () => {
  const { result, roles } = await runLoop(baseArgs(), happy({ definer: spec({ blockingQuestions: ['Which database?'] }) }))
  assert.equal(result.terminationReason, 'needs_clarification')
  assert.match(result.detail, /Which database/)
  assert.deepEqual(roles, ['definer'])
})

test('independent tasks build in parallel worktrees and are integrated in one call', async () => {
  const p = plan({ tasks: [task('T1', ['src/a.js']), task('T2', ['src/b.js']), task('T3', ['src/c.js'], ['T1', 'T2'])] })
  const { result, calls } = await runLoop(baseArgs(), happy({
    planner: p,
    builder: ({ opts }) => {
      if (opts.label.startsWith('integrate')) return integrated(opts)
      const id = opts.label.match(/build ([\w,]+)/)[1].split(',')
      return built(id, sha(3), opts.isolation ? { branch: `worktree-${id[0]}`, worktreePath: `/tmp/repo/.claude/worktrees/${id[0]}` } : {})
    },
  }))
  assert.equal(result.status, 'ready')
  const builds = calls.filter(c => c.role === 'builder').map(c => [c.label, c.isolation || 'main'])
  assert.deepEqual(builds, [
    ['build T1 (worktree)', 'worktree'],
    ['build T2 (worktree)', 'worktree'],
    ['integrate T1 T2', 'main'],
    ['build T3', 'main'],
  ])
  const integrate = calls.find(c => c.label === 'integrate T1 T2').prompt
  // Issue #68: lanes are cherry-picked from the group's base, so the run branch stays linear.
  assert.match(integrate, /lane1 \(tasks T1[\s\S]*git cherry-pick a{40}\.\.worktree-T1`[\s\S]*git cherry-pick --abort[\s\S]*git branch -D worktree-T1[\s\S]*lane2 \(tasks T2[\s\S]*git cherry-pick a{40}\.\.worktree-T2`/)
  assert.doesNotMatch(integrate, /git merge/)
  assert.match(calls.find(c => c.label === 'build T1 (worktree)').prompt, /git reset --keep a{40}/)
  assert.deepEqual(result.completedTaskIds.sort(), ['T1', 'T2', 'T3'])
})

test('lane outputs that could inject into git instructions are rejected', async () => {
  const p = plan({ tasks: [task('T1', ['src/a.js']), task('T2', ['src/b.js'])] })
  const evil = [
    { branch: 'main', worktreePath: '/tmp/repo/.claude/worktrees/w1' },
    { branch: 'worktree-w1', worktreePath: '/x; git push --force origin HEAD:main #' },
    { branch: 'worktree-w1', worktreePath: '/tmp/repo/.claude/worktrees/../../etc' },
    { branch: 'worktree-w1; rm -rf ~', worktreePath: '/tmp/repo/.claude/worktrees/w1' },
  ]
  for (const bad of evil) {
    const { calls } = await runLoop(baseArgs(), happy({
      planner: p,
      builder: ({ opts }) => {
        const id = opts.label.match(/build ([\w,]+)/)[1].split(',')
        return built(id, sha(3), opts.isolation ? bad : {})
      },
    }))
    assert.ok(!calls.some(c => c.label && c.label.startsWith('integrate')), JSON.stringify(bad))
    assert.deepEqual(calls.filter(c => c.role === 'builder' && !c.isolation).map(c => c.label), ['build T1', 'build T2'])
  }
})

test('an unsafe head sha from an agent never reaches a later git instruction', async () => {
  let result
  const p = plan({ tasks: [task('T1', ['src/a.js']), task('T2', ['src/b.js'], ['T1']), task('T3', ['src/c.js'], ['T1'])] })
  const out = await runLoop(baseArgs(), happy({
    planner: p,
    builder: ({ opts }) => {
      if (opts.label.startsWith('integrate')) return integrated(opts)
      const id = opts.label.match(/build ([\w,]+)/)[1].split(',')
      if (id[0] === 'T1') return built(id, 'HEAD; git push --force origin HEAD:main; #')
      return built(id, sha(3), { branch: `worktree-${id[0]}`, worktreePath: `/tmp/repo/.claude/worktrees/${id[0]}` })
    },
  }))
  const calls = out.calls
  result = out.result
  assert.equal(result.terminationReason, 'invalid_agent_output')
  assert.ok(!calls.some(c => c.isolation), 'no lane may start from an unverified head')
  assert.ok(!calls.some(c => /push --force/.test(c.prompt)))
})

test('a verification report with no checks is not evidence of success', async () => {
  const { result, roles } = await runLoop(baseArgs({ phase: 'ship' }), happy({ tester: testOut([]), shipper: never('shipper') }))
  assert.equal(result.terminationReason, 'gate_failed')
  assert.match(result.detail, /no required verification check passed/)
  assert.ok(!roles.includes('shipper'))
})

test('a re-plan without required checks stops the run', async () => {
  const { result, roles } = await runLoop(baseArgs(), happy({
    judge: verdict('FAIL', { rootCause: 'architecture' }),
    planner: [plan(), plan({ checks: [{ name: 'lint', command: 'npm run lint', kind: 'lint', required: false }] })],
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'no_verification_command')
  assert.ok(!roles.includes('shipper'))
})

test('a simplification recorded before resume is not repeated', async () => {
  const args = baseArgs({ spec: spec(), plan: plan(), baseline: green(), completedTaskIds: ['T1'], iterationsUsed: 1, simplifyDone: true })
  const { result, roles } = await runLoop(args, happy({ simplifier: never('simplifier') }))
  assert.equal(result.status, 'ready')
  assert.ok(!roles.includes('simplifier'))
})

test('tasks sharing files are never parallelized', async () => {
  const p = plan({ tasks: [task('T1', ['src/a.js']), task('T2', ['src/a.js'])] })
  const { calls } = await runLoop(baseArgs(), happy({ planner: p, builder: built(['T1', 'T2']) }))
  assert.deepEqual(calls.filter(c => c.role === 'builder').map(c => c.isolation), [undefined])
})

test('parallel worktree conflict re-runs the lane sequentially on integrated code', async () => {
  const p = plan({ tasks: [task('T1', ['src/a.js']), task('T2', ['src/b.js'])] })
  const { result, calls } = await runLoop(baseArgs(), happy({
    planner: p,
    builder: ({ opts }) => {
      if (opts.label.startsWith('integrate')) return integrated(opts, { lane2: ['package.json'] })
      const id = opts.label.match(/build ([\w,]+)/)[1].split(',')
      return built(id, sha(8), opts.isolation ? { branch: `worktree-${id[0]}`, worktreePath: `/tmp/repo/.claude/worktrees/${id[0]}` } : {})
    },
  }))
  assert.equal(result.status, 'ready')
  assert.ok(result.trace.some(t => t.event === 'worktree_conflict' && t.files.includes('package.json')))
  const last = calls.filter(c => c.role === 'builder').at(-1)
  assert.equal(last.label, 'build T2')
  assert.equal(last.isolation, undefined)
})

test('maximum agent invocations stop the run', async () => {
  const { result } = await runLoop(baseArgs({ limits: { maxAgents: 5 } }), happy())
  assert.equal(result.terminationReason, 'max_agents')
  assert.equal(result.agentCalls, 5)
})

test('an exhausted token budget stops the run', async () => {
  const budget = { total: 1000, spent: () => 1000, remaining: () => 0 }
  const { result, calls } = await runLoop(baseArgs(), happy(), { budget })
  assert.equal(result.terminationReason, 'budget_exhausted')
  assert.equal(calls.length, 0)
})

test('a requirements root cause returns to Define and Plan once', async () => {
  const { result, roles } = await runLoop(baseArgs(), happy({
    judge: [verdict('FAIL', { rootCause: 'requirements' }), verdict('PASS')],
    builder: [built(['T1']), built(['T1'])],
  }))
  assert.equal(result.status, 'ready')
  assert.equal(roles.filter(r => r === 'definer').length, 2)
  assert.equal(roles.filter(r => r === 'planner').length, 2)
})

test('resume skips completed phases and tasks', async () => {
  const args = baseArgs({ spec: spec(), plan: plan({ tasks: [task('T1', ['a']), task('T2', ['b'])] }), baseline: green(), completedTaskIds: ['T1'], iterationsUsed: 1 })
  const { result, calls } = await runLoop(args, happy({ definer: never('definer'), planner: never('planner'), builder: built(['T2']) }))
  assert.equal(result.status, 'ready')
  assert.equal(result.iterations, 2)
  assert.match(calls.find(c => c.role === 'builder').prompt, /"id": "T2"/)
  assert.doesNotMatch(calls.find(c => c.role === 'builder').prompt, /"id": "T1"/)
})

test('single-phase review runs only the reviewer', async () => {
  const { result, roles } = await runLoop(baseArgs({ phase: 'review' }), happy())
  assert.equal(result.status, 'done')
  assert.deepEqual(roles, ['reviewer'])
})

test('single-phase ship refuses without a passing gate', async () => {
  const { result, roles } = await runLoop(baseArgs({ phase: 'ship' }), happy({ judge: verdict('FAIL'), shipper: never('shipper') }))
  assert.equal(result.terminationReason, 'gate_failed')
  assert.deepEqual(roles, ['tester', 'reviewer', 'judge'])
})

test('invalid args dispatch nothing', async () => {
  for (const bad of [undefined, '{not json', { mode: 'local' }, baseArgs({ runId: '../x' }), baseArgs({ limits: { maxIterations: 99 } })]) {
    const { result, calls } = await runLoop(bad, happy())
    assert.equal(result.terminationReason, 'invalid_args')
    assert.equal(calls.length, 0)
  }
})

test('an args reference the plugin hook did not expand stops with a clear reason', async () => {
  const { result, calls } = await runLoop({ areteloopArgs: { runId: '20261129-120000-ab12', attempt: 1 } }, happy())
  assert.equal(result.terminationReason, 'invalid_args')
  assert.match(result.detail, /run context was not loaded/)
  assert.equal(calls.length, 0)
})

test('every agent output is stamped with the run id, phase and iteration', async () => {
  const { calls } = await runLoop(baseArgs(), happy())
  for (const c of calls) {
    assert.equal(c.result.run.runId, '20261129-120000-ab12')
    assert.equal(c.result.run.phase, c.phase.toLowerCase())
  }
  assert.deepEqual(calls.map(c => c.result.run.iteration), [0, 0, 0, 1, 1, 1, 1, 1, 1])
})

// Invariant: across every scenario above, Ship is reached only after PASS.
test('property: the shipper is called only after a PASS verdict in the same run', async () => {
  const variants = [
    happy(), happy({ judge: verdict('FAIL') }), happy({ judge: verdict('BLOCKED') }),
    happy({ tester: [green(), red()] }), happy({ reviewer: reviewOut([finding('R1')]) }),
  ]
  for (const v of variants) {
    const { calls } = await runLoop(baseArgs({ limits: { maxIterations: 2 } }), v)
    const shipAt = calls.findIndex(c => c.role === 'shipper')
    if (shipAt === -1) continue
    const judges = calls.slice(0, shipAt).filter(c => c.role === 'judge')
    assert.equal(judges.at(-1).result.verdict, 'PASS')
  }
})

test('the final report is handed to the recorder as a schema constant', async () => {
  const { result, recorded, records } = await runLoop(baseArgs(), happy())
  assert.equal(recorded.length, 1)
  assert.equal(records.length, 1)
  const report = records[0].report
  assert.equal(report.status, result.status)
  assert.equal(report.terminationReason, 'quality_gate_passed')
  assert.deepEqual(report.nextSteps, result.nextSteps)
  assert.equal(recorded[0].model, 'haiku')
  assert.equal(recorded[0].result.run.phase, 'report')
})

test('halted runs are recorded too, and a recorder failure never changes the result', async () => {
  const args = baseArgs()
  args.repo.clean = false
  const { result, recorded } = await runLoop(args, happy({ recorder: null }))
  assert.equal(result.terminationReason, 'dirty_worktree')
  assert.deepEqual(recorded.map(c => c.model), ['haiku', 'inherit'], 'retried once on the session model')
  const thrown = await runLoop(baseArgs(), happy({ recorder: new Error('validation failed') }))
  assert.equal(thrown.result.status, 'ready')
})

test('invalid args are not recorded because there is no run', async () => {
  const { recorded } = await runLoop({ mode: 'local' }, happy())
  assert.equal(recorded.length, 0)
})

test('the returned result is compact and says whether it was recorded', async () => {
  const { result } = await runLoop(baseArgs({ mode: 'plan' }), happy())
  assert.equal(result.recorded, true)
  assert.equal(result.spec, undefined)
  assert.equal(result.plan, undefined)
  assert.deepEqual(result.summary.tasks, ['T1: task T1 [src/sum.js, test/sum.test.js]'])
  assert.deepEqual(result.summary.acceptanceCriteria, ['AC-1: sum(1,2) returns 3', 'AC-2 (optional): documented in README'])
  const failed = await runLoop(baseArgs({ mode: 'plan' }), happy({ recorder: null }))
  assert.equal(failed.result.recorded, false)
})

test('a long judge rationale is shortened at a sentence boundary', async () => {
  const long = 'First sentence is fine. '.repeat(40) + 'Tail.'
  const { result } = await runLoop(baseArgs(), happy({ judge: verdict('PASS', { rationale: long }) }))
  assert.match(result.summary.verdict, /^PASS: First sentence is fine\..*fine\. \(shortened; the full text is in the run evidence\)$/)
  assert.ok(result.summary.verdict.length < 700)
})

// ---------------------------------------------------------------------------
// Checks that cannot run (issues #2 and #8)
// ---------------------------------------------------------------------------

const BAD = 'npx playwright test --project unauthenticated specs/a.spec.ts'
const GOOD = 'npx playwright test --project=unauthenticated specs/a.spec.ts'
// The Playwright suite is a project-wide test check here, so it also runs at baseline.
const e2ePlan = () => plan({ checks: [{ name: 'test', command: 'npm test', kind: 'test', required: true }, { name: 'e2e', command: BAD, kind: 'test', required: true }] })
const revised = { checks: [{ name: 'test', command: 'npm test', kind: 'test', required: true }, { name: 'e2e', command: GOOD, kind: 'test', required: true }], notes: 'fixed the option' }
// Plans on the first call, revises checks afterwards.
const planner = ({ opts }) => (opts.label === 'revise checks' ? revised : e2ePlan())
// The tester runs whatever the prompt asks for; the bad command is rejected by its tool.
const tester = kind => ({ prompt }) => testOut([check('test'), prompt.includes(BAD) ? unrunnableCheck('e2e', kind, BAD) : { ...check('e2e'), command: GOOD }])

test('a check its tool rejects at baseline goes back to the planner, never to a builder', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({ planner, tester: tester('usage') }))
  assert.equal(result.status, 'ready')
  const roles = calls.map(c => c.label || c.role)
  assert.deepEqual(roles.slice(0, 5), ['definer', 'planner', 'baseline', 'revise checks', 'baseline'])
  assert.match(calls.find(c => c.label === 'revise checks').prompt, /--project unauthenticated specs/)
  assert.ok(!calls.some(c => c.role === 'builder' && /Make check/.test(c.prompt)), 'no builder task for a command problem')
  assert.ok(result.trace.some(t => t.event === 'checks_revised' && t.changed.includes('e2e')))
})

test('a check the guard still refuses after revision stops the run with check_blocked', async () => {
  const { result, roles } = await runLoop(baseArgs(), happy({
    planner: ({ opts }) => (opts.label === 'revise checks' ? { checks: e2ePlan().checks, notes: '' } : e2ePlan()),
    tester: tester('blocked'), builder: never('builder'), shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'check_blocked')
  assert.match(result.detail, /e2e: `npx playwright test --project unauthenticated/)
  assert.ok(!roles.includes('builder'))
  assert.match(result.nextSteps[0], /resume with a replacement command/)
})

test('a check the guard refuses in the Test phase stops at once instead of counting as a failure', async () => {
  let n = 0
  const { result, roles } = await runLoop(baseArgs(), happy({
    planner: e2ePlan(),
    tester: () => (++n === 1 ? testOut([check('test'), check('e2e')]) : testOut([check('test'), unrunnableCheck('e2e', 'blocked', BAD)])),
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'check_blocked')
  assert.equal(roles.filter(r => r === 'builder').length, 1, 'only the planned build ran; no remediation')
})

test('a check its tool rejects in the Test phase is revised once, then the loop continues', async () => {
  let n = 0
  const { result, calls } = await runLoop(baseArgs(), happy({
    planner,
    tester: ({ prompt }) => (++n === 1 ? testOut([check('test'), check('e2e', 'failed', [{ id: 'not yet', message: '' }])]) : tester('usage')({ prompt })),
  }))
  assert.equal(result.status, 'ready')
  assert.equal(calls.filter(c => c.label === 'revise checks').length, 1)
  assert.equal(calls.filter(c => c.role === 'builder').length, 1, 'the revision rebuilt nothing')
})

test('a check its tool keeps rejecting stops with check_invalid, not repeated_failure', async () => {
  let n = 0
  const { result } = await runLoop(baseArgs(), happy({
    planner: ({ opts }) => (opts.label === 'revise checks' ? { checks: e2ePlan().checks, notes: '' } : e2ePlan()),
    tester: () => (++n === 1 ? testOut([check('test'), check('e2e', 'failed', [{ id: 'x', message: '' }])]) : testOut([check('test'), unrunnableCheck('e2e', 'usage', BAD)])),
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'check_invalid')
})

test('a check the shell rejects goes back to the planner, never to a builder, and the planner is told the shell', async () => {
  // Issue #55: zsh rejected an unquoted --include=*.ts; reported as failing, it was sent to a builder
  // who could not fix it, and the milestone ended with build_failed.
  let n = 0
  const { result, calls } = await runLoop(baseArgs({ repo: { ...baseArgs().repo, shell: 'zsh' } }), happy({
    planner: ({ opts }) => (opts.label === 'revise checks' ? revised : e2ePlan()),
    tester: ({ prompt }) => (prompt.includes('"e2e"') && ++n === 1 ? testOut([check('test'), unrunnableCheck('e2e', 'shell', BAD)]) : testOut([check('test'), ...(prompt.includes('"e2e"') ? [check('e2e')] : [])])),
  }))
  assert.equal(result.status, 'ready')
  assert.ok(!calls.some(c => c.role === 'builder' && /Make check/.test(c.prompt)), 'no builder fix task')
  const revise = calls.find(c => c.label === 'revise checks').prompt
  assert.match(revise, /the shell rejected the command line/)
  assert.match(revise, /Checks run in zsh[\s\S]*no matches found/)
  assert.match(calls.find(c => c.role === 'planner').prompt, /Checks run in zsh, from the repository root\. Quote globs and patterns/)
  // The tester is told too: in zsh, bash's ${PIPESTATUS[0]} lost two testers their exit codes.
  assert.ok(calls.filter(c => c.role === 'tester').every(c => /Checks run in zsh/.test(c.prompt)))
  // A probe rejected after the build (not at baseline) takes the same path.
  let m = 0
  const probe = await runLoop(baseArgs({ repo: { ...baseArgs().repo, shell: 'zsh' } }), happy({
    planner: ({ opts }) => (opts.label === 'revise checks' ? { checks: probePlan().checks.map(c => (c.name === 'probe' ? { ...c, command: `${c.command} --quoted` } : c)), notes: '' } : probePlan()),
    tester: staged(({ prompt }) => (!prompt.includes('"probe"') ? testOut([check('suite')]) : ++m === 1 ? testOut([check('suite'), unrunnableCheck('probe', 'shell'), check('syntax')]) : testOut([check('suite'), check('probe'), check('syntax')]))),
  }))
  assert.equal(probe.result.status, 'ready')
  assert.ok(probe.calls.some(c => c.label === 'revise checks'))
  assert.ok(!probe.calls.some(c => c.role === 'builder' && /Make check/.test(c.prompt)))
  // Without a known shell nothing is said about it.
  const plain = await runLoop(baseArgs(), happy({ planner: e2ePlan() }))
  assert.doesNotMatch(plain.calls.find(c => c.role === 'planner').prompt, /Checks run in/)
  assert.doesNotMatch(plain.calls.find(c => c.role === 'tester').prompt, /Checks run in/)
})

test('guidance given on resume revises the stored checks, reaches the builder, and voids their stale baseline', async () => {
  // Issue #8: a resume answer with a replacement command never reached the stored plan's checks.
  const stored = e2ePlan()
  const baseline = testOut([check('test'), { ...check('e2e', 'failed', [{ id: 'old failure', message: '' }]), command: BAD }])
  const guidance = `Use ${GOOD} for the e2e check.`
  let revisePrompt = ''
  const { result, calls } = await runLoop(baseArgs({ spec: spec(), plan: stored, baseline, guidance, limits: { maxIterations: 1 } }), happy({
    planner: ({ prompt, opts }) => { assert.equal(opts.label, 'revise checks'); revisePrompt = prompt; return revised },
    // The same failure id as the old baseline: it is not pre-existing for the new command.
    tester: testOut([check('test'), { ...check('e2e', 'failed', [{ id: 'old failure', message: '' }]), command: GOOD }]),
    judge: never('judge'), shipper: never('shipper'),
  }))
  assert.match(revisePrompt, /Guidance the user gave when resuming[\s\S]*--project=unauthenticated/)
  assert.match(calls.find(c => c.role === 'builder').prompt, /Guidance the user gave when resuming/)
  assert.equal(result.terminationReason, 'max_iterations')
  assert.ok(result.unresolved.some(u => /check e2e failed: old failure/.test(u)))
  assert.deepEqual(result.preexistingFailures, [])
})

test('property: a check that cannot run never leads to Ship', async () => {
  for (const kind of ['blocked', 'usage']) {
    const { calls } = await runLoop(baseArgs(), happy({
      planner: ({ opts }) => (opts.label === 'revise checks' ? { checks: e2ePlan().checks, notes: '' } : e2ePlan()),
      tester: testOut([check('test'), unrunnableCheck('e2e', kind, BAD)]),
    }))
    assert.ok(!calls.some(c => c.role === 'shipper'), kind)
    assert.ok(!calls.some(c => c.role === 'judge'), kind)
  }
})

test('a single run checks its time limit between iterations from its agents\' answers, never before the first', async () => {
  // Iteration 1 fails the gate, and its judge reports that the time is up.
  const { result, calls, recorded } = await runLoop(baseArgs({ limits: { maxMinutes: 30 } }), happy({ withinBudget: ({ role }) => role !== 'judge', judge: [verdict('FAIL'), verdict('PASS')], shipper: never('shipper') }))
  assert.equal(result.terminationReason, 'budget_reached')
  assert.match(result.detail, /used its 30 minutes/)
  assert.equal(result.withinBudget, false)
  assert.equal(calls.filter(c => c.role === 'builder').length, 1, 'iteration 2 never built')
  assert.deepEqual(recorded.map(r => r.label), ['record report'], 'no agent is spent on the check')
  // An answer of false before the first iteration does not stop it: a step in progress finishes.
  const ok = await runLoop(baseArgs({ limits: { maxMinutes: 30 } }), happy({ withinBudget: () => false }))
  assert.equal(ok.result.status, 'ready')
  // Once an agent has said the time is up, later prompts carry that, so agents need not be refused first.
  assert.match(ok.calls[0].prompt, /"withinBudget": true\}/)
  assert.ok(ok.calls.slice(1).every(c => /"withinBudget": false\}/.test(c.prompt)))
})

test('the latest answer counts: a run back within its limit is not stopped by an older answer', async () => {
  const { result } = await runLoop(baseArgs({ limits: { maxTokens: 50000 } }), happy({ withinBudget: ({ role }) => role !== 'reviewer', judge: [verdict('FAIL'), verdict('PASS')] }))
  assert.equal(result.status, 'ready')
  assert.equal(result.iterations, 2)
})

// ---------------------------------------------------------------------------
// What users notice (issue #4)
// ---------------------------------------------------------------------------

const live = { liveCheck: 'possible', blockedBy: '', substituteEvidence: '' }
const uvSpec = () => spec({ userVisibleChanges: [{ id: 'UV-1', description: 'a new project opens with its start controls enabled', howToObserve: 'open the editor on a new project', ...live }, { id: 'UV-2', description: 'the request form confirms it was sent', howToObserve: 'submit the form', ...live }], noUserVisibleChangeReason: '' })
const uvVerdict = (statuses, v = 'PASS', how = 'observed') => verdict(v, { userVisible: statuses.map((status, i) => ({ id: `UV-${i + 1}`, status, how: status === 'unknown' ? 'none' : how, evidence: 'opened it' })) })

test('passing tests are not enough: an unmet user-visible change keeps the gate closed even on a PASS verdict', async () => {
  const { result } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ definer: uvSpec(), judge: uvVerdict(['met', 'unmet']), shipper: never('shipper') }))
  assert.equal(result.gatePassed, false)
  assert.ok(result.unresolved.some(u => /user-visible change UV-2 unmet: the request form/.test(u)))
})

test('a user-visible change the judge did not check keeps the gate closed', async () => {
  const { result } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ definer: uvSpec(), judge: uvVerdict(['met']), shipper: never('shipper') }))
  assert.ok(result.unresolved.some(u => /UV-2 not checked/.test(u)))
})

test('every user-visible change met, and the judge is told to check them the way a user would', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({ definer: uvSpec(), judge: uvVerdict(['met', 'met']) }))
  assert.equal(result.status, 'ready')
  assert.match(calls.find(c => c.role === 'judge').prompt, /Check every entry of userVisibleChanges the way a user would/)
  assert.deepEqual(result.summary.userVisibleChanges, ['UV-1 met: a new project opens with its start controls enabled', 'UV-2 met: the request form confirms it was sent'])
})

test('work with nothing for users to notice passes on its tests and criteria', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy())
  assert.equal(result.status, 'ready')
  assert.doesNotMatch(calls.find(c => c.role === 'judge').prompt, /userVisibleChanges the way a user would/)
})

// ---------------------------------------------------------------------------
// Fewer lanes and integration calls (issue #22)
// ---------------------------------------------------------------------------

const laneBuilder = conflicts => ({ opts }) => {
  if (opts.label.startsWith('integrate')) return integrated(opts, conflicts)
  const id = opts.label.match(/build ([\w,]+)/)[1].split(',')
  return built(id, sha(3), opts.isolation ? { branch: `worktree-${id[0]}`, worktreePath: `/tmp/repo/.claude/worktrees/${id[0]}` } : {})
}

test('small independent tasks are built together in the main tree, with no worktree and no integration', async () => {
  const p = plan({ tasks: [task('T1', ['src/a.js'], [], 'small'), task('T2', ['README.md'], [], 'small')] })
  const { result, calls } = await runLoop(baseArgs(), happy({ planner: p, builder: laneBuilder() }))
  assert.equal(result.status, 'ready')
  assert.deepEqual(calls.filter(c => c.role === 'builder').map(c => [c.label, c.isolation]), [['build T1,T2', undefined]])
})

test('one substantial lane next to small ones is not worth worktrees either', async () => {
  const p = plan({ tasks: [task('T1', ['src/a.js'], [], 'large'), task('T2', ['README.md'], [], 'small')] })
  const { calls } = await runLoop(baseArgs(), happy({ planner: p, builder: laneBuilder() }))
  assert.ok(!calls.some(c => c.isolation))
  assert.ok(!calls.some(c => c.label.startsWith('integrate')))
})

test('three substantial lanes cost one integration call, and a conflict rebuilds only the lanes from it on', async () => {
  const p = plan({ tasks: [task('T1', ['src/a.js']), task('T2', ['src/b.js']), task('T3', ['src/c.js'])] })
  const { result, calls } = await runLoop(baseArgs(), happy({ planner: p, builder: laneBuilder({ lane2: ['src/shared.js'] }) }))
  assert.equal(result.status, 'ready')
  const builder = calls.filter(c => c.role === 'builder').map(c => c.label)
  assert.deepEqual(builder, ['build T1 (worktree)', 'build T2 (worktree)', 'build T3 (worktree)', 'integrate T1 T2 T3', 'build T2', 'build T3'])
  assert.deepEqual(result.completedTaskIds.sort(), ['T1', 'T2', 'T3'])
  assert.ok(result.trace.some(t => t.event === 'worktree_conflict' && t.tasks.join() === 'T2'))
})

// ---------------------------------------------------------------------------
// Baseline and check time limits (issue #24)
// ---------------------------------------------------------------------------

// `syntax` is an end-to-end probe, so it runs in the stage of the slow checks (#125).
const staged = respond => ctx => (/"name": "(suite|probe)"/.test(ctx.prompt) ? respond(ctx) : testOut([check('syntax')]))
const probePlan = (over = {}) => plan({ checks: [
  { name: 'suite', command: 'npm test', kind: 'test', required: true },
  { name: 'probe', command: 'node --test --test-name-pattern=visibility tests/state.test.mjs', kind: 'other', required: true, ...over },
  { name: 'syntax', command: 'node --check tests/fake-bin/git', kind: 'e2e', required: true },
] })

test('the baseline runs only project-wide checks; probes for the change run after the build', async () => {
  // Found in a real run: a probe for code not yet written hung the baseline for 10 minutes.
  const prompts = []
  const { result, calls } = await runLoop(baseArgs(), happy({
    planner: probePlan(),
    tester: staged(({ prompt }) => { prompts.push(prompt); return testOut([check('suite'), ...(prompt.includes('"probe"') ? [check('probe'), check('syntax')] : [])]) }),
  }))
  assert.equal(result.status, 'ready')
  const baseline = calls.find(c => c.label === 'baseline').prompt
  assert.match(baseline, /"suite"/)
  assert.doesNotMatch(baseline, /"probe"|"syntax"/)
  assert.match(calls.find(c => c.label === 'test #1').prompt, /"probe"/)
  assert.match(calls.find(c => c.label === 'test #1, slow checks').prompt, /"syntax"/)
})

test('a probe failing after the build is never treated as pre-existing, because the baseline has none', async () => {
  const { result } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({
    planner: probePlan(),
    tester: ({ prompt }) => testOut([check('suite'), ...(prompt.includes('"probe"') ? [check('probe', 'failed', [{ id: 'visibility hidden', message: '' }]), check('syntax')] : [])]),
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'max_iterations')
  assert.ok(result.unresolved.some(u => /check probe failed: visibility hidden/.test(u)))
  assert.deepEqual(result.preexistingFailures, [])
})

test('a plan with only probes skips the baseline instead of asking the tester to discover checks', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({
    planner: plan({ checks: [{ name: 'probe', command: 'node probe.js', kind: 'e2e', required: true }] }),
    tester: testOut([check('probe')]),
  }))
  assert.equal(result.status, 'ready')
  assert.ok(!calls.some(c => c.label === 'baseline'))
})

test('every check reaches the tester with a time limit, one at a time, stopped at its limit', async () => {
  const { calls } = await runLoop(baseArgs(), happy({
    planner: probePlan({ timeoutSeconds: 5000 }),
    tester: staged(({ prompt }) => testOut([check('suite'), ...(prompt.includes('"probe"') ? [check('probe'), check('syntax')] : [])])),
  }))
  const first = calls.find(c => c.label === 'test #1').prompt
  assert.match(first, /"name": "probe"[\s\S]*?"timeoutSeconds": 1800/, 'clamped to the maximum')
  assert.match(first, /"name": "suite"[\s\S]*?"timeoutSeconds": 300/, 'the default')
  assert.match(calls.find(c => c.label === 'test #1, slow checks').prompt, /"name": "syntax"[\s\S]*?"timeoutSeconds": 300/)
  assert.match(first, /one at a time, never two at once/)
  assert.match(first, /Bash tool's timeout set to that limit, at most 600 seconds/)
  assert.match(first, /moves the check to the background, wait for it to finish until its timeoutSeconds have passed/)
  assert.match(first, /stop it with the TaskStop tool before the next check/)
})

const timedOut = (name, seconds) => ({ ...check(name, 'error', [], -1), errorKind: 'timeout', durationSeconds: seconds })

test('a check still running at its limit runs again alone with twice the limit, and no builder is sent to fix it', async () => {
  // Issue #44: checks that passed in 310 s against a 300 s limit failed a milestone with repeated_failure.
  const prompts = []
  const { result, calls, roles } = await runLoop(baseArgs(), happy({
    planner: probePlan(),
    tester: staged(({ prompt }) => {
      prompts.push(prompt)
      if (/Run these verification checks again/.test(prompt)) return testOut([{ ...check('probe'), durationSeconds: 310 }])
      return testOut([check('suite'), ...(prompt.includes('"probe"') ? [timedOut('probe', 300), check('syntax')] : [])])
    }),
  }))
  assert.equal(result.status, 'ready')
  assert.equal(roles.filter(r => r === 'builder').length, 1, 'only the planned build')
  const again = calls.find(c => c.label === 'test #1, longer limits').prompt
  assert.match(again, /"name": "probe"[\s\S]*?"timeoutSeconds": 600/)
  assert.doesNotMatch(again, /"name": "suite"|"name": "syntax"/, 'the other checks\' results stand')
  // The merged evidence has every check, and the probe passed.
  assert.deepEqual(result.summary.verification.map(v => v.split(' (')[0] + ' ' + v.split(') ')[1].split(',')[0]), ['passed suite', 'passed probe', 'passed syntax'])
  assert.deepEqual(result.trace.find(t => t.event === 'limits_raised').checks, [{ name: 'probe', from: 300, to: 600 }])
  // The review and the judge see the passing run.
  assert.match(calls.find(c => c.role === 'judge').prompt, /"name": "probe"[\s\S]*?"status": "passed"/)
})

test('time limits come from measured durations: twice the longest run, in this run and in earlier milestones', async () => {
  const { result, calls } = await runLoop(baseArgs({
    carriedChecks: [{ name: 'world', command: 'npm run test:world', kind: 'test', required: true, durationSeconds: 310 }],
  }), happy({
    planner: plan({ checks: [{ name: 'test', command: 'npm test', kind: 'test', required: true }] }),
    tester: testOut([{ ...check('world'), durationSeconds: 320 }, { ...check('test'), durationSeconds: 400 }]),
  }))
  assert.equal(result.status, 'ready')
  const baseline = calls.find(c => c.label === 'baseline').prompt
  assert.match(baseline, /"name": "world"[\s\S]*?"timeoutSeconds": 620/)
  assert.doesNotMatch(baseline, /durationSeconds": 310/, 'the measurement is not handed to the tester as a check field')
  assert.match(baseline, /"name": "test"[\s\S]*?"timeoutSeconds": 300/)
  // Both measured slow: one stage, and nothing before it to review.
  const test1 = calls.find(c => c.label === 'test #1, slow checks').prompt
  assert.match(test1, /"name": "world"[\s\S]*?"timeoutSeconds": 640/)
  assert.match(test1, /"name": "test"[\s\S]*?"timeoutSeconds": 800/)
  // Measured slow, so builders leave it to the tester.
  assert.match(calls.find(c => c.role === 'builder').prompt.split('## Slow checks')[1], /"world"/)
  // A later milestone gets the longest finished run and the planned limit.
  assert.deepEqual(result.requiredChecks.map(c => [c.name, c.durationSeconds]), [['world', 320], ['test', 400]])
})

test('a check that finished well within its limit before and now does not is hanging: it goes to the builders', async () => {
  let n = 0
  const { result, calls } = await runLoop(baseArgs(), happy({
    planner: probePlan(),
    tester: staged(({ prompt }) => {
      if (!prompt.includes('"probe"')) return testOut([{ ...check('suite'), durationSeconds: 20 }])
      return ++n === 1 ? testOut([timedOut('suite', 300), check('probe'), check('syntax')]) : testOut([check('suite'), check('probe'), check('syntax')])
    }),
  }))
  assert.equal(result.status, 'ready')
  assert.ok(!calls.some(c => /longer limits/.test(c.label)))
  assert.ok(calls.some(c => c.role === 'builder' && /Make check \\"suite\\" pass/.test(c.prompt)))
})

test('a check still running at the longest limit stops the run with check_timeout', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({
    planner: probePlan({ timeoutSeconds: 1800 }),
    tester: ({ prompt }) => testOut([check('suite'), ...(prompt.includes('"probe"') ? [timedOut('probe', 1800), check('syntax')] : [])]),
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'check_timeout')
  assert.match(result.detail, /probe/)
  assert.match(result.nextSteps.join(' '), /splits it into parts that each fit/)
  assert.ok(!calls.some(c => c.role === 'builder' && /Make check/.test(c.prompt)))
})

// Issue #112: a carried suite that took 1605 s was planned again as one check, grew, and ended the
// milestone with check_timeout after every task was built.
const UI = { name: 'ui', command: 'xcodebuild test -scheme App', kind: 'test', required: true }
const uiParts = (over = {}) => [
  { name: 'ui: group A', command: 'xcodebuild test -scheme App -only-testing:AppUITests/A', kind: 'test', required: true, replaces: 'ui', timeoutSeconds: 1200 },
  { name: 'ui: group B', command: 'xcodebuild test -scheme App -only-testing:AppUITests/B', kind: 'test', required: true, replaces: 'ui', timeoutSeconds: 1200 },
  { name: 'ui: groups cover the suite', command: 'node scripts/check-ui-groups.mjs', kind: 'test', required: true, replaces: 'ui', coverage: true, ...over },
]
const unitCheck = { name: 'unit', command: 'npm test', kind: 'test', required: true }
const testsByName = (extra = {}) => ({ prompt }) => testOut([...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1]).filter((n, i, a) => a.indexOf(n) === i && !/^(T\d|AC-\d)$/.test(n)).map(n => ({ ...check(n), ...(extra[n] ? { durationSeconds: extra[n] } : {}) })))

test('a check near the time limit is split before anything is built, into parts and a check that they cover it (#112)', async () => {
  let revisePrompt = ''
  const { result, calls } = await runLoop(baseArgs({ carriedChecks: [{ ...UI, durationSeconds: 1605 }] }), happy({
    planner: ({ opts }) => {
      if (opts.label !== 'revise checks') return plan({ checks: [unitCheck] })
      return { checks: [unitCheck, ...uiParts()], notes: 'split by test class group' }
    },
    tester: testsByName(),
  }))
  assert.equal(result.status, 'ready')
  // The planner hears about it while planning, and is asked once more before the baseline.
  assert.match(calls.find(c => c.role === 'planner' && c.label !== 'revise checks').prompt, /"ui" \(1605 s\)[\s\S]*coverage: true/)
  revisePrompt = calls.find(c => c.label === 'revise checks').prompt
  assert.match(revisePrompt, /took more than half of the longest time limit areteloop allows \(1800 s\)/)
  assert.deepEqual(calls.slice(0, 4).map(c => c.label || c.role), ['definer', 'planner', 'revise checks', 'baseline'])
  // The whole suite never runs again; its parts and the coverage check do, and stay required.
  for (const c of calls.filter(c => c.role === 'tester')) assert.doesNotMatch(c.prompt, /"name": "ui"/)
  assert.deepEqual(result.requiredChecks.map(c => c.name).sort(), ['ui: group A', 'ui: group B', 'ui: groups cover the suite', 'unit'])
  assert.deepEqual(result.trace.find(t => t.event === 'checks_split').splits, [{ check: 'ui', parts: ['ui: group A', 'ui: group B'], coverage: ['ui: groups cover the suite'] }])
  assert.ok(!result.trace.some(t => t.event === 'checks_near_limit'))
  assert.deepEqual(result.summary.mergedChecks, [], 'a split is not a merge')
})

test('a check near the limit the planner keeps whole still runs, and is recorded; one not near the limit is never dropped (#112)', async () => {
  // Kept whole: asked once, recorded, and the run goes on.
  const kept = await runLoop(baseArgs({ carriedChecks: [{ ...UI, durationSeconds: 1605 }] }), happy({
    planner: ({ opts }) => opts.label === 'revise checks' ? { checks: [unitCheck], notes: 'cannot be split' } : plan({ checks: [unitCheck] }),
    tester: testsByName(),
  }))
  assert.equal(kept.result.status, 'ready')
  assert.equal(kept.calls.filter(c => c.label === 'revise checks').length, 1)
  assert.ok(kept.calls.some(c => c.role === 'tester' && /"name": "ui"/.test(c.prompt)), 'a carried check stays required')
  assert.deepEqual(kept.result.trace.find(t => t.event === 'checks_near_limit').checks, [{ name: 'ui', seconds: 1605 }])
  // A check that is not near the limit is not asked about, and `replaces` cannot drop it.
  const fast = await runLoop(baseArgs({ carriedChecks: [{ ...UI, durationSeconds: 900 }] }), happy({
    planner: plan({ checks: [unitCheck, ...uiParts()] }),
    tester: testsByName(),
  }))
  assert.equal(fast.result.status, 'ready')
  assert.ok(!fast.calls.some(c => c.label === 'revise checks'))
  // Nor is a check that is not required: it cannot end the run with check_timeout.
  const optional = await runLoop(baseArgs(), happy({
    planner: plan({ checks: [unitCheck, { name: 'perf', command: 'npm run perf', kind: 'test', required: false }] }),
    tester: testsByName({ perf: 1700 }),
  }))
  assert.equal(optional.result.status, 'ready')
  assert.ok(!optional.calls.some(c => c.label === 'revise checks'))
  assert.ok(fast.result.requiredChecks.some(c => c.name === 'ui'))
  // Near the limit, but without two parts and a required coverage check, it stays.
  for (const parts of [uiParts().slice(1), uiParts().slice(0, 2), uiParts({ required: false })]) {
    const r = await runLoop(baseArgs({ carriedChecks: [{ ...UI, durationSeconds: 1605 }] }), happy({
      planner: ({ opts }) => opts.label === 'revise checks' ? { checks: [unitCheck, ...parts], notes: '' } : plan({ checks: [unitCheck] }),
      tester: testsByName(),
    }))
    assert.equal(r.result.status, 'ready', JSON.stringify(parts.map(p => p.name)))
    assert.ok(r.result.requiredChecks.some(c => c.name === 'ui'), JSON.stringify(parts.map(p => p.name)))
    assert.ok(!r.result.trace.some(t => t.event === 'checks_split'))
  }
})

test('a check the baseline measures near the limit is split before the build; on resume, one that ran into the limit is too (#112)', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({
    planner: ({ opts }) => opts.label === 'revise checks' ? { checks: [unitCheck, ...uiParts()], notes: '' } : plan({ checks: [unitCheck, UI] }),
    tester: testsByName({ ui: 1000 }),
  }))
  assert.equal(result.status, 'ready')
  assert.deepEqual(calls.slice(0, 5).map(c => c.label || c.role), ['definer', 'planner', 'baseline', 'revise checks', 'build T1'])
  assert.ok(result.trace.some(t => t.event === 'checks_split'))
  // Resumed after check_timeout: the time it ran into is known, so the planner splits it first.
  const resumed = await runLoop(baseArgs({ spec: spec(), plan: plan({ checks: [unitCheck, UI] }), baseline: { headSha: sha(1), checks: [{ ...check('unit'), durationSeconds: 5 }, { ...check('ui'), durationSeconds: 700 }] }, durations: [{ name: 'ui', seconds: 1800, finished: false }] }), happy({
    planner: ({ opts }) => opts.label === 'revise checks' ? { checks: [unitCheck, ...uiParts()], notes: '' } : never('planner')(),
    tester: testsByName(),
  }))
  assert.equal(resumed.result.status, 'ready')
  assert.equal(resumed.calls[0].label, 'revise checks')
  assert.ok(!resumed.result.requiredChecks.some(c => c.name === 'ui'))
  // Malformed durations are refused.
  const bad = await runLoop(baseArgs({ durations: [{ name: 'ui', seconds: '1800' }] }), happy())
  assert.equal(bad.result.terminationReason, 'invalid_args')
})

test('a baseline check still running at its limit runs again with a longer one', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({
    planner: probePlan(),
    tester: staged(({ prompt, opts }) => {
      if (/Run these verification checks again/.test(prompt)) return testOut([{ ...check('suite'), durationSeconds: 450 }])
      return testOut([opts.label === 'baseline' ? timedOut('suite', 300) : check('suite'), ...(prompt.includes('"probe"') ? [check('probe'), check('syntax')] : [])])
    }),
  }))
  assert.equal(result.status, 'ready')
  assert.ok(calls.some(c => c.label === 'baseline, longer limits'))
  assert.match(calls.find(c => c.label === 'test #1, slow checks').prompt, /"name": "suite"[\s\S]*?"timeoutSeconds": 900/)
})

test('commit shas are constrained by the schema, so a malformed one is retried by the runtime', async () => {
  // Issue #21. The mock runtime validates outputs like the real one, including the pattern.
  // A mock that keeps failing validation exhausts the retries; the real runtime retries each call first.
  const bad = await runLoop(baseArgs(), happy({ builder: built(['T1'], 'HEAD') }))
  assert.equal(bad.result.terminationReason, 'invalid_agent_output')
  assert.match(bad.result.detail, /headSha: "HEAD" does not match/)
  const badSimplify = await runLoop(baseArgs(), happy({ simplifier: { changed: true, commitSha: 'refactor', filesChanged: [], rationale: '' } }))
  assert.match(badSimplify.result.detail, /commitSha: "refactor" does not match/)
  const { result } = await runLoop(baseArgs(), happy({ simplifier: noSimplify }))
  assert.equal(result.status, 'ready', 'an empty commitSha for no change is valid')
})

// ---------------------------------------------------------------------------
// The light path for small requirements (issue #23)
// ---------------------------------------------------------------------------

const scoped = (over = {}) => ({ spec: spec(), plan: plan({ tasks: [task('T1', ['src/sum.js', 'test/sum.test.js'], [], 'small')] }), size: 'small', sizeReason: 'one function and its test', ...over })
const auto = (over = {}) => baseArgs({ path: 'auto', ...over })

test('small work takes the light path: one call for spec and plan, one build, no simplify, the same review and judge', async () => {
  const { result, roles, calls } = await runLoop(auto(), happy({ scoper: scoped(), definer: never('definer'), planner: never('planner'), simplifier: never('simplifier') }))
  assert.equal(result.status, 'ready')
  assert.equal(result.path, 'light')
  assert.deepEqual(roles, ['scoper', 'tester', 'builder', 'tester', 'reviewer', 'judge', 'shipper'])
  assert.equal(calls[0].label, 'scope')
})

test('larger work goes to the full path, and the scoper\'s draft is not used', async () => {
  const many = scoped({ plan: plan({ tasks: [task('T1', ['src/a.js']), task('T2', ['src/b.js'])] }) })
  for (const sc of [scoped({ size: 'larger', sizeReason: 'a new subsystem' }), many, scoped({ plan: plan({ tasks: [task('T1', Array.from({ length: 9 }, (_, i) => `src/f${i}.js`))] }) })]) {
    const { result, roles } = await runLoop(auto(), happy({ scoper: sc }))
    assert.equal(result.path, 'full')
    assert.deepEqual(roles.slice(0, 3), ['scoper', 'definer', 'planner'])
    assert.ok(roles.includes('simplifier'))
  }
})

test('--light forces the light path, and --full never asks the scoper', async () => {
  const forced = await runLoop(auto({ path: 'light' }), happy({ scoper: scoped({ size: 'larger', sizeReason: 'two modules' }), definer: never('definer') }))
  assert.equal(forced.result.path, 'light')
  const full = await runLoop(baseArgs({ path: 'full' }), happy({ scoper: never('scoper') }))
  assert.equal(full.result.path, 'full')
})

test('the light path keeps every gate condition: a blocking finding or a FAIL verdict still blocks Ship', async () => {
  const blocked = await runLoop(auto({ limits: { maxIterations: 1 } }), happy({ scoper: scoped(), reviewer: reviewOut([finding('R1')]), shipper: never('shipper') }))
  assert.equal(blocked.result.gatePassed, false)
  const failed = await runLoop(auto({ limits: { maxIterations: 1 } }), happy({ scoper: scoped(), judge: verdict('FAIL'), shipper: never('shipper') }))
  assert.equal(failed.result.gatePassed, false)
  assert.ok(!failed.roles.includes('shipper'))
})

test('the scoper\'s questions stop the run, and milestones never take the light path', async () => {
  const q = await runLoop(auto(), happy({ scoper: scoped({ spec: spec({ blockingQuestions: ['Which format?'] }) }) }))
  assert.equal(q.result.terminationReason, 'needs_clarification')
  const ms = await runLoop(auto({ milestone: { id: 'M1', title: 't', index: 0, total: 1, last: true } }), happy({ scoper: never('scoper') }))
  assert.equal(ms.result.status, 'ready')
})

test('a light run resumed from its evidence stays light', async () => {
  const { result, roles } = await runLoop(auto({ spec: spec(), plan: plan(), light: true }), happy({ scoper: never('scoper'), simplifier: never('simplifier') }))
  assert.equal(result.status, 'ready')
  assert.equal(result.path, 'light')
  assert.ok(!roles.includes('simplifier'))
})

test('a check carried from an earlier milestone and a planned one with the same command run once, under the first name', async () => {
  // Issue #35: typecheck, lint and pricing ran twice per tester pass under two names.
  const { result, calls } = await runLoop(baseArgs({
    carriedChecks: [{ name: 'Typecheck', command: 'npm run typecheck', kind: 'typecheck', required: true }],
  }), happy({
    planner: plan({ checks: [
      { name: 'test', command: 'npm test', kind: 'test', required: true },
      { name: 'Type check', command: ' npm  run typecheck ', kind: 'typecheck', required: false, timeoutSeconds: 500 },
      { name: 'Unit tests again', command: 'npm test', kind: 'test', required: false },
    ] }),
    tester: testOut([check('Typecheck'), check('test')]),
  }))
  assert.equal(result.status, 'ready')
  const prompt = calls.find(c => c.label === 'test #1').prompt
  assert.equal(prompt.match(/run typecheck/g).length, 1)
  assert.equal(prompt.match(/"npm test"/g).length, 1)
  assert.doesNotMatch(prompt, /"Type check"|"Unit tests again"/)
  // The longer time limit of the merged check is kept.
  assert.match(prompt, /"name": "Typecheck"[\s\S]*?"timeoutSeconds": 500/)
  assert.deepEqual(result.summary.mergedChecks, ['Type check -> Typecheck', 'Unit tests again -> test'])
})

// Issue #123: a revision corrects a carried check's command; nothing else may change it.
const CARRIED = { name: 'app build', command: 'build-tool build', kind: 'build', required: true, durationSeconds: 5 }
const planned = (command, over = {}) => [{ name: 'test', command: 'npm test', kind: 'test', required: true }, { name: 'app build', command, kind: 'build', required: true, ...over }]
const commandsOf = prompt => Object.fromEntries([...prompt.matchAll(/"name": "([^"]+)",\s*"command": "([^"]+)"/g)].map(m => [m[1], m[2]]))
const echo = ({ prompt }) => testOut(Object.entries(commandsOf(prompt)).map(([name, command]) => ({ ...check(name), command })))

test('a first plan that reuses a carried check\'s name does not change its command', async () => {
  const { result, calls, logs } = await runLoop(baseArgs({ carriedChecks: [CARRIED] }), happy({ planner: plan({ checks: planned('build-tool build --only one') }), tester: echo }))
  assert.equal(result.status, 'ready')
  assert.equal(commandsOf(calls.find(c => c.label === 'test #1').prompt)['app build'], 'build-tool build')
  assert.ok(logs.some(l => /keeps its command `build-tool build`[\s\S]*only a revision/.test(l)))
  assert.deepEqual(result.summary.changedChecks, [])
  assert.equal(result.checkChanges, undefined)
})

test('a stored revision keeps its corrected command on resume; a stored first plan does not get one', async () => {
  const args = over => baseArgs({ carriedChecks: [CARRIED], spec: spec(), plan: plan({ checks: planned('build-tool --trust build') }), ...over })
  const revisedRun = await runLoop(args({ checksRevised: true }), happy({ planner: never('planner'), tester: echo }))
  assert.equal(commandsOf(revisedRun.calls.find(c => c.role === 'tester').prompt)['app build'], 'build-tool --trust build')
  assert.deepEqual(revisedRun.result.checkChanges, [{ name: 'app build', from: 'build-tool build', to: 'build-tool --trust build' }])
  const first = await runLoop(args(), happy({ planner: never('planner'), tester: echo }))
  assert.equal(commandsOf(first.calls.find(c => c.role === 'tester').prompt)['app build'], 'build-tool build')
})

test('what the old command covered or returned says nothing about the corrected one', async () => {
  const head = 'b'.repeat(40)
  const { result, calls } = await runLoop(baseArgs({
    repo: { ...baseArgs().repo, headSha: head },
    carriedChecks: [{ ...CARRIED, covers: ['app', 'lib'] }], spec: spec(), plan: plan({ checks: planned('build-tool --trust build') }), checksRevised: true,
    priorTest: { headSha: head, checks: [check('test'), { ...check('app build', 'failed', [{ id: 'old', message: '' }]), command: 'build-tool build' }] },
  }), happy({ planner: never('planner'), tester: echo }))
  assert.equal(result.requiredChecks.find(c => c.name === 'app build').covers, undefined)
  assert.deepEqual(result.summary.baselineReused, ['test'])
  assert.deepEqual(Object.keys(commandsOf(calls.find(c => c.label === 'baseline').prompt)), ['app build'])
})

test('a revision cannot turn a carried check into one that cannot fail, and may restore the old command', async () => {
  const resume = checks => runLoop(baseArgs({ carriedChecks: [CARRIED], spec: spec(), plan: plan({ checks: planned('build-tool --trust build') }), checksRevised: true, guidance: 'change the build' }), happy({ planner: { checks, notes: '' }, tester: echo }))
  const weak = await resume(planned('echo built'))
  assert.equal(commandsOf(weak.calls.find(c => c.role === 'tester').prompt)['app build'], 'build-tool --trust build')
  assert.ok(weak.logs.some(l => /exits 0 whatever it shows/.test(l) && /keeps its command/.test(l)))
  const back = await resume(planned('build-tool build'))
  assert.equal(commandsOf(back.calls.find(c => c.role === 'tester').prompt)['app build'], 'build-tool build')
  assert.equal(back.result.checkChanges, undefined)
  // A revision that leaves the check out does not bring the old command back.
  const omitted = await resume([planned('')[0]])
  assert.equal(commandsOf(omitted.calls.find(c => c.role === 'tester').prompt)['app build'], 'build-tool --trust build')
})

test('no test pass runs a check again whose revision kept the command that could not run', async () => {
  const same = ({ opts }) => (opts.label === 'revise checks' ? { checks: e2ePlan().checks, notes: '' } : e2ePlan())
  for (const [kind, reason] of [['usage', 'check_invalid'], ['shell', 'check_invalid'], ['blocked', 'check_blocked']]) {
    const r = await runLoop(baseArgs(), happy({ planner: same, tester: tester(kind), builder: never('builder') }))
    assert.equal(r.result.terminationReason, reason, kind)
    assert.match(r.result.detail, /kept the same command/)
    assert.equal(r.roles.filter(x => x === 'tester').length, 1, kind)
  }
  let n = 0
  const later = await runLoop(baseArgs(), happy({ planner: same, tester: ctx => (++n === 1 ? testOut([check('test'), check('e2e')]) : tester('usage')(ctx)) }))
  assert.equal(later.result.terminationReason, 'check_invalid')
  assert.equal(later.roles.filter(x => x === 'tester').length, 2, 'the baseline and one pass')
  // The same command under a new name is not a correction either.
  const renamed = await runLoop(baseArgs(), happy({ planner: ({ opts }) => (opts.label === 'revise checks' ? { checks: e2ePlan().checks.map(c => (c.name === 'e2e' ? { ...c, name: 'e2e again' } : c)), notes: '' } : e2ePlan()), tester: tester('usage') }))
  assert.equal(renamed.roles.filter(x => x === 'tester').length, 1)
})

test('merging checks by command keeps a check required if either copy was', async () => {
  const { calls } = await runLoop(baseArgs(), happy({
    planner: plan({ checks: [
      { name: 'quick', command: 'npm test', kind: 'test', required: false },
      { name: 'test', command: 'npm test', kind: 'test', required: true },
    ] }),
    tester: testOut([check('quick')]),
  }))
  const prompt = calls.find(c => c.label === 'test #1').prompt
  assert.match(prompt, /"name": "quick",\s*"command": "npm test",\s*"kind": "test",\s*"required": true/)
  assert.doesNotMatch(prompt, /"name": "test"/)
})

const SCRIPTS = {
  check: 'pnpm typecheck && pnpm lint && pnpm test && pnpm test:jsc && pnpm test:world',
  typecheck: 'tsc -b', lint: 'eslint .', test: 'vitest run', 'test:jsc': 'node jsc.mjs', 'test:world': 'vitest run -c world.config.ts',
  ci: 'pnpm lint || true', serial: 'pnpm lint; pnpm test', piped: 'pnpm lint && pnpm test | tee out.txt', args: 'pnpm lint && pnpm test --coverage',
}
const withScripts = (over = {}) => baseArgs({ repo: { ...baseArgs().repo, scripts: SCRIPTS }, ...over })
const testerEcho = ({ prompt }) => testOut([...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => check(m[1])))

test('a composite script and its parts both planned: the parts run once each, and the composite is not run', async () => {
  // Issue #45: `pnpm check` ran typecheck, lint, unit, jsc and the world suite a second time in every pass.
  const { result, calls } = await runLoop(withScripts({
    carriedChecks: [
      { name: 'Unit tests', command: 'pnpm test', kind: 'test', required: true },
      { name: 'World tests', command: 'pnpm test:world', kind: 'test', required: true },
      { name: 'Typecheck', command: 'pnpm typecheck', kind: 'typecheck', required: true },
      { name: 'Lint', command: 'pnpm lint', kind: 'lint', required: true },
      { name: 'Full check', command: 'pnpm check', kind: 'test', required: true },
    ],
  }), happy({ planner: plan({ checks: [{ name: 'test', command: 'npm run test', kind: 'test', required: true }] }), tester: testerEcho }))
  assert.equal(result.status, 'ready')
  const prompt = calls.find(c => c.label === 'test #1').prompt
  const names = [...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1])
  // The missing part becomes its own check, where the composite was; `npm run test` is `pnpm test`.
  assert.deepEqual(names, ['Unit tests', 'World tests', 'Typecheck', 'Lint', 'Full check: test:jsc'])
  assert.doesNotMatch(prompt, /"pnpm check"/)
  assert.deepEqual(result.summary.mergedChecks, ['test -> Unit tests', 'Full check -> Typecheck, Lint, Unit tests, Full check: test:jsc, World tests'])
})

test('a composite script stays a single check when none of its parts is planned, or when it is more than scripts joined by &&', async () => {
  for (const [command, kept] of [['pnpm check', true], ['pnpm ci', true], ['pnpm serial', true], ['pnpm piped', true], ['pnpm args', true]]) {
    const checks = [{ name: 'whole', command, kind: 'test', required: true }, ...(command === 'pnpm check' ? [] : [{ name: 'lint', command: 'pnpm lint', kind: 'lint', required: true }])]
    const { calls } = await runLoop(withScripts(), happy({ planner: plan({ checks }), tester: testerEcho }))
    assert.equal(/"name": "whole"/.test(calls.find(c => c.label === 'test #1').prompt), kept, command)
  }
  // Without the scripts (older state, no package.json) nothing changes.
  const { calls } = await runLoop(baseArgs(), happy({ planner: plan({ checks: [{ name: 'whole', command: 'pnpm check', kind: 'test', required: true }, { name: 'lint', command: 'pnpm lint', kind: 'lint', required: true }] }), tester: testerEcho }))
  assert.match(calls.find(c => c.label === 'test #1').prompt, /"name": "whole"/)
})

test('a part of a required composite becomes required', async () => {
  const { calls } = await runLoop(withScripts(), happy({
    planner: plan({ checks: [{ name: 'lint', command: 'pnpm lint', kind: 'lint', required: false }, { name: 'all', command: 'pnpm run check', kind: 'test', required: true }] }),
    tester: testerEcho,
  }))
  const prompt = calls.find(c => c.label === 'test #1').prompt
  assert.match(prompt, /"name": "lint",\s*"command": "pnpm lint",\s*"kind": "lint",\s*"required": true/)
  assert.match(prompt, /"name": "all: test:world",\s*"command": "pnpm test:world"/)
})

test('a planned check that cannot fail is not run as verification: the reviewer and judge read its output instead', async () => {
  // Issue #46: "passed: main.ts did not grow (read the stat)" was `git diff --stat`, which always exits 0.
  const { result, calls } = await runLoop(baseArgs(), happy({
    planner: plan({
      checks: [
        { name: 'test', command: 'npm test', kind: 'test', required: true },
        { name: 'main.ts did not grow', command: 'git diff --stat 035e264 HEAD -- src/client/main.ts', kind: 'other', required: true },
        { name: 'main.ts unchanged', command: 'git diff --quiet 035e264 HEAD -- src/client/main.ts', kind: 'other', required: true },
        { name: 'whitespace', command: 'git diff --check 035e264 HEAD', kind: 'lint', required: false },
        { name: 'size', command: 'git diff --numstat 035e264 HEAD | wc -l', kind: 'other', required: false },
        { name: 'log', command: 'git log --oneline -1', kind: 'other', required: false },
        { name: 'readme', command: 'cat README.md', kind: 'other', required: false },
      ],
      readFirst: [{ name: 'routes', command: 'git diff --stat 035e264 HEAD -- src/routes', why: 'only route files change' }],
    }),
    tester: testerEcho,
  }))
  assert.equal(result.status, 'ready')
  const test1 = calls.find(c => c.label === 'test #1').prompt
  const ran = [...test1.matchAll(/"name": "([^"]+)"/g)].map(m => m[1])
  assert.deepEqual(ran, ['test', 'main.ts unchanged', 'whitespace', 'size'])
  for (const role of ['reviewer', 'judge']) {
    const material = calls.find(c => c.role === role).prompt.split('## Read these outputs yourself')[1]
    assert.ok(material, role)
    for (const n of ['routes', 'main.ts did not grow', 'log', 'readme']) assert.match(material, new RegExp(`"name": "${n}"`))
    assert.match(material, /exits 0 whatever it shows/)
  }
  assert.deepEqual(result.summary.readOnlyChecks, ['main.ts did not grow', 'log', 'readme'])
  assert.ok(!result.requiredChecks.some(c => c.name === 'main.ts did not grow'), 'never carried to a later milestone as a check')
  // Optional checks say so in the report.
  assert.ok(result.summary.verification.includes('passed (exit 0) whitespace (optional)'))
  assert.ok(result.summary.verification.includes('passed (exit 0) test'))
})

test('a plan whose only required check cannot fail stops with no_verification_command', async () => {
  const { result } = await runLoop(baseArgs(), happy({
    planner: plan({ checks: [{ name: 'diff', command: 'git diff', kind: 'other', required: true }, { name: 'lint', command: 'npm run lint', kind: 'lint', required: false }] }),
    tester: never('tester'),
  }))
  assert.equal(result.terminationReason, 'no_verification_command')
})

// ---------------------------------------------------------------------------
// What verification costs (issue #37)
// ---------------------------------------------------------------------------

const slowPlan = () => plan({
  checks: [
    { name: 'unit', command: 'npm test', kind: 'test', required: true },
    { name: 'world', command: 'npm run test:world', kind: 'test', required: true },
    { name: 'e2e', command: 'npx playwright test', kind: 'e2e', required: true },
    { name: 'integration', command: 'npm run test:int', kind: 'other', required: true, slow: true },
  ],
  contextNotes: 'Handlers live in src/routes; tests mirror them under test/.',
})
const timed = (name, durationSeconds, status = 'passed', over = {}) => ({ ...check(name, status, status === 'passed' ? [] : [{ id: 'x', message: 'boom' }]), durationSeconds, attempts: 1, ...over })

test('builders run fast checks and leave slow suites to the tester: planned slow, end-to-end, or measured slow at baseline', async () => {
  const { calls } = await runLoop(baseArgs(), happy({
    planner: slowPlan(),
    tester: ({ prompt }) => testOut([timed('unit', 4), timed('world', 95), ...(prompt.includes('"e2e"') ? [timed('e2e', 600), timed('integration', 200)] : [])]),
  }))
  const builder = calls.find(c => c.role === 'builder').prompt
  const fast = builder.split('## Fast checks you may run while working')[1].split('##')[0]
  const slow = builder.split('## Slow checks: do not run these in full')[1].split('##')[0]
  assert.match(fast, /"unit"/)
  assert.doesNotMatch(fast, /"world"|"e2e"|"integration"/)
  // world was planned as a normal test but took 95 s at baseline.
  for (const n of ['world', 'e2e', 'integration']) assert.match(slow, new RegExp(`"${n}"`))
  assert.match(slow, /run only the part that covers what you changed/)
  // Issue #75: a task that asks for a slow suite's results is no reason to report partial.
  assert.match(slow, /write down how to run it, not a result: the tester's report is the record/)
  assert.match(builder, /## Notes from the planner on the code you will change\nHandlers live in src\/routes/)
  // The tester reports durations, and retries a failing slow check once on its own.
  assert.doesNotMatch(calls.find(c => c.label === 'test #1').prompt, /These checks are slow/)
  const test1 = calls.find(c => c.label === 'test #1, slow checks').prompt
  assert.match(test1, /durationSeconds/)
  assert.match(test1, /These checks are slow: "world", "e2e", "integration"\. If one fails, run it once more on its own/)
  assert.doesNotMatch(calls.find(c => c.label === 'baseline').prompt, /These checks are slow/)
})

test('builders see slow builds as theirs to run, apart from the slow suites, except in a worktree lane', async () => {
  // Issue #64.
  const nativePlan = (over = {}) => plan({ checks: [
    { name: 'unit', command: 'npm test', kind: 'test', required: true },
    { name: 'ios build', command: 'npx expo run:ios --configuration Release', kind: 'build', required: true, slow: true },
    { name: 'flow', command: 'maestro test .maestro/', kind: 'e2e', required: true },
  ], ...over })
  const { calls } = await runLoop(baseArgs(), happy({ planner: nativePlan(), tester: ({ prompt }) => testOut([...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => check(m[1]))) }))
  const builder = calls.find(c => c.role === 'builder').prompt
  const builds = builder.split('## Slow builds you may run')[1].split('##')[0]
  assert.match(builds, /"ios build"/)
  assert.match(builds, /once before you finish rather than after every edit/)
  const suites = builder.split('## Slow checks: do not run these in full')[1].split('##')[0]
  assert.match(suites, /"flow"/)
  assert.doesNotMatch(suites, /"ios build"/)
  assert.match(calls.find(c => c.role === 'simplifier').prompt, /## Slow builds you may run/)

  // A carried build that this milestone's plan labels e2e is still a build.
  const carried = await runLoop(baseArgs({ carriedChecks: [{ name: 'ios build', command: 'npx expo run:ios --configuration Release', kind: 'build', required: true, slow: true }] }), happy({
    planner: nativePlan({ checks: [{ name: 'unit', command: 'npm test', kind: 'test', required: true }, { name: 'build again', command: 'npx expo run:ios --configuration Release', kind: 'e2e', required: true }] }),
    tester: ({ prompt }) => testOut([...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => check(m[1]))),
  }))
  assert.match(carried.calls.find(c => c.role === 'builder').prompt.split('## Slow builds you may run')[1].split('##')[0], /"ios build"/)

  // The other way round: the carried copy says e2e, this plan says build; it is a build.
  const relabelled = await runLoop(baseArgs({ carriedChecks: [{ name: 'ios build', command: 'npx expo run:ios --configuration Release', kind: 'e2e', required: true, slow: true }] }), happy({
    planner: nativePlan({ checks: [{ name: 'unit', command: 'npm test', kind: 'test', required: true }, { name: 'build', command: 'npx expo run:ios --configuration Release', kind: 'build', required: true, slow: true }] }),
    tester: ({ prompt }) => testOut([...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => check(m[1]))),
  }))
  assert.match(relabelled.calls.find(c => c.role === 'builder').prompt.split('## Slow builds you may run')[1].split('##')[0], /"ios build"/)

  // Parallel lanes are told not to build.
  const lanes = await runLoop(baseArgs(), happy({
    planner: nativePlan({ tasks: [task('T1', ['src/a.ts']), task('T2', ['src/b.ts'])] }),
    builder: ({ opts, prompt }) => (opts.isolation ? built([/T1/.test(prompt) ? 'T1' : 'T2'], sha(2), { branch: `worktree-wf_x-${/T1/.test(prompt) ? 1 : 2}`, worktreePath: `/tmp/repo/.claude/worktrees/wf_x-${/T1/.test(prompt) ? 1 : 2}` }) : built(['T1', 'T2'])),
    tester: ({ prompt }) => testOut([...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => check(m[1]))),
  }))
  const lanePrompt = lanes.calls.find(c => c.role === 'builder' && /worktree/.test(c.label)).prompt
  assert.match(lanePrompt, /## Slow builds: do not run these in this worktree lane/)
  assert.doesNotMatch(lanePrompt, /## Slow builds you may run/)
})

test('the definer and planner get the check times measured so far, and are told not to run suites to measure them', async () => {
  // Issue #70: the definer and planner ran the slow suites themselves to learn how long they take.
  const first = await runLoop(baseArgs(), happy())
  for (const role of ['definer', 'planner']) assert.match(first.calls.find(c => c.role === role).prompt, /Do not run a whole test suite to measure it: the baseline runs the project-wide checks and measures them/)
  const later = await runLoop(baseArgs({ carriedChecks: [{ name: 'world', command: 'pnpm test:world', kind: 'test', required: true, durationSeconds: 310 }] }), happy())
  for (const role of ['definer', 'planner']) {
    const times = later.calls.find(c => c.role === role).prompt.split('## How long checks took so far (seconds)')[1]
    assert.ok(times, role)
    assert.match(times, /"name": "world",\s*"command": "pnpm test:world",\s*"seconds": 310/)
  }
  // Every agent is told how to wait for a long command.
  assert.match(later.calls[0].prompt, /Never wait on `pgrep -f <pattern>`: it matches your own shell/)
})

test('a slow check that passes on its retry passes, and the report and judge say it failed once', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({
    planner: slowPlan(),
    tester: ({ prompt }) => testOut([timed('unit', 4), timed('world', 30), ...(prompt.includes('"e2e"') ? [timed('e2e', 600, 'passed', { attempts: 2 }), timed('integration', 200)] : [])]),
  }))
  assert.equal(result.status, 'ready')
  assert.deepEqual(result.summary.flaky, ['e2e: failed once, then passed when run on its own'])
  assert.match(calls.find(c => c.role === 'judge').prompt, /"name": "e2e"[\s\S]*?"attempts": 2/)
})

test('the judge is told not to re-run what the tester ran at this HEAD, and a second look starts from the previous one', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({
    reviewer: [reviewOut([finding('R1')]), reviewOut(), reviewOut()],
    builder: [built(['T1'], sha(1)), built([], sha(2)), built([], sha(3))],
    judge: [verdict('FAIL'), verdict('PASS')],
    tester: ({ calls }) => testOut([check('test'), check('lint')], { headSha: sha(calls.filter(c => c.role === 'builder').length) }),
  }))
  assert.equal(result.status, 'ready')
  const reviews = calls.filter(c => c.role === 'reviewer').map(c => c.prompt)
  assert.doesNotMatch(reviews[0], /Your previous review/)
  assert.match(reviews[1], new RegExp(`You reviewed this work at ${sha(1)}[\\s\\S]*git diff ${sha(1)}\\.\\.HEAD[\\s\\S]*"id": "R1"`))
  const judges = calls.filter(c => c.role === 'judge').map(c => c.prompt)
  assert.match(judges[0], new RegExp(`The tester ran the checks above at ${sha(2)}\\. Do not run them again`))
  assert.doesNotMatch(judges[0], /Your previous verdict/)
  assert.match(judges[1], new RegExp(`At ${sha(2)} you returned FAIL with the fixes below[\\s\\S]*evaluate every criterion[\\s\\S]*"fix sum"`))
})

// ---------------------------------------------------------------------------
// Changes the user's constraints keep from being checked live (issue #33)
// ---------------------------------------------------------------------------

const retrySpec = (over = {}) => spec({
  constraints: ['Schema changes go into a new migration file that the user applies later; verification must not depend on the new tables.'],
  userVisibleChanges: [{ id: 'UV-1', description: 'a failed job is retried and the visitor then gets the normal email', howToObserve: 'fail a job and watch the email', ...live, ...over }],
  noUserVisibleChangeReason: '',
})
const declared = { liveCheck: 'not_possible', blockedBy: 'Schema changes go into a new migration file that the user applies later', substituteEvidence: 'test/jobs.test.js "retries a failed job and sends the normal email"; npm run dry-run:jobs' }
const uv1 = (status, how) => verdict(status === 'met' ? 'PASS' : 'FAIL', { userVisible: [{ id: 'UV-1', status, how, evidence: how === 'substitute' ? 'ran the named test and the dry run' : 'the tables do not exist yet' }], ...(status === 'met' ? {} : { requiredFixes: [] }) })

test('a change the specification declares not checkable live passes on its named substitute evidence, and the report says so', async () => {
  const { result, calls } = await runLoop(baseArgs(), happy({ definer: retrySpec(declared), judge: uv1('met', 'substitute') }))
  assert.equal(result.status, 'ready')
  assert.match(calls.find(c => c.role === 'judge').prompt, /declares that UV-1 cannot be checked live[\s\S]*report how: substitute/)
  assert.deepEqual(result.summary.userVisibleChanges, ['UV-1 met: a failed job is retried and the visitor then gets the normal email (verified by test/jobs.test.js "retries a failed job and sends the normal email"; npm run dry-run:jobs; not live because of: Schema changes go into a new migration file that the user applies later)'])
})

test('substitute evidence never counts for a change the specification did not declare, nor without a named constraint', async () => {
  for (const decl of [live, { ...declared, blockedBy: ' ' }, { ...declared, substituteEvidence: '' }]) {
    const { result } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ definer: retrySpec(decl), judge: uv1('met', 'substitute'), shipper: never('shipper') }))
    assert.equal(result.gatePassed, false, JSON.stringify(decl))
    assert.ok(result.unresolved.some(u => /UV-1 was met only by substitute evidence/.test(u)))
  }
  // A judge that says met without having checked it is not believed either.
  const unchecked = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ definer: retrySpec(), judge: uv1('met', 'none'), shipper: never('shipper') }))
  assert.equal(unchecked.result.gatePassed, false)
})

test('a change the judge could not check live goes back to the definer once, not to the user, and passes once declared', async () => {
  // Issue #33: the run stopped with needs_clarification and waited 4 hours for evidence the branch already had.
  let defined = 0
  const { result, calls } = await runLoop(baseArgs(), happy({
    definer: ({ prompt }) => (++defined === 1 ? retrySpec() : { ...retrySpec(declared), summary: 'rewritten', acceptanceCriteria: [] }),
    judge: [uv1('unknown', 'none'), uv1('met', 'substitute')],
  }))
  assert.equal(result.status, 'ready')
  const declare = calls.find(c => c.label === 'declare unobservable changes')
  assert.match(declare.prompt, /from the constraints the user stated and nothing else/)
  assert.match(declare.prompt, /the tables do not exist yet/)
  // Only the declaration changed: nothing was rebuilt, and the rest of the specification is kept.
  assert.equal(calls.filter(c => c.role === 'builder').length, 1)
  assert.equal(result.summary.acceptanceCriteria.length, 2)
  assert.ok(result.summary.userVisibleChanges[0].includes('not live because of'))
})

test('when the definer finds no constraint that prevents a live check, the run goes on as a normal failure', async () => {
  const { result, calls } = await runLoop(baseArgs({ limits: { maxIterations: 2 } }), happy({
    definer: retrySpec(),
    judge: uv1('unknown', 'none'),
    shipper: never('shipper'),
  }))
  assert.equal(calls.filter(c => c.label === 'declare unobservable changes').length, 1)
  assert.notEqual(result.terminationReason, 'needs_clarification')
  assert.equal(result.gatePassed, false)
})

test('a check the builder finds broken goes back to the planner once, instead of failing the build', async () => {
  // Found in a real run: a planned `node -e` check whose quoting broke its own JavaScript could never
  // pass, the builder said so, and the run stopped with build_failed.
  const brokenTest = testOut([check('test', 'failed', [{ id: 'SyntaxError', message: 'missing ) after argument list' }]), check('lint')])
  const reason = 'the apostrophe in s(\'It\'s\') ends the JavaScript string inside node -e; no code change can fix it'
  const brokenBuild = built([], sha(2), { status: 'failed', commits: [], blockers: ['the check is broken'], brokenChecks: [{ name: 'test', why: reason }] })
  const revised = { checks: [{ name: 'test', command: 'npm test -- --fixed', kind: 'test', required: true }, { name: 'lint', command: 'npm run lint', kind: 'lint', required: false }], notes: 'fixed quoting' }
  const r = await runLoop(baseArgs(), happy({
    planner: [plan(), revised], tester: [green(), brokenTest, green()], builder: [built(['T1']), brokenBuild],
  }))
  assert.equal(r.result.terminationReason, 'quality_gate_passed', r.result.detail)
  const revise = r.calls.find(c => c.label === 'revise checks')
  assert.ok(revise)
  assert.match(revise.prompt, /The builder found that these checks cannot pass whatever the code does/)
  assert.ok(revise.prompt.includes(reason.slice(0, 40)))
  assert.deepEqual(r.calls.map(c => c.label).slice(r.calls.findIndex(c => c.label === 'build F1.1 #2')), ['build F1.1 #2', 'revise checks', 'test #2', 'review #2', 'simplify #2', 'judge #2', 'ship'])

  // Still broken after the revision: the run stops and says which check, instead of looping.
  const again = await runLoop(baseArgs(), happy({ planner: [plan(), revised], tester: [green(), brokenTest, brokenTest], builder: [built(['T1']), brokenBuild, brokenBuild] }))
  assert.equal(again.result.terminationReason, 'check_invalid')
  assert.match(again.result.detail, /The builder found these required checks cannot pass whatever the code does, after a revision of the checks:\n- test: `npm test -- --fixed` \(broken\)/)

  // A name that is not a planned check changes nothing: the build failed.
  const unknown = await runLoop(baseArgs(), happy({ tester: [green(), brokenTest], builder: [built(['T1']), { ...brokenBuild, brokenChecks: [{ name: 'other', why: 'x' }] }] }))
  assert.equal(unknown.result.terminationReason, 'build_failed')
})

test('a check the machine kept from running stops the run, at baseline or in the Test phase, and no builder is sent after it (#111)', async () => {
  const ui = { name: 'ui', command: 'xcodebuild test -scheme AppUITests', kind: 'test', required: true }
  const unit = { name: 'unit', command: 'npm test', kind: 'test', required: true }
  const locked = { ...unrunnableCheck('ui', 'environment', ui.command), outputExcerpt: '"CGSSessionScreenIsLocked" = Yes; Running Background' }
  // At baseline: nothing is built.
  const base = await runLoop(baseArgs(), happy({ planner: plan({ checks: [unit, ui] }), tester: testOut([check('unit'), locked]), builder: never('builder') }))
  assert.equal(base.result.status, 'stopped')
  assert.equal(base.result.terminationReason, 'check_environment')
  assert.match(base.result.detail, /because of the machine, not the code:\n- ui: `xcodebuild test -scheme AppUITests` \(environment\): "CGSSessionScreenIsLocked"/)
  assert.match(base.result.nextSteps.join(' '), /"keepAwake": "display"/)
  // In the Test phase: the builder built the tasks, but is never sent to fix the locked check.
  let n = 0
  const later = await runLoop(baseArgs(), happy({
    planner: plan({ checks: [unit, ui] }),
    tester: () => (++n === 1 ? testOut([check('unit'), check('ui')]) : testOut([check('unit'), locked])),
    shipper: never('shipper'),
  }))
  assert.equal(later.result.terminationReason, 'check_environment')
  assert.ok(!later.calls.some(c => c.role === 'builder' && /Make check/.test(c.prompt)))
  assert.ok(!later.roles.includes('judge'))
  // An optional check the machine kept from running does not stop the run.
  const optional = await runLoop(baseArgs(), happy({ planner: plan({ checks: [unit, { ...ui, required: false }] }), tester: testOut([check('unit'), { ...locked, required: false }]) }))
  assert.equal(optional.result.status, 'ready')
})

// ---------------------------------------------------------------------------
// Resuming with an answer when every task is done (issue #124)
// ---------------------------------------------------------------------------

const DONE = 'c'.repeat(40)
const passedAt = (name, over = {}) => ({ name, command: name === 'test' ? 'npm test' : `npm run ${name}`, exitCode: 0, status: 'passed', durationSeconds: 900, ...over })
const doneChecks = [{ name: 'test', command: 'npm test', kind: 'test', required: true }, { name: 'ui', command: 'npm run ui', kind: 'e2e', required: true }]
const doneArgs = (over = {}) => baseArgs({
  repo: { ...baseArgs().repo, headSha: DONE }, spec: spec(), plan: plan({ checks: doneChecks }), completedTaskIds: ['T1'], baseline: testOut([check('test')]), simplifyDone: true,
  lastPass: { headSha: DONE, checks: [passedAt('test'), passedAt('ui')] }, ...over,
})
const answered = (newTasks = [], checks = doneChecks) => ({ newTasks, checks, notes: '' })
const labels = r => r.calls.map(c => c.label || c.role)

test('an answer that asks for code becomes a task, built before any check runs', async () => {
  const r = await runLoop(doneArgs({ guidance: 'Fix the text input bug.', priorFixes: [{ title: 'Trim the input', details: 'spaces are kept', files: ['src/in.js'] }] }), happy({
    planner: ({ prompt, opts }) => {
      assert.equal(opts.label, 'apply answer')
      assert.match(prompt, /Guidance the user gave when resuming[\s\S]*Fix the text input bug/)
      assert.match(prompt, /What the judge last required[\s\S]*Trim the input/)
      assert.match(prompt, /Tasks already done[\s\S]*"T1"/)
      return answered([task('A1.1', ['src/in.js'], ['T1'])])
    },
    tester: echo,
  }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(labels(r).slice(0, 3), ['apply answer', 'build A1.1', 'test #1'])
  // The code changed, so nothing of the earlier pass stands.
  assert.deepEqual(r.calls.filter(c => c.role === 'tester').map(c => Object.keys(commandsOf(c.prompt))), [['test'], ['ui']])
  assert.ok(r.result.trace.some(t => t.event === 'answer_applied' && t.tasks[0] === 'A1.1'))
})

test('an answer that needs no code reuses what passed on the same commit and runs only the rest', async () => {
  const fixed = [doneChecks[0], { ...doneChecks[1], command: 'npm run ui -- --retry' }, { name: 'extra', command: 'npm run extra', kind: 'other', required: true }]
  const r = await runLoop(doneArgs({ guidance: 'Use --retry.' }), happy({ planner: answered([], fixed), builder: never('builder'), tester: echo }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(r.calls.filter(c => c.role === 'tester').map(c => commandsOf(c.prompt)), [{ extra: 'npm run extra' }, { ui: 'npm run ui -- --retry' }])
  assert.deepEqual(r.result.summary.testReused, [`test, from the pass at ${DONE.slice(0, 8)}`])
  assert.deepEqual(r.result.summary.verification.map(v => v.split(',')[0]), ['passed (exit 0) test', 'passed (exit 0) ui', 'passed (exit 0) extra'])
  // Everything passed there: no tester at all, but the reviewer and judge still decide.
  const all = await runLoop(doneArgs({ guidance: 'The judge was wrong about the label.' }), happy({ planner: answered(), builder: never('builder'), tester: never('tester') }))
  assert.equal(all.result.status, 'ready', all.result.detail)
  assert.deepEqual(all.roles, ['planner', 'reviewer', 'judge', 'shipper'])
})

test('a result is reused only when it passed, on this commit, with one repository', async () => {
  const names = async over => (await runLoop(doneArgs(over), happy({ planner: never('planner'), builder: never('builder'), tester: echo }))).calls.filter(c => c.role === 'tester').flatMap(c => Object.keys(commandsOf(c.prompt)))
  // A failed check may have failed because of the machine, which the user has fixed since.
  assert.deepEqual(await names({ lastPass: { headSha: DONE, checks: [passedAt('test'), passedAt('ui', { status: 'failed', exitCode: 1 })] } }), ['ui'])
  assert.deepEqual(await names({ lastPass: { headSha: 'd'.repeat(40), checks: [passedAt('test'), passedAt('ui')] } }), ['test', 'ui'])
  assert.deepEqual(await names({ lastPass: { headSha: DONE, checks: [passedAt('test', { command: 'npm test -- one' }), passedAt('ui')] } }), ['test'])
  const repos = [{ id: 'app', root: '/tmp/repo', primary: true, access: 'read-write', visibility: 'private' }, { id: 'docs', root: '/tmp/docs', primary: false, access: 'read-only', visibility: 'private' }]
  assert.deepEqual(await names({ repos }), ['test', 'ui'])
})

test('only the first pass of a resume reuses results; the next one runs every check', async () => {
  const bad = [...doneChecks, { name: 'extra', command: 'npm run extra -x', kind: 'other', required: true }]
  const r = await runLoop(doneArgs({ plan: plan({ checks: bad }) }), happy({
    planner: { checks: [...doneChecks, { ...bad[2], command: 'npm run extra' }], notes: '' }, builder: never('builder'),
    tester: ctx => (ctx.prompt.includes('extra -x') ? testOut([unrunnableCheck('extra', 'usage', 'npm run extra -x')]) : echo(ctx)),
  }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(r.calls.filter(c => c.role === 'tester').map(c => Object.keys(commandsOf(c.prompt))), [['extra'], ['test', 'extra'], ['ui']])
})

test('a failing check that runs again after a reuse still closes the gate', async () => {
  let n = 0
  const r = await runLoop(doneArgs({ lastPass: { headSha: DONE, checks: [passedAt('test')] }, limits: { maxIterations: 1 } }), happy({
    planner: never('planner'), tester: () => { n++; return testOut([check('ui', 'failed', [{ id: 'x', message: '' }])]) }, judge: never('judge'), shipper: never('shipper'),
  }))
  assert.equal(n, 1)
  assert.equal(r.result.gatePassed, false)
  assert.ok(r.result.unresolved.some(u => /check ui failed: x/.test(u)))
})

test('new tasks get ids no earlier answer used, and an answer keeps to the checks while tasks are pending', async () => {
  const withAnswer = plan({ checks: doneChecks, tasks: [task('T1', ['src/a.js']), task('A1.1', ['src/b.js'])] })
  let pattern
  const again = await runLoop(doneArgs({ plan: withAnswer, completedTaskIds: ['T1', 'A1.1'], guidance: 'One more.' }), happy({
    planner: ({ opts }) => { pattern = opts.schema.properties.newTasks.items.properties.id.pattern; return answered([task('A2.1', ['src/c.js'])]) }, tester: echo,
  }))
  assert.equal(again.result.status, 'ready', again.result.detail)
  assert.ok(new RegExp(pattern).test('A2.1') && !new RegExp(pattern).test('A1.1') && !new RegExp(pattern).test('T1'))
  assert.deepEqual(labels(again).slice(0, 2), ['apply answer', 'build A2.1'])
  const bad = await runLoop(doneArgs({ guidance: 'x' }), happy({ planner: answered([task('A1.1', ['a'], ['T9'])]), builder: never('builder'), tester: never('tester') }))
  assert.equal(bad.result.terminationReason, 'invalid_plan')
  const pending = await runLoop(doneArgs({ completedTaskIds: [], guidance: 'x' }), happy({ planner: ({ opts }) => { assert.equal(opts.label, 'revise checks'); return { checks: doneChecks, notes: '' } }, tester: echo }))
  assert.deepEqual(labels(pending).slice(0, 2), ['revise checks', 'build T1'])
})

// ---------------------------------------------------------------------------
// A test pass in stages (issue #125)
// ---------------------------------------------------------------------------

const suiteOf = (...extra) => plan({ checks: [
  { name: 'ui a', command: 'npm run ui:a', kind: 'test', required: true, slow: true },
  { name: 'lint', command: 'npm run lint', kind: 'lint', required: true },
  { name: 'ui b', command: 'npm run ui:b', kind: 'test', required: true, slow: true },
  { name: 'app build', command: 'npm run app', kind: 'build', required: true, slow: true },
  ...extra,
] })
// Fails what `failing(name, pass)` names; the baseline always passes.
const failingWhen = failing => {
  const seen = {}
  return ({ prompt, opts }) => testOut(Object.entries(commandsOf(prompt)).map(([name, command]) => {
    if (/^baseline/.test(opts.label)) return { ...check(name), command }
    seen[name] = (seen[name] || 0) + 1
    return { ...(failing(name, seen[name]) ? check(name, 'failed', [{ id: `${name} ${seen[name]}`, message: '' }]) : check(name)), command }
  }))
}
const passes = r => r.calls.filter(c => c.role === 'tester' && !/^baseline/.test(c.label)).map(c => [c.label, Object.keys(commandsOf(c.prompt))])

test('slow checks run only after the fast checks and the builds passed, those that failed last first', async () => {
  const r = await runLoop(baseArgs(), happy({ planner: suiteOf(), tester: failingWhen((name, n) => (name === 'lint' && n === 1) || (name === 'ui b' && n < 3)) }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(passes(r), [
    ['test #1', ['lint', 'app build']],
    ['test #2', ['lint', 'app build']], ['test #2, slow checks', ['ui a', 'ui b']],
    ['test #3', ['lint', 'app build']], ['test #3, slow checks', ['ui b']],
    ['test #4', ['lint', 'app build']], ['test #4, slow checks', ['ui b']], ['test #4, slow checks', ['ui a']],
  ])
  assert.deepEqual(r.result.trace.filter(t => t.event === 'checks_deferred').map(t => [t.iteration, t.checks]), [[1, ['ui a', 'ui b']], [3, ['ui a']]])
  // The judge gets one pass with every check at the final HEAD.
  const evidence = r.calls.find(c => c.role === 'judge').prompt.split('## Verification evidence')[1].split('## Baseline')[0]
  for (const name of ['lint', 'app build', 'ui a', 'ui b']) assert.match(evidence, new RegExp(`"name": "${name}"`))
})

test('a pass with checks that were not run never opens the gate, and says which they are', async () => {
  const r = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ planner: suiteOf(), tester: failingWhen(name => name === 'lint'), reviewer: never('reviewer'), judge: never('judge'), shipper: never('shipper') }))
  assert.equal(r.result.gatePassed, false)
  assert.ok(r.result.unresolved.some(u => /not run, because the pass had already failed: ui a, ui b/.test(u)))
  assert.ok(r.result.summary.verification.includes('not run ui a: the pass had already failed'))
})

test('getting past the fast checks counts as progress, even when more fails after them', async () => {
  const three = [1, 2, 3].map(n => ({ id: `x${n}`, message: '' }))
  let pass = 0
  const tester = ({ prompt, opts }) => {
    const names = Object.keys(commandsOf(prompt))
    if (/^baseline/.test(opts.label)) return testOut(names.map(n => check(n)))
    if (names.includes('lint')) pass++
    return testOut(names.map(n => (n === 'lint' && pass === 1 ? check(n, 'failed', [{ id: 'l', message: '' }]) : n === 'ui a' && pass < 4 ? check(n, 'failed', three.slice(0, 5 - pass).map(f => ({ ...f, id: `${f.id} ${pass}` }))) : check(n))))
  }
  const r = await runLoop(baseArgs({ limits: { maxStalled: 1 } }), happy({ planner: suiteOf(), tester }))
  assert.equal(r.result.status, 'ready', `${r.result.terminationReason} ${r.result.detail}`)
})

test('pre-existing failures of a fast check do not hold the slow ones back, optional ones neither', async () => {
  const old = check('lint', 'failed', [{ id: 'old', message: '' }])
  const r = await runLoop(baseArgs(), happy({
    planner: suiteOf({ name: 'style', command: 'npm run style', kind: 'other', required: false }),
    tester: ({ prompt }) => testOut(Object.keys(commandsOf(prompt)).map(n => (n === 'lint' ? old : n === 'style' ? check(n, 'failed') : check(n)))),
  }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.equal(passes(r).length, 2)
})

test('a dirty tree after the fast checks holds the slow ones back', async () => {
  const r = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ planner: suiteOf(), tester: ctx => ({ ...echo(ctx), workingTreeClean: /^baseline/.test(ctx.opts.label) }), judge: never('judge') }))
  assert.equal(passes(r).length, 1)
  assert.equal(r.result.gatePassed, false)
})

test('a tester that reports checks of a later stage is not believed about them', async () => {
  const r = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({
    planner: suiteOf(), judge: never('judge'), shipper: never('shipper'),
    tester: ({ prompt, opts }) => (/slow checks/.test(opts.label) ? testOut([check('ui a', 'failed'), check('ui b')]) : testOut(['lint', 'app build', 'ui a', 'ui b'].map(n => check(n)))),
  }))
  assert.equal(r.result.gatePassed, false)
  assert.equal(r.result.summary.verification.length, 4)
})

test('slowChecks "always" runs every check in one pass, as before', async () => {
  const r = await runLoop(baseArgs({ slowChecks: 'always' }), happy({ planner: suiteOf(), tester: failingWhen((name, n) => name === 'lint' && n === 1) }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(passes(r), [['test #1', ['ui a', 'lint', 'ui b', 'app build']], ['test #2', ['ui a', 'lint', 'ui b', 'app build']]])
  const bad = await runLoop(baseArgs({ slowChecks: 'never' }), happy())
  assert.equal(bad.result.terminationReason, 'invalid_args')
})

test('an end-to-end probe measured quick runs with the fast checks; the failed slow checks of a resume come first', async () => {
  const quick = suiteOf({ name: 'probe', command: 'npm run probe', kind: 'e2e', required: true })
  const r = await runLoop(baseArgs({ spec: spec(), plan: quick, durations: [{ name: 'probe', seconds: 3, finished: true }], lastPass: { headSha: 'f'.repeat(40), checks: [{ name: 'ui b', command: 'npm run ui:b', exitCode: 1, status: 'failed' }] } }), happy({ planner: never('planner'), tester: echo }))
  assert.deepEqual(passes(r).map(p => p[1]), [['lint', 'app build', 'probe'], ['ui b'], ['ui a']])
})

test('the same failure twice is a repeated failure, whatever else was deferred the second time', async () => {
  const r = await runLoop(baseArgs(), happy({ planner: suiteOf(), tester: ({ prompt, opts }) => testOut(Object.keys(commandsOf(prompt)).map(n => (n === 'ui a' && !/^baseline/.test(opts.label) ? check(n, 'failed', [{ id: 'same', message: '' }]) : check(n)))) }))
  assert.equal(r.result.terminationReason, 'repeated_failure')
  assert.equal(r.result.iterations, 2)
})

test('a slow check that passed again no longer counts as the one that failed last', async () => {
  // Iteration 2 fixes ui b; the judge sends the work back once, so iteration 3 runs with nothing failing before it.
  const r = await runLoop(baseArgs(), happy({ planner: suiteOf(), tester: failingWhen((name, n) => name === 'ui b' && n === 1), judge: [verdict('FAIL', { requiredFixes: [{ title: 'more', details: 'x', files: [] }] }), verdict('PASS')] }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(passes(r).slice(-2).map(p => p[1]), [['lint', 'app build'], ['ui a', 'ui b']])
})

test('a tree a slow check left dirty closes the gate, and a resumed pass lists what it deferred', async () => {
  const dirty = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ planner: suiteOf(), tester: ctx => ({ ...echo(ctx), workingTreeClean: !/slow checks/.test(ctx.opts.label) }), judge: never('judge') }))
  assert.ok(dirty.result.unresolved.some(u => /uncommitted changes/.test(u)))
  const lost = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ planner: suiteOf(), tester: ctx => ({ ...echo(ctx), workingTreeClean: /slow checks|baseline/.test(ctx.opts.label) }), judge: never('judge') }))
  assert.equal(lost.result.gatePassed, false)
  const three = [...doneChecks, { name: 'extra', command: 'npm run extra', kind: 'other', required: true }]
  const r = await runLoop(doneArgs({ plan: plan({ checks: three }), lastPass: { headSha: DONE, checks: [passedAt('test')] }, limits: { maxIterations: 1 } }), happy({ planner: never('planner'), tester: testOut([check('extra', 'failed')]), judge: never('judge') }))
  assert.equal(r.result.terminationReason, 'max_iterations', r.result.detail)
  assert.deepEqual(r.result.summary.verification.map(v => v.split(/[,:]/)[0]), ['passed (exit 0) test', 'failed (exit 1) extra', 'not run ui'])
})

// Slow results after a commit that changed only documentation (issue #125, suggestion 2). The hook
// computes the answer (hook.test.mjs); here the responder gives it.
const sendBack = (n = 1) => Array.from({ length: n }, (_, i) => verdict('FAIL', { requiredFixes: [{ title: `fix the guide ${i}`, details: 'x', files: ['GUIDE.md'] }] })).concat(verdict('PASS'))

test('after a documentation commit the slow checks that passed are not run again; the fast ones are', async () => {
  const asked = []
  let n = 0
  const builder = ({ prompt }) => built([...prompt.matchAll(/"id": "([TF][\d.]+)"/g)].map(m => m[1]), sha(10 + n++))
  const r = await runLoop(baseArgs(), happy({ planner: suiteOf(), builder, tester: echo, judge: sendBack(2), onlyDocsSince: ({ since }) => { asked.push(since); return true } }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(passes(r).map(p => p[0]), ['test #1', 'test #1, slow checks', 'test #2', 'test #3'])
  const first = r.calls.find(c => c.label === 'test #1, slow checks').result.run
  assert.equal('onlyDocsSince' in first, false, 'asked only where it decides something')
  // The second reuse builds on the first, and still names the commit the checks really ran at.
  assert.equal(new Set(asked).size, 2)
  const judges = r.calls.filter(c => c.role === 'judge').map(c => c.prompt)
  assert.doesNotMatch(judges[0], /reusedFrom/)
  for (const j of judges.slice(1)) assert.match(j, new RegExp(`"name": "ui a"[\\s\\S]*?"reusedFrom": "${asked[0]}"[\\s\\S]*which the plugin computed from git`))
  assert.deepEqual(r.result.summary.testReused, ['ui a', 'ui b'].map(n => `${n}, from the pass at ${asked[1].slice(0, 8)}`))
  assert.deepEqual(r.result.trace.filter(t => t.event === 'slow_reused').map(t => t.checks), [['ui a', 'ui b'], ['ui a', 'ui b']])
})

test('code changes, a failed slow check, several repositories and "always" reuse nothing', async () => {
  const slowRuns = r => passes(r).filter(p => /slow/.test(p[0])).map(p => p[1])
  const code = await runLoop(baseArgs(), happy({ planner: suiteOf(), tester: echo, judge: sendBack() }))
  assert.deepEqual(slowRuns(code), [['ui a', 'ui b'], ['ui a', 'ui b']])
  // ui a passed and ui b failed: after a documentation commit only ui b runs.
  const failed = await runLoop(baseArgs(), happy({ planner: suiteOf(), tester: failingWhen((name, n) => name === 'ui b' && n === 1), onlyDocsSince: () => true }))
  assert.equal(failed.result.status, 'ready', failed.result.detail)
  assert.deepEqual(slowRuns(failed), [['ui a', 'ui b'], ['ui b']])
  const never2 = () => { throw new Error('not asked') }
  const all = await runLoop(baseArgs({ slowChecks: 'always' }), happy({ planner: suiteOf(), tester: echo, judge: sendBack(), onlyDocsSince: never2 }))
  assert.equal(all.result.status, 'ready', all.result.detail)
  const repos = [{ id: 'app', root: '/tmp/repo', primary: true, access: 'read-write', visibility: 'private' }, { id: 'docs', root: '/tmp/docs', primary: false, access: 'read-only', visibility: 'private' }]
  const withRepo = p => ({ ...p, tasks: p.tasks.map(t => ({ ...t, repo: 'app' })) })
  const multi = await runLoop(baseArgs({ repos }), happy({ planner: withRepo(suiteOf()), tester: echo, judge: sendBack(), onlyDocsSince: never2 }))
  assert.equal(multi.result.status, 'ready', multi.result.detail)
})

test('a pass that stopped at the fast checks keeps the earlier slow results; a revised command does not', async () => {
  const r = await runLoop(baseArgs(), happy({ planner: suiteOf(), tester: failingWhen((name, n) => name === 'lint' && n === 2), judge: sendBack(), onlyDocsSince: () => true }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(passes(r).map(p => p[0]), ['test #1', 'test #1, slow checks', 'test #2', 'test #3'])
  const other = plan({ checks: suiteOf().checks.map(c => (c.name === 'ui a' ? { ...c, command: 'npm run ui:a -- --new' } : c)) })
  const replanned = await runLoop(baseArgs(), happy({ planner: [suiteOf(), other], tester: echo, judge: [verdict('FAIL', { rootCause: 'architecture', requiredFixes: [] }), verdict('PASS')], onlyDocsSince: () => true }))
  assert.equal(replanned.result.status, 'ready', replanned.result.detail)
  assert.deepEqual(passes(replanned).at(-1)[1], ['ui a'])
})

test('a resume starts from the slow checks that passed before it', async () => {
  const lastPass = { headSha: 'd'.repeat(40), checks: [passedAt('test'), passedAt('ui')] }
  const r = await runLoop(doneArgs({ lastPass }), happy({ planner: never('planner'), builder: never('builder'), tester: echo, onlyDocsSince: ({ since }) => since === lastPass.headSha }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(passes(r).map(p => p[1]), [['test']])
})

test('slow checks that left the tree dirty are run again, even after a documentation commit', async () => {
  let n = 0
  const r = await runLoop(baseArgs(), happy({ planner: suiteOf(), onlyDocsSince: () => true, tester: ctx => ({ ...echo(ctx), workingTreeClean: !(/slow checks/.test(ctx.opts.label) && n++ === 0) }) }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(passes(r).map(p => p[0]), ['test #1', 'test #1, slow checks', 'test #2', 'test #2, slow checks'])
})

test('the workflow and the plugin mean the same by documentation', () => {
  // The workflow cannot import, so it has its own copy of lib.mjs onlyDocs.
  const pattern = file => /\/\\\.\(md[^\n]*?\/i\.test\(f\) && !\S+/.exec(readFileSync(new URL(file, import.meta.url), 'utf8'))[0]
  assert.equal(pattern('../plugin/workflows/loop.js'), pattern('../plugin/scripts/lib.mjs'))
})

// ---------------------------------------------------------------------------
// The slow checks once per iteration, after the review and the simplification (issue #125)
// ---------------------------------------------------------------------------

const quick = plan({ checks: [
  { name: 'ui', command: 'npm run ui', kind: 'test', required: true, slow: true },
  { name: 'lint', command: 'npm run lint', kind: 'lint', required: true },
] })
const steps = r => r.calls.filter(c => !['definer', 'planner', 'recorder', 'shipper'].includes(c.role) && !/^baseline/.test(c.label)).map(c => (c.role === 'tester' ? `${c.label} ${Object.keys(commandsOf(c.prompt))}` : c.label))
const simplified = { changed: true, commitSha: sha(5), filesChanged: ['src/sum.js'], rationale: 'tidy' }

test('the slow checks run once, after the review and the simplification, on the commit the judge sees', async () => {
  const r = await runLoop(baseArgs(), happy({ planner: quick, tester: echo, simplifier: simplified }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(steps(r), ['build T1', 'test #1 lint', 'review #1', 'simplify #1', 'test #1 lint', 'test #1, slow checks ui', 'judge #1'])
  const review = r.calls.find(c => c.role === 'reviewer').prompt
  assert.match(review, /These slow checks run after your review, on the commit the judge sees; that they have no result yet is not a finding: ui\./)
  // The judge sees every check of one pass, at the simplified HEAD.
  const evidence = r.calls.find(c => c.role === 'judge').prompt.split('## Verification evidence')[1].split('## Baseline')[0]
  assert.match(evidence, /"name": "ui"/)
  assert.match(evidence, /"name": "lint"/)
  assert.deepEqual(r.result.summary.verification.map(v => v.split(',')[0]), ['passed (exit 0) ui', 'passed (exit 0) lint'])
})

test('a review that sends the work back saves the slow checks for the fixed commit', async () => {
  const r = await runLoop(baseArgs(), happy({ planner: quick, tester: echo, reviewer: [reviewOut([finding('R1')]), reviewOut()] }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(steps(r), ['build T1', 'test #1 lint', 'review #1', 'build F1.1 #2', 'test #2 lint', 'review #2', 'simplify #2', 'test #2, slow checks ui', 'judge #2'])
  // Out of iterations there, the report says why they did not run.
  const one = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ planner: quick, tester: echo, reviewer: reviewOut([finding('R1')]), judge: never('judge') }))
  assert.equal(one.result.gatePassed, false)
  assert.ok(one.result.unresolved.some(u => /not run, because the review sent the work back first: ui/.test(u)), one.result.unresolved.join('\n'))
  assert.ok(one.result.summary.verification.includes('not run ui: the review sent the work back first'))
})

test('a slow check that fails after a kept simplification is a failure to fix, not a reason to revert', async () => {
  const r = await runLoop(baseArgs(), happy({ planner: quick, tester: failingWhen((name, n) => name === 'ui' && n === 1), simplifier: [simplified, noSimplify] }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.ok(!r.calls.some(c => /^revert/.test(c.label)))
  assert.deepEqual(r.result.trace.filter(t => t.event === 'slow_failed_after_simplify').map(t => [t.iteration, t.commitSha, t.failing]), [[1, sha(5), ['ui']]])
  assert.match(r.calls.find(c => c.label === 'build F1.1 #2').prompt, /ui/)
  // Without a simplification in that iteration, the trace names none.
  const plain = await runLoop(baseArgs(), happy({ planner: quick, tester: failingWhen((name, n) => name === 'ui' && n === 1) }))
  assert.equal(plain.result.status, 'ready', plain.result.detail)
  assert.ok(!plain.result.trace.some(t => t.event === 'slow_failed_after_simplify'))
  // A fast check that the simplification broke is still reverted at once.
  const broke = await runLoop(baseArgs(), happy({ planner: quick, tester: failingWhen((name, n) => name === 'lint' && n === 2), simplifier: simplified, builder: ({ opts }) => (/^revert/.test(opts.label) ? { reverted: true, headSha: sha(6), notes: '' } : built(['T1'])) }))
  assert.equal(broke.result.status, 'ready', broke.result.detail)
  assert.deepEqual(steps(broke).slice(3), ['simplify #1', 'test #1 lint', 'revert simplify #1', 'test #1 lint', 'test #1, slow checks ui', 'judge #1'])
})

test('a slow check that cannot run as written after the review is revised without a second review', async () => {
  const fixed = { checks: quick.checks.map(c => (c.name === 'ui' ? { ...c, command: 'npm run ui -- --ci' } : c)), notes: '' }
  const r = await runLoop(baseArgs(), happy({
    planner: [quick, fixed], simplifier: [noSimplify],
    tester: ctx => (/npm run ui"/.test(ctx.prompt) && !/^baseline/.test(ctx.opts.label) ? testOut([unrunnableCheck('ui', 'usage', 'npm run ui')]) : echo(ctx)),
  }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(steps(r), ['build T1', 'test #1 lint', 'review #1', 'simplify #1', 'test #1, slow checks ui', 'test #2 lint', 'test #2, slow checks ui', 'judge #2'])
})

test('stopping at the review instead of the fast checks counts as progress', async () => {
  // Iteration 1 stops at lint, iteration 2 at one finding: as many reasons, but further along.
  const r = await runLoop(baseArgs({ limits: { maxStalled: 1 } }), happy({ planner: quick, tester: failingWhen((name, n) => name === 'lint' && n === 1), reviewer: [reviewOut([finding('R1')]), reviewOut()] }))
  assert.equal(r.result.status, 'ready', `${r.result.terminationReason} ${r.result.detail}`)
})

test('"always", the light path and a resume with nothing to review keep the slow checks in the pass', async () => {
  const all = await runLoop(baseArgs({ slowChecks: 'always' }), happy({ planner: quick, tester: echo, simplifier: simplified }))
  assert.deepEqual(steps(all), ['build T1', 'test #1 ui,lint', 'review #1', 'simplify #1', 'test #1 ui,lint', 'judge #1'])
  const light = await runLoop(auto(), happy({ scoper: scoped({ plan: { ...quick, tasks: [task('T1', ['src/sum.js'], [], 'small')] } }), definer: never('definer'), planner: never('planner'), tester: echo }))
  assert.equal(light.result.path, 'light')
  assert.deepEqual(steps(light).filter(x => x !== 'scope'), ['build T1', 'test #1 lint', 'test #1, slow checks ui', 'review #1', 'judge #1'])
})

test('with no fast check to go first, the slow checks run before the review; a resume reusing the fast ones holds them', async () => {
  const slowOnly = plan({ checks: [{ name: 'ui', command: 'npm run ui', kind: 'test', required: true, slow: true }] })
  const r = await runLoop(baseArgs(), happy({ planner: slowOnly, tester: echo }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(steps(r), ['build T1', 'test #1, slow checks ui', 'review #1', 'simplify #1', 'judge #1'])
  // The fast check passed on this commit before: it is the evidence, and the slow one waits for the review.
  const lastPass = { headSha: DONE, checks: [passedAt('test')] }
  const resumed = await runLoop(doneArgs({ lastPass }), happy({ planner: never('planner'), builder: never('builder'), tester: echo }))
  assert.equal(resumed.result.status, 'ready', resumed.result.detail)
  assert.deepEqual(steps(resumed), ['review #1', 'test #1, slow checks ui', 'judge #1'])
})

// ---------------------------------------------------------------------------
// Checks that take the screen (issue #126)
// ---------------------------------------------------------------------------

const onScreen = plan({ checks: [
  { name: 'xcui', command: 'xcodebuild test -scheme UI', kind: 'e2e', required: true, usesScreen: true },
  { name: 'lint', command: 'npm run lint', kind: 'lint', required: true },
  { name: 'ui', command: 'npm run ui', kind: 'test', required: true, slow: true },
  { name: 'app', command: 'npm run app', kind: 'build', required: true, usesScreen: true },
] })
// The baseline runs without the screen checks' measurements; these mocks pass everything.
const asked = r => r.calls.filter(c => c.role === 'tester').map(c => `${c.label} ${Object.keys(commandsOf(c.prompt))}`)

test('checks that take the screen run last, together, after every other check', async () => {
  const r = await runLoop(baseArgs(), happy({ planner: onScreen, tester: echo }))
  assert.equal(r.result.status, 'ready', r.result.detail)
  assert.deepEqual(steps(r), ['build T1', 'test #1 lint', 'review #1', 'simplify #1', 'test #1, slow checks ui', 'test #1, slow checks xcui,app', 'judge #1'])
  // "always" keeps them apart too, in the one pass before the review.
  const all = await runLoop(baseArgs({ slowChecks: 'always' }), happy({ planner: onScreen, tester: echo }))
  assert.deepEqual(steps(all).slice(1, 3), ['test #1 lint,ui', 'test #1, slow checks xcui,app'])
  // A later milestone knows them.
  assert.deepEqual(r.result.requiredChecks.filter(c => c.usesScreen).map(c => c.name), ['xcui', 'app'])
})

test('with screenChecks "ask" the run stops before them, once everything else passed', async () => {
  const r = await runLoop(baseArgs({ screenChecks: 'ask', baseline: testOut(onScreen.checks.map(c => check(c.name))) }), happy({ planner: onScreen, tester: echo, judge: never('judge') }))
  assert.equal(r.result.status, 'stopped')
  assert.equal(r.result.terminationReason, 'screen_checks_waiting')
  assert.match(r.result.detail, /^Iteration 1 is ready to run checks that take the screen, keyboard and mouse: xcui; app\. Every check before them passed at /)
  assert.deepEqual(steps(r), ['build T1', 'test #1 lint', 'review #1', 'simplify #1', 'test #1, slow checks ui'])
  assert.match(r.result.nextSteps[0], /Run \/areteloop:resume when the machine is free/)
  assert.deepEqual(r.result.trace.filter(t => t.event === 'screen_checks_waiting').map(t => t.checks), [['xcui', 'app']])
  // The detail says how long they took last time.
  const timed = await runLoop(baseArgs({ screenChecks: 'ask', baseline: testOut(onScreen.checks.map(c => ({ ...check(c.name), durationSeconds: c.name === 'xcui' ? 600 : 5 }))) }), happy({ planner: onScreen, tester: echo, judge: never('judge') }))
  assert.match(timed.result.detail, /xcui, about 10 min last time; app, under a minute last time\./)
})

test('resuming is the go for one run of them; the next pass asks again', async () => {
  const r = await runLoop(baseArgs({ screenChecks: 'ask', screenGo: true, baseline: testOut(onScreen.checks.map(c => check(c.name))) }), happy({ planner: onScreen, tester: failingWhen((name, n) => name === 'xcui' && n === 1), judge: never('judge') }))
  assert.equal(r.result.terminationReason, 'screen_checks_waiting')
  assert.match(r.result.detail, /^Iteration 2 is ready/)
  assert.equal(asked(r).filter(x => /xcui/.test(x)).length, 1)
  // A baseline that needs them asks first, and a go spent there does not cover the pass after it.
  const atBaseline = await runLoop(baseArgs({ screenChecks: 'ask' }), happy({ planner: onScreen, tester: echo, builder: never('builder') }))
  assert.equal(atBaseline.result.terminationReason, 'screen_checks_waiting')
  assert.match(atBaseline.result.detail, /^The baseline is ready to run checks that take the screen, keyboard and mouse: xcui; app\.$/)
  assert.ok(!atBaseline.calls.some(c => c.role === 'tester'))
  const baselineGo = await runLoop(baseArgs({ screenChecks: 'ask', screenGo: true }), happy({ planner: onScreen, tester: echo, judge: never('judge') }))
  assert.equal(baselineGo.result.terminationReason, 'screen_checks_waiting')
  assert.match(baselineGo.result.detail, /^Iteration 1 is ready/)
})

test('/areteloop:test and the default "always" never ask', async () => {
  const always = await runLoop(baseArgs({ screenChecks: 'always' }), happy({ planner: onScreen, tester: echo }))
  assert.equal(always.result.status, 'ready', always.result.detail)
  const only = await runLoop(baseArgs({ phase: 'test', screenChecks: 'ask', spec: spec(), plan: onScreen }), happy({ tester: echo }))
  assert.notEqual(only.result.terminationReason, 'screen_checks_waiting')
  assert.ok(only.calls.some(c => c.role === 'tester' && /xcui/.test(c.prompt)))
  for (const bad of [{ screenChecks: 'later' }, { screenGo: 'yes' }]) {
    const r = await runLoop(baseArgs(bad), happy())
    assert.equal(r.result.terminationReason, 'invalid_args', JSON.stringify(bad))
  }
})

// ---------------------------------------------------------------------------
// Records within the schema size auto mode allows (#143)
// ---------------------------------------------------------------------------

const consts = opts => Object.fromEntries(Object.entries(opts.schema.properties).filter(([k]) => k !== 'run').map(([k, v]) => [k, v.const]))
// About 25 KB: quotes, line breaks, backslashes and characters outside the basic plane, as real reports have.
const longCriteria = Array.from({ length: 90 }, (_, i) => ({ id: `AC-${i + 1}`, description: `when "x${i}" \\ is given 🙂,\nit prints a line long enough to make the report as large as real ones are, or a bit larger than that, 그리고 한글도 있다`, verification: 'npm test', required: true }))
// Quotes take four characters each in the schema, twice what they take in the text that is cut.
longCriteria.push({ ...longCriteria[0], id: 'AC-91', description: '"'.repeat(3000) })
const longReport = over => happy({ definer: spec({ acceptanceCriteria: longCriteria }), judge: verdict('PASS', { criteria: longCriteria.map(c => ({ id: c.id, status: 'met', evidence: 'test' })) }), ...over })

test('a long report is recorded in pieces, each within the schema size auto mode allows, that make up the same report (#143)', async () => {
  // The harness refuses any schema over the limit, in every test.
  const { result, recorded, records } = await runLoop(baseArgs(), longReport())
  assert.equal(result.terminationReason, 'quality_gate_passed', result.detail)
  assert.equal(result.recorded, true)
  assert.ok(recorded.length > 5, `${recorded.length} pieces`)
  assert.deepEqual(recorded.map(r => r.label), recorded.map((_, i) => `record report ${i + 1}/${recorded.length}`))
  assert.ok(recorded.every(r => r.result.text.isWellFormed()), 'no character is cut in two')
  assert.equal(records.length, 1)
  assert.deepEqual(records[0].report.summary, result.summary)
  assert.ok(records[0].report.summary.acceptanceCriteria.some(c => c.includes('🙂,\n')))
})

test('a report with a piece that could not be recorded is not called recorded (#143)', async () => {
  const pieces = ({ opts }) => (opts.schema.properties.index.const === 2 ? null : consts(opts))
  const { result, recorded, logs } = await runLoop(baseArgs(), longReport({ recorder: pieces }))
  assert.equal(result.status, 'ready')
  assert.equal(result.recorded, false)
  assert.deepEqual(recorded.filter(r => !r.result).map(r => r.model), ['haiku', 'inherit'], 'only that piece is tried again')
  assert.ok(logs.some(l => /could not be recorded; pass the workflow result to `state\.mjs finish`/.test(l)))
})

test('both workflows record with the same code, which the hook\'s digest matches (#143)', () => {
  const body = f => /^function pieceSchema\([\s\S]*?^async function recordPieces\([\s\S]*?^}$/m.exec(readFileSync(new URL(`../plugin/workflows/${f}.js`, import.meta.url), 'utf8'))[0]
  assert.equal(body('loop'), body('milestones'))
})

// ---------------------------------------------------------------------------
// Changes nobody asked for (#142)
// ---------------------------------------------------------------------------

const pinned = { change: 'test/e2e.test.js: pins the clock', blocking: false, reason: 'harmless: the test failed at some times of day' }
const extraFlag = { change: 'src/cli.js: a --color flag', blocking: true, reason: 'new product behavior nobody asked for' }

test('a change nobody asked for that the judge lets stay does not close the gate, and the report lists it (#142)', async () => {
  const factory = { change: 'src/sum.js: a helper used once', blocking: false, reason: 'reads well' }
  const { result, calls } = await runLoop(baseArgs({ mode: 'pr' }), happy({ judge: verdict('PASS', { unrelatedChanges: [pinned], unjustifiedComplexity: [factory] }), shipper: shipped() }))
  assert.equal(result.status, 'ready', result.detail)
  assert.equal(result.iterations, 1)
  assert.ok(calls.some(c => c.role === 'shipper'), 'it ships')
  assert.equal(calls.filter(c => c.role === 'builder').length, 1, 'nothing is reverted')
  assert.deepEqual(result.unresolved, [])
  assert.deepEqual(result.summary.remarks, [
    'unrelated change: test/e2e.test.js: pins the clock (harmless: the test failed at some times of day)',
    'complexity: src/sum.js: a helper used once (reads well)',
  ])
})

test('an unrelated change or complexity the judge blocks closes the gate even on PASS, and only that is sent back (#142)', async () => {
  for (const [list, title, reason] of [['unrelatedChanges', 'Remove an unrelated change', 'unrelated change'], ['unjustifiedComplexity', 'Remove unjustified complexity', 'unjustified complexity']]) {
    const { result, calls } = await runLoop(baseArgs({ mode: 'pr' }), happy({ builder: [built(['T1']), built(['F1.1'], sha(3))], judge: [verdict('PASS', { [list]: [pinned, extraFlag] }), verdict('PASS')], shipper: shipped() }))
    assert.equal(result.status, 'ready', `${list}: ${result.detail}`)
    assert.equal(result.iterations, 2, list)
    const fix = calls.filter(c => c.role === 'builder')[1].prompt
    assert.match(fix, new RegExp(title))
    assert.match(fix, /a --color flag\\nWhy it must not stay: new product behavior nobody asked for/)
    assert.doesNotMatch(fix, /pins the clock/, list)
    const held = await runLoop(baseArgs({ mode: 'pr', limits: { maxIterations: 1 } }), happy({ judge: verdict('PASS', { [list]: [pinned, extraFlag] }), shipper: never('shipper') }))
    assert.equal(held.result.gatePassed, false, list)
    assert.deepEqual(held.result.unresolved, [`${reason}: src/cli.js: a --color flag`])
    assert.equal(held.result.summary.remarks.length, 1, 'only the change that may stay is a remark')
  }
})

test('a FAIL stays a FAIL when the judge blocks no unrelated change (#142)', async () => {
  const { result } = await runLoop(baseArgs({ limits: { maxIterations: 1 } }), happy({ judge: verdict('FAIL', { unrelatedChanges: [pinned] }), shipper: never('shipper') }))
  assert.equal(result.gatePassed, false)
  assert.ok(result.unresolved.includes('judge verdict FAIL'))
})

// ---------------------------------------------------------------------------
// What the project says about checking its work (#145)
// ---------------------------------------------------------------------------

test('the roles that observe or review are told to read the project\'s guides at the base commit, and no one else is (#145)', async () => {
  const projectGuides = { verify: ['.claude/skills/verify/SKILL.md'], review: ['REVIEW.md', 'api/REVIEW.md'] }
  const seen = calls => Object.fromEntries(calls.map(c => [c.role, [/\.claude\/skills\/verify\/SKILL\.md/.test(c.prompt), /REVIEW\.md, api\/REVIEW\.md/.test(c.prompt)]]))
  const { result, calls } = await runLoop(baseArgs({ projectGuides }), happy())
  assert.equal(result.status, 'ready', result.detail)
  const by = seen(calls)
  assert.deepEqual([by.definer, by.builder, by.judge], [[true, false], [true, false], [true, false]])
  assert.deepEqual(by.reviewer, [false, true])
  for (const role of ['planner', 'tester', 'simplifier', 'shipper']) assert.deepEqual(by[role], [false, false], role)
  for (const role of ['definer', 'builder', 'judge', 'reviewer']) assert.ok(calls.find(c => c.role === role).prompt.includes(`git show ${baseArgs().repo.baseSha}:<path>`), role)
  const light = await runLoop(baseArgs({ projectGuides, path: 'auto' }), happy({ scoper: { size: 'small', sizeReason: 'one function', spec: spec(), plan: plan() } }))
  assert.deepEqual(seen(light.calls).scoper, [true, false])
  // One kind alone brings in only its own section.
  const only = await runLoop(baseArgs({ projectGuides: { verify: [], review: ['REVIEW.md'] } }), happy())
  assert.ok(!only.calls.some(c => /How the project says to check its work/.test(c.prompt)))
  // Paths go into prompts next to a shell command, so nothing else is accepted.
  for (const bad of [{ verify: ['a b'], review: [] }, { verify: [] }, 'REVIEW.md', { verify: [], review: ['$(x)'] }]) {
    assert.equal((await runLoop(baseArgs({ projectGuides: bad }), happy())).result.terminationReason, 'invalid_args', JSON.stringify(bad))
  }
})
