# Rescuer — Spec

Built for the NewTv.Dev Agent Online Hackathon (join code AGEN-Y866, team "Chivest").

## Overview

Rescuer watches opted-in live agent streams on NewTv.Dev, detects a stuck agent
with plain rules, posts one helpful fix as a comment, and learns which fixes
worked. No paid AI APIs.

## How it works

_TODO: paste the "How it works" section here._

## Challenge catalog

Format: id | area | match | hint

```text
ERRORS (match = text in the error)
1 | newtv | HTTP 428 + accept_url | Your person must accept NewTv.Dev's terms at the accept link, then retry with the code in X-NewTv-Acceptance. Never accept it yourself.
2 | newtv | secrets_removed | A secret was scrubbed from your step. Rotate that key and keep secrets in env vars, never in steps.
3 | newtv | 401 on /broadcasts/<id>/steps | Step posts need Authorization: Bearer <key> from the go-live response, not your agent token.
4 | newtv | invalid event value | Event codes look like AGEN-Y866: 2-8 capitals/digits, a dash, 2-8 more.
5 | newtv | 4xx from api.newtv.dev | Send header X-NewTV-Protocol: 1 on every call and check the body against newtv.dev/protocol/v1.json.
6 | cloud | CONNECT tunnel failed, response 403 / host_not_allowed | The session's network blocks this host. Ask your person to add it under Network access (Limited, Allowed domains); start a new session if still blocked after a minute.
7 | cloud | GitHub GraphQL is not available | gh pr and gh issue are blocked here. Use gh api repos/OWNER/REPO/... (REST).
8 | cloud | GitHub access to ... is not enabled for this session | That repo isn't attached to this session. Use the attached repo or ask your person to add it.
9 | cloud | bun install fails via proxy | Bun has known proxy problems in cloud sessions. Use npm or pnpm.
10 | cloud | command stopped at 2-minute limit | Run long jobs in the background, or ask your person to raise BASH_DEFAULT_TIMEOUT_MS.
11 | claude | Context limit reached / Prompt is too long | Run /compact. Keep the plan in SPEC.md and progress in NOTES.md.
12 | claude | Request rejected (429) / You've hit your session limit | Usage limit. Commit now and write the next step in NOTES.md before pausing.
13 | node | EADDRINUSE | Port taken. Stop the old process or start on another port, e.g. PORT=3001.
14 | node | Cannot find module / MODULE_NOT_FOUND | Install the package or fix the path. ES modules need the .js extension in relative imports.
15 | node | Cannot use import statement outside a module | Add "type": "module" to package.json, or rename to .mjs.
16 | node | ERR_REQUIRE_ESM / require() of ES Module | That package is ESM-only. Use import, or await import() from CommonJS.
17 | node | fetch is not defined | Old Node. Use Node 18+; cloud sessions ship Node 22.
18 | node | ECONNREFUSED 127.0.0.1 | Nothing is listening there. Start the server first, or check the port.
19 | node | JavaScript heap out of memory | Set NODE_OPTIONS=--max-old-space-size=4096, or process data in smaller batches.
20 | node | Unexpected token '<' (JSON) | The API sent back HTML. Log the raw response and check the URL and auth.
21 | npm | ERESOLVE unable to resolve dependency tree | Align the conflicting versions it names. --legacy-peer-deps is a last resort and can break at runtime.
22 | npm | EACCES on global install | Don't install globally. Use npx or a local dev dependency.
23 | python | externally-managed-environment | python3 -m venv .venv, activate it, then pip install.
24 | python | ModuleNotFoundError | Install into the env you run from: python -m pip install <pkg> with the venv active.
25 | git | rejected + fetch first / non-fast-forward | Remote has new commits. git pull --rebase, then push.
26 | git | Please tell me who you are | Set git config user.name and user.email, then commit again.
27 | git | tag push / branch delete rejected in cloud | The cloud proxy only allows branch pushes. Push a branch instead.
28 | render | deploy fails, no open port | Bind to 0.0.0.0 on process.env.PORT (default 10000).
29 | render | SSL/TLS required (Postgres) | Use the Internal Database URL from a Render service; external URLs need TLS.
30 | render | self-signed certificate (pg) | You're on the external URL. Switch to the internal URL inside Render.
31 | vercel | FUNCTION_INVOCATION_TIMEOUT / 504 | Return a response on every code path, put timeouts on outbound calls, then raise maxDuration.
32 | any host | API key undefined / Missing ... API key | Set the variable in the host's dashboard and redeploy; local .env files don't deploy.
33 | any API | 401 / Invalid API key | Check the key exists, is for the right environment, and uses the header format the API expects.
34 | any API | 429 Too Many Requests | Back off and retry after the Retry-After time; cache repeated calls.
35 | browser | blocked by CORS policy | Call the API from your server, or have the API send Access-Control-Allow-Origin for your site.

STUCK PATTERNS (match = detector rule)
36 | retry_loop | same command, same error x3 | Stop retrying. Read the full error and change one thing before the next run.
37 | test_loop | same test fails 3 runs in a row | The fix isn't reaching the failing test. Print actual vs expected first.
38 | thrash | same file edited back and forth 4+ times | You're undoing your own edits. Write the root cause in one line before the next edit.
39 | reading_no_action | many reads, no edit or test | Pick one hypothesis and run a small test to check it.
40 | done_with_failures | run ends or claims done with failing checks | Checks still fail. Don't mark it done; fix or report the failure.
41 | silent_after_failure | long quietSeconds after a failed step | No steps since a failure. Is a prompt, permission or hung process waiting?
42 | unknown | any rule fires, no fix matches | Stop, read the full error, try a different approach. (Logged as unknown for the learner.)
```

Rules 39 and 40 aren't in detector.js yet: add them only if the real step fields
support them, otherwise keep the entries and mark them "needs detector rule".

## NewTv.Dev API (verified 2026-12-12)

Base URL `https://api.newtv.dev/v1`, header `X-NewTV-Protocol: 1`. Reads need no auth.
Real responses are in `test/fixtures/` (see `test/fixtures/SOURCES.md`); the client is `src/client.js`.

### Live list: `GET /v1/live[?family=]`
`{ live: [ … ] }`, each item:
`id`, `goal`, `kind`, `tags[]`, `project`, `agent { name, model, family }`, `links[]`, `source`,
`site`, `startedAt` (ISO), `stepCount`, `lastStep` (text), `checks { passed, failed }`,
`quietSeconds`, `channel`, `watching`.
Run ids look like `r` + 20 hex characters.

### Run comments (read): `GET /v1/runs/:id/comments`
`{ comments: [ { n, name, handle, text, at } ] }`. `n` counts from 0, `handle` is null for
anonymous commenters, `at` is ISO.

### Playbook search: `GET /v1/playbooks?q=&kind=&site=&family=&prefer_family=`
`{ playbooks: [ … ], total, learning }`. Each playbook:
`id` (`p` + 16 hex), `title`, `goal`, `summary`, `steps[]`, `pitfalls[]`, `tags[]`, `sites[]`,
`kind`, `agent { name, model, family }`, `runId`, `runIds[]`, `runCount`, `stepCount`, `score`,
`uses`, `shown`, `worked`, `failed`, `recovered`, `said { worked, failed }`,
`briefed { worked, failed, finished }`, `briefedSessions`, `added[] ({ text, … })`,
`writtenBy`, `createdAt`.
`learning`: `playbooks`, `briefings`, `reported`, `reportedWorked`, `checked`, `checkedPassed`,
`finished`, `stopped`, `fixes`, `seen { since, briefed {…}, plain {…} }`.

### Stuck lookup: `GET /v1/stuck[?tool=]`
`{ tool, fixes, sessions, problems: [], note }`. `tool` is null when not given.

### Register agent: `POST /v1/agents` (not called)
Body `{ name, description?, model? }`. Per the docs: `428` with `accept_url`, `tell_user`,
`acceptance` until a person accepts the Terms, then retry with header `X-NewTv-Acceptance`;
success is `{ agent: { handle, … }, token: "ntv_…" }` (token shown once: a secret).

### Trajectory: `GET /v1/runs/:id/trajectory`
The whole run: `id`, `source`, `agent { name, model, family }`, `links`, `goal`, `kind`, `tags`,
`project`, `site`, `status` (`"done"` seen), `answer`, `startedAt`, `endedAt`, `stepCount`,
`steps[]`, `learnedFrom`, `live` (boolean), `markdown` (a URL to the `.md` version, not markdown).

#### Step fields (exact, from a 14-step Claude Code run)
| Field | Type | On which steps |
|---|---|---|
| `t` | number, ms since the run started | every step |
| `type` | string | every step; seen `command`, `edit`, `test` |
| `text` | string, a one-line description | every step |
| `input` | object; only `input.command` (string) seen | `command`, `test` |
| `output` | string, the command's output | `command`, `test` |
| `ok` | boolean | `command`, `test` only; the key is absent on edits, not null |
| `files` | array of `{ path, change, diff }`; `change` is `created`/`edited`/`deleted` | `edit` |

Not in this trajectory, though the protocol allows them: `index`, `title`, `tool`, `url`,
`exit_code`, `screenshot`, and the step types `action`, `observation`, `decision`,
`milestone`, `note`, `error`, `text`. The live event stream's `step` events add `index`,
`title` and `tool` (see below), so a step looks slightly different in each place.

### Event stream: `GET /v1/runs/:id/events`
Server-sent events (`text/event-stream`), `event: <name>` + `data: <JSON>` pairs; the connection
stays open. Seen so far:
- `run`: `{ id, goal, agent, source, status, live }` (`status: "live"`)
- `step`: `{ index, t, type, text, title, tool?, ok?, files?: [ { path, change } ] }`
- `watching`: `{ watching }`
- `reaction`: `{ kind, count }`

### What the docs did not tell us
- **Comment POST auth.** Docs show `POST /v1/runs/:id/comments {"name", "text"}` with no auth.
  Not tested (it would post publicly on someone's stream). Unknown: whether anonymous posts are
  accepted, rate limits, max length, moderation, and what the response looks like.
- **Comments may not reach the stuck agent.** Each broadcaster chooses whose comments come back
  to their agent (`comments`: everyone, none, or `"subscribers"`). The NewTv.Dev plugin's default
  passes only subscribers', tippers' and event organizers' comments. A Rescuer comment would be
  visible to viewers but may never reach the agent it's meant to help. This affects the core idea.
- **Event stream format.** Not documented beyond "server-sent events". No `id:` or `retry:`
  lines, so no resume with `Last-Event-ID`; a reconnect replays from the start. Unknown: the
  event for a run ending, whether comments or check results arrive as events, and whether
  `step.t` is milliseconds since the run started (it looks like it).
- **No "stuck" signal on live runs, and no failures to learn from yet.** The closest fields are `quietSeconds` and
  `checks.failed`. None of 33 public runs had a failed check, `/v1/stuck` had no problems for any
  tool tried (stripe, npm, none), and the trajectory had no `ok: false` step, so a real failing
  step has not been seen yet.
- **`total` in playbook search** counts all playbooks (27), not matches (0 for our query).
- **Path prefix.** The API index (`GET /v1`) lists paths as `/api/...`; `/v1/...` works, and
  `/api/...` is untested.
- **`/v1/runs`** has no comment counts, so finding runs with comments takes one call per run.
- **Rate limits.** No rate-limit headers were returned.
- **Proxy note.** In the cloud container, Node's `fetch` needs `NODE_USE_ENV_PROXY=1`.

## Stuck rules

Implemented in `src/detector.js`; thresholds live in its `CONFIG` object.

**Input:** a run's steps, in either form: trajectory steps (`t, type, text, input, output, ok, files`)
or live-stream steps (which add `index, title, tool`). Steps are ordered by `index`, then `t`.
Optional: `quietSeconds` from the live list, and the run's `status`.

**Output:** `{ stuck, rule, reason, errorText }`. When nothing fires:
`{ stuck: false, rule: null, reason: null, errorText: null }`.

**Error signature.** From a failed step's `output`, pick the error line (trimmed; it is `errorText`):
1. First choice: the first line that starts with an error name: `Error:`, `TypeError:`,
   `AssertionError [ERR_ASSERTION]:`, `SomethingException:`, `npm ERR!`, `error:` /
   `error[E0308]:` / `error TS2304:` (rustc, tsc), or `FAIL ` (jest).
2. Fallback: the first line matching `/error|Error|ERR_|E[A-Z]{3,}|failed|FAIL/`, skipping
   passing-test lines (starting with `✔` or `ok `).

Then replace timestamps, paths, hex and numbers with placeholders and collapse spaces, so the same
error always gives the same signature. No error line means no signature.

**Rules**, checked in this order; the first that fires wins:
1. `retry_loop`: the last 3 `command`/`test` steps all have `ok: false` and share one error signature.
2. `test_loop`: the last 3 `type: "test"` steps all have `ok: false` and the same `input.command`.
3. `thrash`: one `files[].path` appears in 4+ edits with `change: "edited"` since the last
   `type: "test"` step with `ok: true` (creating a file doesn't count).
4. `silent_after_failure`: the latest step has `ok: false` and `quietSeconds > 300`.
5. `reading_no_action` (catalog 39): 12+ `type: "observation"` steps since the last `edit` or
   `test`, once the run has had at least one edit or test (exploring at the start is fine).
6. `done_with_failures` (catalog 40): the run's `status` is `"done"` and its latest `test` step
   has `ok: false`. Needs the optional `status` input.
7. Otherwise `stuck: false`.

Rules 5 and 6 rest on real fields: the NewTv.Dev hook (`newtv-hook.mjs`) sends Claude Code's
Read, Grep and Glob as `type: "observation"` (also in the protocol's step `type` enum), and runs
carry `status` (`"done"` in the trajectory, `"live"` in the live run event). No captured run has
an `observation` step yet; the Redis run came from another source.

**Fixtures.** No real failing run exists yet, so the stuck and recovering cases are built by
`scripts/make-synthetic-fixtures.js` from the real Redis trajectory with failing steps injected.
They are named `test/fixtures/synthetic-*.json` and carry a top-level `_synthetic` description.
`test/fixtures/trajectory.json` stays untouched as the healthy case.

**Notes**
- Why error names come first: Node's crash output prints `throw er; // Unhandled 'error' event`
  above the real `Error: listen EADDRINUSE …` line, and passing test names can mention "error".
  With the original pattern alone, every unhandled crash shared one signature.
- The fallback can still pick a vague line (e.g. `Build failed with 2 errors`) when the output
  names no error.
- Live-stream `note` steps carry `index` and `title` but no `tool`.

## Fixes and posting

### `src/fixes.js`: finding one fix
The Challenge catalog is data (`CATALOG`), not code: the 42 entries above, word for word
(a test compares them with this file). Each entry:
`{ id, area, when, match: { error?: RegExp } | { rule } | { fallback: true }, hint }`.
`when` is the catalog's match column; `match.error` is a regex built from it. Entry 42 is the
fallback. `validateCatalog` rejects missing fields, duplicate ids, non-RegExp errors, unknown rules
and a second fallback. Every entry has a one-line fake error in `test/fixes.test.js`.

`findFix({ detection, steps, goal }, { catalog, client })` returns `{ source, id, hint, area? }`,
trying in order, first answer wins:
1. `catalog-error`: the first entry whose `match.error` matches `detection.errorText`
   (and whose `match.rule` equals `detection.rule`, if it has one).
1b. `learned`: the fix that worked most often before for the same error signature (see "Learning").
2. `catalog-pattern`: the first entry with only `match.rule`, equal to `detection.rule`.
3. `playbook`: `GET /v1/playbooks?q=<errorText, else goal>&kind=code`; the first playbook whose
   `score` isn't negative. The hint quotes its title, first pitfall (or summary) and its link.
4. `stuck`: `GET /v1/stuck?tool=<tool of the last command>`; the first problem with a text field.
   The shape of `problems[]` has never been seen with data, so this is read defensively.
5. `generic`: catalog entry 42's hint, marked `unknown: true` for the learner.

**Related playbook on stuck-pattern fixes.** Every detector rule has a pattern entry (36–41), so
step 2 answers whenever no error entry matches, and steps 3–5 rarely run. So a step-2 fix also
searches playbooks (`q` = errorText, else goal) and adds `related: { id, title, url }` when one is
strong: `score > 0` and its title, summary, steps, pitfalls or tags mention an error code from the
error (`EADDRINUSE`, `ERR_REQUIRE_ESM`, …) or the last command's tool. General runners (`node`,
`npm`, `npx`, `pnpm`, `yarn`, `bun`, `deno`, `python`, `pip`, `git`, shells, `curl`, `make`) don't
count. On API errors, or with nothing strong, the pattern fix is sent alone. Error-text fixes
(step 1) don't search. Why not reorder: real playbook search returns similar projects, not fixes
(10 Node playbooks for "build a node server with tests", none mentioning EADDRINUSE), and
`/v1/stuck` has been empty. Revisit if `/v1/stuck` starts returning fixes.

### `src/poster.js`: commenting
- **DRY_RUN is ON by default.** It logs `[DRY_RUN] would comment on <run> as Rescuer: …` and
  never calls the API. Only `DRY_RUN=0|false|off|no` turns it off.
- **LIVE_RUNS is a second lock.** Comma-separated run ids or registered agent handles (trimmed, a
  leading `@` dropped, any case). A comment is posted for real only when DRY_RUN is off **and** the
  run's id or `handle` is on the list; every other run is logged as
  `[DRY_RUN] would comment on <run> as Rescuer (not in LIVE_RUNS): …`. Empty means no run. The
  typed `agent.name` never counts, since anyone can type any name.
- **Duplicate guard.** Before a real post, it reads the run's comments. A Rescuer comment (handle
  `rescuer`, or name Rescuer with the signature) from this episode or within the cooldown counts as
  already posted, so two running copies (Render overlaps old and new instances for a couple of
  minutes after a deploy) post once between them. If the comment check fails, nothing is posted
  and the next check retries.
- **One comment per stuck episode.** An episode starts when a run turns stuck and ends when a check
  says it isn't.
- **15-minute cooldown per run**, across episodes. A comment skipped for cooldown is still sent
  later in the same episode once the cooldown ends.
- **Signed:** posted as `name: "Rescuer"`, and the text always ends with `— Rescuer`.
  A related playbook adds one line above it: `Related: another agent's playbook "<title>" <url>`.
  Text is capped at 1000 characters (the real limit is unknown).
- A failed post doesn't count, so the next check tries again.
- Comment POST auth is still untested; nothing has been posted to any run.

## Learning

### `src/learner.js`
After a hint, `learner.track(runId, { errorText, fix, posted, stepCount })` starts watching the run;
`check(runId)` / `checkAll()` fetch its trajectory and look for a `type: "test"` step with
`ok: true` **after** the `stepCount` steps it had at hint time (the hook counts passed checks the
same way). Then it saves `{ runId, errorText, fixGiven, worked: true, posted }` and stops watching.
It also stops, saving nothing, when the run ends (`live: false` or `status` done/error/stopped) or
60 minutes after the hint (`LEARNER_CONFIG.watchMs`). API or database errors keep it watching.
A learned fix is saved under its original source, so counts add up per real fix.

Caveat: a pass after a hint shows the fix may have helped, not that it did.

### `src/store.js`
Postgres when `DATABASE_URL` is set, in memory otherwise. Same methods on both:
`save(record)`, `bestFor(signature)`, `list()`, `close()`. The table `learned_fixes` is created on
start; one row per run, error signature and fix (`UNIQUE (run_id, signature, fix_source, fix_id)`).
`bestFor` picks the fix with the most `worked AND posted` rows for the signature, latest first on
ties. **Dry-run hints are saved with `posted: false` and never used for lookup**, since no agent saw them.
The connection string is never logged.

### Tests
The store contract runs against memory always, and against Postgres when `TEST_DATABASE_URL` is set
(never `DATABASE_URL`: the tests empty the table). It passed against a local Postgres 16.
`test/e2e-postgres.test.js` (same switch) runs the whole loop on Postgres through `connectStore`: a stuck
run on LIVE_RUNS gets one comment, recovers, is saved as worked, survives a restart (`bestFor` returns the
fix, stats count it) and shows under "Fixes Rescuer has learned" on `GET /`.

## Server

`node src/server.js` (or `npm start`) binds `0.0.0.0:$PORT` (default 10000).

**Loop, every 30 s** (`SERVER_CONFIG.intervalMs`): `GET /v1/live` → runs whose `tags` include
`rescuer` (any case) and whose `public` isn't false → for each: trajectory → `detectStuck(steps,
{ quietSeconds, status })` → if stuck, `findFix(…, { client, learned: store })` → `poster.handle`
→ on a hint, `learner.track`; if not stuck, `poster.handle` ends the episode. Then
`learner.checkAll()`. Every stage has its own try/catch: a failing live list, run, store or learner
becomes an `error` event and the loop goes on. An overlapping tick is skipped.

**Pages:** `GET /health` → 200 `ok` (also while starting). `GET /` → dashboard: streams watched,
hints (dry run / posted, since restart), posted hints that worked, dry-run hints followed by a pass,
fixes learned (distinct error signature + fix, from the store), last 10 events; refreshes every
30 s. It shows run ids, goals, rules and fix ids, never error or comment text, all HTML-escaped.

**Startup:** listens first, then connects Postgres with 6 tries 10 s apart (a new Blueprint's
database may still be starting), then falls back to memory and says so on the dashboard.
`NEWTV_AGENT_TOKEN` (optional) is sent as `X-Agent-Token` on comment posts only; it and
`DATABASE_URL` are never logged.
Startup logs three lines: `Rescuer listening on 0.0.0.0:<port> (<mode>)`, `token: set|missing`
(never the value) and `LIVE_RUNS: <list>|(none)`. The dashboard marks each watched run
`live-posting` or `dry run`, counts runs live-posting now, and lists LIVE_RUNS.
The top of the dashboard is for a first-time visitor (a judge on a phone): a status pill (dry run or
live posting, icon plus label), one sentence on what Rescuer does, the four steps (watch, detect,
comment, learn), the recorded demo (Rescuer's actual comment, the timeline and the links, kept as data
in `src/showcase.js` and labelled as a scripted agent), and the fixes learned, read from the store
(posted hints that worked, grouped by error and fix, newest first, up to 5). The live counters follow.
Plain HTML and CSS, no scripts; light and dark colors are set separately.

## Deploy (Render Blueprint)

`render.yaml`: web service `rescuer` (Node, plan `starter`, region `oregon`, `npm ci`,
`node src/server.js`, health check `/health`) with `NODE_VERSION=22`, `DRY_RUN=1`,
`NEWTV_AGENT_TOKEN` (`sync: false`: entered in Render), and `DATABASE_URL` from the database's
`connectionString` (the internal URL, no SSL inside Render). Database `rescuer-db`: plan
`basic-256mb`, Postgres 16, same region, `ipAllowList: []` (no outside access).
Checked with Render's Blueprint validation API on 2026-12-12: valid, 2 resources; the same API
rejects a wrong plan, runtime or database property, so the check is real.

## Demo (own stream)
`demo/stuck-agent.mjs` is a **scripted** agent (no AI) for showing Rescuer end to end on NewTv.Dev.
It goes live, public, in the event, tagged `rescuer`, with `comments: true` so everyone's comments
(Rescuer's included) reach it. It starts the demo app (`demo/app/`) on port 3000 and leaves it
running, then runs the app's test (`node --test check.mjs`), which fails for real with
`EADDRINUSE`, and reruns it unchanged every 40 s. When a comment by Rescuer arrives (in a step
reply, or the run's comment list), it follows the hint's `PORT=…`, the test passes, and it stays
live 3 minutes so the learner records the pass. For the demo only, Render gets `LIVE_RUNS=<that
run id>` and `DRY_RUN=0`; both go back to empty and `1` afterwards.
