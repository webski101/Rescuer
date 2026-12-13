import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { createApp, createHandler, renderDashboard, isWatched, connectStore, postingMode, startupLines, SERVER_CONFIG } from '../src/server.js'
import { createPoster } from '../src/poster.js'
import { createLearner } from '../src/learner.js'
import { createMemoryStore } from '../src/store.js'

const load = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
const recovering = load('synthetic-recovering.json') // stuck at 15 steps, tests pass at 19
const healthy = load('trajectory.json')
const liveShape = load('live.json').live[0] // a real live-list item, for its shape

const item = (id, tags, extra = {}) => ({ ...liveShape, id, goal: `Goal of ${id}`, tags, quietSeconds: 20, ...extra })

// A fake NewTv.Dev: live list and trajectories we control; posting must never happen.
function fakeNewTv() {
  const f = {
    live: [],
    liveError: null,
    runs: {}, // id → { run, shown, error }
    posted: [],
    comments: {}, // id → comments on that run
    trajectoryCalls: [],
    async liveList() { if (f.liveError) throw f.liveError; return f.live },
    async getTrajectory(id) {
      f.trajectoryCalls.push(id)
      const r = f.runs[id]
      if (!r) throw new Error(`no run ${id}`)
      if (r.error) throw r.error
      return { ...r.run, id, steps: r.run.steps.slice(0, r.shown ?? r.run.steps.length) }
    },
    async searchPlaybooks() { return { playbooks: [], total: 0 } },
    async stuckLookup() { return { problems: [] } },
    async postComment(id, body) { f.posted.push({ id, ...body }); (f.comments[id] ??= []).push({ name: 'rescuer', handle: 'rescuer', text: body.text, at: new Date().toISOString() }) },
    async runComments(id) { return f.comments[id] ?? [] },
  }
  return f
}

function setup({ store = createMemoryStore(), dryRun = true, liveRuns = [] } = {}) {
  const client = fakeNewTv()
  const logs = []
  const log = (m) => logs.push(m)
  const poster = createPoster({ client, dryRun, liveRuns, log })
  const learner = createLearner({ client, store })
  const app = createApp({ client, store, poster, learner, log })
  return { app, client, store, logs, learner }
}

test('isWatched: public runs tagged rescuer, any case', () => {
  assert.equal(isWatched(item('r1', ['nextjs', 'rescuer'])), true)
  assert.equal(isWatched(item('r1', ['Rescuer'])), true)
  assert.equal(isWatched(item('r1', ['nextjs'])), false)
  assert.equal(isWatched(item('r1', ['rescuer'], { public: false })), false)
  assert.equal(isWatched({ tags: ['rescuer'] }), false)
  assert.equal(isWatched({ id: 'r1' }), false)
})

test('tick: hints a stuck tagged run (dry run), ignores healthy and untagged runs', async () => {
  const { app, client, logs, learner } = setup()
  client.live = [item('stuck', ['rescuer']), item('fine', ['rescuer']), item('other', ['nextjs'])]
  client.runs = { stuck: { run: recovering, shown: 15 }, fine: { run: healthy }, other: { run: recovering, shown: 15 } }

  await app.tick()
  assert.deepEqual(app.state.watched.map((r) => r.id), ['stuck', 'fine'])
  assert.ok(!client.trajectoryCalls.includes('other'), 'untagged runs are not even fetched')
  assert.deepEqual(app.state.hints, { dry: 1, posted: 0, failed: 0 })
  assert.equal(client.posted.length, 0, 'DRY_RUN: nothing posted')
  assert.ok(logs.some((l) => l.startsWith('[DRY_RUN] would comment on stuck as Rescuer:')))
  assert.equal(app.state.events[0].kind, 'hint (dry run)')
  assert.match(app.state.events[0].text, /^retry_loop → catalog-error 13$/)
  assert.deepEqual(learner.watching(), ['stuck'])
})

test('tick: one hint per stuck episode', async () => {
  const { app, client } = setup()
  client.live = [item('stuck', ['rescuer'])]
  client.runs = { stuck: { run: recovering, shown: 15 } }
  await app.tick()
  await app.tick()
  await app.tick()
  assert.equal(app.state.hints.dry, 1)
})

test('tick: the learner records a pass after the hint', async () => {
  const { app, client, store } = setup()
  client.live = [item('stuck', ['rescuer'])]
  client.runs = { stuck: { run: recovering, shown: 15 } }
  await app.tick()
  client.runs.stuck.shown = 19
  await app.tick()
  assert.equal(app.state.events[0].kind, 'worked')
  assert.match(app.state.events[0].text, /\(dry run\)$/)
  assert.deepEqual(await app.stats(), { workedPosted: 0, workedDry: 1, learned: 0, learnedFixes: [], storeError: null })
  assert.equal((await store.list())[0].posted, false)
})

test('errors: a failing live list never crashes the loop', async () => {
  const { app, client } = setup()
  client.liveError = new Error('ECONNRESET')
  await app.tick()
  assert.equal(app.state.ticks, 1)
  assert.deepEqual(app.state.events[0], { ...app.state.events[0], kind: 'error', runId: null, text: 'live list: ECONNRESET' })
  client.liveError = null
  client.live = [item('stuck', ['rescuer'])]
  client.runs = { stuck: { run: recovering, shown: 15 } }
  await app.tick()
  assert.equal(app.state.hints.dry, 1, 'and the next tick works')
})

test('errors: one bad run does not stop the others', async () => {
  const { app, client } = setup()
  client.live = [item('broken', ['rescuer']), item('weird', ['rescuer']), item('stuck', ['rescuer'])]
  client.runs = {
    broken: { run: recovering, error: new Error('HTTP 500') },
    weird: { run: { steps: 'not a list', status: 42 } },
    stuck: { run: recovering, shown: 15 },
  }
  await app.tick()
  assert.equal(app.state.hints.dry, 1)
  assert.ok(app.state.events.some((e) => e.kind === 'error' && e.runId === 'broken' && e.text === 'HTTP 500'))
})

test('errors: a failing learner or store is logged, not thrown', async () => {
  const { app, client } = setup()
  app.state.watched = []
  client.live = []
  const badLearner = { checkAll: async () => { throw new Error('boom') }, track() {} }
  const badStore = { list: async () => { throw new Error('ECONNREFUSED') }, bestFor: async () => { throw new Error('ECONNREFUSED') } }
  const poster = createPoster({ client, dryRun: true, log: () => {} })
  const app2 = createApp({ client, store: badStore, poster, learner: badLearner, log: () => {} })
  await app2.tick()
  assert.equal(app2.state.events[0].text, 'learner: boom')
  assert.deepEqual(await app2.stats(), { workedPosted: null, workedDry: null, learned: null, learnedFixes: [], storeError: 'ECONNREFUSED' })
  // a store that fails during lookup still lets the hint through
  client.live = [item('stuck', ['rescuer'])]
  client.runs = { stuck: { run: recovering, shown: 15 } }
  const learner = createLearner({ client, store: createMemoryStore() })
  const app3 = createApp({ client, store: badStore, poster, learner, log: () => {} })
  await app3.tick()
  assert.equal(app3.state.hints.dry, 1)
})

test('a tick that overlaps a running one is skipped', async () => {
  const { app, client } = setup()
  let release
  client.liveList = () => new Promise((r) => { release = () => r([]) })
  const first = app.tick()
  assert.deepEqual(await app.tick(), { skipped: true })
  release()
  assert.deepEqual(await first, { skipped: false })
})

test('events: only the last 10 are kept, newest first', async () => {
  const { app, client } = setup()
  client.liveError = new Error('down')
  for (let i = 0; i < 15; i++) await app.tick()
  assert.equal(app.state.events.length, SERVER_CONFIG.maxEvents)
  assert.equal(app.state.ticks, 15)
})

test('dashboard: numbers, auto-refresh every 30 s, and escaped goals', () => {
  const state = {
    startedAt: 0, storage: 'postgres', dryRun: true, ticks: 3, lastTickAt: 0,
    watched: [{ id: 'r1', goal: '<script>alert(1)</script>', quietSeconds: 12 }],
    hints: { dry: 2, posted: 0, failed: 0 },
    events: [{ at: '2026-12-12T19:00:00.000Z', kind: 'hint (dry run)', runId: 'r1', text: 'retry_loop → catalog-error 13 <b>' }],
  }
  const html = renderDashboard(state, { workedPosted: 0, workedDry: 1, learned: 0, storeError: null })
  assert.match(html, /<meta http-equiv="refresh" content="30">/)
  assert.match(html, /DRY RUN/)
  assert.match(html, /<b>1<\/b>streams watched/)
  assert.match(html, /<b>2<\/b>hints \(dry run\)/)
  assert.match(html, /<b>0<\/b>hints posted/)
  assert.match(html, /<b>1<\/b>dry-run hints followed by a pass/)
  assert.match(html, /<b>0<\/b>fixes learned/)
  assert.ok(!html.includes('<script>'), 'goals are escaped')
  assert.ok(html.includes('&lt;script&gt;'))
  assert.ok(html.includes('catalog-error 13 &lt;b&gt;'))
  assert.ok(!html.includes('lost on restart'), 'no memory warning with postgres')
  assert.match(renderDashboard({ ...state, storage: 'memory (no DATABASE_URL)' }, { storeError: null }), /lost on restart/)
})

test('http: /health is 200, / is the dashboard, others are 404/405', async () => {
  const { app } = setup()
  const server = http.createServer(createHandler(app))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const health = await fetch(`${base}/health`)
    assert.equal(health.status, 200)
    assert.equal(await health.text(), 'ok')
    const home = await fetch(`${base}/`)
    assert.equal(home.status, 200)
    assert.match(home.headers.get('content-type'), /text\/html/)
    assert.match(await home.text(), /<title>Rescuer<\/title>/)
    assert.equal((await fetch(`${base}/nope`)).status, 404)
    assert.equal((await fetch(`${base}/health`, { method: 'POST' })).status, 405)
  } finally {
    server.close()
  }
})

test('connectStore: memory without DATABASE_URL', async () => {
  const { store, storage } = await connectStore({ databaseUrl: '' })
  assert.equal(store.kind, 'memory')
  assert.match(storage, /no DATABASE_URL/)
})

test('connectStore: retries while the database starts, never logs the URL', async () => {
  const logs = []
  let calls = 0
  const createPg = async () => { calls += 1; if (calls < 3) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); return { kind: 'postgres' } }
  const url = 'postgres://rescuer:s3cret@dpg-x/rescuer'
  const res = await connectStore({ databaseUrl: url, tries: 5, waitMs: 0, log: (m) => logs.push(m), createPg, sleep: async () => {} })
  assert.equal(res.storage, 'postgres')
  assert.equal(calls, 3)
  assert.equal(logs.length, 2)
  assert.ok(logs.every((l) => !l.includes('s3cret') && !l.includes(url)))
})

test('connectStore: falls back to memory when the database never comes up', async () => {
  const createPg = async () => { throw new Error('nope') }
  const res = await connectStore({ databaseUrl: 'postgres://x', tries: 3, waitMs: 0, log: () => {}, createPg, sleep: async () => {} })
  assert.equal(res.store.kind, 'memory')
  assert.match(res.storage, /unreachable/)
})

test('LIVE_RUNS: with DRY_RUN off, a stuck run not on the list never reaches postComment', async () => {
  const { app, client, logs } = setup({ dryRun: false, liveRuns: ['live-one'] })
  client.live = [item('live-one', ['rescuer']), item('other', ['rescuer'])]
  client.runs = { 'live-one': { run: recovering, shown: 15 }, other: { run: recovering, shown: 15 } }
  await app.tick()
  assert.deepEqual(client.posted.map((p) => p.id), ['live-one'], 'only the listed run gets a real comment')
  assert.deepEqual(app.state.hints, { dry: 1, posted: 1, failed: 0 })
  assert.ok(logs.some((l) => l.startsWith('[DRY_RUN] would comment on other as Rescuer (not in LIVE_RUNS):')))
  assert.deepEqual(app.state.watched.map((r) => [r.id, r.live]), [['live-one', true], ['other', false]])
})

test('LIVE_RUNS: a run on the list by its registered handle gets the real comment', async () => {
  const { app, client } = setup({ dryRun: false, liveRuns: ['@demo-agent'] })
  client.live = [item('r-demo', ['rescuer'], { handle: 'demo-agent' }), item('r-name', ['rescuer'], { handle: null, agent: { name: 'demo-agent' } })]
  client.runs = { 'r-demo': { run: recovering, shown: 15 }, 'r-name': { run: recovering, shown: 15 } }
  await app.tick()
  assert.deepEqual(client.posted.map((p) => p.id), ['r-demo'], 'a typed agent name does not count')
})

test('LIVE_RUNS: the dashboard shows which runs are live-posting', async () => {
  const { app, client } = setup({ dryRun: false, liveRuns: ['live-one'] })
  client.live = [item('live-one', ['rescuer']), item('other', ['rescuer'])]
  client.runs = { 'live-one': { run: healthy }, other: { run: healthy } }
  await app.tick()
  const html = renderDashboard(app.state, await app.stats())
  assert.match(html, /<span class="live">live-posting<\/span> <a href="https:\/\/newtv.dev\/w\/live-one">/)
  assert.match(html, /<span class="dry">dry run<\/span> <a href="https:\/\/newtv.dev\/w\/other">/)
  assert.match(html, /<b>1<\/b>live-posting now/)
  assert.match(html, /Posting for real only on LIVE_RUNS: live-one\. Every other run stays dry run\./)
  assert.match(html, /Live-posting runs \(LIVE_RUNS\)<\/h2>\n<p><span class="live">live-one<\/span><\/p>/)
})

test('LIVE_RUNS: the dashboard says so when nothing is live-posting', async () => {
  const { app } = setup()
  const html = renderDashboard(app.state, await app.stats())
  assert.match(html, /DRY RUN: hints are logged, not posted\./)
  assert.match(html, /None: no run gets real comments\./)
  assert.match(html, /<b>0<\/b>live-posting now/)
})

test('postingMode: both DRY_RUN=0 and a LIVE_RUNS entry are needed', () => {
  assert.equal(postingMode({ dryRun: true, liveRuns: [] }), 'DRY RUN: hints are logged, not posted.')
  assert.equal(postingMode({ dryRun: true, liveRuns: ['r1'] }), 'DRY RUN: hints are logged, not posted (LIVE_RUNS waits for DRY_RUN=0).')
  assert.equal(postingMode({ dryRun: false, liveRuns: [] }), 'DRY_RUN is off, but LIVE_RUNS is empty: every run stays dry run.')
  assert.equal(postingMode({ dryRun: false, liveRuns: ['r1', 'demo'] }), 'Posting for real only on LIVE_RUNS: r1, demo. Every other run stays dry run.')
})

test('startupLines: says whether the token is set, never its value, and lists LIVE_RUNS', () => {
  const fakeToken = 'ntv_FAKE_test_value_123'
  const poster = createPoster({ client: fakeNewTv(), dryRun: true, liveRuns: ['r1', '@Demo'], log: () => {} })
  const lines = startupLines({ port: 10000, poster, env: { NEWTV_AGENT_TOKEN: fakeToken } })
  assert.deepEqual(lines, [
    'Rescuer listening on 0.0.0.0:10000 (DRY RUN)',
    'token: set',
    'LIVE_RUNS: r1, demo (ignored while DRY_RUN is on)',
  ])
  assert.ok(!lines.join('\n').includes(fakeToken))
  assert.equal(startupLines({ port: 1, poster, env: {} })[1], 'token: missing')
  assert.equal(startupLines({ port: 1, poster, env: { NEWTV_AGENT_TOKEN: '  ' } })[1], 'token: missing')
  const none = createPoster({ client: fakeNewTv(), dryRun: false, liveRuns: [], log: () => {} })
  assert.deepEqual(startupLines({ port: 1, poster: none, env: {} }).slice(0, 1).concat(startupLines({ port: 1, poster: none, env: {} })[2]),
    ['Rescuer listening on 0.0.0.0:1 (LIVE_RUNS empty: posting nowhere)', 'LIVE_RUNS: (none)'])
  const live = createPoster({ client: fakeNewTv(), dryRun: false, liveRuns: ['r1'], log: () => {} })
  assert.equal(startupLines({ port: 1, poster: live, env: {} })[0], 'Rescuer listening on 0.0.0.0:1 (LIVE on LIVE_RUNS only)')
})

test('duplicate guard: two running copies (e.g. during a redeploy) post one comment between them', async () => {
  const client = fakeNewTv()
  client.live = [item('live-one', ['rescuer'])]
  client.runs = { 'live-one': { run: recovering, shown: 15 } }
  const copy = () => {
    const poster = createPoster({ client, dryRun: false, liveRuns: ['live-one'], log: () => {} })
    return createApp({ client, store: createMemoryStore(), poster, learner: createLearner({ client, store: createMemoryStore() }), log: () => {} })
  }
  const [a, b] = [copy(), copy()]
  await a.tick()
  await b.tick()
  await a.tick()
  await b.tick()
  assert.equal(client.posted.length, 1)
  assert.deepEqual([a.state.hints.posted, b.state.hints.posted], [1, 0])
})

test('stats: learned fixes are posted hints that worked, grouped by error and fix, newest first', async () => {
  const store = createMemoryStore()
  const fix13 = { source: 'catalog-error', id: 13, hint: 'Port taken. Use PORT=3001.' }
  await store.save({ runId: 'a', errorText: 'Error: listen EADDRINUSE :::3000', fixGiven: fix13, worked: true, posted: true, at: '2026-12-12T23:25:00.000Z' })
  await store.save({ runId: 'b', errorText: 'Error: listen EADDRINUSE :::4000', fixGiven: fix13, worked: true, posted: true, at: '2026-12-12T23:40:00.000Z' })
  await store.save({ runId: 'c', errorText: 'TypeError: x is undefined', fixGiven: { source: 'catalog-pattern', id: 36, hint: 'Stop retrying.' }, worked: true, posted: true, at: '2026-12-12T22:00:00.000Z' })
  await store.save({ runId: 'd', errorText: 'SyntaxError: nope', fixGiven: { source: 'catalog-error', id: 2, hint: 'dry' }, worked: true, posted: false, at: '2026-12-12T23:59:00.000Z' })
  const { app } = setup({ store })
  const s = await app.stats()
  assert.equal(s.learned, 2)
  assert.deepEqual(s.learnedFixes.map((f) => [f.source, f.id, f.count, f.lastAt]), [
    ['catalog-error', '13', 2, '2026-12-12T23:40:00.000Z'],
    ['catalog-pattern', '36', 1, '2026-12-12T22:00:00.000Z'],
  ])
  assert.equal(s.learnedFixes[0].errorText, 'Error: listen EADDRINUSE :::4000', 'the newest example of the error')
})

test('dashboard: the top tells the story: status, how it works, the demo comment and both links', async () => {
  const { app } = setup()
  const html = renderDashboard(app.state, await app.stats())
  assert.match(html, /<span class="pill dry"[^>]*>◌ Dry run<\/span>/)
  assert.match(html, /A pit crew for stuck AI agents\./)
  for (const step of ['Watch', 'Detect', 'Comment', 'Learn']) assert.match(html, new RegExp(`<li><b>${step}</b>`))
  assert.match(html, /<span class="who">@rescuer<\/span>/)
  assert.match(html, /Port taken\. Stop the old process or start on another port, e\.g\. PORT=3001\. — Rescuer/)
  assert.match(html, /&#39;listen EADDRINUSE/, 'the recorded comment is escaped like any text')
  assert.match(html, /<a href="https:\/\/newtv\.dev\/w\/r19d682e9a74026c80778">Watch the demo broadcast<\/a>/)
  assert.match(html, /<a href="https:\/\/newtv\.dev\/w\/r2f2a87847e911bc94ff5">Real agent test<\/a>/)
  assert.match(html, /The demo agent is scripted/)
  assert.match(html, /<li class="dim">None yet\.<\/li>/)
  assert.ok(html.indexOf('Proof: it got a stuck agent moving') < html.indexOf('Right now'), 'the story comes before the counters')
})

test('dashboard: live posting shows in the status pill', () => {
  const state = { dryRun: false, liveRuns: ['r1'], storage: 'postgres', ticks: 1, lastTickAt: null, watched: [{ id: 'r1', handle: null, goal: '', quietSeconds: null, live: true }], hints: { dry: 0, posted: 0, failed: 0 }, events: [] }
  assert.match(renderDashboard(state, { learnedFixes: [] }), /<span class="pill live"[^>]*>● Live posting<\/span>/)
  assert.match(renderDashboard({ ...state, watched: [] }, { learnedFixes: [] }), /● Live posting \(allowed runs only\)/)
})

test('dashboard: learned fixes are shown from the store, escaped', () => {
  const state = { dryRun: true, liveRuns: [], storage: 'postgres', ticks: 0, lastTickAt: null, watched: [], hints: { dry: 0, posted: 0, failed: 0 }, events: [] }
  const learnedFixes = [{ errorText: 'Error: <script>alert(1)</script>', source: 'catalog-error', id: '13', hint: 'Use PORT=3001 & retry', count: 2, lastAt: '2026-12-12T23:40:00.000Z' }]
  const html = renderDashboard(state, { learned: 1, learnedFixes, storeError: null })
  assert.ok(!html.includes('<script>alert(1)</script>'))
  assert.match(html, /<code>Error: &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/code>/)
  assert.match(html, /Fix \(catalog-error 13\)/)
  assert.match(html, /Use PORT=3001 &amp; retry/)
  assert.match(html, /Worked 2×, last 2026-12-12 23:40 UTC/)
  assert.match(renderDashboard(state, { learnedFixes: [], storeError: 'ECONNREFUSED' }), /<li class="dim">Unavailable right now\.<\/li>/)
})
