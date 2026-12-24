import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runRoadmap, baseArgs, happy, plan, task, check, testOut, verdict, shipped, sha, countingBudget, spec } from './harness.mjs'
import { answersText } from '../plugin/scripts/state.mjs'

const never = role => () => { throw new Error(`${role} must not be called`) }

const noCheckpoint = { needed: false, showUser: '', question: '' }
const milestone = (id, dependsOn = [], over = {}) => ({
  id, title: `title ${id}`, goal: `goal ${id}`, scope: [`scope ${id}`], acceptanceOutline: [`done ${id}`], userOutcome: '', dependsOn,
  checksRiskiestAssumption: false, checkpoint: noCheckpoint, ...over,
})
const roadmapOut = (ids = ['M1', 'M2', 'M3'], over = {}) => ({
  summary: 'three steps',
  milestones: ids.map((id, i) => milestone(id, i ? [ids[i - 1]] : [])),
  questions: [],
  riskiestAssumption: { statement: '', why: '', cheapCheck: '' },
  qualityDependent: false,
  openEnded: false,
  problems: [],
  ...over,
})

function roadmapArgs(over = {}) {
  const a = baseArgs({ specPath: 'docs/SPEC.md', auto: true, ...over })
  delete a.requirement
  return a
}

// Each milestone plans its own check, so carried checks can be observed.
function milestoneResponders(over = {}) {
  return happy({
    roadmapper: roadmapOut(),
    planner: ({ prompt }) => {
      const id = /milestone (M\d)/.exec(prompt)[1]
      return plan({ tasks: [task('T1', [`src/${id}.js`])], checks: [{ name: `test-${id}`, command: `npm test -- ${id}`, kind: 'test', required: true }] })
    },
    tester: ({ prompt }) => {
      const names = [...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1])
      return testOut(names.map(n => check(n)))
    },
    ...over,
  })
}

test('every milestone passes its own gate, and only the last one ships', async () => {
  const { result, calls, workflows, records } = await runRoadmap(roadmapArgs(), milestoneResponders())
  assert.equal(result.status, 'ready')
  assert.equal(result.terminationReason, 'quality_gate_passed')
  assert.equal(result.gatePassed, true)
  // Issue #57: a local roadmap pushes nothing.
  assert.equal(result.shipped, false)
  assert.deepEqual(result.milestones, ['M1 passed: title M1', 'M2 passed: title M2', 'M3 passed: title M3'])
  assert.deepEqual(workflows.map(w => w.args.milestone.id), ['M1', 'M2', 'M3'])
  assert.deepEqual(workflows.map(w => w.args.milestone.last), [false, false, true])
  assert.equal(calls.filter(c => c.role === 'shipper').length, 1)
  assert.equal(calls.filter(c => c.role === 'judge').length, 3)
  // Each milestone result is recorded, then one final report.
  assert.deepEqual(records.map(r => r.run.phase), ['milestone', 'milestone', 'milestone', 'report'])
  // Each record says how parallel the milestone's plan was (#74).
  assert.deepEqual(records.slice(0, 3).map(r => r.result.shape), ['tasks 1, lanes 1', 'tasks 1, lanes 1', 'tasks 1, lanes 1'])
})

test('a roadmap that passed offers pr mode, except where it is refused', async () => {
  const usual = await runRoadmap(roadmapArgs(), milestoneResponders())
  assert.match(usual.result.nextSteps[0], /merge it yourself, or run \/areteloop:ship --mode pr\.$/)
  const runner = await runRoadmap(roadmapArgs({ noPullRequest: true }), milestoneResponders())
  assert.match(runner.result.nextSteps[0], /then merge it yourself\.$/)
})

test('without --auto the roadmap stops after splitting', async () => {
  const { result, roles } = await runRoadmap(roadmapArgs({ auto: false }), milestoneResponders({ definer: never('definer') }))
  assert.equal(result.status, 'planned')
  assert.equal(result.terminationReason, 'roadmap_only')
  assert.deepEqual(roles, ['roadmapper'])
  assert.deepEqual(result.summary.milestoneGoals, ['M1: goal M1', 'M2: goal M2', 'M3: goal M3'])
})

test('a failed milestone stops the roadmap: later milestones never run and nothing ships', async () => {
  let judged = 0
  const { result, workflows, roles } = await runRoadmap(roadmapArgs(), milestoneResponders({
    judge: () => (++judged === 2 ? verdict('BLOCKED', { rationale: 'needs a database' }) : verdict('PASS')),
    shipper: never('shipper'),
  }))
  assert.equal(result.status, 'stopped')
  assert.equal(result.terminationReason, 'milestone_failed')
  assert.match(result.detail, /Milestone M2 .*judge_blocked/)
  assert.deepEqual(workflows.map(w => w.args.milestone.id), ['M1', 'M2'])
  assert.deepEqual(result.milestones, ['M1 passed: title M1', 'M2 failed: title M2', 'M3 pending: title M3'])
  assert.ok(!roles.includes('shipper'))
})

test('earlier milestones\' required checks stay required in later milestones', async () => {
  const { workflows, calls } = await runRoadmap(roadmapArgs(), milestoneResponders())
  assert.deepEqual(workflows[0].args.carriedChecks, [])
  assert.deepEqual(workflows[1].args.carriedChecks.map(c => c.name), ['test-M1'])
  assert.deepEqual(workflows[2].args.carriedChecks.map(c => c.name), ['test-M1', 'test-M2'])
  const lastTest = calls.filter(c => c.role === 'tester').at(-1)
  for (const name of ['test-M1', 'test-M2', 'test-M3']) assert.match(lastTest.prompt, new RegExp(`"name": "${name}"`))
})

test('a carried check keeps the longest time it took, so later milestones give it enough time', async () => {
  // Issue #44: carried checks lost their limits and got 300 s, although they took 310 s in every milestone.
  const seconds = { 'test-M1': 310, 'test-M2': 20 }
  let pass = 0
  const { result, workflows, calls } = await runRoadmap(roadmapArgs(), milestoneResponders({
    tester: ({ prompt }) => {
      pass++
      const names = [...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1])
      return testOut(names.map(n => ({ ...check(n), durationSeconds: n === 'test-M1' && pass > 4 ? 290 : seconds[n] || 5 })))
    },
  }))
  assert.equal(result.status, 'ready')
  assert.deepEqual(workflows[1].args.carriedChecks, [{ name: 'test-M1', command: 'npm test -- M1', kind: 'test', required: true, durationSeconds: 310 }])
  // The longest run is kept when a later milestone measures it again, shorter.
  assert.equal(workflows[2].args.carriedChecks.find(c => c.name === 'test-M1').durationSeconds, 310)
  const m3 = calls.filter(c => c.role === 'tester').at(-1).prompt
  assert.match(m3, /"name": "test-M1"[\s\S]*?"timeoutSeconds": 620/)
})

test('--until stops the roadmap after the named milestone passes, before the next one starts', async () => {
  // Issue #47: the user watched events.jsonl to stop after M5, and M6's definer had already started.
  const { result, workflows } = await runRoadmap(roadmapArgs({ until: 'M2' }), milestoneResponders({ shipper: never('shipper') }))
  assert.equal(result.status, 'stopped')
  assert.equal(result.terminationReason, 'stopped_after_milestone')
  assert.deepEqual(workflows.map(w => w.args.milestone.id), ['M1', 'M2'])
  assert.deepEqual(result.milestones, ['M1 passed: title M1', 'M2 passed: title M2', 'M3 pending: title M3'])
  assert.match(result.detail, /1 milestone\(s\) are left/)
  assert.match(result.nextSteps.join(' '), /\/areteloop:resume builds|areteloop:resume to build/)
})

test('--until the last milestone finishes the roadmap as usual', async () => {
  const { result } = await runRoadmap(roadmapArgs({ until: 'M3' }), milestoneResponders())
  assert.equal(result.terminationReason, 'quality_gate_passed')
})

test('--until a milestone that already passed builds nothing', async () => {
  const { result, roles } = await runRoadmap(roadmapArgs({ roadmap: roadmapOut(), passedMilestones: [{ id: 'M1' }, { id: 'M2' }], until: 'M2' }), milestoneResponders({ roadmapper: never('roadmapper'), definer: never('definer') }))
  assert.equal(result.terminationReason, 'stopped_after_milestone')
  assert.match(result.detail, /M2 has already passed; nothing was built/)
  assert.deepEqual(roles, [])
})

test('--until a milestone the roadmap does not have stops before building anything', async () => {
  const { result, roles } = await runRoadmap(roadmapArgs({ until: 'M9' }), milestoneResponders({ definer: never('definer') }))
  assert.equal(result.terminationReason, 'unknown_milestone')
  assert.match(result.detail, /M1, M2, M3/)
  assert.deepEqual(roles, ['roadmapper'])
})

test('a stop requested while a milestone runs ends the roadmap at that milestone\'s record', async () => {
  // /areteloop:stop --after-milestone sets the request in run.json; the hook makes the milestone record carry it.
  const { result, workflows, recorded } = await runRoadmap(roadmapArgs(), milestoneResponders({
    stopAfterMilestone: ({ prompt }) => prompt.includes('"milestone":"M1"'),
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'stopped_after_milestone')
  assert.deepEqual(workflows.map(w => w.args.milestone.id), ['M1'])
  // Only the milestone record asks; every other recorder output has no such field.
  const asked = recorded.filter(r => 'stopAfterMilestone' in r.result.run).map(r => r.result.run.phase)
  assert.deepEqual(asked, ['milestone'])
  assert.match(recorded[0].prompt, /"stopAfterMilestone": false\}, unless the plugin tells you stopAfterMilestone must be true/)
})

test('a stop request is asked once and heard, however many pieces the milestone record has (#143)', async () => {
  // Real milestone records reach 19 KB: every required check with its command.
  const checks = Array.from({ length: 40 }, (_, i) => ({ name: `check ${i}`, command: `node --test --test-name-pattern="suite number ${i} with a long name" test/a-long-directory-name/file-${i}.test.js`, kind: 'test', required: true }))
  const { result, recorded, records } = await runRoadmap(roadmapArgs(), milestoneResponders({
    planner: plan({ checks }),
    tester: testOut(checks.map(c => ({ ...check(c.name), command: c.command }))),
    stopAfterMilestone: () => true,
    // Its last piece is lost; the answer in the first still counts.
    recorder: ({ opts }) => { const { id, index, count, text } = opts.schema.properties; return index.const > 0 && index.const === count.const - 1 ? null : { id: id.const, index: index.const, count: count.const, text: text.const } },
  }))
  assert.equal(result.terminationReason, 'stopped_after_milestone', result.detail)
  const m1 = recorded.filter(r => r.result && r.result.run.phase === 'milestone')
  assert.ok(m1.length > 1, `${m1.length} pieces`)
  assert.deepEqual(m1.map(r => 'stopAfterMilestone' in r.result.run), m1.map((_, i) => i === 0))
  assert.ok(!records.some(r => r.run.phase === 'milestone'), 'an incomplete record is no record')
})

test('a stop request at the last milestone or at a failed one changes nothing about the outcome', async () => {
  const last = await runRoadmap(roadmapArgs(), milestoneResponders({ stopAfterMilestone: () => true }))
  assert.equal(last.result.terminationReason, 'stopped_after_milestone', 'stops after M1')
  let judged = 0
  const failed = await runRoadmap(roadmapArgs(), milestoneResponders({
    judge: () => (++judged === 1 ? verdict('BLOCKED', { rationale: 'needs a database' }) : verdict('PASS')),
    stopAfterMilestone: () => true,
    shipper: never('shipper'),
  }))
  assert.equal(failed.result.terminationReason, 'milestone_failed')
  const atEnd = await runRoadmap(roadmapArgs({ until: 'M3' }), milestoneResponders({ stopAfterMilestone: ({ prompt }) => prompt.includes('"milestone":"M3"') }))
  assert.equal(atEnd.result.terminationReason, 'quality_gate_passed')
})

test('a later milestone that breaks an earlier one fails its gate', async () => {
  const { result } = await runRoadmap(roadmapArgs({ limits: { maxIterations: 1 } }), milestoneResponders({
    tester: ({ prompt }) => {
      const names = [...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1])
      const inM2 = /milestone M2/.test(prompt) && !/Baseline|baseline/.test(prompt)
      return testOut(names.map(n => (inM2 && n === 'test-M1' ? check(n, 'failed', [{ id: 'm1 broke', message: 'x' }]) : check(n))))
    },
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'milestone_failed')
  assert.match(result.detail, /M2/)
  assert.ok(result.unresolved.some(u => /test-M1/.test(u)))
})

test('invalid roadmaps are rejected before any milestone runs', async () => {
  const cases = [
    roadmapOut([]),
    roadmapOut(['M1', 'M1']),
    roadmapOut([], { milestones: [milestone('M1', ['M2']), milestone('M2')] }),
    // A riskiest assumption that the first milestone does not check.
    roadmapOut(['M1', 'M2'], { riskiestAssumption: { statement: 'generated videos are good enough to send', why: 'an earlier comparison found them worse', cheapCheck: 'generate three drafts' } }),
    roadmapOut(['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9']),
    roadmapOut(['../x']),
  ]
  for (const r of cases) {
    const { result, workflows } = await runRoadmap(roadmapArgs(), milestoneResponders({ roadmapper: r }))
    assert.equal(result.terminationReason, 'invalid_roadmap', JSON.stringify(r.milestones.map(m => m.id)))
    assert.equal(workflows.length, 0)
  }
})

test('the milestone limit is configurable', async () => {
  const { result } = await runRoadmap(roadmapArgs({ auto: false, limits: { maxMilestones: 2 } }), milestoneResponders())
  assert.equal(result.terminationReason, 'invalid_roadmap')
  assert.match(result.detail, /limit is 2/)
})

test('roadmap questions stop for clarification', async () => {
  const { result, workflows } = await runRoadmap(roadmapArgs(), milestoneResponders({ roadmapper: roadmapOut(['M1'], { questions: ['Which database?'] }) }))
  assert.equal(result.terminationReason, 'needs_clarification')
  assert.equal(workflows.length, 0)
})

test('resume skips passed milestones and continues the interrupted one from its evidence', async () => {
  const args = roadmapArgs({
    roadmap: roadmapOut(),
    passedMilestones: [{ id: 'M1', head: sha(4) }],
    carriedChecks: [{ name: 'test-M1', command: 'npm test -- M1', kind: 'test', required: true }],
    resumeMilestone: { id: 'M2', plan: plan({ tasks: [task('T1', ['src/M2.js'])], checks: [{ name: 'test-M2', command: 'npm test -- M2', kind: 'test', required: true }] }), completedTaskIds: ['T1'], iterationsUsed: 1 },
  })
  const { result, workflows, roles } = await runRoadmap(args, milestoneResponders({ roadmapper: never('roadmapper') }))
  assert.equal(result.status, 'ready')
  assert.deepEqual(workflows.map(w => w.args.milestone.id), ['M2', 'M3'])
  assert.deepEqual(workflows[0].args.completedTaskIds, ['T1'])
  assert.ok(!roles.includes('roadmapper'))
})

test('every agent output inside a milestone is stamped with its milestone', async () => {
  const { calls } = await runRoadmap(roadmapArgs(), milestoneResponders())
  for (const c of calls.filter(c => c.role !== 'roadmapper')) assert.match(c.result.run.milestone, /^M[123]$/, c.label)
})

test('the shipper sees the whole roadmap and pr mode opens one draft pull request', async () => {
  const { result, calls } = await runRoadmap(roadmapArgs({ mode: 'pr' }), milestoneResponders({ shipper: shipped({ status: 'shipped', prUrl: 'https://github.com/o/r/pull/9' }) }))
  assert.equal(result.status, 'shipped')
  assert.equal(result.shipped, true)
  const ship = calls.filter(c => c.role === 'shipper')
  assert.equal(ship.length, 1)
  assert.match(ship[0].prompt, /earlier milestones/)
  assert.match(ship[0].prompt, /title M1[\s\S]*title M2/)
})

test('a milestone without a run branch or on a dirty tree never starts', async () => {
  const a = roadmapArgs()
  a.repo.clean = false
  const { result, workflows } = await runRoadmap(a, milestoneResponders())
  assert.equal(result.terminationReason, 'dirty_worktree')
  assert.equal(workflows.length, 0)
})

test('a roadmap args reference the plugin hook did not expand stops with a clear reason', async () => {
  const { result, calls } = await runRoadmap({ areteloopArgs: { runId: '20261129-120000-ab12', attempt: 1 } }, milestoneResponders())
  assert.equal(result.terminationReason, 'invalid_args')
  assert.match(result.detail, /run context was not loaded/)
  assert.equal(calls.length, 0)
})

test('invalid roadmap args dispatch nothing', async () => {
  const otherRun = '/r/.git/areteloop/runs/20200101-000000-ffff/spec.md'
  for (const bad of [undefined, { mode: 'local' }, roadmapArgs({ specPath: '../outside.md' }), roadmapArgs({ specPath: '/etc/passwd' }), roadmapArgs({ specPath: otherRun }), roadmapArgs({ limits: { maxMilestones: 50 } })]) {
    const { result, calls } = await runRoadmap(bad, milestoneResponders())
    assert.equal(result.terminationReason, 'invalid_args')
    assert.equal(calls.length, 0)
  }
})

test('the run\'s own copy of an outside specification is accepted and named to the agents', async () => {
  const base = roadmapArgs({ auto: false })
  const copy = `/r/.git/areteloop/runs/${base.runId}/spec.md`
  const { result, calls } = await runRoadmap({ ...base, specPath: copy }, milestoneResponders())
  assert.equal(result.terminationReason, 'roadmap_only')
  assert.match(calls[0].prompt, new RegExp(`${copy}.*Read tool`))
})

// Invariant: the shipper runs only after the last milestone's PASS.
test('property: shipping happens only after every milestone passed', async () => {
  for (const failAt of [1, 2, 3, 0]) {
    let judged = 0
    const { calls } = await runRoadmap(roadmapArgs({ limits: { maxIterations: 1 } }), milestoneResponders({
      judge: () => (++judged === failAt ? verdict('FAIL') : verdict('PASS')),
    }))
    const shipAt = calls.findIndex(c => c.role === 'shipper')
    if (failAt) assert.equal(shipAt, -1, `failAt ${failAt}`)
    else {
      const judges = calls.slice(0, shipAt).filter(c => c.role === 'judge')
      assert.equal(judges.length, 3)
      assert.ok(judges.every(j => j.result.verdict === 'PASS'))
    }
  }
})

test('red baseline checks of later milestones are not mistaken for regressions', async () => {
  // The baseline of a new milestone fails its new checks; that must not count as pre-existing.
  const { result } = await runRoadmap(roadmapArgs(), milestoneResponders({
    tester: ({ prompt }) => {
      const names = [...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1])
      const baseline = /baseline/i.test(prompt.split('\n')[0]) || /record the baseline/.test(prompt)
      return testOut(names.map(n => (baseline && /M[23]/.test(n) ? check(n, 'failed', [], 1) : check(n))))
    },
  }))
  assert.equal(result.status, 'ready')
})

test('only project-level checks carry forward; a milestone\'s own probes do not', async () => {
  // Found in a real run: M1 added a probe asserting that M2's option was absent, and carrying it blocked M2.
  const { workflows, result } = await runRoadmap(roadmapArgs(), milestoneResponders({
    planner: ({ prompt }) => {
      const id = /milestone (M\d)/.exec(prompt)[1]
      return plan({
        tasks: [task('T1', [`src/${id}.js`])],
        checks: [
          { name: 'suite', command: 'npm test', kind: 'test', required: true },
          { name: `probe-${id}`, command: `node probe-${id}.js`, kind: 'e2e', required: true },
          { name: `scope-${id}`, command: `! grep -r -- --later src`, kind: 'other', required: true },
        ],
      })
    },
  }))
  assert.equal(result.status, 'ready')
  assert.deepEqual(workflows[1].args.carriedChecks.map(c => c.name), ['suite'])
  assert.deepEqual(workflows[2].args.carriedChecks.map(c => c.name), ['suite'])
  assert.match(workflows[1].args.requirement, /Do not add checks that assert later milestones/)
})

// ---------------------------------------------------------------------------
// Budget (issue #5)
// ---------------------------------------------------------------------------

test('with a limit, no agent is spent on budget checks: every agent reports withinBudget, and a roadmap within it runs to the end', async () => {
  // Issue #36: the recorder was spawned 15 times in one roadmap, mostly for budget checks.
  const { result, calls, recorded, records } = await runRoadmap(roadmapArgs({ limits: { maxMinutes: 120 } }), milestoneResponders())
  assert.equal(result.status, 'ready')
  // One record per milestone, and the final report.
  assert.deepEqual(records.map(r => r.run.phase), ['milestone', 'milestone', 'milestone', 'report'])
  assert.ok(calls.every(c => c.result.run.withinBudget === true), 'every working agent carries the answer')
  assert.ok(recorded.every(r => !('withinBudget' in r.result.run)), 'records do not')
  assert.match(calls[0].prompt, /"withinBudget": true\}, unless the plugin tells you withinBudget must be the other value/)
})

test('a work or total token limit alone asks every agent about the budget, and its stop names what it counts (#103)', async () => {
  for (const [limits, unit] of [[{ maxWorkTokens: 30000000 }, '30000000 work tokens'], [{ maxTotalTokens: 600000000 }, '600000000 total tokens']]) {
    const within = await runRoadmap(roadmapArgs({ limits }), milestoneResponders())
    assert.ok(within.calls.every(c => c.result.run.withinBudget === true), `every agent carries the answer with ${unit}`)
    const { result, workflows } = await runRoadmap(roadmapArgs({ limits }), milestoneResponders({ withinBudget: () => false }))
    assert.equal(result.terminationReason, 'budget_reached')
    assert.match(result.detail, new RegExp(`used its ${unit}`))
    assert.match(result.nextSteps[0], /--max-work-tokens or --max-total-tokens, whichever was reached/)
    assert.equal(workflows.length, 0)
  }
})

test('without limits no agent is asked about the budget', async () => {
  const { calls } = await runRoadmap(roadmapArgs(), milestoneResponders())
  assert.ok(calls.every(c => !('withinBudget' in c.result.run)))
  assert.doesNotMatch(calls[0].prompt, /withinBudget/)
})

test('a roadmap past its limit stops before the next milestone, keeps what passed, and ships nothing', async () => {
  // M1's judge, its last agent, reports that the time is used up.
  const withinBudget = ({ role, prompt }) => !(role === 'judge' && /milestone M1/.test(prompt))
  const { result, workflows, roles } = await runRoadmap(roadmapArgs({ limits: { maxMinutes: 60 } }), milestoneResponders({ withinBudget, shipper: never('shipper') }))
  assert.equal(result.status, 'stopped')
  assert.equal(result.terminationReason, 'budget_reached')
  assert.match(result.detail, /used its 60 minutes.*Stopped before milestone M2/)
  assert.deepEqual(workflows.map(w => w.args.milestone.id), ['M1'])
  assert.deepEqual(result.milestones, ['M1 passed: title M1', 'M2 pending: title M2', 'M3 pending: title M3'])
  assert.ok(!roles.includes('shipper'))
  assert.match(result.nextSteps[0], /resume/)
})

test('a roadmapper that reports the limit already used starts no milestone', async () => {
  const { result, workflows } = await runRoadmap(roadmapArgs({ limits: { maxTokens: 8000 } }), milestoneResponders({ withinBudget: () => false }))
  assert.equal(result.terminationReason, 'budget_reached')
  assert.match(result.detail, /8000 output tokens/)
  assert.equal(workflows.length, 0)
})

test('a milestone that reaches the limit between its iterations pauses the roadmap with budget_reached, not milestone_failed', async () => {
  let judged = 0
  const { result } = await runRoadmap(roadmapArgs({ limits: { maxMinutes: 60 } }), milestoneResponders({
    withinBudget: ({ role }) => role !== 'judge',
    judge: () => (++judged === 1 ? verdict('FAIL') : verdict('PASS')),
    shipper: never('shipper'),
  }))
  assert.equal(result.terminationReason, 'budget_reached')
  assert.match(result.detail, /Milestone M1 paused at the budget/)
})

test('each milestone records its tokens, agent calls and iterations, and the result lists them', async () => {
  const rm = await runRoadmap(roadmapArgs(), milestoneResponders(), { budget: countingBudget(10) })
  const { result } = rm
  const records = rm.records.filter(r => r.run.phase === 'milestone').map(r => r.result)
  assert.equal(records.length, 3)
  for (const r of records) {
    assert.ok(r.tokens > 0 && Number.isInteger(r.agentCalls) && r.agentCalls > 0 && r.iterations === 1, JSON.stringify(r))
    assert.ok(r.tokensSpent >= r.tokens)
  }
  assert.deepEqual(result.milestoneStats.map(s => s.id), ['M1', 'M2', 'M3'])
  assert.ok(result.tokensSpent > 0)
})

test('a roadmap that stops after listing its milestones gives an estimate only from recorded milestones', async () => {
  // An estimate from before 0.16.1 has only ranges.
  const withHistory = await runRoadmap(roadmapArgs({ auto: false, estimate: { milestones: 4, minutes: [10, 25], agents: [9, 14], tokens: [40000, 90000] } }), milestoneResponders())
  assert.match(withHistory.result.detail, /Estimate from the 4 most recent milestone\(s\) built in this repository: 10 to 25 minutes per milestone, 9 to 14 agent outputs each, 40000 to 90000 output tokens each; about 30 to 75 minutes for these 3\./)
  // Now the usual value comes first, with the middle half (#127).
  const usual = await runRoadmap(roadmapArgs({ auto: false, estimate: { milestones: 20, minutes: [15, 40], agents: [9, 14], tokens: [40000, 40000], median: { minutes: 22, agents: 11, tokens: 40000 }, spread: 'middle half' } }), milestoneResponders())
  assert.match(usual.result.detail, /Estimate from the 20 most recent milestone\(s\) built in this repository: usually 22 minutes \(middle half 15 to 40\) per milestone, usually 11 agent outputs \(middle half 9 to 14\) each, 40000 output tokens each; for these 3, usually 66 minutes \(middle half 45 to 120\)\./)
  // With fewer than 4 milestones the range is the full one, and is called a range.
  const few = await runRoadmap(roadmapArgs({ auto: false, estimate: { milestones: 3, minutes: [5, 40], median: { minutes: 9 }, spread: 'full range' } }), milestoneResponders())
  assert.match(few.result.detail, /: usually 9 minutes \(range 5 to 40\) per milestone; for these 3, usually 27 minutes \(range 15 to 120\)\./)
  const none = await runRoadmap(roadmapArgs({ auto: false }), milestoneResponders())
  assert.match(none.result.detail, /no earlier milestones in this repository to estimate/)
})

// ---------------------------------------------------------------------------
// Open-ended requests and user outcomes (issue #4)
// ---------------------------------------------------------------------------

const openRoadmap = () => roadmapOut(['M1', 'M2'], {
  openEnded: true,
  problems: [
    { id: 'P1', description: 'a new project opens with every start control greyed out', impact: 'every new user; looks hung', evidence: 'opened the editor on a new project' },
    { id: 'P2', description: 'the request form gives no confirmation', impact: 'visitors think it failed', evidence: 'submitted the form' },
  ],
})

test('an open-ended request stops at its list of problems even with --auto', async () => {
  const { result, roles } = await runRoadmap(roadmapArgs({ auto: true }), milestoneResponders({ roadmapper: openRoadmap(), definer: never('definer') }))
  assert.equal(result.terminationReason, 'roadmap_only')
  assert.match(result.detail, /open-ended.*2 problem\(s\) found and 2 milestone\(s\) proposed/)
  assert.deepEqual(result.summary.problems, ['P1: a new project opens with every start control greyed out (every new user; looks hung)', 'P2: the request form gives no confirmation (visitors think it failed)'])
  assert.match(result.nextSteps[0], /P1 and P3 only/)
  assert.deepEqual(roles, ['roadmapper'])
})

test('the user\'s choice on resume rebuilds the roadmap before anything is built, and is not passed on to builders', async () => {
  const chosen = roadmapOut(['M1'])
  let prompt = ''
  const { result, workflows } = await runRoadmap(roadmapArgs({ roadmap: openRoadmap(), guidance: 'P1 only' }), milestoneResponders({ roadmapper: ctx => { prompt = ctx.prompt; return chosen } }))
  assert.match(prompt, /The roadmap you proposed before[\s\S]*greyed out/)
  assert.match(prompt, /The user's answer to it[\s\S]*P1 only/)
  assert.equal(result.status, 'ready')
  assert.deepEqual(workflows.map(w => w.args.milestone.id), ['M1'])
  assert.equal(workflows[0].args.guidance, undefined)
})

test('resume without an answer builds an open-ended roadmap as proposed, and a started roadmap is never rebuilt', async () => {
  const asProposed = await runRoadmap(roadmapArgs({ roadmap: openRoadmap() }), milestoneResponders({ roadmapper: never('roadmapper') }))
  assert.equal(asProposed.result.status, 'ready')
  const started = await runRoadmap(roadmapArgs({ roadmap: openRoadmap(), guidance: 'use the other button colour', passedMilestones: [{ id: 'M1' }] }), milestoneResponders({ roadmapper: never('roadmapper') }))
  assert.equal(started.result.status, 'ready')
  assert.equal(started.workflows[0].args.guidance, 'use the other button colour')
})

test('a milestone\'s user outcome reaches its definer', async () => {
  const rm = roadmapOut(['M1'])
  rm.milestones[0].userOutcome = 'the start controls work on a new project'
  const { calls } = await runRoadmap(roadmapArgs(), milestoneResponders({ roadmapper: rm }))
  assert.match(calls.find(c => c.role === 'definer').prompt, /What a user will notice when it ships .*: the start controls work on a new project/)
})

test('a later milestone that plans an earlier milestone\'s command under another name runs it once, and the roadmap says so', async () => {
  // Issue #35: "Type check" and "Typecheck" both ran npm run typecheck in every tester pass.
  const testerPrompts = []
  const { result } = await runRoadmap(roadmapArgs(), milestoneResponders({
    roadmapper: roadmapOut(['M1', 'M2']),
    planner: ({ prompt }) => {
      const id = /milestone (M\d)/.exec(prompt)[1]
      return plan({ tasks: [task('T1', [`src/${id}.js`])], checks: [{ name: id === 'M1' ? 'Typecheck' : 'Type check', command: 'npm run typecheck', kind: 'typecheck', required: true }] })
    },
    tester: ({ prompt }) => {
      testerPrompts.push(prompt)
      const names = [...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1])
      return testOut(names.map(n => check(n)))
    },
  }))
  assert.equal(result.status, 'ready')
  for (const p of testerPrompts) assert.ok((p.match(/npm run typecheck/g) || []).length <= 1)
  assert.deepEqual(result.summary.mergedChecks, ['M2 Type check -> Typecheck'])
})

// ---------------------------------------------------------------------------
// The riskiest assumption first, and checkpoints (issue #32)
// ---------------------------------------------------------------------------

const risky = { statement: 'an automatically generated draft video is good enough to send', why: 'the project notes say this pipeline produced worse videos in an earlier comparison', cheapCheck: 'generate drafts for three real changelogs with the existing pipeline' }
const riskyRoadmap = () => roadmapOut(['M1', 'M2', 'M3'], {
  riskiestAssumption: risky,
  qualityDependent: true,
  milestones: [
    milestone('M1', [], { title: 'three real drafts', checksRiskiestAssumption: true, checkpoint: { needed: true, showUser: 'the drafts in out/drafts/ (npm run drafts:sample makes them)', question: 'Are these good enough to send to visitors?' } }),
    milestone('M2', ['M1']),
    milestone('M3', ['M2']),
  ],
})

test('a checkpoint milestone stops the roadmap after it passes, even with --auto, and says what to look at', async () => {
  const { result, workflows, roles } = await runRoadmap(roadmapArgs(), milestoneResponders({ roadmapper: riskyRoadmap(), shipper: never('shipper') }))
  assert.equal(result.status, 'stopped')
  assert.equal(result.terminationReason, 'needs_review')
  assert.deepEqual(workflows.map(w => w.args.milestone.id), ['M1'])
  assert.match(result.detail, /Milestone M1 passed its quality gate\. Before the remaining 2 milestone\(s\) are built, look at what it produced: the drafts in out\/drafts\/ .*Are these good enough to send to visitors\?/)
  assert.match(result.nextSteps[1], /resume with your answer to: Are these good enough/)
  assert.match(result.summary.riskiestAssumption, /good enough to send \(why uncertain: .*earlier comparison; checked first by: generate drafts/)
  assert.match(result.summary.qualityWarning, /tests cannot judge/)
  assert.deepEqual(result.summary.checkpoints, ['M1: Are these good enough to send to visitors?'])
  assert.ok(!roles.includes('shipper'))
})

test('a checkpoint on the last milestone stops before shipping, and resuming ships behind the gate again', async () => {
  // Issue #71: M5's checkpoint was skipped and the run went straight to ship.
  const lastCheckpoint = () => {
    const r = roadmapOut(['M1', 'M2'])
    r.milestones[1].checkpoint = { needed: true, showUser: 'the eight pictures in public/og/', question: 'Are they good enough to share?' }
    return r
  }
  const first = await runRoadmap(roadmapArgs(), milestoneResponders({ roadmapper: lastCheckpoint(), shipper: never('shipper') }))
  assert.equal(first.result.terminationReason, 'needs_review')
  assert.match(first.result.detail, /Milestone M2 passed its quality gate\. Before it ships, look at what it produced: the eight pictures/)
  assert.equal(first.workflows.at(-1).args.milestone.last, false, 'M2 ran without its ship step')
  assert.ok(!first.roles.includes('shipper'))

  // Resuming without an answer: every milestone passed, so the last one is verified again at HEAD and shipped.
  const resumed = await runRoadmap(roadmapArgs({
    roadmap: lastCheckpoint(), passedMilestones: [{ id: 'M1' }, { id: 'M2' }], afterCheckpoint: true,
    finalMilestone: { id: 'M2', spec: spec(), plan: plan({ checks: [{ name: 'test-M2', command: 'npm test -- M2', kind: 'test', required: true }] }) },
  }), milestoneResponders({ roadmapper: never('roadmapper'), definer: never('definer'), planner: never('planner'), builder: never('builder') }))
  assert.equal(resumed.result.terminationReason, 'quality_gate_passed')
  assert.deepEqual(resumed.workflows.map(w => [w.args.phase, w.args.milestone.id, w.args.milestone.last]), [['ship', 'M2', true]])
  assert.deepEqual(resumed.roles, ['tester', 'reviewer', 'judge', 'shipper'], 'the gate runs again before ship')

  // A judge that fails at HEAD keeps it from shipping.
  const blocked = await runRoadmap(roadmapArgs({
    roadmap: lastCheckpoint(), passedMilestones: [{ id: 'M1' }, { id: 'M2' }], afterCheckpoint: true,
    finalMilestone: { id: 'M2', spec: spec(), plan: plan() },
  }), milestoneResponders({ judge: verdict('FAIL'), shipper: never('shipper') }))
  assert.notEqual(blocked.result.terminationReason, 'quality_gate_passed')
  assert.ok(!blocked.roles.includes('shipper'))
})

test('the answer to a checkpoint replans only the milestones not built yet; resuming without one builds them as planned', async () => {
  const resumeArgs = over => roadmapArgs({ roadmap: riskyRoadmap(), passedMilestones: [{ id: 'M1' }], afterCheckpoint: true, ...over })
  // With an answer: the roadmapper replans M2 onward, keeping M1 first.
  let seen = ''
  const replanned = roadmapOut(['M1', 'M2b'], { milestones: [riskyRoadmap().milestones[0], milestone('M2b', ['M1'], { title: 'tune the prompt first' })] })
  const a = await runRoadmap(resumeArgs({ guidance: 'Too generic. Tune the prompt before building the queue.' }), milestoneResponders({ roadmapper: ({ prompt }) => { seen = prompt; return replanned } }))
  assert.equal(a.result.status, 'ready')
  assert.deepEqual(a.workflows.map(w => w.args.milestone.id), ['M2b'])
  assert.match(seen, /Already built: keep these milestones first, unchanged, with the same ids[\s\S]*"M1"/)
  assert.match(seen, /The user looked at the checkpoint's output and answered[\s\S]*Too generic/)
  // A replan that drops the milestone already built is rejected.
  const dropped = await runRoadmap(resumeArgs({ guidance: 'Start over.' }), milestoneResponders({ roadmapper: roadmapOut(['N1']) }))
  assert.equal(dropped.result.terminationReason, 'invalid_roadmap')
  assert.match(dropped.result.detail, /keep the milestones already built \(M1\) first/)
  // Without an answer: no new roadmap, and M1's checkpoint does not stop the run again.
  const b = await runRoadmap(resumeArgs({}), milestoneResponders({ roadmapper: never('roadmapper') }))
  assert.equal(b.result.status, 'ready')
  assert.deepEqual(b.workflows.map(w => w.args.milestone.id), ['M2', 'M3'])
})

test('a milestone whose HEAD is the previous milestone\'s tested commit reuses that test pass as its baseline', async () => {
  // Issue #73: 15 of 15 baselines after M1 re-ran checks M1's last test pass had just run on the same commit.
  const { result, calls, workflows } = await runRoadmap(roadmapArgs(), milestoneResponders({
    tester: ({ prompt }) => {
      const names = [...prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1])
      return testOut(names.map(n => check(n)), { headSha: sha(1) })
    },
  }))
  assert.equal(result.status, 'ready')
  assert.equal(workflows[1].args.priorTest.headSha, sha(1))
  const baselines = calls.filter(c => c.label === 'baseline')
  // M1 runs its baseline in full; M2 and M3 run only their own new check, as a first run.
  assert.equal(baselines.length, 3)
  for (const [i, b] of baselines.slice(1).entries()) {
    const names = [...b.prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1])
    assert.deepEqual(names, [`test-M${i + 2}`])
    assert.match(b.prompt, /on the unchanged code to record the baseline/)
  }
})

test('a milestone whose HEAD moved since the previous test pass runs its whole baseline', async () => {
  const { calls } = await runRoadmap(roadmapArgs(), milestoneResponders())
  const m2 = calls.filter(c => c.label === 'baseline')[1]
  assert.deepEqual([...m2.prompt.matchAll(/"name": "([^"]+)"/g)].map(m => m[1]).sort(), ['test-M1', 'test-M2'])
})

test('a milestone gets only the answers that still concern it, dated, oldest first (#113)', async () => {
  const answers = [
    { at: '2026-12-01T09:00:00.000Z', text: 'Use SQLite, not Postgres.' },
    { at: '2026-12-02T09:00:00.000Z', milestone: 'M1', text: 'Repair the M1 lint check with --fix.' },
    { at: '2026-12-03T09:00:00.000Z', milestone: 'M2', text: 'You may change a.js and b.js.' },
    { at: '2026-12-04T09:00:00.000Z', milestone: 'M2', text: 'This replaces the previous answer: leave b.js alone.' },
  ]
  let replanPrompt = ''
  const { result, workflows } = await runRoadmap(roadmapArgs({ roadmap: roadmapOut(), passedMilestones: [{ id: 'M1' }], answers }), milestoneResponders({ roadmapper: never('roadmapper') }))
  assert.equal(result.status, 'ready')
  const given = Object.fromEntries(workflows.map(w => [w.args.milestone.id, w.args.clarifications]))
  // M2 runs while its own answers concern it; M1 has passed, so its answer is in its code already.
  assert.equal(given.M2, answersText([answers[0], answers[2], answers[3]]))
  assert.doesNotMatch(given.M2, /Repair the M1 lint check/)
  assert.match(given.M2, /^Oldest first\. Where a later answer differs from an earlier one, follow the later one\.\n1\. 2026-12-01 09:00 UTC:\n   Use SQLite[\s\S]*\n2\. 2026-12-03 09:00 UTC, resuming milestone M2:\n   You may change[\s\S]*\n3\. 2026-12-04 09:00 UTC, resuming milestone M2:\n   This replaces/)
  // Once M2 has passed, M3 gets only the answer given before any milestone: one answer, its own text.
  assert.equal(given.M3, 'Use SQLite, not Postgres.')
  // A replan sees every answer.
  await runRoadmap(roadmapArgs({ roadmap: roadmapOut(), passedMilestones: [{ id: 'M1' }], afterCheckpoint: true, guidance: 'Replan.', answers }), milestoneResponders({ roadmapper: ({ prompt }) => { replanPrompt = prompt; return roadmapOut() } }))
  for (const a of answers) assert.ok(replanPrompt.includes(a.text), a.text)
  // A milestone with no answer for it gets none.
  const none = await runRoadmap(roadmapArgs({ roadmap: roadmapOut(), passedMilestones: [{ id: 'M1' }], answers: [answers[1]] }), milestoneResponders({ roadmapper: never('roadmapper') }))
  assert.deepEqual(none.workflows.map(w => w.args.clarifications), [undefined, undefined])
  // Shipping a finished roadmap verifies its last milestone again: that passed milestone keeps its own answers.
  const ship = await runRoadmap(roadmapArgs({
    roadmap: roadmapOut(['M1', 'M2']), passedMilestones: [{ id: 'M1' }, { id: 'M2' }], answers: [answers[1], answers[2]],
    finalMilestone: { id: 'M2', spec: spec(), plan: plan({ checks: [{ name: 'test-M2', command: 'npm test -- M2', kind: 'test', required: true }] }) },
  }), milestoneResponders({ roadmapper: never('roadmapper') }))
  assert.deepEqual(ship.workflows.map(w => [w.args.phase, w.args.clarifications]), [['ship', 'You may change a.js and b.js.']])
  // Malformed answers are refused.
  for (const bad of ['text', [{ text: 1 }], [{ text: 'x', milestone: '../x' }], [{ text: 'x', at: 5 }]]) {
    const r = await runRoadmap(roadmapArgs({ answers: bad }), milestoneResponders())
    assert.equal(r.result.terminationReason, 'invalid_args', JSON.stringify(bad))
  }
})

// ---------------------------------------------------------------------------
// A carried check whose command is corrected (issue #123)
// ---------------------------------------------------------------------------

const APP_OLD = 'build-tool build'
const APP_NEW = 'build-tool --trust-plugins build'
const appBuild = command => ({ name: 'app build', command, kind: 'build', required: true })
// From M2 on, the tool rejects the old command.
function correctedResponders(over = {}) {
  let id = ''
  return milestoneResponders({
    planner: ({ prompt, opts }) => {
      if (opts.label === 'revise checks') return { checks: [appBuild(APP_NEW)], notes: 'the plugin must be trusted' }
      id = /milestone (M\d)/.exec(prompt)[1]
      return plan({ tasks: [task('T1', [`src/${id}.js`])], checks: id === 'M1' ? [appBuild(APP_OLD)] : [{ name: `test-${id}`, command: `npm test -- ${id}`, kind: 'test', required: true }] })
    },
    tester: ({ prompt }) => testOut([...prompt.matchAll(/"name": "([^"]+)",\s*"command": "([^"]+)"/g)].map(([, name, command]) => (command === APP_OLD && id !== 'M1'
      ? { ...check(name, 'error', [], 64), command, errorKind: 'usage', outputExcerpt: 'plugin must be trusted' }
      : { ...check(name), command }))),
    ...over,
  })
}

test('a revised command replaces the carried one, in this milestone and the ones after it', async () => {
  const { result, workflows, calls, records, logs } = await runRoadmap(roadmapArgs(), correctedResponders())
  assert.equal(result.status, 'ready', result.detail)
  assert.equal(calls.filter(c => c.label === 'revise checks').length, 1, 'corrected once, not in every milestone')
  assert.equal(workflows[1].args.carriedChecks.find(c => c.name === 'app build').command, APP_OLD)
  assert.equal(workflows[2].args.carriedChecks.find(c => c.name === 'app build').command, APP_NEW)
  assert.match(calls.filter(c => c.role === 'tester').at(-1).prompt, /--trust-plugins/)
  // The change is never silent: the log, M2's judge, its record and the report name both commands.
  assert.ok(logs.some(l => l.includes(APP_OLD) && l.includes(APP_NEW)))
  const judges = calls.filter(c => c.role === 'judge').map(c => c.prompt)
  assert.doesNotMatch(judges[0], /changed the command/)
  assert.match(judges[1], /changed the command[\s\S]*"build-tool build"[\s\S]*"build-tool --trust-plugins build"/)
  assert.doesNotMatch(judges[2], /changed the command/)
  const m2 = records.find(r => r.result && r.result.milestone === 'M2').result
  assert.deepEqual(m2.checkChanges, [{ name: 'app build', from: APP_OLD, to: APP_NEW }])
  assert.deepEqual(result.summary.changedChecks, [`M2 app build: \`${APP_OLD}\` -> \`${APP_NEW}\``])
})

test('a milestone resumed after a revision gets the corrected command, not the carried one', async () => {
  const { workflows, calls } = await runRoadmap(roadmapArgs({
    roadmap: roadmapOut(['M1', 'M2', 'M3']), passedMilestones: [{ id: 'M1' }], carriedChecks: [{ ...appBuild(APP_OLD), covers: ['app', 'lib'] }],
    resumeMilestone: { id: 'M2', spec: spec(), plan: plan({ checks: [appBuild(APP_NEW)] }), checksRevised: true },
  }), correctedResponders())
  assert.equal(workflows[0].args.checksRevised, true)
  assert.match(calls.find(c => c.role === 'tester').prompt, /--trust-plugins/)
  assert.deepEqual(workflows[1].args.carriedChecks.find(c => c.name === 'app build'), appBuild(APP_NEW))
})

test('a resumed milestone gets its last pass and the judge\'s last fixes (#124)', async () => {
  const lastPass = { headSha: 'e'.repeat(40), checks: [] }
  const priorFixes = [{ title: 'Trim', details: '', files: [] }]
  const { workflows } = await runRoadmap(roadmapArgs({
    roadmap: roadmapOut(['M1', 'M2']), passedMilestones: [], resumeMilestone: { id: 'M1', spec: spec(), plan: plan(), lastPass, priorFixes },
  }), milestoneResponders())
  assert.deepEqual([workflows[0].args.lastPass, workflows[0].args.priorFixes], [lastPass, priorFixes])
  assert.equal(workflows[1].args.lastPass, undefined)
})

test('every milestone gets the slowChecks setting (#125)', async () => {
  const { workflows } = await runRoadmap(roadmapArgs({ slowChecks: 'always' }), milestoneResponders())
  assert.deepEqual(workflows.map(w => w.args.slowChecks), ['always', 'always', 'always'])
})

test('a milestone that stops before checks that take the screen pauses the roadmap; the go is for that milestone only (#126)', async () => {
  const screenPlan = id => plan({ tasks: [task('T1', [`src/${id}.js`])], checks: [{ name: `ui-${id}`, command: `npm run ui -- ${id}`, kind: 'test', required: true, usesScreen: true }] })
  const { result, workflows } = await runRoadmap(roadmapArgs({ screenChecks: 'ask', baseline: testOut([]) }), milestoneResponders({
    planner: ({ prompt }) => screenPlan(/milestone (M\d)/.exec(prompt)[1]),
  }))
  assert.equal(result.terminationReason, 'screen_checks_waiting')
  assert.match(result.detail, /^Milestone M1 paused before checks that take the screen\./)
  assert.deepEqual(workflows.map(w => w.args.screenChecks), ['ask'])
  assert.match(result.nextSteps[0], /Run \/areteloop:resume when the machine is free/)
  const resumed = await runRoadmap(roadmapArgs({
    screenChecks: 'ask', screenGo: true, roadmap: roadmapOut(['M1', 'M2']), passedMilestones: [], resumeMilestone: { id: 'M1', spec: spec(), plan: screenPlan('M1'), baseline: testOut([check('ui-M1')]) },
  }), milestoneResponders({ planner: ({ prompt }) => screenPlan(/milestone (M\d)/.exec(prompt)[1]) }))
  assert.deepEqual(resumed.workflows.map(w => w.args.screenGo), [true, undefined])
  assert.equal(resumed.result.terminationReason, 'screen_checks_waiting')
  assert.match(resumed.result.detail, /^Milestone M2 paused/)
  // Later milestones know which carried checks take the screen.
  assert.deepEqual(resumed.workflows[1].args.carriedChecks.map(c => [c.name, c.usesScreen]), [['ui-M1', true]])
})

test('what the judge let stay in any milestone is in the roadmap\'s report, with its milestone (#142)', async () => {
  let n = 0
  const judge = () => verdict('PASS', { unrelatedChanges: ++n === 1 ? [{ change: 'a free port in test/server.js', blocking: false, reason: 'useful' }] : [] })
  const { result } = await runRoadmap(roadmapArgs(), milestoneResponders({ judge }))
  assert.equal(result.status, 'ready', result.detail)
  assert.deepEqual(result.summary.remarks, ['M1 unrelated change: a free port in test/server.js (useful)'])
})

test('every milestone, and shipping a finished roadmap, gets the project\'s guides (#145)', async () => {
  const projectGuides = { verify: ['.claude/skills/verify/SKILL.md'], review: [] }
  const { workflows } = await runRoadmap(roadmapArgs({ projectGuides }), milestoneResponders())
  assert.deepEqual(workflows.map(w => w.args.projectGuides), [projectGuides, projectGuides, projectGuides])
  const last = await runRoadmap(roadmapArgs({
    projectGuides, roadmap: roadmapOut(['M1', 'M2']), passedMilestones: [{ id: 'M1' }, { id: 'M2' }], afterCheckpoint: true, finalMilestone: { id: 'M2', spec: spec(), plan: plan() },
  }), milestoneResponders())
  assert.deepEqual(last.workflows.map(w => [w.args.phase, w.args.projectGuides]), [['ship', projectGuides]])
})
