import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { ShiftPaused } from "../src/lib/pause.js";
import { NODES, diffSummary, fixerStatus, resumeLine, reviewComment, reviewPrompt, ruleReview } from "../src/workflow/fix-issue.js";
import { tempDir } from "./helpers.js";
import { ISSUE, createWorld } from "./world.js";

const CRASH_CHILD = fileURLToPath(new URL("./fixtures/crash-child.mjs", import.meta.url));
const KEY = ISSUE.key;
const world = (options = {}) => {
  const w = createWorld({ dir: tempDir(), ...options });
  w.addIssue();
  return w;
};
const comments = (w) => w.calls().filter((call) => call[1] === "pr" && call[2] === "comment").map((call) => call.at(-1));

describe("the fix-issue workflow", () => {
  it("is a graph of clear roles: tool, decision, tool, tool, agent, tool, tool", () => {
    const graph = world().engine().workflow.workflow;
    assert.equal(graph.id, "fix-issue");
    const kinds = Object.fromEntries(graph.nodes.map((node) => [node.id, node.kind]));
    assert.deepEqual(kinds, {
      [NODES.fixer]: "tool", [NODES.decide]: "decision", [NODES.open]: "tool", [NODES.gate]: "tool",
      [NODES.reviewer]: "agent", [NODES.merge]: "tool", [NODES.record]: "tool"
    });
    assert.equal(graph.outputNodeId, NODES.record);
    assert.equal(graph.nodes.find((node) => node.id === NODES.reviewer).config.timeout, 2000);
  });

  it("happy path: fixes, opens one PR, waits for the gate, posts the review and merges", async () => {
    const w = world();
    const result = await w.engine().run(KEY);
    assert.equal(result.outcome, "merged");
    assert.equal(result.prNumber, 7);
    const issue = w.store.get(KEY);
    assert.equal(issue.status, "merged");
    assert.equal(issue.step, null);
    assert.match(issue.review, /removes one unused variable/);
    assert.match(issue.branch, /^night-warden\/[A-Za-z0-9_-]{1,8}-[0-9a-f]{6}$/);
    assert.equal(w.count("tirion"), 1);
    assert.equal(w.count("gh", "pr", "create"), 1);
    assert.equal(w.count("gh", "pr", "merge"), 1);
    assert.equal(w.count("gh", "pr", "close"), 0);
    assert.equal(w.count("model"), 1);
    assert.match(comments(w)[0], /night-warden reviewer\*\* \(model review\)[\s\S]*removes one unused variable[\s\S]*never overrides it/);
    assert.match(w.readLog(), /merged/);
    assert.match(w.readLog(), /issue finished/);
  });

  it("failing tests: rejects without opening a PR, polling the gate or asking the model", async () => {
    const w = world({ testsCode: 1 });
    const result = await w.engine().run(KEY);
    assert.equal(result.outcome, "rejected");
    assert.match(result.reason, /tests failed/);
    assert.equal(w.store.get(KEY).status, "rejected");
    assert.equal(w.count("gh", "pr", "create"), 0);
    assert.equal(w.count("sonar"), 0);
    assert.equal(w.count("model"), 0);
  });

  it("a suppression comment instead of a fix is skipped without a PR", async () => {
    const w = world({ diffText: "+// NOSONAR\n" });
    const result = await w.engine().run(KEY);
    assert.equal(result.outcome, "skipped");
    assert.equal(w.store.get(KEY).status, "skipped");
    assert.equal(w.count("gh", "pr", "create"), 0);
  });

  it("gate ERROR: closes the PR and never merges, even though the reviewer approves", async () => {
    const conditions = [{ status: "ERROR", metricKey: "new_coverage", actualValue: "10", comparator: "LT", errorThreshold: "80" }];
    const w = world({ gate: [{ status: "NONE" }, { status: "ERROR", conditions }] });
    const result = await w.engine().run(KEY);
    assert.equal(result.outcome, "rejected");
    assert.match(result.reason, /new_coverage/);
    assert.equal(w.store.get(KEY).status, "rejected");
    assert.equal(w.count("gh", "pr", "close"), 1);
    assert.equal(w.count("gh", "pr", "merge"), 0);
    assert.equal(comments(w).length, 2, "the review and the gate failure");
    assert.match(comments(w)[0], /model review/);
  });

  it("gate timeout: rejects, leaves the PR open and skips the reviewer", async () => {
    const w = world({ gate: [{ status: "NONE" }] });
    const result = await w.engine().run(KEY);
    assert.equal(result.outcome, "timeout");
    assert.equal(w.store.get(KEY).reason, "gate timeout");
    assert.equal(w.count("sonar"), 4);
    assert.equal(w.count("model"), 0);
    assert.equal(w.count("gh", "pr", "close") + w.count("gh", "pr", "merge"), 0);
    assert.match(w.readLog(), /NEEDS_HUMAN/);
  });

  for (const model of ["fail", "slow", "empty"]) {
    it(`reviewer fallback (model ${model}): posts a rule-based review and still merges on gate OK`, async () => {
      const w = world({ model, reviewTimeoutMs: 50 });
      const result = await w.engine().run(KEY);
      assert.equal(result.outcome, "merged");
      assert.match(comments(w)[0], /\(rule-based review\)/);
      assert.match(comments(w)[0], /javascript:S1481 in lib\/router\.js[\s\S]*1 file changed[\s\S]*quality gate is OK/);
      assert.match(w.readLog(), /model review (failed or timed out|unavailable)/);
    });
  }

  it("a rate-limited Tirion puts the issue back in the queue; the thread starts fresh on the next run", async () => {
    const done = { code: 0, stdout: JSON.stringify({ final_text: "Done.", outcome: "success" }), stderr: "" };
    const w = world({ tirion: async (n) => (n === 1 ? { code: 1, stdout: "", stderr: "usage limit reached" } : done) });
    const engine = w.engine();
    const first = await engine.run(KEY);
    assert.equal(first.outcome, "rate_limited");
    assert.equal(first.waitMs, 30 * 60 * 1000);
    assert.equal(w.store.get(KEY).status, "queued");
    assert.equal(w.count("gh", "pr", "create"), 0);
    const second = await engine.run(KEY);
    assert.equal(second.outcome, "merged");
    assert.equal(w.count("tirion"), 2);
  });

  it("SIGTERM while Tirion runs: pauses at the fixer, never rejects, and Tirion runs again on resume", async () => {
    const controller = new AbortController();
    const done = { code: 0, stdout: JSON.stringify({ final_text: "Done." }), stderr: "" };
    const killed = () => {
      controller.abort();
      return { code: 1, stdout: "", stderr: "terminated" };
    };
    const w = world({ tirion: async (n) => (n === 1 ? killed() : done) });
    await assert.rejects(w.engine({ signal: controller.signal }).run(KEY), ShiftPaused);
    const paused = w.store.get(KEY);
    assert.equal(paused.status, "fixing");
    assert.equal(paused.step, "tirion");
    assert.equal(w.count("gh", "pr", "create"), 0);

    const [entry] = await w.engine().unfinished();
    assert.equal(entry.checkpoint, null, "the fixer node itself had not finished");
    assert.match(resumeLine(entry), /RESUMING after crash: .* \(no omega checkpoint; progress fixing, step tirion\)/);
    const result = await w.engine().run(KEY);
    assert.equal(result.outcome, "merged");
    assert.equal(w.count("tirion"), 2);
    assert.equal(w.store.get(KEY).attempts, 1);
  });

  it("SIGTERM while the tests run: the issue keeps step fixed and resumes without a second Tirion run", async () => {
    const controller = new AbortController();
    const w = world();
    const run = (command, args, options) => {
      if (command === "npm") controller.abort();
      return w.run(command, args, options);
    };
    await assert.rejects(w.engine({ signal: controller.signal, run }).run(KEY), ShiftPaused);
    assert.deepEqual([w.store.get(KEY).status, w.store.get(KEY).step], ["testing", "fixed"]);
    const result = await w.engine().run(KEY);
    assert.equal(result.outcome, "merged");
    assert.equal(w.count("tirion"), 1);
  });

  it("an error in a node pauses the thread at that node; the next run resumes it and repeats no finished node", async () => {
    const w = world({ failPush: 1 });
    await assert.rejects(w.engine().run(KEY), /git push failed/);
    assert.equal(w.count("tirion"), 1);
    const [entry] = await w.engine().unfinished();
    assert.equal(entry.checkpoint, NODES.decide);
    assert.deepEqual(entry.next, [NODES.open]);

    const result = await w.engine().run(KEY);
    assert.equal(result.outcome, "merged");
    assert.equal(w.count("tirion"), 1);
    assert.equal(w.count("gh", "pr", "create"), 1);
  });

  it("a node that fails again on its retry fails the run, and abandon forgets the thread", async () => {
    const w = world({ failPush: 2 });
    const engine = w.engine();
    await assert.rejects(engine.run(KEY), /git push failed/);
    await assert.rejects(engine.run(KEY), /fix-issue for .* failed at gatekeeper-open: .*git push failed/);
    await engine.abandon(KEY);
    assert.equal(await engine.app.getWorkflowState(KEY, { checkpointer: engine.checkpointer }), undefined);
  });

  it("stopped right after gatekeeper-open checkpointed, a new engine resumes: one PR, one Tirion run", async () => {
    const controller = new AbortController();
    const w = world();
    const run = async (command, args, options) => {
      const result = await w.run(command, args, options);
      if (command === "gh" && args[1] === "create") controller.abort();
      return result;
    };
    await assert.rejects(w.engine({ signal: controller.signal, run }).run(KEY), ShiftPaused);
    assert.equal(w.store.get(KEY).status, "pr_open");
    const [entry] = await w.engine().unfinished();
    assert.equal(entry.checkpoint, NODES.open);
    assert.equal(w.count("model"), 0);

    const result = await w.engine().run(KEY);
    assert.equal(result.outcome, "merged");
    assert.equal(w.count("gh", "pr", "create"), 1);
    assert.equal(w.count("tirion"), 1);
    assert.equal(w.count("gh", "pr", "merge"), 1);
  });

  it("crash after gatekeeper-open checkpointed: a restarted process opens no second PR and runs no second Tirion", async () => {
    const dir = tempDir();
    const child = spawnSync(process.execPath, [CRASH_CHILD, dir], { encoding: "utf8" });
    assert.equal(child.status, 137, child.stderr);
    const w = createWorld({ dir });
    assert.equal(w.count("tirion"), 1);
    assert.equal(w.count("gh", "pr", "create"), 1);
    assert.equal(w.store.get(KEY).status, "gate_wait");

    const [entry] = await w.engine().unfinished();
    assert.equal(entry.checkpoint, NODES.open);
    assert.deepEqual(entry.next, [NODES.gate]);
    assert.equal(resumeLine(entry), `RESUMING after crash: ${KEY} (omega checkpoint gatekeeper-open)`);

    const result = await w.engine().run(KEY);
    assert.equal(result.outcome, "merged");
    assert.equal(w.count("tirion"), 1, "Tirion must not run twice");
    assert.equal(w.count("gh", "pr", "create"), 1, "the PR must not be opened twice");
    assert.equal(w.count("gh", "pr", "merge"), 1);
    assert.equal(w.store.get(KEY).status, "merged");
  });

  it("keeps its checkpoints in omega-runs.json beside progress.json", async () => {
    const w = world();
    await w.engine().run(KEY);
    const saved = readFileSync(join(w.dir, "omega-runs.json"), "utf8");
    assert.ok(saved.includes(`"threadId":"${KEY}"`) || saved.includes(`"threadId": "${KEY}"`));
  });
});

describe("fix-issue helpers", () => {
  const issue = { ...ISSUE, summary: "Removed it." };
  const stat = " a.js | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n";

  it("maps Fixer outcomes to node statuses", () => {
    assert.deepEqual(["ready", "rejected", "skipped", "requeued", "rate_limited", "retry_later"].map(fixerStatus), ["ready", "rejected", "skipped", "retry", "retry", "retry"]);
  });

  it("summarises a diff stat", () => {
    assert.equal(diffSummary(stat), "1 file changed, 1 insertion(+), 1 deletion(-)");
    assert.equal(diffSummary(""), "no diff stat available");
  });

  it("asks the reviewer about the issue, Tirion's summary, the diff stat and the gate", () => {
    const failing = [{ status: "ERROR", metricKey: "new_coverage", actualValue: "1" }];
    const text = reviewPrompt({ issue, diffStat: stat, gate: { status: "ERROR", conditions: failing } });
    for (const part of ["javascript:S1481", "lib/router.js:42", "Removed it.", "1 file changed", "quality gate: ERROR", "new_coverage"]) assert.ok(text.includes(part), part);
    assert.match(reviewPrompt({ issue: { ...issue, line: null, summary: "" }, gate: { status: "OK" } }), /\(none\)[\s\S]*\(empty\)[\s\S]*gate: OK$/);
  });

  it("writes a rule-based review for both gate results and a comment that says the gate decides", () => {
    assert.match(ruleReview({ issue, diffStat: stat, gate: { status: "OK" } }), /Removed it\. \(1 file changed.*\)\. The tests passed\. .* gate is OK, so it can be merged\./);
    assert.match(ruleReview({ issue: { ...issue, summary: "" }, gate: { status: "ERROR", conditions: [] } }), /no summary given.*ERROR.*will not be merged/);
    assert.match(reviewComment("Fine.", "model"), /^\*\*night-warden reviewer\*\* \(model review\)\n\nFine\.\n\n_The quality gate decides/);
  });
});
