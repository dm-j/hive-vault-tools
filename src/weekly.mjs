// Weekly digests: one file per ISO week (Monday start) per writer, one quoted block per day, written from that day's DAILY digest (never the raw
// transcripts). The model cites daily lines by number; code turns them into links to those lines (every level cites the level below), so a citation can never be invented.
// The file is its own state: `covered` in the front matter says how many daily lines each day's block was made from. Append-only, like the dailies.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { openSession as realOpen } from "./pi.mjs";
import { currentMap } from "./vault-map.mjs";
import { digestRel, parseModels, classifyError, isTransient, lastTurn, appendFailures, loadBreaker, saveBreaker } from "./digest.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const SENTENCES_MAX = 3, WORDS_MAX = 75, LINKS_PER_SENTENCE = 2;
const NOTHING = "> Nothing notable.";
const stamp = (d) => d.toISOString().replace(/\.\d+Z$/, "Z");
const clip = (x, n = 160) => String(x ?? "").replace(/\s+/g, " ").slice(0, n);
const VOICE = /\b(you|your|yours|we|our|let me|let's)\b|\bI\b|\bI'(?:m|ve|ll|d)\b/i;

export function weekOf(date) {
  const d = new Date(date + "T00:00:00Z"), i = (d.getUTCDay() + 6) % 7;
  return { monday: new Date(d.getTime() - i * 86400e3).toISOString().slice(0, 10), index: i, id: DAYS[i] };
}
export const weeklyRel = (map, monday, writer) => `${map.weekly}/${monday.slice(0, 4)}/Week Beginning ${monday}/${writer}.md`;

/** The lines of a daily digest (late arrivals included): { seq, text, links }. */
export function parseDaily(content) {
  const out = [];
  for (const line of content.split("\n")) {
    const m = /^- (.+?)((?:\s+\[\[[^\]]+\]\])+)\s+\^(\d{3,})\s*$/.exec(line);
    if (m && !m[1].startsWith("ENTITY: ")) out.push({ seq: Number(m[3]), text: m[1], links: m[2].match(/\[\[[^\]]+\]\]/g) });
  }
  return out;
}

/** The lines with `links` set to what the weekly cites: the daily digest line itself. */
const cite = (lines, rel) => lines.map((l) => ({ ...l, links: [`[[${rel.replace(/\.md$/, "")}#^${String(l.seq).padStart(3, "0")}]]`] }));

/** Existing weekly files that still cite transcripts: each run of links becomes the daily lines carrying them. A run with no match is left as it is. */
export function relinkWeekly({ root, writers, prefix = "", map = currentMap(), write = false }) {
  const out = { files: 0, changed: 0, links: 0, unmatched: 0 }, byFile = new Map();
  for (const d of dailyDigests(root, writers, { map, prefix })) {
    const abs = path.join(root, weeklyRel(map, weekOf(d.date).monday, d.writer));
    if (fs.existsSync(abs)) (byFile.get(abs) ?? byFile.set(abs, []).get(abs)).push(d);
  }
  for (const [abs, digests] of byFile) {
    const of = new Map();
    for (const d of digests) for (const l of parseDaily(fs.readFileSync(path.join(root, d.rel), "utf8")))
      for (const link of l.links) of.set(link, [...(of.get(link) ?? []), `[[${d.rel.replace(/\.md$/, "")}#^${String(l.seq).padStart(3, "0")}]]`]);
    const before = fs.readFileSync(abs, "utf8");
    const after = before.split("\n").map((line) => (!line.startsWith("> ") || line.startsWith("> ##") ? line : line.replace(/\[\[[^\]]+\]\](?: \[\[[^\]]+\]\])*/g, (run) => {
      const links = run.match(/\[\[[^\]]+\]\]/g);
      if (links.every((x) => x.startsWith(`[[${map.daily}/`))) return run;
      const found = [...new Set(links.map((x) => of.get(x)?.[0]).filter(Boolean))];
      if (!found.length) { out.unmatched++; return run; }
      out.links += found.length;
      return found.join(" ");
    }))).join("\n");
    out.files++;
    if (after !== before) { out.changed++; if (write) fs.writeFileSync(abs, after); }
  }
  return out;
}

/** An existing weekly file as { covered, blocks: { mon: "> ...\n> ..." } }. */
export function parseWeekly(content) {
  let covered = {}; try { covered = JSON.parse(/^covered: (.*)$/m.exec(content)?.[1] ?? "{}"); } catch { /* treated as empty */ }
  const blocks = {};
  let cur = [];
  for (const line of content.split("\n")) {
    const id = /^\^(mon|tue|wed|thu|fri|sat|sun)\s*$/.exec(line);
    if (id) { blocks[id[1]] = cur.join("\n"); cur = []; }
    else if (line.startsWith(">")) cur.push(line);
  }
  return { covered, blocks };
}

const dayOf = (monday, i) => new Date(Date.parse(monday + "T00:00:00Z") + i * 86400e3).toISOString().slice(0, 10);

export function renderWeekly({ monday, writer, covered, blocks, model, generated, map = currentMap() }) {
  const sources = DAYS.flatMap((d, i) => (d in covered ? [`  - "[[${digestRel(map, dayOf(monday, i), writer).replace(/\.md$/, "")}]]"`] : []));
  const fm = ["---", "kind: digest", "level: week", `week_beginning: ${monday}`, `week_ending: ${dayOf(monday, 6)}`, `writer: ${writer}`, "variant: weekly", `model: ${JSON.stringify(model ?? "")}`, `generated: ${generated}`,
    `days: ${sources.length}`, `covered: ${JSON.stringify(covered)}`, "sources:", ...sources, "---", "", `# Week Beginning ${monday}`, ""];
  return fm.join("\n") + "\n" + DAYS.filter((d) => blocks[d]).map((d) => `${blocks[d]}\n\n^${d}\n`).join("\n");
}

const header = (date) => `> ## ${NAMES[weekOf(date).index]} ${date}`;

/** Daily digests of this host's own writers: { date, writer, rel }. */
export function dailyDigests(root, writers, { map = currentMap(), prefix = "" } = {}) {
  const base = path.join(root, map.daily), own = new Set(writers), out = [];
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  for (const y of ls(base)) for (const m of ls(path.join(base, y.name))) for (const d of ls(path.join(base, y.name, m.name))) {
    const date = `${y.name}-${m.name}-${d.name}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    for (const f of ls(path.join(base, y.name, m.name, d.name))) {
      const writer = f.name.replace(/\.md$/, "");
      if (f.isFile() && f.name.endsWith(".md") && !f.name.startsWith(".") && (own.has(writer) || (prefix && writer.startsWith(prefix + "-")))) out.push({ date, writer, rel: digestRel(map, date, writer) });
    }
  }
  return out.sort((a, b) => (a.date + a.writer < b.date + b.writer ? -1 : 1));
}

/** Days whose block is missing or behind its daily digest. Per writer the OLDEST and the NEWEST, like the dailies; `all` for a bulk run by hand. */
export function pendingDays(root, digests, { today, map = currentMap(), all = false }) {
  const due = digests.filter((d) => {
    if (d.date >= today) return false;
    const w = weekOf(d.date), abs = path.join(root, weeklyRel(map, w.monday, d.writer));
    if (!fs.existsSync(abs)) return true;
    const { covered, blocks } = parseWeekly(fs.readFileSync(abs, "utf8"));
    const lines = parseDaily(fs.readFileSync(path.join(root, d.rel), "utf8"));
    return !blocks[w.id] || Math.max(0, ...lines.map((l) => l.seq)) > (covered[w.id] ?? 0);
  });
  if (all) return due;
  const by = new Map();
  for (const d of due) (by.get(d.writer) ?? by.set(d.writer, []).get(d.writer)).push(d);
  return [...by.values()].flatMap((g) => (g.length > 1 ? [g[0], g[g.length - 1]] : g));
}

export function validateWeek(draft, { max, words: limit = WORDS_MAX, sentences: most = SENTENCES_MAX }) {
  const s = draft?.sentences, errors = [];
  if (!Array.isArray(s)) return { ok: false, errors: ["sentences must be a list (empty if nothing is worth keeping)"] };
  if (s.length > most) errors.push(`${s.length} sentences, limit ${most}: keep only what matters most`);
  let words = 0;
  s.forEach((x, i) => {
    const label = `sentence ${i + 1}`, t = String(x?.text ?? "").trim();
    if (!t) { errors.push(`${label}: empty`); return; }
    words += t.split(/\s+/).length;
    if (/\[\[|\]\]|#\d+|\n/.test(t)) errors.push(`${label}: one line of plain prose; line numbers go in refs`);
    const v = VOICE.exec(t.replace(/"[^"]*"|“[^”]*”/g, " ")); if (v) errors.push(`${label}: speaks as a participant ("${v[0]}"); write neutral third person`);
    if (!Array.isArray(x.refs) || !x.refs.length) errors.push(`${label}: cites no line`);
    else for (const r of x.refs) if (!Number.isInteger(r) || r < 1 || r > max) errors.push(`${label}: #${r} is not a line you were shown`);
  });
  if (words > limit) errors.push(`${words} words in all, limit ${limit}`);
  return { ok: !errors.length, errors };
}

// One link from each cited line in turn, so every line a sentence rests on is represented before any line gets a second link.
function linksFor(refs, lines) {
  const lists = [...new Set(refs)].sort((a, b) => a - b).map((n) => lines[n - 1].links), out = [];
  for (let i = 0; out.length < LINKS_PER_SENTENCE && lists.some((l) => i < l.length); i++)
    for (const l of lists) if (i < l.length && out.length < LINKS_PER_SENTENCE && !out.includes(l[i])) out.push(l[i]);
  return out;
}
export const prose = (sentences, lines) => sentences.map((s) => `${s.text.trim()} ${linksFor(s.refs, lines).join(" ")}`).join(" ");

/** One model or a chain "a=>b" (the next is tried when one fails; only the last is retried). Returns { ok, sentences, model, attempts }. */
// The monthly pass uses the same call with its own prompt, tool and word limit.
export async function summarise({ lines, date, writer, model, routerUrl, open, backoffMs = [5000, 20000], sleep = (ms) => new Promise((r) => setTimeout(r, ms)), skipModels = new Set(),
  prompt = "weekly.md", tool = "submit_week", words = WORDS_MAX, sentences = SENTENCES_MAX, head = `Writer ${writer}, day ${date}, ${lines.length} lines.`, level = "week" }) {
  const system = fs.readFileSync(path.join(here, "../prompts", prompt), "utf8"), parsed = parseModels(model), chain = parsed.length ? parsed : [model], attempts = [];
  let failure = null;
  for (const [i, m] of chain.entries()) {
    const last = i === chain.length - 1, waits = last ? backoffMs : [];
    if (!last && skipModels.has(m)) continue;
    for (let attempt = 1; ; attempt++) {
      let accepted = null, submits = 0, session = null, dispose = () => {}, fail = null, rejected = "";
      const factory = (pi) => pi.registerTool({
        name: tool, label: "Submit summary", description: "Submit the summary. Rejected submissions list what to fix.",
        parameters: Type.Object({ sentences: Type.Array(Type.Object({ text: Type.String(), refs: Type.Array(Type.Number()) })) }),
        async execute(_id, p) {
          if (++submits > 4) throw new Error("too many rejected submissions");
          const v = validateWeek(p, { max: lines.length, words, sentences });
          if (!v.ok) { rejected = v.errors.join(" | "); throw new Error("REJECTED:\n- " + v.errors.join("\n- ")); }
          accepted = p.sentences;
          return { content: [{ type: "text", text: "Accepted. Reply with one word." }], details: {} };
        },
      });
      try {
        ({ session, dispose } = await open({ tools: [tool], factory, systemPrompt: system, model: m, routerUrl }));
        await session.prompt(`${head}\n\n` + lines.map((l, n) => `#${n + 1} ${l.text}`).join("\n"));
        if (!accepted) {
          const t = lastTurn(session);
          fail = t.stopReason === "error" || t.stopReason === "aborted" ? classifyError(t.errorMessage ?? t.stopReason) : { class: rejected ? "rejected" : "no-submission", detail: clip(rejected || `no valid ${tool}`) };
        }
      } catch (e) {
        fail = /^REJECTED|too many rejected/.test(String(e?.message)) ? { class: "rejected", detail: clip(e.message) } : classifyError(e);
      } finally { dispose(); }
      if (accepted) return { ok: true, sentences: accepted, model: m, attempts };
      failure = fail;
      attempts.push({ ...fail, level, model: m, attempt });
      if (!isTransient(fail) || attempt > waits.length) break;
      await sleep(waits[attempt - 1]);
    }
    if (!last && ["connection", "timeout", "http"].includes(failure.class)) skipModels.add(m);
  }
  return { ok: false, failure, attempts };
}

/** Write (or extend) one day's block. Returns { status: written | appended | unchanged | failed, rel, markdown }. dryRun writes nothing. */
export async function weekDay({ root, digest, model, routerUrl, map = currentMap(), open = realOpen, now = new Date(), backoffMs, sleep, skipModels, dryRun = false, prev }) {
  const w = weekOf(digest.date), rel = weeklyRel(map, w.monday, digest.writer), abs = path.join(root, rel);
  const before = prev ?? (fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null);
  const old = before ? parseWeekly(before) : { covered: {}, blocks: {} };
  const all = parseDaily(fs.readFileSync(path.join(root, digest.rel), "utf8")), have = old.blocks[w.id];
  const lines = cite(have ? all.filter((l) => l.seq > (old.covered[w.id] ?? 0)) : all, digest.rel), top = Math.max(0, ...all.map((l) => l.seq));
  if (have && !lines.length) return { status: "unchanged", rel };
  let text = "", used = model, attempts = [];
  if (lines.length) {
    const r = await summarise({ lines, date: digest.date, writer: digest.writer, model, routerUrl, open, backoffMs, sleep, skipModels });
    if (!r.ok) return { status: "failed", rel, failure: r.failure, attempts: r.attempts };
    text = prose(r.sentences, lines); used = r.model; attempts = r.attempts;
  }
  const block = !have ? `${header(digest.date)}\n${text ? "> " + text : NOTHING}` : !text ? have : have.endsWith(NOTHING) ? have.slice(0, -NOTHING.length) + "> " + text : `${have}\n>\n> ${text}`;
  const markdown = renderWeekly({ monday: w.monday, writer: digest.writer, covered: { ...old.covered, [w.id]: top }, blocks: { ...old.blocks, [w.id]: block }, model: used, generated: stamp(now), map });
  if (!dryRun) { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, markdown); }
  return { status: have ? "appended" : "written", rel, markdown, attempts, usedModel: used };
}

/** The whole week holding `date`, as it would be written from nothing. Writes nothing. */
export async function previewWeek({ root, digests, date, writer, ...rest }) {
  const monday = weekOf(date).monday, failures = [];
  let markdown = renderWeekly({ monday, writer, covered: {}, blocks: {}, model: rest.model, generated: stamp(new Date()), map: rest.map });
  for (const digest of digests.filter((d) => d.writer === writer && weekOf(d.date).monday === monday)) {
    const r = await weekDay({ ...rest, root, digest, dryRun: true, prev: markdown });
    if (r.status === "failed") failures.push({ day: digest.date, ...r.failure });
    else if (r.markdown) markdown = r.markdown;
  }
  return { markdown, failures };
}

/** The pass that follows the daily digests. */
export async function runWeekly({ root, writers, prefix = "", today, model, routerUrl, map = currentMap(), open = realOpen, now = new Date(), all = false, date, failLog, backoffMs, sleep, breakerFile, breakerMs = 15 * 60e3 }) {
  const breaker = breakerFile ? loadBreaker(breakerFile) : {}, skipModels = new Set(Object.entries(breaker).filter(([, v]) => Date.parse(v.until) > now.getTime()).map(([k]) => k));
  const wasOpen = new Set(skipModels), out = { written: 0, appended: 0, unchanged: 0, failed: 0, failures: [] };
  for (const d of pendingDays(root, dailyDigests(root, writers, { map, prefix }), { today, map, all: all || !!date }).filter((x) => !date || x.date === date)) {
    const r = await weekDay({ root, digest: d, model, routerUrl, map, open, now, backoffMs, sleep, skipModels });
    appendFailures(failLog, (r.attempts ?? []).map((a) => ({ at: stamp(new Date()), writer: d.writer, day: d.date, final: r.status === "failed" && a === r.attempts.at(-1), ...a })));
    out[r.status]++;
    if (r.status === "failed") out.failures.push({ writer: d.writer, day: d.date, class: r.failure?.class ?? "error", detail: r.failure?.detail });
  }
  const opened = [...skipModels].filter((m) => !wasOpen.has(m));
  if (breakerFile && opened.length) { for (const m of opened) breaker[m] = { until: new Date(now.getTime() + breakerMs).toISOString(), since: stamp(now) }; saveBreaker(breakerFile, breaker); }
  return out;
}
