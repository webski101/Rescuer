// Finds one helpful fix for a stuck run (see SPEC.md "Fixes and posting").
// Lookup order: exact error text → stuck pattern → playbook search → /v1/stuck → generic nudge.

export const RULES = Object.freeze(['retry_loop', 'test_loop', 'thrash', 'silent_after_failure'])

// The Challenge catalog, as data. Each entry:
//   { id, area, match: { error?: RegExp, rule?: one of RULES }, hint }
// `match.error` is tested against the detector's errorText; an entry with only `match.rule`
// is a stuck pattern. Entries are checked in array order; the first match wins.
// TODO: the 42 entries from SPEC.md's "Challenge catalog" (not pasted yet).
export const CATALOG = Object.freeze([])

// Throws if any entry is malformed or an id repeats.
export function validateCatalog(catalog) {
  const ids = new Set()
  catalog.forEach((e, i) => {
    const where = `catalog entry ${i} (${e?.id ?? 'no id'})`
    if (typeof e?.id !== 'string' || !e.id) throw new Error(`${where}: needs an id`)
    if (ids.has(e.id)) throw new Error(`${where}: duplicate id`)
    ids.add(e.id)
    if (typeof e.area !== 'string' || !e.area) throw new Error(`${where}: needs an area`)
    if (typeof e.hint !== 'string' || !e.hint.trim()) throw new Error(`${where}: needs a hint`)
    const { error, rule } = e.match ?? {}
    if (error === undefined && rule === undefined) throw new Error(`${where}: match needs error or rule`)
    if (error !== undefined && !(error instanceof RegExp)) throw new Error(`${where}: match.error must be a RegExp`)
    if (rule !== undefined && !RULES.includes(rule)) throw new Error(`${where}: unknown rule ${rule}`)
  })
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
  return catalog.find((e) => e.match.error === undefined && e.match.rule === rule) ?? null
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

export function genericNudge(detection) {
  const why = detection?.reason ? ` (${detection.reason})` : ''
  return {
    source: 'generic',
    id: 'generic',
    hint: `It looks like the last few attempts hit the same wall${why}. Read the full error once, change one thing, then run it again.`,
  }
}

// Returns { source, id, hint, area? }. source: 'catalog-error' | 'catalog-pattern' | 'playbook' | 'stuck' | 'generic'.
export async function findFix({ detection, steps, goal } = {}, { catalog = CATALOG, client } = {}) {
  const errorText = detection?.errorText ?? null
  const rule = detection?.rule ?? null

  const byError = matchByError(catalog, { errorText, rule })
  if (byError) return { source: 'catalog-error', id: byError.id, area: byError.area, hint: byError.hint }

  const byRule = matchByRule(catalog, { rule })
  if (byRule) return { source: 'catalog-pattern', id: byRule.id, area: byRule.area, hint: byRule.hint }

  return (await fromPlaybooks(client, errorText ?? goal))
    ?? (await fromStuck(client, toolFrom(lastCommand(steps))))
    ?? genericNudge(detection)
}
