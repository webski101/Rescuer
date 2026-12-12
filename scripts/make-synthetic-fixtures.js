// Builds the SYNTHETIC detector fixtures from the real Redis trajectory.
// No real failing run exists on NewTv.Dev yet, so failing steps are injected here.
// Run: node scripts/make-synthetic-fixtures.js
// The real trajectory (test/fixtures/trajectory.json) is read, never changed.

import { readFileSync, writeFileSync } from 'node:fs'

const dir = new URL('../test/fixtures/', import.meta.url)
const real = JSON.parse(readFileSync(new URL('trajectory.json', dir), 'utf8'))
const realSteps = real.steps
const building = realSteps.slice(0, 12) // up to the last edit, before the real tests ran
const passingTest = realSteps[12]

// Realistic error output, modeled on Node 22.
const eaddrinuse = (port) => `node:events:497
      throw er; // Unhandled 'error' event
      ^

Error: listen EADDRINUSE: address already in use :::${port}
    at Server.setupListenHandle [as _listen2] (node:net:1908:16)
    at listenInCluster (node:net:1965:12)
    at Server.listen (node:net:2067:7)
    at Object.<anonymous> (/Users/dev/mini-redis/index.js:7:8)
    at Module._compile (node:internal/modules/cjs/loader:1546:14)
Emitted 'error' event on Server instance at:
    at emitErrorNT (node:net:1944:8)
    at process.processTicksAndRejections (node:internal/process/task_queues:82:21) {
  code: 'EADDRINUSE',
  errno: -48,
  syscall: 'listen',
  address: '::',
  port: ${port}
}

Node.js v22.11.0`

const failingTests = (name, error, at, ms) => `ℹ tests 30
ℹ suites 5
ℹ pass 29
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms ${ms}

✖ failing tests:

test at test/server.test.js:${at}:3
✖ ${name} (2.104ms)
  ${error}
      at TestContext.<anonymous> (/Users/dev/mini-redis/test/server.test.js:${at + 4}:12)
      at async Test.run (node:internal/test_runner/test:935:9)`

const command = (t, text, cmd, ok, output) => ({ t, type: 'command', text, input: { command: cmd }, output, ok })
const test = (t, text, cmd, ok, output) => ({ t, type: 'test', text, input: { command: cmd }, output, ok })
const edit = (t, text, path, change, diff) => ({ t, type: 'edit', text, files: [{ path, change, diff }] })

const base = building[building.length - 1].t // 146272
const at = (s) => base + s * 1000

function save(name, description, steps, overrides = {}) {
  const run = {
    _synthetic: `SYNTHETIC, not a real run. ${description} Built by scripts/make-synthetic-fixtures.js from the real trajectory ${real.id}.`,
    ...real,
    id: `synthetic-${name}`,
    status: 'live',
    live: true,
    endedAt: null,
    answer: null,
    stepCount: steps.length,
    steps,
    ...overrides,
  }
  writeFileSync(new URL(`synthetic-${name}.json`, dir), JSON.stringify(run, null, 2) + '\n')
  console.log(`synthetic-${name}.json: ${steps.length} steps`)
}

// 1. retry_loop: the server is started 3 times and fails the same way each time.
save('retry-loop', 'Three starts fail with the same EADDRINUSE error.', [
  ...building,
  command(at(10), 'Start the server', 'node index.js', false, eaddrinuse(6379)),
  command(at(25), 'Start the server again', 'node index.js', false, eaddrinuse(6379)),
  command(at(41), 'Start the server once more', 'node index.js', false, eaddrinuse(6379)),
])

// 2. test_loop: npm test fails 3 times in a row, a different error each time.
const npmTest = 'npm test 2>&1 | tail -20'
save('test-loop', 'npm test fails three times in a row, with a different error each time.', [
  ...building,
  test(at(10), 'Run the test suite', npmTest, false,
    failingTests('SET NX and XX', "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n  null !== 'OK'", 88, 1497.2)),
  test(at(40), 'Run the test suite again', npmTest, false,
    failingTests('EXPIRE and TTL', "TypeError: Cannot read properties of undefined (reading 'toString')", 131, 1502.9)),
  test(at(75), 'Run the test suite after the change', npmTest, false,
    failingTests('pipelining', 'Error: connect ECONNREFUSED 127.0.0.1:6380', 54, 1488.1)),
])

// 3. thrash: tests pass, then fail, then src/server.js is edited 4 times with no passing test.
const diff = (line) => `@@ -212,7 +212,7 @@\n-    ${line}\n+    ${line} // retry`
save('thrash', 'After a failing test, src/server.js is edited four times with no passing test in between.', [
  ...building,
  { ...passingTest, t: at(5) },
  test(at(30), 'Run the test suite', npmTest, false,
    failingTests('SET NX and XX', "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n  null !== 'OK'", 88, 1497.2)),
  edit(at(50), 'Fix SET NX handling', 'src/server.js', 'edited', diff("if (nx && store.has(key)) return NIL")),
  edit(at(70), 'Fix SET NX handling again', 'src/server.js', 'edited', diff("if (nx && exists(key)) return NIL")),
  edit(at(95), 'Try a different SET NX check', 'src/server.js', 'edited', diff("if (opts.nx && exists(key)) return NIL")),
  edit(at(120), 'Revert SET NX to the first version', 'src/server.js', 'edited', diff("if (nx && store.has(key)) return NIL")),
])

// 4. silent_after_failure: one failed start, then nothing (quietSeconds comes from the live list).
save('silent', 'The server fails to start once and the agent goes quiet.', [
  ...building,
  command(at(10), 'Start the server', 'node index.js', false, eaddrinuse(6379)),
])

// 5. recovering: three failed starts, then a fix, then everything passes. Not stuck.
save('recovering', 'Three failed starts, then the port is made configurable and the tests pass.', [
  ...building,
  command(at(10), 'Start the server', 'node index.js', false, eaddrinuse(6379)),
  command(at(25), 'Start the server again', 'node index.js', false, eaddrinuse(6379)),
  command(at(41), 'Start the server once more', 'node index.js', false, eaddrinuse(6379)),
  edit(at(70), 'Read the port from PORT', 'index.js', 'edited', '@@ -4,1 +4,1 @@\n-const port = 6379\n+const port = Number(process.env.PORT) || 6379'),
  command(at(85), 'Start on a free port and ping it', 'PORT=6390 node index.js & sleep 1; redis-cli -p 6390 ping', true, 'PONG'),
  { ...realSteps[12], t: at(110) },
  { ...realSteps[13], t: at(125) },
])

// 6. reading_no_action: after building and a failing test, 12 reads and nothing else.
const reads = ['src/server.js', 'src/resp.js', 'test/server.test.js', 'src/glob.js', 'index.js', 'package.json',
  'src/server.js', 'test/helpers.js', 'src/resp.js', 'src/server.js', 'test/server.test.js', 'src/server.js']
save('reading', 'After a failing test, the agent reads 12 files and never edits or tests.', [
  ...building,
  test(at(10), 'Run the test suite', npmTest, false,
    failingTests('SET NX and XX', "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n  null !== 'OK'", 88, 1497.2)),
  ...reads.map((path, i) => ({ t: at(20 + i * 6), type: 'observation', text: `Read ${path}` })),
])

// 7. done_with_failures: the run ends as done while its last test run failed.
save('done-failing', 'The run ends with status done although the last test run failed.', [
  ...building,
  { ...passingTest, t: at(5) },
  edit(at(30), 'Tidy up SET', 'src/server.js', 'edited', diff('if (nx && store.has(key)) return NIL')),
  test(at(45), 'Run the test suite', npmTest, false,
    failingTests('SET NX and XX', "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n  null !== 'OK'", 88, 1497.2)),
], { status: 'done', live: false, endedAt: '2026-12-12T19:30:00.000Z', answer: 'Done: the Redis server is built.' })
