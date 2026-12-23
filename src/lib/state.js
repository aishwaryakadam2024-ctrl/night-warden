/**
 * Crash-safe progress store for the night shift.
 *
 * Every change is written to state/progress.json the way Omega cookbook recipe 39 saves its
 * checkpoints: write a temporary file, then rename it over the real one. A rename is atomic, so a
 * process killed mid-write leaves the previous file whole, and the next run resumes from it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_STATE_FILE = "state/progress.json";
export const STATE_VERSION = 1;

export const STATUSES = Object.freeze(["queued", "fixing", "testing", "pr_open", "gate_wait", "merged", "rejected", "skipped"]);
export const FINAL_STATUSES = Object.freeze(["merged", "rejected", "skipped"]);
export const IN_FLIGHT_STATUSES = Object.freeze(["fixing", "testing"]);
/** Statuses of an issue a crash or pause left half way through the fix-and-merge pipeline. */
export const UNFINISHED_STATUSES = Object.freeze(["fixing", "testing", "pr_open", "gate_wait"]);

const ISSUE_FIELDS = Object.freeze(["key", "rule", "severity", "message", "file", "line"]);
const UPDATABLE_FIELDS = Object.freeze(["status", "step", "attempts", "branch", "prNumber", "reason", "sessionId", "summary", "review"]);

const clone = (value) => (value === undefined ? undefined : structuredClone(value));

/** Writes JSON to `file` through a temporary file and a rename, creating the folder if needed. */
export function writeJsonAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, file);
}

/** Reads the saved state, or returns `null` when no state was saved yet. */
export function readState(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`State file ${file} is not valid JSON: ${error.message}`, { cause: error });
  }
}

function emptyState(at) {
  return { version: STATE_VERSION, createdAt: at, updatedAt: at, issues: {} };
}

function assertStatus(status) {
  if (!STATUSES.includes(status)) throw new Error(`Unknown status "${status}"; expected one of ${STATUSES.join(", ")}`);
}

function assertAttempts(attempts) {
  if (!Number.isInteger(attempts) || attempts < 0) throw new Error(`attempts must be a non-negative integer, got ${attempts}`);
}

function assertPrNumber(prNumber) {
  if (prNumber !== null && (!Number.isInteger(prNumber) || prNumber < 1)) throw new Error(`prNumber must be a positive integer or null, got ${prNumber}`);
}

/** Checks a patch for `update`: only known fields, and valid values for the typed ones. */
export function validatePatch(patch) {
  const unknown = Object.keys(patch).filter((field) => !UPDATABLE_FIELDS.includes(field));
  if (unknown.length > 0) throw new Error(`Cannot update ${unknown.join(", ")}; updatable fields are ${UPDATABLE_FIELDS.join(", ")}`);
  if ("status" in patch) assertStatus(patch.status);
  if ("attempts" in patch) assertAttempts(patch.attempts);
  if ("prNumber" in patch) assertPrNumber(patch.prNumber);
}

/** Builds a new queued issue from a SonarQube issue's fields. */
export function newIssue(fields, at) {
  if (typeof fields.key !== "string" || fields.key === "") throw new Error("An issue needs a non-empty string key");
  if (typeof fields.rule !== "string" || fields.rule === "") throw new Error(`Issue ${fields.key} needs a non-empty string rule`);
  const known = Object.fromEntries(ISSUE_FIELDS.map((field) => [field, fields[field] ?? null]));
  return {
    ...known,
    status: "queued",
    step: null,
    attempts: 0,
    branch: null,
    prNumber: null,
    reason: null,
    timestamps: { createdAt: at, updatedAt: at, queuedAt: at }
  };
}

/** The progress of every issue the night shift has seen, kept on disk after each change. */
export class StateStore {
  #file;
  #now;
  #data;

  constructor({ file = DEFAULT_STATE_FILE, now = () => new Date() } = {}) {
    this.#file = file;
    this.#now = now;
    this.#data = readState(file) ?? emptyState(this.#stamp());
  }

  get file() {
    return this.#file;
  }

  #stamp() {
    return this.#now().toISOString();
  }

  #save(at) {
    this.#data.updatedAt = at;
    writeJsonAtomic(this.#file, this.#data);
  }

  #require(key) {
    const issue = this.#data.issues[key];
    if (!issue) throw new Error(`Unknown issue ${key}`);
    return issue;
  }

  /** Adds a SonarQube issue as `queued`. An issue already in the store is left as it is. */
  addIssue(fields) {
    const existing = this.#data.issues[fields.key];
    if (existing) return { added: false, issue: clone(existing) };
    const at = this.#stamp();
    const issue = newIssue(fields, at);
    this.#data.issues[issue.key] = issue;
    this.#save(at);
    return { added: true, issue: clone(issue) };
  }

  /** Changes an issue's progress fields; a new status also records `<status>At`. */
  update(key, patch) {
    const issue = this.#require(key);
    validatePatch(patch);
    const at = this.#stamp();
    Object.assign(issue, patch);
    issue.timestamps.updatedAt = at;
    if ("status" in patch) issue.timestamps[`${patch.status}At`] = at;
    this.#save(at);
    return clone(issue);
  }

  get(key) {
    return clone(this.#data.issues[key]);
  }

  /** Lists issues in the order they were added, optionally only those with one of `status`. */
  list({ status } = {}) {
    const wanted = status === undefined ? null : [status].flat();
    const issues = Object.values(this.#data.issues);
    return clone(wanted ? issues.filter((issue) => wanted.includes(issue.status)) : issues);
  }

  /** How many issues are in each status; every status is present, zero included. */
  counts() {
    const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
    for (const issue of Object.values(this.#data.issues)) counts[issue.status] += 1;
    return counts;
  }

  /**
   * After a crash, puts issues that were mid-fix (fixing or testing) back in the queue so the next
   * run starts them again from a clean branch. Returns the keys it re-queued.
   */
  requeueInFlight(reason = "interrupted by a crash; re-queued") {
    const stuck = this.list({ status: IN_FLIGHT_STATUSES });
    for (const issue of stuck) this.update(issue.key, { status: "queued", step: null, reason });
    return stuck.map((issue) => issue.key);
  }

  /** A copy of the whole saved state. */
  snapshot() {
    return clone(this.#data);
  }
}
