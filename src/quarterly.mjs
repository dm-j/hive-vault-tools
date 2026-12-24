// Quarterly digests: one file per calendar quarter per writer, one quoted section per month, written from that month's MONTHLY digest. The model cites monthly
// sentences by number; code writes links to the monthly file and week section they came from. The file is its own state: `covered` counts the monthly
// sentences each section was made from.
import fs from "node:fs";
import path from "node:path";
import { appendFailures, loadBreaker, saveBreaker } from "./digest.mjs";
import { openSession as realOpen } from "./pi.mjs";
import { currentMap } from "./vault-map.mjs";
import { summarise } from "./weekly.mjs";
import { monthlyRel, parseMonthly, sentencesOf, pendingSections } from "./monthly.mjs";

export const SENTENCES_MAX = 5, WORDS_MAX = 120;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const NOTHING = "> Nothing notable.";
const stamp = (d) => d.toISOString().replace(/\.\d+Z$/, "Z");
const noExt = (rel) => rel.replace(/\.md$/, "");
const nameOf = (month) => MONTHS[Number(month.slice(5, 7)) - 1];

export const quarterOf = (month) => `${month.slice(0, 4)}-Q${Math.ceil(Number(month.slice(5, 7)) / 3)}`;
export const quarterlyRel = (map, quarter, writer) => `${map.quarterly}/${quarter.slice(0, 4)}/${quarter}/${writer}.md`;
const monthsOf = (quarter) => [0, 1, 2].map((i) => `${quarter.slice(0, 4)}-${String((Number(quarter.slice(6)) - 1) * 3 + 1 + i).padStart(2, "0")}`);

const readIf = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);

/** An existing quarterly file as { covered: { month: { monday: n } }, sections: { month: "> ..." } }, months as YYYY-MM. */
export function parseQuarterly(content) {
  let covered = {}; try { covered = JSON.parse(/^covered: (.*)$/m.exec(content)?.[1] ?? "{}"); } catch { /* treated as empty */ }
  const year = /^quarter: (\d{4})/m.exec(content)?.[1], sections = {};
  let cur = [];
  for (const line of content.split("\n")) {
    const id = /^\^([a-z]+)\s*$/.exec(line), n = id ? MONTHS.findIndex((m) => m.toLowerCase() === id[1]) : -1;
    if (n >= 0) { sections[`${year}-${String(n + 1).padStart(2, "0")}`] = cur.join("\n"); cur = []; }
    else if (line.startsWith(">")) cur.push(line);
  }
  return { covered, sections };
}

export function renderQuarterly({ quarter, writer, covered, sections, model, generated, map = currentMap() }) {
  const months = Object.keys(sections).sort();
  const fm = ["---", "kind: digest", "level: quarter", `quarter: ${quarter}`, `writer: ${writer}`, "variant: quarterly", `model: ${JSON.stringify(model ?? "")}`, `generated: ${generated}`,
    `months: ${months.length}`, `covered: ${JSON.stringify(covered)}`, "sources:", ...months.map((m) => `  - "[[${noExt(monthlyRel(map, m, writer))}]]"`), "---", "",
    `# ${quarter.slice(0, 4)} ${quarter.slice(5)}`, ""];
  return fm.join("\n") + "\n" + months.map((m) => `${sections[m]}\n\n^${nameOf(m).toLowerCase()}\n`).join("\n");
}

/** Every month that has a monthly digest of this host's own writers: { month, writer }. */
export function monthlyFiles(root, writers, { map = currentMap(), prefix = "" } = {}) {
  const base = path.join(root, map.monthly), own = new Set(writers), out = [];
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  for (const y of ls(base)) for (const m of ls(path.join(base, y.name))) {
    if (!/^\d{4}-\d{2}$/.test(m.name)) continue;
    for (const f of ls(path.join(base, y.name, m.name))) {
      const writer = f.name.replace(/\.md$/, "");
      if (f.isFile() && f.name.endsWith(".md") && !f.name.startsWith(".") && (own.has(writer) || (prefix && writer.startsWith(prefix + "-")))) out.push({ month: m.name, writer });
    }
  }
  return out.sort((a, b) => (a.month + a.writer < b.month + b.writer ? -1 : 1));
}

/** The monthly sentences of one month that the quarterly has not used yet, and the counts once it has. */
function newLines(root, { month, writer }, have, covered, map) {
  const { sections } = parseMonthly(fs.readFileSync(path.join(root, monthlyRel(map, month, writer)), "utf8"));
  const lines = [], seen = {};
  for (const monday of Object.keys(sections).sort()) {
    const all = sentencesOf(sections[monday]);
    seen[monday] = all.length;
    for (const text of all.slice(have ? (covered?.[monday] ?? 0) : 0)) lines.push({ monday, text });
  }
  return { lines, seen };
}

/**
 * Months to write. One is due when it is over, the monthly has nothing left to write for it, and its section is missing or behind. Per writer the OLDEST and the
 * NEWEST, like the other levels; `all` for a bulk run by hand.
 */
export function pendingMonths(root, writers, { today, map = currentMap(), prefix = "", all = false }) {
  const behind = new Set(pendingSections(root, writers, { today, map, prefix, all: true }).map((s) => `${s.writer}|${s.month}`));
  const due = [];
  for (const { month, writer } of monthlyFiles(root, writers, { map, prefix })) {
    if (month >= today.slice(0, 7) || behind.has(`${writer}|${month}`)) continue;
    const before = readIf(path.join(root, quarterlyRel(map, quarterOf(month), writer))), old = before ? parseQuarterly(before) : { covered: {}, sections: {} };
    const have = old.sections[month];
    if (!have || newLines(root, { month, writer }, have, old.covered[month], map).lines.length) due.push({ month, writer });
  }
  if (all) return due;
  const by = new Map();
  for (const s of due) (by.get(s.writer) ?? by.set(s.writer, []).get(s.writer)).push(s);
  return [...by.values()].flatMap((g) => (g.length > 1 ? [g[0], g[g.length - 1]] : g));
}

/** Write (or extend) one month's section. Returns { status: written | appended | unchanged | failed, rel, markdown }. dryRun writes nothing. */
export async function quarterSection({ root, section, model, routerUrl, map = currentMap(), open = realOpen, now = new Date(), backoffMs, sleep, skipModels, dryRun = false, prev }) {
  const { month, writer } = section, quarter = quarterOf(month), rel = quarterlyRel(map, quarter, writer), abs = path.join(root, rel);
  const before = prev ?? readIf(abs), old = before ? parseQuarterly(before) : { covered: {}, sections: {} };
  const have = old.sections[month], { lines, seen } = newLines(root, section, have, old.covered[month], map);
  if (have && !lines.length) return { status: "unchanged", rel };
  let text = "", used = model, attempts = [];
  if (lines.length) {
    const r = await summarise({ lines, writer, model, routerUrl, open, backoffMs, sleep, skipModels, prompt: "quarterly.md", tool: "submit_month",
      words: WORDS_MAX, sentences: SENTENCES_MAX, level: "quarter", head: `Writer ${writer}, ${nameOf(month)} ${month.slice(0, 4)}, ${lines.length} lines.` });
    if (!r.ok) return { status: "failed", rel, failure: r.failure, attempts: r.attempts };
    const target = noExt(monthlyRel(map, month, writer));
    text = r.sentences.map((s) => {
      const weeks = [...new Set(s.refs.map((n) => lines[n - 1].monday))].sort();
      return `${s.text.trim()} ${weeks.map((w) => `[[${target}#^week-${w}]]`).join(" ")}`;
    }).join(" ");
    used = r.model; attempts = r.attempts;
  }
  const body = !have ? `> ## ${nameOf(month)} ${month.slice(0, 4)}\n${text ? "> " + text : NOTHING}` : !text ? have : have.endsWith(NOTHING) ? have.slice(0, -NOTHING.length) + "> " + text : `${have}\n>\n> ${text}`;
  const markdown = renderQuarterly({ quarter, writer, covered: { ...old.covered, [month]: seen }, sections: { ...old.sections, [month]: body }, model: used, generated: stamp(now), map });
  if (!dryRun) { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, markdown); }
  return { status: have ? "appended" : "written", rel, markdown, attempts, usedModel: used };
}

/** A quarter as it would be written from nothing, with every month of it that is over. Writes nothing. */
export async function previewQuarter({ root, writers, prefix = "", writer, quarter, today, map = currentMap(), ...rest }) {
  const have = new Set(monthlyFiles(root, writers, { map, prefix }).filter((f) => f.writer === writer).map((f) => f.month));
  const months = monthsOf(quarter).filter((m) => have.has(m) && m < today.slice(0, 7)), failures = [];
  let markdown = renderQuarterly({ quarter, writer, covered: {}, sections: {}, model: rest.model, generated: stamp(new Date()), map });
  for (const month of months) {
    const r = await quarterSection({ ...rest, map, root, section: { month, writer }, dryRun: true, prev: markdown });
    if (r.status === "failed") failures.push({ month, ...r.failure });
    else if (r.markdown) markdown = r.markdown;
  }
  return { markdown: months.length ? markdown : null, failures };
}

/** The pass that follows the monthly digests. */
export async function runQuarterly({ root, writers, prefix = "", today, model, routerUrl, map = currentMap(), open = realOpen, now = new Date(), all = false, date, failLog, backoffMs, sleep, breakerFile, breakerMs = 15 * 60e3 }) {
  const breaker = breakerFile ? loadBreaker(breakerFile) : {}, skipModels = new Set(Object.entries(breaker).filter(([, v]) => Date.parse(v.until) > now.getTime()).map(([k]) => k));
  const wasOpen = new Set(skipModels), out = { written: 0, appended: 0, unchanged: 0, failed: 0, failures: [] };
  for (const s of pendingMonths(root, writers, { today, map, prefix, all: all || !!date }).filter((x) => !date || x.month === date.slice(0, 7))) {
    const r = await quarterSection({ root, section: s, model, routerUrl, map, open, now, backoffMs, sleep, skipModels });
    appendFailures(failLog, (r.attempts ?? []).map((a) => ({ at: stamp(new Date()), writer: s.writer, day: `${s.month}-01`, final: r.status === "failed" && a === r.attempts.at(-1), ...a })));
    out[r.status]++;
    if (r.status === "failed") out.failures.push({ writer: s.writer, day: `${s.month}-01`, class: r.failure?.class ?? "error", detail: r.failure?.detail });
  }
  const opened = [...skipModels].filter((m) => !wasOpen.has(m));
  if (breakerFile && opened.length) { for (const m of opened) breaker[m] = { until: new Date(now.getTime() + breakerMs).toISOString(), since: stamp(now) }; saveBreaker(breakerFile, breaker); }
  return out;
}
