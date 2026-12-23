Implement src/index.js as an Omega workflow following cookbook 39 (crash-safe workflow) and 41 (nightly scheduled agent).

On start: create a run id, log "SHIFT START" with the settings (never the token). If state has unfinished work (any issue in fixing, testing, pr_open or gate_wait), log "RESUMING after crash" naming each issue and the step it resumes from, then continue from that exact step without redoing finished issues.

Loop until MAX_FIXES_PER_NIGHT issues are merged or RUN_HOURS have passed:
- Scout at start and again every 2 hours.
- Then one issue at a time: Fixer, then Gatekeeper.
- If Fixer reports a rate limit, sleep 30 minutes (log it).
- If the queue is empty, sleep 20 minutes and let Scout look again.
- Write a "HEARTBEAT" line every 10 minutes while sleeping or waiting, with counts (merged / rejected / queued), so the log shows the agents alive all night.

Handle SIGINT and SIGTERM: finish writing state, log "SHIFT PAUSED", exit 0. At the end run the Reporter and log "SHIFT END".

Add npm scripts: "start" (node src/index.js) and "night" (same, with RUN_HOURS from .env). Add a test that interrupts the workflow mid-issue (simulated crash), restarts it and checks no merged issue is repeated and the in-progress issue resumes at its step. Run npm test at the end. Do not commit.
