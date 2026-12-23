import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { GATEKEEPER, commitMessage, guard, parsePrNumber } from "../src/agents/gatekeeper.js";
import { createLogger } from "../src/lib/log.js";
import { StateStore } from "../src/lib/state.js";
import { steppingClock, tempDir } from "./helpers.js";

const ISSUE = { key: "AZx1-abcdefghijklmnop", rule: "javascript:S1481", severity: "MINOR", message: "Remove this unused variable.", file: "lib/router.js", line: 42 };
const sonar = { projectKey: "proj", org: "org", host: "https://sonar.test", token: "tok" };
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });

function setup({ repo = "team-graveyard/express", prepare } = {}) {
  const dir = tempDir();
  const store = new StateStore({ file: join(dir, "state", "progress.json"), now: steppingClock() });
  store.addIssue(ISSUE);
  store.update(ISSUE.key, { status: "testing", step: "tests_passed", branch: "night-warden/AZx1-abcdefg", summary: "Removed unused var" });
  prepare?.(store);
  const logger = createLogger({ dir: join(dir, "runs"), agent: "night-shift", now: steppingClock() });
  const config = { targetRepoDir: "/repo", targetGithubRepo: repo, targetBaseBranch: "master", sonar };
  const readLog = () => readFileSync(join(dir, "runs", "night-2026-12-20.log"), "utf8");
  return { store, logger, config, readLog };
}

function fakeRun({ existingPrs = [] } = {}) {
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "git" && args[0] === "status") return ok(" M lib/router.js\n");
    if (command === "gh" && args[1] === "list") return ok(JSON.stringify(existingPrs));
    if (command === "gh" && args[1] === "create") return ok("https://github.com/team-graveyard/express/pull/7\n");
    return ok();
  };
  return { run, calls, has: (...prefix) => calls.some((c) => prefix.every((p, i) => c[i] === p)) };
}

function fakeFetch(...statuses) {
  const urls = [];
  const fetch = async (url) => {
    urls.push(url);
    const next = statuses[Math.min(urls.length - 1, statuses.length - 1)];
    if (next instanceof Error) throw next;
    return { ok: true, status: 200, json: async () => ({ projectStatus: next }) };
  };
  return { fetch, urls };
}

const sleeps = () => {
  const list = [];
  return { sleep: async (ms) => void list.push(ms), list };
};

describe("gatekeeper", () => {
  it("describes its role and helpers", () => {
    assert.ok(GATEKEEPER.role.length > 0);
    assert.equal(commitMessage(ISSUE), "fix(sonar): javascript:S1481 in lib/router.js [night-warden]");
    assert.equal(parsePrNumber("https://github.com/a/b/pull/12"), 12);
  });

  it("merges when the gate turns OK", async () => {
    const { store, logger, config, readLog } = setup();
    const cmd = fakeRun();
    const { fetch, urls } = fakeFetch({ status: "NONE" }, { status: "OK" });
    const s = sleeps();
    const result = await guard({ config, store, logger, run: cmd.run, fetch, sleep: s.sleep });
    assert.equal(result.outcome, "merged");
    assert.equal(store.get(ISSUE.key).status, "merged");
    assert.equal(store.get(ISSUE.key).prNumber, 7);
    assert.ok(cmd.has("git", "commit", "-m", "fix(sonar): javascript:S1481 in lib/router.js [night-warden]"));
    assert.ok(cmd.has("git", "push", "-u", "origin", "night-warden/AZx1-abcdefg"));
    assert.ok(cmd.has("gh", "pr", "create", "--repo", "team-graveyard/express", "--base", "master", "--head", "night-warden/AZx1-abcdefg"));
    assert.ok(cmd.has("gh", "pr", "merge", "7", "--repo", "team-graveyard/express", "--squash", "--delete-branch"));
    assert.equal(urls[0], "https://sonar.test/api/qualitygates/project_status?projectKey=proj&pullRequest=7");
    assert.deepEqual(s.list, [120000]);
    assert.match(readLog(), /gate poll/);
  });

  it("comments, closes and rejects when the gate is ERROR", async () => {
    const { store, logger, config } = setup();
    const cmd = fakeRun();
    const { fetch } = fakeFetch({ status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_coverage", actualValue: "10", comparator: "LT", errorThreshold: "80" }] });
    const result = await guard({ config, store, logger, run: cmd.run, fetch, sleep: sleeps().sleep });
    assert.equal(result.outcome, "rejected");
    assert.equal(store.get(ISSUE.key).status, "rejected");
    assert.match(store.get(ISSUE.key).reason, /new_coverage/);
    assert.ok(cmd.has("gh", "pr", "comment", "7"));
    assert.ok(cmd.has("gh", "pr", "close", "7"));
    assert.ok(!cmd.has("gh", "pr", "merge"));
  });

  it("times out after 30 minutes, leaves the PR open and logs it", async () => {
    const { store, logger, config, readLog } = setup();
    const cmd = fakeRun();
    const { fetch, urls } = fakeFetch({ status: "NONE" });
    const s = sleeps();
    const result = await guard({ config, store, logger, run: cmd.run, fetch, sleep: s.sleep });
    assert.equal(result.outcome, "timeout");
    assert.equal(store.get(ISSUE.key).status, "rejected");
    assert.equal(store.get(ISSUE.key).reason, "gate timeout");
    assert.equal(urls.length, 16);
    assert.equal(s.list.length, 15);
    assert.ok(!cmd.has("gh", "pr", "close"));
    assert.ok(!cmd.has("gh", "pr", "merge"));
    assert.match(readLog(), /NEEDS_HUMAN/);
  });

  it("keeps polling when a poll fails", async () => {
    const { store, logger, config } = setup();
    const cmd = fakeRun();
    const { fetch } = fakeFetch(new Error("boom"), { status: "OK" });
    const result = await guard({ config, store, logger, run: cmd.run, fetch, sleep: sleeps().sleep });
    assert.equal(result.outcome, "merged");
  });

  it("resumes in gate_wait on the same PR without opening another", async () => {
    const { store, logger, config } = setup({ prepare: (st) => st.update(ISSUE.key, { status: "gate_wait", prNumber: 9 }) });
    const cmd = fakeRun();
    const { fetch, urls } = fakeFetch({ status: "OK" });
    const result = await guard({ config, store, logger, run: cmd.run, fetch, sleep: sleeps().sleep });
    assert.equal(result.outcome, "merged");
    assert.equal(result.prNumber, 9);
    assert.ok(urls[0].endsWith("pullRequest=9"));
    assert.ok(!cmd.has("gh", "pr", "create"));
    assert.ok(!cmd.has("git", "push"));
  });

  it("reuses an open PR found by branch instead of creating one", async () => {
    const { store, logger, config } = setup();
    const cmd = fakeRun({ existingPrs: [{ number: 5 }] });
    const { fetch } = fakeFetch({ status: "OK" });
    const result = await guard({ config, store, logger, run: cmd.run, fetch, sleep: sleeps().sleep });
    assert.equal(result.prNumber, 5);
    assert.ok(!cmd.has("gh", "pr", "create"));
  });

  describe("merge retries", () => {
    const TIMEOUT = "Post https://api.github.com/graphql: dial tcp 140.82.1.6:443: i/o timeout";
    // merge answers come from `merges` in order (the last repeats); `view` is the PR state.
    function mergeRun(merges, view = "OPEN") {
      const base = fakeRun();
      const run = async (command, args) => {
        if (command === "gh" && args[1] === "merge") {
          base.calls.push([command, ...args]);
          const n = base.calls.filter((c) => c[1] === "pr" && c[2] === "merge").length;
          return merges[Math.min(n - 1, merges.length - 1)];
        }
        if (command === "gh" && args[1] === "view") {
          base.calls.push([command, ...args]);
          return ok(JSON.stringify({ state: view }));
        }
        return base.run(command, args);
      };
      const count = (sub) => base.calls.filter((c) => c[0] === "gh" && c[1] === "pr" && c[2] === sub).length;
      return { run, count, calls: base.calls };
    }
    const fail = (stderr) => ({ code: 1, stdout: "", stderr });
    const go = (cmd, s) => {
      const env = setup();
      return guard({ config: env.config, store: env.store, logger: env.logger, run: cmd.run, fetch: fakeFetch({ status: "OK" }).fetch, sleep: s.sleep }).then((result) => ({ result, ...env }));
    };

    it("retries a transient failure and then merges", async () => {
      const cmd = mergeRun([fail(TIMEOUT), ok()]);
      const s = sleeps();
      const { result, readLog } = await go(cmd, s);
      assert.equal(result.outcome, "merged");
      assert.equal(cmd.count("merge"), 2);
      assert.deepEqual(s.list, [15000]);
      assert.match(readLog(), /retrying/);
    });

    it("counts a timed-out merge as merged when GitHub says MERGED", async () => {
      const cmd = mergeRun([fail(TIMEOUT)], "MERGED");
      const s = sleeps();
      const { result, store } = await go(cmd, s);
      assert.equal(result.outcome, "merged");
      assert.equal(store.get(ISSUE.key).status, "merged");
      assert.equal(cmd.count("merge"), 1);
      assert.deepEqual(s.list, []);
    });

    it("gives up after three retries with NEEDS_HUMAN and the PR open", async () => {
      const cmd = mergeRun([fail(TIMEOUT)]);
      const s = sleeps();
      const { result, store, readLog } = await go(cmd, s);
      assert.equal(result.outcome, "rejected");
      assert.equal(cmd.count("merge"), 4);
      assert.deepEqual(s.list.slice(-3), [15000, 60000, 180000]);
      assert.equal(store.get(ISSUE.key).status, "rejected");
      assert.equal(cmd.count("close"), 0);
      assert.match(readLog(), /NEEDS_HUMAN/);
    });

    it("does not retry a real refusal", async () => {
      const cmd = mergeRun([fail("Pull request is not mergeable: the merge commit cannot be cleanly created")]);
      const s = sleeps();
      const { result } = await go(cmd, s);
      assert.equal(result.outcome, "rejected");
      assert.equal(cmd.count("merge"), 1);
      assert.deepEqual(s.list, []);
    });

    it("stops waiting when the sleep is aborted, leaving the issue resumable", async () => {
      const cmd = mergeRun([fail(TIMEOUT)]);
      const env = setup();
      const sleep = async () => { throw new Error("paused"); };
      await assert.rejects(guard({ config: env.config, store: env.store, logger: env.logger, run: cmd.run, fetch: fakeFetch({ status: "OK" }).fetch, sleep }), /paused/);
      assert.equal(env.store.get(ISSUE.key).status, "gate_wait");
      assert.equal(cmd.count("merge"), 1);
    });
  });

  it("refuses to run against the upstream repo", async () => {
    const { store, logger, config } = setup({ repo: "expressjs/express" });
    const cmd = fakeRun();
    await assert.rejects(guard({ config, store, logger, run: cmd.run, fetch: fakeFetch({ status: "OK" }).fetch }), /upstream/);
    assert.equal(cmd.calls.length, 0);
    assert.equal(store.get(ISSUE.key).status, "testing");
  });

  it("is idle with nothing ready", async () => {
    const { store, logger, config } = setup({ prepare: (st) => st.update(ISSUE.key, { status: "queued", step: null }) });
    assert.equal((await guard({ config, store, logger, run: fakeRun().run })).outcome, "idle");
  });
});
