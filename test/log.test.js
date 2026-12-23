import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_LOG_DIR, REDACTED, createLogger, formatLine, logPaths, maskText, scrub } from "../src/lib/log.js";
import { steppingClock, tempDir } from "./helpers.js";

const readLines = (file) => readFileSync(file, "utf8").trimEnd().split("\n");
const readEvents = (file) => readLines(file).map((line) => JSON.parse(line));

describe("logPaths", () => {
  it("names both files after the UTC day", () => {
    assert.deepEqual(logPaths("runs", new Date("2026-12-20T23:59:59.000Z")), {
      text: join("runs", "night-2026-12-20.log"),
      jsonl: join("runs", "night-2026-12-20.jsonl")
    });
    assert.equal(DEFAULT_LOG_DIR, "runs");
  });
});

describe("formatLine", () => {
  it("writes time, level, agent, message and data on one line", () => {
    const line = formatLine({ ts: "2026-12-20T01:00:00.000Z", level: "warn", agent: "fixer", message: "tests failed\nretrying", data: { attempt: 2 } });
    assert.equal(line, '2026-12-20T01:00:00.000Z WARN  [fixer] tests failed \\n retrying {"attempt":2}\n');
  });

  it("leaves data out when there is none", () => {
    assert.equal(formatLine({ ts: "t", level: "info", agent: "scout", message: "hi" }), "t INFO  [scout] hi\n");
  });
});

describe("maskText", () => {
  it("masks the given secrets wherever they appear", () => {
    assert.equal(maskText("a s3cret b s3cret", ["s3cret"]), `a ${REDACTED} b ${REDACTED}`);
  });

  it("masks well-known token formats without being told", () => {
    const tokens = [
      `ghp_${"a".repeat(36)}`,
      `github_pat_${"b".repeat(40)}`,
      `squ_${"c".repeat(40)}`,
      `sk-${"d".repeat(30)}`,
      "Bearer abc.def-ghi=="
    ];
    for (const token of tokens) assert.equal(maskText(`x ${token} y`), `x ${REDACTED} y`, token);
  });

  it("leaves ordinary text alone", () => {
    assert.equal(maskText("fixed javascript:S1481 in lib/router.js"), "fixed javascript:S1481 in lib/router.js");
  });
});

describe("scrub", () => {
  it("redacts values under secret-looking keys at any depth", () => {
    const scrubbed = scrub({ SONAR_TOKEN: "x", nested: [{ githubToken: "y", apiKey: "z", password: "p" }], inputTokens: 12 });
    assert.deepEqual(scrubbed, { SONAR_TOKEN: REDACTED, nested: [{ githubToken: REDACTED, apiKey: REDACTED, password: REDACTED }], inputTokens: 12 });
  });

  it("turns errors and dates into plain JSON values", () => {
    assert.deepEqual(scrub(new TypeError("bad token tok-123"), ["tok-123"]), { name: "TypeError", message: `bad token ${REDACTED}` });
    assert.equal(scrub(new Date("2026-12-20T00:00:00.000Z")), "2026-12-20T00:00:00.000Z");
  });

  it("passes other primitives through", () => {
    for (const value of [null, undefined, 3, true]) assert.equal(scrub(value), value);
  });
});

describe("createLogger", () => {
  it("appends one line to each file per event", () => {
    const dir = join(tempDir(), "runs");
    const logger = createLogger({ dir, agent: "scout", now: steppingClock() });
    const first = logger.info("found issues", { count: 3 });
    logger.error("sonar unreachable");
    const { text, jsonl } = logger.paths();
    assert.equal(text, join(dir, "night-2026-12-20.log"));
    assert.deepEqual(readLines(text), [
      '2026-12-20T01:00:00.000Z INFO  [scout] found issues {"count":3}',
      "2026-12-20T01:00:01.000Z ERROR [scout] sonar unreachable"
    ]);
    assert.deepEqual(readEvents(jsonl), [first, { ts: "2026-12-20T01:00:01.000Z", level: "error", agent: "scout", message: "sonar unreachable" }]);
  });

  it("never overwrites earlier events", () => {
    const dir = tempDir();
    createLogger({ dir, now: steppingClock() }).info("first run");
    createLogger({ dir, now: steppingClock("2026-12-20T03:00:00.000Z") }).warn("second run");
    const events = readEvents(join(dir, "night-2026-12-20.jsonl"));
    assert.deepEqual(events.map((e) => [e.agent, e.level, e.message]), [["night-warden", "info", "first run"], ["night-warden", "warn", "second run"]]);
  });

  it("logs for other agents into the same files", () => {
    const dir = tempDir();
    const root = createLogger({ dir, agent: "night-shift", now: steppingClock() });
    const fixer = root.child("fixer");
    fixer.debug("branch created");
    assert.equal(fixer.agent, "fixer");
    assert.match(readFileSync(join(dir, "night-2026-12-20.log"), "utf8"), /DEBUG \[fixer\] branch created/);
  });

  it("never writes the secrets it was given", () => {
    const dir = tempDir();
    const token = "squ_not-a-pattern-match";
    const logger = createLogger({ dir, secrets: [token, "", undefined, "ab"], now: steppingClock() });
    logger.warn(`request failed with ${token}`, { url: `https://sonarcloud.io?t=${token}`, headers: { authorization: "Basic xyz" }, note: "ab stays" });
    const both = readFileSync(join(dir, "night-2026-12-20.log"), "utf8") + readFileSync(join(dir, "night-2026-12-20.jsonl"), "utf8");
    assert.equal(both.includes(token), false);
    assert.equal(both.includes("Basic xyz"), false);
    assert.ok(both.includes("ab stays"), "secrets shorter than 4 characters are not masked");
  });

  it("starts a new pair of files on a new UTC day", () => {
    const dir = tempDir();
    const logger = createLogger({ dir, now: steppingClock("2026-12-20T23:59:59.000Z") });
    logger.info("before midnight");
    logger.info("after midnight");
    assert.ok(existsSync(join(dir, "night-2026-12-20.log")));
    assert.deepEqual(readEvents(join(dir, "night-2026-12-21.jsonl")).map((e) => e.message), ["after midnight"]);
  });
});
