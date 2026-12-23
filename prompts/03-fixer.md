Implement src/agents/fixer.js as an Omega agent role ("Fixer") that hands every code change to Tirion, following Omega cookbook recipe 52 (run a coding agent's CLI as a worker).

For the next queued issue:
1. In TARGET_REPO_DIR: git checkout TARGET_BASE_BRANCH, git pull origin, create branch night-warden/<short issue key>. Save step + branch in state.
2. Run Tirion headless as a child process (no shell string, pass args as an array):
   tirion --cd <TARGET_REPO_DIR> --mode build --access auto --format result-json --timeout <TIRION_TIMEOUT_SECONDS> --prompt "<instructions>"
   The instructions tell Tirion: fix only this SonarQube issue (rule, message, file, line); change as little as possible; keep public behaviour the same; do not edit tests unless the fix needs it; do not commit; run npm test before finishing.
3. Parse the result JSON (final_text, outcome, session_id, usage) and save session_id and a short summary in state.
4. Run npm test yourself in TARGET_REPO_DIR. If tests fail or git diff is empty, mark the issue rejected with the reason, discard the changes, delete the branch, and move on.

Error handling:
- Exit code 75 = provider connection lost: put the issue back to queued, retry later.
- If the output mentions a usage limit / rate limit, log RATE_LIMITED, put the issue back to queued, and tell the caller to wait 30 minutes before the next attempt. This never counts as a failed attempt.
- At most 2 real attempts per issue, then rejected.
Update state after every step so a crash at any point resumes at the same step (for example, if it crashed after Tirion finished, re-run only the tests).

Make the tirion runner and the git/npm command runner injectable so tests can fake them. Test success, test failure, empty diff, rate limit and resume-after-crash. Run npm test at the end. Do not commit.
