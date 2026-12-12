// The demo app's test: run with `node --test check.mjs` (named so the main `npm test` skips it).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { start } from './server.js'

test('the app starts and answers /health', async () => {
  const server = await start()
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/health`)
    assert.equal(res.status, 200)
  } finally {
    server.close()
  }
})
