/**
 * Gatekeeper: the Omega agent role where SonarQube decides every merge.
 *
 * For an issue whose tests passed (status testing, step tests_passed) it commits the fix, pushes
 * the branch to our fork, opens a pull request against the fork (never upstream), polls the
 * SonarQube quality gate for that pull request and merges only when the gate is OK.
 *
 * Progress is saved before each slow step, so after a restart an issue in pr_open or gate_wait
 * continues with the same pull request (`gh pr list --head <branch>` is checked too) and never
 * opens a second one.
 *
 * The command runner (`{ code, stdout, stderr }`, never rejects), `fetch` and `sleep` are injectable.
 */
import { runCommand } from "./fixer.js";

export const GATEKEEPER = Object.freeze({ name: "gatekeeper", role: "Merge a fix only when the quality gate and the tests pass." });

export const POLL_INTERVAL_MS = 2 * 60 * 1000;
export const GATE_TIMEOUT_MS = 30 * 60 * 1000;
export const FORBIDDEN_REPO_PREFIX = "expressjs/";

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tail(text, length = 300) {
  const value = String(text ?? "").trim();
  return value.length > length ? value.slice(-length) : value;
}

/** Throws unless `repo` is a fork we may open pull requests on. */
export function assertSafeRepo(repo) {
  if (typeof repo !== "string" || repo === "") throw new Error(`${GATEKEEPER.name} needs targetGithubRepo`);
  if (repo.toLowerCase().startsWith(FORBIDDEN_REPO_PREFIX)) {
    throw new Error(`${GATEKEEPER.name} refuses to run: ${repo} is the upstream repo, pull requests go to our fork only`);
  }
}

export function commitMessage(issue) {
  return `fix(sonar): ${issue.rule} in ${issue.file} [night-warden]`;
}

export function prBody(issue, testResult = "npm test passed") {
  return [
    "## SonarQube issue",
    `- rule: ${issue.rule}`,
    `- severity: ${issue.severity ?? "(unknown)"}`,
    `- message: ${issue.message ?? "(none)"}`,
    `- file: ${issue.file}${issue.line ? `:${issue.line}` : ""}`,
    `- key: ${issue.key}`,
    "",
    "## Tirion's summary",
    issue.summary || "(no summary)",
    "",
    "## Test result",
    testResult,
    "",
    "_Opened by night-warden. Merged only if the SonarQube quality gate is OK._"
  ].join("\n");
}

export function parsePrNumber(text) {
  const match = /\/pull\/(\d+)/.exec(String(text ?? ""));
  return match ? Number(match[1]) : null;
}

/** The issue to guard: the given key, else one with an open PR, else the first one ready. */
export function pickIssue(store, key) {
  if (key) return store.get(key) ?? null;
  const open = store.list({ status: ["gate_wait", "pr_open"] })[0];
  return open ?? store.list({ status: "testing" }).find((issue) => issue.step === "tests_passed") ?? null;
}

/** Fetches the quality gate of a pull request: `{ status, conditions }`; throws on HTTP/network errors. */
export async function fetchGate({ sonar, prNumber, fetch: fetchImpl = globalThis.fetch }) {
  const params = new URLSearchParams({ projectKey: sonar.projectKey, pullRequest: String(prNumber) });
  const response = await fetchImpl(`${sonar.host}/api/qualitygates/project_status?${params}`, {
    headers: { Authorization: `Bearer ${sonar.token}`, Accept: "application/json" }
  });
  if (!response.ok) throw new Error(`SonarQube answered HTTP ${response.status}`);
  const body = await response.json();
  return { status: body?.projectStatus?.status ?? "NONE", conditions: body?.projectStatus?.conditions ?? [] };
}

export function describeConditions(conditions) {
  const failing = conditions.filter((c) => c.status === "ERROR");
  if (failing.length === 0) return "no failing condition reported";
  return failing.map((c) => `${c.metricKey}: actual ${c.actualValue ?? "?"} ${c.comparator ?? ""} threshold ${c.errorThreshold ?? "?"}`.replace(/\s+/g, " ").trim()).join("; ");
}

export const MERGE_RETRY_DELAYS_MS = Object.freeze([15_000, 60_000, 180_000]);

const TRANSIENT_MERGE_ERROR = /i\/o timeout|connection refused|connection reset|tls handshake timeout|no such host|could not resolve host|unexpected eof|\b50[234]\b/i;

/** True when a failed `gh pr merge` looks like short network trouble rather than a refusal. */
export function isTransientFailure(output) {
  return TRANSIENT_MERGE_ERROR.test(String(output ?? ""));
}

const RESUMABLE_STATUSES = ["pr_open", "gate_wait"];

/** What the steps below share: the repo, git/gh runners, a logger and the issue's key. */
function context({ config, store, logger, key, run }) {
  if (!config || !store || !logger) throw new Error(`${GATEKEEPER.name} needs config, store and logger`);
  assertSafeRepo(config.targetGithubRepo);
  const cwd = config.targetRepoDir;
  const log = logger.child ? logger.child(GATEKEEPER.name) : logger;
  return {
    config, store, log, key, cwd,
    repo: config.targetGithubRepo,
    base: config.targetBaseBranch,
    git: (...args) => run("git", args, { cwd }),
    gh: (...args) => run("gh", args, { cwd }),
    /** Marks the issue rejected and logs why. */
    reject(reason, prNumber) {
      store.update(key, { status: "rejected", reason });
      log.warn("rejected", { key, prNumber, reason });
    }
  };
}

async function must(result, what) {
  if (result.code !== 0) throw new Error(`${what} failed (exit ${result.code}): ${tail(result.stderr || result.stdout)}`);
  return result;
}

/** The number of the open PR for `branch`, or null when there is none. */
async function findOpenPr(ctx, branch) {
  const listed = await must(await ctx.gh("pr", "list", "--repo", ctx.repo, "--head", branch, "--state", "open", "--json", "number"), "gh pr list");
  try {
    return JSON.parse(listed.stdout || "[]")[0]?.number ?? null;
  } catch {
    throw new Error(`gh pr list returned unreadable output: ${tail(listed.stdout)}`);
  }
}

/** Steps 1-2 for an issue whose tests passed: commit, push and open the PR. */
async function commitPushAndOpen(ctx, issue, branch) {
  const { key, log, store } = ctx;
  const status = await must(await ctx.git("status", "--porcelain"), "git status");
  if (status.stdout.trim() !== "") {
    await must(await ctx.git("add", "-A"), "git add");
    await must(await ctx.git("commit", "-m", commitMessage(issue)), "git commit");
    log.info("committed", { key, message: commitMessage(issue) });
  }
  await must(await ctx.git("push", "-u", "origin", branch), "git push");
  log.info("pushed", { key, branch });
  const created = await must(
    await ctx.gh("pr", "create", "--repo", ctx.repo, "--base", ctx.base, "--head", branch, "--title", commitMessage(issue), "--body", prBody(issue)),
    "gh pr create"
  );
  const number = parsePrNumber(created.stdout) ?? parsePrNumber(created.stderr);
  if (!number) throw new Error(`Could not read the PR number from gh: ${tail(created.stdout)}`);
  log.info("PR opened", { key, prNumber: number });
  return store.update(key, { prNumber: number, status: "pr_open" });
}

/**
 * Steps 1-2: commits, pushes and opens the pull request for an issue whose tests passed (status
 * testing, step tests_passed). An issue already in pr_open or gate_wait, or a branch that
 * `gh pr list --head` finds a PR for, keeps that PR: a second one is never opened. Resolves to the
 * updated issue (status pr_open or later, `prNumber` set).
 */
export async function openPullRequest({ config, store, logger, issueKey, run = runCommand } = {}) {
  const ctx = context({ config, store, logger, key: issueKey, run });
  const issue = store.get(issueKey);
  if (!issue) throw new Error(`Unknown issue ${issueKey}`);
  const resuming = RESUMABLE_STATUSES.includes(issue.status);
  if (!resuming && !(issue.status === "testing" && issue.step === "tests_passed")) {
    throw new Error(`Issue ${issueKey} is not ready for the gate (status ${issue.status}, step ${issue.step})`);
  }
  if (!issue.branch) throw new Error(`Issue ${issueKey} has no branch`);
  if (resuming && issue.prNumber) return issue;
  const existing = await findOpenPr(ctx, issue.branch);
  if (resuming) {
    if (!existing) throw new Error(`Issue ${issueKey} is ${issue.status} but has no PR number and none was found for ${issue.branch}`);
    return store.update(issueKey, { prNumber: existing });
  }
  if (existing) {
    ctx.log.info("PR already exists for the branch; reusing it", { key: issueKey, branch: issue.branch, prNumber: existing });
    return store.update(issueKey, { prNumber: existing, status: "pr_open" });
  }
  return commitPushAndOpen(ctx, issue, issue.branch);
}

/**
 * Step 3: polls the quality gate of the issue's PR until it is OK or ERROR. Resolves to
 * `{ status: "OK" | "ERROR" | "TIMEOUT", conditions, prNumber, waitedMs }`. A timeout rejects the
 * issue ("gate timeout") and leaves the PR open for a human.
 */
export async function waitForGate({
  config, store, logger, issueKey, fetch: fetchImpl = globalThis.fetch, sleep = defaultSleep,
  pollIntervalMs = POLL_INTERVAL_MS, timeoutMs = GATE_TIMEOUT_MS
} = {}) {
  const ctx = context({ config, store, logger, key: issueKey, run: runCommand });
  const { log } = ctx;
  let issue = store.get(issueKey);
  if (!issue?.prNumber) throw new Error(`Issue ${issueKey} has no pull request to wait for`);
  const prNumber = issue.prNumber;
  if (issue.status !== "gate_wait") issue = store.update(issueKey, { status: "gate_wait" });
  let waited = 0;
  for (let poll = 1; ; poll += 1) {
    let gate = null;
    try {
      gate = await fetchGate({ sonar: config.sonar, prNumber, fetch: fetchImpl });
      log.info("gate poll", { key: issueKey, prNumber, poll, gate: gate.status });
    } catch (error) {
      log.warn("gate poll failed", { key: issueKey, prNumber, poll, error: error.message });
    }
    if (gate && (gate.status === "OK" || gate.status === "ERROR")) return { status: gate.status, conditions: gate.conditions, prNumber, waitedMs: waited };
    if (waited + pollIntervalMs > timeoutMs) {
      ctx.reject("gate timeout", prNumber);
      log.warn("NEEDS_HUMAN: quality gate timed out; PR left open", { key: issueKey, prNumber, waitedMinutes: waited / 60_000 });
      return { status: "TIMEOUT", conditions: [], prNumber, waitedMs: waited };
    }
    await sleep(pollIntervalMs);
    waited += pollIntervalMs;
  }
}

/** Adds `body` as a comment on the issue's pull request. */
export async function commentOnPullRequest({ config, store, logger, issueKey, body, run = runCommand } = {}) {
  const ctx = context({ config, store, logger, key: issueKey, run });
  const prNumber = store.get(issueKey)?.prNumber;
  if (!prNumber) throw new Error(`Issue ${issueKey} has no pull request to comment on`);
  return ctx.gh("pr", "comment", String(prNumber), "--repo", ctx.repo, "--body", body);
}

/** Step 5: a gate ERROR closes the PR with a comment and rejects the issue. Resolves to the reason. */
export async function closeOnGateError({ config, store, logger, issueKey, conditions = [], run = runCommand } = {}) {
  const ctx = context({ config, store, logger, key: issueKey, run });
  const prNumber = store.get(issueKey)?.prNumber;
  const failing = describeConditions(conditions);
  const reason = `quality gate ERROR: ${failing}`;
  await ctx.gh("pr", "comment", String(prNumber), "--repo", ctx.repo, "--body", `SonarQube quality gate failed, closing.\n\nFailing conditions: ${failing}`);
  await ctx.gh("pr", "close", String(prNumber), "--repo", ctx.repo);
  ctx.reject(reason, prNumber);
  return reason;
}

/**
 * Step 4: squash-merges the PR (the caller has checked that the gate is OK) and marks the issue
 * merged; a failing merge leaves the PR open and rejects the issue. Resolves to `{ merged, reason? }`.
 * Run again after a crash, it notices a PR that was already merged and does not merge twice.
 */
export async function mergePullRequest({ config, store, logger, issueKey, run = runCommand, sleep = defaultSleep } = {}) {
  const ctx = context({ config, store, logger, key: issueKey, run });
  const { key, log } = ctx;
  const prNumber = store.get(key)?.prNumber;
  for (let attempt = 0; ; attempt += 1) {
    const merged = await ctx.gh("pr", "merge", String(prNumber), "--repo", ctx.repo, "--squash", "--delete-branch");
    if (merged.code === 0) break;
    // A timed-out merge may still have gone through: ask GitHub before retrying or giving up.
    if (await alreadyMerged(ctx, prNumber)) break;
    const output = merged.stderr || merged.stdout;
    if (attempt >= MERGE_RETRY_DELAYS_MS.length || !isTransientFailure(output)) {
      const reason = `gh pr merge failed (exit ${merged.code}): ${tail(output)}`;
      log.warn("NEEDS_HUMAN: merge failed; PR left open", { key, prNumber, reason });
      ctx.reject(reason, prNumber);
      return { merged: false, reason };
    }
    log.warn("merge failed with a transient error; retrying", { key, prNumber, attempt: attempt + 1, reason: tail(output), waitMs: MERGE_RETRY_DELAYS_MS[attempt] });
    await sleep(MERGE_RETRY_DELAYS_MS[attempt]); // an aborted sleep rejects (ShiftPaused): the issue stays resumable
  }
  store.update(key, { status: "merged", reason: null });
  log.info("merged", { key, prNumber });
  return { merged: true };
}

async function alreadyMerged(ctx, prNumber) {
  const view = await ctx.gh("pr", "view", String(prNumber), "--repo", ctx.repo, "--json", "state");
  try {
    return view.code === 0 && JSON.parse(view.stdout || "{}").state === "MERGED";
  } catch {
    return false;
  }
}

/**
 * Takes the next issue (or `issueKey`) through commit, PR, gate and merge. Resolves to
 * `{ outcome, key, issue, prNumber?, reason? }`, outcome one of idle, merged, rejected, timeout.
 */
export async function guard({ config, store, logger, issueKey, run = runCommand, fetch: fetchImpl = globalThis.fetch, sleep = defaultSleep, pollIntervalMs, timeoutMs } = {}) {
  if (!config || !store || !logger) throw new Error(`${GATEKEEPER.name} needs config, store and logger`);
  assertSafeRepo(config.targetGithubRepo);
  const log = logger.child ? logger.child(GATEKEEPER.name) : logger;
  const picked = pickIssue(store, issueKey);
  if (!picked) {
    log.info("no issue ready for the gate");
    return { outcome: "idle", key: null, issue: null };
  }
  const key = picked.key;
  const done = (outcome, extra = {}) => ({ outcome, key, issue: store.get(key), ...extra });
  const common = { config, store, logger, issueKey: key, run };

  const { prNumber } = await openPullRequest(common);
  const gate = await waitForGate({ ...common, fetch: fetchImpl, sleep, pollIntervalMs, timeoutMs });
  if (gate.status === "TIMEOUT") return done("timeout", { prNumber, reason: "gate timeout" });
  if (gate.status === "ERROR") {
    const reason = await closeOnGateError({ ...common, conditions: gate.conditions });
    return done("rejected", { prNumber, reason });
  }
  const merge = await mergePullRequest({ ...common, sleep });
  return merge.merged ? done("merged", { prNumber }) : done("rejected", { prNumber, reason: merge.reason });
}
