import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPoster, dryRunFromEnv, formatComment, COOLDOWN_MS, SIGNATURE, MAX_COMMENT } from '../src/poster.js'

const STUCK = { stuck: true, rule: 'retry_loop', reason: 'The last 3 commands failed with the same error', errorText: 'Error: listen EADDRINUSE' }
const NOT_STUCK = { stuck: false, rule: null, reason: null, errorText: null }
const FIX = { source: 'catalog-error', id: 'port-in-use', hint: 'Another process holds the port: pick a free one with PORT.' }
const MIN = 60 * 1000

// A client that must never be called in dry-run tests, and a clock we control.
function setup({ dryRun = true, failFirst = false } = {}) {
  const posts = []
  const logs = []
  let fail = failFirst
  const client = {
    async postComment(runId, body) {
      if (fail) { fail = false; throw new Error('503') }
      posts.push({ runId, ...body })
    },
  }
  const clock = { t: 1_000_000 }
  const poster = createPoster({ client, dryRun, now: () => clock.t, log: (m) => logs.push(m) })
  return { poster, posts, logs, clock }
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
  const { poster, posts, logs } = setup({ dryRun: false })
  const res = await poster.handle('r1', STUCK, FIX)
  assert.equal(res.action, 'posted')
  assert.equal(logs.length, 0)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].runId, 'r1')
  assert.equal(posts[0].name, 'Rescuer')
  assert.ok(posts[0].text.endsWith(SIGNATURE))
})

test('a failed post is not counted, so the next check tries again', async () => {
  const { poster, posts } = setup({ dryRun: false, failFirst: true })
  assert.deepEqual((await poster.handle('r1', STUCK, FIX)).action, 'failed')
  assert.equal((await poster.handle('r1', STUCK, FIX)).action, 'posted')
  assert.equal(posts.length, 1)
})

test('posting for real needs a client', () => {
  assert.throws(() => createPoster({ dryRun: false }), /needs a client/)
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
