/**
 * Reporter: at the end of the night, turns the progress store and the night's JSONL log into a
 * morning report: runs/morning-report-<date>.md and one self-contained runs/morning-report-<date>.html
 * (inline CSS, no external assets, readable on a phone).
 *
 * Every number comes from the progress store or the log. Only the one-line headline is written by
 * the Omega agent; when the model fails the headline comes from a template.
 *
 * `npm run report` regenerates the report from the existing state and logs.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runAgent } from "@future-agi/omega-sdk";
import { claudeCodeProvider } from "./scout.js";
import { loadConfig } from "../lib/config.js";
import { DEFAULT_LOG_DIR } from "../lib/log.js";
import { StateStore } from "../lib/state.js";

export const REPORTER = Object.freeze({ name: "reporter", role: "Write the morning report of the night's work." });

export const HEADLINE_TIMEOUT_MS = 60_000;
const HEADLINE_INSTRUCTIONS =
  "You are Omega, writing the one-line headline of a morning report for an overnight bug-fixing shift. Use only the numbers given. One short, playful sentence, no preamble, no markdown.";
const DAY_MS = 24 * 60 * 60 * 1000;

const KINDS = Object.freeze([
  ["empty diff", /empty diff|no changes/i],
  ["tests failed", /tests? failed/i],
  ["gate failed", /quality gate|gate error/i],
  ["timeout", /timeout|timed out/i]
]);

/** Sorts a rejection reason into tests failed, gate failed, timeout, empty diff or other. */
export function classifyRejection(reason) {
  const text = String(reason ?? "");
  const hit = KINDS.find(([, pattern]) => pattern.test(text));
  return hit ? hit[0] : "other";
}

/** Reads the JSONL log files of the given UTC days, skipping lines that are not JSON. */
export function readEvents(dir, days) {
  const events = [];
  for (const day of days) {
    const file = join(dir, `night-${day}.jsonl`);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // a torn last line after a crash is ignored
      }
    }
  }
  return events.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function shiftDays(startMs) {
  return [0, 1].map((n) => new Date(startMs + n * DAY_MS).toISOString().slice(0, 10));
}

/** Formats a number of milliseconds as "7h 05m". */
export function formatDuration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function endOfShift(inShift, startMs) {
  const endEvent = [...inShift].reverse().find((e) => e.message === "SHIFT END" || e.message === "SHIFT PAUSED");
  if (endEvent) return Date.parse(endEvent.ts);
  return inShift.length > 0 ? Date.parse(inShift.at(-1).ts) : startMs;
}

const RATING_METRICS = Object.freeze({
  new_reliability_rating: "Reliability on new code",
  new_security_rating: "Security on new code",
  new_maintainability_rating: "Maintainability on new code",
  reliability_rating: "Reliability",
  security_rating: "Security",
  sqale_rating: "Maintainability",
  new_security_review_rating: "Security review on new code",
  security_review_rating: "Security review"
});

const letter = (value) => (/^[1-5](\.0)?$/.test(String(value)) ? "ABCDE"[Number.parseInt(value, 10) - 1] : null);

/** "new_reliability_rating: actual 3 GT threshold 1" becomes "Reliability on new code was C, the gate needs A". Unknown metrics stay raw. */
export function plainCondition(text) {
  const match = /^(\S+): actual (\S+) GT threshold (\S+)$/.exec(String(text).trim());
  const label = match && RATING_METRICS[match[1]];
  const actual = match && letter(match[2]);
  const needed = match && letter(match[3]);
  if (!label || !actual || !needed) return String(text).trim();
  return `${label} was ${actual}, the gate needs ${needed === "A" ? "A" : `${needed} or better`}`;
}

/** A rejection reason from the state in plain words. `waitedMinutes` comes from the log when known. */
export function plainReason(reason, { waitedMinutes } = {}) {
  const text = String(reason ?? "").trim();
  if (text === "") return "No reason was recorded";
  let m;
  if (/^empty diff/i.test(text)) return "Tirion made no change";
  if ((m = /^tests? failed(.*)$/i.exec(text))) return `The tests failed after Tirion's change${m[1].trim() ? ` ${m[1].trim()}` : ""}`;
  if (/^gate timeout$/i.test(text)) return `The quality gate never answered${waitedMinutes ? ` in ${waitedMinutes} minutes` : ""}, so the PR was left open`;
  if ((m = /^quality gate ERROR:\s*(.*)$/i.exec(text))) return `The quality gate said no: ${m[1].split(/;\s*/).map(plainCondition).join("; ")}`;
  if ((m = /^gh pr merge failed(.*)$/i.exec(text))) return `The gate said OK but GitHub would not merge, so the PR was left open ${m[1].trim()}`.trim();
  if ((m = /^gave up after (\d+) attempts?(?:; last: (.*))?$/i.exec(text))) return `Tirion gave up after ${m[1]} tries${m[2] ? `. Last problem: ${plainReason(m[2])}` : ""}`;
  if ((m = /^tirion failed \(exit (\d+)[^)]*\):\s*(.*)$/i.exec(text))) return `Tirion crashed (exit ${m[1]})${m[2] ? `: ${m[2]}` : ""}`;
  return text;
}

/** The first two or three sentences of a review, cut at a sentence end (never mid-sentence). */
export function reviewQuote(review, maxLength = 450) {
  const text = String(review ?? "").replaceAll(/\s+/g, " ").trim();
  if (text === "") return null;
  const sentences = text.split(/(?<=[.!?])\s+/).filter((s) => /[.!?]$/.test(s));
  if (sentences.length === 0) return text;
  const picked = sentences.slice(0, 3);
  while (picked.length > 1 && picked.join(" ").length > maxLength) picked.pop();
  return picked.join(" ");
}

const pad2 = (n) => String(n).padStart(2, "0");
const topCount = (counts) => [...counts].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));

/** Groups merged fixes by rule, biggest first, with the commonest Sonar message and the files with counts. */
export function groupMerged(merged) {
  const groups = new Map();
  for (const m of merged) {
    if (!groups.has(m.rule)) groups.set(m.rule, []);
    groups.get(m.rule).push(m);
  }
  return topCount([...groups].map(([rule, items]) => [rule, items.length])).map(([rule, count]) => {
    const items = groups.get(rule);
    const tally = (pick) => {
      const counts = new Map();
      for (const item of items) if (pick(item)) counts.set(pick(item), (counts.get(pick(item)) ?? 0) + 1);
      return topCount(counts);
    };
    return { rule, count, message: tally((i) => i.message)[0]?.[0] ?? null, files: tally((i) => i.file).map(([file, n]) => ({ file, count: n })) };
  });
}

function describeEvent(e) {
  const d = e.data ?? {};
  if (e.message === "SHIFT START") return d.continuingShift ? "shift continued" : "shift started";
  if (e.message === "SHIFT END") return `shift ended${d.reason ? ` (${d.reason})` : ""}`;
  if (e.message === "SHIFT PAUSED") return "shift paused";
  if (e.message.startsWith("RESUMING after crash")) return "resumed after a crash";
  if (e.message === "RATE_LIMITED") return "rate limit hit, waiting before the next try";
  if (/^NEEDS_HUMAN: quality gate timed out/.test(e.message)) return `quality gate timed out${d.waitedMinutes ? ` after ${d.waitedMinutes} minutes` : ""}, PR #${d.prNumber ?? "?"} left open`;
  return null;
}

/** One line per hour with the counts, plus lines for real events. Queued issues never appear. */
export function buildTimeline(events) {
  const hours = new Map();
  const lines = [];
  const bump = (e, field) => {
    const hour = e.ts.slice(0, 13);
    if (!hours.has(hour)) hours.set(hour, { merged: 0, blocked: 0, other: 0 });
    hours.get(hour)[field] += 1;
  };
  for (const e of events) {
    if (e.message === "merged") bump(e, "merged");
    else if (e.message === "rejected") {
      const kind = classifyRejection(e.data?.reason);
      if (kind === "gate failed") bump(e, "blocked");
      else if (kind !== "timeout") bump(e, "other");
    }
    const text = describeEvent(e);
    if (text) lines.push({ ts: e.ts, order: 1, text: `${e.ts.slice(11, 16)} UTC: ${text}` });
  }
  for (const [hour, c] of hours) {
    const parts = [c.merged && `${c.merged} merged`, c.blocked && `${c.blocked} blocked by the gate`, c.other && `${c.other} not merged for other reasons`].filter(Boolean);
    lines.push({ ts: `${hour}:00:00.000Z`, order: 0, text: `${hour.slice(11, 13)}:00 UTC: ${parts.join(", ")}` });
  }
  return lines.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.order - b.order).map((l) => l.text);
}

/** Works out the numbers, the problems, the groups and the hourly lines from the issues and the events. */
export function summarize({ issues, events, repo, shift }) {
  const firstStart = events.find((e) => e.message === "SHIFT START");
  const startedAt = shift?.startedAt ?? firstStart?.data?.startedAt ?? events[0]?.ts ?? null;
  const startMs = startedAt ? Date.parse(startedAt) : null;
  const inShift = startMs === null ? events : events.filter((e) => Date.parse(e.ts) >= startMs);
  const endMs = endOfShift(inShift, startMs);
  const byStatus = (status) => issues.filter((issue) => issue.status === status);
  const prUrl = (n) => (repo && n ? `https://github.com/${repo}/pull/${n}` : null);
  const keysOf = (list, match) => new Set(list.filter((e) => match(e.message) && e.data?.key).map((e) => e.data.key));

  const mergedInShift = keysOf(inShift, (m) => m === "merged");
  const testsPassed = keysOf(events, (m) => m.startsWith("tests passed"));
  const ruleBased = keysOf(events, (m) => /rule-based review/.test(m));
  const timeouts = new Map(events.filter((e) => e.message.startsWith("NEEDS_HUMAN") && e.data?.key).map((e) => [e.data.key, e.data]));
  const base = (i) => ({ key: i.key, rule: i.rule, file: i.file, line: i.line, prNumber: i.prNumber ?? null, prUrl: prUrl(i.prNumber) });

  const mergedAll = byStatus("merged");
  const merged = mergedAll.filter((i) => mergedInShift.has(i.key)).map((i) => ({ ...base(i), message: i.message ?? null, summary: i.summary ?? i.message ?? "" }));
  const rejectedIssues = byStatus("rejected");
  const skipped = byStatus("skipped").map((i) => ({ ...base(i), why: `Skipped: ${plainReason(i.reason)}` }));
  const reviews = issues.filter((i) => String(i.review ?? "").trim() !== "" && !ruleBased.has(i.key)).length;

  const attention = [];
  const failures = [];
  for (const i of rejectedIssues) {
    const reason = String(i.reason ?? "");
    const left = i.prNumber && (timeouts.has(i.key) || /^gate timeout$|^gh pr merge failed/i.test(reason));
    const blocked = classifyRejection(reason) === "gate failed";
    const why = plainReason(reason, { waitedMinutes: timeouts.get(i.key)?.waitedMinutes });
    if (left || blocked) attention.push({ ...base(i), kind: left ? "open" : "blocked", why, testsPassed: testsPassed.has(i.key), quote: reviewQuote(i.review) });
    else failures.push({ ...base(i), why });
  }
  attention.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "open" ? -1 : 1));

  const numbers = {
    shiftLength: startMs !== null && endMs !== null ? formatDuration(endMs - startMs) : "unknown",
    issuesSeen: issues.length,
    merged: merged.length,
    mergedBefore: mergedAll.length - merged.length,
    rejected: rejectedIssues.length,
    skipped: skipped.length,
    reviews,
    rateLimitWaits: inShift.filter((e) => e.message === "RATE_LIMITED").length,
    restarts: Math.max(0, inShift.filter((e) => e.message === "SHIFT START").length - 1),
    resumes: inShift.filter((e) => e.message.startsWith("RESUMING after crash")).length
  };
  numbers.stillWaiting = numbers.issuesSeen - numbers.merged - numbers.mergedBefore - numbers.rejected - numbers.skipped;
  return { startedAt, endedAt: endMs === null ? null : new Date(endMs).toISOString(), numbers, merged, groups: groupMerged(merged), attention, failures: [...failures, ...skipped], timeline: buildTimeline(inShift) };
}

/** The fallback headline, built from the numbers only. */
export function templateHeadline(n) {
  return `Night shift of ${n.shiftLength}: ${n.merged} merged, ${n.rejected} not merged, ${n.stillWaiting} still waiting, ${n.skipped} skipped out of ${n.issuesSeen} issues seen.`;
}

/** The runAgent model and providers for the configured Omega backend (or the given fake providers). */
export function backendOptions(backend, providers) {
  if (providers) return { model: providers[0].id, providers };
  return backend === "claude-code" ? { model: "claude-code", providers: [claudeCodeProvider()] } : { model: backend };
}

/** Creates `writeHeadline(numbers, { signal })`, which asks the Omega agent for the headline. */
export function createHeadlineWriter({ backend = "claude-code", providers } = {}) {
  const opts = backendOptions(backend, providers);
  const agent = { name: "Omega", instructions: HEADLINE_INSTRUCTIONS, model: opts.model };
  return async (numbers, { signal } = {}) => {
    const output = await runAgent(agent, `Numbers: ${JSON.stringify(numbers)}`, { ...(opts.providers ? { providers: opts.providers } : {}), run: { signal } });
    const content = output.content;
    const text = typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
    const line = text.replaceAll(/\s+/g, " ").trim();
    if (line === "") throw new Error("the model returned an empty headline");
    return line;
  };
}

async function headlineFor(numbers, { writeHeadline, logger, timeoutMs }) {
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    return await Promise.race([writeHeadline(numbers, { signal: controller.signal }), timeout]);
  } catch (error) {
    logger?.warn("headline model failed; using the template", { error: error.message });
    return templateHeadline(numbers);
  } finally {
    clearTimeout(timer);
  }
}

const NUMBER_LABELS = Object.freeze([
  ["Shift length", "shiftLength"],
  ["Issues seen", "issuesSeen"],
  ["Merged", "merged"],
  ["Not merged", "rejected"],
  ["Still waiting", "stillWaiting"],
  ["Skipped", "skipped"],
  ["Reviews by the Omega agent", "reviews", (n) => n.reviews > 0],
  ["Crashes survived", "resumes"]
]);

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const code = (text) => ({ code: text });
const prLink = (item) => (item.prNumber ? (item.prUrl ? { link: item.prUrl, text: `PR #${item.prNumber}` } : `PR #${item.prNumber}`) : "no PR");

/**
 * The report as a neutral document: sections of blocks. Inline text is a string or a list of
 * strings, { code } and { link, text }. Both writers render this, so the two formats cannot drift.
 */
export function buildLayout({ date, headline, summary: s }) {
  const n = s.numbers;
  const sections = [];
  const stats = NUMBER_LABELS.filter(([, , show]) => !show || show(n)).map(([label, key]) => [label, n[key]]);
  sections.push({ title: "The night in numbers", blocks: [{ stats }, ...(n.mergedBefore > 0 ? [{ p: `Already merged before this shift: ${n.mergedBefore}` }] : [])] });

  const first = s.attention.map((a) => ({
    lead: [prLink(a), " · ", code(a.file), " · ", code(a.rule)],
    text: `${a.kind === "open" ? "Left open for you. " : ""}${a.why}.${a.testsPassed && a.kind === "blocked" ? " The tests had passed and the gate still said no." : ""}`,
    quote: a.quote
  }));
  sections.push({ title: "Look at these first", blocks: [first.length === 0 ? { p: "Nothing. Have your coffee." } : { items: first }] });

  const failed = s.failures.map((f) => ({ lead: [f.prNumber ? [prLink(f), " · "] : [], code(f.file), " · ", code(f.rule)].flat(), text: `${f.why}.` }));
  sections.push({ title: "What did not work", blocks: [failed.length === 0 ? { p: "Nothing else went wrong." } : { items: failed }] });

  const groups = s.groups.map((g) => ({
    lead: [code(g.rule), ` · ${g.count} merged`],
    text: g.message ? `Sonar's complaint: "${g.message}"` : "",
    sub: ["Files: ", ...g.files.flatMap((f, i) => [...(i ? [", "] : []), code(f.file), ` ×${f.count}`])]
  }));
  sections.push({ title: "What got merged", blocks: [groups.length === 0 ? { p: "Nothing merged tonight." } : { items: groups }] });

  sections.push({ title: "Hour by hour", blocks: [s.timeline.length === 0 ? { p: "No events were logged." } : { items: s.timeline.map((line) => ({ lead: line })) }] });

  if (s.merged.length > 0) {
    const rows = s.merged.map((m) => [m.prUrl ? { link: m.prUrl, text: `#${m.prNumber}` } : `#${m.prNumber ?? "?"}`, code(m.rule), code(m.file), m.summary]);
    sections.push({ title: "Every merged PR", blocks: [{ details: `Show all ${plural(s.merged.length, "merged PR")}`, table: { head: ["PR", "Sonar rule", "File", "Tirion's summary"], rows } }] });
  }
  return { title: `Morning report ${date}`, headline, sections };
}

const oneLine = (text) => String(text ?? "").replaceAll(/\s+/g, " ").trim();

const mdText = (text) => String(text ?? "").replaceAll(/\s+/g, " ").replaceAll("<", "&lt;");
const mdCell = (text) => mdText(text).replaceAll("|", String.raw`\|`);
function mdInline(parts, cell = false) {
  const esc = cell ? mdCell : mdText;
  return [parts].flat().map((p) => (typeof p === "string" ? esc(p) : p.code === undefined ? `[${esc(p.text)}](${p.link})` : `\`${oneLine(p.code).replaceAll("`", "'")}\``)).join("");
}

/** The report as Markdown. */
export function renderMarkdown(input) {
  const doc = buildLayout(input);
  const out = [`# ${doc.title}`, "", `**${mdText(doc.headline).trim()}**`];
  for (const section of doc.sections) {
    out.push("", `## ${section.title}`, "");
    for (const b of section.blocks) {
      if (b.p) out.push(mdInline(b.p), "");
      if (b.stats) out.push("| What | Value |", "| --- | --- |", ...b.stats.map(([label, value]) => `| ${mdCell(label)} | ${mdCell(value)} |`), "");
      if (b.items) {
        for (const item of b.items) {
          out.push(`- ${mdInline(item.lead)}${item.text ? `: ${mdInline(item.text)}` : ""}`);
          if (item.sub) out.push(`  ${mdInline(item.sub)}`);
          if (item.quote) out.push(`  > ${mdInline(item.quote)}`);
        }
        out.push("");
      }
      if (b.table) {
        const table = ["", `| ${b.table.head.join(" | ")} |`, `| ${b.table.head.map(() => "---").join(" | ")} |`, ...b.table.rows.map((row) => `| ${row.map((c) => mdInline(c, true)).join(" | ")} |`), ""];
        out.push(...(b.details ? [`<details><summary>${b.details}</summary>`, ...table, "</details>"] : table), "");
      }
    }
  }
  return `${out.join("\n").replaceAll(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

const escapeHtml = (text) => String(text ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const CSS = `body{font-family:system-ui,sans-serif;margin:0 auto;padding:1rem;max-width:60rem;line-height:1.45;color:#1b1f24;background:#f7f8fa}
h1{font-size:1.5rem}h2{margin-top:2rem;border-bottom:2px solid #d0d7de}.headline{font-size:1.2rem;font-weight:600;background:#fff;padding:1rem;border-left:4px solid #2da44e}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.5rem}.card{background:#fff;border:1px solid #d0d7de;border-radius:6px;padding:.6rem}
.card b{display:block;font-size:1.4rem}.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;background:#fff}th,td{border:1px solid #d0d7de;padding:.4rem;text-align:left;vertical-align:top}
code{background:#eef1f4;padding:0 .2rem;word-break:break-all}blockquote{margin:.3rem 0 .3rem 0;padding:.3rem .8rem;border-left:4px solid #d0d7de;background:#fff;color:#444}
li{margin:.4rem 0}a{color:#0969da}summary{cursor:pointer;font-weight:600}`;

function htmlInline(parts) {
  return [parts].flat().map((p) => (typeof p === "string" ? escapeHtml(p) : p.code === undefined ? `<a href="${escapeHtml(p.link)}">${escapeHtml(p.text)}</a>` : `<code>${escapeHtml(p.code)}</code>`)).join("");
}

/** The report as one self-contained HTML page. */
export function renderHtml(input) {
  const doc = buildLayout(input);
  const body = doc.sections.map((section) => {
    const blocks = section.blocks.map((b) => {
      if (b.p) return `<p>${htmlInline(b.p)}</p>`;
      if (b.stats) return `<div class="grid">${b.stats.map(([label, value]) => `<div class="card"><b>${escapeHtml(value)}</b>${escapeHtml(label)}</div>`).join("")}</div>`;
      if (b.items) return `<ul>${b.items.map((i) => `<li>${htmlInline(i.lead)}${i.text ? `: ${htmlInline(i.text)}` : ""}${i.sub ? `<br>${htmlInline(i.sub)}` : ""}${i.quote ? `<blockquote>${htmlInline(i.quote)}</blockquote>` : ""}</li>`).join("")}</ul>`;
      const table = `<div class="wrap"><table><tr>${b.table.head.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr>${b.table.rows.map((r) => `<tr>${r.map((c) => `<td>${htmlInline(c)}</td>`).join("")}</tr>`).join("")}</table></div>`;
      return b.details ? `<details><summary>${escapeHtml(b.details)}</summary>${table}</details>` : table;
    });
    return `<h2>${escapeHtml(section.title)}</h2>${blocks.join("")}`;
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(doc.title)}</title><style>${CSS}</style></head>
<body><h1>${escapeHtml(doc.title)}</h1><p class="headline">${escapeHtml(doc.headline)}</p>
${body.join("\n")}
</body></html>
`;
}

/** The headline of an earlier report for the same date (its first bold line), or null. */
export function existingHeadline(file) {
  try {
    const match = /^# .*\n\n\*\*(.+)\*\*\n/.exec(readFileSync(file, "utf8"));
    return match ? match[1].replaceAll("&lt;", "<") : null;
  } catch {
    return null;
  }
}

/**
 * Writes the morning report for the current shift. Resolves to `{ date, headline, markdownFile, htmlFile, summary }`.
 * `writeHeadline`, `logDir`, `outDir` and `shiftFile` can be replaced (tests do). With `reuseHeadline`, the
 * headline of an existing report for the same date is kept instead of asking the model again.
 */
export async function report({
  config,
  store,
  logger,
  logDir = DEFAULT_LOG_DIR,
  outDir = logDir,
  shiftFile = join(dirname(store.file), "shift.json"),
  writeHeadline = createHeadlineWriter({ backend: config?.omegaBackend }),
  headlineTimeoutMs = HEADLINE_TIMEOUT_MS,
  reuseHeadline = false
}) {
  const shift = readJson(shiftFile);
  const startMs = shift?.startedAt ? Date.parse(shift.startedAt) : Date.now();
  const events = readEvents(logDir, shiftDays(startMs));
  const summary = summarize({ issues: store.list(), events, repo: config?.targetGithubRepo, shift });
  const date = (summary.startedAt ?? new Date(startMs).toISOString()).slice(0, 10);
  const markdownFile = join(outDir, `morning-report-${date}.md`);
  const headline = (reuseHeadline && existingHeadline(markdownFile)) || (await headlineFor(summary.numbers, { writeHeadline, logger, timeoutMs: headlineTimeoutMs }));
  mkdirSync(outDir, { recursive: true });
  const htmlFile = join(outDir, `morning-report-${date}.html`);
  writeFileSync(markdownFile, renderMarkdown({ date, headline, summary }));
  writeFileSync(htmlFile, renderHtml({ date, headline, summary }));
  logger?.info("morning report written", { markdownFile, htmlFile, ...summary.numbers });
  return { date, headline, markdownFile, htmlFile, summary };
}

/** `npm run report`: rebuilds the report from state/progress.json and the logs in runs/. */
export async function main() {
  let config;
  try {
    config = loadConfig();
  } catch {
    config = { omegaBackend: process.env.OMEGA_BACKEND || "claude-code", targetGithubRepo: process.env.TARGET_GITHUB_REPO };
  }
  const result = await report({ config, store: new StateStore(), reuseHeadline: true });
  console.log(`${result.headline}\n${result.markdownFile}\n${result.htmlFile}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
