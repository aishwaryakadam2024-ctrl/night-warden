/**
 * A fake world for the fix-issue workflow tests: fake git/gh/npm, fake Tirion, fake SonarQube and a
 * fake model provider. Every call is appended to `<dir>/calls.jsonl`, so a test can read the calls of
 * a child process that crashed (test/fixtures/crash-child.mjs) as well as its own.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../src/lib/log.js";
import { StateStore } from "../src/lib/state.js";
import { createFixIssueEngine } from "../src/workflow/fix-issue.js";
import { steppingClock } from "./helpers.js";

process.env.OMEGA_STORE_ENCRYPTION = "off";

export const ISSUE = { key: "AaKZCNPB1XJZqrjEDi5-fix1", rule: "javascript:S1481", severity: "MINOR", message: "Remove this unused variable.", file: "lib/router.js", line: 42 };
export const TIRION_RESULT = { final_text: "Removed the unused variable `layer`.", outcome: "success", session_id: "sess_1" };
const STAT = " lib/router.js | 1 -\n 1 file changed, 1 deletion(-)\n";
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });

/**
 * Options: `testsCode` (npm test exit), `gate` (statuses SonarQube answers in turn, the last repeats),
 * `mergeCode`, `diffText`, `failPush` (times `git push` fails), `tirion(n, options)`, `model`
 * ("ok" | "fail" | "slow" | "empty"), `crashAt` ("gate": the process exits when the gate is first polled).
 */
export function createWorld({
  dir, testsCode = 0, gate = [{ status: "OK" }], mergeCode = 0, diffText = "-  const layer = 1;\n", failPush = 0,
  tirion = async () => ({ code: 0, stdout: JSON.stringify(TIRION_RESULT), stderr: "" }), model = "ok", crashAt = null, reviewTimeoutMs = 2000
}) {
  const callsFile = join(dir, "calls.jsonl");
  const note = (tool, ...args) => appendFileSync(callsFile, `${JSON.stringify([tool, ...args])}\n`);
  const calls = () => (existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  const count = (...prefix) => calls().filter((call) => prefix.every((part, i) => call[i] === part)).length;

  const clock = steppingClock();
  const store = new StateStore({ file: join(dir, "progress.json"), now: clock });
  const logger = createLogger({ dir: join(dir, "runs"), agent: "night-shift", now: clock });
  const config = {
    targetRepoDir: join(dir, "repo"), targetGithubRepo: "team-graveyard/express", targetBaseBranch: "master", omegaBackend: "fake",
    nightEngine: "omega", sonar: { host: "https://sonar.test", projectKey: "k", org: "o", token: "t" }, tirionTimeoutSeconds: 900, maxFixesPerNight: 1, runHours: 7
  };

  let pushFailures = failPush;
  const run = async (command, args) => {
    note(command, ...args);
    if (command === "npm") return testsCode === 0 ? ok("pass") : { code: testsCode, stdout: "1 failing", stderr: "" };
    if (command === "git" && args[0] === "status") return ok(" M lib/router.js\n");
    if (command === "git" && args[0] === "diff") return ok(args.includes("--stat") ? STAT : diffText);
    if (command === "git" && args[0] === "push" && pushFailures > 0) {
      pushFailures -= 1;
      return { code: 1, stdout: "", stderr: "remote hung up" };
    }
    if (command === "gh" && args[1] === "list") return ok("[]");
    if (command === "gh" && args[1] === "create") return ok("https://github.com/team-graveyard/express/pull/7\n");
    if (command === "gh" && args[1] === "merge") return { code: mergeCode, stdout: "", stderr: mergeCode ? "not mergeable" : "" };
    if (command === "gh" && args[1] === "view") return ok('{"state":"OPEN"}');
    return ok();
  };

  let tirionCalls = 0;
  const runTirion = async (args, options) => {
    tirionCalls += 1;
    note("tirion", tirionCalls);
    return tirion(tirionCalls, options);
  };

  let polls = 0;
  const fetch = async () => {
    note("sonar", "gate");
    if (crashAt === "gate") process.exit(137);
    const next = gate[Math.min(polls, gate.length - 1)];
    polls += 1;
    return { ok: true, status: 200, json: async () => ({ projectStatus: next }) };
  };

  const provider = {
    id: "fake",
    supports: ["text"],
    async generate(request) {
      note("model", JSON.stringify(request.messages).length);
      if (model === "fail") throw new Error("model backend unavailable");
      if (model === "slow") await new Promise((resolve) => setTimeout(resolve, 1500));
      return { content: model === "empty" ? "  " : "The change removes one unused variable and nothing else. Looks right." };
    }
  };

  return {
    dir, store, logger, config, run, runTirion, fetch, provider, calls, count,
    addIssue: () => store.addIssue(ISSUE),
    readLog: () => readFileSync(join(dir, "runs", "night-2026-12-20.log"), "utf8"),
    engine: (options = {}) =>
      createFixIssueEngine({
        config, store, logger, run, runTirion, fetch, providers: [provider], reviewTimeoutMs,
        sleep: async () => {}, pollIntervalMs: 1000, timeoutMs: 3000, runsFile: join(dir, "omega-runs.json"), ...options
      })
  };
}
