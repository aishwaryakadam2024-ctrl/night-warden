/**
 * Scout: asks SonarQube for the target repo's open issues, keeps the ones small and safe enough to
 * fix one at a time (by rule and severity), and queues them in the progress store.
 *
 * Ranking is rule-based. The Omega agent (the configured backend) only writes a one-sentence
 * "why this is safe to fix" note for the first few queued issues; when it fails or times out the
 * scout logs that and falls back to rule-based notes, so the queue never depends on the model.
 * Each queued issue's note is kept in its `reason` field; skipped issues are stored as `skipped`
 * with the reason, so later scans leave them alone.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { runAgent } from "@future-agi/omega-sdk";

export const SCOUT = Object.freeze({ name: "scout", role: "Find SonarQube issues that are safe to fix and queue them." });

export const PAGE_SIZE = 100;
export const MAX_NOTES_PER_SCAN = 10;
export const NOTE_TIMEOUT_MS = 60_000;

/** Rules whose fixes are small, local and low-risk, with a short description used in notes. */
export const SAFE_RULES = Object.freeze({
  S1481: "unused local variable",
  S1128: "unused import",
  S3353: "variable that should be const",
  S3504: "var that should be let or const",
  S1854: "useless assignment",
  S1116: "extra semicolon",
  S1125: "redundant boolean literal",
  S1126: "if/else that can return the condition",
  S1488: "local variable returned right after assignment",
  S3626: "redundant jump",
  S4030: "collection never read",
  S131: "switch without a default case",
  S1066: "mergeable nested if",
  S6582: "optional chaining simplification",
  S1117: "shadowed variable"
});
const SAFE_MESSAGE = /\b(?:unused|never used|not used|redundant|useless|unnecessary|remove this|should be (?:declared )?const|prefer[\s-]?const|default case|"default" clause)\b/i;

const SECURITY_TAGS = new Set(["security", "cwe", "owasp", "sans-top25", "cert"]);
const SECURITY_RULES = new Set(["S2068", "S5332", "S4790", "S2245", "S5247", "S4507", "S1523", "S2611", "S5691", "S5122", "S4423"]);
const SECURITY_PATH = /(?:auth|crypt|secur|session|passw|token|secret|cookie|sign)/i;
const PUBLIC_API_MESSAGE = /\b(?:export(?:ed|s)?|public api|module\.exports|signature|parameter)\b/i;
const SIGNATURE_RULES = new Set(["S1172", "S107", "S3776", "S138"]);
const SEVERITY_RANK = Object.freeze({ BLOCKER: 0, CRITICAL: 1, INFO: 2, MAJOR: 3, MINOR: 3 });

/** The short rule id of a Sonar rule key: "javascript:S1481" -> "S1481". */
export function ruleId(rule) {
  return String(rule).split(":").pop();
}

/** Keeps the fields the night shift needs from one SonarQube issue; project-level issues get no file. */
export function toIssue(raw, projectKey) {
  const prefix = `${projectKey}:`;
  const component = typeof raw.component === "string" ? raw.component : "";
  let file = component.startsWith(prefix) ? component.slice(prefix.length) : component;
  if (file === "" || component === projectKey) file = null;
  return { key: raw.key, rule: raw.rule, severity: raw.severity ?? null, message: raw.message ?? null, file, line: raw.line ?? null };
}

/** Files other than the issue's own that its secondary locations point at. */
function otherFiles(raw) {
  const components = (raw.flows ?? []).flatMap((flow) => (flow.locations ?? []).map((location) => location.component));
  return [...new Set(components.filter((component) => component && component !== raw.component))];
}

/**
 * Asks SonarQube for every unresolved code smell and bug of the project, page by page.
 * Returns the raw issues (with tags and flows, which ranking reads).
 */
export async function fetchIssues({ sonar, fetch: fetchImpl = globalThis.fetch, pageSize = PAGE_SIZE }) {
  const issues = [];
  for (let page = 1; ; page += 1) {
    const params = new URLSearchParams({ componentKeys: sonar.projectKey, resolved: "false", types: "CODE_SMELL,BUG", ps: String(pageSize), p: String(page) });
    const url = `${sonar.host}/api/issues/search?${params}`;
    const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${sonar.token}`, Accept: "application/json" } });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`SonarQube issue search failed on page ${page}: ${response.status} ${body.slice(0, 200)}`.trim());
    }
    const data = await response.json();
    const batch = data.issues ?? [];
    issues.push(...batch);
    const total = data.paging?.total ?? data.total ?? issues.length;
    if (batch.length === 0 || batch.length < pageSize || issues.length >= total) return issues;
  }
}

/**
 * Returns a `hasTests(file)` check for the target repo: true when a file under its test folders
 * names the source file's base name in its file name or contents. Test files are read once.
 */
export function testFinder(repoDir, testDirs = ["test", "tests", "__tests__"]) {
  let corpus = null;
  const load = () => {
    corpus = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.[cm]?[jt]sx?$/.test(entry.name)) corpus.push({ name: entry.name, text: readFileSync(path, "utf8") });
      }
    };
    for (const dir of testDirs.map((name) => join(repoDir, name)).filter((dir) => existsSync(dir))) walk(dir);
    return corpus;
  };
  return (file) => {
    if (!file) return false;
    const stem = basename(file, extname(file));
    if (stem === "index") return false;
    return (corpus ?? load()).some((test) => test.name.includes(stem) || test.text.includes(stem));
  };
}

/**
 * Judges one issue. Returns `{ skip: true, reason }` for issues the night shift must not touch,
 * else `{ score, reasons }`: higher scores are safer; issues that may touch the public API score
 * below zero so they rank last.
 */
export function assessIssue(raw, issue, { hasTests = () => false } = {}) {
  const id = ruleId(issue.rule);
  const tags = raw.tags ?? [];
  if (!issue.file) return { skip: true, reason: "not tied to a single file" };
  const others = otherFiles(raw);
  if (others.length > 0) return { skip: true, reason: `touches more than one file (${others.length + 1} files)` };
  if (SECURITY_RULES.has(id) || tags.some((tag) => SECURITY_TAGS.has(tag))) return { skip: true, reason: `security-sensitive rule ${issue.rule}` };
  if (SECURITY_PATH.test(issue.file)) return { skip: true, reason: `security-sensitive file ${issue.file}` };
  if (issue.severity === "BLOCKER" || issue.severity === "CRITICAL") return { skip: true, reason: `${issue.severity} severity is too risky for an unattended fix` };

  const reasons = [];
  let score = 0;
  if (SAFE_RULES[id]) {
    score += 4;
    reasons.push(`small, local rule (${SAFE_RULES[id]})`);
  } else if (SAFE_MESSAGE.test(issue.message ?? "")) {
    score += 3;
    reasons.push("message describes a small cleanup");
  }
  if (issue.severity === "MINOR" || issue.severity === "MAJOR") {
    score += 2;
    reasons.push(`${issue.severity} severity`);
  }
  if (/(?:^|\/)lib\//.test(issue.file)) {
    score += 2;
    reasons.push("in lib/");
  }
  if (hasTests(issue.file)) {
    score += 2;
    reasons.push("covered by tests");
  }
  if (SIGNATURE_RULES.has(id) || PUBLIC_API_MESSAGE.test(issue.message ?? "") || /(?:^|\/)index\.[cm]?js$/.test(issue.file)) {
    score -= 10;
    reasons.push("may touch the public API, so ranked last");
  }
  return { score, reasons };
}

/** Sorts assessed candidates safest first; ties go to the milder severity, then SonarQube's order. */
export function rank(candidates) {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort(
      (a, b) =>
        b.candidate.score - a.candidate.score ||
        (SEVERITY_RANK[b.candidate.issue.severity] ?? 0) - (SEVERITY_RANK[a.candidate.issue.severity] ?? 0) ||
        a.index - b.index
    )
    .map(({ candidate }) => candidate);
}

/** The rule-based note used when the model is not asked or fails. */
export function ruleNote(candidate) {
  return `Rule-based: ${candidate.reasons.join(", ") || "no risk signals"}.`;
}

function textOf(content) {
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => part.text ?? "").join("");
}

/** An Omega model provider that answers through the user's own `claude` CLI (`claude -p`). */
export function claudeCodeProvider({ command = "claude", run = execFile } = {}) {
  return {
    id: "claude-code",
    supports: ["text"],
    generate(request) {
      const prompt = request.messages.map((message) => `${message.role.toUpperCase()}:\n${textOf(message.content)}`).join("\n\n");
      return new Promise((resolve, reject) => {
        run(command, ["-p", prompt, "--output-format", "text"], { signal: request.signal, maxBuffer: 1024 * 1024 }, (error, stdout) => {
          if (error) reject(new Error(`${command} failed: ${error.message}`, { cause: error }));
          else resolve({ content: String(stdout).trim() });
        });
      });
    }
  };
}

const NOTE_INSTRUCTIONS =
  "You review SonarQube issues for an unattended overnight fixer. Answer with exactly one sentence explaining why fixing the given issue is safe (or what to watch out for). No preamble.";

/** The runAgent model and providers for the configured Omega backend. */
function backendOptions(backend) {
  if (backend === "claude-code") return { model: "claude-code", providers: [claudeCodeProvider()] };
  return { model: backend };
}

/**
 * Returns `writeNote(issue, { signal })`, which runs the Scout Omega agent for a one-sentence safety
 * note. `providers` replaces the configured backend (tests pass a fake one).
 */
export function createNoteWriter({ backend = "claude-code", providers } = {}) {
  const options = providers ? { model: providers[0].id, providers } : backendOptions(backend);
  const scoutAgent = { name: "Scout", instructions: NOTE_INSTRUCTIONS, model: options.model };
  return async (issue, { signal } = {}) => {
    const question = `Rule ${issue.rule} (${issue.severity}) in ${issue.file}:${issue.line ?? "?"}: ${issue.message}`;
    const output = await runAgent(scoutAgent, question, { ...(options.providers ? { providers: options.providers } : {}), run: { signal } });
    const note = textOf(output.content).replaceAll(/\s+/g, " ").trim();
    if (note === "") throw new Error("the model returned an empty note");
    return note;
  };
}

async function withTimeout(task, ms) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timed out after ${ms} ms`));
    }, ms);
  });
  try {
    return await Promise.race([task(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Gives every candidate a note: the model's for the first `limit`, until the first failure. */
async function addNotes(candidates, { writeNote, logger, limit, timeoutMs }) {
  let modelNotes = 0;
  let fallback = false;
  for (const [index, candidate] of candidates.entries()) {
    candidate.note = ruleNote(candidate);
    if (fallback || index >= limit) continue;
    try {
      candidate.note = await withTimeout((signal) => writeNote(candidate.issue, { signal }), timeoutMs);
      modelNotes += 1;
    } catch (error) {
      fallback = true;
      logger.warn("model note failed; falling back to rule-based ranking and notes", { key: candidate.issue.key, error });
    }
  }
  return { modelNotes, fallback };
}

/**
 * Scans SonarQube once and queues the new, safe issues in `store`, safest first.
 * Resolves to `{ queued, skipped, known, fetched, modelNotes, fallback }` (issue keys in the lists).
 */
export async function scout({
  config,
  store,
  logger,
  fetch: fetchImpl = globalThis.fetch,
  writeNote = createNoteWriter({ backend: config.omegaBackend }),
  hasTests = testFinder(config.targetRepoDir),
  maxNotes = MAX_NOTES_PER_SCAN,
  noteTimeoutMs = NOTE_TIMEOUT_MS
}) {
  const log = logger.child ? logger.child(SCOUT.name) : logger;
  const rawIssues = await fetchIssues({ sonar: config.sonar, fetch: fetchImpl });
  log.info("fetched open SonarQube issues", { count: rawIssues.length });

  const known = [];
  const skipped = [];
  const candidates = [];
  for (const raw of rawIssues) {
    const issue = toIssue(raw, config.sonar.projectKey);
    const existing = store.get(issue.key);
    if (existing) {
      known.push(issue.key);
      log.info("skipped: already in the progress store", { key: issue.key, status: existing.status });
      continue;
    }
    const verdict = assessIssue(raw, issue, { hasTests });
    if (verdict.skip) {
      store.addIssue(issue);
      store.update(issue.key, { status: "skipped", reason: verdict.reason });
      skipped.push(issue.key);
      log.info("skipped", { key: issue.key, rule: issue.rule, file: issue.file, reason: verdict.reason });
      continue;
    }
    candidates.push({ issue, ...verdict });
  }

  const ranked = rank(candidates);
  const { modelNotes, fallback } = await addNotes(ranked, { writeNote, logger: log, limit: maxNotes, timeoutMs: noteTimeoutMs });
  const queued = [];
  for (const [position, candidate] of ranked.entries()) {
    const { issue } = candidate;
    store.addIssue(issue);
    store.update(issue.key, { reason: candidate.note });
    queued.push(issue.key);
    log.info("queued", { key: issue.key, rule: issue.rule, file: issue.file, line: issue.line, position: position + 1, score: candidate.score, why: candidate.reasons, note: candidate.note });
  }
  log.info("scan finished", { fetched: rawIssues.length, queued: queued.length, skipped: skipped.length, known: known.length, modelNotes, fallback });
  return { queued, skipped, known, fetched: rawIssues.length, modelNotes, fallback };
}
