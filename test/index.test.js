import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { tempDir } from "./helpers.js";

const ENTRY = fileURLToPath(new URL("../src/index.js", import.meta.url));

describe("entry point", () => {
  it("exits 1 with the config problems and without the token when the config is invalid", () => {
    const cwd = tempDir();
    const run = spawnSync(process.execPath, [ENTRY], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, SONAR_TOKEN: "do-not-print-me", RUN_HOURS: "x" } });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /TARGET_REPO_DIR is required/);
    assert.equal(run.stderr.includes("do-not-print-me"), false);
  });
});
