Implement src/agents/scout.js as an Omega agent role ("Scout").

It calls the SonarQube Cloud Web API GET {SONAR_HOST}/api/issues/search with SONAR_TOKEN as a bearer token, for componentKeys=SONAR_PROJECT_KEY, resolved=false, types=CODE_SMELL,BUG, paging (ps=100) through all results. For each issue keep key, rule, severity, message, file path (strip the "projectKey:" prefix from component) and line.

Skip issues already present in state/progress.json (any status). Rank the rest: prefer small, local, low-risk rules (unused variables or imports, prefer const, redundant code, simple refactors, missing default cases) and MINOR/MAJOR severity in lib/ files that have tests; send risky ones (anything touching the public API, security-sensitive code, or more than one file) to the end, or mark them skipped with a clear reason.

Use the Omega agent (configured backend) only to write a one-sentence "why this is safe to fix" note per issue, at most 10 notes per scan; if the model call fails or times out, fall back to the rule-based ranking and log that. Save the queue through state.js and log every decision (queued / skipped and why).

Mock fetch and the model in tests; cover paging, ranking, skipping known issues and the fallback. Run npm test at the end. Do not commit.
