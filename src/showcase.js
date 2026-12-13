// What the dashboard shows judges at a glance: recorded facts from the public broadcasts,
// kept as data so the page never invents them. Times are UTC, 12 Dec 2026.

export const SHOWCASE = Object.freeze({
  repo: 'https://github.com/webski101/Rescuer',
  demo: Object.freeze({
    url: 'https://newtv.dev/w/r19d682e9a74026c80778',
    note: 'The demo agent is scripted (no AI), so the failure is reproducible. The detection, the comment and the learning are the live service.',
    comment: "Looks stuck: The last 3 commands failed with the same error: error: 'listen EADDRINUSE: address already in use 127.0.0.1:3000'. Port taken. Stop the old process or start on another port, e.g. PORT=3001. — Rescuer",
    timeline: Object.freeze([
      Object.freeze({ at: '23:22–23:24', text: 'The agent runs its test 3 times without changing anything. Each run fails with EADDRINUSE: its own old dev server holds port 3000.' }),
      Object.freeze({ at: '23:24:30', text: 'Rescuer flags a retry loop and posts catalog fix 13 as @rescuer.' }),
      Object.freeze({ at: '23:24:33', text: 'The agent follows the hint, reruns on PORT=3001, and the test passes.' }),
      Object.freeze({ at: '23:25:00', text: 'Rescuer sees the pass and records the fix as one that worked.' }),
    ]),
  }),
  realAgent: Object.freeze({
    url: 'https://newtv.dev/w/r2f2a87847e911bc94ff5',
    text: 'Watched a real Claude Code session for about 2 minutes (7 steps, none failing): 0 false alarms.',
  }),
})
