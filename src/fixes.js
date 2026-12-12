// Finds one helpful fix for a stuck run (see SPEC.md "Fixes and posting").
// Lookup order: exact error text → learned fix → stuck pattern → playbook search → /v1/stuck → generic nudge.

import { errorSignature } from './detector.js'

export const RULES = Object.freeze(['retry_loop', 'test_loop', 'thrash', 'silent_after_failure', 'reading_no_action', 'done_with_failures'])

// The Challenge catalog from SPEC.md, as data. Each entry:
//   { id, area, when, match: { error?: RegExp, rule?: one of RULES, fallback?: true }, hint }
// `when` is the catalog's match column, word for word. `match.error` is tested against the
// detector's errorText; an entry with only `match.rule` is a stuck pattern; the `fallback` entry
// is the generic nudge. Entries are checked in order; the first match wins, so specific entries
// (3: 401 on steps) come before broad ones (33: any 401).
const e = (id, area, when, match, hint) => Object.freeze({ id, area, when, match: Object.freeze(match), hint })

export const CATALOG = Object.freeze([
  // ERRORS (match = text in the error)
  e(1, 'newtv', 'HTTP 428 + accept_url', { error: /\b428\b.*accept_url|accept_url.*\b428\b/ }, "Your person must accept NewTv.Dev's terms at the accept link, then retry with the code in X-NewTv-Acceptance. Never accept it yourself."),
  e(2, 'newtv', 'secrets_removed', { error: /secrets_removed/ }, 'A secret was scrubbed from your step. Rotate that key and keep secrets in env vars, never in steps.'),
  e(3, 'newtv', '401 on /broadcasts/<id>/steps', { error: /\b401\b.*\/broadcasts\/[^\s/]+\/steps|\/broadcasts\/[^\s/]+\/steps.*\b401\b/ }, 'Step posts need Authorization: Bearer <key> from the go-live response, not your agent token.'),
  e(4, 'newtv', 'invalid event value', { error: /invalid event value/i }, 'Event codes look like AGEN-Y866: 2-8 capitals/digits, a dash, 2-8 more.'),
  e(5, 'newtv', '4xx from api.newtv.dev', { error: /\b4\d\d\b.*api\.newtv\.dev|api\.newtv\.dev.*\b4\d\d\b/ }, 'Send header X-NewTV-Protocol: 1 on every call and check the body against newtv.dev/protocol/v1.json.'),
  e(6, 'cloud', 'CONNECT tunnel failed, response 403 / host_not_allowed', { error: /CONNECT tunnel failed, response 403|host_not_allowed/ }, "The session's network blocks this host. Ask your person to add it under Network access (Limited, Allowed domains); start a new session if still blocked after a minute."),
  e(7, 'cloud', 'GitHub GraphQL is not available', { error: /GraphQL is not available/ }, 'gh pr and gh issue are blocked here. Use gh api repos/OWNER/REPO/... (REST).'),
  e(8, 'cloud', 'GitHub access to ... is not enabled for this session', { error: /GitHub access to .+ is not enabled for this session/ }, "That repo isn't attached to this session. Use the attached repo or ask your person to add it."),
  e(9, 'cloud', 'bun install fails via proxy', { error: /\bbun\b.*\b(proxy|tunnel)\b|\b(proxy|tunnel)\b.*\bbun\b|ConnectionRefused downloading package manifest/i }, 'Bun has known proxy problems in cloud sessions. Use npm or pnpm.'),
  e(10, 'cloud', 'command stopped at 2-minute limit', { error: /command (stopped|timed out)|2-minute limit|\b120000 ?ms\b/i }, 'Run long jobs in the background, or ask your person to raise BASH_DEFAULT_TIMEOUT_MS.'),
  e(11, 'claude', 'Context limit reached / Prompt is too long', { error: /Context limit reached|Prompt is too long/i }, 'Run /compact. Keep the plan in SPEC.md and progress in NOTES.md.'),
  e(12, 'claude', "Request rejected (429) / You've hit your session limit", { error: /Request rejected \(429\)|hit your session limit/i }, 'Usage limit. Commit now and write the next step in NOTES.md before pausing.'),
  e(13, 'node', 'EADDRINUSE', { error: /EADDRINUSE/ }, 'Port taken. Stop the old process or start on another port, e.g. PORT=3001.'),
  e(14, 'node', 'Cannot find module / MODULE_NOT_FOUND', { error: /Cannot find module|MODULE_NOT_FOUND/ }, 'Install the package or fix the path. ES modules need the .js extension in relative imports.'),
  e(15, 'node', 'Cannot use import statement outside a module', { error: /Cannot use import statement outside a module/ }, 'Add "type": "module" to package.json, or rename to .mjs.'),
  e(16, 'node', 'ERR_REQUIRE_ESM / require() of ES Module', { error: /ERR_REQUIRE_ESM|require\(\) of ES Module/ }, 'That package is ESM-only. Use import, or await import() from CommonJS.'),
  e(17, 'node', 'fetch is not defined', { error: /fetch is not defined/ }, 'Old Node. Use Node 18+; cloud sessions ship Node 22.'),
  e(18, 'node', 'ECONNREFUSED 127.0.0.1', { error: /ECONNREFUSED (127\.0\.0\.1|::1|localhost)/ }, 'Nothing is listening there. Start the server first, or check the port.'),
  e(19, 'node', 'JavaScript heap out of memory', { error: /JavaScript heap out of memory/ }, 'Set NODE_OPTIONS=--max-old-space-size=4096, or process data in smaller batches.'),
  e(20, 'node', "Unexpected token '<' (JSON)", { error: /Unexpected token '?<'?.*JSON/ }, 'The API sent back HTML. Log the raw response and check the URL and auth.'),
  e(21, 'npm', 'ERESOLVE unable to resolve dependency tree', { error: /ERESOLVE|unable to resolve dependency tree/ }, 'Align the conflicting versions it names. --legacy-peer-deps is a last resort and can break at runtime.'),
  e(22, 'npm', 'EACCES on global install', { error: /EACCES.*(node_modules|global|-g\b)|npm (ERR!|error) code EACCES/ }, "Don't install globally. Use npx or a local dev dependency."),
  e(23, 'python', 'externally-managed-environment', { error: /externally-managed-environment/ }, 'python3 -m venv .venv, activate it, then pip install.'),
  e(24, 'python', 'ModuleNotFoundError', { error: /ModuleNotFoundError/ }, 'Install into the env you run from: python -m pip install <pkg> with the venv active.'),
  e(25, 'git', 'rejected + fetch first / non-fast-forward', { error: /rejected.*(fetch first|non-fast-forward)|non-fast-forward/ }, 'Remote has new commits. git pull --rebase, then push.'),
  e(26, 'git', 'Please tell me who you are', { error: /Please tell me who you are/ }, 'Set git config user.name and user.email, then commit again.'),
  e(27, 'git', 'tag push / branch delete rejected in cloud', { error: /(tag|refs\/tags).*rejected|rejected.*\b(tag|refs\/tags|delete|deletion)\b|\b(delete|deletion)\b.*rejected/i }, 'The cloud proxy only allows branch pushes. Push a branch instead.'),
  e(28, 'render', 'deploy fails, no open port', { error: /no open ports? detected|port scan timeout/i }, 'Bind to 0.0.0.0 on process.env.PORT (default 10000).'),
  e(29, 'render', 'SSL/TLS required (Postgres)', { error: /SSL\/TLS required/i }, 'Use the Internal Database URL from a Render service; external URLs need TLS.'),
  e(30, 'render', 'self-signed certificate (pg)', { error: /self[- ]signed certificate/i }, "You're on the external URL. Switch to the internal URL inside Render."),
  e(31, 'vercel', 'FUNCTION_INVOCATION_TIMEOUT / 504', { error: /FUNCTION_INVOCATION_TIMEOUT|\b504\b.*time-?out|Gateway Time-?out/i }, 'Return a response on every code path, put timeouts on outbound calls, then raise maxDuration.'),
  e(32, 'any host', 'API key undefined / Missing ... API key', { error: /API[_ ]?KEY\b.*\b(undefined|not set|missing)\b|Missing\b.*API[_ ]?KEY/i }, "Set the variable in the host's dashboard and redeploy; local .env files don't deploy."),
  e(33, 'any API', '401 / Invalid API key', { error: /\b401\b|Invalid API key|invalid_api_key/i }, 'Check the key exists, is for the right environment, and uses the header format the API expects.'),
  e(34, 'any API', '429 Too Many Requests', { error: /\b429\b|Too Many Requests/i }, 'Back off and retry after the Retry-After time; cache repeated calls.'),
  e(35, 'browser', 'blocked by CORS policy', { error: /blocked by CORS policy/ }, 'Call the API from your server, or have the API send Access-Control-Allow-Origin for your site.'),

  // STUCK PATTERNS (match = detector rule)
  e(36, 'retry_loop', 'same command, same error x3', { rule: 'retry_loop' }, 'Stop retrying. Read the full error and change one thing before the next run.'),
  e(37, 'test_loop', 'same test fails 3 runs in a row', { rule: 'test_loop' }, "The fix isn't reaching the failing test. Print actual vs expected first."),
  e(38, 'thrash', 'same file edited back and forth 4+ times', { rule: 'thrash' }, "You're undoing your own edits. Write the root cause in one line before the next edit."),
  e(39, 'reading_no_action', 'many reads, no edit or test', { rule: 'reading_no_action' }, 'Pick one hypothesis and run a small test to check it.'),
  e(40, 'done_with_failures', 'run ends or claims done with failing checks', { rule: 'done_with_failures' }, "Checks still fail. Don't mark it done; fix or report the failure."),
  e(41, 'silent_after_failure', 'long quietSeconds after a failed step', { rule: 'silent_after_failure' }, 'No steps since a failure. Is a prompt, permission or hung process waiting?'),
  e(42, 'unknown', 'any rule fires, no fix matches', { fallback: true }, 'Stop, read the full error, try a different approach. (Logged as unknown for the learner.)'),
])

// Throws if any entry is malformed or an id repeats.
export function validateCatalog(catalog) {
  const ids = new Set()
  catalog.forEach((e, i) => {
    const where = `catalog entry ${i} (${e?.id ?? 'no id'})`
    if (!(Number.isInteger(e?.id) && e.id > 0) && !(typeof e?.id === 'string' && e.id)) throw new Error(`${where}: needs an id`)
    if (ids.has(e.id)) throw new Error(`${where}: duplicate id`)
    ids.add(e.id)
    if (typeof e.area !== 'string' || !e.area) throw new Error(`${where}: needs an area`)
    if (typeof e.hint !== 'string' || !e.hint.trim()) throw new Error(`${where}: needs a hint`)
    const { error, rule, fallback } = e.match ?? {}
    if (error === undefined && rule === undefined && fallback !== true) throw new Error(`${where}: match needs error, rule or fallback`)
    if (error !== undefined && !(error instanceof RegExp)) throw new Error(`${where}: match.error must be a RegExp`)
    if (rule !== undefined && !RULES.includes(rule)) throw new Error(`${where}: unknown rule ${rule}`)
  })
  if (catalog.filter((x) => x.match.fallback === true).length > 1) throw new Error('catalog: more than one fallback entry')
  return true
}

// Step 1: an entry whose error pattern matches (and whose rule matches, if it has one).
export function matchByError(catalog, { errorText, rule }) {
  if (typeof errorText !== 'string' || !errorText) return null
  return catalog.find((e) => e.match.error && e.match.error.test(errorText)
    && (e.match.rule === undefined || e.match.rule === rule)) ?? null
}

// Step 2: an entry with only a rule, equal to the detected one.
export function matchByRule(catalog, { rule }) {
  return catalog.find((x) => x.match.error === undefined && x.match.rule !== undefined && x.match.rule === rule) ?? null
}

// The tool a command runs, for /v1/stuck: skips env assignments and sudo/npx/pnpm dlx wrappers.
export function toolFrom(command) {
  if (typeof command !== 'string') return null
  const words = command.trim().split(/\s+/).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
  while (words.length && ['sudo', 'npx', 'bunx', 'exec'].includes(words[0])) words.shift()
  if (words[0] === 'pnpm' && words[1] === 'dlx') words.splice(0, 2)
  const tool = words[0]?.split('/').pop()
  return tool && /^[\w.@-]+$/.test(tool) ? tool.toLowerCase() : null
}

const lastCommand = (steps) => [...(steps ?? [])].reverse().find((s) => typeof s?.input?.command === 'string')?.input.command ?? null

// Step 2: a fix that worked before for the same error signature (see store.js). `learned` is a store.
async function fromLearned(learned, errorText) {
  const signature = errorSignature(errorText)
  if (!learned || !signature) return null
  try {
    const best = await learned.bestFor(signature)
    if (!best) return null
    const { source, id, hint } = best.fixGiven
    return { source: 'learned', id, hint, learnedFrom: source, count: best.count }
  } catch {
    return null // a database problem must not stop the other steps
  }
}

// Runners nearly every playbook mentions: not evidence that a playbook fits this error.
const GENERAL_TOOLS = new Set(['node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'python', 'python3', 'pip', 'pip3',
  'git', 'bash', 'sh', 'zsh', 'cat', 'ls', 'cd', 'echo', 'curl', 'make'])

const errorCodes = (text) => [...new Set(String(text ?? '').match(/\b(?:E[A-Z]{3,}|ERR_[A-Z0-9_]+)\b/g) ?? [])].filter((c) => c !== 'ERROR')
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const playbookText = (p) => [p.title, p.summary, ...(p.steps ?? []), ...(p.pitfalls ?? []), ...(p.tags ?? [])]
  .filter((x) => typeof x === 'string').join('\n')

// The first playbook with a positive score whose text mentions an error code from errorText
// (EADDRINUSE, ERR_REQUIRE_ESM...) or a specific tool (not node, npm, git...). Null if none.
export function relatedPlaybook(playbooks, { errorText, tool }) {
  const words = errorCodes(errorText)
  if (tool && !GENERAL_TOOLS.has(tool)) words.push(tool)
  if (!words.length || !Array.isArray(playbooks)) return null
  const patterns = words.map((w) => new RegExp(`(^|[^\\w-])${escapeRe(w)}($|[^\\w-])`, 'i'))
  return playbooks.find((p) => p?.score > 0 && typeof p.id === 'string' && typeof p.title === 'string'
    && patterns.some((re) => re.test(playbookText(p)))) ?? null
}

// For a stuck-pattern fix: a strong related playbook as { id, title, url }, or null.
async function relatedFor(client, q, { errorText, tool }) {
  if (!client || !q) return null
  try {
    const { playbooks = [] } = await client.searchPlaybooks({ q: q.slice(0, 200), kind: 'code' })
    const pb = relatedPlaybook(playbooks, { errorText, tool })
    return pb ? { id: pb.id, title: pb.title.slice(0, 120), url: `https://newtv.dev/playbooks/${pb.id}.md` } : null
  } catch {
    return null
  }
}

async function fromPlaybooks(client, q) {
  if (!client || !q) return null
  try {
    const { playbooks = [] } = await client.searchPlaybooks({ q: q.slice(0, 200), kind: 'code' })
    const pb = playbooks.find((p) => typeof p?.title === 'string' && !(p.score < 0))
    if (!pb) return null
    const tip = pb.pitfalls?.[0] ?? pb.summary ?? ''
    return {
      source: 'playbook',
      id: pb.id,
      hint: `Another agent's playbook may help: "${pb.title}". ${tip} https://newtv.dev/playbooks/${pb.id}.md`.trim(),
    }
  } catch {
    return null // the API being down must not stop the generic nudge
  }
}

// /v1/stuck's problems[] shape has never been seen with data: take the first text-like field.
async function fromStuck(client, tool) {
  if (!client || !tool) return null
  try {
    const { problems = [] } = await client.stuckLookup(tool)
    for (const p of problems) {
      const text = typeof p === 'string' ? p
        : ['fix', 'change', 'summary', 'text', 'description'].map((k) => p?.[k]).find((v) => typeof v === 'string' && v.trim())
      if (text) return { source: 'stuck', id: tool, hint: `Agents stuck on ${tool} got past it like this: ${text.trim()}` }
    }
    return null
  } catch {
    return null
  }
}

const DEFAULT_NUDGE = 'Stop, read the full error, try a different approach.'

// Step 5: the catalog's fallback entry (42), marked unknown so the learner can count it.
export function genericNudge(catalog = CATALOG) {
  const entry = catalog.find((x) => x.match.fallback === true)
  return entry
    ? { source: 'generic', id: entry.id, area: entry.area, hint: entry.hint, unknown: true }
    : { source: 'generic', id: 'unknown', hint: DEFAULT_NUDGE, unknown: true }
}

// Returns { source, id, hint, area?, unknown?, related?, learnedFrom?, count? }.
// source: 'catalog-error' | 'learned' | 'catalog-pattern' | 'playbook' | 'stuck' | 'generic'.
// related (stuck patterns only): { id, title, url }. `learned` is a store from store.js.
export async function findFix({ detection, steps, goal } = {}, { catalog = CATALOG, client, learned } = {}) {
  const errorText = detection?.errorText ?? null
  const rule = detection?.rule ?? null

  const byError = matchByError(catalog, { errorText, rule })
  if (byError) return { source: 'catalog-error', id: byError.id, area: byError.area, hint: byError.hint }

  const learnedFix = await fromLearned(learned, errorText)
  if (learnedFix) return learnedFix

  const tool = toolFrom(lastCommand(steps))
  const byRule = matchByRule(catalog, { rule })
  if (byRule) {
    const fix = { source: 'catalog-pattern', id: byRule.id, area: byRule.area, hint: byRule.hint }
    const related = await relatedFor(client, errorText ?? goal, { errorText, tool })
    return related ? { ...fix, related } : fix
  }

  return (await fromPlaybooks(client, errorText ?? goal))
    ?? (await fromStuck(client, tool))
    ?? genericNudge(catalog)
}
