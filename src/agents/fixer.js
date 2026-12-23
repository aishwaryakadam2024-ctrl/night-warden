/**
 * Fixer: the Omega agent role that makes one small, safe fix for one queued SonarQube issue.
 *
 * Following Omega cookbook recipe 52 (run a coding agent's CLI as a worker), the Fixer never edits
 * code itself: it hands every code change to Tirion, run headless as a child process with its
 * arguments passed as an array (no shell string). The Fixer owns the git branch, checks Tirion's
 * work with the repo's own tests, and records each step in the progress store before moving on,
 * so a crash at any point resumes at the same step.
 *
 * Steps saved in `issue.step` (status `fixing` unless noted):
 *   branch        setting up the branch (checkout base, pull, create the issue's branch, see branchName)
 *   branched      branch ready, Tirion not started
 *   tirion        Tirion is running (the attempt is already counted)
 *   fixed         Tirion finished; session id and summary saved (status `testing`)
 *   tests_passed  npm test passed and the diff is not empty (status `testing`); ready for the gatekeeper
 *
 * The tirion runner and the git/npm command runner are injectable; both resolve to
 * `{ code, stdout, stderr }` and never reject on a non-zero exit.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { throwIfPaused } from "../lib/pause.js";

export const FIXER = Object.freeze({ name: "fixer", role: "Make one small, safe fix for one issue by handing the code change to Tirion." });

export const MAX_ATTEMPTS = 2;
export const RATE_LIMIT_WAIT_MS = 30 * 60 * 1000;
export const CONNECTION_LOST_EXIT_CODE = 75;
export const BRANCH_PREFIX = "night-warden/";
export const SUMMARY_LENGTH = 300;

const RATE_LIMIT = /\b(?:usage|rate)[\s_-]?limit|too many requests/i;
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Runs `command` with `args` (no shell) and resolves to `{ code, stdout, stderr }`, whatever the exit code.
 * Aborting `signal` kills the child; the caller decides what that means (see throwIfPaused).
 */
export function runCommand(command, args, { cwd, timeoutMs, signal } = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { cwd, timeout: timeoutMs ?? 0, maxBuffer: MAX_BUFFER, encoding: "utf8", signal }, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout, stderr });
      const numeric = typeof error.code === "number";
      resolve({ code: numeric ? error.code : 1, stdout: stdout ?? "", stderr: `${stderr ?? ""}${numeric ? "" : `\n${error.message}`}` });
    });
  });
}

/** Runs the `tirion` CLI with `args`; it gets a minute over its own timeout before it is killed. */
export function runTirionCli(args, { cwd, timeoutSeconds, signal } = {}) {
  return runCommand("tirion", args, { cwd, signal, timeoutMs: timeoutSeconds ? (timeoutSeconds + 60) * 1000 : 0 });
}

/**
 * night-warden/<last 8 characters of the key>-<first 6 hex of SHA-1(full key)>, for example
 * night-warden/qrjEDi5a-1f3c9b. SonarQube keys of one project share a long prefix, so the tail plus a
 * hash of the whole key keeps every issue's branch different, short, readable and stable.
 */
export function branchName(issue) {
  const key = String(issue.key);
  const tail = key.replaceAll(/[^\w-]/g, "").slice(-8) || "issue";
  const hash = createHash("sha1").update(key).digest("hex").slice(0, 6);
  return `${BRANCH_PREFIX}${tail}-${hash}`;
}

/** What Tirion is told to do for one issue. */
export function buildInstructions(issue) {
  return [
    "Fix only this one SonarQube issue:",
    `- rule: ${issue.rule}`,
    `- message: ${issue.message ?? "(none)"}`,
    `- file: ${issue.file}`,
    `- line: ${issue.line ?? "(unknown)"}`,
    "",
    "Rules:",
    "- Change as little as possible; touch nothing unrelated to this issue.",
    "- Keep public behaviour exactly the same.",
    "- Do not edit tests unless the fix needs it.",
    "- Never add NOSONAR, eslint-disable, noinspection, @ts-ignore, @ts-expect-error or any other comment or annotation that silences a rule. Fix the code itself.",
    "- If the issue cannot be fixed without changing behaviour, change nothing and say so.",
    "- Do not commit, push or create branches.",
    "- Run npm test before finishing and make sure it passes."
  ].join("\n");
}

const SUPPRESSION = /NOSONAR|eslint-disable|noinspection|@ts-ignore|@ts-expect-error/i;
export const SUPPRESSION_REASON = "suppression comment instead of a fix";

/** The added lines of a unified diff that silence a rule instead of fixing it. */
export function findSuppressions(diffText) {
  return String(diffText ?? "")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++") && SUPPRESSION.test(line))
    .map((line) => line.slice(1));
}

/** The tirion argument array for one issue. */
export function tirionArgs({ repoDir, timeoutSeconds, instructions }) {
  return ["--cd", repoDir, "--mode", "build", "--access", "auto", "--format", "result-json", "--timeout", String(timeoutSeconds), "--prompt", instructions];
}

/** Parses Tirion's result JSON (the whole stdout, or its last JSON line); `null` when there is none. */
export function parseResult(stdout) {
  const text = String(stdout ?? "").trim();
  const candidates = [text, ...text.split(/\r?\n/).reverse().filter((line) => line.trim().startsWith("{"))];
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return { finalText: value.final_text ?? "", outcome: value.outcome ?? null, sessionId: value.session_id ?? null, usage: value.usage ?? null };
      }
    } catch {
      // not JSON; try the next candidate
    }
  }
  return null;
}

/** True when Tirion's output says it hit a usage or rate limit. */
export function isRateLimited(result) {
  return RATE_LIMIT.test(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
}

/** A one-line summary of at most SUMMARY_LENGTH characters. */
export function summarize(text) {
  const line = String(text ?? "").replaceAll(/\s+/g, " ").trim();
  return line.length > SUMMARY_LENGTH ? `${line.slice(0, SUMMARY_LENGTH - 1)}…` : line;
}

function tail(text, length = 500) {
  const value = String(text ?? "").trim();
  return value.length > length ? value.slice(-length) : value;
}

/** The issue to work on: the given key, else one left in flight, else the first queued. */
export function pickIssue(store, key) {
  if (key) return store.get(key) ?? null;
  const inFlight = store.list({ status: ["fixing", "testing"] }).find((issue) => issue.step !== "tests_passed");
  return inFlight ?? store.list({ status: "queued" })[0] ?? null;
}

/**
 * Works on the next issue (or `issueKey`) until it is ready for the gatekeeper, rejected or put
 * back in the queue. When `signal` aborts while Tirion or the tests run, the child is killed and
 * ShiftPaused is thrown with the issue left at its current step (never rejected). Resolves to `{ outcome, key, issue, reason?, waitMs? }`, where outcome is:
 *   idle          nothing to do
 *   ready         tests pass and there is a diff (status testing, step tests_passed)
 *   rejected      given up on the issue
 *   requeued      a failed Tirion attempt; the issue is queued for another try
 *   skipped       the change only added a suppression comment; it was discarded and the issue skipped
 *   retry_later   Tirion lost its provider connection (exit 75); the issue is queued again
 *   rate_limited  Tirion hit a usage/rate limit; the issue is queued again; wait `waitMs` first
 */
export async function fix({ config, store, logger, issueKey, signal, runTirion = runTirionCli, run = runCommand, maxAttempts = MAX_ATTEMPTS } = {}) {
  if (!config || !store || !logger) throw new Error(`${FIXER.name} needs config, store and logger`);
  const log = logger.child ? logger.child(FIXER.name) : logger;
  const picked = pickIssue(store, issueKey);
  if (!picked) {
    log.info("no queued issue to fix");
    return { outcome: "idle", key: null, issue: null };
  }
  const key = picked.key;
  const repoDir = config.targetRepoDir;
  const base = config.targetBaseBranch;
  const git = (...args) => run("git", args, { cwd: repoDir });
  const done = (outcome, extra = {}) => ({ outcome, key, issue: store.get(key), ...extra });

  const mustGit = async (...args) => {
    const result = await git(...args);
    if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed (exit ${result.code}): ${tail(result.stderr || result.stdout, 300)}`);
    return result;
  };

  const cleanTree = async () => {
    await git("reset", "--hard");
    await git("clean", "-fd");
  };

  /** Throws away every change Tirion made, goes back to the base branch and deletes the fix branch. */
  const discard = async (branch) => {
    await cleanTree();
    await git("checkout", base);
    if (branch) await git("branch", "-D", branch);
  };

  /** Puts the issue back in the queue; `uncount` takes back the attempt it was counted as. */
  const requeue = async (issue, { reason, uncount }) => {
    await discard(issue.branch);
    const patch = { status: "queued", step: null, branch: null, reason };
    if (uncount) patch.attempts = Math.max(0, issue.attempts - 1);
    return store.update(key, patch);
  };

  const reject = async (issue, reason) => {
    await discard(issue.branch);
    store.update(key, { status: "rejected", step: null, branch: null, reason });
    log.warn("rejected", { key, reason });
    return done("rejected", { reason });
  };

  let issue = picked;
  if (issue.status === "queued") {
    if (issue.attempts >= maxAttempts) return reject(issue, `gave up after ${issue.attempts} attempts${issue.reason ? `; last: ${issue.reason}` : ""}`);
    issue = store.update(key, { status: "fixing", step: "branch", branch: issue.branch ?? branchName(issue), reason: null });
    log.info("starting fix", { key, rule: issue.rule, file: issue.file, line: issue.line, branch: issue.branch, attempt: issue.attempts + 1 });
  } else {
    log.info("resuming fix", { key, status: issue.status, step: issue.step, branch: issue.branch });
  }

  // Step 1: a fresh branch off the up-to-date base branch.
  if (issue.step === "branch") {
    await cleanTree();
    await mustGit("checkout", base);
    await mustGit("pull", "origin", base);
    await mustGit("checkout", "-B", issue.branch);
    issue = store.update(key, { step: "branched" });
    log.info("branch ready", { key, branch: issue.branch, base });
  }

  // Step 2: Tirion makes the change.
  if (issue.step === "branched" || issue.step === "tirion") {
    if (issue.step === "branched") {
      issue = store.update(key, { step: "tirion", attempts: issue.attempts + 1 });
    } else {
      // Crashed while Tirion was running: run it again from a clean tree, as the same attempt.
      await cleanTree();
      await mustGit("checkout", issue.branch);
    }
    const args = tirionArgs({ repoDir, timeoutSeconds: config.tirionTimeoutSeconds, instructions: buildInstructions(issue) });
    log.info("running tirion", { key, attempt: issue.attempts, timeoutSeconds: config.tirionTimeoutSeconds });
    const result = await runTirion(args, { cwd: repoDir, timeoutSeconds: config.tirionTimeoutSeconds, signal });
    // SIGINT/SIGTERM killed Tirion: leave the issue at step "tirion" so the next start runs it again.
    throwIfPaused(signal);

    if (isRateLimited(result)) {
      log.warn("RATE_LIMITED", { key, exitCode: result.code, waitMinutes: RATE_LIMIT_WAIT_MS / 60_000 });
      await requeue(issue, { reason: "rate limited; retry after a 30 minute wait", uncount: true });
      return done("rate_limited", { waitMs: RATE_LIMIT_WAIT_MS });
    }
    if (result.code === CONNECTION_LOST_EXIT_CODE) {
      log.warn("tirion lost its provider connection; re-queued", { key });
      await requeue(issue, { reason: "provider connection lost; retry later", uncount: true });
      return done("retry_later");
    }
    const parsed = parseResult(result.stdout);
    if (result.code !== 0 || !parsed) {
      const reason = `tirion failed (exit ${result.code}${parsed ? "" : ", no result JSON"}): ${tail(result.stderr || result.stdout, 300)}`;
      if (issue.attempts >= maxAttempts) return reject(issue, reason);
      log.warn("tirion attempt failed; re-queued", { key, attempt: issue.attempts, reason });
      await requeue(issue, { reason, uncount: false });
      return done("requeued", { reason });
    }
    // Deterministic guard: a change that only silences the rule is discarded, never tested or committed.
    await git("add", "-N", ".");
    const diff = await git("diff", "HEAD");
    const suppressions = findSuppressions(diff.stdout);
    if (suppressions.length > 0) {
      await discard(issue.branch);
      store.update(key, { status: "skipped", step: null, branch: null, reason: SUPPRESSION_REASON });
      log.warn("suppression comment instead of a fix; change discarded", { key, lines: suppressions.slice(0, 5) });
      return done("skipped", { reason: SUPPRESSION_REASON });
    }
    issue = store.update(key, { status: "testing", step: "fixed", sessionId: parsed.sessionId, summary: summarize(parsed.finalText) });
    log.info("tirion finished", { key, outcome: parsed.outcome, sessionId: parsed.sessionId, usage: parsed.usage, summary: issue.summary });
  }

  // Step 3: our own check of Tirion's work.
  if (issue.step === "fixed") {
    const status = await mustGit("status", "--porcelain");
    if (status.stdout.trim() === "") return reject(issue, "empty diff: tirion changed nothing");
    log.info("running npm test", { key });
    const tests = await run("npm", ["test"], { cwd: repoDir, signal });
    throwIfPaused(signal);
    if (tests.code !== 0) return reject(issue, `tests failed (exit ${tests.code}): ${tail(`${tests.stdout}\n${tests.stderr}`)}`);
    issue = store.update(key, { step: "tests_passed" });
    log.info("tests passed; ready for the gatekeeper", { key, branch: issue.branch });
  }

  if (issue.step === "tests_passed") return done("ready");
  throw new Error(`Issue ${key} is at unknown step "${issue.step}" (status ${issue.status})`);
}
