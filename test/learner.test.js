import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createLearner, passedAfter, LEARNER_CONFIG } from '../src/learner.js'
import { createMemoryStore } from '../src/store.js'
import { detectStuck } from '../src/detector.js'
import { findFix } from '../src/fixes.js'
import { createPoster } from '../src/poster.js'

const load = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
const recovering = load('synthetic-recovering.json') // 3 failed starts (steps 12-14), fix, pass
const thrash = load('synthetic-thrash.json') // a passing test BEFORE the failures
const doneFailing = load('synthetic-done-failing.json')

const ERROR = 'Error: listen EADDRINUSE: address already in use :::6379'
const FIX = { source: 'catalog-error', id: 13, hint: 'Port taken. Stop the old process or start on another port, e.g. PORT=3001.' }
const MIN = 60 * 1000

// A client whose trajectory grows as the test reveals more steps.
function liveRun(run, shown) {
  const state = { shown, fail: false }
  const client = {
    calls: 0,
    async getTrajectory(id) {
      client.calls += 1
      if (state.fail) throw new Error('503')
      return { ...run, id, steps: run.steps.slice(0, state.shown) }
    },
  }
  return { client, state }
}

function setup(run, shown, opts = {}) {
  const { client, state } = liveRun(run, shown)
  const store = opts.store ?? createMemoryStore()
  const clock = { t: 0 }
  const learner = createLearner({ client, store, now: () => clock.t })
  return { learner, client, state, store, clock }
}

test('passedAfter: only test steps with ok: true after the baseline', () => {
  assert.equal(passedAfter(recovering.steps, 15)?.type, 'test')
  assert.equal(passedAfter(recovering.steps, 18)?.ok, true)
  assert.equal(passedAfter(recovering.steps.slice(0, 17), 15), null, 'a passing command is not a check')
  assert.equal(passedAfter(undefined, 0), null)
})

test('waits while no test has passed since the hint, saves when one does', async () => {
  const { learner, state, store } = setup(recovering, 15)
  learner.track('r1', { errorText: ERROR, fix: FIX, posted: true, stepCount: 15 })
  assert.deepEqual(await learner.check('r1'), { status: 'waiting' })
  state.shown = 17 // the fix and a passing start: still no test
  assert.deepEqual(await learner.check('r1'), { status: 'waiting' })
  state.shown = 19 // the tests pass
  const res = await learner.check('r1')
  assert.equal(res.status, 'worked')
  assert.deepEqual(res.record, { runId: 'r1', errorText: ERROR, fixGiven: { source: 'catalog-error', id: 13, hint: FIX.hint }, worked: true, posted: true })
  const [saved] = await store.list()
  assert.equal(saved.worked, true)
  assert.equal(saved.fixGiven.id, '13')
  assert.deepEqual(learner.watching(), [])
  assert.deepEqual(await learner.check('r1'), { status: 'not-watching' })
})

test('a test that passed before the hint does not count', async () => {
  const { learner, store } = setup(thrash, thrash.steps.length)
  learner.track('r1', { errorText: 'AssertionError', fix: FIX, posted: true, stepCount: thrash.steps.length })
  assert.deepEqual(await learner.check('r1'), { status: 'waiting' })
  assert.equal((await store.list()).length, 0)
})

test('stops when the run ends without a pass', async () => {
  const { learner, store } = setup(doneFailing, doneFailing.steps.length)
  learner.track('r1', { errorText: 'AssertionError', fix: FIX, posted: true, stepCount: doneFailing.steps.length - 1 })
  assert.deepEqual(await learner.check('r1'), { status: 'ended' })
  assert.equal((await store.list()).length, 0)
})

test('stops watching after the watch time', async () => {
  const { learner, clock } = setup(recovering, 15)
  learner.track('r1', { errorText: ERROR, fix: FIX, posted: true, stepCount: 15 })
  clock.t = LEARNER_CONFIG.watchMs - 1
  assert.equal((await learner.check('r1')).status, 'waiting')
  clock.t = LEARNER_CONFIG.watchMs
  assert.equal((await learner.check('r1')).status, 'expired')
  assert.deepEqual(learner.watching(), [])
})

test('API or database errors keep watching and try again', async () => {
  const failingStore = createMemoryStore()
  const save = failingStore.save
  let failSave = true
  failingStore.save = async (r) => { if (failSave) throw new Error('db down'); return save(r) }
  const { learner, state, store } = setup(recovering, 19, { store: failingStore })
  learner.track('r1', { errorText: ERROR, fix: FIX, posted: true, stepCount: 15 })
  state.fail = true
  assert.deepEqual(await learner.check('r1'), { status: 'error', reason: '503' })
  state.fail = false
  assert.deepEqual(await learner.check('r1'), { status: 'error', reason: 'db down' })
  failSave = false
  assert.equal((await learner.check('r1')).status, 'worked')
  assert.equal((await store.list()).length, 1)
})

test('dry-run hints are saved as not posted, and never used for lookup', async () => {
  const { learner, store } = setup(recovering, 19)
  learner.track('r1', { errorText: ERROR, fix: FIX, posted: false, stepCount: 15 })
  await learner.check('r1')
  const [saved] = await store.list()
  assert.equal(saved.posted, false)
  assert.equal(await store.bestFor(saved.signature), null)
})

test('a learned fix is saved under its original source', async () => {
  const { learner, store } = setup(recovering, 19)
  const fix = { source: 'learned', id: 'p0000000000000009', hint: 'Clear the cache.', learnedFrom: 'playbook', count: 2 }
  learner.track('r1', { errorText: ERROR, fix, posted: true, stepCount: 15 })
  await learner.check('r1')
  assert.deepEqual((await store.list())[0].fixGiven, { source: 'playbook', id: 'p0000000000000009', hint: 'Clear the cache.' })
})

test('checkAll checks every watched run', async () => {
  const { learner } = setup(recovering, 19)
  learner.track('r1', { errorText: ERROR, fix: FIX, posted: true, stepCount: 15 })
  learner.track('r2', { errorText: ERROR, fix: FIX, posted: true, stepCount: 19 })
  const res = await learner.checkAll()
  assert.equal(res.r1.status, 'worked')
  assert.equal(res.r2.status, 'waiting')
})

test('track rejects missing details', () => {
  const { learner } = setup(recovering, 15)
  assert.throws(() => learner.track('', { fix: FIX, stepCount: 1 }), /runId/)
  assert.throws(() => learner.track('r1', { stepCount: 1 }), /fix/)
  assert.throws(() => learner.track('r1', { fix: FIX }), /stepCount/)
  assert.throws(() => createLearner({ store: createMemoryStore() }), /getTrajectory/)
  assert.throws(() => createLearner({ client: { getTrajectory() {} } }), /store/)
})

// detect → find a fix → post (fake client) → learn → the next identical error gets the learned fix.
test('end to end: a fix that worked is used next time for the same error', async () => {
  const store = createMemoryStore()
  const { client, state } = liveRun(recovering, 15)
  const posted = []
  const poster = createPoster({ client: { async postComment(id, body) { posted.push({ id, ...body }) }, async runComments() { return [] } }, dryRun: false, liveRuns: ['r1'], now: () => 0, log: () => {} })
  const learner = createLearner({ client, store, now: () => 0 })
  // A catalog with only the stuck pattern, so the first fix comes from the pattern.
  const catalog = [{ id: 36, area: 'retry_loop', match: { rule: 'retry_loop' }, hint: 'Stop retrying. Read the full error and change one thing before the next run.' }]

  const steps = (await client.getTrajectory('r1')).steps
  const detection = detectStuck(steps)
  assert.equal(detection.rule, 'retry_loop')
  const first = await findFix({ detection, steps }, { catalog, learned: store })
  assert.equal(first.source, 'catalog-pattern')
  const res = await poster.handle('r1', detection, first)
  learner.track('r1', { errorText: detection.errorText, fix: first, posted: res.action === 'posted', stepCount: steps.length })

  state.shown = 19
  assert.equal((await learner.check('r1')).status, 'worked')

  const next = await findFix({ detection: { stuck: true, rule: 'retry_loop', errorText: 'Error: listen EADDRINUSE: address already in use :::8080' } }, { catalog, learned: store })
  assert.deepEqual(next, { source: 'learned', id: '36', hint: catalog[0].hint, learnedFrom: 'catalog-pattern', count: 1 })
  assert.equal(posted.length, 1)
})
