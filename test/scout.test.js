import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  MAX_NOTES_PER_SCAN,
  SCOUT,
  assessIssue,
  claudeCodeProvider,
  createNoteWriter,
  fetchIssues,
  scout,
  testFinder,
  toIssue
} from "../src/agents/scout.js";
import { createLogger } from "../src/lib/log.js";
import { StateStore } from "../src/lib/state.js";
import { steppingClock, tempDir } from "./helpers.js";

const PROJECT = "team-graveyard_express";
const SONAR = { host: "https://sonar.example", projectKey: PROJECT, org: "o" };
Object.defineProperty(SONAR, "token", { value: "sqp_secret_token_value_123456", enumerable: false });

function raw(key, { rule = "javascript:S1481", severity = "MINOR", message = "Remove this unused variable.", file = "lib/router.js", line = 10, ...rest } = {}) {
  return { key, rule, severity, message, component: file === null ? PROJECT : `${PROJECT}:${file}`, line, tags: [], flows: [], ...rest };
}

/** A fetch mock serving `issues` in pages of `ps`, recording each requested URL and its headers. */
function fakeSonar(issues) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: new URL(url), headers: init.headers });
    const params = new URL(url).searchParams;
    const ps = Number(params.get("ps"));
    const p = Number(params.get("p"));
    const page = issues.slice((p - 1) * ps, p * ps);
    return { ok: true, status: 200, json: async () => ({ paging: { pageIndex: p, pageSize: ps, total: issues.length }, issues: page }) };
  };
  return { fetch, calls };
}

function setup() {
  const dir = tempDir();
  const store = new StateStore({ file: join(dir, "state", "progress.json"), now: steppingClock() });
  const logger = createLogger({ dir: join(dir, "runs"), agent: "night-shift", secrets: [SONAR.token], now: steppingClock() });
  const config = { sonar: SONAR, omegaBackend: "claude-code", targetRepoDir: dir };
  const readLog = () => readFileSync(join(dir, "runs", "night-2026-12-20.log"), "utf8");
  return { dir, store, logger, config, readLog };
}

const noModel = async () => "Model note.";

describe("fetchIssues", () => {
  it("pages through every result with the bearer token and the issue filters", async () => {
    const issues = Array.from({ length: 250 }, (_, i) => raw(`AX-${i}`));
    const sonar = fakeSonar(issues);
    const fetched = await fetchIssues({ sonar: SONAR, fetch: sonar.fetch });
    assert.equal(fetched.length, 250);
    assert.deepEqual(sonar.calls.map((call) => call.url.searchParams.get("p")), ["1", "2", "3"]);
    const first = sonar.calls[0];
    assert.equal(first.url.origin + first.url.pathname, "https://sonar.example/api/issues/search");
    assert.equal(first.url.searchParams.get("componentKeys"), PROJECT);
    assert.equal(first.url.searchParams.get("resolved"), "false");
    assert.equal(first.url.searchParams.get("types"), "CODE_SMELL,BUG");
    assert.equal(first.url.searchParams.get("ps"), "100");
    assert.equal(first.headers.Authorization, `Bearer ${SONAR.token}`);
  });

  it("stops after one request when everything fits on a page, and on an exact multiple", async () => {
    const small = fakeSonar([raw("A")]);
    await fetchIssues({ sonar: SONAR, fetch: small.fetch });
    assert.equal(small.calls.length, 1);
    const exact = fakeSonar(Array.from({ length: 200 }, (_, i) => raw(`AX-${i}`)));
    assert.equal((await fetchIssues({ sonar: SONAR, fetch: exact.fetch })).length, 200);
    assert.equal(exact.calls.length, 2);
  });

  it("fails with the HTTP status and without the token", async () => {
    const fetch = async () => ({ ok: false, status: 401, text: async () => "Unauthorized" });
    await assert.rejects(fetchIssues({ sonar: SONAR, fetch }), (error) => /page 1: 401 Unauthorized/.test(error.message) && !error.message.includes(SONAR.token));
  });
});

describe("toIssue and assessIssue", () => {
  it("keeps the issue fields and strips the project key from the component", () => {
    assert.deepEqual(toIssue(raw("AX-1", { line: 3 }), PROJECT), {
      key: "AX-1",
      rule: "javascript:S1481",
      severity: "MINOR",
      message: "Remove this unused variable.",
      file: "lib/router.js",
      line: 3
    });
    assert.equal(toIssue(raw("AX-2", { file: null }), PROJECT).file, null);
  });

  it("skips project-level, multi-file, security-sensitive and critical issues with a reason", () => {
    const judge = (r) => assessIssue(r, toIssue(r, PROJECT));
    assert.match(judge(raw("A", { file: null })).reason, /not tied to a single file/);
    const flows = [{ locations: [{ component: `${PROJECT}:lib/other.js` }] }];
    assert.match(judge(raw("B", { flows })).reason, /more than one file/);
    assert.match(judge(raw("C", { tags: ["cwe"] })).reason, /security-sensitive rule/);
    assert.match(judge(raw("D", { file: "lib/auth/session.js" })).reason, /security-sensitive file/);
    assert.match(judge(raw("E", { severity: "CRITICAL" })).reason, /CRITICAL severity/);
    assert.equal(judge(raw("F")).skip, undefined);
  });

  it("finds tests that name the source file", () => {
    const { dir } = setup();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test", "app.router.js"), "require('../lib/router')");
    const hasTests = testFinder(dir);
    assert.equal(hasTests("lib/router.js"), true);
    assert.equal(hasTests("lib/view.js"), false);
    assert.equal(hasTests(null), false);
  });
});

describe("scout", () => {
  it("describes its role", () => {
    assert.ok(SCOUT.role.length > 0);
  });

  it("ranks small, local, tested lib issues first and public-API ones last", async () => {
    const { store, logger, config, readLog } = setup();
    const issues = [
      raw("API", { rule: "javascript:S1172", message: "Remove the unused function parameter \"next\"." }),
      raw("PLAIN", { rule: "javascript:S6551", message: "Refactor this expression to avoid default Object stringification.", file: "lib/view.js" }),
      raw("EXAMPLE", { file: "examples/app.js" }),
      raw("BEST", { file: "lib/router.js" }),
      raw("UNTESTED", { file: "lib/view.js", rule: "javascript:S3353", message: "Make this variable const." }),
      raw("SECURE", { tags: ["owasp-a3", "security"] })
    ];
    const { fetch } = fakeSonar(issues);
    const hasTests = (file) => file === "lib/router.js";
    const result = await scout({ config, store, logger, fetch, writeNote: noModel, hasTests });

    assert.deepEqual(result.queued, ["BEST", "UNTESTED", "EXAMPLE", "PLAIN", "API"]);
    assert.deepEqual(result.skipped, ["SECURE"]);
    assert.deepEqual(store.list({ status: "queued" }).map((issue) => issue.key), ["BEST", "UNTESTED", "EXAMPLE", "PLAIN", "API"]);
    const secure = store.get("SECURE");
    assert.equal(secure.status, "skipped");
    assert.match(secure.reason, /security-sensitive/);
    assert.equal(store.get("BEST").reason, "Model note.");
    assert.equal(store.get("BEST").file, "lib/router.js");

    const log = readLog();
    assert.match(log, /\[scout\] queued .*"key":"BEST".*"position":1/);
    assert.match(log, /\[scout\] skipped .*"key":"SECURE".*security-sensitive/);
    assert.equal(log.includes(SONAR.token), false);
  });

  it("skips issues already in the progress store, whatever their status", async () => {
    const { store, logger, config, readLog } = setup();
    store.addIssue({ key: "OLD-1", rule: "javascript:S1481" });
    store.addIssue({ key: "OLD-2", rule: "javascript:S1481" });
    store.update("OLD-2", { status: "merged" });
    store.addIssue({ key: "OLD-3", rule: "javascript:S1481" });
    store.update("OLD-3", { status: "rejected", reason: "tests failed" });
    const { fetch } = fakeSonar([raw("OLD-1"), raw("OLD-2"), raw("OLD-3"), raw("NEW-1")]);
    let notes = 0;
    const writeNote = async () => {
      notes += 1;
      return "Model note.";
    };
    const result = await scout({ config, store, logger, fetch, writeNote, hasTests: () => false });

    assert.deepEqual(result.known, ["OLD-1", "OLD-2", "OLD-3"]);
    assert.deepEqual(result.queued, ["NEW-1"]);
    assert.equal(notes, 1);
    assert.equal(store.get("OLD-2").status, "merged");
    assert.equal(store.get("OLD-3").reason, "tests failed");
    assert.match(readLog(), /skipped: already in the progress store .*"key":"OLD-2","status":"merged"/);
  });

  it(`asks the model for at most ${MAX_NOTES_PER_SCAN} notes per scan`, async () => {
    const { store, logger, config } = setup();
    const { fetch } = fakeSonar(Array.from({ length: 13 }, (_, i) => raw(`AX-${i}`)));
    const asked = [];
    const writeNote = async (issue) => {
      asked.push(issue.key);
      return `Safe: ${issue.key}.`;
    };
    const result = await scout({ config, store, logger, fetch, writeNote, hasTests: () => false });
    assert.equal(asked.length, MAX_NOTES_PER_SCAN);
    assert.equal(result.modelNotes, MAX_NOTES_PER_SCAN);
    assert.equal(store.get("AX-0").reason, "Safe: AX-0.");
    assert.match(store.get("AX-12").reason, /^Rule-based: /);
  });

  it("falls back to rule-based ranking when the model fails, and logs it", async () => {
    const { store, logger, config, readLog } = setup();
    const { fetch } = fakeSonar([raw("B", { file: "examples/b.js" }), raw("A")]);
    let calls = 0;
    const writeNote = async () => {
      calls += 1;
      throw new Error("backend unavailable");
    };
    const result = await scout({ config, store, logger, fetch, writeNote, hasTests: () => false });
    assert.equal(calls, 1);
    assert.equal(result.fallback, true);
    assert.equal(result.modelNotes, 0);
    assert.deepEqual(result.queued, ["A", "B"]);
    assert.match(store.get("A").reason, /^Rule-based: small, local rule \(unused local variable\), MINOR severity, in lib\/\.$/);
    assert.match(readLog(), /WARN {2}\[scout\] model note failed; falling back to rule-based ranking .*backend unavailable/);
  });

  it("falls back when the model times out, and aborts the call", async () => {
    const { store, logger, config, readLog } = setup();
    const { fetch } = fakeSonar([raw("A"), raw("B")]);
    let aborted = false;
    const writeNote = (_issue, { signal }) =>
      new Promise(() => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
      });
    const result = await scout({ config, store, logger, fetch, writeNote, hasTests: () => false, noteTimeoutMs: 20 });
    assert.equal(result.fallback, true);
    assert.equal(aborted, true);
    assert.deepEqual(result.queued, ["A", "B"]);
    assert.match(readLog(), /falling back .*timed out after 20 ms/);
  });
});

describe("the Omega note writer", () => {
  const issue = toIssue(raw("AX-1"), PROJECT);

  it("runs the Scout agent on the given provider and returns one line", async () => {
    const seen = [];
    const provider = {
      id: "fake",
      supports: ["text"],
      async generate(request) {
        seen.push(request);
        return { content: "  Removing an unused variable\nchanges no behaviour. " };
      }
    };
    const note = await createNoteWriter({ providers: [provider] })(issue);
    assert.equal(note, "Removing an unused variable changes no behaviour.");
    assert.match(JSON.stringify(seen[0].messages), /javascript:S1481.*lib\/router\.js:10/);
  });

  it("rejects an empty answer, so the scout falls back", async () => {
    const provider = { id: "fake", supports: ["text"], generate: async () => ({ content: "   " }) };
    await assert.rejects(createNoteWriter({ providers: [provider] })(issue), /empty note|no user-visible content/);
  });

  it("sends the prompt to the claude CLI for the claude-code backend", async () => {
    const runs = [];
    const run = (command, args, options, callback) => {
      runs.push({ command, args });
      callback(null, "It is safe.\n");
    };
    const provider = claudeCodeProvider({ run });
    assert.equal(provider.id, "claude-code");
    const answer = await provider.generate({ messages: [{ role: "user", content: "hello" }] });
    assert.equal(answer.content, "It is safe.");
    assert.equal(runs[0].command, "claude");
    assert.deepEqual(runs[0].args, ["-p", "USER:\nhello", "--output-format", "text"]);
  });

  it("reports a failing claude CLI", async () => {
    const run = (_c, _a, _o, callback) => callback(new Error("not found"));
    await assert.rejects(claudeCodeProvider({ run }).generate({ messages: [] }), /claude failed: not found/);
  });
});
