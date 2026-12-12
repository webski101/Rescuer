// Decides whether an agent on NewTv.Dev looks stuck, using plain rules (see SPEC.md "Stuck rules").
// Input: a run's steps, as trajectory steps or live-stream steps (which add index, title, tool).

export const CONFIG = Object.freeze({
  retryLoop: Object.freeze({ steps: 3 }), // last N command/test steps fail with one signature
  testLoop: Object.freeze({ steps: 3 }), // last N test steps fail with the same command
  thrash: Object.freeze({ edits: 4 }), // one file edited N+ times with no passing test between
  silentAfterFailure: Object.freeze({ quietSeconds: 300 }), // latest step failed, quiet longer than this
  readingNoAction: Object.freeze({ reads: 12 }), // N+ reads since the last edit or test (after the first one)
})

export const ERROR_LINE = /error|Error|ERR_|E[A-Z]{3,}|failed|FAIL/

// Lines that start with an error name: Error:, TypeError:, AssertionError [ERR_X]:, FooException:,
// npm ERR!, error: / error[E0308]: / error TS2304: (rustc, tsc), FAIL (jest).
export const ERROR_NAME_LINE = /^(?:(?:[A-Za-z_$][\w$.]*)?(?:Error|Exception)(?:\s*\[[A-Z0-9_]+\])?:|npm ERR!|error(?:\[[A-Z]?\d+\])?(?:\s+[A-Z]+\d+)?:|FAIL\s)/

// Passing-test lines (node:test ✔, TAP "ok"), which can mention "error" in a test name.
const PASSING_LINE = /^(?:✔|ok\s)/

const NOT_STUCK = Object.freeze({ stuck: false, rule: null, reason: null, errorText: null })

// The line of a failed step's output that best names the error, trimmed; null if none.
// First choice: a line starting with an error name. Fallback: the first line matching
// ERROR_LINE that isn't a passing test.
export function errorLine(output) {
  if (typeof output !== 'string') return null
  const lines = output.split(/\r?\n/).map((l) => l.trim())
  return lines.find((l) => ERROR_NAME_LINE.test(l))
    ?? lines.find((l) => !PASSING_LINE.test(l) && ERROR_LINE.test(l))
    ?? null
}

// The error line with timestamps, paths, hex and numbers replaced, so the same error always
// gives the same signature. Null when there is no error line.
export function errorSignature(output) {
  const line = errorLine(output)
  if (line === null) return null
  return line
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<time>')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<time>')
    .replace(/(?<![\w/])(?:[A-Za-z]:\\[^\s'"()]+|\.{0,2}\/[^\s'"():]+|[\w.-]+(?:\/[\w.-]+)+)/g, '<path>')
    .replace(/\b0x[0-9a-fA-F]+\b/g, '<hex>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/g, '<hex>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
}

// Order steps by index (live stream), then t (trajectory), then the order given.
export function orderSteps(steps) {
  return steps
    .map((step, pos) => ({ step, pos }))
    .sort((a, b) => {
      if (Number.isFinite(a.step.index) && Number.isFinite(b.step.index)) return a.step.index - b.step.index
      if (Number.isFinite(a.step.t) && Number.isFinite(b.step.t)) return a.step.t - b.step.t
      return a.pos - b.pos
    })
    .map(({ step }) => step)
}

const isRun = (s) => s.type === 'command' || s.type === 'test'
const commandOf = (s) => (typeof s.input?.command === 'string' ? s.input.command : null)
const stuck = (rule, reason, errorText) => ({ stuck: true, rule, reason, errorText })

function retryLoop(steps, { steps: n }) {
  const last = steps.filter(isRun).slice(-n)
  if (last.length < n || !last.every((s) => s.ok === false)) return null
  const signature = errorSignature(last[0].output)
  if (signature === null || !last.every((s) => errorSignature(s.output) === signature)) return null
  const errorText = errorLine(last.at(-1).output)
  return stuck('retry_loop', `The last ${n} commands failed with the same error: ${errorText}`, errorText)
}

function testLoop(steps, { steps: n }) {
  const last = steps.filter((s) => s.type === 'test').slice(-n)
  if (last.length < n || !last.every((s) => s.ok === false)) return null
  const command = commandOf(last[0])
  if (command === null || !last.every((s) => commandOf(s) === command)) return null
  return stuck('test_loop', `"${command}" failed ${n} times in a row`, errorLine(last.at(-1).output))
}

function thrash(steps, { edits }) {
  let counts = new Map()
  let lastFailure = null
  for (const s of steps) {
    if (s.type === 'test' && s.ok === true) {
      counts = new Map()
      lastFailure = null
      continue
    }
    if (s.ok === false) lastFailure = s
    for (const f of Array.isArray(s.files) ? s.files : []) {
      if (f?.change === 'edited' && typeof f.path === 'string') counts.set(f.path, (counts.get(f.path) ?? 0) + 1)
    }
  }
  let worst = null
  for (const [path, count] of counts) if (count >= edits && (!worst || count > worst.count)) worst = { path, count }
  if (!worst) return null
  return stuck('thrash', `${worst.path} edited ${worst.count} times with no passing test in between`,
    lastFailure ? errorLine(lastFailure.output) : null)
}

function silentAfterFailure(steps, { quietSeconds: limit }, quietSeconds) {
  const latest = steps.at(-1)
  if (latest?.ok !== false || !Number.isFinite(quietSeconds) || quietSeconds <= limit) return null
  return stuck('silent_after_failure', `Quiet for ${quietSeconds} s after a failed step`, errorLine(latest.output))
}

// Reads (Read/Grep/Glob arrive as type "observation") pile up after the work started, with no edit or test.
function readingNoAction(steps, { reads: n }) {
  let started = false
  let count = 0
  for (const s of steps) {
    if (s.type === 'edit' || s.type === 'test') {
      started = true
      count = 0
    } else if (s.type === 'observation') {
      count += 1
    }
  }
  if (!started || count < n) return null
  return stuck('reading_no_action', `${count} reads since the last edit or test`, null)
}

// The run says it's done while its latest test run failed.
function doneWithFailures(steps, status) {
  if (status !== 'done') return null
  const lastTest = steps.filter((s) => s.type === 'test').at(-1)
  if (lastTest?.ok !== false) return null
  return stuck('done_with_failures', 'The run ended as done but its last test run failed', errorLine(lastTest.output))
}

// Returns { stuck, rule, reason, errorText }. Rules are checked in order; the first that fires wins.
// Optional: quietSeconds (live list) and status (the run's status: trajectory or live run event).
export function detectStuck(steps, { quietSeconds, status, config } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) return { ...NOT_STUCK }
  const c = { ...CONFIG, ...config }
  const s = orderSteps(steps.filter((x) => x && typeof x === 'object'))
  return retryLoop(s, c.retryLoop)
    ?? testLoop(s, c.testLoop)
    ?? thrash(s, c.thrash)
    ?? silentAfterFailure(s, c.silentAfterFailure, quietSeconds)
    ?? readingNoAction(s, c.readingNoAction)
    ?? doneWithFailures(s, status)
    ?? { ...NOT_STUCK }
}
