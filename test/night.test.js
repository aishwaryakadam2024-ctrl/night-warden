import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pickIssue as pickFix } from "../src/agents/fixer.js";
import { pickIssue as pickGate } from "../src/agents/gatekeeper.js";
import { HOUR_MS, MINUTE_MS, nightShift, ShiftPaused } from "../src/index.js";
import { createLogger } from "../src/lib/log.js";
import { StateStore } from "../src/lib/state.js";
import { tempDir } from "./helpers.js";
import { ISSUE, createWorld } from "./world.js";

const CONFIG = {
  targetGithubRepo: "team-graveyard/express",
  targetBaseBranch: "master",
  sonar: { host: "https://sonarcloud.io", projectKey: "k", org: "o" },
  omegaBackend: "claude-code",
  maxFixesPerNight: 3,
  runHours: 7,
  tirionTimeoutSeconds: 900
};
const crash = () => Object.assign(new Error("simulated crash"), { fatal: true });

/** A world with a virtual clock; sleeping moves the clock instead of waiting. */
function world({ dir = tempDir(), config = CONFIG } = {}) {
  const clock = { ms: Date.parse("2026-12-20T01:00:00.000Z") };
  const now = () => new Date(clock.ms);
  const sleeps = [];
  const sleep = async (ms) => {
    sleeps.push(ms);
    clock.ms += ms;
  };
  const logger = createLogger({ dir, agent: "night-shift", now });
  const open = () => new StateStore({ file: join(dir, "progress.json"), now });
  const lines = () => readFileSync(join(dir, "night-2026-12-20.log"), "utf8");
  return { dir, clock, now, sleeps, sleep, logger, open, lines, config };
}

/** Fake agents that touch the real store the way the real ones do, step by step. */
function fakeAgents({ keys = [], crashAt = null, rate = 0, calls = [] } = {}) {
  let scouted = false;
  let rateLeft = rate;
  return {
    calls,
    scout: async ({ store }) => {
      calls.push("scout");
      const queued = [];
      if (!scouted) for (const key of keys) if (store.addIssue({ key, rule: "r" }).added) queued.push(key);
      scouted = true;
      return { queued };
    },
    fix: async ({ store }) => {
      const issue = pickFix(store);
      if (!issue) return { outcome: "idle", key: null };
      if (rateLeft > 0 && issue.status === "queued") {
        rateLeft -= 1;
        return { outcome: "rate_limited", key: issue.key, waitMs: 30 * MINUTE_MS };
      }
      calls.push(`fix:${issue.key}:${issue.step ?? issue.status}`);
      if (issue.status === "queued") store.update(issue.key, { status: "fixing", step: "tirion", branch: `b-${issue.key}` });
      if (crashAt === `${issue.key}:fix`) throw crash();
      store.update(issue.key, { status: "testing", step: "tests_passed" });
      return { outcome: "ready", key: issue.key };
    },
    guard: async ({ store }) => {
      const issue = pickGate(store);
      calls.push(`guard:${issue.key}:${issue.status}`);
      if (issue.status === "testing") store.update(issue.key, { status: "pr_open", prNumber: 7 });
      if (crashAt === `${issue.key}:gate`) throw crash();
      store.update(issue.key, { status: "merged" });
      return { outcome: "merged", key: issue.key };
    },
    report: async () => calls.push("report")
  };
}

describe("nightShift", () => {
  it("runs scout, fixer and gatekeeper per issue until the merge limit, then reports", async () => {
    const w = world();
    const agents = fakeAgents({ keys: ["A", "B", "C", "D"] });
    const result = await nightShift({ config: CONFIG, store: w.open(), logger: w.logger, agents, now: w.now, sleep: w.sleep, runId: "r1" });
    assert.equal(result.status, "ended");
    assert.equal(result.merged, 3);
    assert.deepEqual(agents.calls.filter((c) => c.startsWith("guard")), ["guard:A:testing", "guard:B:testing", "guard:C:testing"]);
    assert.equal(agents.calls.at(-1), "report");
    const lines = w.lines();
    assert.match(lines, /SHIFT START .*"runId":"r1"/);
    assert.match(lines, /SHIFT END/);
    assert.doesNotMatch(lines, /RESUMING/);
  });

  it("never logs the token", async () => {
    const w = world();
    const config = { ...CONFIG, maxFixesPerNight: 1 };
    Object.defineProperty(config.sonar, "token", { value: "super-secret-token", enumerable: false });
    await nightShift({ config, store: w.open(), logger: w.logger, agents: fakeAgents({ keys: ["A"] }), now: w.now, sleep: w.sleep });
    assert.equal(w.lines().includes("super-secret-token"), false);
  });

  it("sleeps 30 minutes on a Fixer rate limit and logs it with heartbeats", async () => {
    const w = world();
    const agents = fakeAgents({ keys: ["A"], rate: 1 });
    const config = { ...CONFIG, maxFixesPerNight: 1 };
    await nightShift({ config, store: w.open(), logger: w.logger, agents, now: w.now, sleep: w.sleep });
    assert.deepEqual(w.sleeps, [10, 10, 10].map((m) => m * MINUTE_MS));
    assert.match(w.lines(), /rate limit; sleeping 30 minutes/);
    assert.equal(w.lines().match(/HEARTBEAT/g).length, 3);
    assert.match(w.lines(), /HEARTBEAT {.*"merged":0,"rejected":0,"queued":1/);
  });

  it("sleeps 20 minutes on an empty queue, lets Scout look again and scouts every 2 hours", async () => {
    const w = world();
    const agents = fakeAgents();
    const config = { ...CONFIG, runHours: 3 };
    const result = await nightShift({ config, store: w.open(), logger: w.logger, agents, now: w.now, sleep: w.sleep });
    assert.equal(result.status, "ended");
    assert.equal(w.sleeps.reduce((a, b) => a + b, 0), 3 * HOUR_MS);
    assert.ok(w.sleeps.every((ms) => ms <= 10 * MINUTE_MS));
    assert.equal(agents.calls.filter((c) => c === "scout").length, 9);
    assert.equal(w.lines().match(/HEARTBEAT/g).length, 18);
  });

  it("pauses cleanly when the signal aborts: logs SHIFT PAUSED and keeps the state", async () => {
    const w = world();
    const controller = new AbortController();
    const agents = fakeAgents({ keys: ["A"] });
    const sleep = async () => {
      controller.abort();
      throw new ShiftPaused();
    };
    const config = { ...CONFIG, maxFixesPerNight: 5 };
    const result = await nightShift({ config, store: w.open(), logger: w.logger, agents, now: w.now, sleep, signal: controller.signal });
    assert.equal(result.status, "paused");
    assert.match(w.lines(), /SHIFT PAUSED/);
    assert.doesNotMatch(w.lines(), /SHIFT END/);
    assert.equal(agents.calls.includes("report"), false);
    assert.equal(w.open().get("A").status, "merged");
  });

  for (const [where, status, step] of [["fix", "fixing", "tirion"], ["gate", "pr_open", null]]) {
    it(`resumes the in-progress issue after a crash during ${where} without repeating merged issues`, async () => {
      const w = world();
      const calls = [];
      const keys = ["A", "B", "C"];
      await assert.rejects(
        nightShift({ config: CONFIG, store: w.open(), logger: w.logger, agents: fakeAgents({ keys, calls, crashAt: `B:${where}` }), now: w.now, sleep: w.sleep, runId: "first" }),
        /simulated crash/
      );
      const saved = w.open();
      assert.equal(saved.get("A").status, "merged");
      assert.equal(saved.get("B").status, status);
      assert.equal(saved.get("B").step, step ?? "tests_passed");

      calls.length = 0;
      const result = await nightShift({ config: CONFIG, store: saved, logger: w.logger, agents: fakeAgents({ keys, calls }), now: w.now, sleep: w.sleep, runId: "second" });
      assert.equal(result.status, "ended");
      assert.equal(result.merged, 3);
      assert.equal(calls.some((c) => c.includes(":A:")), false, "merged issue A was repeated");
      assert.equal(calls.filter((c) => c.startsWith("guard:B")).length, 1);
      if (where === "fix") assert.ok(calls.includes("fix:B:tirion"), "B did not resume at step tirion");
      else {
        assert.ok(calls.includes("guard:B:pr_open"), "B did not resume at its open PR");
        assert.equal(calls.some((c) => c.startsWith("fix:B")), false);
      }
      const lines = w.lines();
      assert.match(lines, new RegExp(`RESUMING after crash: B \\(${status}, step ${step ?? "tests_passed"}`));
      assert.match(lines, /"runId":"second"/);
      assert.equal(new StateStore({ file: join(w.dir, "progress.json") }).counts().merged, 3);
    });
  }
});

const OMEGA = { ...CONFIG, nightEngine: "omega" };

/** A fake Omega engine over the real store: `run` finishes the issue it is given with `outcomes[key]`. */
function fakeEngine(store, { outcomes = {}, threads = [], failWith = null, calls = [] } = {}) {
  return {
    calls,
    unfinished: async () =>
      store.list({ status: ["fixing", "testing", "pr_open", "gate_wait"] }).map((issue) => ({ key: issue.key, status: issue.status, step: issue.step, checkpoint: threads.includes(issue.key) ? "gatekeeper-open" : null, next: [] })),
    run: async (key) => {
      calls.push(`run:${key}`);
      if (failWith) throw failWith;
      const outcome = outcomes[key] ?? "merged";
      if (outcome === "merged") store.update(key, { status: "merged" });
      else store.update(key, { status: "queued" });
      return { key, outcome, waitMs: outcome === "rate_limited" ? 30 * MINUTE_MS : null };
    },
    abandon: async (key) => calls.push(`abandon:${key}`)
  };
}

describe("nightShift with the omega engine", () => {
  // The fake engine and the night loop must share one store instance, as the real engine does.
  const shared = new WeakMap();
  const storeOf = (w) => shared.get(w) ?? shared.set(w, w.open()).get(w);
  const shift = (w, agents, config = OMEGA, extra = {}) => nightShift({ config, store: storeOf(w), logger: w.logger, agents, now: w.now, sleep: w.sleep, ...extra });

  it("runs every issue through the engine, an unfinished one first, and never calls the classic Fixer or Gatekeeper", async () => {
    const w = world();
    const store = storeOf(w);
    store.addIssue({ key: "OLD", rule: "r" });
    store.update("OLD", { status: "gate_wait", branch: "b", prNumber: 4 });
    const engine = fakeEngine(store, { threads: ["OLD"] });
    const classic = fakeAgents({ keys: ["A", "B"] });
    const agents = { ...classic, engine, fix: async () => assert.fail("classic fixer"), guard: async () => assert.fail("classic gatekeeper") };
    const result = await shift(w, agents, { ...OMEGA, maxFixesPerNight: 3 });
    assert.equal(result.status, "ended");
    assert.deepEqual(engine.calls, ["run:OLD", "run:A", "run:B"]);
    assert.match(w.lines(), /RESUMING after crash: OLD \(omega checkpoint gatekeeper-open\)/);
    assert.match(w.lines(), /fix-issue workflow finished/);
  });

  it("names an unfinished issue that has no Omega checkpoint", async () => {
    const w = world();
    const store = storeOf(w);
    store.addIssue({ key: "OLD", rule: "r" });
    store.update("OLD", { status: "fixing", step: "tirion", branch: "b" });
    await shift(w, { ...fakeAgents(), engine: fakeEngine(store) }, { ...OMEGA, maxFixesPerNight: 1 });
    assert.match(w.lines(), /RESUMING after crash: OLD \(no omega checkpoint; progress fixing, step tirion\)/);
  });

  it("waits after a rate limit and a lost connection, and sleeps on an empty queue", async () => {
    const w = world();
    const agents = { ...fakeAgents({ keys: ["A"] }), engine: fakeEngine(storeOf(w), { outcomes: { A: "rate_limited" } }) };
    await shift(w, agents, { ...OMEGA, runHours: 1 });
    assert.match(w.lines(), /Fixer hit a rate limit; sleeping 30 minutes/);

    const lost = world();
    const engine = fakeEngine(storeOf(lost), { outcomes: { A: "retry_later" } });
    await shift(lost, { ...fakeAgents({ keys: ["A"] }), engine }, { ...OMEGA, runHours: 1 });
    assert.match(lost.lines(), /lost its provider connection; sleeping 5 minutes/);

    const empty = world();
    await shift(empty, { ...fakeAgents(), engine: fakeEngine(storeOf(empty)) }, { ...OMEGA, runHours: 1 });
    assert.match(empty.lines(), /queue is empty; sleeping 20 minutes/);
  });

  it("rejects the issue and forgets its thread after three failed workflow runs", async () => {
    const w = world();
    const engine = fakeEngine(storeOf(w), { failWith: new Error("gh is down") });
    await shift(w, { ...fakeAgents({ keys: ["A"] }), engine }, { ...OMEGA, runHours: 2 });
    assert.equal(w.open().get("A").status, "rejected");
    assert.match(w.open().get("A").reason, /workflow failed 3 times: gh is down/);
    assert.ok(engine.calls.includes("abandon:A"));
  });

  it("pauses (and keeps the issue) when the engine is stopped by SIGINT", async () => {
    const w = world();
    const engine = fakeEngine(storeOf(w), { failWith: new ShiftPaused() });
    const result = await shift(w, { ...fakeAgents({ keys: ["A"] }), engine });
    assert.equal(result.status, "paused");
    assert.equal(w.open().get("A").status, "queued");
    assert.match(w.lines(), /SHIFT PAUSED/);
  });

  it("sleeps at least a minute when an iteration makes no progress, instead of spinning", async () => {
    const w = world();
    const engine = fakeEngine(storeOf(w), { outcomes: { A: "other" } });
    await shift(w, { ...fakeAgents({ keys: ["A"] }), engine }, { ...OMEGA, runHours: 1 });
    assert.ok(engine.calls.length <= 60, `spun ${engine.calls.length} times`);
    assert.ok(w.sleeps.every((ms) => ms >= MINUTE_MS));
    assert.match(w.lines(), /made no progress; sleeping 1 minute/);

    const classic = world();
    const agents = { ...fakeAgents(), fix: async () => ({ outcome: "nothing", key: null }) };
    await nightShift({ config: { ...CONFIG, runHours: 1 }, store: classic.open(), logger: classic.logger, agents, now: classic.now, sleep: classic.sleep });
    assert.ok(classic.sleeps.length > 0 && classic.sleeps.length <= 60);
    assert.match(classic.lines(), /made no progress/);
  });

  it("hands the abort signal to the classic Fixer so SIGINT can stop Tirion", async () => {
    const w = world();
    const controller = new AbortController();
    const seen = [];
    const agents = fakeAgents({ keys: ["A"] });
    const fix = agents.fix;
    agents.fix = async (options) => {
      seen.push(options.signal);
      return fix(options);
    };
    await nightShift({ config: { ...CONFIG, maxFixesPerNight: 1 }, store: w.open(), logger: w.logger, agents, now: w.now, sleep: w.sleep, signal: controller.signal });
    assert.equal(seen[0], controller.signal);
  });
});

describe("nightShift with the real Omega engine", () => {
  it("is stopped after gatekeeper-open, then resumes the thread: one PR, one Tirion run, merged", async () => {
    const dir = tempDir();
    const clock = { ms: Date.parse("2026-12-20T01:00:00.000Z") };
    const now = () => new Date(clock.ms);
    const sleep = async (ms) => void (clock.ms += ms);
    const scout = async ({ store }) => ({ queued: store.addIssue(ISSUE).added ? [ISSUE.key] : [] });
    const agents = (engine) => ({ scout, report: async () => {}, engine });

    const controller = new AbortController();
    const first = createWorld({ dir });
    const stopAfterPr = async (command, args, options) => {
      const result = await first.run(command, args, options);
      if (command === "gh" && args[1] === "create") controller.abort();
      return result;
    };
    const paused = await nightShift({ config: first.config, store: first.store, logger: first.logger, agents: agents(first.engine({ signal: controller.signal, run: stopAfterPr })), now, sleep, signal: controller.signal, runId: "first" });
    assert.equal(paused.status, "paused");
    assert.equal(first.store.get(ISSUE.key).status, "pr_open");

    const second = createWorld({ dir });
    const result = await nightShift({ config: second.config, store: second.store, logger: second.logger, agents: agents(second.engine()), now, sleep, runId: "second" });
    assert.equal(result.status, "ended");
    assert.equal(result.merged, 1);
    assert.match(second.readLog(), new RegExp(`RESUMING after crash: ${ISSUE.key} \\(omega checkpoint gatekeeper-open\\)`));
    assert.equal(second.count("tirion"), 1);
    assert.equal(second.count("gh", "pr", "create"), 1);
    assert.equal(second.count("gh", "pr", "merge"), 1);
  });
});
