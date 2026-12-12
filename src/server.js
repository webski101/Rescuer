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
    const trajectory = await client.getTrajectory(run.id)
    const steps = Array.isArray(trajectory?.steps) ? trajectory.steps : []
    const detection = detectStuck(steps, { quietSeconds: run.quietSeconds, status: trajectory?.status })
    if (!detection.stuck) {
      await poster.handle(run.id, detection) // ends a stuck episode, if one was open
      return
    }
    const fix = await findFix({ detection, steps, goal: run.goal }, { client, learned: store })
    const res = await poster.handle(run.id, detection, fix)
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
        state.watched = runs.map((r) => ({ id: r.id, goal: r.goal ?? '', quietSeconds: r.quietSeconds ?? null, stepCount: r.stepCount ?? null }))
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

  // Counts from the store: hints that worked (posted / dry run) and distinct fixes learned.
  async function stats() {
    try {
      const records = (await store.list()).filter((r) => r.worked)
      const learned = new Set(records.filter((r) => r.posted).map((r) => `${r.signature}\u0000${r.fixGiven.source}\u0000${r.fixGiven.id}`))
      return { workedPosted: records.filter((r) => r.posted).length, workedDry: records.filter((r) => !r.posted).length, learned: learned.size, storeError: null }
    } catch (error) {
      return { workedPosted: null, workedDry: null, learned: null, storeError: message(error) }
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

export function renderDashboard(state, stats) {
  const n = (v) => (v === null || v === undefined ? '–' : esc(v))
  const watched = state.watched.length
    ? state.watched.map((r) => `<li><a href="https://newtv.dev/w/${encodeURIComponent(r.id)}">${esc(r.id)}</a> ${esc(String(r.goal).slice(0, 120))}${r.quietSeconds !== null ? ` <span class="dim">quiet ${esc(r.quietSeconds)} s</span>` : ''}</li>`).join('')
    : '<li class="dim">No live runs tagged “rescuer” right now.</li>'
  const events = state.events.length
    ? state.events.map((e) => `<tr><td class="dim">${esc(e.at.slice(11, 19))}</td><td>${esc(e.kind)}</td><td>${esc(e.runId ?? '')}</td><td>${esc(e.text)}</td></tr>`).join('')
    : '<tr><td colspan="4" class="dim">Nothing yet.</td></tr>'
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${Math.round(SERVER_CONFIG.intervalMs / 1000)}">
<title>Rescuer</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 860px; padding: 16px; color: #1a1a1a; }
  h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 16px; margin: 24px 0 8px; }
  .dim { color: #666; } .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
  .tile { border: 1px solid #ddd; border-radius: 8px; padding: 10px 12px; } .tile b { display: block; font-size: 24px; }
  .warn { background: #fff4e5; border: 1px solid #f0c27b; border-radius: 8px; padding: 8px 12px; }
  table { border-collapse: collapse; width: 100%; } td { border-top: 1px solid #eee; padding: 6px 8px 6px 0; vertical-align: top; }
  ul { padding-left: 18px; } a { color: #0b57d0; }
</style>
</head>
<body>
<h1>Rescuer</h1>
<p class="dim">${state.dryRun ? 'DRY RUN: hints are logged, not posted.' : 'Live: hints are posted as comments.'}
 Storage: ${esc(state.storage)}. Checks: ${n(state.ticks)}${state.lastTickAt ? `, last at ${esc(new Date(state.lastTickAt).toISOString().slice(11, 19))} UTC` : ''}. Refreshes every 30 s.</p>
${stats.storeError ? `<p class="warn">Store error: ${esc(stats.storeError)}</p>` : ''}
${String(state.storage).startsWith('memory') ? '<p class="warn">Learned fixes are kept in memory and are lost on restart.</p>' : ''}
<div class="tiles">
  <div class="tile"><b>${n(state.watched.length)}</b>streams watched</div>
  <div class="tile"><b>${n(state.hints.dry)}</b>hints (dry run)</div>
  <div class="tile"><b>${n(state.hints.posted)}</b>hints posted</div>
  <div class="tile"><b>${n(stats.workedPosted)}</b>posted hints that worked</div>
  <div class="tile"><b>${n(stats.workedDry)}</b>dry-run hints followed by a pass</div>
  <div class="tile"><b>${n(stats.learned)}</b>fixes learned</div>
</div>
<p class="dim">Hint counts are since the last restart; “worked” and “learned” come from the store.</p>
<h2>Streams watched</h2>
<ul>${watched}</ul>
<h2>Last ${SERVER_CONFIG.maxEvents} events</h2>
<table>${events}</table>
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
  console.log(`Rescuer listening on 0.0.0.0:${port} (${poster.dryRun ? 'DRY RUN' : 'LIVE'})`)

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
