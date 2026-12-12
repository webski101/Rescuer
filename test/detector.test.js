import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { detectStuck, errorLine, errorSignature, CONFIG } from '../src/detector.js'

const load = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
const healthy = load('trajectory.json') // real, untouched
const retryLoop = load('synthetic-retry-loop.json')
const testLoop = load('synthetic-test-loop.json')
const thrash = load('synthetic-thrash.json')
const silent = load('synthetic-silent.json')
const recovering = load('synthetic-recovering.json')
const reading = load('synthetic-reading.json')
const doneFailing = load('synthetic-done-failing.json')

const NOT_STUCK = { stuck: false, rule: null, reason: null, errorText: null }

// The live event stream's form: adds index, title and tool. Shuffled to check ordering.
function toLiveForm(steps) {
  const live = steps.map((s, index) => ({ index, ...s, title: s.text.slice(0, 40), tool: s.type === 'edit' ? 'edit' : 'bash' }))
  return [...live.slice(1), live[0]].reverse()
}

// Real step events from the live stream sample (test/fixtures/events-sample.txt).
function liveSampleSteps() {
  const text = readFileSync(new URL('./fixtures/events-sample.txt', import.meta.url), 'utf8')
  return text.split('\n\n')
    .filter((block) => block.startsWith('event: step\n'))
    .map((block) => JSON.parse(block.split('\n').find((l) => l.startsWith('data: ')).slice(6)))
}

test('fixtures: synthetic ones are labeled, the healthy one is real', () => {
  for (const f of [retryLoop, testLoop, thrash, silent, recovering, reading, doneFailing]) {
    assert.match(f._synthetic, /^SYNTHETIC, not a real run\./)
    assert.match(f.id, /^synthetic-/)
  }
  assert.equal(healthy._synthetic, undefined)
  assert.equal(healthy.id, 'rab71a1cebdacc8af23b5')
})

// ---- error signature ----

test('errorLine: first line matching the pattern, trimmed', () => {
  assert.equal(errorLine('ok\n  Error: boom at 3\nTypeError: later'), 'Error: boom at 3')
  assert.equal(errorLine('npm ERR! code ELIFECYCLE'), 'npm ERR! code ELIFECYCLE')
  assert.equal(errorLine('all good\nPONG'), null)
  assert.equal(errorLine(undefined), null)
})

test('errorSignature: same error with different numbers, paths, hex and times matches', () => {
  const pairs = [
    ['Error: listen EADDRINUSE: address already in use :::6379', 'Error: listen EADDRINUSE: address already in use :::6380'],
    ["Error: Cannot find module '/Users/dev/app/src/a.js'", "Error: Cannot find module '/home/ci/work/lib/b.js'"],
    ['Error: bad pointer 0x7ffd5e8a', 'Error: bad pointer 0xdeadbeef'],
    ['Error: build abc1234def failed', 'Error: build 9f8e7d6c5b failed'],
    ['2026-12-12T18:51:59.985Z Error: timeout after 3000ms', '2026-12-13T01:02:03Z Error: timeout after 5000ms'],
    ['[18:51:59] FAIL src/x.test.js', '[09:00:01] FAIL test/y.test.js'],
    ['Error: connect ECONNREFUSED 127.0.0.1:6380', 'Error: connect ECONNREFUSED 10.0.0.12:5432'],
  ]
  for (const [a, b] of pairs) {
    assert.ok(errorSignature(a), `has a signature: ${a}`)
    assert.equal(errorSignature(a), errorSignature(b), `${a}  vs  ${b}`)
  }
})

test('errorSignature: different errors differ, no error line gives null', () => {
  assert.notEqual(errorSignature('Error: listen EADDRINUSE :::6379'), errorSignature('Error: connect ECONNREFUSED 127.0.0.1:6379'))
  assert.notEqual(errorSignature("TypeError: Cannot read properties of undefined (reading 'x')"), errorSignature('AssertionError [ERR_ASSERTION]: Expected values'))
  assert.equal(errorSignature('PONG'), null)
})

test('errorLine: Node crash output gives the real error, not the "Unhandled \'error\' event" line', () => {
  const output = retryLoop.steps.at(-1).output
  assert.equal(errorLine(output), 'Error: listen EADDRINUSE: address already in use :::6379')
})

test('errorLine: prefers lines that start with an error name', () => {
  const cases = [
    ['retrying after an error\nTypeError: x is not a function', 'TypeError: x is not a function'],
    ['  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:', 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:'],
    ['build failed\nnpm ERR! code ELIFECYCLE', 'npm ERR! code ELIFECYCLE'],
    ['Compiling app (failed)\nerror[E0308]: mismatched types', 'error[E0308]: mismatched types'],
    ["src/a.ts(3,5): note\nerror TS2304: Cannot find name 'foo'.", "error TS2304: Cannot find name 'foo'."],
    ['  ✔ handles an error\nFAIL src/sum.test.js', 'FAIL src/sum.test.js'],
    ['Exception handling failed\njava.lang.NullPointerException: boom', 'java.lang.NullPointerException: boom'],
  ]
  for (const [output, expected] of cases) assert.equal(errorLine(output), expected, output)
})

test('errorLine: falls back to the pattern, skipping passing-test lines', () => {
  assert.equal(errorLine('✔ keeps going after an error (0.7ms)\nok 3 - error codes\nBuild failed with 2 errors'), 'Build failed with 2 errors')
  assert.equal(errorLine('✔ keeps going after an error (0.7ms)'), null)
})

test('errorLine: the real passing test output has no error line', () => {
  assert.equal(errorLine(healthy.steps[12].output), null)
  assert.equal(errorLine(healthy.steps[13].output), null)
})

// ---- healthy runs ----

test('healthy: the real Redis run is not stuck', () => {
  assert.deepEqual(detectStuck(healthy.steps), NOT_STUCK)
  assert.deepEqual(detectStuck(healthy.steps, { quietSeconds: 10_000 }), NOT_STUCK)
})

test('healthy: real live-stream steps are not stuck', () => {
  const steps = liveSampleSteps()
  assert.ok(steps.length > 0 && steps.every((s) => 'index' in s && 'title' in s))
  assert.ok(steps.some((s) => 'tool' in s), 'live steps carry tool (notes do not)')
  assert.deepEqual(detectStuck(steps), NOT_STUCK)
})

test('healthy: empty or missing steps are not stuck', () => {
  assert.deepEqual(detectStuck([]), NOT_STUCK)
  assert.deepEqual(detectStuck(undefined), NOT_STUCK)
})

// ---- rule 1: retry_loop ----

test('retry_loop: three command failures with one signature', () => {
  const res = detectStuck(retryLoop.steps)
  assert.equal(res.stuck, true)
  assert.equal(res.rule, 'retry_loop')
  assert.equal(res.errorText, 'Error: listen EADDRINUSE: address already in use :::6379')
  assert.match(res.reason, /3/)
})

test('retry_loop: works on live-form steps in any order', () => {
  assert.equal(detectStuck(toLiveForm(retryLoop.steps)).rule, 'retry_loop')
})

test('retry_loop: two failures are not enough', () => {
  assert.deepEqual(detectStuck(retryLoop.steps.slice(0, -1)), NOT_STUCK)
})

test('retry_loop: different signatures do not count', () => {
  const steps = structuredClone(retryLoop.steps)
  steps.at(-1).output = 'Error: Cannot find module ./missing'
  assert.notEqual(detectStuck(steps).rule, 'retry_loop')
})

test('retry_loop: failures with no error line do not count', () => {
  const steps = structuredClone(retryLoop.steps)
  for (const s of steps.slice(-3)) s.output = 'exit status 1'
  assert.deepEqual(detectStuck(steps), NOT_STUCK)
})

// ---- rule 2: test_loop ----

test('test_loop: same test command fails three times, different errors', () => {
  const res = detectStuck(testLoop.steps)
  assert.equal(res.stuck, true)
  assert.equal(res.rule, 'test_loop')
  assert.match(res.reason, /npm test/)
  assert.equal(res.errorText, 'Error: connect ECONNREFUSED 127.0.0.1:6380')
})

test('test_loop: a different test command breaks the loop', () => {
  const steps = structuredClone(testLoop.steps)
  steps.at(-1).input.command = 'node --test test/server.test.js'
  assert.deepEqual(detectStuck(steps), NOT_STUCK)
})

test('test_loop: identical errors are reported as retry_loop (rule 1 wins)', () => {
  const steps = structuredClone(testLoop.steps)
  for (const s of steps.slice(-3)) s.output = steps.at(-1).output
  assert.equal(detectStuck(steps).rule, 'retry_loop')
})

// ---- rule 3: thrash ----

test('thrash: one file edited 4 times with no passing test in between', () => {
  const res = detectStuck(thrash.steps)
  assert.equal(res.stuck, true)
  assert.equal(res.rule, 'thrash')
  assert.match(res.reason, /src\/server\.js/)
  assert.match(res.reason, /4/)
  assert.equal(res.errorText, "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:")
})

test('thrash: three edits are not enough', () => {
  assert.deepEqual(detectStuck(thrash.steps.slice(0, -1)), NOT_STUCK)
})

test('thrash: a passing test resets the count', () => {
  const steps = structuredClone(thrash.steps)
  const passing = { ...healthy.steps[12], t: steps.at(-2).t + 1 }
  steps.splice(steps.length - 1, 0, passing)
  assert.deepEqual(detectStuck(steps), NOT_STUCK)
})

test('thrash: creating a file does not count as an edit (the real run creates then edits server.js 3 times)', () => {
  const tighter = { ...CONFIG, thrash: { ...CONFIG.thrash, edits: 3 } }
  assert.equal(detectStuck(healthy.steps.slice(0, 12), { config: tighter }).rule, 'thrash')
  assert.deepEqual(detectStuck(healthy.steps.slice(0, 12)), NOT_STUCK)
})

// ---- rule 4: silent_after_failure ----

test('silent_after_failure: latest step failed and quiet for over 300 s', () => {
  const res = detectStuck(silent.steps, { quietSeconds: 301 })
  assert.equal(res.stuck, true)
  assert.equal(res.rule, 'silent_after_failure')
  assert.match(res.reason, /301/)
  assert.equal(res.errorText, 'Error: listen EADDRINUSE: address already in use :::6379')
})

test('silent_after_failure: needs quietSeconds over the threshold', () => {
  assert.deepEqual(detectStuck(silent.steps), NOT_STUCK)
  assert.deepEqual(detectStuck(silent.steps, { quietSeconds: 300 }), NOT_STUCK)
})

test('silent_after_failure: not when the latest step passed or has no ok', () => {
  assert.deepEqual(detectStuck(recovering.steps, { quietSeconds: 900 }), NOT_STUCK)
  assert.deepEqual(detectStuck(healthy.steps.slice(0, 12), { quietSeconds: 900 }), NOT_STUCK)
})

// ---- recovering ----

test('recovering: stuck during the retries, not stuck once a command passes', () => {
  assert.equal(detectStuck(recovering.steps.slice(0, 15)).rule, 'retry_loop')
  assert.deepEqual(detectStuck(recovering.steps.slice(0, 17)), NOT_STUCK)
  assert.deepEqual(detectStuck(recovering.steps), NOT_STUCK)
})

// ---- config ----

test('CONFIG holds every threshold', () => {
  assert.deepEqual(CONFIG, {
    retryLoop: { steps: 3 },
    testLoop: { steps: 3 },
    thrash: { edits: 4 },
    silentAfterFailure: { quietSeconds: 300 },
    readingNoAction: { reads: 12 },
  })
})

// ---- rule 5: reading_no_action ----

test('reading_no_action: 12 reads since the last edit or test', () => {
  const res = detectStuck(reading.steps)
  assert.equal(res.stuck, true)
  assert.equal(res.rule, 'reading_no_action')
  assert.match(res.reason, /12/)
  assert.equal(res.errorText, null)
})

test('reading_no_action: 11 reads are not enough', () => {
  assert.deepEqual(detectStuck(reading.steps.slice(0, -1)), NOT_STUCK)
})

test('reading_no_action: an edit resets the count', () => {
  const steps = structuredClone(reading.steps)
  steps.splice(-3, 0, { t: steps.at(-4).t + 1, type: 'edit', text: 'Edited src/resp.js', files: [{ path: 'src/resp.js', change: 'edited' }] })
  assert.deepEqual(detectStuck(steps), NOT_STUCK)
})

test('reading_no_action: exploring before the first edit or test is fine', () => {
  const steps = Array.from({ length: 20 }, (_, i) => ({ t: i * 1000, type: 'observation', text: `Read file${i}.js` }))
  assert.deepEqual(detectStuck(steps), NOT_STUCK)
})

// ---- rule 6: done_with_failures ----

test('done_with_failures: status done while the last test failed', () => {
  const res = detectStuck(doneFailing.steps, { status: doneFailing.status })
  assert.equal(res.stuck, true)
  assert.equal(res.rule, 'done_with_failures')
  assert.equal(res.errorText, 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:')
})

test('done_with_failures: needs status done', () => {
  assert.deepEqual(detectStuck(doneFailing.steps), NOT_STUCK)
  assert.deepEqual(detectStuck(doneFailing.steps, { status: 'live' }), NOT_STUCK)
})

test('done_with_failures: the real run ended done with passing tests', () => {
  assert.equal(healthy.status, 'done')
  assert.deepEqual(detectStuck(healthy.steps, { status: healthy.status }), NOT_STUCK)
})
