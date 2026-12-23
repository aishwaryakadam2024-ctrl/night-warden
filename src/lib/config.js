/**
 * Settings for the night shift, read from .env (with dotenv) and the process environment, then
 * validated. Variables set in the environment win over .env. SONAR_TOKEN is kept on the config as
 * a non-enumerable property, so JSON.stringify, console.log and the run logs never show it.
 */
import { resolve } from "node:path";
import dotenv from "dotenv";

export const DEFAULTS = Object.freeze({
  SONAR_HOST: "https://sonarcloud.io",
  OMEGA_BACKEND: "claude-code",
  NIGHT_ENGINE: "omega",
  MAX_FIXES_PER_NIGHT: "20",
  RUN_HOURS: "7",
  TIRION_TIMEOUT_SECONDS: "900"
});

export const REQUIRED = Object.freeze(["TARGET_REPO_DIR", "TARGET_GITHUB_REPO", "TARGET_BASE_BRANCH", "SONAR_TOKEN", "SONAR_PROJECT_KEY", "SONAR_ORG"]);

export const NIGHT_ENGINES = Object.freeze(["omega", "classic"]);

const GITHUB_REPO = /^[\w.-]+\/[\w.-]+$/;

export class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

/** Keeps only the variables that have a non-blank value, trimmed. */
function nonBlank(vars) {
  const set = Object.entries(vars).filter(([, value]) => typeof value === "string" && value.trim() !== "");
  return Object.fromEntries(set.map(([key, value]) => [key, value.trim()]));
}

/** Merges defaults, the .env file at `envPath` (if any) and `env`, in increasing priority. */
export function readSettings({ envPath = ".env", env = process.env } = {}) {
  const fromFile = {};
  dotenv.config({ path: envPath, processEnv: fromFile, quiet: true });
  return { ...DEFAULTS, ...nonBlank(fromFile), ...nonBlank(env) };
}

function checkGithubRepo(value) {
  return value === undefined || GITHUB_REPO.test(value) ? null : `TARGET_GITHUB_REPO must look like owner/repo, got "${value}"`;
}

function checkUrl(name, value) {
  const valid = URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol);
  return valid ? null : `${name} must be an http(s) URL, got "${value}"`;
}

function checkEngine(value) {
  return NIGHT_ENGINES.includes(value) ? null : `NIGHT_ENGINE must be one of ${NIGHT_ENGINES.join(", ")}, got "${value}"`;
}

function checkPositive(name, value, { integer }) {
  const number = Number(value);
  const valid = (integer ? Number.isInteger(number) : Number.isFinite(number)) && number > 0;
  return valid ? null : `${name} must be a positive ${integer ? "integer" : "number"}, got "${value}"`;
}

/** Lists every problem with the settings; an empty list means they are valid. */
export function validateSettings(settings) {
  const missing = REQUIRED.filter((name) => settings[name] === undefined).map((name) => `${name} is required`);
  const invalid = [
    checkGithubRepo(settings.TARGET_GITHUB_REPO),
    checkUrl("SONAR_HOST", settings.SONAR_HOST),
    checkEngine(settings.NIGHT_ENGINE),
    checkPositive("MAX_FIXES_PER_NIGHT", settings.MAX_FIXES_PER_NIGHT, { integer: true }),
    checkPositive("RUN_HOURS", settings.RUN_HOURS, { integer: false }),
    checkPositive("TIRION_TIMEOUT_SECONDS", settings.TIRION_TIMEOUT_SECONDS, { integer: true })
  ].filter(Boolean);
  return [...missing, ...invalid];
}

function buildConfig(settings, baseDir) {
  const sonar = { projectKey: settings.SONAR_PROJECT_KEY, org: settings.SONAR_ORG, host: settings.SONAR_HOST.replace(/\/+$/, "") };
  Object.defineProperty(sonar, "token", { value: settings.SONAR_TOKEN, enumerable: false });
  return Object.freeze({
    targetRepoDir: resolve(baseDir, settings.TARGET_REPO_DIR),
    targetGithubRepo: settings.TARGET_GITHUB_REPO,
    targetBaseBranch: settings.TARGET_BASE_BRANCH,
    sonar: Object.freeze(sonar),
    omegaBackend: settings.OMEGA_BACKEND,
    nightEngine: settings.NIGHT_ENGINE,
    maxFixesPerNight: Number(settings.MAX_FIXES_PER_NIGHT),
    runHours: Number(settings.RUN_HOURS),
    tirionTimeoutSeconds: Number(settings.TIRION_TIMEOUT_SECONDS)
  });
}

/**
 * Loads and validates the configuration. Throws a ConfigError naming every problem at once.
 * A relative TARGET_REPO_DIR is resolved against `baseDir`.
 */
export function loadConfig({ envPath = ".env", env = process.env, baseDir = process.cwd() } = {}) {
  const settings = readSettings({ envPath, env });
  const problems = validateSettings(settings);
  if (problems.length > 0) throw new ConfigError(problems);
  return buildConfig(settings, baseDir);
}
