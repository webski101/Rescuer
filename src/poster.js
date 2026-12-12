// Posts at most one comment per stuck episode, with a per-run cooldown (see SPEC.md "Fixes and posting").
// DRY_RUN is ON by default: it logs the comment instead of posting it.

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

export function createPoster({ client, dryRun = dryRunFromEnv(), cooldownMs = COOLDOWN_MS, now = () => Date.now(), log = console.log } = {}) {
  if (!dryRun && typeof client?.postComment !== 'function') throw new Error('Posting for real needs a client with postComment')
  const runs = new Map() // runId → { inEpisode, commented, lastPostAt }

  return {
    dryRun,

    // Call on every check of a run. Returns { action, reason?, text? };
    // action: 'none' (not stuck), 'skipped', 'logged' (dry run), 'posted' or 'failed'.
    async handle(runId, detection, fix) {
      const s = runs.get(runId) ?? { inEpisode: false, commented: false, lastPostAt: null }
      runs.set(runId, s)

      if (!detection?.stuck) {
        s.inEpisode = false
        s.commented = false
        return { action: 'none', reason: 'not stuck' }
      }
      if (!s.inEpisode) {
        s.inEpisode = true
        s.commented = false
      }
      if (s.commented) return { action: 'skipped', reason: 'already commented in this episode' }
      if (s.lastPostAt !== null && now() - s.lastPostAt < cooldownMs) return { action: 'skipped', reason: 'cooldown' }

      const text = formatComment(fix, detection)
      if (dryRun) {
        log(`[DRY_RUN] would comment on ${runId} as ${AUTHOR}:\n${text}`)
      } else {
        try {
          await client.postComment(runId, { name: AUTHOR, text })
        } catch (error) {
          return { action: 'failed', reason: error.message, text }
        }
      }
      s.commented = true
      s.lastPostAt = now()
      return { action: dryRun ? 'logged' : 'posted', text }
    },
  }
}
