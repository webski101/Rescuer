// Where learned fixes live: Postgres when DATABASE_URL is set, otherwise in memory (tests, local runs).
// Both stores have the same methods: save(record), bestFor(signature), list(), close().
// A record: { runId, errorText, signature, fixGiven: { source, id, hint }, worked, posted, at }.
// Never log the connection string: it holds the database password.

import { errorSignature } from './detector.js'

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS learned_fixes (
  id          bigserial PRIMARY KEY,
  run_id      text        NOT NULL,
  error_text  text,
  signature   text        NOT NULL DEFAULT '',
  fix_source  text        NOT NULL,
  fix_id      text        NOT NULL,
  fix_hint    text        NOT NULL,
  worked      boolean     NOT NULL,
  posted      boolean     NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, signature, fix_source, fix_id)
);
CREATE INDEX IF NOT EXISTS learned_fixes_lookup ON learned_fixes (signature) WHERE worked AND posted;
`

// Fills in the signature and normalizes types. Throws on a record that can't be stored.
export function toRecord(r) {
  const fix = r?.fixGiven
  if (typeof r?.runId !== 'string' || !r.runId) throw new TypeError('record needs a runId')
  if (!fix || typeof fix.source !== 'string' || fix.id === undefined || fix.id === null || typeof fix.hint !== 'string') {
    throw new TypeError('record needs fixGiven { source, id, hint }')
  }
  const errorText = typeof r.errorText === 'string' ? r.errorText : null
  return {
    runId: r.runId,
    errorText,
    signature: r.signature ?? errorSignature(errorText) ?? '',
    fixGiven: { source: fix.source, id: String(fix.id), hint: fix.hint },
    worked: r.worked === true,
    posted: r.posted === true,
    at: r.at ?? new Date().toISOString(),
  }
}

const sameKey = (a, b) => a.runId === b.runId && a.signature === b.signature
  && a.fixGiven.source === b.fixGiven.source && a.fixGiven.id === b.fixGiven.id

export function createMemoryStore() {
  const records = []
  return {
    kind: 'memory',
    // Returns true if saved, false if this run already has this fix for this error.
    async save(record) {
      const r = toRecord(record)
      if (records.some((x) => sameKey(x, r))) return false
      records.push(r)
      return true
    },
    // The fix that worked most often for this signature, counting only hints that were posted.
    async bestFor(signature) {
      if (!signature) return null
      const groups = new Map()
      for (const r of records) {
        if (r.signature !== signature || !r.worked || !r.posted) continue
        const key = `${r.fixGiven.source}\u0000${r.fixGiven.id}`
        const g = groups.get(key) ?? { fixGiven: r.fixGiven, count: 0, last: '' }
        g.count += 1
        if (r.at > g.last) { g.last = r.at; g.fixGiven = r.fixGiven }
        groups.set(key, g)
      }
      const best = [...groups.values()].sort((a, b) => b.count - a.count || (a.last < b.last ? 1 : -1))[0]
      return best ? { fixGiven: best.fixGiven, count: best.count } : null
    },
    async list() {
      return records.map((r) => structuredClone(r))
    },
    async close() {},
  }
}

// `pool` can be injected (tests); otherwise one is made from connectionString.
export async function createPgStore({ connectionString, pool } = {}) {
  const ownPool = !pool
  if (ownPool) {
    if (!connectionString) throw new Error('createPgStore needs a connectionString or a pool')
    const { default: pg } = await import('pg')
    pool = new pg.Pool({ connectionString, max: 3 })
  }
  try {
    await pool.query(SCHEMA)
  } catch (error) {
    if (ownPool) await pool.end().catch(() => {})
    throw error
  }
  const fromRow = (row) => ({
    runId: row.run_id,
    errorText: row.error_text,
    signature: row.signature,
    fixGiven: { source: row.fix_source, id: row.fix_id, hint: row.fix_hint },
    worked: row.worked,
    posted: row.posted,
    at: new Date(row.created_at).toISOString(),
  })
  return {
    kind: 'postgres',
    async save(record) {
      const r = toRecord(record)
      const res = await pool.query(
        `INSERT INTO learned_fixes (run_id, error_text, signature, fix_source, fix_id, fix_hint, worked, posted, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (run_id, signature, fix_source, fix_id) DO NOTHING`,
        [r.runId, r.errorText, r.signature, r.fixGiven.source, r.fixGiven.id, r.fixGiven.hint, r.worked, r.posted, r.at],
      )
      return res.rowCount === 1
    },
    async bestFor(signature) {
      if (!signature) return null
      const res = await pool.query(
        `SELECT fix_source, fix_id,
                (array_agg(fix_hint ORDER BY created_at DESC))[1] AS fix_hint,
                count(*)::int AS count
           FROM learned_fixes
          WHERE signature = $1 AND worked AND posted
          GROUP BY fix_source, fix_id
          ORDER BY count DESC, max(created_at) DESC
          LIMIT 1`,
        [signature],
      )
      const row = res.rows[0]
      return row ? { fixGiven: { source: row.fix_source, id: row.fix_id, hint: row.fix_hint }, count: row.count } : null
    },
    async list() {
      const res = await pool.query('SELECT * FROM learned_fixes ORDER BY id')
      return res.rows.map(fromRow)
    },
    async close() {
      await pool.end()
    },
  }
}

// Postgres when a database URL is given (default: DATABASE_URL), memory otherwise.
export async function createStore({ databaseUrl = process.env.DATABASE_URL } = {}) {
  return databaseUrl ? createPgStore({ connectionString: databaseUrl }) : createMemoryStore()
}
