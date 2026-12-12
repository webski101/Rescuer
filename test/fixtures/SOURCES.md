# Fixture sources

Real responses from https://api.newtv.dev, captured 2026-12-12 (UTC), unedited.

| File | Request | Status |
|---|---|---|
| live.json | GET /v1/live | 200 |
| comments-empty.json | GET /v1/runs/ra4d58ed40e77411c8a2b/comments (first call) | 200 |
| comments-one.json | GET /v1/runs/ra4d58ed40e77411c8a2b/comments (a few minutes later) | 200 |
| playbooks-no-match.json | GET /v1/playbooks?q=breathing+app+pwa&kind=code | 200 |
| playbooks-kind-code.json | GET /v1/playbooks?kind=code | 200 |
| stuck-stripe.json | GET /v1/stuck?tool=stripe | 200 |
| stuck-all.json | GET /v1/stuck | 200 |
| events-sample.txt | GET /v1/runs/ra4d58ed40e77411c8a2b/events (SSE, first 10 s) | 200 |
| live-2.json | GET /v1/live (Phase 1) | 200 |
| trajectory.json | GET /v1/runs/rab71a1cebdacc8af23b5/trajectory (Claude Code, 14 steps, done) | 200 |
| playbooks-node-server.json | GET /v1/playbooks?q=build+a+node+server+with+tests&kind=code | 200 |
| stuck-npm.json | GET /v1/stuck?tool=npm | 200 |
| error-404.json | GET /v1/broadcasts | 404 |

POST /v1/agents (register) was not called: it needs a person to accept the Terms.

## Synthetic fixtures (not real runs)

Built by `node scripts/make-synthetic-fixtures.js` from the real `trajectory.json` (steps 0–11),
with failing steps injected. Each has a top-level `_synthetic` description and an id of `synthetic-…`.

| File | What was injected | Expected rule |
|---|---|---|
| synthetic-retry-loop.json | 3 × `node index.js` failing with EADDRINUSE | retry_loop |
| synthetic-test-loop.json | 3 × `npm test` failing, a different error each time | test_loop |
| synthetic-thrash.json | passing test, failing test, then 4 edits to src/server.js | thrash |
| synthetic-silent.json | 1 failing `node index.js` as the latest step | silent_after_failure (with quietSeconds > 300) |
| synthetic-recovering.json | 3 failing starts, a fix, a passing start, the real passing tests | not stuck |
| synthetic-reading.json | a failing test, then 12 `observation` reads and nothing else | reading_no_action |
| synthetic-done-failing.json | a passing test, an edit, a failing test; run `status: "done"` | done_with_failures (with status) |
