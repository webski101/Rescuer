import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CATALOG, findFix, validateCatalog, toolFrom, genericNudge, relatedPlaybook } from '../src/fixes.js'
import { detectStuck } from '../src/detector.js'

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))

// One one-line fake error per catalog entry, by id.
const EXAMPLES = {
  1: 'Error: HTTP 428 {"accept_url":"https://newtv.dev/#/accept/acc_x","acceptance":"acc_x"}',
  2: 'Warning: secrets_removed: a value that looked like a key was scrubbed from this step',
  3: 'Error: POST /v1/broadcasts/b9f2c1/steps failed with 401',
  4: 'Error: invalid event value: agen-y866',
  5: 'Error: GET https://api.newtv.dev/v1/live failed with 400',
  6: 'curl: (56) CONNECT tunnel failed, response 403',
  7: 'GitHub GraphQL is not available in this session',
  8: 'GitHub access to acme/api is not enabled for this session',
  9: 'error: ConnectionRefused downloading package manifest react',
  10: 'Command timed out after 2m 0.0s',
  11: 'Prompt is too long: 210432 tokens > 200000 maximum',
  12: "API Error: Request rejected (429) · You've hit your session limit",
  13: 'Error: listen EADDRINUSE: address already in use :::3000',
  14: "Error: Cannot find module './db' imported from /app/src/index.js",
  15: 'SyntaxError: Cannot use import statement outside a module',
  16: 'Error [ERR_REQUIRE_ESM]: require() of ES Module /app/node_modules/node-fetch/src/index.js not supported.',
  17: 'ReferenceError: fetch is not defined',
  18: 'Error: connect ECONNREFUSED 127.0.0.1:5432',
  19: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
  20: `SyntaxError: Unexpected token '<', "<!DOCTYPE "... is not valid JSON`,
  21: 'npm ERR! ERESOLVE unable to resolve dependency tree',
  22: 'npm ERR! code EACCES',
  23: 'error: externally-managed-environment',
  24: "ModuleNotFoundError: No module named 'requests'",
  25: ' ! [rejected]        main -> main (fetch first)',
  26: '*** Please tell me who you are.',
  27: ' ! [remote rejected] v1.2.0 -> v1.2.0 (tag push not allowed here)',
  28: '==> No open ports detected, continuing to scan...',
  29: 'error: SSL/TLS required',
  30: 'Error: self-signed certificate in certificate chain',
  31: 'Error: FUNCTION_INVOCATION_TIMEOUT',
  32: 'Error: Missing OPENAI_API_KEY environment variable',
  33: 'Error: 401 Invalid API key provided',
  34: 'Error: 429 Too Many Requests',
  35: "Access to fetch at 'https://api.example.com/v1' from origin 'http://localhost:3000' has been blocked by CORS policy",
  // Stuck patterns: errors no error entry knows, so the detector's rule decides.
  36: 'Error: lint step exited with code 2',
  37: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: 3 !== 4',
  38: "TypeError: Cannot read properties of undefined (reading 'map')",
  39: 'Error: the build output is empty',
  40: 'AssertionError: expected 200 to equal 500',
  41: 'Error: process exited with code 1',
  42: 'Error: something unexpected happened',
}

// ---- every catalog entry ----

test('catalog: is valid data', () => {
  assert.equal(validateCatalog(CATALOG), true)
})

test('catalog: has the 42 entries from SPEC.md', () => {
  assert.equal(CATALOG.length, 42)
  assert.deepEqual(CATALOG.map((e) => e.id), Array.from({ length: 42 }, (_, i) => i + 1))
})

test('catalog: id, area, match text and hint are word for word from SPEC.md', () => {
  const spec = readFileSync(new URL('../SPEC.md', import.meta.url), 'utf8')
  const rows = spec.split('\n').filter((l) => /^\d+ \| /.test(l)).map((l) => {
    const [id, area, when, ...hint] = l.split(' | ')
    return { id: Number(id), area, when, hint: hint.join(' | ') }
  })
  assert.equal(rows.length, 42)
  for (const row of rows) {
    const entry = CATALOG.find((e) => e.id === row.id)
    assert.deepEqual({ id: entry.id, area: entry.area, when: entry.when, hint: entry.hint }, row)
  }
})

test('catalog: every entry has a one-line example, and every example has an entry', () => {
  for (const e of CATALOG) {
    assert.equal(typeof EXAMPLES[e.id], 'string', `example for ${e.id}`)
    assert.ok(!EXAMPLES[e.id].includes('\n'), `example for ${e.id} is one line`)
  }
  for (const id of Object.keys(EXAMPLES)) assert.ok(CATALOG.some((e) => e.id === Number(id)), `entry for example ${id}`)
})

for (const entry of CATALOG) {
  test(`catalog ${entry.id} (${entry.area}: ${entry.when}): its fake error finds it`, async () => {
    const errorText = EXAMPLES[entry.id]
    if (entry.match.error) {
      const fix = await findFix({ detection: { stuck: true, rule: 'retry_loop', errorText } })
      assert.equal(fix.source, 'catalog-error', errorText)
      assert.equal(fix.id, entry.id, errorText)
      assert.equal(fix.hint, entry.hint)
    } else if (entry.match.rule) {
      const fix = await findFix({ detection: { stuck: true, rule: entry.match.rule, errorText } })
      assert.equal(fix.source, 'catalog-pattern', `${errorText} must not match an error entry`)
      assert.equal(fix.id, entry.id)
      assert.equal(fix.hint, entry.hint)
    } else {
      // The fallback: a rule with no pattern entry, an error no entry knows, no API to ask.
      const fix = await findFix({ detection: { stuck: true, rule: 'no_pattern_for_this', errorText } })
      assert.deepEqual(fix, { source: 'generic', id: 42, area: 'unknown', hint: entry.hint, unknown: true })
    }
  })
}

// ---- lookup order, with a small test catalog ----

const TEST_CATALOG = [
  { id: 'port-in-use', area: 'server', match: { error: /EADDRINUSE/ }, hint: 'Another process holds the port: pick a free one with PORT.' },
  { id: 'tests-same-failure', area: 'tests', match: { error: /AssertionError/, rule: 'test_loop' }, hint: 'Read the assertion diff.' },
  { id: 'edit-churn', area: 'process', match: { rule: 'thrash' }, hint: 'Stop editing: run the failing test once and read it.' },
]

const fakeClient = ({ playbooks = { playbooks: [], total: 0 }, stuck = { problems: [] }, fail = false } = {}) => {
  const calls = []
  return {
    calls,
    async searchPlaybooks(args) { calls.push(['playbooks', args]); if (fail) throw new Error('down'); return playbooks },
    async stuckLookup(tool) { calls.push(['stuck', tool]); if (fail) throw new Error('down'); return stuck },
  }
}

test('validateCatalog: rejects malformed entries', () => {
  assert.equal(validateCatalog(TEST_CATALOG), true)
  const bad = [
    [{ area: 'a', match: { rule: 'thrash' }, hint: 'h' }, /needs an id/],
    [{ id: 'x', match: { rule: 'thrash' }, hint: 'h' }, /needs an area/],
    [{ id: 'x', area: 'a', match: { rule: 'thrash' }, hint: ' ' }, /needs a hint/],
    [{ id: 'x', area: 'a', match: {}, hint: 'h' }, /needs error, rule or fallback/],
    [{ id: 'x', area: 'a', match: { error: 'EADDRINUSE' }, hint: 'h' }, /must be a RegExp/],
    [{ id: 'x', area: 'a', match: { rule: 'loop' }, hint: 'h' }, /unknown rule/],
  ]
  for (const [entry, msg] of bad) assert.throws(() => validateCatalog([entry]), msg)
  assert.throws(() => validateCatalog([TEST_CATALOG[0], TEST_CATALOG[0]]), /duplicate id/)
})

test('order 1: exact error text wins, even when a pattern matches too', async () => {
  const client = fakeClient()
  const fix = await findFix({ detection: { stuck: true, rule: 'thrash', errorText: 'Error: listen EADDRINUSE :::6379' } }, { catalog: TEST_CATALOG, client })
  assert.deepEqual(fix, { source: 'catalog-error', id: 'port-in-use', area: 'server', hint: TEST_CATALOG[0].hint })
  assert.equal(client.calls.length, 0, 'no API calls when the catalog answers')
})

test('order 1: an entry with error and rule needs both', async () => {
  const errorText = 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:'
  assert.equal((await findFix({ detection: { rule: 'test_loop', errorText } }, { catalog: TEST_CATALOG })).id, 'tests-same-failure')
  assert.equal((await findFix({ detection: { rule: 'retry_loop', errorText } }, { catalog: TEST_CATALOG })).source, 'generic')
})

test('order 2: stuck pattern when no error text matches', async () => {
  const fix = await findFix({ detection: { stuck: true, rule: 'thrash', errorText: 'TypeError: x is not a function' } }, { catalog: TEST_CATALOG, client: fakeClient() })
  assert.equal(fix.source, 'catalog-pattern')
  assert.equal(fix.id, 'edit-churn')
})

test('order 3: playbook search with the error text (real playbook fixture)', async () => {
  const playbooks = fixture('playbooks-node-server.json')
  const client = fakeClient({ playbooks })
  const fix = await findFix({ detection: { stuck: true, rule: 'retry_loop', errorText: 'Error: Cannot find module express' } }, { catalog: TEST_CATALOG, client })
  const expected = playbooks.playbooks.find((p) => !(p.score < 0))
  assert.equal(fix.source, 'playbook')
  assert.equal(fix.id, expected.id)
  assert.match(fix.hint, new RegExp(`https://newtv.dev/playbooks/${expected.id}\\.md$`))
  assert.deepEqual(client.calls[0], ['playbooks', { q: 'Error: Cannot find module express', kind: 'code' }])
})

test('order 3: playbooks with a negative score are skipped', async () => {
  const client = fakeClient({ playbooks: { playbooks: [{ id: 'p0000000000000001', title: 'Bad', score: -1 }] } })
  const fix = await findFix({ detection: { rule: 'retry_loop', errorText: 'Error: x' } }, { catalog: [], client })
  assert.equal(fix.source, 'generic')
})

test('order 3: no error text searches with the goal', async () => {
  const client = fakeClient()
  await findFix({ detection: { rule: 'silent_after_failure', errorText: null }, goal: 'Build a URL shortener' }, { catalog: [], client })
  assert.deepEqual(client.calls[0], ['playbooks', { q: 'Build a URL shortener', kind: 'code' }])
})

// /v1/stuck has never returned a problem, so this problems[] shape is SYNTHETIC.
test('order 4: /v1/stuck for the last command\'s tool', async () => {
  const client = fakeClient({ stuck: { tool: 'npm', problems: [{ fix: 'Delete node_modules and the lockfile, then npm install.' }] } })
  const steps = [{ type: 'command', input: { command: 'CI=1 npm install' }, ok: false }]
  const fix = await findFix({ detection: { rule: 'retry_loop', errorText: 'npm ERR! code ERESOLVE' }, steps }, { catalog: [], client })
  assert.equal(fix.source, 'stuck')
  assert.match(fix.hint, /npm.*Delete node_modules/)
  assert.deepEqual(client.calls[1], ['stuck', 'npm'])
})

test('order 5: generic nudge when nothing else answers (real empty /v1/stuck fixture)', async () => {
  const client = fakeClient({ stuck: fixture('stuck-npm.json') })
  const detection = { stuck: true, rule: 'retry_loop', reason: 'The last 3 commands failed', errorText: 'npm ERR! code E404' }
  const fix = await findFix({ detection, steps: [{ type: 'command', input: { command: 'npm i left-padd' } }] }, { catalog: [], client })
  assert.deepEqual(fix, genericNudge([]))
  assert.deepEqual(fix, { source: 'generic', id: 'unknown', hint: 'Stop, read the full error, try a different approach.', unknown: true })
})

test('API errors fall through to the generic nudge', async () => {
  const fix = await findFix({ detection: { rule: 'retry_loop', errorText: 'Error: x' }, steps: [{ input: { command: 'npm test' } }] }, { catalog: [], client: fakeClient({ fail: true }) })
  assert.equal(fix.source, 'generic')
})

test('no client: catalog, then generic, with no network', async () => {
  assert.equal((await findFix({ detection: { rule: 'retry_loop', errorText: 'Error: x' } }, { catalog: [] })).source, 'generic')
  assert.equal((await findFix()).source, 'generic')
})

test('end to end: the synthetic retry loop finds the port fix', async () => {
  const { steps } = fixture('synthetic-retry-loop.json')
  const detection = detectStuck(steps)
  const fix = await findFix({ detection, steps }, { catalog: TEST_CATALOG })
  assert.equal(fix.id, 'port-in-use')
})

test('toolFrom: the tool a command runs', () => {
  const cases = [
    ['npm test 2>&1 | tail -40', 'npm'], ['node index.js', 'node'], ['CI=1 PORT=3000 npm start', 'npm'],
    ['npx prisma migrate dev', 'prisma'], ['sudo apt-get install -y jq', 'apt-get'], ['pnpm dlx vercel deploy', 'vercel'],
    ['./node_modules/.bin/jest', 'jest'], ['', null], [undefined, null],
  ]
  for (const [cmd, tool] of cases) assert.equal(toolFrom(cmd), tool, String(cmd))
})

// ---- related playbook on stuck-pattern comments ----

// Only the stuck pattern, so no error entry answers first.
const PATTERN_ONLY = [TEST_CATALOG[2]]
const pb = (id, title, score, extra = {}) => ({ id, title, score, summary: '', steps: [], pitfalls: [], tags: [], ...extra })

test('related: a pattern fix gets a strong playbook that mentions the error code', async () => {
  const client = fakeClient({ playbooks: { playbooks: [
    pb('p0000000000000001', 'Build a chat server', 0.5),
    pb('p0000000000000002', 'Run two Node servers side by side', 0.5, { pitfalls: ['EADDRINUSE: give each server its own PORT'] }),
  ] } })
  const detection = { stuck: true, rule: 'thrash', errorText: 'Error: listen EADDRINUSE: address already in use :::3000' }
  const fix = await findFix({ detection, steps: [] }, { catalog: PATTERN_ONLY, client })
  assert.equal(fix.source, 'catalog-pattern')
  assert.equal(fix.id, 'edit-churn')
  assert.deepEqual(fix.related, { id: 'p0000000000000002', title: 'Run two Node servers side by side', url: 'https://newtv.dev/playbooks/p0000000000000002.md' })
  assert.deepEqual(client.calls, [['playbooks', { q: detection.errorText.slice(0, 200), kind: 'code' }]])
})

test('related: a specific tool from the last command counts', async () => {
  const client = fakeClient({ playbooks: { playbooks: [pb('p0000000000000003', 'Migrate a schema', 0.5, { tags: ['prisma', 'postgres'] })] } })
  const steps = [{ type: 'command', input: { command: 'npx prisma migrate dev' }, ok: false }]
  const fix = await findFix({ detection: { rule: 'retry_loop', errorText: 'Error: P1001: Can\'t reach database server' }, steps }, { catalog: [{ id: 'loop', area: 'process', match: { rule: 'retry_loop' }, hint: 'Stop retrying.' }], client })
  assert.equal(fix.related.id, 'p0000000000000003')
})

test('related: general runners (node, npm, git...) do not count as a mention', async () => {
  const client = fakeClient({ playbooks: { playbooks: [pb('p0000000000000004', 'Set up a Node project with npm', 0.5)] } })
  const steps = [{ type: 'command', input: { command: 'npm test' }, ok: false }]
  const fix = await findFix({ detection: { rule: 'thrash', errorText: 'TypeError: x is not a function' }, steps }, { catalog: PATTERN_ONLY, client })
  assert.equal(fix.related, undefined)
})

test('related: a playbook needs a positive score', async () => {
  for (const score of [0, -0.5, undefined]) {
    const client = fakeClient({ playbooks: { playbooks: [pb('p0000000000000005', 'Fix EADDRINUSE', score)] } })
    const fix = await findFix({ detection: { rule: 'thrash', errorText: 'Error: listen EADDRINUSE :::3000' } }, { catalog: PATTERN_ONLY, client })
    assert.equal(fix.source, 'catalog-pattern')
    assert.equal(fix.related, undefined, `score ${score}`)
  }
})

test('related: real playbook results with no mention add nothing', async () => {
  const client = fakeClient({ playbooks: fixture('playbooks-node-server.json') })
  const steps = [{ type: 'command', input: { command: 'node index.js' }, ok: false }]
  const fix = await findFix({ detection: { rule: 'thrash', errorText: 'Error: listen EADDRINUSE: address already in use :::6379' }, steps }, { catalog: PATTERN_ONLY, client })
  assert.equal(fix.id, 'edit-churn')
  assert.equal(fix.related, undefined)
})

test('related: API errors or no client leave the pattern fix as it is', async () => {
  const detection = { rule: 'thrash', errorText: 'Error: listen EADDRINUSE :::3000' }
  const expected = { source: 'catalog-pattern', id: 'edit-churn', area: 'process', hint: TEST_CATALOG[2].hint }
  assert.deepEqual(await findFix({ detection }, { catalog: PATTERN_ONLY, client: fakeClient({ fail: true }) }), expected)
  assert.deepEqual(await findFix({ detection }, { catalog: PATTERN_ONLY }), expected)
})

test('related: error-text fixes do not search playbooks', async () => {
  const client = fakeClient({ playbooks: { playbooks: [pb('p0000000000000006', 'Fix EADDRINUSE', 0.5)] } })
  const fix = await findFix({ detection: { rule: 'retry_loop', errorText: 'Error: listen EADDRINUSE :::3000' } }, { catalog: TEST_CATALOG, client })
  assert.equal(fix.source, 'catalog-error')
  assert.equal(fix.related, undefined)
  assert.equal(client.calls.length, 0)
})

test('relatedPlaybook: picks the first strong one', () => {
  const list = [pb('p1', 'A', 0.5), pb('p2', 'Uses prisma', 0.5), pb('p3', 'Also prisma', 1)]
  assert.equal(relatedPlaybook(list, { errorText: 'Error: x', tool: 'prisma' }).id, 'p2')
  assert.equal(relatedPlaybook(list, { errorText: 'Error: x', tool: 'npm' }), null)
  assert.equal(relatedPlaybook([], { errorText: 'EADDRINUSE', tool: null }), null)
})

// ---- learned fixes ----

import { createMemoryStore } from '../src/store.js'

const LEARN_ERROR = 'Error: queue worker crashed: ENOSPC no space left on device'
const learnedStore = async (records) => {
  const store = createMemoryStore()
  for (const r of records) await store.save(r)
  return store
}
const worked = (runId, fixGiven, extra = {}) => ({ runId, errorText: LEARN_ERROR, fixGiven, worked: true, posted: true, ...extra })

test('learned: a fix that worked before answers after exact error text, before stuck patterns', async () => {
  const learned = await learnedStore([worked('r1', { source: 'playbook', id: 'p0000000000000009', hint: 'Clear the build cache.' })])
  const fix = await findFix({ detection: { rule: 'thrash', errorText: LEARN_ERROR } }, { catalog: TEST_CATALOG, learned })
  assert.deepEqual(fix, { source: 'learned', id: 'p0000000000000009', hint: 'Clear the build cache.', learnedFrom: 'playbook', count: 1 })
})

test('learned: exact error text in the catalog still wins', async () => {
  const learned = await learnedStore([worked('r1', { source: 'playbook', id: 'p1', hint: 'x' }, { errorText: 'Error: listen EADDRINUSE :::3000' })])
  const fix = await findFix({ detection: { rule: 'retry_loop', errorText: 'Error: listen EADDRINUSE :::4000' } }, { catalog: TEST_CATALOG, learned })
  assert.equal(fix.source, 'catalog-error')
})

test('learned: the same error with other numbers or paths matches (signature)', async () => {
  const learned = await learnedStore([worked('r1', { source: 'generic', id: 42, hint: 'Stop, read the full error.' }, { errorText: 'Error: cache at /home/a/.cache/x is locked by pid 4411' })])
  const fix = await findFix({ detection: { rule: 'thrash', errorText: 'Error: cache at /Users/b/.cache/y is locked by pid 77' } }, { catalog: TEST_CATALOG, learned })
  assert.equal(fix.source, 'learned')
  assert.equal(fix.id, '42')
})

test('learned: dry-run records and other errors are not used', async () => {
  const learned = await learnedStore([
    worked('r1', { source: 'playbook', id: 'p1', hint: 'x' }, { posted: false }),
    worked('r2', { source: 'playbook', id: 'p2', hint: 'y' }, { errorText: 'TypeError: other' }),
  ])
  const fix = await findFix({ detection: { rule: 'thrash', errorText: LEARN_ERROR } }, { catalog: TEST_CATALOG, learned })
  assert.equal(fix.source, 'catalog-pattern')
})

test('learned: a failing store falls through to the next step', async () => {
  const learned = { async bestFor() { throw new Error('db down') } }
  const fix = await findFix({ detection: { rule: 'thrash', errorText: LEARN_ERROR } }, { catalog: TEST_CATALOG, learned })
  assert.equal(fix.source, 'catalog-pattern')
})

test('learned: no error text, no lookup', async () => {
  let asked = false
  const learned = { async bestFor() { asked = true; return null } }
  await findFix({ detection: { rule: 'thrash', errorText: null } }, { catalog: TEST_CATALOG, learned })
  assert.equal(asked, false)
})
