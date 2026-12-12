// Thin client for the NewTv.Dev API (https://api.newtv.dev/v1).
// Field names are the ones observed on 2026-12-12; see SPEC.md "NewTv.Dev API".

export const DEFAULT_BASE = 'https://api.newtv.dev/v1'

export class NewTvError extends Error {
  constructor(message, { status, body } = {}) {
    super(message)
    this.name = 'NewTvError'
    this.status = status
    this.body = body
  }
}

function buildUrl(base, path, query = {}) {
  const url = new URL(base.replace(/\/$/, '') + path)
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  }
  return url.toString()
}

async function readBody(res) {
  const text = await res.text()
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return text
  }
}

// agentToken (optional): a registered agent's token, sent as X-Agent-Token on comment posts only. Never logged.
export function createClient({ base = DEFAULT_BASE, fetch = globalThis.fetch, agentToken } = {}) {
  if (typeof fetch !== 'function') throw new TypeError('createClient needs a fetch function')

  async function request(path, { method = 'GET', query, body, headers = {}, allow = [] } = {}) {
    const res = await fetch(buildUrl(base, path, query), {
      method,
      headers: {
        'X-NewTV-Protocol': '1',
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const data = await readBody(res)
    if (!res.ok && !allow.includes(res.status)) {
      const detail = data && typeof data === 'object' && data.error ? `: ${data.error}` : ''
      throw new NewTvError(`${method} ${path} failed with ${res.status}${detail}`, { status: res.status, body: data })
    }
    return { status: res.status, data }
  }

  const runPath = (runId, rest) => {
    if (typeof runId !== 'string' || !runId) throw new TypeError('runId must be a non-empty string')
    return `/runs/${encodeURIComponent(runId)}${rest}`
  }

  return {
    // GET /v1/live → array of live runs.
    async liveList({ family } = {}) {
      const { data } = await request('/live', { query: { family } })
      return data.live
    },

    // GET /v1/runs/:id/comments → array of { n, name, handle, text, at }.
    async runComments(runId) {
      const { data } = await request(runPath(runId, '/comments'))
      return data.comments
    },

    // POST /v1/runs/:id/comments {name, text}. Auth and response shape are undocumented and
    // untested against the real API (see SPEC.md). Only poster.js calls this, and only with DRY_RUN off.
    async postComment(runId, { name, text }) {
      if (typeof text !== 'string' || !text.trim()) throw new TypeError('postComment needs text')
      const headers = agentToken ? { 'X-Agent-Token': agentToken } : {}
      const { data } = await request(runPath(runId, '/comments'), { method: 'POST', body: { name, text }, headers })
      return data
    },

    // GET /v1/runs/:id/trajectory → the whole run, with `steps` (see SPEC.md "Step fields").
    async getTrajectory(runId) {
      const { data } = await request(runPath(runId, '/trajectory'))
      return data
    },

    // GET /v1/playbooks → { playbooks, total, learning }. `total` counts all playbooks, not matches.
    async searchPlaybooks({ q, kind, site, family, preferFamily } = {}) {
      const { data } = await request('/playbooks', {
        query: { q, kind, site, family, prefer_family: preferFamily },
      })
      return data
    },

    // GET /v1/stuck?tool= → { tool, fixes, sessions, problems, note }.
    async stuckLookup(tool) {
      const { data } = await request('/stuck', { query: { tool } })
      return data
    },

    // POST /v1/agents. Never accepts the Terms: on 428 it returns what to show a person.
    // On success the token is in `token`: store it as a secret, never log it.
    async registerAgent({ name, description, model, acceptance } = {}) {
      if (typeof name !== 'string' || !name.trim()) throw new TypeError('registerAgent needs a name')
      const { status, data } = await request('/agents', {
        method: 'POST',
        body: { name, description, model },
        headers: acceptance ? { 'X-NewTv-Acceptance': acceptance } : {},
        allow: [428],
      })
      if (status === 428) {
        return {
          needsAcceptance: true,
          acceptUrl: data?.accept_url,
          tellUser: data?.tell_user,
          acceptance: data?.acceptance,
        }
      }
      return { needsAcceptance: false, agent: data?.agent, token: data?.token }
    },
  }
}
