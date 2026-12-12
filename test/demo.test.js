import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { rescuerComments, portFromHint } from '../demo/stuck-agent.mjs'
import { detectStuck } from '../src/detector.js'
import { findFix } from '../src/fixes.js'
import { formatComment } from '../src/poster.js'
import { createMemoryStore } from '../src/store.js'

const appDir = fileURLToPath(new URL('../demo/app/', import.meta.url))
const env = { ...process.env }
delete env.NODE_USE_ENV_PROXY
delete env.NODE_TEST_CONTEXT // run the inner `node --test` on its own, not as a child of this runner

function check(port) {
  const r = spawnSync(process.execPath, ['--test', 'check.mjs'], { cwd: appDir, env: { ...env, PORT: String(port) }, encoding: 'utf8', timeout: 30_000 })
  return { ok: r.status === 0, output: `${r.stdout}${r.stderr}` }
}

test('demo: rescuerComments finds comments by Rescuer only', () => {
  const comments = [
    { n: 0, name: 'viewer', handle: null, text: 'nice' },
    { n: 1, name: 'Rescuer', handle: 'rescuer', text: 'Port taken… e.g. PORT=3001.\n— Rescuer' },
    { n: 2, name: 'someone', handle: null, text: 'Try again\n— Rescuer' },
  ]
  assert.deepEqual(rescuerComments(comments).map((c) => c.n), [1, 2])
  assert.deepEqual(rescuerComments(undefined), [])
})

test('demo: portFromHint reads PORT=… from a hint', () => {
  assert.equal(portFromHint('start on another port, e.g. PORT=3001.'), 3001)
  assert.equal(portFromHint('no port here'), null)
  assert.equal(portFromHint('PORT=99999'), null)
})

test('demo: a held port makes the real check fail three times; Rescuer detects it and its hint names a free port', async () => {
  const holder = http.createServer()
  await new Promise((r) => holder.listen(0, '127.0.0.1', r))
  const port = holder.address().port
  try {
    const runs = [check(port), check(port), check(port)]
    for (const r of runs) {
      assert.equal(r.ok, false)
      assert.match(r.output, /EADDRINUSE/)
    }
    const steps = runs.map((r, i) => ({ t: 10_000 * (i + 1), type: 'test', text: i ? 'Run the tests again' : 'Run the tests', input: { command: 'node --test check.mjs' }, output: r.output.slice(-1500), ok: false }))
    const detection = detectStuck(steps, { quietSeconds: 20, status: 'live' })
    assert.equal(detection.stuck, true)
    assert.match(detection.errorText, /EADDRINUSE/)

    const client = { async searchPlaybooks() { return { playbooks: [], total: 0 } }, async stuckLookup() { return { problems: [] } } }
    const fix = await findFix({ detection, steps, goal: 'Rescuer demo' }, { client, learned: createMemoryStore() })
    assert.equal(fix.source, 'catalog-error')
    assert.equal(fix.id, 13)
    const comment = formatComment(fix, detection)
    assert.equal(portFromHint(comment), 3001)
  } finally {
    holder.close()
  }
})

test('demo: the check passes on a free port', () => {
  const r = check(0)
  assert.equal(r.ok, true, r.output)
})
