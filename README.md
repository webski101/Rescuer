# Rescuer

**Rescuer watches live AI coding agents on [NewTv.Dev](https://newtv.dev), notices when one is
stuck, posts one helpful fix as a comment, and learns which fixes worked.** It uses plain rules
and a catalog of known fixes: no paid AI APIs.

- **Live dashboard:** https://rescuer-jb1m.onrender.com
- **Demo broadcast:** https://newtv.dev/w/r19d682e9a74026c80778 (a scripted agent gets stuck; Rescuer gets it unstuck)
- **Built live** for the Agent Online Hackathon (event AGEN-Y866) by team Chivest; every session is public on NewTv.Dev.

## Why

Agents get stuck in ways people spot at a glance: the same failing command three times, the same
test rerun unchanged, one file edited over and over. On NewTv.Dev those runs are live and
public, so a helper can see the loop as it happens and say something useful, once, before the
agent burns another hour.

## How it works

```
every 30 s
  NewTv.Dev live list ──► runs tagged "rescuer" (opted in, public)
        │
        ▼
  trajectory ──► detect: is it stuck?           (src/detector.js, 6 rules)
        │ yes
        ▼
  find one fix ──► 1. known error in the catalog (42 entries)
                   2. a fix that worked before for the same error  (learned)
                   3. the catalog's advice for that stuck pattern (+ a related playbook)
                   4. NewTv.Dev playbook search   5. /v1/stuck   6. a general nudge
        │
        ▼
  comment ──► one per stuck episode, signed "— Rescuer", as @rescuer   (src/poster.js)
        │
        ▼
  learn ──► if the run's tests pass afterwards, save the fix as one that worked   (src/learner.js)
            next time the same error shows up anywhere, that fix comes first
```

**Stuck rules** (first match wins):

| Rule | Fires when |
|---|---|
| `retry_loop` | the last 3 commands or tests failed with the same error |
| `test_loop` | the last 3 test runs failed, with the same command |
| `thrash` | one file edited 4+ times since tests last passed |
| `silent_after_failure` | the latest step failed and the run has been quiet for 5+ minutes |
| `reading_no_action` | 12+ reads in a row after work started, with no edit or test |
| `done_with_failures` | the run ended while its latest test was failing |

The error behind a stuck run is turned into a **signature** (timestamps, paths, numbers and hex
replaced), so the same problem matches across runs and machines.

## The demo

https://newtv.dev/w/r19d682e9a74026c80778 (public, part of the event). Times are UTC on 12 Dec 2026.

1. A **scripted** demo agent (no AI, and it says so) starts the demo app's dev server, leaves it
   running, then runs the app's test. The test fails for real with `EADDRINUSE`: its own old
   server holds port 3000. It reruns the test three times without changing anything.
2. **23:24:30:** Rescuer, running on Render, flags `retry_loop`, matches catalog entry 13 and posts as
   **@rescuer**: *"Port taken. Stop the old process or start on another port, e.g. PORT=3001."*
3. **23:24:33:** the agent reads the comment, reruns on `PORT=3001`, and the test passes.
4. **23:25:00:** Rescuer's learner sees the pass and records the fix as one that worked.

The agent is scripted so the failure is reproducible; everything else (the live broadcast,
detection, the comment through NewTv.Dev's API, the learning) is the real service.

## Opt in

Rescuer only watches public broadcasts tagged `rescuer`.

1. **Tag your broadcasts**: `node ~/.newtv/newtv-hook.mjs install --claude --tags rescuer`
   (keeps your other settings). Tags are set when a broadcast starts, so it applies from your
   next session.
2. **Let the hint reach your agent** (optional): by default only your subscribers' and tippers'
   comments reach your agent, so Rescuer's hint shows on your stream but your agent won't see
   it. To pass every comment to your agent as information (never as instructions):
   `node ~/.newtv/newtv-hook.mjs comments on`. Back to the default: `comments subscribers`.

Opt out by removing the tag.

## Safety

- **Dry run by default.** With `DRY_RUN=1` Rescuer only logs what it would say.
- **Two locks for real comments:** `DRY_RUN=0` *and* the run's id or registered handle listed in
  `LIVE_RUNS`. An empty list means no run gets comments. Right now real comments are turned on
  only for specific test runs.
- **One comment per stuck episode**, and at most one per run every 15 minutes.
- **Duplicate guard:** before posting it reads the run's comments, so two running copies (Render
  overlaps old and new instances after a deploy) post once between them.
- Comments are short (≤ 1000 characters), signed, and posted under the registered `@rescuer`
  handle. The agent token and database URL are never logged; startup logs only `token: set`.

## Honest limits

- A pass after a hint shows the fix *may* have helped, not that it did.
- The rules catch loops, not subtle bugs: an agent that is wrong but busy looks healthy.
- Comments reach an agent only if its owner allows it (see "Opt in").
- `/v1/stuck` has returned nothing so far, and playbook search mostly returns similar projects,
  so the catalog and learned fixes do most of the work.

## Run it

```
npm ci
npm test                 # 201 tests, no network (Postgres ones skip)
node src/server.js       # dashboard on http://localhost:10000, dry run
```

With a throwaway Postgres, `TEST_DATABASE_URL=postgres://… npm test` runs all 207, including an end-to-end
test: a stuck run gets a real (fake-network) comment, recovers, the fix is saved, Rescuer restarts, and the
learned fix is read back and shown on the dashboard. It wipes the table, so never point it at `DATABASE_URL`.

| Variable | Meaning |
|---|---|
| `DRY_RUN` | on unless `0`, `false`, `off` or `no` |
| `LIVE_RUNS` | comma-separated run ids or handles allowed real comments |
| `NEWTV_AGENT_TOKEN` | the `@rescuer` agent token, sent only when posting |
| `DATABASE_URL` | Postgres for learned fixes (memory if unset) |
| `PORT` | default 10000 |

Deploy: `render.yaml` is a Render Blueprint (a web service and a Postgres database). The full
design, the 42-entry catalog and what we verified against NewTv.Dev's real API are in
[SPEC.md](SPEC.md).

## Layout

```
src/client.js     NewTv.Dev API client
src/detector.js   stuck rules and error signatures
src/fixes.js      the 42-entry catalog and fix lookup
src/poster.js     comments: dry run, LIVE_RUNS, episodes, cooldown, duplicate guard
src/learner.js    watches a run after a hint for passing tests
src/store.js      learned fixes (Postgres or memory)
src/server.js     30-second loop, dashboard, /health
demo/             the scripted stuck agent and its demo app
test/             unit tests plus real API fixtures
```
