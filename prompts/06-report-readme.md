Implement src/agents/reporter.js ("Reporter"). From state and the night's JSONL log, write runs/morning-report-<date>.md and a single self-contained runs/morning-report-<date>.html (inline CSS, no external assets, readable on a phone).

Sections:
- A one-line headline written by the Omega agent (fall back to a template if the model fails).
- Numbers: shift length, issues seen, merged, rejected, skipped, rate-limit waits, restarts/resumes.
- Merged PRs: table with PR link, Sonar rule, file, and Tirion's one-line summary.
- "What went wrong": every rejection with its honest reason (tests failed, gate failed, timeout, empty diff).
- "Needs a human": issues the agents refused to touch and why.
- Timeline of the night (hour by hour).
Fun to read, but every number must come from the log or state.

Add npm script "report" to regenerate the report from existing logs. Test the reporter with a fixture log.

Then finish README.md: what the agents do; architecture diagram (mermaid) showing Scout → Fixer → Tirion → tests → Gatekeeper → SonarQube PR gate → merge; how Omega hands every code change to Tirion and SonarQube gates every merge; setup (.env, gh, tirion, omega login --reuse); how to run a night shift; how to do the pull-the-plug test; where logs and reports live; "Tools used": Tirion (main builder, prompts in prompts/), Omega, SonarQube Cloud, and Claude Code (used only to write these prompts and the setup scripts). Run npm test at the end. Do not commit.
