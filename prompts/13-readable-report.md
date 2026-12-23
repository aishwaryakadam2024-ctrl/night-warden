Rework src/agents/reporter.js so a tired human can read the Morning Report in one minute. The night 2 report (runs/morning-report-2026-12-22.md) is accurate but 421 lines long: problems start at line 104 under a table of 79 near-identical fixes, the timeline lists 109 lines like "14:31 queued AaKeJ39HPLzj", the reviewer's explanation of blocked fixes is missing, and nothing says that 25 issues were still waiting at the end.

Every number and quote must still come from the state file or the log. Never invent or guess; leave a part out when its data is missing (older logs have no reviews). Keep it honest and a little fun, in plain words.

New order, for both the .md and the self-contained .html (inline CSS, readable on a phone):

1. Title and the one-line headline written by the Omega agent. When a report for that date already exists, `npm run report` reuses its headline instead of asking the model again.
2. "The night in numbers": shift length, issues seen, merged, not merged, still waiting (queued or unfinished issues; this is new), skipped, reviews by the Omega agent, crashes survived. Merged + not merged + still waiting + skipped must add up to issues seen; if earlier shifts merged some, keep the "Already merged before this shift" line and count them too. Test the sum.
3. "Look at these first": what needs a human. PRs left open, then fixes the quality gate blocked. For each: PR link, file, the rule, the reason in plain words, and the first two or three sentences of the reviewer's own text as a quote (the issue's `review` field in the state), cut at a sentence end. Say when the tests had passed and the gate still said no. If there is nothing, say "Nothing. Have your coffee."
4. "What did not work": every other rejection in plain words, for example "Tirion made no change" instead of "empty diff: tirion changed nothing". Translate SonarQube conditions: ratings 1 to 5 are A to E, so "new_reliability_rating: actual 3 GT threshold 1" becomes "Reliability on new code was C, the gate needs A". Unknown metrics keep their raw text.
5. "What got merged": grouped by rule, biggest first: rule, count, one plain sentence with the rule's SonarQube message from the state, and the files with counts.
6. "Hour by hour": one line per hour with what happened (for example "17:00 UTC: 12 merged, 1 blocked by the gate"), plus separate lines only for real events: shift start and end, crash resumes, rate-limit waits, gate timeouts. Never list queued issues.
7. "Every merged PR": the full table with Tirion's summary, last, inside <details> in both formats (GitHub renders it).

Escape all text that comes from the state or the log, as today. Update the existing reporter tests to the new layout and add tests for: the sum, the reviewer quote, the plain-word reasons, grouping, the hourly lines without queued issues, headline reuse, and an old log without reviews. No duplicated blocks between the md and html writers beyond what is needed.

A real data set is at /home/abhi_singh/nw-run2 (state/progress.json, state/shift.json, runs/night-2026-12-22.jsonl). It is read-only for you: copy it to a temporary folder to try the report, and never write there. Run npm test at the end. Do not commit.
