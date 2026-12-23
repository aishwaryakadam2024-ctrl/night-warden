import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FIXER, RATE_LIMIT_WAIT_MS, branchName, buildInstructions, findSuppressions, fix, parseResult, runCommand } from "../src/agents/fixer.js";
import { createLogger } from "../src/lib/log.js";
import { ShiftPaused } from "../src/lib/pause.js";
import { StateStore } from "../src/lib/state.js";
import { steppingClock, tempDir } from "./helpers.js";

const ISSUE = { key: "AZx1-abcdefghijklmnop", rule: "javascript:S1481", severity: "MINOR", message: "Remove this unused variable.", file: "lib/router.js", line: 42 };
const RESULT = { final_text: "Removed the unused variable `layer`\nin lib/router.js.", outcome: "success", session_id: "sess_123", usage: { input_tokens: 10 } };
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });

/**
 * A fake target repo: records every git/npm call, keeps a dirty flag that the fake Tirion sets
 * and `git reset --hard` clears, and answers `npm test` with `testsCode`.
 */
function fakeRepo({ testsCode = 0 } = {}) {
  const calls = [];
  const repo = { dirty: false, branch: "master", branches: new Set(["master"]) };
  const run = async (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    if (command === "npm") return testsCode === 0 ? ok("all tests pass") : { code: testsCode, stdout: "1 failing", stderr: "AssertionError" };
    const [sub, ...rest] = args;
    if (sub === "reset") repo.dirty = false;
    if (sub === "checkout") {
      const name = rest.at(-1);
      repo.branch = name;
      repo.branches.add(name);
    }
    if (sub === "branch" && rest[0] === "-D") repo.branches.delete(rest[1]);
    if (sub === "status") return ok(repo.dirty ? " M lib/router.js\n" : "");
    return ok();
  };
  const gitCalls = () => calls.filter((call) => call.command === "git").map((call) => call.args.join(" "));
  return { run, calls, repo, gitCalls };
}

/** A fake Tirion that replies with each scripted answer in turn; `edits` marks the repo dirty. */
function fakeTirion(repo, answers) {
  const calls = [];
  const runTirion = async (args, options) => {
    calls.push({ args, options });
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (answer.edits) repo.dirty = true;
    return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
  };
  return { runTirion, calls };
}

const success = { edits: true, stdout: JSON.stringify(RESULT) };

function setup() {
  const dir = tempDir();
  const file = join(dir, "state", "progress.json");
  const store = new StateStore({ file, now: steppingClock() });
  store.addIssue(ISSUE);
  const logger = createLogger({ dir: join(dir, "runs"), agent: "night-shift", now: steppingClock() });
  const config = { targetRepoDir: join(dir, "repo"), targetBaseBranch: "master", tirionTimeoutSeconds: 900 };
  const readLog = () => readFileSync(join(dir, "runs", "night-2026-12-20.log"), "utf8");
  return { dir, file, store, logger, config, readLog };
}

describe("fixer helpers", () => {
  it("names the branch after the last 8 characters of the key and a hash of the whole key", () => {
    assert.equal(branchName(ISSUE), "night-warden/ijklmnop-257d4c");
    assert.match(branchName({ key: "a/b c" }), /^night-warden\/abc-[0-9a-f]{6}$/);
    assert.match(branchName({ key: "///" }), /^night-warden\/issue-[0-9a-f]{6}$/);
  });

  it("gives keys that share a 19-character prefix different branches", () => {
    const prefix = "AaKZCNPB1XJZqrjEDi5";
    const names = ["a1b2c3d4", "e5f6g7h8", "e5f6g7h8-x", "a1b2c3d4Z"].map((tail) => branchName({ key: `${prefix}${tail}` }));
    assert.equal(new Set(names).size, names.length);
    assert.notEqual(branchName({ key: `${prefix}AAAA1111` }), branchName({ key: `${prefix}BBBB1111` }));
  });

  it("is stable: the same key always gets the same branch", () => {
    assert.equal(branchName({ key: "AaKZCNPB1XJZqrjEDi5aXYZ" }), branchName({ key: "AaKZCNPB1XJZqrjEDi5aXYZ", rule: "other" }));
  });

  it("keeps to the branch shape: prefix, up to 8 safe characters, a dash and 6 hex characters", () => {
    for (const key of ["AaKZCNPB1XJZqrjEDi5aXYZ", "x", "with spaces & symbols/é_-ok", ISSUE.key]) {
      assert.match(branchName({ key }), /^night-warden\/[A-Za-z0-9_-]{1,8}-[0-9a-f]{6}$/);
    }
  });

  it("tells Tirion the rule, message, file and line and the house rules", () => {
    const text = buildInstructions(ISSUE);
    for (const part of [ISSUE.rule, ISSUE.message, ISSUE.file, "42", "as little as possible", "public behaviour", "Do not edit tests", "Do not commit", "npm test"]) {
      assert.ok(text.includes(part), part);
    }
  });

  it("forbids suppression comments in the instructions", () => {
    const text = buildInstructions(ISSUE);
    for (const part of ["NOSONAR", "eslint-disable", "noinspection", "@ts-ignore", "@ts-expect-error", "change nothing"]) assert.ok(text.includes(part), part);
  });

  it("finds suppression comments only on added lines", () => {
    const diff = ["--- a/x.js", "+++ b/x.js", "@@", "-const a = 1; // NOSONAR", "+const b = 1; // NOSONAR", "+// eslint-disable-next-line", "+/* @TS-IGNORE */", "+// @ts-ignore", " context noinspection", "+fine();"].join("\n");
    assert.deepEqual(findSuppressions(diff), ["const b = 1; // NOSONAR", "// eslint-disable-next-line", "/* @TS-IGNORE */", "// @ts-ignore"]);
    assert.deepEqual(findSuppressions("+++ b/NOSONAR.js\n+ok"), []);
    assert.deepEqual(findSuppressions(undefined), []);
  });

  it("parses the result JSON, also when it is the last line of other output", () => {
    assert.deepEqual(parseResult(JSON.stringify(RESULT)), { finalText: RESULT.final_text, outcome: "success", sessionId: "sess_123", usage: { input_tokens: 10 } });
    assert.equal(parseResult(`progress...\n${JSON.stringify(RESULT)}\n`).sessionId, "sess_123");
    assert.equal(parseResult("not json"), null);
    assert.equal(parseResult(""), null);
  });

  it("runs commands without a shell and reports non-zero exits instead of throwing", async () => {
    const good = await runCommand(process.execPath, ["-e", "process.stdout.write('hi; echo no')"]);
    assert.deepEqual(good, { code: 0, stdout: "hi; echo no", stderr: "" });
    const bad = await runCommand(process.execPath, ["-e", "process.exit(75)"]);
    assert.equal(bad.code, 75);
  });
});

describe("fix", () => {
  it("is the Fixer role", () => {
    assert.equal(FIXER.name, "fixer");
    assert.match(FIXER.role, /Tirion/);
  });

  it("returns idle when nothing is queued", async () => {
    const { store, logger, config } = setup();
    store.update(ISSUE.key, { status: "skipped" });
    const result = await fix({ config, store, logger, run: fakeRepo().run, runTirion: async () => assert.fail("tirion must not run") });
    assert.equal(result.outcome, "idle");
  });

  it("success: branches, runs Tirion with an argument array, tests, and saves every step", async () => {
    const { store, logger, config, readLog } = setup();
    const repo = fakeRepo();
    const tirion = fakeTirion(repo.repo, [success]);
    const result = await fix({ config, store, logger, run: repo.run, runTirion: tirion.runTirion });

    assert.equal(result.outcome, "ready");
    const issue = store.get(ISSUE.key);
    assert.equal(issue.status, "testing");
    assert.equal(issue.step, "tests_passed");
    assert.equal(issue.branch, "night-warden/ijklmnop-257d4c");
    assert.equal(issue.attempts, 1);
    assert.equal(issue.sessionId, "sess_123");
    assert.equal(issue.summary, "Removed the unused variable `layer` in lib/router.js.");

    const git = repo.gitCalls();
    assert.deepEqual(git.slice(2, 5), ["checkout master", "pull origin master", "checkout -B night-warden/ijklmnop-257d4c"]);
    assert.ok(repo.calls.every((call) => call.cwd === config.targetRepoDir));
    assert.ok(repo.calls.some((call) => call.command === "npm" && call.args.join(" ") === "test"));

    assert.equal(tirion.calls.length, 1);
    const { args } = tirion.calls[0];
    assert.ok(Array.isArray(args));
    assert.deepEqual(args.slice(0, 10), ["--cd", config.targetRepoDir, "--mode", "build", "--access", "auto", "--format", "result-json", "--timeout", "900"]);
    assert.equal(args[10], "--prompt");
    assert.equal(args[11], buildInstructions(issue));
    assert.match(readLog(), /\[fixer\] tests passed; ready for the gatekeeper/);
  });

  it("test failure: rejects with the reason, discards the changes and deletes the branch", async () => {
    const { store, logger, config } = setup();
    const repo = fakeRepo({ testsCode: 1 });
    const tirion = fakeTirion(repo.repo, [success]);
    const result = await fix({ config, store, logger, run: repo.run, runTirion: tirion.runTirion });

    assert.equal(result.outcome, "rejected");
    const issue = store.get(ISSUE.key);
    assert.equal(issue.status, "rejected");
    assert.match(issue.reason, /^tests failed \(exit 1\)/);
    assert.equal(issue.branch, null);
    assert.equal(repo.repo.dirty, false);
    assert.equal(repo.repo.branch, "master");
    assert.equal(repo.repo.branches.has("night-warden/ijklmnop-257d4c"), false);
    assert.deepEqual(repo.gitCalls().slice(-4), ["reset --hard", "clean -fd", "checkout master", "branch -D night-warden/ijklmnop-257d4c"]);
  });

  it("suppression comment: discards the change, skips the issue and never tests", async () => {
    const { store, logger, config, readLog } = setup();
    const repo = fakeRepo();
    const run = async (command, args, options) => {
      if (command === "git" && args[0] === "diff") return ok("+++ b/lib/router.js\n+const layer = 1; // NOSONAR\n");
      return repo.run(command, args, options);
    };
    const tirion = fakeTirion(repo.repo, [success]);
    const result = await fix({ config, store, logger, run, runTirion: tirion.runTirion });

    assert.equal(result.outcome, "skipped");
    const issue = store.get(ISSUE.key);
    assert.equal(issue.status, "skipped");
    assert.equal(issue.reason, "suppression comment instead of a fix");
    assert.equal(issue.branch, null);
    assert.equal(repo.repo.dirty, false);
    assert.equal(repo.repo.branch, "master");
    assert.equal(repo.repo.branches.has("night-warden/ijklmnop-257d4c"), false);
    assert.equal(repo.calls.some((call) => call.command === "npm"), false);
    assert.match(readLog(), /WARN {2}\[fixer\] suppression comment/);
  });

  it("empty diff: rejects without running the tests", async () => {
    const { store, logger, config } = setup();
    const repo = fakeRepo();
    const tirion = fakeTirion(repo.repo, [{ stdout: JSON.stringify(RESULT) }]);
    const result = await fix({ config, store, logger, run: repo.run, runTirion: tirion.runTirion });

    assert.equal(result.outcome, "rejected");
    assert.match(store.get(ISSUE.key).reason, /empty diff/);
    assert.equal(repo.calls.some((call) => call.command === "npm"), false);
    assert.equal(repo.repo.branches.has("night-warden/ijklmnop-257d4c"), false);
  });

  it("rate limit: logs RATE_LIMITED, re-queues without counting the attempt and asks for a 30 minute wait", async () => {
    const { store, logger, config, readLog } = setup();
    const repo = fakeRepo();
    const tirion = fakeTirion(repo.repo, [{ code: 1, stderr: "Error: usage limit reached, try again later" }, success]);
    const first = await fix({ config, store, logger, run: repo.run, runTirion: tirion.runTirion });

    assert.equal(first.outcome, "rate_limited");
    assert.equal(first.waitMs, RATE_LIMIT_WAIT_MS);
    assert.equal(RATE_LIMIT_WAIT_MS, 30 * 60 * 1000);
    const issue = store.get(ISSUE.key);
    assert.equal(issue.status, "queued");
    assert.equal(issue.attempts, 0);
    assert.equal(issue.branch, null);
    assert.equal(repo.repo.branches.has("night-warden/ijklmnop-257d4c"), false);
    assert.match(readLog(), /WARN {2}\[fixer\] RATE_LIMITED/);

    // Rate limits never use up attempts: many in a row still leave the issue queued.
    for (let i = 0; i < 3; i += 1) {
      const again = await fix({ config, store, logger, run: repo.run, runTirion: fakeTirion(repo.repo, [{ code: 0, stdout: "Rate limit exceeded" }]).runTirion });
      assert.equal(again.outcome, "rate_limited");
    }
    assert.equal(store.get(ISSUE.key).attempts, 0);
    assert.equal((await fix({ config, store, logger, run: repo.run, runTirion: tirion.runTirion })).outcome, "ready");
  });

  it("exit code 75: re-queues for a later retry without counting the attempt", async () => {
    const { store, logger, config } = setup();
    const repo = fakeRepo();
    const result = await fix({ config, store, logger, run: repo.run, runTirion: fakeTirion(repo.repo, [{ code: 75, stderr: "connection lost" }]).runTirion });
    assert.equal(result.outcome, "retry_later");
    assert.equal(store.get(ISSUE.key).status, "queued");
    assert.equal(store.get(ISSUE.key).attempts, 0);
  });

  it("rejects after two real failed attempts", async () => {
    const { store, logger, config } = setup();
    const repo = fakeRepo();
    const tirion = fakeTirion(repo.repo, [{ code: 1, stderr: "boom" }]);
    const first = await fix({ config, store, logger, run: repo.run, runTirion: tirion.runTirion });
    assert.equal(first.outcome, "requeued");
    assert.equal(store.get(ISSUE.key).attempts, 1);
    const second = await fix({ config, store, logger, run: repo.run, runTirion: tirion.runTirion });
    assert.equal(second.outcome, "rejected");
    assert.equal(store.get(ISSUE.key).status, "rejected");
    assert.match(store.get(ISSUE.key).reason, /tirion failed \(exit 1, no result JSON\): boom/);
    assert.equal(tirion.calls.length, 2);
  });

  it("resume after a crash once Tirion finished: re-runs only the tests", async () => {
    const { file, store, logger, config } = setup();
    const repo = fakeRepo();
    const tirion = fakeTirion(repo.repo, [success]);
    const crashingRun = async (command, args, options) => {
      if (command === "npm") throw new Error("simulated crash");
      return repo.run(command, args, options);
    };
    await assert.rejects(fix({ config, store, logger, run: crashingRun, runTirion: tirion.runTirion }), /simulated crash/);
    assert.equal(store.get(ISSUE.key).step, "fixed");

    // A new process reads the state back from disk.
    const restarted = new StateStore({ file, now: steppingClock("2026-12-20T02:00:00.000Z") });
    assert.equal(restarted.get(ISSUE.key).sessionId, "sess_123");
    repo.calls.length = 0;
    const result = await fix({ config, store: restarted, logger, run: repo.run, runTirion: async () => assert.fail("tirion must not run again") });

    assert.equal(result.outcome, "ready");
    assert.equal(tirion.calls.length, 1);
    assert.deepEqual(repo.gitCalls(), ["status --porcelain"]);
    assert.deepEqual(repo.calls.filter((call) => call.command === "npm").map((call) => call.args), [["test"]]);
    assert.equal(restarted.get(ISSUE.key).attempts, 1);
  });

  it("resume after a crash while Tirion ran: runs it again on the same branch as the same attempt", async () => {
    const { file, store, logger, config } = setup();
    const repo = fakeRepo();
    await assert.rejects(fix({ config, store, logger, run: repo.run, runTirion: async () => { throw new Error("simulated crash"); } }), /simulated crash/);
    assert.equal(store.get(ISSUE.key).step, "tirion");

    const restarted = new StateStore({ file });
    repo.calls.length = 0;
    const tirion = fakeTirion(repo.repo, [success]);
    const result = await fix({ config, store: restarted, logger, run: repo.run, runTirion: tirion.runTirion });
    assert.equal(result.outcome, "ready");
    assert.equal(tirion.calls.length, 1);
    assert.equal(restarted.get(ISSUE.key).attempts, 1);
    assert.equal(repo.gitCalls().includes("pull origin master"), false);
    assert.ok(repo.gitCalls().includes("checkout night-warden/ijklmnop-257d4c"));
  });

  it("keeps the branch an issue already has saved when it starts again", async () => {
    const { store, logger, config } = setup();
    store.update(ISSUE.key, { branch: "night-warden/AZx1-abcdefg" });
    const repo = fakeRepo();
    const result = await fix({ config, store, logger, run: repo.run, runTirion: fakeTirion(repo.repo, [success]).runTirion });
    assert.equal(result.outcome, "ready");
    assert.equal(store.get(ISSUE.key).branch, "night-warden/AZx1-abcdefg");
    assert.ok(repo.gitCalls().includes("checkout -B night-warden/AZx1-abcdefg"));
  });

  it("pause during Tirion: ShiftPaused, the issue stays at step tirion and resumes there", async () => {
    const { file, store, logger, config } = setup();
    const repo = fakeRepo();
    const controller = new AbortController();
    const runTirion = async (args, options) => {
      assert.equal(options.signal, controller.signal);
      controller.abort();
      return { code: 1, stdout: "", stderr: "terminated" };
    };
    await assert.rejects(fix({ config, store, logger, run: repo.run, runTirion, signal: controller.signal }), ShiftPaused);
    const paused = new StateStore({ file }).get(ISSUE.key);
    assert.equal(paused.status, "fixing");
    assert.equal(paused.step, "tirion");
    assert.equal(paused.attempts, 1);

    const tirion = fakeTirion(repo.repo, [success]);
    const result = await fix({ config, store: new StateStore({ file }), logger, run: repo.run, runTirion: tirion.runTirion });
    assert.equal(result.outcome, "ready");
    assert.equal(tirion.calls.length, 1);
    assert.equal(store.get(ISSUE.key).attempts, 1);
  });

  it("pause during npm test: ShiftPaused, never rejected, the tests run again on resume", async () => {
    const { file, store, logger, config } = setup();
    const repo = fakeRepo();
    const controller = new AbortController();
    const run = async (command, args, options) => {
      if (command === "npm") {
        assert.equal(options.signal, controller.signal);
        controller.abort();
        return { code: 1, stdout: "", stderr: "killed" };
      }
      return repo.run(command, args, options);
    };
    await assert.rejects(fix({ config, store, logger, run, runTirion: fakeTirion(repo.repo, [success]).runTirion, signal: controller.signal }), ShiftPaused);
    const paused = new StateStore({ file }).get(ISSUE.key);
    assert.equal(paused.status, "testing");
    assert.equal(paused.step, "fixed");

    const tirion = fakeTirion(repo.repo, [success]);
    const result = await fix({ config, store: new StateStore({ file }), logger, run: repo.run, runTirion: tirion.runTirion });
    assert.equal(result.outcome, "ready");
    assert.equal(tirion.calls.length, 0);
  });
});
