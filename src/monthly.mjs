// Monthly digests: one file per calendar month per writer, one quoted section per ISO week, written from that week's WEEKLY digest. A month holds only its own
// days, so a week across a boundary has a section in both months, under the same name (its Monday). The model cites weekly sentences by number; code writes
// links to the weekly file and day block they came from. The file is its own state: `covered` counts the weekly sentences each section was made from.
import fs from "node:fs";
import path from "node:path";
import { appendFailures, loadBreaker, saveBreaker } from "./digest.mjs";
import { openSession as realOpen } from "./pi.mjs";
import { currentMap } from "./vault-map.mjs";
import { DAYS, weekOf, weeklyRel, parseWeekly, dailyDigests, pendingDays, summarise } from "./weekly.mjs";

export const WORDS_MAX = 80;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const NOTHING = "> Nothing notable.";
const stamp = (d) => d.toISOString().replace(/\.\d+Z$/, "Z");
const dayOf = (monday, i) => new Date(Date.parse(monday + "T00:00:00Z") + i * 86400e3).toISOString().slice(0, 10);
const noExt = (rel) => rel.replace(/\.md$/, "");

export const monthlyRel = (map, month, writer) => `${map.monthly}/${month.slice(0, 4)}/${month}/${writer}.md`;
/** The day ids and dates of the week starting `monday` that fall in `month`. */
export const daysIn = (monday, month) => DAYS.map((id, i) => ({ id, date: dayOf(monday, i) })).filter((d) => d.date.startsWith(month));

/** The sentences of one weekly day block: a sentence is the text before a run of links. */
export function sentencesOf(block = "") {
  const text = block.split("\n").filter((l) => l.startsWith(">") && !l.startsWith("> ##")).map((l) => l.replace(/^>\s?/, "")).join(" ");
  return [...text.matchAll(/(.*?)((?:\s*\[\[[^\]]+\]\])+)/g)].map((m) => m[1].trim()).filter(Boolean);
}

/** An existing monthly file as { covered: { monday: { day: n } }, sections: { monday: "> ..." } }. */
export function parseMonthly(content) {
  let covered = {}; try { covered = JSON.parse(/^covered: (.*)$/m.exec(content)?.[1] ?? "{}"); } catch { /* treated as empty */ }
  const sections = {};
  let cur = [];
  for (const line of content.split("\n")) {
    const id = /^\^week-(\d{4}-\d{2}-\d{2})\s*$/.exec(line);
    if (id) { sections[id[1]] = cur.join("\n"); cur = []; }
    else if (line.startsWith(">")) cur.push(line);
  }
  return { covered, sections };
}

export function renderMonthly({ month, writer, covered, sections, model, generated, map = currentMap() }) {
  const mondays = Object.keys(sections).sort();
  const fm = ["---", "kind: digest", "level: month", `month: ${month}`, `writer: ${writer}`, "variant: monthly", `model: ${JSON.stringify(model ?? "")}`, `generated: ${generated}`,
    `weeks: ${mondays.length}`, `covered: ${JSON.stringify(covered)}`, "sources:", ...mondays.map((m) => `  - "[[${noExt(weeklyRel(map, m, writer))}]]"`), "---", "",
    `# ${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`, ""];
  return fm.join("\n") + "\n" + mondays.map((m) => `${sections[m]}\n\n^week-${m}\n`).join("\n");
}

/** Every week that has a weekly digest of this host's own writers: { monday, writer }. */
export function weeklyFiles(root, writers, { map = currentMap(), prefix = "" } = {}) {
  const base = path.join(root, map.weekly), own = new Set(writers), out = [];
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  for (const y of ls(base)) for (const w of ls(path.join(base, y.name))) {
    const monday = /^Week Beginning (\d{4}-\d{2}-\d{2})$/.exec(w.name)?.[1];
    if (!monday) continue;
    for (const f of ls(path.join(base, y.name, w.name))) {
      const writer = f.name.replace(/\.md$/, "");
      if (f.isFile() && f.name.endsWith(".md") && !f.name.startsWith(".") && (own.has(writer) || (prefix && writer.startsWith(prefix + "-")))) out.push({ monday, writer });
    }
  }
  return out.sort((a, b) => (a.monday + a.writer < b.monday + b.writer ? -1 : 1));
}

const readIf = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);

/** The weekly sentences of one section that the monthly file has not used yet, and the counts once it has. */
function newLines(root, { monday, month, writer }, have, covered, map) {
  const { blocks } = parseWeekly(fs.readFileSync(path.join(root, weeklyRel(map, monday, writer)), "utf8"));
  const lines = [], seen = {};
  let present = 0;
  for (const { id } of daysIn(monday, month)) {
    if (!blocks[id]) continue;
    present++;
    const all = sentencesOf(blocks[id]);
    seen[id] = all.length;
    for (const text of all.slice(have ? (covered?.[id] ?? 0) : 0)) lines.push({ day: id, text });
  }
  return { lines, seen, present };
}

/**
 * Sections to write. One is due when its last day in the month is past, the weekly has caught up with the daily digests of those days, and it is missing or
 * behind. Per writer the OLDEST and the NEWEST, like the other levels; `all` for a bulk run by hand.
 */
export function pendingSections(root, writers, { today, map = currentMap(), prefix = "", all = false }) {
  const behind = new Set(pendingDays(root, dailyDigests(root, writers, { map, prefix }), { today, map, all: true }).map((d) => `${d.writer}|${d.date}`));
  const due = [];
  for (const { monday, writer } of weeklyFiles(root, writers, { map, prefix })) {
    for (const month of new Set([monday.slice(0, 7), dayOf(monday, 6).slice(0, 7)])) {
      const days = daysIn(monday, month);
      if (days.at(-1).date >= today || days.some((d) => behind.has(`${writer}|${d.date}`))) continue;
      const before = readIf(path.join(root, monthlyRel(map, month, writer))), old = before ? parseMonthly(before) : { covered: {}, sections: {} };
      const have = old.sections[monday], { lines, present } = newLines(root, { monday, month, writer }, have, old.covered[monday], map);
      if (present && (!have || lines.length)) due.push({ month, monday, writer, first: days[0].date });
    }
  }
  due.sort((a, b) => (a.first + a.writer < b.first + b.writer ? -1 : 1));
  if (all) return due;
  const by = new Map();
  for (const s of due) (by.get(s.writer) ?? by.set(s.writer, []).get(s.writer)).push(s);
  return [...by.values()].flatMap((g) => (g.length > 1 ? [g[0], g[g.length - 1]] : g));
}

const span = (section) => { const d = daysIn(section.monday, section.month); return `${d[0].date} to ${d.at(-1).date}`; };

/** Write (or extend) one week's section of a month. Returns { status: written | appended | unchanged | failed, rel, markdown }. dryRun writes nothing. */
export async function monthSection({ root, section, model, routerUrl, map = currentMap(), open = realOpen, now = new Date(), backoffMs, sleep, skipModels, dryRun = false, prev }) {
  const { month, monday, writer } = section, rel = monthlyRel(map, month, writer), abs = path.join(root, rel);
  const before = prev ?? readIf(abs), old = before ? parseMonthly(before) : { covered: {}, sections: {} };
  const have = old.sections[monday], { lines, seen } = newLines(root, section, have, old.covered[monday], map);
  if (have && !lines.length) return { status: "unchanged", rel };
  let text = "", used = model, attempts = [];
  if (lines.length) {
    const r = await summarise({ lines: lines.map((l) => ({ text: `(${l.day}) ${l.text}` })), writer, model, routerUrl, open, backoffMs, sleep, skipModels,
      prompt: "monthly.md", tool: "submit_section", words: WORDS_MAX, level: "month", head: `Writer ${writer}, ${span(section)}, ${lines.length} lines.` });
    if (!r.ok) return { status: "failed", rel, failure: r.failure, attempts: r.attempts };
    const target = noExt(weeklyRel(map, monday, writer));
    text = r.sentences.map((s) => {
      const days = DAYS.filter((d) => s.refs.some((n) => lines[n - 1].day === d));
      return `${s.text.trim()} ${days.map((d) => `[[${target}#^${d}]]`).join(" ")}`;
    }).join(" ");
    used = r.model; attempts = r.attempts;
  }
  const body = !have ? `> ## Week Beginning ${monday}\n${text ? "> " + text : NOTHING}` : !text ? have : have.endsWith(NOTHING) ? have.slice(0, -NOTHING.length) + "> " + text : `${have}\n>\n> ${text}`;
  const markdown = renderMonthly({ month, writer, covered: { ...old.covered, [monday]: seen }, sections: { ...old.sections, [monday]: body }, model: used, generated: stamp(now), map });
  if (!dryRun) { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, markdown); }
  return { status: have ? "appended" : "written", rel, markdown, attempts, usedModel: used };
}

/** A month as it would be written from nothing, with every week of it that is over. Writes nothing. */
export async function previewMonth({ root, writers, prefix = "", writer, month, today, map = currentMap(), ...rest }) {
  const sections = weeklyFiles(root, writers, { map, prefix })
    .filter((w) => w.writer === writer && daysIn(w.monday, month).length && daysIn(w.monday, month).at(-1).date < today)
    .map((w) => ({ ...w, month }));
  const failures = [];
  let markdown = renderMonthly({ month, writer, covered: {}, sections: {}, model: rest.model, generated: stamp(new Date()), map });
  for (const section of sections) {
    const r = await monthSection({ ...rest, map, root, section, dryRun: true, prev: markdown });
    if (r.status === "failed") failures.push({ week: section.monday, ...r.failure });
    else if (r.markdown) markdown = r.markdown;
  }
  return { markdown: sections.length ? markdown : null, failures };
}

/** The pass that follows the weekly digests. */
export async function runMonthly({ root, writers, prefix = "", today, model, routerUrl, map = currentMap(), open = realOpen, now = new Date(), all = false, date, failLog, backoffMs, sleep, breakerFile, breakerMs = 15 * 60e3 }) {
  const breaker = breakerFile ? loadBreaker(breakerFile) : {}, skipModels = new Set(Object.entries(breaker).filter(([, v]) => Date.parse(v.until) > now.getTime()).map(([k]) => k));
  const wasOpen = new Set(skipModels), out = { written: 0, appended: 0, unchanged: 0, failed: 0, failures: [] };
  const holds = (s) => s.monday === weekOf(date).monday && s.month === date.slice(0, 7);
  for (const s of pendingSections(root, writers, { today, map, prefix, all: all || !!date }).filter((x) => !date || holds(x))) {
    const r = await monthSection({ root, section: s, model, routerUrl, map, open, now, backoffMs, sleep, skipModels });
    appendFailures(failLog, (r.attempts ?? []).map((a) => ({ at: stamp(new Date()), writer: s.writer, day: s.first, final: r.status === "failed" && a === r.attempts.at(-1), ...a })));
    out[r.status]++;
    if (r.status === "failed") out.failures.push({ writer: s.writer, day: s.first, class: r.failure?.class ?? "error", detail: r.failure?.detail });
  }
  const opened = [...skipModels].filter((m) => !wasOpen.has(m));
  if (breakerFile && opened.length) { for (const m of opened) breaker[m] = { until: new Date(now.getTime() + breakerMs).toISOString(), since: stamp(now) }; saveBreaker(breakerFile, breaker); }
  return out;
}
