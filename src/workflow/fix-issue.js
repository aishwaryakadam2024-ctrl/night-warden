/**
 * The per-issue pipeline as a durable Omega workflow ("fix-issue").
 *
 *   fixer -> decide-tests -> gatekeeper-open -> gate-wait -> reviewer -> merge-or-reject -> record
 *                 \-> record (tests failed, rejected, skipped, retry)    gate-wait -> record (gate timeout)
 *
 * Every node is a role: the Fixer (Tirion + our own tests), a decision, the Gatekeeper (commit, push,
 * PR), the quality-gate wait, the Reviewer (an Omega agent on the configured backend), the merge or
 * reject step and the record. The nodes reuse the functions of src/agents/fixer.js and gatekeeper.js.
 *
 * Durability: each issue runs as thread `<issue key>` with an Omega checkpointer over
 * `state/omega-runs.json` (durability "sync"). Omega writes a checkpoint after every node, so after a
 * crash `app.runWorkflow(..., { threadId })` continues after the last finished node: a finished node
 * never runs again (no second Tirion run, no second PR). The node that was running re-runs; its body
 * is itself resumable through state/progress.json, which stays the record the Scout and Reporter read.
 *
 * A node that fails (or is stopped by SIGINT/SIGTERM) pauses the run with `workflowInterrupt`, so the
 * thread stays at that node and the next start resumes it; a pause never rejects the issue.
 */
import { dirname, join } from "node:path";
import {
  FileWorkflowRunStore,
  agent,
  agentStep,
  createOmega,
  createWorkflowCheckpointer,
  decisionStep,
  defineWorkflow,
  isWorkflowInterrupt,
  tool,
  toolStep,
  workflowEdge,
  workflowInterrupt
} from "@future-agi/omega-core";
import { fix, runCommand, runTirionCli } from "../agents/fixer.js";
import { closeOnGateError, commentOnPullRequest, describeConditions, mergePullRequest, openPullRequest, waitForGate } from "../agents/gatekeeper.js";
import { backendOptions } from "../agents/reporter.js";
import { ShiftPaused, abortableSleep } from "../lib/pause.js";
import { FINAL_STATUSES, UNFINISHED_STATUSES } from "../lib/state.js";

export const WORKFLOW_ID = "fix-issue";
export const REVIEW_TIMEOUT_MS = 150_000;
export const NODES = Object.freeze({
  fixer: "fixer",
  decide: "decide-tests",
  open: "gatekeeper-open",
  gate: "gate-wait",
  reviewer: "reviewer",
  merge: "merge-or-reject",
  record: "record"
});

export const REVIEWER_INSTRUCTIONS = [
  "You are the Reviewer on an unattended overnight team that fixes SonarQube issues.",
  "Write a review of the change in 2 or 3 sentences: what Tirion changed, whether it matches the issue, and anything to watch.",
  "You cannot merge or block anything: the SonarQube quality gate alone decides the merge. No preamble, no lists."
].join(" ");

const MAX_REVIEW_LENGTH = 1200;
const MAX_DIFF_STAT_LENGTH = 1500;

const oneLine = (text) => String(text ?? "").replaceAll(/\s+/g, " ").trim();
const clip = (text, length) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

/** The fixer node's `status`: the Fixer's ready/rejected/skipped, and `retry` for an issue put back in the queue. */
export function fixerStatus(outcome) {
  return ["ready", "rejected", "skipped"].includes(outcome) ? outcome : "retry";
}

/** The last line of `git diff --stat`, e.g. "1 file changed, 2 deletions(-)". */
export function diffSummary(diffStat) {
  return String(diffStat ?? "").trim().split(/\r?\n/).at(-1)?.trim() || "no diff stat available";
}

/** What the Reviewer is asked about: the issue, Tirion's summary, the diff stat and the gate result. */
export function reviewPrompt({ issue, gate, diffStat }) {
  return [
    "Review this automated SonarQube fix.",
    `Issue: ${issue.rule} (${issue.severity ?? "unknown severity"}) in ${issue.file}${issue.line ? `:${issue.line}` : ""}: ${issue.message ?? "(no message)"}`,
    `Tirion's summary: ${issue.summary || "(none)"}`,
    `Diff stat:\n${clip(String(diffStat ?? "").trim() || "(empty)", MAX_DIFF_STAT_LENGTH)}`,
    "Tests: npm test passed.",
    `SonarQube quality gate: ${gate.status}${gate.status === "ERROR" ? ` (${describeConditions(gate.conditions ?? [])})` : ""}`
  ].join("\n");
}

/** The review posted when the model fails, times out or answers nothing: built from the same facts. */
export function ruleReview({ issue, gate, diffStat }) {
  const verdict = gate.status === "OK" ? "The SonarQube quality gate is OK, so it can be merged." : `The SonarQube quality gate is ${gate.status} (${describeConditions(gate.conditions ?? [])}), so it will not be merged.`;
  return `Tirion's change for ${issue.rule} in ${issue.file}: ${issue.summary || "no summary given"} (${diffSummary(diffStat)}). The tests passed. ${verdict}`;
}

/** The comment text for a PR: the review plus where it came from. */
export function reviewComment(text, source) {
  return `**night-warden reviewer** (${source} review)\n\n${text}\n\n_The quality gate decides the merge; this review never overrides it._`;
}

const issueResult = (status, issue) => ({ status, reason: issue.reason ?? null, summary: issue.summary ?? null, branch: issue.branch ?? null });
const pastFixer = (issue) => ["pr_open", "gate_wait"].includes(issue.status) || (issue.status === "testing" && issue.step === "tests_passed");

/** The node bodies: plain async functions of `{ key, ... }`, each reusing the Fixer's or Gatekeeper's functions. */
export function createNodes({ config, store, logger, signal, run = runCommand, runTirion = runTirionCli, fetch, sleep, pollIntervalMs, timeoutMs }) {
  const shared = { config, store, logger };
  const required = (key) => {
    const issue = store.get(key);
    if (!issue) throw new Error(`Unknown issue ${key}`);
    return issue;
  };
  const roleLog = (role) => (logger.child ? logger.child(role) : logger);

  return {
    /** Fixer: branch, Tirion, suppression guard, the target repo's tests. */
    async fixer({ key }) {
      const issue = required(key);
      if (FINAL_STATUSES.includes(issue.status)) return issueResult(issue.status, issue);
      if (pastFixer(issue)) return issueResult("ready", issue);
      const result = await fix({ ...shared, issueKey: key, signal, run, runTirion });
      return { ...issueResult(fixerStatus(result.outcome), result.issue), outcome: result.outcome, waitMs: result.waitMs ?? null };
    },

    /** Gatekeeper: commit, push, open the PR (or find the one that is open), and take the diff stat. */
    async open({ key }) {
      const issue = await openPullRequest({ ...shared, issueKey: key, run });
      const stat = await run("git", ["diff", "--stat", `${config.targetBaseBranch}...${issue.branch}`], { cwd: config.targetRepoDir });
      const diffStat = stat.code === 0 ? clip(stat.stdout.trim(), MAX_DIFF_STAT_LENGTH) : "";
      return { key, prNumber: issue.prNumber, branch: issue.branch, diffStat };
    },

    /** Polls the SonarQube PR quality gate (same interval and limit as the Gatekeeper) until OK, ERROR or give-up. */
    async gate({ key, diffStat }) {
      const gate = await waitForGate({ ...shared, issueKey: key, fetch, sleep, pollIntervalMs, timeoutMs });
      const decided = gate.status === "OK" || gate.status === "ERROR";
      const prompt = decided ? reviewPrompt({ issue: required(key), gate, diffStat }) : "";
      return { key, decided, status: gate.status, conditions: gate.conditions, prNumber: gate.prNumber, diffStat: diffStat ?? "", prompt };
    },

    /** Posts the review as a PR comment, then merges on gate OK, otherwise closes the PR. The gate alone decides. */
    async merge({ key, review, gate }) {
      const issue = required(key);
      if (FINAL_STATUSES.includes(issue.status)) return { key, status: issue.status, reason: issue.reason ?? null, prNumber: issue.prNumber };
      const modelReview = oneLine(review);
      const source = modelReview ? "model" : "rule-based";
      if (!issue.review) {
        if (!modelReview) roleLog("reviewer").warn("model review unavailable; posting a rule-based review", { key });
        const text = modelReview ? clip(modelReview, MAX_REVIEW_LENGTH) : ruleReview({ issue, gate, diffStat: gate.diffStat });
        const posted = await commentOnPullRequest({ ...shared, issueKey: key, body: reviewComment(text, source), run });
        if (posted.code !== 0) roleLog("reviewer").warn("could not post the review comment", { key, error: posted.stderr });
        store.update(key, { review: text });
      }
      const prNumber = issue.prNumber;
      if (gate.status !== "OK") {
        const reason = await closeOnGateError({ ...shared, issueKey: key, conditions: gate.conditions, run });
        return { key, status: "rejected", reason, prNumber };
      }
      const merged = await mergePullRequest({ ...shared, issueKey: key, run, sleep });
      return { key, status: merged.merged ? "merged" : "rejected", reason: merged.reason ?? null, prNumber };
    },

    /** Writes the final state to progress.json and logs the outcome. */
    async record({ key, fixer, gate }) {
      let issue = required(key);
      const final = FINAL_STATUSES.includes(issue.status);
      if (final && issue.step !== null) issue = store.update(key, { step: null });
      let outcome = fixer?.outcome ?? "retry";
      if (final) outcome = gate?.status === "TIMEOUT" ? "timeout" : issue.status;
      const result = { key, outcome, status: issue.status, reason: issue.reason ?? null, prNumber: issue.prNumber ?? null, waitMs: final ? null : (fixer?.waitMs ?? null) };
      roleLog("record").info("issue finished", result);
      return result;
    }
  };
}

/**
 * Wraps a node body as an Omega tool. An error (or a SIGINT/SIGTERM pause) is remembered in `failures`
 * and pauses the run at this node with `workflowInterrupt`, so the thread resumes here later. If the
 * pause was already answered (the node is on its retry), the error fails the node.
 */
export function nodeTool(name, description, body, failures) {
  return tool({
    name,
    description,
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { idempotent: true },
    async execute(input) {
      try {
        return await body(input);
      } catch (error) {
        if (isWorkflowInterrupt(error)) throw error;
        failures.set(input.key, error);
        workflowInterrupt({ key: input.key, node: name, paused: error instanceof ShiftPaused, error: clip(oneLine(error.message), 300) });
        throw error;
      }
    }
  });
}

/** Builds the fix-issue graph. `tools` come from createNodes via nodeTool; `reviewer` is the Omega agent. */
export function buildFixIssueWorkflow({ tools, reviewer, reviewTimeoutMs = REVIEW_TIMEOUT_MS, onReviewError }) {
  const key = "{{input.key}}";
  const N = NODES;
  return defineWorkflow({
    id: WORKFLOW_ID,
    name: WORKFLOW_ID,
    version: "1",
    description: "One SonarQube issue: fix with Tirion, test, open a PR, wait for the quality gate, review, merge or reject, record.",
    steps: [
      toolStep(N.fixer, tools.fixer, { label: "Fixer", input: { key } }),
      decisionStep(N.decide, { label: "Tests passed?" }),
      toolStep(N.open, tools.open, { label: "Gatekeeper: open the PR", input: { key } }),
      toolStep(N.gate, tools.gate, { label: "Wait for the quality gate", input: { key, diffStat: `{{nodes.${N.open}.content.diffStat}}` } }),
      agentStep(N.reviewer, reviewer, {
        label: "Reviewer",
        input: `{{nodes.${N.gate}.content.prompt}}`,
        config: { timeout: reviewTimeoutMs },
        onError: onReviewError
      }),
      toolStep(N.merge, tools.merge, { label: "Merge or reject", input: { key, review: `{{nodes.${N.reviewer}.content}}`, gate: `{{nodes.${N.gate}.content}}` } }),
      toolStep(N.record, tools.record, {
        label: "Record",
        input: { key, fixer: `{{nodes.${N.fixer}.content}}`, gate: `{{nodes.${N.gate}.content}}` }
      })
    ],
    edges: [
      workflowEdge(N.fixer, N.decide),
      workflowEdge(N.decide, N.open, { label: "ready", condition: { path: "output.content.status", equals: "ready" } }),
      workflowEdge(N.decide, N.record, { kind: "fallback", label: "rejected, skipped, retry" }),
      workflowEdge(N.open, N.gate),
      workflowEdge(N.gate, N.reviewer, { label: "gate OK or ERROR", condition: { path: "output.content.decided", equals: true } }),
      workflowEdge(N.gate, N.record, { kind: "fallback", label: "gate timeout" }),
      workflowEdge(N.reviewer, N.merge),
      workflowEdge(N.merge, N.record)
    ],
    entryNodeIds: [N.fixer],
    outputNodeId: N.record
  });
}

/** The log line for an issue the Omega engine resumes. */
export function resumeLine(entry) {
  if (entry.checkpoint) return `RESUMING after crash: ${entry.key} (omega checkpoint ${entry.checkpoint})`;
  return `RESUMING after crash: ${entry.key} (no omega checkpoint; progress ${entry.status}, step ${entry.step ?? "-"})`;
}

/**
 * The Omega engine of the night shift: one durable `fix-issue` run per issue.
 * `providers` replaces the configured backend (tests pass a fake model); `run`, `runTirion`, `fetch`,
 * `sleep` and the polling limits are the Fixer's and Gatekeeper's injectable pieces.
 * Returns `{ workflow, run(key), unfinished(), abandon(key), checkpointer, app }`.
 */
export function createFixIssueEngine({
  config, store, logger, signal, run, runTirion, fetch = globalThis.fetch, sleep = (ms) => abortableSleep(ms, signal),
  providers, reviewTimeoutMs = REVIEW_TIMEOUT_MS, pollIntervalMs, timeoutMs,
  runsFile = join(dirname(store.file), "omega-runs.json")
}) {
  const failures = new Map();
  const nodes = createNodes({ config, store, logger, signal, run, runTirion, fetch, sleep, pollIntervalMs, timeoutMs });
  const describe = {
    fixer: "Make one small, safe fix with Tirion, apply the suppression guard and run the target repo's tests.",
    open: "Commit, push and open the pull request for the fix.",
    gate: "Poll the SonarQube pull request quality gate until it is OK, ERROR or gives up.",
    merge: "Post the review, then merge when the gate is OK, otherwise close the pull request.",
    record: "Save the final state in progress.json and log the outcome."
  };
  const tools = Object.fromEntries(Object.entries(describe).map(([id, text]) => [id, nodeTool(NODES[id], text, nodes[id], failures)]));
  const model = backendOptions(config.omegaBackend, providers);
  const reviewer = agent({ name: NODES.reviewer, instructions: REVIEWER_INSTRUCTIONS, model: model.model });
  const onReviewError = (error) => {
    logger.child?.(NODES.reviewer).warn("model review failed or timed out", { error: error.name, attempts: error.attempts });
    return { update: { content: "", failed: true } };
  };
  const workflow = buildFixIssueWorkflow({ tools, reviewer, reviewTimeoutMs, onReviewError });
  const app = createOmega({ ...(model.providers ? { providers: model.providers } : {}), agents: [reviewer] });
  const checkpointer = createWorkflowCheckpointer({ store: new FileWorkflowRunStore(runsFile), durability: "sync" });

  /** The Omega thread of an issue, when it did not finish: its last finished node and the nodes still to run. */
  const threadOf = async (key) => {
    const snapshot = await app.getWorkflowState(key, { checkpointer });
    if (!snapshot || snapshot.status === "succeeded") return null;
    return { status: snapshot.status, checkpoint: Object.keys(snapshot.state.nodes ?? {}).at(-1) ?? null, next: snapshot.nextNodeIds };
  };

  return {
    workflow,
    app,
    checkpointer,

    /** The issues a crash or pause left half way, each with its Omega checkpoint (null when it has none). */
    async unfinished() {
      const found = [];
      for (const issue of store.list({ status: UNFINISHED_STATUSES })) {
        const thread = await threadOf(issue.key);
        found.push({ key: issue.key, status: issue.status, step: issue.step, prNumber: issue.prNumber, branch: issue.branch, checkpoint: thread?.checkpoint ?? null, next: thread?.next ?? [] });
      }
      return found;
    },

    /**
     * Starts the issue's workflow, or continues its thread from the last Omega checkpoint.
     * Resolves to `{ key, outcome, status, reason, prNumber, waitMs }` (outcome: merged, rejected, skipped,
     * timeout, requeued, rate_limited or retry_later). Throws ShiftPaused on SIGINT/SIGTERM and the node's
     * error when a node failed (the thread stays paused at that node).
     */
    async run(key) {
      failures.delete(key);
      const output = await app.runWorkflow(workflow, { key }, { threadId: key, checkpointer, ...(signal ? { drain: signal } : {}) });
      const failure = failures.get(key);
      if (output.status === "waiting") {
        if (signal?.aborted || failure instanceof ShiftPaused) throw new ShiftPaused();
        throw failure ?? new Error(`${WORKFLOW_ID} for ${key} is paused`);
      }
      if (output.status !== "succeeded") {
        const failed = output.steps.findLast((step) => step.status === "failed");
        throw new Error(`${WORKFLOW_ID} for ${key} ${output.status} at ${failed?.nodeId ?? "?"}: ${failed?.error ?? output.statusReason ?? "unknown error"}`);
      }
      return output.output?.content ?? { key, outcome: "unknown" };
    },

    /** Forgets an issue's Omega thread (used when the issue is rejected after repeated errors). */
    async abandon(key) {
      await app.deleteWorkflowThread(key, { checkpointer });
    }
  };
}
