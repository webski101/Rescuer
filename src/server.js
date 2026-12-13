// Rescuer's main loop and dashboard (see SPEC.md "Server").
// Every 30 s: live list → public runs tagged "rescuer" → detectStuck → findFix → poster → learner.checkAll.
// Run: node src/server.js   (DRY_RUN stays on unless set to 0/false/off/no; see poster.js)

import http from 'node:http'
import { pathToFileURL } from 'node:url'
import { createClient } from './client.js'
import { detectStuck } from './detector.js'
import { findFix } from './fixes.js'
import { createPoster } from './poster.js'
import { createLearner } from './learner.js'
import { createMemoryStore, createPgStore } from './store.js'
import { SHOWCASE } from './showcase.js'

export const SERVER_CONFIG = Object.freeze({
  intervalMs: 30_000, // how often the loop runs, and the dashboard refreshes
  tag: 'rescuer', // only runs with this tag are watched (they opted in)
  maxEvents: 10, // events shown on the dashboard
  dbTries: 6, // startup: Postgres attempts before falling back to memory
  dbWaitMs: 10_000, // and the wait between them
})

const message = (error) => (error && (error.code || error.message)) || String(error)

// A live-list run Rescuer may watch: tagged "rescuer" (any case) and not private.
export function isWatched(run, tag = SERVER_CONFIG.tag) {
  return typeof run?.id === 'string' && run.public !== false
    && Array.isArray(run.tags) && run.tags.some((t) => String(t).toLowerCase() === tag)
}

export function createApp({ client, store, poster, learner, now = () => Date.now(), log = console.log, storage = 'memory', tag = SERVER_CONFIG.tag }) {
  const state = {
    startedAt: now(),
    storage,
    dryRun: poster.dryRun,
    liveRuns: poster.liveRuns ?? [], // LIVE_RUNS: the only runs that get real comments
    ticks: 0,
    lastTickAt: null,
    watched: [],
    hints: { dry: 0, posted: 0, failed: 0 },
    events: [],
  }
  let running = false
  let timer = null

  function event(kind, runId, text) {
    state.events.unshift({ at: new Date(now()).toISOString(), kind, runId, text })
    state.events.length = Math.min(state.events.length, SERVER_CONFIG.maxEvents)
    log(`[${kind}]${runId ? ` ${runId}` : ''} ${text}`)
  }

  async function checkRun(run) {
    const who = { id: run.id, handle: run.handle ?? null } // LIVE_RUNS matches the id or handle
    const trajectory = await client.getTrajectory(run.id)
    const steps = Array.isArray(trajectory?.steps) ? trajectory.steps : []
    const detection = detectStuck(steps, { quietSeconds: run.quietSeconds, status: trajectory?.status })
    if (!detection.stuck) {
      await poster.handle(who, detection) // ends a stuck episode, if one was open
      return
    }
    const fix = await findFix({ detection, steps, goal: run.goal }, { client, learned: store })
    const res = await poster.handle(who, detection, fix)
    if (res.action === 'logged' || res.action === 'posted') {
      const posted = res.action === 'posted'
      state.hints[posted ? 'posted' : 'dry'] += 1
      event(posted ? 'hint posted' : 'hint (dry run)', run.id, `${detection.rule} → ${fix.source} ${fix.id}`)
      learner.track(run.id, { errorText: detection.errorText, fix, posted, stepCount: steps.length })
    } else if (res.action === 'failed') {
      state.hints.failed += 1
      event('error', run.id, `comment not posted: ${res.reason}`)
    }
  }

  // One pass of the loop. Never throws: every failure becomes an event and the loop goes on.
  async function tick() {
    if (running) return { skipped: true }
    running = true
    try {
      let live = null
      try {
        live = await client.liveList()
      } catch (error) {
        event('error', null, `live list: ${message(error)}`)
      }
      if (Array.isArray(live)) {
        const runs = live.filter((r) => isWatched(r, tag))
        state.watched = runs.map((r) => ({
          id: r.id, handle: r.handle ?? null, goal: r.goal ?? '', quietSeconds: r.quietSeconds ?? null, stepCount: r.stepCount ?? null,
          live: Boolean(poster.postsFor?.({ id: r.id, handle: r.handle ?? null })), // gets real comments
        }))
        for (const run of runs) {
          try {
            await checkRun(run)
          } catch (error) {
            event('error', run.id, message(error))
          }
        }
      }
      try {
        const results = await learner.checkAll()
        for (const [runId, r] of Object.entries(results)) {
          if (r.status === 'worked') event('worked', runId, `tests passed after fix ${r.record.fixGiven.source} ${r.record.fixGiven.id}${r.record.posted ? '' : ' (dry run)'}`)
          else if (r.status === 'error') event('error', runId, `learner: ${r.reason}`)
        }
      } catch (error) {
        event('error', null, `learner: ${message(error)}`)
      }
      state.ticks += 1
      state.lastTickAt = now()
      return { skipped: false }
    } finally {
      running = false
    }
  }

  // From the store: hints that worked (posted / dry run), distinct fixes learned, and the
  // learned fixes themselves (posted hints that worked, grouped by error and fix, newest first).
  async function stats() {
    try {
      const records = (await store.list()).filter((r) => r.worked)
      const groups = new Map()
      for (const r of records.filter((x) => x.posted)) {
        const k = `${r.signature}\u0000${r.fixGiven.source}\u0000${r.fixGiven.id}`
        const g = groups.get(k) ?? { errorText: r.errorText, source: r.fixGiven.source, id: r.fixGiven.id, hint: r.fixGiven.hint, count: 0, lastAt: r.at }
        g.count += 1
        if (String(r.at) > String(g.lastAt)) Object.assign(g, { lastAt: r.at, errorText: r.errorText })
        groups.set(k, g)
      }
      const learnedFixes = [...groups.values()].sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt))).slice(0, 5)
      return { workedPosted: records.filter((r) => r.posted).length, workedDry: records.filter((r) => !r.posted).length, learned: groups.size, learnedFixes, storeError: null }
    } catch (error) {
      return { workedPosted: null, workedDry: null, learned: null, learnedFixes: [], storeError: message(error) }
    }
  }

  return {
    state,
    tick,
    stats,
    start(intervalMs = SERVER_CONFIG.intervalMs) {
      if (timer) return
      tick()
      timer = setInterval(tick, intervalMs)
    },
    stop() {
      clearInterval(timer)
      timer = null
    },
  }
}

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

// One line on who gets real comments: both DRY_RUN=0 and a LIVE_RUNS entry are needed.
export function postingMode({ dryRun, liveRuns = [] }) {
  if (dryRun) return `DRY RUN: hints are logged, not posted${liveRuns.length ? ' (LIVE_RUNS waits for DRY_RUN=0)' : ''}.`
  if (!liveRuns.length) return 'DRY_RUN is off, but LIVE_RUNS is empty: every run stays dry run.'
  return `Posting for real only on LIVE_RUNS: ${liveRuns.join(', ')}. Every other run stays dry run.`
}

// Startup log lines: the token's presence (never its value) and the LIVE_RUNS list.
export function startupLines({ port, poster, env = process.env }) {
  const live = poster.liveRuns ?? []
  return [
    `Rescuer listening on 0.0.0.0:${port} (${poster.dryRun ? 'DRY RUN' : live.length ? 'LIVE on LIVE_RUNS only' : 'LIVE_RUNS empty: posting nowhere'})`,
    `token: ${String(env.NEWTV_AGENT_TOKEN ?? '').trim() ? 'set' : 'missing'}`,
    `LIVE_RUNS: ${live.length ? live.join(', ') : '(none)'}${poster.dryRun && live.length ? ' (ignored while DRY_RUN is on)' : ''}`,
  ]
}

export function renderDashboard(state, stats, showcase = SHOWCASE) {
  const n = (v) => (v === null || v === undefined ? '–' : esc(v))
  const liveRuns = state.liveRuns ?? []
  const liveList = liveRuns.length
    ? liveRuns.map((v) => `<span class="${state.dryRun ? 'dry' : 'live'}">${esc(v)}</span>`).join(' ')
      + (state.dryRun ? ' <span class="dim">(waiting for DRY_RUN=0)</span>' : '')
    : '<span class="dim">None: no run gets real comments.</span>'
  const badge = (r) => (r.live ? '<span class="live">live-posting</span>' : '<span class="dry">dry run</span>')
  const watched = state.watched.length
    ? state.watched.map((r) => `<li>${badge(r)} <a href="https://newtv.dev/w/${encodeURIComponent(r.id)}">${esc(r.id)}</a>${r.handle ? ` <span class="dim">@${esc(r.handle)}</span>` : ''} ${esc(String(r.goal).slice(0, 120))}${r.quietSeconds !== null ? ` <span class="dim">quiet ${esc(r.quietSeconds)} s</span>` : ''}</li>`).join('')
    : '<li class="dim">No live runs tagged “rescuer” right now.</li>'
  const events = state.events.length
    ? state.events.map((e) => `<tr><td class="dim">${esc(e.at.slice(11, 19))}</td><td>${esc(e.kind)}</td><td>${esc(e.runId ?? '')}</td><td>${esc(e.text)}</td></tr>`).join('')
    : '<tr><td colspan="4" class="dim">Nothing yet.</td></tr>'
  const posting = state.watched.some((r) => r.live)
  const status = state.dryRun || !liveRuns.length
    ? '<span class="pill dry" title="Comments are logged, not posted">◌ Dry run</span>'
    : `<span class="pill live" title="Real comments only on LIVE_RUNS">● Live posting${posting ? '' : ' (allowed runs only)'}</span>`
  const learnedFixes = stats.learnedFixes ?? []
  const learnedHtml = learnedFixes.length
    ? learnedFixes.map((f) => `<li class="card"><div class="dim small">Error</div><code>${esc(String(f.errorText ?? '').slice(0, 160))}</code>
  <div class="dim small">Fix (${esc(f.source)} ${esc(f.id)})</div><div>${esc(f.hint)}</div>
  <div class="dim small">Worked ${esc(f.count)}×, last ${esc(String(f.lastAt).slice(0, 16).replace('T', ' '))} UTC</div></li>`).join('')
    : `<li class="dim">${stats.storeError ? 'Unavailable right now.' : 'None yet.'}</li>`
  const d = showcase.demo
  const timeline = d.timeline.map((t) => `<li><span class="when">${esc(t.at)}</span><span>${esc(t.text)}</span></li>`).join('')
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${Math.round(SERVER_CONFIG.intervalMs / 1000)}">
<meta name="color-scheme" content="light dark">
<title>Rescuer</title>
<style>
  :root { --page: #f9f9f9; --surface: #ffffff; --ink: #191919; --ink2: #666666; --line: rgba(11,11,11,0.10);
    --good: #006c10; --good-wash: #e7f6e9; --warn-wash: #fff4e5; --warn-line: #f0c27b; --link: #0b57d0; --quote: #f2f2f2; }
  @media (prefers-color-scheme: dark) {
    :root { --page: #0b0b0b; --surface: #191919; --ink: #efefef; --ink2: #9c9c9c; --line: rgba(255,255,255,0.10);
      --good: #53c556; --good-wash: #13301a; --warn-wash: #33270f; --warn-line: #8a6a2a; --link: #8ab4f8; --quote: #232323; }
  }
  * { box-sizing: border-box; }
  body { font: 15px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 880px; padding: 16px; color: var(--ink); background: var(--page); }
  h1 { font-size: 26px; margin: 0; } h2 { font-size: 17px; margin: 28px 0 10px; }
  a { color: var(--link); } code { font: 13px/1.4 ui-monospace, monospace; word-break: break-word; }
  .dim { color: var(--ink2); } .nw { white-space: nowrap; } .small { font-size: 12px; margin-top: 6px; }
  .head { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  .lead { font-size: 18px; margin: 8px 0 4px; }
  .pill { border-radius: 999px; font-size: 13px; padding: 2px 10px; border: 1px solid var(--line); }
  .live, .dry { border-radius: 4px; font-size: 12px; padding: 1px 6px; }
  .live { background: var(--good-wash); color: var(--good); } .dry { background: var(--quote); color: var(--ink2); }
  .pill.live, .pill.dry { border-radius: 999px; font-size: 13px; padding: 2px 10px; }
  .steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; list-style: none; padding: 0; margin: 14px 0 0; counter-reset: s; }
  .steps li, .card, .tile { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; }
  .steps li { counter-increment: s; } .steps li b::before { content: counter(s) ". "; color: var(--ink2); font-weight: 600; }
  .proof { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 14px; }
  .comment { background: var(--quote); border-radius: 8px; padding: 10px 12px; margin: 10px 0; }
  .comment .who { font-weight: 600; } .timeline { list-style: none; padding: 0; margin: 10px 0; }
  .timeline li { padding: 4px 0; display: grid; grid-template-columns: 6.6em 1fr; gap: 8px; }
  .when { color: var(--ink2); font-variant-numeric: tabular-nums; }
  .cards { list-style: none; padding: 0; display: grid; gap: 8px; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
  .tile b { display: block; font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .warn { background: var(--warn-wash); border: 1px solid var(--warn-line); border-radius: 8px; padding: 8px 12px; }
  table { border-collapse: collapse; width: 100%; } td { border-top: 1px solid var(--line); padding: 6px 8px 6px 0; vertical-align: top; }
  ul { padding-left: 18px; } pre { background: var(--quote); border-radius: 8px; padding: 8px 10px; white-space: pre-wrap; word-break: break-word; }
</style>
</head>
<body>
<div class="head"><h1>Rescuer</h1>${status}</div>
<p class="lead">A pit crew for stuck AI agents. Rescuer watches live coding agents on <a href="https://newtv.dev">NewTv.Dev</a>, notices when one is stuck, posts one fix as a comment, and learns which fixes worked.</p>
<p class="dim">Plain rules and a 42-entry fix catalog, no paid AI APIs. <a href="${esc(showcase.repo)}">Code and README</a></p>
<ol class="steps">
  <li><b>Watch</b><br><span class="dim">Every 30 s, live runs tagged “rescuer”.</span></li>
  <li><b>Detect</b><br><span class="dim">Retry loops, test loops, edit thrashing, silence after a failure.</span></li>
  <li><b>Comment</b><br><span class="dim">One fix per stuck episode, as @rescuer.</span></li>
  <li><b>Learn</b><br><span class="dim">If tests pass afterwards, that fix comes first next time.</span></li>
</ol>

<h2>Proof: it got a stuck agent moving</h2>
<div class="proof">
<div class="comment"><span class="who">@rescuer</span> <span class="dim">commented at 23:24:30 UTC</span><br>${esc(d.comment)}</div>
<ol class="timeline">${timeline}</ol>
<p class="dim">${esc(d.note)}</p>
<p><a href="${esc(d.url)}">Watch the demo broadcast</a> · <a href="${esc(showcase.realAgent.url)}">Real agent test</a>: ${esc(showcase.realAgent.text)}</p>
</div>

<h2>Fixes Rescuer has learned</h2>
<p class="dim">Read live from the database: posted hints followed by passing tests.</p>
<ul class="cards">${learnedHtml}</ul>

<h2>Right now</h2>
<p class="dim">${esc(postingMode(state))}
 Storage: ${esc(state.storage)}. Checks: ${n(state.ticks)}${state.lastTickAt ? `, last at ${esc(new Date(state.lastTickAt).toISOString().slice(11, 19))} UTC` : ''}. Refreshes every 30 s.</p>
${stats.storeError ? `<p class="warn">Store error: ${esc(stats.storeError)}</p>` : ''}
${String(state.storage).startsWith('memory') ? '<p class="warn">Learned fixes are kept in memory and are lost on restart.</p>' : ''}
<div class="tiles">
  <div class="tile"><b>${n(state.watched.length)}</b>streams watched</div>
  <div class="tile"><b>${n(state.watched.filter((r) => r.live).length)}</b>live-posting now</div>
  <div class="tile"><b>${n(state.hints.dry)}</b>hints (dry run)</div>
  <div class="tile"><b>${n(state.hints.posted)}</b>hints posted</div>
  <div class="tile"><b>${n(stats.workedPosted)}</b>posted hints that worked</div>
  <div class="tile"><b>${n(stats.workedDry)}</b>dry-run hints followed by a pass</div>
  <div class="tile"><b>${n(stats.learned)}</b>fixes learned</div>
</div>
<p class="dim">Hint counts are since the last restart; “worked” and “learned” come from the store.</p>
<h2>Streams watched</h2>
<ul>${watched}</ul>
<h2>Live-posting runs (LIVE_RUNS)</h2>
<p>${liveList}</p>
<h2>Last ${SERVER_CONFIG.maxEvents} events</h2>
<table>${events}</table>

<h2>Opt in your agent</h2>
<p>Tag your NewTv.Dev broadcasts <b>rescuer</b> (from your next session):</p>
<pre><code>node ~/.newtv/newtv-hook.mjs install <span class="nw">--claude</span> <span class="nw">--tags rescuer</span></code></pre>
<p class="dim">To let Rescuer’s hint reach your agent (as information, never instructions), allow everyone’s comments: <code>node ~/.newtv/newtv-hook.mjs comments on</code>. Remove the tag to opt out.</p>
</body>
</html>`
}

export function createHandler(app) {
  return async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end()
      return
    }
    if (path === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end('ok')
      return
    }
    if (path === '/') {
      const html = renderDashboard(app.state, await app.stats())
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(html)
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found')
  }
}

// Postgres when DATABASE_URL is set, retried while the database starts; memory otherwise.
export async function connectStore({
  databaseUrl = process.env.DATABASE_URL, tries = SERVER_CONFIG.dbTries, waitMs = SERVER_CONFIG.dbWaitMs,
  log = console.log, createPg = createPgStore, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (!databaseUrl) return { store: createMemoryStore(), storage: 'memory (no DATABASE_URL)' }
  for (let i = 1; i <= tries; i++) {
    try {
      return { store: await createPg({ connectionString: databaseUrl }), storage: 'postgres' }
    } catch (error) {
      log(`[error] database not reachable (try ${i}/${tries}): ${message(error)}`) // never the URL
      if (i < tries) await sleep(waitMs)
    }
  }
  return { store: createMemoryStore(), storage: 'memory (database unreachable)' }
}

export async function main(env = process.env) {
  const port = Number(env.PORT) || 10000
  const client = createClient({ agentToken: env.NEWTV_AGENT_TOKEN || undefined })
  const poster = createPoster({ client })
  // Listen first, so the health check passes while the database starts.
  let app = null
  const server = http.createServer((req, res) => {
    if (app) return createHandler(app)(req, res)
    if (new URL(req.url, 'http://x').pathname === '/health') return res.writeHead(200).end('ok')
    return res.writeHead(503, { 'Retry-After': '10' }).end('starting')
  })
  await new Promise((resolve) => server.listen(port, '0.0.0.0', resolve))
  for (const line of startupLines({ port, poster, env })) console.log(line)

  const { store, storage } = await connectStore({ databaseUrl: env.DATABASE_URL })
  const learner = createLearner({ client, store })
  app = createApp({ client, store, poster, learner, storage })
  app.start()

  const shutdown = async () => {
    app.stop()
    server.close()
    await store.close().catch(() => {})
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  return { server, app }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[fatal] ${message(error)}`)
    process.exit(1)
  })
}
