# Pull-the-plug tests, 21 Dec 2026 (target: fork Kumar123ips/morgan)

Recorded live on screen. The Express fork had no safe issues left after the 20 Dec night, so these runs used a second real fork.

1. Classic engine, 15:38 to 15:43 UTC: PR #2 opened, process killed with `kill -9` at 15:39:31 while waiting for the SonarQube gate, restarted at 15:39:42, log shows `RESUMING after crash ... (gate_wait, step tests_passed, PR #2)`, the gate passed and PR #2 merged. No duplicate PR.
2. Omega engine (durable fix-issue workflow), 19:50 to 20:13 UTC:
   - killed at 19:51:28 while Tirion was still writing the first fix: `RESUMING after crash ... (no omega checkpoint; progress fixing, step tirion)`, so the unfinished fixer step ran again.
   - killed again at 19:57:00 after PR #4's gate was OK: `RESUMING after crash ... (omega checkpoint reviewer)`; Tirion did not run again, no new PR, PR #4 merged at 19:57:14.
   - PR #5: gate OK, but `gh pr merge` hit a GitHub network timeout, so it was rejected and left open for a human (NEEDS_HUMAN). PRs #6 and #7 merged. Shift: 3 merged, 2 rejected.

Files: `night-2026-12-21.log` / `.jsonl` (all runs of the day on morgan, timestamps in UTC) and the Morning Report of the Omega run.
