import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { describe, it } from "node:test";
import { ConfigError, DEFAULTS, REQUIRED, loadConfig, readSettings, validateSettings } from "../src/lib/config.js";
import { tempDir } from "./helpers.js";

const TOKEN = "sonar-token-for-tests-only";
const VALID = Object.freeze({
  TARGET_REPO_DIR: "/work/express",
  TARGET_GITHUB_REPO: "team-graveyard/express",
  TARGET_BASE_BRANCH: "master",
  SONAR_TOKEN: TOKEN,
  SONAR_PROJECT_KEY: "team-graveyard_express",
  SONAR_ORG: "team-graveyard"
});

const NO_FILE = join("/nonexistent", ".env");
const load = (env, options = {}) => loadConfig({ envPath: NO_FILE, env, baseDir: "/base", ...options });

function problemsOf(env) {
  try {
    load(env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  assert.fail("expected a ConfigError");
}

describe("readSettings", () => {
  it("merges defaults, .env and the environment, the environment winning", () => {
    const envPath = join(tempDir(), ".env");
    writeFileSync(envPath, "TARGET_BASE_BRANCH=from-file\nSONAR_ORG=file-org\nRUN_HOURS=5\n");
    const settings = readSettings({ envPath, env: { SONAR_ORG: "env-org" } });
    assert.equal(settings.TARGET_BASE_BRANCH, "from-file");
    assert.equal(settings.SONAR_ORG, "env-org");
    assert.equal(settings.RUN_HOURS, "5");
    assert.equal(settings.SONAR_HOST, DEFAULTS.SONAR_HOST);
  });

  it("does not touch process.env", () => {
    const envPath = join(tempDir(), ".env");
    writeFileSync(envPath, "NIGHT_WARDEN_TEST_ONLY=1\n");
    readSettings({ envPath, env: {} });
    assert.equal(process.env.NIGHT_WARDEN_TEST_ONLY, undefined);
  });

  it("ignores blank values and trims the rest", () => {
    const settings = readSettings({ envPath: NO_FILE, env: { OMEGA_BACKEND: "  ", SONAR_ORG: " org " } });
    assert.equal(settings.OMEGA_BACKEND, "claude-code");
    assert.equal(settings.SONAR_ORG, "org");
  });
});

describe("validateSettings", () => {
  it("accepts valid settings", () => {
    assert.deepEqual(validateSettings({ ...DEFAULTS, ...VALID }), []);
  });

  it("reports every missing required setting", () => {
    assert.deepEqual(validateSettings({ ...DEFAULTS }), REQUIRED.map((name) => `${name} is required`));
  });
});

describe("loadConfig", () => {
  it("builds the config with defaults", () => {
    const config = load(VALID);
    assert.deepEqual(JSON.parse(JSON.stringify(config)), {
      targetRepoDir: "/work/express",
      targetGithubRepo: "team-graveyard/express",
      targetBaseBranch: "master",
      sonar: { projectKey: "team-graveyard_express", org: "team-graveyard", host: "https://sonarcloud.io" },
      omegaBackend: "claude-code",
      nightEngine: "omega",
      maxFixesPerNight: 20,
      runHours: 7,
      tirionTimeoutSeconds: 900
    });
    assert.equal(config.sonar.token, TOKEN);
  });

  it("reads overrides and resolves a relative repo dir", () => {
    const config = load({
      ...VALID,
      TARGET_REPO_DIR: "../express",
      SONAR_HOST: "https://sonar.example.com/",
      OMEGA_BACKEND: "anthropic",
      MAX_FIXES_PER_NIGHT: "3",
      RUN_HOURS: "0.5",
      TIRION_TIMEOUT_SECONDS: "60"
    });
    assert.equal(config.targetRepoDir, "/express");
    assert.equal(config.sonar.host, "https://sonar.example.com");
    assert.equal(config.omegaBackend, "anthropic");
    assert.equal(config.maxFixesPerNight, 3);
    assert.equal(config.runHours, 0.5);
    assert.equal(config.tirionTimeoutSeconds, 60);
  });

  it("loads settings from a .env file", () => {
    const envPath = join(tempDir(), ".env");
    writeFileSync(envPath, Object.entries(VALID).map(([key, value]) => `${key}=${value}`).join("\n"));
    assert.equal(loadConfig({ envPath, env: {} }).sonar.org, "team-graveyard");
  });

  it("is frozen", () => {
    const config = load(VALID);
    assert.ok(Object.isFrozen(config));
    assert.ok(Object.isFrozen(config.sonar));
  });

  it("never shows the Sonar token when printed or serialised", () => {
    const config = load(VALID);
    assert.equal(JSON.stringify(config).includes(TOKEN), false);
    assert.equal(inspect(config, { depth: 5 }).includes(TOKEN), false);
    assert.deepEqual(Object.keys(config.sonar), ["projectKey", "org", "host"]);
  });

  it("names every problem in one error", () => {
    const withoutToken = { ...VALID };
    delete withoutToken.SONAR_TOKEN;
    const problems = problemsOf({
      ...withoutToken,
      TARGET_GITHUB_REPO: "https://github.com/x/y",
      SONAR_HOST: "ftp://sonar",
      MAX_FIXES_PER_NIGHT: "2.5",
      RUN_HOURS: "-1",
      TIRION_TIMEOUT_SECONDS: "soon"
    });
    assert.deepEqual(problems, [
      "SONAR_TOKEN is required",
      'TARGET_GITHUB_REPO must look like owner/repo, got "https://github.com/x/y"',
      'SONAR_HOST must be an http(s) URL, got "ftp://sonar"',
      'MAX_FIXES_PER_NIGHT must be a positive integer, got "2.5"',
      'RUN_HOURS must be a positive number, got "-1"',
      'TIRION_TIMEOUT_SECONDS must be a positive integer, got "soon"'
    ]);
  });

  it("accepts NIGHT_ENGINE=classic and rejects an unknown engine", () => {
    assert.equal(load({ ...VALID, NIGHT_ENGINE: "classic" }).nightEngine, "classic");
    assert.deepEqual(problemsOf({ ...VALID, NIGHT_ENGINE: "turbo" }), ['NIGHT_ENGINE must be one of omega, classic, got "turbo"']);
  });

  it("rejects a host that is not a URL and zero limits", () => {
    const problems = problemsOf({ ...VALID, SONAR_HOST: "sonarcloud", MAX_FIXES_PER_NIGHT: "0" });
    assert.equal(problems.length, 2);
    assert.match(problems[0], /SONAR_HOST/);
    assert.match(problems[1], /MAX_FIXES_PER_NIGHT/);
  });

  it("never puts the token in an error message", () => {
    assert.throws(() => load({ ...VALID, RUN_HOURS: "x" }), (error) => error.name === "ConfigError" && !error.message.includes(TOKEN) && /^Invalid configuration:\n- RUN_HOURS/.test(error.message));
  });
});
