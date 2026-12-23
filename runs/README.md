# Run logs

All timestamps are UTC (IST = UTC + 5:30).

| Night | Engine | Target (our fork) | Length | Merged | Not merged | Files |
| --- | --- | --- | --- | --- | --- | --- |
| **2: 22 Dec 2026** | **Omega workflow** | validatorjs/validator.js | 6h 34m | **79** | 5 | [log](night-2026-12-22.log), [jsonl](night-2026-12-22.jsonl), [Morning Report](morning-report-2026-12-22.md) |
| 1: 20 Dec 2026 | step ledger (`NIGHT_ENGINE=classic`) | expressjs/express | 6h 06m | 25 | 0 | [log](night-2026-12-20.log), [jsonl](night-2026-12-20.jsonl), [Morning Report](morning-report-2026-12-20.md) |

Also here: [pull-the-plug tests](pull-the-plug-2026-12-21/) (21 Dec, `kill -9` during real jobs) and the short [rehearsal](rehearsal/) before night 1.

## Notes on night 2

- **One human touch, early on.** The SonarQube GitHub App had not been given access to the new fork, so PR #1 got no analysis. At 14:39 UTC, ten minutes in, a human granted access and closed and reopened PR #1 to trigger the check. Nothing was touched after that: **6h 24m unattended**, 14:39 to 21:04 UTC.
- **The gate blocked two fixes that had passed all 323 tests** (PRs #23 and #24, new reliability issue). The agents closed them.
- **PR #10 never got a gate result.** SonarQube Cloud started the analysis and did not finish it. After 30 minutes the agents left the PR open for a human and moved on.
- Tirion made no change for two issues (empty diff), so no PR was opened.
- 81 PRs carry a review written by the Omega reviewer agent.
- 103 of the 109 issues were the same small rule (`javascript:S7773`, prefer `Number.parseInt` and friends), so the count says more about steady unattended work than about hard bugs.
- **The Morning Report was re-laid out after the night.** On 23 Dec Tirion rewrote the report so the problems come first ([prompt 13](../prompts/13-readable-report.md)), and we rebuilt this night's report with `npm run report` from the same log and state. The numbers and the headline did not change. The version the agents wrote at 21:04 UTC is in the [git history](https://github.com/Kumar123ips/night-warden/blob/e3d6c7f/runs/morning-report-2026-12-22.md).
