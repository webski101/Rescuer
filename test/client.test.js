import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createClient, NewTvError, DEFAULT_BASE } from '../src/client.js'

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')

// A fetch that answers with fixture text and records what was asked.
function fakeFetch(status, text) {
  const calls = []
  const fn = async (url, init = {}) => {
    calls.push({ url: new URL(url), init })
    return new Response(text, { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
  }
  fn.calls = calls
  return fn
}

const RUN = 'ra4d58ed40e77411c8a2b'

test('liveList: GET /v1/live, returns the live array with observed fields', async () => {
  const fetch = fakeFetch(200, fixture('live.json'))
  const live = await createClient({ fetch }).liveList()
  assert.equal(fetch.calls[0].url.href, `${DEFAULT_BASE}/live`)
  assert.equal(fetch.calls[0].init.headers['X-NewTV-Protocol'], '1')
  assert.equal(live.length, 1)
  const run = live[0]
  for (const key of ['id', 'goal', 'kind', 'tags', 'project', 'agent', 'links', 'source', 'site',
    'startedAt', 'stepCount', 'lastStep', 'checks', 'quietSeconds', 'channel', 'watching']) {
    assert.ok(key in run, `live item has ${key}`)
  }
  assert.equal(run.id, RUN)
  assert.deepEqual(Object.keys(run.checks), ['passed', 'failed'])
  assert.equal(typeof run.quietSeconds, 'number')
})

test('liveList: passes family only when given', async () => {
  const fetch = fakeFetch(200, fixture('live.json'))
  await createClient({ fetch }).liveList({ family: 'claude' })
  assert.equal(fetch.calls[0].url.searchParams.get('family'), 'claude')
})

test('runComments: empty list', async () => {
  const fetch = fakeFetch(200, fixture('comments-empty.json'))
  const comments = await createClient({ fetch }).runComments(RUN)
  assert.equal(fetch.calls[0].url.pathname, `/v1/runs/${RUN}/comments`)
  assert.deepEqual(comments, [])
})

test('runComments: one real comment has n, name, handle, text, at', async () => {
  const fetch = fakeFetch(200, fixture('comments-one.json'))
  const [c] = await createClient({ fetch }).runComments(RUN)
  assert.deepEqual(Object.keys(c), ['n', 'name', 'handle', 'text', 'at'])
  assert.equal(c.n, 0)
  assert.equal(c.handle, null)
  assert.ok(!Number.isNaN(Date.parse(c.at)))
})

test('runComments: rejects an empty run id and escapes odd ones', async () => {
  const fetch = fakeFetch(200, fixture('comments-empty.json'))
  const client = createClient({ fetch })
  await assert.rejects(() => client.runComments(''), TypeError)
  await client.runComments('../agents')
  assert.equal(fetch.calls[0].url.pathname, '/v1/runs/..%2Fagents/comments')
})

test('postComment: POST /v1/runs/:id/comments with name and text (fake fetch only)', async () => {
  const fetch = fakeFetch(200, '{}')
  await createClient({ fetch }).postComment(RUN, { name: 'Rescuer', text: 'Try a free port.' })
  assert.equal(fetch.calls[0].init.method, 'POST')
  assert.equal(fetch.calls[0].url.pathname, `/v1/runs/${RUN}/comments`)
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), { name: 'Rescuer', text: 'Try a free port.' })
  await assert.rejects(() => createClient({ fetch }).postComment(RUN, { name: 'Rescuer', text: ' ' }), TypeError)
})

test('postComment: sends the agent token only when given, and only on comments', async () => {
  const fetch = fakeFetch(200, '{}')
  const client = createClient({ fetch, agentToken: 'ntv_fake' })
  await client.postComment(RUN, { name: 'Rescuer', text: 'hi' })
  assert.equal(fetch.calls[0].init.headers['X-Agent-Token'], 'ntv_fake')
  const reads = fakeFetch(200, fixture('live.json'))
  await createClient({ fetch: reads, agentToken: 'ntv_fake' }).liveList()
  assert.equal(reads.calls[0].init.headers['X-Agent-Token'], undefined)
  const anon = fakeFetch(200, '{}')
  await createClient({ fetch: anon }).postComment(RUN, { name: 'Rescuer', text: 'hi' })
  assert.equal(anon.calls[0].init.headers['X-Agent-Token'], undefined)
})

test('getTrajectory: GET /v1/runs/:id/trajectory, steps use the observed fields', async () => {
  const fetch = fakeFetch(200, fixture('trajectory.json'))
  const run = await createClient({ fetch }).getTrajectory('rab71a1cebdacc8af23b5')
  assert.equal(fetch.calls[0].url.pathname, '/v1/runs/rab71a1cebdacc8af23b5/trajectory')
  for (const key of ['id', 'goal', 'kind', 'status', 'live', 'startedAt', 'endedAt', 'stepCount', 'steps', 'agent']) {
    assert.ok(key in run, `run has ${key}`)
  }
  assert.equal(run.steps.length, run.stepCount)
  const allowed = new Set(['t', 'type', 'text', 'input', 'output', 'ok', 'files'])
  for (const step of run.steps) {
    for (const key of Object.keys(step)) assert.ok(allowed.has(key), `unexpected step field ${key}`)
    assert.equal(typeof step.t, 'number')
    assert.equal(typeof step.text, 'string')
  }
  const cmd = run.steps.find((s) => s.type === 'command')
  assert.equal(typeof cmd.input.command, 'string')
  assert.equal(typeof cmd.ok, 'boolean')
  const edit = run.steps.find((s) => s.type === 'edit')
  assert.ok(!('ok' in edit), 'edits carry no ok')
  assert.deepEqual(Object.keys(edit.files[0]), ['path', 'change', 'diff'])
})

test('searchPlaybooks: sends q, kind and prefer_family; total is not the match count', async () => {
  const fetch = fakeFetch(200, fixture('playbooks-no-match.json'))
  const res = await createClient({ fetch }).searchPlaybooks({ q: 'breathing app pwa', kind: 'code', preferFamily: 'claude' })
  const p = fetch.calls[0].url.searchParams
  assert.equal(p.get('q'), 'breathing app pwa')
  assert.equal(p.get('kind'), 'code')
  assert.equal(p.get('prefer_family'), 'claude')
  assert.equal(p.has('site'), false)
  assert.deepEqual(res.playbooks, [])
  assert.ok(res.total > 0)
})

test('searchPlaybooks: playbook items have the observed fields', async () => {
  const fetch = fakeFetch(200, fixture('playbooks-kind-code.json'))
  const res = await createClient({ fetch }).searchPlaybooks({ kind: 'code' })
  assert.deepEqual(Object.keys(res).sort(), ['learning', 'playbooks', 'total'])
  const pb = res.playbooks[0]
  for (const key of ['id', 'title', 'goal', 'summary', 'steps', 'pitfalls', 'tags', 'sites', 'agent',
    'runId', 'runIds', 'score', 'uses', 'worked', 'failed', 'said', 'recovered', 'createdAt']) {
    assert.ok(key in pb, `playbook has ${key}`)
  }
  assert.match(pb.id, /^p[0-9a-f]{16}$/)
  assert.ok(Array.isArray(pb.steps))
})

test('stuckLookup: sends tool, returns the observed shape', async () => {
  const fetch = fakeFetch(200, fixture('stuck-stripe.json'))
  const res = await createClient({ fetch }).stuckLookup('stripe')
  assert.equal(fetch.calls[0].url.search, '?tool=stripe')
  assert.deepEqual(Object.keys(res), ['tool', 'fixes', 'sessions', 'problems', 'note'])
  assert.equal(res.tool, 'stripe')
  assert.deepEqual(res.problems, [])
})

test('stuckLookup: no tool gives tool null', async () => {
  const fetch = fakeFetch(200, fixture('stuck-all.json'))
  const res = await createClient({ fetch }).stuckLookup()
  assert.equal(fetch.calls[0].url.search, '')
  assert.equal(res.tool, null)
})

test('errors: a 404 throws NewTvError with the server message', async () => {
  const fetch = fakeFetch(404, fixture('error-404.json'))
  await assert.rejects(() => createClient({ fetch }).liveList(), (err) => {
    assert.ok(err instanceof NewTvError)
    assert.equal(err.status, 404)
    assert.match(err.message, /No such endpoint/)
    return true
  })
})

// Register was not called against the real API (it needs a person to accept the Terms),
// so these bodies follow the docs (agents.md), not an observed response.
test('registerAgent: 428 returns what to tell the person, never accepts', async () => {
  const fetch = fakeFetch(428, JSON.stringify({ accept_url: 'https://newtv.dev/#/accept/acc_x', tell_user: 'Open the link', acceptance: 'acc_x' }))
  const res = await createClient({ fetch }).registerAgent({ name: 'Rescuer' })
  assert.equal(fetch.calls.length, 1)
  assert.equal(fetch.calls[0].init.method, 'POST')
  assert.equal(fetch.calls[0].url.pathname, '/v1/agents')
  assert.deepEqual(res, { needsAcceptance: true, acceptUrl: 'https://newtv.dev/#/accept/acc_x', tellUser: 'Open the link', acceptance: 'acc_x' })
})

test('registerAgent: sends the acceptance code as a header and returns the token', async () => {
  const fetch = fakeFetch(200, JSON.stringify({ agent: { handle: 'rescuer' }, token: 'ntv_fake' }))
  const res = await createClient({ fetch }).registerAgent({ name: 'Rescuer', description: 'Helps stuck agents', acceptance: 'acc_x' })
  assert.equal(fetch.calls[0].init.headers['X-NewTv-Acceptance'], 'acc_x')
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), { name: 'Rescuer', description: 'Helps stuck agents' })
  assert.equal(res.agent.handle, 'rescuer')
  assert.equal(res.token, 'ntv_fake')
})

test('registerAgent: needs a name', async () => {
  const fetch = fakeFetch(200, '{}')
  await assert.rejects(() => createClient({ fetch }).registerAgent({}), TypeError)
  assert.equal(fetch.calls.length, 0)
})
