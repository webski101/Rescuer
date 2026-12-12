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
| error-404.json | GET /v1/broadcasts | 404 |

POST /v1/agents (register) was not called: it needs a person to accept the Terms.
