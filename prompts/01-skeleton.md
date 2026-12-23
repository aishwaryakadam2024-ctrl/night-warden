Create a Node.js 22 project called "night-warden" in this folder: a team of AI agents built on Future AGI's Omega framework that works overnight on a target GitHub repo (our fork of expressjs/express) to fix SonarQube issues, one small safe fix at a time.

Use only these Omega packages: @future-agi/omega-core, @future-agi/omega-sdk, @future-agi/omega-memory. Never install anything from the @omega scope. Before writing code, read the Omega cookbook recipes examples/cookbook/39-crash-safe-workflow, examples/cookbook/41-nightly-scheduled-agent and recipe 52 (run a coding agent's CLI as a worker) in https://github.com/future-agi/omega and follow their patterns and APIs exactly (check the real exports in node_modules after installing; do not invent APIs).

The agents' own LLM calls go through Omega. The model backend is configurable with OMEGA_BACKEND (default "claude-code", which uses the locally signed-in Claude Code CLI; no API key needed).

Structure:
- src/agents/scout.js, src/agents/fixer.js, src/agents/gatekeeper.js, src/agents/reporter.js
- src/lib/state.js: crash-safe progress store in state/progress.json (write a temp file then rename). Each issue has: key, rule, severity, message, file, line, status (queued|fixing|testing|pr_open|gate_wait|merged|rejected|skipped), step, attempts, branch, prNumber, reason, timestamps.
- src/lib/log.js: append-only logs: runs/night-<YYYY-MM-DD>.log (human readable, ISO timestamps, agent name) and runs/night-<YYYY-MM-DD>.jsonl (one JSON event per line). The runs/ folder is committed (it is our proof of the overnight run), so never write secrets into it.
- src/lib/config.js: reads .env with dotenv and validates. Settings: TARGET_REPO_DIR, TARGET_GITHUB_REPO, TARGET_BASE_BRANCH, SONAR_TOKEN, SONAR_PROJECT_KEY, SONAR_ORG, SONAR_HOST (default https://sonarcloud.io), OMEGA_BACKEND, MAX_FIXES_PER_NIGHT (default 20), RUN_HOURS (default 7), TIRION_TIMEOUT_SECONDS (default 900). Never log SONAR_TOKEN.
- src/index.js: the night shift entry point (stub for now).
- .env.example with every setting and no real values; .gitignore with .env, state/, node_modules, coverage/; MIT LICENSE (copyright 2026 Team Graveyard); README.md (short for now).
- Tests with node:test in test/. npm scripts: "test" runs the tests, "coverage" runs them with c8 and writes coverage/lcov.info.

In this first step implement state.js, log.js and config.js completely, with unit tests that cover them well, and leave the four agents as small documented stubs. Keep functions small, no duplicated code, no unused variables, so the SonarQube quality gate passes. Run npm test at the end and make sure it passes. Do not commit; I will review and commit.
