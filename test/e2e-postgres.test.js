// End to end on a real Postgres: stuck run → posted hint → worked → saved → restart → learned fix
// read back and shown on the dashboard. Only with TEST_DATABASE_URL (never DATABASE_URL: it wipes the table).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { createApp, createHandler, connectStore } from '../src/server.js'
import { createPoster } from '../src/poster.js'
import { createLearner } from '../src/learner.js'
import { errorSignature } from '../src/detector.js'

const PG_URL = process.env.TEST_DATABASE_URL
const load = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
const recovering = load('synthetic-recovering.json') // stuck at 15 steps, tests pass at 19
const liveShape = load('live.json').live[0]

// A fake NewTv.Dev (the network is not under test here; the database is).
function fakeNewTv() {
  const f = {
    live: [], runs: {}, posted: [], comments: {},
    async liveList() { return f.live },
    async getTrajectory(id) { const r = f.runs[id]; return { ...r.run, id, steps: r.run.steps.slice(0, r.shown) } },
    async searchPlaybooks() { return { playbooks: [], total: 0 } },
    async stuckLookup() { return { problems: [] } },
    async postComment(id, body) { f.posted.push({ id, ...body }); (f.comments[id] ??= []).push({ name: 'rescuer', handle: 'rescuer', text: body.text, at: new Date().toISOString() }) },
    async runComments(id) { return f.comments[id] ?? [] },
  }
  return f
}

// One Rescuer process: the real connectStore path (as in production), posting live on liveRuns only.
async function boot(client, liveRuns) {
  const { store, storage } = await connectStore({ databaseUrl: PG_URL, tries: 1, log: () => {} })
  const poster = createPoster({ client, dryRun: false, liveRuns, log: () => {} })
  const app = createApp({ client, store, poster, learner: createLearner({ client, store }), log: () => {}, storage })
  return { app, store, storage }
}

async function dashboard(app) {
  const server = http.createServer(createHandler(app))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`)
    return { status: res.status, html: await res.text() }
  } finally { server.close() }
}

test('e2e on Postgres: a posted fix that worked survives a restart and shows on the dashboard', { skip: PG_URL ? false : 'set TEST_DATABASE_URL to run against Postgres' }, async () => {
  const { default: pg } = await import('pg')
  const wipe = new pg.Client({ connectionString: PG_URL })
  await wipe.connect()
  await wipe.query('CREATE TABLE IF NOT EXISTS learned_fixes (id int)') // made properly by the store below
  await wipe.query('DROP TABLE learned_fixes')
  await wipe.end()

  // First process: one stuck episode, hint posted, the run recovers.
  const client = fakeNewTv()
  client.live = [{ ...liveShape, id: 'first', tags: ['rescuer'], quietSeconds: 20 }]
  client.runs = { first: { run: recovering, shown: 15 } }
  const one = await boot(client, ['first'])
  assert.equal(one.storage, 'postgres')
  await one.app.tick()
  assert.equal(client.posted.length, 1, 'posted for real on an allowed run')
  assert.match(one.app.state.events[0].text, /→ catalog-error 13$/)
  client.runs.first.shown = 19
  await one.app.tick()
  assert.equal(one.app.state.events[0].kind, 'worked')
  await one.store.close()

  // Second process (a restart): the record is read back from Postgres.
  client.live = [{ ...liveShape, id: 'second', tags: ['rescuer'], quietSeconds: 20 }]
  client.runs = { second: { run: recovering, shown: 15 } }
  const two = await boot(client, ['second'])
  try {
    const stats = await two.app.stats()
    assert.deepEqual([stats.workedPosted, stats.learned, stats.storeError], [1, 1, null])
    assert.deepEqual(stats.learnedFixes.map((f) => [f.source, f.id, f.count]), [['catalog-error', '13', 1]])

    // Learned after the restart: the fix that worked, for that error signature.
    const best = await two.store.bestFor(errorSignature('Error: listen EADDRINUSE: address already in use :::3000'))
    assert.deepEqual([best.fixGiven.source, best.fixGiven.id, best.count], ['catalog-error', '13', 1])

    // The same error on another run: a new episode, one more real comment (an exact catalog
    // match still comes first, before learned fixes: SPEC "Fixes" 1 and 1b).
    await two.app.tick()
    assert.equal(client.posted.length, 2)
    assert.equal(client.posted[1].id, 'second')
    assert.match(two.app.state.events[0].text, /→ catalog-error 13$/)

    const { status, html } = await dashboard(two.app)
    assert.equal(status, 200)
    assert.match(html, /Fixes Rescuer has learned/)
    assert.match(html, /EADDRINUSE/)
    assert.doesNotMatch(html, /None yet\.|Unavailable right now\./)
  } finally { await two.store.close() }
})
