Two reliability fixes found in the 21 Dec pull-the-plug demo (runs/pull-the-plug-2026-12-21/). Change only what is needed.

1. src/agents/gatekeeper.js, the merge step. PR #5 had passed the SonarQube gate, but `gh pr merge` hit a GitHub network timeout ("dial tcp ...: i/o timeout") and the issue was rejected at once. Make the merge survive short network trouble:
   - Retry `gh pr merge` only for transient failures (i/o timeout, connection refused/reset, TLS handshake timeout, no such host / could not resolve host, unexpected EOF, HTTP 502/503/504). Three retries, waiting 15 s, 60 s and 180 s, using the injected `sleep`. Log each retry at WARN with the attempt number and the reason.
   - A timed-out merge may still have gone through on GitHub. Before every retry, and before giving up, ask GitHub for the PR state (`gh pr view <n> --repo <repo> --json state`); if it is MERGED, treat it as merged and do not call merge again.
   - Never retry a real refusal (conflict, not mergeable, permission, failing checks): keep today's behaviour (NEEDS_HUMAN, PR left open).
   - The merge must still happen only when the gate is OK. Both engines (omega and classic) must get this.
   - Respect the abort signal the same way the gate polling does, so a shutdown during a wait leaves the issue resumable.
2. src/workflow/fix-issue.js: raise REVIEW_TIMEOUT_MS from 60 s to 150 s. The Claude Code backend needs longer to start on this small machine, so the Omega reviewer often fell back to the rule-based review.

Tests (existing style, fake gh, fake sleep, no real waiting or network): transient failure then success merges; transient failure whose PR is already MERGED counts as merged with a single merge call; three failed retries end as NEEDS_HUMAN with the PR left open; a real refusal is not retried. Keep every existing test green.

Add one sentence about the merge retry to README.md where the Gatekeeper is described. Run npm test at the end. Do not commit.
