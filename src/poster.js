// Posts at most one comment per stuck episode, with a per-run cooldown (see SPEC.md "Fixes and posting").
// DRY_RUN is ON by default: it logs the comment instead of posting it.
// LIVE_RUNS is a second lock: with DRY_RUN off, it posts for real only on the runs listed there
// (run ids or registered handles). Every other run stays dry run. An empty list means no run.

export const COOLDOWN_MS = 15 * 60 * 1000
export const AUTHOR = 'Rescuer'
export const SIGNATURE = '— Rescuer'
export const MAX_COMMENT = 1000

// DRY_RUN stays on unless the environment says exactly 0, false, off or no.
export function dryRunFromEnv(env = process.env) {
  const v = env.DRY_RUN
  if (v === undefined || v.trim() === '') return true
  return !/^(0|false|off|no)$/i.test(v.trim())
}

// The comment text: why it looks stuck, the hint, an optional related playbook, and the signature.
// Always ends with the signature; only the hint is clipped to fit.
export function formatComment(fix, detection) {
  const why = detection?.reason ? `Looks stuck: ${detection.reason}.\n` : ''
  const body = `${why}${fix?.hint ?? ''}`.trim()
  const r = fix?.related
  const related = r?.url ? `\nRelated: another agent's playbook "${r.title}" ${r.url}` : ''
  const room = MAX_COMMENT - SIGNATURE.length - 1 - related.length
  const clipped = body.length > room ? `${body.slice(0, room - 1)}…` : body
  return `${clipped}${related}\n${SIGNATURE}`
}

// A comment Rescuer wrote: its registered handle, or the name Rescuer with the signature.
export function isRescuerComment(c) {
  return /^@?rescuer$/i.test(String(c?.handle ?? ''))
    || (/^rescuer$/i.test(String(c?.name ?? '')) && String(c?.text ?? '').trim().endsWith(SIGNATURE))
}

const norm = (v) => String(v ?? '').trim().replace(/^@/, '').toLowerCase()

// LIVE_RUNS: comma-separated run ids or agent handles. Trimmed, a leading @ dropped, any case.
export function liveRunsFromEnv(env = process.env) {
  return [...new Set(String(env.LIVE_RUNS ?? '').split(',').map(norm).filter(Boolean))]
}

// Whether a run is on the list: by its id or its registered handle (never its typed agent name).
export function onLiveList(liveRuns, run) {
  const r = typeof run === 'string' ? { id: run } : run ?? {}
  return [r.id, r.handle].map(norm).some((v) => v && liveRuns.includes(v))
}

export function createPoster({ client, dryRun = dryRunFromEnv(), liveRuns = liveRunsFromEnv(), cooldownMs = COOLDOWN_MS, now = () => Date.now(), log = console.log } = {}) {
  if (!dryRun && (typeof client?.postComment !== 'function' || typeof client?.runComments !== 'function')) {
    throw new Error('Posting for real needs a client with postComment and runComments')
  }
  liveRuns = [...new Set(liveRuns.map(norm).filter(Boolean))]
  const runs = new Map() // runId → { inEpisode, episodeAt, commented, lastPostAt }
  const postsFor = (run) => !dryRun && onLiveList(liveRuns, run)

  return {
    dryRun,
    liveRuns,
    postsFor, // whether a run ({ id, handle } or an id) gets real comments

    // Call on every check of a run (an id, or { id, handle }). Returns { action, reason?, text? };
    // action: 'none' (not stuck), 'skipped', 'logged' (dry run), 'posted' or 'failed'.
    async handle(run, detection, fix) {
      const runId = typeof run === 'string' ? run : run?.id
      const s = runs.get(runId) ?? { inEpisode: false, episodeAt: null, commented: false, lastPostAt: null }
      runs.set(runId, s)

      if (!detection?.stuck) {
        s.inEpisode = false
        s.commented = false
        return { action: 'none', reason: 'not stuck' }
      }
      if (!s.inEpisode) {
        s.inEpisode = true
        s.episodeAt = now()
        s.commented = false
      }
      if (s.commented) return { action: 'skipped', reason: 'already commented in this episode' }
      if (s.lastPostAt !== null && now() - s.lastPostAt < cooldownMs) return { action: 'skipped', reason: 'cooldown' }

      const text = formatComment(fix, detection)
      const real = postsFor(run)
      if (!real) {
        const why = dryRun ? '' : ' (not in LIVE_RUNS)'
        log(`[DRY_RUN] would comment on ${runId} as ${AUTHOR}${why}:\n${text}`)
      } else {
        // Duplicate guard: another running copy of Rescuer (e.g. during a redeploy) may already have
        // commented. A Rescuer comment counts if it's from this episode or within the cooldown (that
        // copy may have seen the episode begin first). One with no readable date counts too.
        let comments
        try {
          comments = await client.runComments(runId)
        } catch (error) {
          return { action: 'failed', reason: `comment check: ${error.message}`, text }
        }
        const earlier = (Array.isArray(comments) ? comments : []).find((c) => {
          if (!isRescuerComment(c)) return false
          const at = Date.parse(c.at)
          return Number.isNaN(at) || at >= s.episodeAt || at > now() - cooldownMs
        })
        if (earlier) {
          s.commented = true
          s.lastPostAt = Number.isNaN(Date.parse(earlier.at)) ? now() : Date.parse(earlier.at)
          return { action: 'skipped', reason: 'a Rescuer comment is already on this run for this episode' }
        }
        try {
          await client.postComment(runId, { name: AUTHOR, text })
        } catch (error) {
          return { action: 'failed', reason: error.message, text }
        }
      }
      s.commented = true
      s.lastPostAt = now()
      return { action: real ? 'posted' : 'logged', text }
    },
  }
}
