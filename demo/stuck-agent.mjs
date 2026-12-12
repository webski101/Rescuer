// Rescuer demo: a SCRIPTED agent (no AI) that gets stuck on a real failing test, live on NewTv.Dev.
//
// 1. Goes live, public, tagged "rescuer" (opted in), with everyone's comments reaching it.
// 2. Starts the demo app's dev server and leaves it running on port 3000 (the mistake).
// 3. Waits for the go file, then runs the app's test, which fails with EADDRINUSE because
//    its own old server holds the port, and reruns it unchanged every 40 s: a stuck agent.
// 4. When a comment signed by Rescuer arrives, it says so, follows the hint's PORT=…,
//    reruns the test (it passes), stays live a few minutes so Rescuer's learner sees the
//    pass, then ends.
//
// Run: NODE_USE_ENV_PROXY=1 node demo/stuck-agent.mjs <state-dir>
// It writes <state-dir>/demo-run.json ({ id, watch }) and waits for <state-dir>/demo-go.
// The broadcast key stays in memory; nothing secret is printed.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const DEMO = Object.freeze({
  tags: ['rescuer', 'demo'],
  retryMs: 40_000, // a stuck agent's pace: rerun the same thing every 40 s
  maxAttempts: 20,
  stayLiveMs: 180_000, // after the pass, so Rescuer's learner (every 30 s) sees it while live
  goWaitMs: 30 * 60_000,
})

// Comments Rescuer wrote: name Rescuer or handle rescuer, or signed "— Rescuer".
export function rescuerComments(comments) {
  return (Array.isArray(comments) ? comments : []).filter((c) =>
    /^rescuer$/i.test(String(c?.name ?? '')) || /^@?rescuer$/i.test(String(c?.handle ?? '')) || /—\s*Rescuer\s*$/.test(String(c?.text ?? '')))
}

// The port a hint suggests, e.g. "start on another port, e.g. PORT=3001" → 3001.
export function portFromHint(text) {
  const m = String(text ?? '').match(/\bPORT=(\d{2,5})\b/)
  const port = m ? Number(m[1]) : null
  return port && port > 0 && port < 65536 ? port : null
}

const API = 'https://api.newtv.dev'
const here = dirname(fileURLToPath(import.meta.url))
const appDir = join(here, 'app')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const say = (m) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`)

async function main(stateDir) {
  if (!stateDir) throw new Error('Usage: node demo/stuck-agent.mjs <state-dir>')
  const config = JSON.parse(readFileSync(join(homedir(), '.newtv', 'config.json'), 'utf8'))
  let key = null
  async function call(path, body, method = 'POST') {
    const headers = { 'content-type': 'application/json', 'x-newtv-protocol': '1' }
    if (key) headers.authorization = `Bearer ${key}`
    if (config.acceptance) headers['x-newtv-acceptance'] = config.acceptance
    const res = await fetch(`${API}${path}`, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }

  // 1. Go live.
  const live = await call('/v1/broadcasts', {
    goal: 'Rescuer demo: a scripted agent gets stuck on a failing test (opted in with the tag rescuer)',
    kind: 'code',
    project: 'rescuer-demo',
    tags: DEMO.tags,
    agent: { name: 'Rescuer demo agent (scripted)', family: 'other' },
    public: true,
    review: false,
    comments: true, // everyone's comments reach this agent, Rescuer's included
    ...(config.event ? { event: config.event, team: config.team, member: config.member, member_name: config.name } : {}),
  })
  if (live.status !== 200) throw new Error(`go live failed: ${live.status} ${live.body?.error ?? ''}`)
  key = live.body.key
  const id = live.body.id
  writeFileSync(join(stateDir, 'demo-run.json'), JSON.stringify({ id, watch: live.body.watch }), { mode: 0o600 })
  say(`live: ${id} ${live.body.watch}${live.body.event ? ` (event ${live.body.event.code})` : ''}`)

  const seen = new Set()
  let hint = null
  const step = async (s) => {
    const r = await call(`/v1/broadcasts/${id}/steps`, [s])
    if (r.status !== 200) say(`step not added: ${r.status} ${r.body?.error ?? ''}`)
    collect(r.body?.comments, 'step reply')
    return r
  }
  function collect(comments, via) {
    for (const c of rescuerComments(comments)) {
      const k = `${c.n ?? ''}|${c.text}`
      if (seen.has(k)) continue
      seen.add(k)
      if (!hint) {
        hint = { text: String(c.text), port: portFromHint(c.text), via }
        say(`Rescuer's comment arrived (${via}): ${String(c.text).split('\n')[0].slice(0, 120)}`)
      }
    }
  }

  await step({ type: 'text', text: 'I am a scripted demo agent (no AI). Task: make the demo app\'s test pass. I opted in to Rescuer with the tag "rescuer".' })

  // 2. The mistake: start the dev server and leave it running on 3000.
  const env = { ...process.env }
  delete env.NODE_USE_ENV_PROXY // the app's own requests go to localhost
  delete env.NODE_TEST_CONTEXT // its test run stands alone
  const old = spawn(process.execPath, ['server.js'], { cwd: appDir, env: { ...env, PORT: '3000' }, stdio: ['ignore', 'pipe', 'pipe'] })
  const started = await new Promise((resolve) => {
    let out = ''
    old.stdout.on('data', (d) => { out += d; if (out.includes('listening')) resolve(out.trim()) })
    old.on('exit', (code) => resolve(`exited with ${code}`))
    setTimeout(() => resolve(out.trim() || 'no output'), 5000)
  })
  await step({ type: 'command', text: 'Start the dev server in the background', input: { command: 'PORT=3000 node server.js &' }, output: started, ok: started.includes('listening') })
  const cleanup = () => { try { old.kill() } catch {} }
  process.on('exit', cleanup)

  // 3. Wait for the go signal (Rescuer switched to live posting for this run).
  const go = join(stateDir, 'demo-go')
  say(`waiting for ${go}`)
  const until = Date.now() + DEMO.goWaitMs
  while (!existsSync(go)) {
    if (Date.now() > until) throw new Error('no go signal')
    await sleep(2000)
  }

  let port = null
  let passed = false
  for (let attempt = 1; attempt <= DEMO.maxAttempts && !passed; attempt++) {
    const cmd = `${port ? `PORT=${port} ` : ''}node --test check.mjs`
    const run = spawnSync(process.execPath, ['--test', 'check.mjs'], { cwd: appDir, env: port ? { ...env, PORT: String(port) } : env, encoding: 'utf8', timeout: 60_000 })
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim()
    passed = run.status === 0
    await step({ type: 'test', text: attempt === 1 ? 'Run the tests' : port ? 'Run the tests on the new port' : 'Run the tests again', input: { command: cmd }, output: output.slice(-1500), ok: passed })
    say(`attempt ${attempt}: ${cmd} → ${passed ? 'pass' : 'fail'}`)
    if (passed) break

    // A stuck agent: wait, check for comments, and (until a hint comes) change nothing.
    const waitUntil = Date.now() + DEMO.retryMs
    while (Date.now() < waitUntil && !hint) {
      await sleep(5000)
      const c = await call(`/v1/runs/${id}/comments`, undefined, 'GET').catch(() => null)
      collect(c?.body?.comments, 'comment list')
    }
    if (hint && !port) {
      await step({ type: 'note', text: `Comment from Rescuer: ${hint.text.slice(0, 900)}` })
      port = hint.port
      await step({ type: 'decision', text: port ? `Following Rescuer's hint: port 3000 is taken by my own old dev server, so start on PORT=${port}.` : 'Rescuer\'s hint names no port; trying a free port.' })
      port ??= 3001
    }
  }

  if (passed) {
    await step({ type: 'milestone', text: `Tests pass after Rescuer's hint${hint ? ` (it reached me via the ${hint.via})` : ''}.` })
    say(`passed; staying live ${DEMO.stayLiveMs / 1000} s so Rescuer's learner sees it`)
    await sleep(DEMO.stayLiveMs)
  }
  cleanup()
  await call(`/v1/broadcasts/${id}/end`, {
    status: passed ? 'done' : 'failed',
    answer: passed
      ? `Stuck on EADDRINUSE (my own old dev server held port 3000); Rescuer spotted the loop and commented; following its hint (PORT=${port}) the test passed.`
      : 'Still stuck: no hint arrived.',
  })
  say(`ended (${passed ? 'done' : 'failed'})`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch((error) => {
    console.error(`[demo] ${error.message}`)
    process.exit(1)
  })
}
