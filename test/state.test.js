import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_STATE_FILE, STATUSES, StateStore, newIssue, readState, validatePatch, writeJsonAtomic } from "../src/lib/state.js";
import { steppingClock, tempDir } from "./helpers.js";

const ISSUE = { key: "AX-1", rule: "javascript:S1481", severity: "MINOR", message: "Remove unused variable", file: "lib/router.js", line: 42 };

function storeIn(dir = tempDir()) {
  const file = join(dir, "state", "progress.json");
  return { file, store: new StateStore({ file, now: steppingClock() }) };
}

describe("writeJsonAtomic", () => {
  it("creates missing folders and leaves no temp file behind", () => {
    const file = join(tempDir(), "a", "b", "data.json");
    writeJsonAtomic(file, { ok: true });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { ok: true });
    assert.deepEqual(readdirSync(join(file, "..")), ["data.json"]);
  });

  it("replaces the previous content whole", () => {
    const file = join(tempDir(), "data.json");
    writeJsonAtomic(file, { version: 1, long: "x".repeat(1000) });
    writeJsonAtomic(file, { version: 2 });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { version: 2 });
  });
});

describe("readState", () => {
  it("returns null when nothing was saved", () => {
    assert.equal(readState(join(tempDir(), "missing.json")), null);
  });

  it("names the file when it is not valid JSON", () => {
    const file = join(tempDir(), "progress.json");
    writeFileSync(file, "{ half a write");
    assert.throws(() => readState(file), (error) => error.message.includes(file) && error.cause instanceof SyntaxError);
  });
});

describe("newIssue", () => {
  it("starts queued with empty progress fields and timestamps", () => {
    const issue = newIssue(ISSUE, "2026-12-20T01:00:00.000Z");
    assert.deepEqual(issue, {
      ...ISSUE,
      status: "queued",
      step: null,
      attempts: 0,
      branch: null,
      prNumber: null,
      reason: null,
      timestamps: { createdAt: "2026-12-20T01:00:00.000Z", updatedAt: "2026-12-20T01:00:00.000Z", queuedAt: "2026-12-20T01:00:00.000Z" }
    });
  });

  it("fills missing optional fields with null and drops unknown ones", () => {
    const issue = newIssue({ key: "AX-2", rule: "r", extra: "ignored" }, "t");
    assert.equal(issue.file, null);
    assert.equal(issue.line, null);
    assert.equal("extra" in issue, false);
  });

  it("requires a key and a rule", () => {
    assert.throws(() => newIssue({ rule: "r" }, "t"), /non-empty string key/);
    assert.throws(() => newIssue({ key: "", rule: "r" }, "t"), /non-empty string key/);
    assert.throws(() => newIssue({ key: "k" }, "t"), /k needs a non-empty string rule/);
  });
});

describe("validatePatch", () => {
  it("accepts every updatable field with valid values", () => {
    assert.doesNotThrow(() => validatePatch({ status: "pr_open", step: "pr", attempts: 2, branch: "nw/AX-1", prNumber: 7, reason: null }));
    assert.doesNotThrow(() => validatePatch({ prNumber: null }));
  });

  it("rejects unknown and immutable fields", () => {
    assert.throws(() => validatePatch({ key: "other", color: "red" }), /Cannot update key, color/);
  });

  it("rejects bad statuses, attempts and PR numbers", () => {
    assert.throws(() => validatePatch({ status: "done" }), /Unknown status "done"/);
    assert.throws(() => validatePatch({ attempts: -1 }), /non-negative integer/);
    assert.throws(() => validatePatch({ attempts: 1.5 }), /non-negative integer/);
    assert.throws(() => validatePatch({ prNumber: 0 }), /positive integer or null/);
    assert.throws(() => validatePatch({ prNumber: "7" }), /positive integer or null/);
  });
});

describe("StateStore", () => {
  it("defaults to state/progress.json", () => {
    assert.equal(DEFAULT_STATE_FILE, "state/progress.json");
  });

  it("starts empty without writing anything", () => {
    const { file, store } = storeIn();
    assert.equal(store.file, file);
    assert.deepEqual(store.list(), []);
    assert.equal(existsSync(file), false);
    assert.equal(store.snapshot().version, 1);
  });

  it("saves an added issue to disk", () => {
    const { file, store } = storeIn();
    const { added, issue } = store.addIssue(ISSUE);
    assert.equal(added, true);
    assert.equal(issue.status, "queued");
    assert.deepEqual(readState(file).issues["AX-1"], issue);
  });

  it("does not replace an issue it already has", () => {
    const { store } = storeIn();
    store.addIssue(ISSUE);
    store.update("AX-1", { status: "fixing" });
    const again = store.addIssue({ ...ISSUE, message: "changed" });
    assert.equal(again.added, false);
    assert.equal(again.issue.status, "fixing");
    assert.equal(again.issue.message, ISSUE.message);
  });

  it("updates progress and stamps each status", () => {
    const { file, store } = storeIn();
    store.addIssue(ISSUE);
    store.update("AX-1", { status: "fixing", step: "edit", attempts: 1, branch: "night-warden/AX-1" });
    const updated = store.update("AX-1", { status: "pr_open", step: "pr", prNumber: 12 });
    assert.equal(updated.status, "pr_open");
    assert.equal(updated.attempts, 1);
    assert.equal(updated.prNumber, 12);
    assert.ok(updated.timestamps.fixingAt < updated.timestamps.pr_openAt);
    assert.equal(updated.timestamps.updatedAt, updated.timestamps.pr_openAt);
    assert.equal(readState(file).updatedAt, updated.timestamps.updatedAt);
  });

  it("keeps the timestamps of statuses not changed by a patch", () => {
    const { store } = storeIn();
    store.addIssue(ISSUE);
    const updated = store.update("AX-1", { reason: "note" });
    assert.equal(updated.timestamps.fixingAt, undefined);
    assert.ok(updated.timestamps.updatedAt > updated.timestamps.queuedAt);
  });

  it("refuses unknown issues and invalid patches without saving", () => {
    const { file, store } = storeIn();
    store.addIssue(ISSUE);
    const before = readFileSync(file, "utf8");
    assert.throws(() => store.update("nope", { status: "fixing" }), /Unknown issue nope/);
    assert.throws(() => store.update("AX-1", { status: "bogus" }), /Unknown status/);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(store.get("AX-1").status, "queued");
  });

  it("hands out copies, not its own objects", () => {
    const { store } = storeIn();
    store.addIssue(ISSUE);
    store.get("AX-1").status = "merged";
    store.list()[0].status = "merged";
    store.snapshot().issues["AX-1"].status = "merged";
    assert.equal(store.get("AX-1").status, "queued");
    assert.equal(store.get("missing"), undefined);
  });

  it("lists issues in insertion order, filtered by one or several statuses", () => {
    const { store } = storeIn();
    for (const key of ["A", "B", "C"]) store.addIssue({ ...ISSUE, key });
    store.update("B", { status: "merged" });
    store.update("C", { status: "skipped" });
    assert.deepEqual(store.list().map((i) => i.key), ["A", "B", "C"]);
    assert.deepEqual(store.list({ status: "queued" }).map((i) => i.key), ["A"]);
    assert.deepEqual(store.list({ status: ["merged", "skipped"] }).map((i) => i.key), ["B", "C"]);
  });

  it("counts every status, zero included", () => {
    const { store } = storeIn();
    store.addIssue(ISSUE);
    store.addIssue({ ...ISSUE, key: "AX-2" });
    store.update("AX-2", { status: "gate_wait" });
    const counts = store.counts();
    assert.deepEqual(Object.keys(counts), [...STATUSES]);
    assert.equal(counts.queued, 1);
    assert.equal(counts.gate_wait, 1);
    assert.equal(counts.merged, 0);
  });

  it("resumes from the file a previous process saved", () => {
    const dir = tempDir();
    const first = storeIn(dir);
    first.store.addIssue(ISSUE);
    first.store.update("AX-1", { status: "testing", step: "npm test", attempts: 1 });
    const second = new StateStore({ file: first.file });
    assert.equal(second.get("AX-1").status, "testing");
    assert.equal(second.snapshot().createdAt, first.store.snapshot().createdAt);
  });

  it("re-queues issues a crash left in fixing or testing", () => {
    const { store } = storeIn();
    for (const key of ["fixing", "testing", "pr_open"]) {
      store.addIssue({ ...ISSUE, key });
      store.update(key, { status: key, step: "somewhere" });
    }
    assert.deepEqual(store.requeueInFlight(), ["fixing", "testing"]);
    assert.equal(store.get("fixing").status, "queued");
    assert.equal(store.get("fixing").step, null);
    assert.match(store.get("testing").reason, /interrupted/);
    assert.equal(store.get("pr_open").status, "pr_open");
    assert.deepEqual(store.requeueInFlight("again"), []);
  });
});
