import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { REPORTER, buildTimeline, classifyRejection, formatDuration, groupMerged, plainCondition, plainReason, report, reviewQuote, templateHeadline } from "../src/agents/reporter.js";
import { createLogger } from "../src/lib/log.js";
import { StateStore } from "../src/lib/state.js";
import { steppingClock, tempDir } from "./helpers.js";

const issue = (n, extra = {}) => ({ key: `K${n}`, rule: "javascript:S1481", severity: "MINOR", message: `msg ${n}`, file: `lib/f${n}.js`, line: n, ...extra });

const EVENTS = [
  { ts: "2026-12-20T01:00:00.000Z", level: "info", agent: "night-shift", message: "SHIFT START", data: { runId: "r1", startedAt: "2026-12-20T01:00:00.000Z" } },
  { ts: "2026-12-20T01:10:00.000Z", level: "warn", agent: "fixer", message: "RATE_LIMITED", data: { key: "K1" } },
  { ts: "2026-12-20T01:20:00.000Z", level: "info", agent: "scout", message: "queued", data: { key: "K1" } },
  { ts: "2026-12-20T02:20:00.000Z", level: "info", agent: "fixer", message: "tests passed; ready for the gatekeeper", data: { key: "K4" } },
  { ts: "2026-12-20T02:30:00.000Z", level: "info", agent: "gatekeeper", message: "merged", data: { key: "K1", prNumber: 5 } },
  ...["K2", "K3", "K4", "K5"].map((key, i) => ({ ts: `2026-12-20T02:4${i}:00.000Z`, level: "warn", agent: "fixer", message: "rejected", data: { key, reason: "x" } })),
  { ts: "2026-12-20T03:00:00.000Z", level: "warn", agent: "night-shift", message: "RESUMING after crash: K3", data: { runId: "r2" } },
  { ts: "2026-12-20T03:00:01.000Z", level: "info", agent: "night-shift", message: "SHIFT START", data: { runId: "r2", continuingShift: true } },
  { ts: "2026-12-20T03:30:00.000Z", level: "warn", agent: "gatekeeper", message: "NEEDS_HUMAN: quality gate timed out; PR left open", data: { key: "K5", prNumber: 9 } },
  { ts: "2026-12-20T08:00:00.000Z", level: "info", agent: "night-shift", message: "SHIFT END", data: { runId: "r2" } }
];

function fixture() {
  const dir = tempDir();
  const store = new StateStore({ file: join(dir, "state", "progress.json"), now: steppingClock() });
  for (let n = 1; n <= 7; n += 1) store.addIssue(issue(n));
  store.update("K1", { status: "merged", prNumber: 5, summary: "Removed the unused <var> | x", review: "Fine." });
  store.update("K2", { status: "rejected", reason: "tests failed (exit 1): boom" });
  store.update("K3", { status: "rejected", reason: "empty diff: tirion changed nothing" });
  store.update("K4", { status: "rejected", prNumber: 8, reason: "quality gate ERROR: new_reliability_rating: actual 3 GT threshold 1; new_coverage: actual 10 LT threshold 80", review: "It swapped a literal. Behaviour is the same. The rule still fires. A fourth sentence." });
  store.update("K5", { status: "rejected", prNumber: 9, reason: "gate timeout" });
  store.update("K6", { status: "skipped", reason: "no tests cover lib/f6.js" });
  const runs = join(dir, "runs");
  mkdirSync(runs);
  writeFileSync(join(runs, "night-2026-12-20.jsonl"), `${EVENTS.map((e) => JSON.stringify(e)).join("\n")}\n{torn line`);
  writeFileSync(join(dir, "state", "shift.json"), JSON.stringify({ runId: "r2", startedAt: "2026-12-20T01:00:00.000Z" }));
  const config = { targetGithubRepo: "team/express", omegaBackend: "claude-code" };
  return { dir, store, config, runs };
}

const assertSums = (n) => assert.equal(n.merged + n.mergedBefore + n.rejected + n.stillWaiting + n.skipped, n.issuesSeen);

describe("reporter", () => {
  it("describes its role", () => {
    assert.ok(REPORTER.role.length > 0);
  });

  it("classifies rejection reasons", () => {
    assert.equal(classifyRejection("tests failed (exit 1)"), "tests failed");
    assert.equal(classifyRejection("quality gate ERROR: x"), "gate failed");
    assert.equal(classifyRejection("gate timeout"), "timeout");
    assert.equal(classifyRejection("empty diff: nothing"), "empty diff");
    assert.equal(classifyRejection("weird"), "other");
    assert.equal(classifyRejection(undefined), "other");
  });

  it("formats durations", () => {
    assert.equal(formatDuration(7 * 3600_000 + 5 * 60_000), "7h 05m");
  });

  it("writes the Markdown and HTML reports with numbers from the state and the log", async () => {
    const { store, config, runs } = fixture();
    const result = await report({ config, store, logDir: runs, writeHeadline: async () => "Omega says: a fine night" });
    assert.equal(result.date, "2026-12-20");
    assert.deepEqual(result.summary.numbers, { shiftLength: "7h 00m", issuesSeen: 7, merged: 1, mergedBefore: 0, rejected: 4, skipped: 1, reviews: 2, rateLimitWaits: 1, restarts: 1, resumes: 1, stillWaiting: 1 });
    const md = readFileSync(join(runs, "morning-report-2026-12-20.md"), "utf8");
    assert.match(md, /Omega says: a fine night/);
    const order = ["# Morning report", "## The night in numbers", "## Look at these first", "## What did not work", "## What got merged", "## Hour by hour", "## Every merged PR"].map((h) => md.indexOf(h));
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.ok(order.every((i) => i >= 0));
    assert.match(md, /\| Still waiting \| 1 \|/);
    assert.match(md, /<details>[\s\S]*\[#5\]\(https:\/\/github\.com\/team\/express\/pull\/5\)[\s\S]*<\/details>\s*$/);
    assert.match(md, /Removed the unused &lt;var> \\\| x/);
    assert.match(md, /Left open for you\. The quality gate never answered/);
    assert.match(md, /\[PR #8\].*Reliability on new code was C, the gate needs A; new_coverage: actual 10 LT threshold 80/);
    assert.match(md, /The tests had passed and the gate still said no/);
    assert.match(md, /Tirion made no change/);
    assert.match(md, /The tests failed after Tirion's change \(exit 1\): boom/);
    assert.match(md, /Skipped: no tests cover lib\/f6\.js/);
    assert.doesNotMatch(md, /empty diff: tirion/);
    assert.match(md, /- 02:00 UTC: 1 merged, 4 not merged for other reasons/);
    assert.match(md, /03:00 UTC: resumed after a crash/);
  });

  it("writes one self-contained, escaped, phone-friendly HTML page", async () => {
    const { store, config, runs } = fixture();
    const result = await report({ config, store, logDir: runs, writeHeadline: async () => "<b>hi</b>" });
    const html = readFileSync(result.htmlFile, "utf8");
    assert.match(html, /name="viewport"/);
    assert.match(html, /<style>/);
    assert.doesNotMatch(html, /<link |<script|src=|@import/);
    assert.match(html, /&lt;b&gt;hi&lt;\/b&gt;/);
    assert.match(html, /unused &lt;var&gt;/);
    assert.match(html, /<a href="https:\/\/github\.com\/team\/express\/pull\/5">/);
  });

  it("falls back to the template headline when the model fails or times out", async () => {
    const { dir, store, config, runs } = fixture();
    const logger = createLogger({ dir: join(dir, "logs"), agent: "reporter", now: steppingClock() });
    const failed = await report({ config, store, logger, logDir: runs, writeHeadline: async () => { throw new Error("no model"); } });
    assert.equal(failed.headline, templateHeadline(failed.summary.numbers));
    assert.match(failed.headline, /1 merged, 4 not merged, 1 still waiting, 1 skipped out of 7/);
    assert.match(readFileSync(join(dir, "logs", "night-2026-12-20.log"), "utf8"), /headline model failed/);
    const slow = await report({ config, store, logDir: runs, headlineTimeoutMs: 10, writeHeadline: () => new Promise(() => {}) });
    assert.equal(slow.headline, templateHeadline(slow.summary.numbers));
  });

  it("counts only this shift's merges and rejections", async () => {
    const dir = tempDir();
    const store = new StateStore({ file: join(dir, "state", "progress.json"), now: steppingClock() });
    for (let n = 1; n <= 6; n += 1) {
      store.addIssue(issue(n));
      store.update(`K${n}`, { status: "merged", prNumber: 10 + n });
    }
    store.update("K6", { status: "queued" });
    const runs = join(dir, "runs");
    mkdirSync(runs);
    const events = [
      { ts: "2026-12-19T22:00:00.000Z", level: "info", agent: "gatekeeper", message: "merged", data: { key: "K1", prNumber: 11 } },
      { ts: "2026-12-19T23:00:00.000Z", level: "info", agent: "gatekeeper", message: "merged", data: { key: "K2", prNumber: 12 } },
      { ts: "2026-12-20T01:00:00.000Z", level: "info", agent: "night-shift", message: "SHIFT START", data: { startedAt: "2026-12-20T01:00:00.000Z" } },
      ...[3, 4, 5].map((n) => ({ ts: `2026-12-20T02:0${n}:00.000Z`, level: "info", agent: "gatekeeper", message: "merged", data: { key: `K${n}`, prNumber: 10 + n } }))
    ];
    for (const day of ["2026-12-19", "2026-12-20"]) {
      const lines = events.filter((e) => e.ts.startsWith(day)).map((e) => JSON.stringify(e));
      writeFileSync(join(runs, `night-${day}.jsonl`), `${lines.join("\n")}\n`);
    }
    writeFileSync(join(dir, "state", "shift.json"), JSON.stringify({ startedAt: "2026-12-20T01:00:00.000Z" }));
    const result = await report({ config: { targetGithubRepo: "t/r" }, store, logDir: runs, writeHeadline: async () => "h" });
    assert.equal(result.summary.numbers.merged, 3);
    assert.equal(result.summary.numbers.mergedBefore, 2);
    assert.equal(result.summary.numbers.rejected, 0);
    assert.equal(result.summary.numbers.stillWaiting, 1);
    assert.equal(result.summary.numbers.issuesSeen, 6);
    assert.deepEqual(result.summary.merged.map((m) => m.key), ["K3", "K4", "K5"]);
    const md = readFileSync(result.markdownFile, "utf8");
    assert.match(md, /Already merged before this shift: 2/);
    assert.doesNotMatch(md, /pull\/11\)/);
    assert.match(readFileSync(result.htmlFile, "utf8"), /Already merged before this shift: 2/);
    assertSums(result.summary.numbers);
  });

  it("reports an empty night without failing", async () => {
    const dir = tempDir();
    const store = new StateStore({ file: join(dir, "state", "progress.json") });
    const result = await report({ config: {}, store, logDir: join(dir, "runs"), writeHeadline: async () => "quiet" });
    assert.ok(existsSync(result.markdownFile));
    assert.match(readFileSync(result.markdownFile, "utf8"), /Nothing merged tonight/);
    assert.match(readFileSync(result.markdownFile, "utf8"), /Nothing\. Have your coffee\./);
  });

  it("adds up: merged + not merged + still waiting + skipped = issues seen", async () => {
    const { store, config, runs } = fixture();
    const { summary } = await report({ config, store, logDir: runs, writeHeadline: async () => "h" });
    assertSums(summary.numbers);
    assert.equal(summary.numbers.stillWaiting, 1);
  });

  it("quotes the first sentences of the reviewer, cut at a sentence end", () => {
    assert.equal(reviewQuote("One. Two! Three? Four."), "One. Two! Three?");
    assert.equal(reviewQuote("See src/a.js:3 now. Then stop. Tail without end"), "See src/a.js:3 now. Then stop.");
    const long = `${"x".repeat(300)}. ${"y".repeat(300)}. Third.`;
    assert.equal(reviewQuote(long), `${"x".repeat(300)}.`);
    assert.equal(reviewQuote(""), null);
    assert.equal(reviewQuote(undefined), null);
  });

  it("puts the reviewer's quote and the tests-passed note under a gate-blocked fix", async () => {
    const { store, config, runs } = fixture();
    const { summary, markdownFile, htmlFile } = await report({ config, store, logDir: runs, writeHeadline: async () => "h" });
    assert.deepEqual(summary.attention.map((a) => [a.key, a.kind]), [["K5", "open"], ["K4", "blocked"]]);
    assert.equal(summary.attention[1].quote, "It swapped a literal. Behaviour is the same. The rule still fires.");
    assert.equal(summary.attention[1].testsPassed, true);
    assert.match(readFileSync(markdownFile, "utf8"), /> It swapped a literal\. Behaviour is the same\. The rule still fires\.\n/);
    assert.match(readFileSync(htmlFile, "utf8"), /<blockquote>It swapped a literal\./);
  });

  it("says things in plain words", () => {
    assert.equal(plainReason("empty diff: tirion changed nothing"), "Tirion made no change");
    assert.equal(plainReason("quality gate ERROR: new_reliability_rating: actual 3 GT threshold 1"), "The quality gate said no: Reliability on new code was C, the gate needs A");
    assert.equal(plainReason("gate timeout", { waitedMinutes: 30 }), "The quality gate never answered in 30 minutes, so the PR was left open");
    assert.match(plainReason("gave up after 3 attempts; last: tests failed (exit 1)"), /Tirion gave up after 3 tries\. Last problem: The tests failed/);
    assert.equal(plainReason("something odd"), "something odd");
    assert.equal(plainReason(null), "No reason was recorded");
    assert.equal(plainCondition("new_security_rating: actual 5 GT threshold 2"), "Security on new code was E, the gate needs B or better");
    assert.equal(plainCondition("new_coverage: actual 10 LT threshold 80"), "new_coverage: actual 10 LT threshold 80");
    assert.equal(plainCondition("new_reliability_rating: actual 9 GT threshold 1"), "new_reliability_rating: actual 9 GT threshold 1");
  });

  it("groups merged fixes by rule, biggest first, with the commonest message and file counts", () => {
    const m = (rule, file, message) => ({ rule, file, message });
    const groups = groupMerged([m("b", "x.js", "msg b"), m("a", "y.js", "one"), m("a", "y.js", "two"), m("a", "z.js", "two"), m("c", "q.js", "c")]);
    assert.deepEqual(groups.map((g) => [g.rule, g.count]), [["a", 3], ["b", 1], ["c", 1]]);
    assert.equal(groups[0].message, "two");
    assert.deepEqual(groups[0].files, [{ file: "y.js", count: 2 }, { file: "z.js", count: 1 }]);
  });

  it("writes the groups into the report", async () => {
    const { store, config, runs } = fixture();
    const { markdownFile } = await report({ config, store, logDir: runs, writeHeadline: async () => "h" });
    assert.match(readFileSync(markdownFile, "utf8"), /`javascript:S1481` · 1 merged: Sonar's complaint: "msg 1"\n  Files: `lib\/f1\.js` ×1/);
  });

  it("writes one line per hour and never lists queued issues", async () => {
    const lines = buildTimeline([
      { ts: "2026-12-20T01:00:00.000Z", message: "SHIFT START", data: {} },
      { ts: "2026-12-20T01:05:00.000Z", message: "queued", data: { key: "Q1" } },
      { ts: "2026-12-20T17:01:00.000Z", message: "merged", data: { key: "A" } },
      { ts: "2026-12-20T17:02:00.000Z", message: "merged", data: { key: "B" } },
      { ts: "2026-12-20T17:03:00.000Z", message: "rejected", data: { key: "C", reason: "quality gate ERROR: x" } },
      { ts: "2026-12-20T17:04:00.000Z", message: "RATE_LIMITED", data: {} },
      { ts: "2026-12-20T18:04:00.000Z", message: "NEEDS_HUMAN: quality gate timed out; PR left open", data: { prNumber: 3, waitedMinutes: 30 } },
      { ts: "2026-12-20T19:00:00.000Z", message: "SHIFT END", data: { reason: "run hours elapsed" } }
    ]);
    assert.deepEqual(lines, [
      "01:00 UTC: shift started",
      "17:00 UTC: 2 merged, 1 blocked by the gate",
      "17:04 UTC: rate limit hit, waiting before the next try",
      "18:04 UTC: quality gate timed out after 30 minutes, PR #3 left open",
      "19:00 UTC: shift ended (run hours elapsed)"
    ]);
    assert.ok(lines.every((l) => !/queued|Q1/.test(l)));
  });

  it("reuses the headline of an existing report instead of asking the model again", async () => {
    const { store, config, runs } = fixture();
    let asked = 0;
    const writeHeadline = async () => `asked ${(asked += 1)} <b>`;
    const first = await report({ config, store, logDir: runs, writeHeadline });
    const again = await report({ config, store, logDir: runs, writeHeadline, reuseHeadline: true });
    assert.equal(asked, 1);
    assert.equal(again.headline, first.headline);
    await report({ config, store, logDir: runs, writeHeadline });
    assert.equal(asked, 2);
  });

  it("leaves out the reviews when an old log has none", async () => {
    const { store, config, runs } = fixture();
    for (const key of ["K1", "K4"]) store.update(key, { review: "" });
    const { markdownFile, htmlFile, summary } = await report({ config, store, logDir: runs, writeHeadline: async () => "h" });
    assert.equal(summary.numbers.reviews, 0);
    assert.doesNotMatch(readFileSync(markdownFile, "utf8"), /Reviews by the Omega agent|^  > /m);
    assert.doesNotMatch(readFileSync(htmlFile, "utf8"), /Reviews by the Omega agent|<blockquote>/);
    assertSums(summary.numbers);
  });
});
