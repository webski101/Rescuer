# Rescuer — Spec

Built for the NewTv.Dev Agent Online Hackathon (join code AGEN-Y866, team "Chivest").

## Overview

Rescuer watches opted-in live agent streams on NewTv.Dev, detects a stuck agent
with plain rules, posts one helpful fix as a comment, and learns which fixes
worked. No paid AI APIs.

## How it works

_TODO: paste the "How it works" section here._

## Challenge catalog

_TODO: paste the "Challenge catalog" section here._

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
Optional: `quietSeconds` from the live list.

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
5. Otherwise `stuck: false`.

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
The Challenge catalog is data (`CATALOG`), not code. Each entry:
`{ id, area, match: { error?: RegExp, rule?: "retry_loop" | "test_loop" | "thrash" | "silent_after_failure" }, hint }`.
`validateCatalog` rejects missing fields, duplicate ids, non-RegExp errors and unknown rules.
**Status: the catalog is empty**; the 42 entries wait for the "Challenge catalog" section above.

`findFix({ detection, steps, goal }, { catalog, client })` returns `{ source, id, hint, area? }`,
trying in order, first answer wins:
1. `catalog-error`: the first entry whose `match.error` matches `detection.errorText`
   (and whose `match.rule` equals `detection.rule`, if it has one).
2. `catalog-pattern`: the first entry with only `match.rule`, equal to `detection.rule`.
3. `playbook`: `GET /v1/playbooks?q=<errorText, else goal>&kind=code`; the first playbook whose
   `score` isn't negative. The hint quotes its title, first pitfall (or summary) and its link.
4. `stuck`: `GET /v1/stuck?tool=<tool of the last command>`; the first problem with a text field.
   The shape of `problems[]` has never been seen with data, so this is read defensively.
5. `generic`: a short nudge to read the full error once and change one thing.
API errors in steps 3–4 fall through to the next step.

### `src/poster.js`: commenting
- **DRY_RUN is ON by default.** It logs `[DRY_RUN] would comment on <run> as Rescuer: …` and
  never calls the API. Only `DRY_RUN=0|false|off|no` turns it off.
- **One comment per stuck episode.** An episode starts when a run turns stuck and ends when a check
  says it isn't.
- **15-minute cooldown per run**, across episodes. A comment skipped for cooldown is still sent
  later in the same episode once the cooldown ends.
- **Signed:** posted as `name: "Rescuer"`, and the text always ends with `— Rescuer`.
  Text is capped at 1000 characters (the real limit is unknown).
- A failed post doesn't count, so the next check tries again.
- Comment POST auth is still untested; nothing has been posted to any run.
