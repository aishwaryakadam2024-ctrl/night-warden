/**
 * Append-only night logs, one pair of files per UTC day:
 *   runs/night-<YYYY-MM-DD>.log    one human-readable line per event: ISO time, level, [agent], message
 *   runs/night-<YYYY-MM-DD>.jsonl  the same event as one JSON object per line
 *
 * runs/ is committed as proof of the overnight run, so every event is scrubbed before it is
 * written: values under secret-looking keys, the secret values the logger was given, and
 * well-known token formats are replaced with "[redacted]".
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_LOG_DIR = "runs";
export const REDACTED = "[redacted]";
export const LEVELS = Object.freeze(["debug", "info", "warn", "error"]);

const SECRET_KEY = /(?:token|secret|password|passwd|authorization|api_?key|cookie)$/i;
const TOKEN_PATTERNS = Object.freeze([
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})\b/g,
  /\bsq[apu]_[A-Za-z0-9]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bBearer\s+[\w.~+/-]+=*/gi
]);
const MIN_SECRET_LENGTH = 4;

/** Replaces the given secret values and known token formats in a string. */
export function maskText(text, secrets = []) {
  const withoutSecrets = secrets.reduce((out, secret) => out.split(secret).join(REDACTED), text);
  return TOKEN_PATTERNS.reduce((out, pattern) => out.replace(pattern, REDACTED), withoutSecrets);
}

function scrubObject(value, secrets) {
  const entries = Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) ? REDACTED : scrub(item, secrets)]);
  return Object.fromEntries(entries);
}

/** Returns a JSON-safe copy of `value` with secrets removed. */
export function scrub(value, secrets = []) {
  if (typeof value === "string") return maskText(value, secrets);
  if (value instanceof Error) return { name: value.name, message: maskText(value.message, secrets) };
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => scrub(item, secrets));
  if (value !== null && typeof value === "object") return scrubObject(value, secrets);
  return value;
}

/** The two log files for the UTC day of `date`. */
export function logPaths(dir, date) {
  const day = date.toISOString().slice(0, 10);
  return { text: join(dir, `night-${day}.log`), jsonl: join(dir, `night-${day}.jsonl`) };
}

/** One line of the human-readable log; line breaks in the message are kept on one line. */
export function formatLine({ ts, level, agent, message, data }) {
  const extra = data === undefined ? "" : ` ${JSON.stringify(data)}`;
  return `${ts} ${level.toUpperCase().padEnd(5)} [${agent}] ${message.replaceAll(/\r?\n/g, String.raw` \n `)}${extra}\n`;
}

function writeEvent(context, { level, agent, message, data }) {
  const at = context.now();
  const raw = { ts: at.toISOString(), level, agent, message: String(message), ...(data === undefined ? {} : { data }) };
  const event = scrub(raw, context.secrets);
  const paths = logPaths(context.dir, at);
  mkdirSync(context.dir, { recursive: true });
  appendFileSync(paths.text, formatLine(event));
  appendFileSync(paths.jsonl, `${JSON.stringify(event)}\n`);
  return event;
}

function bindAgent(context, agent) {
  const logger = { agent, child: (name) => bindAgent(context, name), paths: () => logPaths(context.dir, context.now()) };
  for (const level of LEVELS) logger[level] = (message, data) => writeEvent(context, { level, agent, message, data });
  return logger;
}

/**
 * Creates a logger for `agent`. `secrets` are values that must never reach runs/ (pass the Sonar
 * token here); `child(name)` returns a logger for another agent writing to the same files.
 */
export function createLogger({ dir = DEFAULT_LOG_DIR, agent = "night-warden", secrets = [], now = () => new Date() } = {}) {
  const maskable = secrets.filter((secret) => typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH);
  return bindAgent({ dir, secrets: maskable, now }, agent);
}
