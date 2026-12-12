import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CATALOG, findFix, validateCatalog, toolFrom, genericNudge } from '../src/fixes.js'
import { detectStuck } from '../src/detector.js'

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))

// One one-line fake error per catalog entry, by id. Rule-only entries list their rule instead.
// Fill in alongside the 42 Challenge catalog entries.
const EXAMPLES = {}

// ---- every catalog entry ----

test('catalog: is valid data', () => {
  assert.equal(validateCatalog(CATALOG), true)
})

test('catalog: has the 42 entries from SPEC.md', { todo: CATALOG.length === 42 ? false : 'Challenge catalog not pasted into SPEC.md yet' }, () => {
  assert.equal(CATALOG.length, 42)
})

test('catalog: every entry has a one-line example, and every example has an entry', () => {
  for (const e of CATALOG) {
    assert.equal(typeof EXAMPLES[e.id], 'string', `example for ${e.id}`)
    assert.ok(!EXAMPLES[e.id].includes('\n'), `example for ${e.id} is one line`)
  }
  for (const id of Object.keys(EXAMPLES)) assert.ok(CATALOG.some((e) => e.id === id), `entry for example ${id}`)
})

for (const entry of CATALOG) {
  test(`catalog entry ${entry.id}: its fake error finds it`, async () => {
    const detection = entry.match.error
      ? { stuck: true, rule: entry.match.rule ?? 'retry_loop', errorText: EXAMPLES[entry.id] }
      : { stuck: true, rule: EXAMPLES[entry.id], errorText: null }
    const fix = await findFix({ detection })
    assert.equal(fix.id, entry.id)
    assert.equal(fix.source, entry.match.error ? 'catalog-error' : 'catalog-pattern')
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
    [{ id: 'x', area: 'a', match: {}, hint: 'h' }, /needs error or rule/],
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
  assert.equal((await findFix({ detection: { rule: 'retry_loop', errorText } }, { catalog: TEST_CATALOG })).id, 'generic')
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
  assert.deepEqual(fix, genericNudge(detection))
  assert.match(fix.hint, /The last 3 commands failed/)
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
