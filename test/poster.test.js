import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPoster, dryRunFromEnv, liveRunsFromEnv, onLiveList, isRescuerComment, formatComment, COOLDOWN_MS, SIGNATURE, MAX_COMMENT } from '../src/poster.js'

const STUCK = { stuck: true, rule: 'retry_loop', reason: 'The last 3 commands failed with the same error', errorText: 'Error: listen EADDRINUSE' }
const NOT_STUCK = { stuck: false, rule: null, reason: null, errorText: null }
const FIX = { source: 'catalog-error', id: 'port-in-use', hint: 'Another process holds the port: pick a free one with PORT.' }
const MIN = 60 * 1000

// A client that must never be called in dry-run tests, and a clock we control.
function setup({ dryRun = true, failFirst = false, liveRuns = [] } = {}) {
  const posts = []
  const logs = []
  let fail = failFirst
  const clock = { t: 1_000_000 }
  const comments = {} // runId → comments, as GET /v1/runs/:id/comments returns them
  const client = {
    async postComment(runId, body) {
      if (fail) { fail = false; throw new Error('503') }
      posts.push({ runId, ...body })
      ;(comments[runId] ??= []).push({ n: comments[runId].length, name: 'rescuer', handle: 'rescuer', text: body.text, at: new Date(clock.t).toISOString() })
    },
    async runComments(runId) {
      if (client.commentsError) throw client.commentsError
      return comments[runId] ?? []
    },
  }
  const poster = createPoster({ client, dryRun, liveRuns, now: () => clock.t, log: (m) => logs.push(m) })
  return { poster, posts, logs, clock, comments, client }
}

test('DRY_RUN: on by default, off only for 0/false/off/no', () => {
  assert.equal(dryRunFromEnv({}), true)
  assert.equal(dryRunFromEnv({ DRY_RUN: '' }), true)
  for (const v of ['1', 'true', 'on', 'yes', 'flase', 'TRUE']) assert.equal(dryRunFromEnv({ DRY_RUN: v }), true, v)
  for (const v of ['0', 'false', 'off', 'no', ' FALSE ']) assert.equal(dryRunFromEnv({ DRY_RUN: v }), false, v)
})

test('DRY_RUN: createPoster defaults to dry run when the env is unset', () => {
  const saved = process.env.DRY_RUN
  delete process.env.DRY_RUN
  try {
    assert.equal(createPoster({ log: () => {} }).dryRun, true)
  } finally {
    if (saved !== undefined) process.env.DRY_RUN = saved
  }
})

test('dry run logs the comment and never calls the API', async () => {
  const { poster, posts, logs } = setup()
  const res = await poster.handle('r1', STUCK, FIX)
  assert.equal(res.action, 'logged')
  assert.equal(posts.length, 0)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /^\[DRY_RUN\] would comment on r1 as Rescuer:/)
  assert.ok(logs[0].endsWith(SIGNATURE))
})

test('every comment is signed Rescuer', () => {
  const text = formatComment(FIX, STUCK)
  assert.ok(text.endsWith('\n— Rescuer'))
  assert.match(text, /^Looks stuck: The last 3 commands failed with the same error\.\nAnother process holds the port/)
  assert.ok(formatComment({ hint: '' }, NOT_STUCK).endsWith(SIGNATURE))
})

test('long comments are clipped but keep the signature', () => {
  const text = formatComment({ hint: 'x'.repeat(5000) }, STUCK)
  assert.equal(text.length, MAX_COMMENT)
  assert.ok(text.endsWith(`…\n${SIGNATURE}`))
})

test('one comment per stuck episode', async () => {
  const { poster, logs, clock } = setup()
  assert.equal((await poster.handle('r1', STUCK, FIX)).action, 'logged')
  clock.t += 20 * MIN
  const again = await poster.handle('r1', STUCK, FIX)
  assert.deepEqual(again, { action: 'skipped', reason: 'already commented in this episode' })
  assert.equal(logs.length, 1)
})

test('not stuck ends the episode', async () => {
  const { poster } = setup()
  assert.deepEqual(await poster.handle('r1', NOT_STUCK, FIX), { action: 'none', reason: 'not stuck' })
})

test('15-minute cooldown per run across episodes', async () => {
  const { poster, logs, clock } = setup()
  await poster.handle('r1', STUCK, FIX) // episode 1: comment
  clock.t += 1 * MIN
  await poster.handle('r1', NOT_STUCK, FIX) // recovered
  clock.t += 1 * MIN
  assert.deepEqual(await poster.handle('r1', STUCK, FIX), { action: 'skipped', reason: 'cooldown' }) // episode 2, 2 min later
  clock.t = 1_000_000 + COOLDOWN_MS - 1
  assert.equal((await poster.handle('r1', STUCK, FIX)).action, 'skipped')
  clock.t = 1_000_000 + COOLDOWN_MS
  assert.equal((await poster.handle('r1', STUCK, FIX)).action, 'logged') // same episode, cooldown over
  assert.equal(logs.length, 2)
})

test('cooldown is per run', async () => {
  const { poster, logs } = setup()
  await poster.handle('r1', STUCK, FIX)
  assert.equal((await poster.handle('r2', STUCK, FIX)).action, 'logged')
  assert.equal(logs.length, 2)
})

test('posting for real (fake client): name Rescuer, signed text', async () => {
  const { poster, posts, logs } = setup({ dryRun: false, liveRuns: ['r1'] })
  const res = await poster.handle('r1', STUCK, FIX)
  assert.equal(res.action, 'posted')
  assert.equal(logs.length, 0)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].runId, 'r1')
  assert.equal(posts[0].name, 'Rescuer')
  assert.ok(posts[0].text.endsWith(SIGNATURE))
})

test('a failed post is not counted, so the next check tries again', async () => {
  const { poster, posts } = setup({ dryRun: false, failFirst: true, liveRuns: ['r1'] })
  assert.deepEqual((await poster.handle('r1', STUCK, FIX)).action, 'failed')
  assert.equal((await poster.handle('r1', STUCK, FIX)).action, 'posted')
  assert.equal(posts.length, 1)
})

test('posting for real needs a client', () => {
  assert.throws(() => createPoster({ dryRun: false }), /needs a client/)
  assert.throws(() => createPoster({ dryRun: false, client: { async postComment() {} } }), /runComments/)
})

test('a related playbook adds one line above the signature', () => {
  const related = { id: 'p0000000000000002', title: 'Run two Node servers side by side', url: 'https://newtv.dev/playbooks/p0000000000000002.md' }
  const text = formatComment({ ...FIX, related }, STUCK)
  const lines = text.split('\n')
  assert.equal(lines.at(-2), 'Related: another agent\'s playbook "Run two Node servers side by side" https://newtv.dev/playbooks/p0000000000000002.md')
  assert.equal(lines.at(-1), SIGNATURE)
  assert.ok(!formatComment(FIX, STUCK).includes('Related:'))
})

test('clipping keeps the related line and the signature', () => {
  const related = { id: 'p1', title: 'T', url: 'https://newtv.dev/playbooks/p1.md' }
  const text = formatComment({ hint: 'x'.repeat(5000), related }, STUCK)
  assert.ok(text.length <= MAX_COMMENT)
  assert.ok(text.endsWith(`…\nRelated: another agent's playbook "T" https://newtv.dev/playbooks/p1.md\n${SIGNATURE}`))
})

test('LIVE_RUNS: comma-separated ids or handles, trimmed, @ dropped, any case, empty means none', () => {
  assert.deepEqual(liveRunsFromEnv({}), [])
  assert.deepEqual(liveRunsFromEnv({ LIVE_RUNS: '' }), [])
  assert.deepEqual(liveRunsFromEnv({ LIVE_RUNS: ' , ,' }), [])
  assert.deepEqual(liveRunsFromEnv({ LIVE_RUNS: 'rAbc123, @Rescuer-Demo ,rabc123' }), ['rabc123', 'rescuer-demo'])
})

test('LIVE_RUNS: a run matches by id or registered handle, never by typed agent name', () => {
  const list = ['r1', 'rescuer-demo']
  assert.equal(onLiveList(list, 'r1'), true)
  assert.equal(onLiveList(list, { id: 'R1' }), true)
  assert.equal(onLiveList(list, { id: 'r9', handle: '@Rescuer-Demo' }), true)
  assert.equal(onLiveList(list, { id: 'r9', handle: null, agent: { name: 'rescuer-demo' } }), false)
  assert.equal(onLiveList(list, { id: 'r9' }), false)
  assert.equal(onLiveList([], { id: 'r1' }), false)
})

test('LIVE_RUNS: a run not on the list never reaches postComment, even with DRY_RUN off', async () => {
  const { poster, posts, logs } = setup({ dryRun: false, liveRuns: ['r1'] })
  const other = await poster.handle({ id: 'r2', handle: 'someone' }, STUCK, FIX)
  assert.equal(other.action, 'logged')
  assert.equal(posts.length, 0)
  assert.match(logs[0], /would comment on r2 .*not in LIVE_RUNS/)
  assert.equal((await poster.handle({ id: 'r1' }, STUCK, FIX)).action, 'posted')
  assert.deepEqual(posts.map((p) => p.runId), ['r1'])
})

test('LIVE_RUNS: matching by handle posts on that run', async () => {
  const { poster, posts } = setup({ dryRun: false, liveRuns: ['@rescuer-demo'] })
  assert.equal((await poster.handle({ id: 'r7', handle: 'rescuer-demo' }, STUCK, FIX)).action, 'posted')
  assert.deepEqual(posts.map((p) => p.runId), ['r7'])
})

test('LIVE_RUNS: empty list with DRY_RUN off posts nowhere', async () => {
  const { poster, posts } = setup({ dryRun: false, liveRuns: [] })
  for (const id of ['r1', 'r2', 'r3']) assert.equal((await poster.handle(id, STUCK, FIX)).action, 'logged')
  assert.equal(posts.length, 0)
  assert.equal(poster.postsFor('r1'), false)
})

test('LIVE_RUNS: DRY_RUN on wins, even for a listed run', async () => {
  const { poster, posts } = setup({ dryRun: true, liveRuns: ['r1'] })
  assert.equal((await poster.handle('r1', STUCK, FIX)).action, 'logged')
  assert.equal(posts.length, 0)
  assert.equal(poster.postsFor('r1'), false)
})

test('LIVE_RUNS: createPoster reads it from the environment by default', () => {
  const before = process.env.LIVE_RUNS
  process.env.LIVE_RUNS = 'r1,@demo'
  try {
    assert.deepEqual(createPoster({ dryRun: true, log: () => {} }).liveRuns, ['r1', 'demo'])
  } finally {
    if (before === undefined) delete process.env.LIVE_RUNS
    else process.env.LIVE_RUNS = before
  }
})

test('duplicate guard: isRescuerComment needs the handle, or the name with the signature', () => {
  assert.equal(isRescuerComment({ name: 'rescuer', handle: 'rescuer', text: 'x' }), true)
  assert.equal(isRescuerComment({ name: 'Rescuer', handle: null, text: `hint\n${SIGNATURE}` }), true)
  assert.equal(isRescuerComment({ name: 'Rescuer', handle: null, text: 'hello' }), false)
  assert.equal(isRescuerComment({ name: 'viewer', handle: null, text: `quote: ${SIGNATURE}` }), false)
  assert.equal(isRescuerComment(null), false)
})

test('duplicate guard: a Rescuer comment already on the run for this episode means no second post', async () => {
  const { poster, posts, comments, clock } = setup({ dryRun: false, liveRuns: ['r1'] })
  comments.r1 = [{ n: 0, name: 'rescuer', handle: 'rescuer', text: `hint\n${SIGNATURE}`, at: new Date(clock.t - 2 * MIN).toISOString() }]
  assert.deepEqual(await poster.handle('r1', STUCK, FIX), { action: 'skipped', reason: 'a Rescuer comment is already on this run for this episode' })
  clock.t += 20 * MIN // same episode, past the cooldown: still counted as commented
  assert.equal((await poster.handle('r1', STUCK, FIX)).action, 'skipped')
  assert.equal(posts.length, 0)
})

test('duplicate guard: an old Rescuer comment, before this episode and the cooldown, does not block', async () => {
  const { poster, posts, comments, clock } = setup({ dryRun: false, liveRuns: ['r1'] })
  comments.r1 = [{ n: 0, name: 'rescuer', handle: 'rescuer', text: 'old', at: new Date(clock.t - COOLDOWN_MS - MIN).toISOString() }]
  assert.equal((await poster.handle('r1', STUCK, FIX)).action, 'posted')
  assert.equal(posts.length, 1)
})

test('duplicate guard: other people\'s comments do not block; one with no date does', async () => {
  const a = setup({ dryRun: false, liveRuns: ['r1'] })
  a.comments.r1 = [{ n: 0, name: 'viewer', handle: 'someone', text: 'nice stream', at: new Date(a.clock.t).toISOString() }]
  assert.equal((await a.poster.handle('r1', STUCK, FIX)).action, 'posted')
  const b = setup({ dryRun: false, liveRuns: ['r1'] })
  b.comments.r1 = [{ n: 0, name: 'rescuer', handle: 'rescuer', text: 'x' }]
  assert.equal((await b.poster.handle('r1', STUCK, FIX)).action, 'skipped')
  assert.equal(b.posts.length, 0)
})

test('duplicate guard: if the comment check fails, nothing is posted and the next check retries', async () => {
  const { poster, posts, client } = setup({ dryRun: false, liveRuns: ['r1'] })
  client.commentsError = new Error('ECONNRESET')
  const res = await poster.handle('r1', STUCK, FIX)
  assert.equal(res.action, 'failed')
  assert.match(res.reason, /comment check: ECONNRESET/)
  assert.equal(posts.length, 0)
  client.commentsError = null
  assert.equal((await poster.handle('r1', STUCK, FIX)).action, 'posted')
})

test('duplicate guard: dry run never reads comments', async () => {
  const { poster, client, logs } = setup({ dryRun: true, liveRuns: ['r1'] })
  client.commentsError = new Error('must not be called')
  assert.equal((await poster.handle('r1', STUCK, FIX)).action, 'logged')
  assert.equal(logs.length, 1)
})
