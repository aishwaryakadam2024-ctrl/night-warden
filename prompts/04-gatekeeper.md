Implement src/agents/gatekeeper.js as an Omega agent role ("Gatekeeper"): SonarQube decides every merge.

For an issue in status testing with passing tests:
1. Commit in TARGET_REPO_DIR with message "fix(sonar): <rule> in <file> [night-warden]" and push the branch to origin (our fork).
2. Open a PR with `gh pr create --repo <TARGET_GITHUB_REPO> --base <TARGET_BASE_BRANCH> --head <branch>`. Never target the upstream expressjs/express repo: refuse to run if TARGET_GITHUB_REPO starts with "expressjs/". The PR body has the Sonar issue, Tirion's summary and the test result. Save prNumber and status pr_open in state right after the PR exists.
3. Status gate_wait: poll {SONAR_HOST}/api/qualitygates/project_status?projectKey=<key>&pullRequest=<n> every 2 minutes, up to 30 minutes (log each poll).
4. Merge with `gh pr merge <n> --repo <TARGET_GITHUB_REPO> --squash --delete-branch` only if the gate status is OK and tests passed; mark merged.
5. If the gate is ERROR, comment the failing conditions on the PR, close it, mark rejected with the reason. If it times out, leave it open, mark rejected "gate timeout" and log it as needing a human.

After a restart, an issue already in pr_open or gate_wait must continue polling the same PR, never open a second PR (check `gh pr list --head <branch>` too).

Injectable command runner and fetch for tests. Test: gate OK merges, gate ERROR closes, timeout, resume in gate_wait, upstream refusal. Run npm test at the end. Do not commit.
