// After Rescuer gives a hint, keep checking that run. If a test passes after the hint, save
// { errorText, fixGiven, worked: true } so the fix joins the lookup (see SPEC.md "Learning").

import { orderSteps } from './detector.js'

export const LEARNER_CONFIG = Object.freeze({
  watchMs: 60 * 60 * 1000, // stop watching a run this long after the hint
})

const ENDED = new Set(['done', 'error', 'stopped'])

// The first test step with ok: true after the first `baseline` steps, or null.
export function passedAfter(steps, baseline) {
  return orderSteps(Array.isArray(steps) ? steps : []).slice(baseline).find((s) => s?.type === 'test' && s.ok === true) ?? null
}

export function createLearner({ client, store, now = () => Date.now(), watchMs = LEARNER_CONFIG.watchMs } = {}) {
  if (typeof client?.getTrajectory !== 'function') throw new Error('createLearner needs a client with getTrajectory')
  if (typeof store?.save !== 'function') throw new Error('createLearner needs a store')
  const watching = new Map() // runId → { errorText, fixGiven, posted, baseline, since }

  return {
    // Call after a hint. stepCount: how many steps the run had when the hint was made.
    // posted: false for DRY_RUN (saved, but never used for lookup). A newer hint replaces the old one.
    track(runId, { errorText = null, fix, posted, stepCount }) {
      if (typeof runId !== 'string' || !runId) throw new TypeError('track needs a runId')
      if (!fix || fix.id === undefined || typeof fix.hint !== 'string') throw new TypeError('track needs the fix that was given')
      if (!Number.isInteger(stepCount) || stepCount < 0) throw new TypeError('track needs stepCount')
      watching.set(runId, {
        errorText,
        // A learned fix is saved under its original source, so counts add up per real fix.
        fixGiven: { source: fix.learnedFrom ?? fix.source, id: fix.id, hint: fix.hint },
        posted: posted === true,
        baseline: stepCount,
        since: now(),
      })
    },

    watching() {
      return [...watching.keys()]
    },

    // Returns { status }: 'worked' (saved, with record), 'waiting', 'ended', 'expired',
    // 'error' (still watching; tried again next time) or 'not-watching'.
    async check(runId) {
      const w = watching.get(runId)
      if (!w) return { status: 'not-watching' }

      let run
      try {
        run = await client.getTrajectory(runId)
      } catch (error) {
        return { status: 'error', reason: error.message }
      }

      if (passedAfter(run?.steps, w.baseline)) {
        const record = { runId, errorText: w.errorText, fixGiven: w.fixGiven, worked: true, posted: w.posted }
        try {
          await store.save(record)
        } catch (error) {
          return { status: 'error', reason: error.message }
        }
        watching.delete(runId)
        return { status: 'worked', record }
      }
      if (run?.live === false || ENDED.has(run?.status)) {
        watching.delete(runId)
        return { status: 'ended' }
      }
      if (now() - w.since >= watchMs) {
        watching.delete(runId)
        return { status: 'expired' }
      }
      return { status: 'waiting' }
    },

    // Checks every watched run once, one at a time. Returns { runId: result }.
    async checkAll() {
      const results = {}
      for (const runId of [...watching.keys()]) results[runId] = await this.check(runId)
      return results
    },
  }
}
