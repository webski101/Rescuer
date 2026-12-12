import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore, createPgStore, createStore, toRecord } from '../src/store.js'
import { errorSignature } from '../src/detector.js'

// Real Postgres only when TEST_DATABASE_URL is set (never DATABASE_URL: tests wipe the table).
const PG_URL = process.env.TEST_DATABASE_URL

const PORT = 'Error: listen EADDRINUSE: address already in use :::3000'
const PORT_OTHER = 'Error: listen EADDRINUSE: address already in use :::6379' // same signature
const fix36 = { source: 'catalog-pattern', id: 36, hint: 'Stop retrying.' }
const fixPb = { source: 'playbook', id: 'p0000000000000001', hint: 'See the playbook.' }

function contract(name, make, { skip } = {}) {
  describe(`store contract: ${name}`, { skip }, () => {
    test('save fills in the signature and stores ids as text', async () => {
      const store = await make()
      try {
        assert.equal(await store.save({ runId: 'r1', errorText: PORT, fixGiven: fix36, worked: true, posted: true }), true)
        const [r] = await store.list()
        assert.equal(r.signature, errorSignature(PORT))
        assert.deepEqual(r.fixGiven, { source: 'catalog-pattern', id: '36', hint: 'Stop retrying.' })
        assert.equal(r.worked, true)
        assert.equal(r.posted, true)
        assert.equal(r.errorText, PORT)
      } finally { await store.close() }
    })

    test('the same run, error and fix is saved once', async () => {
      const store = await make()
      try {
        assert.equal(await store.save({ runId: 'r1', errorText: PORT, fixGiven: fix36, worked: true, posted: true }), true)
        assert.equal(await store.save({ runId: 'r1', errorText: PORT_OTHER, fixGiven: fix36, worked: true, posted: true }), false)
        assert.equal((await store.list()).length, 1)
      } finally { await store.close() }
    })

    test('bestFor: the fix that worked most often for the signature', async () => {
      const store = await make()
      try {
        await store.save({ runId: 'r1', errorText: PORT, fixGiven: fix36, worked: true, posted: true, at: '2026-12-12T10:00:00.000Z' })
        await store.save({ runId: 'r2', errorText: PORT, fixGiven: fixPb, worked: true, posted: true, at: '2026-12-12T11:00:00.000Z' })
        await store.save({ runId: 'r3', errorText: PORT_OTHER, fixGiven: fixPb, worked: true, posted: true, at: '2026-12-12T12:00:00.000Z' })
        assert.deepEqual(await store.bestFor(errorSignature(PORT)), { fixGiven: { ...fixPb }, count: 2 })
      } finally { await store.close() }
    })

    test('bestFor: ties go to the most recent', async () => {
      const store = await make()
      try {
        await store.save({ runId: 'r1', errorText: PORT, fixGiven: fixPb, worked: true, posted: true, at: '2026-12-12T10:00:00.000Z' })
        await store.save({ runId: 'r2', errorText: PORT, fixGiven: fix36, worked: true, posted: true, at: '2026-12-12T11:00:00.000Z' })
        assert.equal((await store.bestFor(errorSignature(PORT))).fixGiven.id, '36')
      } finally { await store.close() }
    })

    test('bestFor: ignores dry-run (not posted) and not-worked records, and other errors', async () => {
      const store = await make()
      try {
        await store.save({ runId: 'r1', errorText: PORT, fixGiven: fix36, worked: true, posted: false })
        await store.save({ runId: 'r2', errorText: PORT, fixGiven: fixPb, worked: false, posted: true })
        await store.save({ runId: 'r3', errorText: 'TypeError: x is not a function', fixGiven: fix36, worked: true, posted: true })
        assert.equal(await store.bestFor(errorSignature(PORT)), null)
        assert.equal(await store.bestFor(null), null)
        assert.equal(await store.bestFor(''), null)
      } finally { await store.close() }
    })

    test('a record without error text is stored with an empty signature and never matched', async () => {
      const store = await make()
      try {
        await store.save({ runId: 'r1', errorText: null, fixGiven: fix36, worked: true, posted: true })
        assert.equal((await store.list())[0].signature, '')
        assert.equal(await store.bestFor(''), null)
      } finally { await store.close() }
    })
  })
}

contract('memory', async () => createMemoryStore())
contract('postgres', async () => {
  const store = await createPgStore({ connectionString: PG_URL })
  const { default: pg } = await import('pg')
  const c = new pg.Client({ connectionString: PG_URL })
  await c.connect()
  await c.query('TRUNCATE learned_fixes')
  await c.end()
  return store
}, { skip: PG_URL ? false : 'set TEST_DATABASE_URL to run against Postgres' })

test('toRecord: rejects records it cannot store', () => {
  assert.throws(() => toRecord({ errorText: PORT, fixGiven: fix36 }), /runId/)
  assert.throws(() => toRecord({ runId: 'r1', fixGiven: { source: 'x' } }), /fixGiven/)
  assert.equal(toRecord({ runId: 'r1', fixGiven: fix36 }).worked, false)
})

test('createStore: memory without a database URL', async () => {
  const store = await createStore({ databaseUrl: '' })
  assert.equal(store.kind, 'memory')
})

test('createPgStore: creates its table on start (fake pool)', async () => {
  const queries = []
  const pool = { async query(sql) { queries.push(sql); return { rows: [], rowCount: 0 } }, async end() {} }
  const store = await createPgStore({ pool })
  assert.equal(store.kind, 'postgres')
  assert.match(queries[0], /CREATE TABLE IF NOT EXISTS learned_fixes/)
  await assert.rejects(() => createPgStore({}), /connectionString or a pool/)
})
