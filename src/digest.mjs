// Daily digests of a host's OWN agents' transcripts. Pure helpers (no model here except runDigest through an injected `open`):
// which writer-days exist and are due, parsing a transcript into numbered blocks, the validator, and rendering with real wikilinks.
// The model cites blocks by number; code turns numbers into `[[transcript#^block-id]]`, so a citation can never be invented.
import { claim, isClaimed, ignoreProblem } from "./claim.mjs";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { Type } from "typebox";
import { openSession as realOpen } from "./pi.mjs";
import { currentMap } from "./vault-map.mjs";
import { parseTranscript, renderBlock } from "./transcript.mjs";
import { renderFrontmatter } from "./manager/fm.mjs";
import { MENTION_PROMPT, validateMentions, mergeMentions, mentionText, entityPages } from "./mentions.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const text = (t) => ({ content: [{ type: "text", text: t }], details: {} });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const wordCount = (s) => String(s).replace(/\[\[[^\]]*\]\]/g, " ").split(/\s+/).filter(Boolean).length;

const WRITER_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const DEFAULT_VARIANT = "memory";            // adopted 2026-11-24 (retrieval test: 12/12 with item-level citations)
export const VARIANTS_DIR = path.join(here, "../prompts/digest");
export const listVariants = () => fs.readdirSync(VARIANTS_DIR).filter((f) => f.endsWith(".md") && !f.startsWith("_")).map((f) => f.slice(0, -3)).sort();

// ---- which writer-days exist -----------------------------------------------------------------------------------------------

/**
 * Transcript days for the writers THIS host owns, and nothing else. Layout: <transcripts>/YYYY/MM/DD/<writer>/<conversation>.md.
 * A writer folder that is not in `writers` belongs to another host (it arrived by sync) and is never read, so two hosts can never
 * digest the same thing and a partition can heal without conflicts. A day is read from the live folder and the archive together.
 * Returns { days: [{date, writer, files, live}], foreign: [writer...], unclaimed: [{date, writer}] }; `live` are the files not yet sealed.
 * A day is this machine's only if its live or archive folder holds the marker (claim.mjs); others are reported as unclaimed and left alone.
 */
export function writerDays(root, writers, { map = currentMap(), prefix = "" } = {}) {
  // `prefix` (this host's and tenant's writer-id prefix, e.g. hive-maple) adds every writer folder named <prefix>-<agent>: an agent made after the
  // host was declared is still this host's own, and another host's folders have a different prefix, so they stay foreign.
  const own = new Set(writers), byDay = new Map(), foreign = new Set();
  const mine = (n) => own.has(n) || (prefix !== "" && n.startsWith(prefix + "-") && n.length > prefix.length + 1 && WRITER_RE.test(n));
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  for (const role of ["transcripts", "live"]) {
    const base = path.join(root, map[role]);
    for (const y of ls(base)) for (const m of ls(path.join(base, y.name))) for (const d of ls(path.join(base, y.name, m.name))) {
      if (!d.isDirectory()) continue;
      const date = `${y.name}-${m.name}-${d.name}`; if (!DAY.test(date)) continue;
      for (const w of ls(path.join(base, y.name, m.name, d.name))) {
        if (!w.isDirectory()) continue;
        if (!mine(w.name)) { foreign.add(w.name); continue; }
        const dir = path.join(base, y.name, m.name, d.name, w.name);
        const files = ls(dir).filter((f) => f.isFile() && f.name.endsWith(".md") && !f.name.startsWith(".")).map((f) => `${map[role]}/${y.name}/${m.name}/${d.name}/${w.name}/${f.name}`);
        if (!files.length) continue;
        const key = `${date} ${w.name}`, day = byDay.get(key) ?? byDay.set(key, { date, writer: w.name, files: [], live: [], claimed: false }).get(key);
        day.claimed ||= isClaimed(dir);
        day.files.push(...files); if (role === "live") day.live.push(...files);
      }
    }
  }
  const days = [], unclaimed = [];
  for (const { claimed, ...d } of [...byDay.values()].sort((a, b) => (a.date + a.writer < b.date + b.writer ? -1 : 1))) {
    d.files.sort(); d.live.sort();
    if (claimed) days.push(d); else unclaimed.push({ date: d.date, writer: d.writer });
  }
  return { days, unclaimed, foreign: [...foreign].sort() };
}

/** The writers with a transcript day claimed by this machine: the levels above the daily are built only for these. */
export const ownedWriters = (root, writers, prefix = "", map = currentMap()) => (ignoreProblem(root) ? [] : [...new Set(writerDays(root, writers, { map, prefix }).days.map((d) => d.writer))]);

/** While digests are stopped, say so in the vault, where the owner and the agent will see it; take the note away once fixed. */
export function noteIgnoreProblem(root, map = currentMap(), now = new Date()) {
  const host = os.hostname().toLowerCase().replace(/[^a-z0-9-]+/g, "-"), id = `q-digest-stignore-${host}`;
  const file = path.join(root, map.registry, "Questions", `${id.slice(2)}.md`), problem = ignoreProblem(root);
  if (!problem) fs.rmSync(file, { force: true });
  else if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, renderFrontmatter({ id, kind: "question", status: "open", created: stamp(now), source: "digest" }) + `# Digests are stopped on ${host}\n\n${problem}\n`);
  }
  return problem;
}

/** Claim every transcript folder of these writers that exists here now (folders from before the marker, or a handover). */
export function claimAll(root, writers, { map = currentMap(), prefix = "" } = {}) {
  const blocked = ignoreProblem(root);
  if (blocked) return { claimed: 0, folders: [], blocked };
  const seen = writerDays(root, writers, { map, prefix }), folders = [];
  for (const { date, writer } of [...seen.days, ...seen.unclaimed]) {
    for (const role of ["live", "transcripts"]) {
      const rel = `${map[role]}/${date.replaceAll("-", "/")}/${writer}`;
      if (fs.existsSync(path.join(root, rel)) && claim(path.join(root, rel))) folders.push(rel);
    }
  }
  return { claimed: folders.length, folders };
}

// ---- sealing: move a finished day from live to the archive, before it is digested, so every citation names the file where it stays ----

/** Append to `dest` the blocks of `text` it does not already hold (by block id). A dest that does not exist gets the whole text. */
function mergeTranscript(dest, text) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!fs.existsSync(dest)) { fs.writeFileSync(dest, text); return; }
  const old = fs.readFileSync(dest, "utf8"), have = new Set(parseTranscript(old).blocks.map((b) => b.id));
  const add = parseTranscript(text).blocks.filter((b) => !have.has(b.id)).map((b) => renderBlock(b) + "\n").join("");
  if (add) fs.appendFileSync(dest, (old.endsWith("\n\n") ? "" : old.endsWith("\n") ? "\n" : "\n\n") + add);
}

/** A run killed while sealing can leave a live file renamed aside, where nothing would see it. Put any back (one digester at a time). */
export function recoverSealing(root, map = currentMap()) {
  const walk = (dir) => {
    let entries = []; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name), left = e.isFile() && /^\.(.+\.md)\.sealing$/.exec(e.name);
      if (e.isDirectory()) walk(p);
      else if (left) { mergeTranscript(path.join(dir, left[1]), fs.readFileSync(p, "utf8")); fs.rmSync(p); }
    }
  };
  walk(path.join(root, map.live));
}

/**
 * Move the day's live files into the archive. Returns { day, undo }: the day with archive paths, and a function that puts everything
 * back (for a digest that failed: the day must stay searchable). A file is renamed aside before it is read, so a message appended
 * meanwhile starts a new live file and is not lost. A crash part way leaves blocks that the next run merges without duplicating.
 */
export function sealDay(root, day, map = currentMap()) {
  const moved = [];
  const undo = () => {
    for (const m of moved.reverse()) {
      mergeTranscript(path.join(root, m.live), m.text);
      if (m.before === null) fs.rmSync(path.join(root, m.archive), { force: true });
      else fs.writeFileSync(path.join(root, m.archive), m.before);
      fs.rmSync(m.aside, { force: true });
    }
    moved.length = 0;
  };
  const files = new Set(day.files.filter((f) => !day.live?.includes(f)));
  try {
    for (const live of day.live ?? []) {
      const archive = map.transcripts + live.slice(map.live.length), dest = path.join(root, archive);
      const aside = path.join(root, path.dirname(live), `.${path.basename(live)}.sealing`);
      fs.renameSync(path.join(root, live), aside);
      const text = fs.readFileSync(aside, "utf8"), before = fs.existsSync(dest) ? fs.readFileSync(dest, "utf8") : null;
      moved.push({ live, archive, aside, text, before });
      mergeTranscript(dest, text);
      claim(path.dirname(dest));
      files.add(archive);
    }
  } catch (e) { undo(); throw e; }
  const done = () => { for (const m of moved) fs.rmSync(m.aside, { force: true }); };
  return { day: { ...day, files: [...files].sort(), live: [] }, undo, done };
}

export const inputHash = (root, files) => sha(files.map((f) => f + "\0" + sha(fs.readFileSync(path.join(root, f)))).join("\n")).slice(0, 16);

/**
 * Days due for a digest: strictly before today in `zone` (a day is final once local midnight has passed), not already digested with the
 * same input. Per writer the OLDEST and the NEWEST due day (design 2026-11-19): the present stays current, a backlog drains one night at a time.
 */
export function dueDays(root, days, ledger = {}, { today, graceOk = true } = {}) {
  const due = days.filter((d) => d.date < today && graceOk && (d.live?.length > 0 || ledger[`${d.date}|${d.writer}`]?.input !== inputHash(root, d.files)));
  const byWriter = new Map();
  for (const d of due) (byWriter.get(d.writer) ?? byWriter.set(d.writer, []).get(d.writer)).push(d);
  const out = [];
  for (const [, g] of byWriter) { g.sort((a, b) => (a.date < b.date ? -1 : 1)); out.push(g[0]); if (g.length > 1) out.push(g[g.length - 1]); }
  return out;
}

export const todayIn = (zone, now = new Date()) => new Intl.DateTimeFormat("sv", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

// ---- parsing ---------------------------------------------------------------------------------------------------------------

/** Blocks of one transcript file: "> **Who — time**" quote, then a `^id` line. */
export function parseBlocks(file, content) {
  const blocks = [], noExt = file.replace(/\.md$/, "");
  let cur = [];
  for (const line of content.split("\n")) {
    const id = /^\^([A-Za-z0-9_-]+)\s*$/.exec(line);
    if (id) {
      if (cur.length) {
        const head = /^>\s*\*\*(.+?)\s+[—-]\s+([0-9T:+-]+)\*\*\s*$/.exec(cur[0]);
        const body = cur.slice(head ? 1 : 0).map((l) => l.replace(/^>\s?/, "")).join("\n").trim();
        blocks.push({ file: noExt, id: id[1], who: head?.[1] ?? "?", ts: head?.[2] ?? "", body });
      }
      cur = [];
    } else if (line.startsWith(">")) cur.push(line);
  }
  return blocks;
}

export function loadBlocks(root, files) {
  const all = [];
  for (const f of files) for (const b of parseBlocks(f, fs.readFileSync(path.join(root, f), "utf8"))) all.push({ ...b, n: all.length + 1, noise: !/[\p{L}\p{N}]/u.test(b.body) });
  return all;
}

/** A block with no letter or digit in it (emoji, hearts, thumbs-up) is noise: numbered like the rest, but never shown to the model. */
/** Split into chunks of at most maxChars (never inside a block). Numbering stays global. */
export function chunkBlocks(blocks, maxChars = 36000) {
  const chunks = []; let cur = [], size = 0;
  for (const b of blocks) {
    const len = b.body.length + 60;
    if (cur.length && size + len > maxChars) { chunks.push(cur); cur = []; size = 0; }
    cur.push(b); size += len;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

export const showBlock = (b) => `#${b.n} ${b.who} ${b.ts.slice(11, 16) || ""}\n${b.body}`;

// ---- validation, merge, render ---------------------------------------------------------------------------------------------

const VOICE = /\b(you|your|yours|we|our|let me|let's)\b|\bI\b|\bI'(?:m|ve|ll|d)\b/i;
export const ITEM_MAX_WORDS = 60;

export function validateDigest(draft, { max }) {
  const errors = [], secs = draft?.sections;
  if (!Array.isArray(secs)) return { ok: false, errors: ["sections must be a list (empty if the day holds nothing worth keeping)"] };
  secs.forEach((s, si) => {
    if (!s || typeof s.title !== "string" || !s.title.trim()) { errors.push(`section ${si + 1}: needs a title`); return; }
    if (!Array.isArray(s.items) || !s.items.length) { errors.push(`section "${s.title}": no items (omit the section)`); return; }
    s.items.forEach((it, i) => {
      const label = `"${s.title}" item ${i + 1}`;
      if (!it || typeof it.text !== "string" || !it.text.trim()) { errors.push(`${label}: empty`); return; }
      if (/\[\[|\]\]/.test(it.text)) errors.push(`${label}: no links in the text; put block numbers in refs`);
      if (/\n/.test(it.text.trim())) errors.push(`${label}: one line only`);
      if (/#\d+/.test(it.text)) errors.push(`${label}: no block numbers in the text; they belong in refs`);
      if (wordCount(it.text) > ITEM_MAX_WORDS) errors.push(`${label}: ${wordCount(it.text)} words, limit ${ITEM_MAX_WORDS}`);
      const v = VOICE.exec(it.text.replace(/"[^"]*"|“[^”]*”/g, " ")); if (v) errors.push(`${label}: speaks as a participant ("${v[0]}"); write neutral third person`);
      if (!Array.isArray(it.refs) || !it.refs.length) errors.push(`${label}: cites no block`);
      else for (const r of it.refs) if (!Number.isInteger(r) || r < 1 || r > max) errors.push(`${label}: #${r} is not a block you were shown`);
    });
  });
  return { ok: errors.length === 0, errors };
}

export function mergeSections(parts) {
  const by = new Map();
  for (const secs of parts) for (const s of secs) {
    const k = s.title.trim().toLowerCase();
    if (!by.has(k)) by.set(k, { title: s.title.trim(), items: [] });
    by.get(k).items.push(...s.items);
  }
  return [...by.values()];
}

export const blocksHash = (blocks, n) => sha(blocks.slice(0, n).map((b) => b.id + "\0" + b.body).join("\n")).slice(0, 16);
const link = (b) => `[[${b.file}#^${b.id}]]`;
// A digest line carries its own type: "- PREFERENCE: <one claim> <citations> ^007". No section headers: a header can sit many lines away from the item it
// describes, and a line that has to be read under its header is not a self-contained unit for search (Thunderdome, 2026-12: same answer quality, ~40% fewer
// search calls when the type of information precedes the line). Each item is ONE line in the file, however long: never wrap it.
const LABELS = { summary: "SUMMARY", decisions: "DECISION", actions: "ACTION", open: "OPEN", preferences: "PREFERENCE", facts: "FACT", corrections: "CORRECTION", events: "EVENT" };
export const labelOf = (title) => LABELS[String(title).trim().toLowerCase()] ?? (String(title).trim().toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "ITEM");
export function renderDigest(sections, blocks, meta, { seqStart = 1, mentions = [] } = {}) {
  const byN = new Map(blocks.map((b) => [b.n, b]));
  const cited = new Set(sections.flatMap((s) => s.items.flatMap((i) => i.refs)));
  const fm = ["---", "kind: digest", "level: day", `date: ${meta.date}`, `writer: ${meta.writer}`, `variant: ${meta.variant}`, `model: ${JSON.stringify(meta.model ?? "")}`,
    `generated: ${meta.generated}`, `input: ${meta.input}`, `blocks: ${blocks.length}`, `blocks_hash: ${blocksHash(blocks, blocks.length)}`, `noise_blocks: ${meta.noise ?? 0}`, "sources:", ...[...new Set(blocks.map((b) => b.file))].map((f) => `  - "[[${f}]]"`), "---", ""];
  const body = [`# Digest ${meta.date} ${meta.writer}`, ""];
  let seq = seqStart - 1;                                          // every item gets a block id (^001, ^002, ...: the original digester form) so a digest line can itself be cited
  for (const m of mentions) body.push(`- ENTITY: ${mentionText(m)} ${m.refs.map((n) => link(byN.get(n))).join(" ")} ^${String(++seq).padStart(3, "0")}`);   // whom the day names, at the start
  if (mentions.length) body.push("");
  for (const s of sections) {
    const label = labelOf(s.title);
    for (const it of s.items) body.push(`- ${label}: ${it.text.trim().replace(/\s+/g, " ")} ${[...new Set(it.refs)].sort((a, b) => a - b).map((n) => link(byN.get(n))).join(" ")} ^${String(++seq).padStart(3, "0")}`);
  }
  body.push("");
  if (!sections.length) body.push("Nothing worth keeping.", "");
  return { markdown: fm.join("\n") + "\n" + body.join("\n"), stats: { noise: meta.noise ?? 0, sections: sections.length, items: sections.reduce((n, s) => n + s.items.length, 0), blocks: blocks.length, blocksCited: cited.size, words: body.join(" ").split(/\s+/).length } };
}

export const digestRel = (map, date, writer) => `${map.daily}/${date.slice(0, 4)}/${date.slice(5, 7)}/${date.slice(8, 10)}/${writer}.md`;

// ---- why a digest failed ----------------------------------------------------------------------------------------------------
// Every failed model attempt gets a class and a SHORT detail: never the prompt or any transcript text (provider error bodies are cut to 160 chars).
//   timeout | connection (DNS, refused, reset) | http (status in detail) | no-submission (the model never called submit_digest) | rejected (validation said no)
//   | error (anything else). timeout, connection and http 429/5xx are transient and are retried with a back-off; the rest are not.
const clip = (x, n = 160) => String(x ?? "").replace(/\s+/g, " ").slice(0, n);
export function classifyError(err) {
  const m = String(err?.message ?? err ?? ""), status = /\b([45]\d\d)\b/.exec(m)?.[1];
  if (/time(d)?[ -]?out|ETIMEDOUT|deadline/i.test(m)) return { class: "timeout", detail: clip(m) };
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|fetch failed|getaddrinfo|socket hang up|network/i.test(m)) return { class: "connection", detail: clip(m) };
  if (status || /\bHTTP\b/i.test(m)) return { class: "http", status: status ? Number(status) : undefined, detail: clip(m) };
  return { class: "error", detail: clip(m) };
}
export const isTransient = (f) => f.class === "timeout" || f.class === "connection" || (f.class === "http" && (f.status >= 500 || f.status === 429));
/** What the model's last turn looked like, from the session's own messages: no text of it is kept, only sizes and the stop reason. */
export function lastTurn(session) {
  const msgs = session?.messages ?? session?.state?.messages ?? [];
  const a = [...msgs].reverse().find((x) => x?.role === "assistant");
  if (!a) return { turns: 0 };
  const parts = Array.isArray(a.content) ? a.content : [];
  return { turns: msgs.filter((x) => x?.role === "assistant").length, stopReason: a.stopReason, errorMessage: a.errorMessage, chars: parts.filter((p) => p.type === "text").reduce((n, p) => n + String(p.text ?? "").length, 0), toolCalls: parts.filter((p) => p.type === "toolCall").length };
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const FAIL_LOG_MAX = 64 * 1024;
/** Append failed attempts to a small jsonl history (rotated once at 64 KB). Never throws: logging must not break a digest. */
export function appendFailures(file, lines) {
  if (!file || !lines.length) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size > FAIL_LOG_MAX) fs.renameSync(file, file + ".1"); } catch { /* none yet */ }
    fs.appendFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  } catch { /* best effort */ }
}
export function recentFailures(file, sinceMs, now = Date.now()) {
  const out = [];
  for (const f of [file + ".1", file]) { try { for (const l of fs.readFileSync(f, "utf8").split("\n")) { if (!l) continue; try { const r = JSON.parse(l); if (now - Date.parse(r.at) <= sinceMs) out.push(r); } catch { /* skip */ } } } catch { /* none */ } }
  return out;
}

// ---- the model step --------------------------------------------------------------------------------------------------------

export function loadPrompt(variant) {
  const f = path.join(VARIANTS_DIR, `${variant}.md`);
  if (!/^[a-z0-9-]+$/.test(variant) || !fs.existsSync(f)) throw new Error(`unknown digest variant "${variant}" (have: ${listVariants().join(", ")})`);
  return fs.readFileSync(path.join(VARIANTS_DIR, "_common.md"), "utf8") + "\n" + fs.readFileSync(f, "utf8");
}

/**
 * Digest one writer-day with a model or a chain of models: "strata-local=>role/cheap-worker" tries strata-local and, if it fails in any way, the next. A model
 * that is not the last gets no retries or back-off (the next one is the retry); the last one is retried as usual. A model that failed as unavailable
 * (connection, timeout, http) is put in `skipModels` (a Set the caller keeps for one pass) so the rest of the pass does not wait for it again.
 * The digest's front matter names the model that actually wrote it; every failed attempt, with its model, is in `attempts`.
 */
/**
 * Circuit breaker for a chain's non-last models, kept in a small json file between passes: { "<model>": { until, since } }. A model that failed as unavailable
 * is not tried again until `until` (default 15 minutes); the first try after that is the probe: if it works the entry is deleted, if not it is renewed.
 * So a chain like "strata-local=>role/cheap-worker" costs one quick failed call per cooldown while the desktop is off, and nothing while it is known down.
 */
export function loadBreaker(file) { try { const j = JSON.parse(fs.readFileSync(file, "utf8")); return j && typeof j === "object" ? j : {}; } catch { return {}; } }
export function saveBreaker(file, b) { try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(b)); } catch { /* best effort */ } }
export const parseModels = (m) => String(m ?? "").split("=>").map((x) => x.trim()).filter(Boolean);
export async function runDigest(args) {
  const chain = parseModels(args.model);
  if (chain.length <= 1) return runDigestOne({ ...args, model: chain[0] ?? args.model });
  const skip = args.skipModels ?? new Set(), attempts = [];
  let last = null;
  for (const [i, m] of chain.entries()) {
    const isLast = i === chain.length - 1;
    if (!isLast && skip.has(m)) continue;
    const r = await runDigestOne({ ...args, model: m, ...(isLast ? {} : { backoffMs: [] }) });
    attempts.push(...(r.attempts ?? []));
    if (r.ok) return { ...r, attempts, usedModel: m };
    last = r;
    if (!isLast && ["connection", "timeout", "http"].includes(r.failure?.class)) skip.add(m);
  }
  return { ...last, attempts };
}

/** One model. Returns { ok, markdown?, stats?, calls, rejections }. Writes nothing. */
async function runDigestOne({ root, day, variant = DEFAULT_VARIANT, model, routerUrl, map = currentMap(), open = realOpen, maxChars = 150000, after = 0, now = new Date(), backoffMs = [5000, 20000], sleep = sleepMs, entities = false }) {
  const pages = entities ? entityPages(root, map) : [], known = pages.map((p) => p.name).slice(0, 400), named = [];
  const blocks = loadBlocks(root, day.files), system = loadPrompt(variant) + (entities ? MENTION_PROMPT + (known.length ? `Names already recorded: ${known.join("; ")}\n` : "") : ""), res = { ok: false, calls: 0, rejections: [], attempts: [] };
  if (!blocks.length) return { ...res, ok: true, empty: true, markdown: null, stats: { blocks: 0 } };
  const talk = blocks.filter((b) => !b.noise && b.n > after), noise = blocks.filter((b) => b.noise && b.n > after).length, parts = [], chunks = chunkBlocks(talk, maxChars);
  if (!talk.length) return { ...res, ok: true, empty: true, markdown: null, stats: { blocks: blocks.length, noise } };
  for (const [ci, chunk] of chunks.entries()) {
    const max = blocks.length, shown = new Set(chunk.map((b) => b.n));
    let accepted = null, listed = [];
    for (let attempt = 1; !accepted; attempt++) {
      let submits = 0, rejected = 0, session = null, dispose = () => {}, fail = null;
      const t0 = Date.now();
      const factory = (pi) => pi.registerTool({
        name: "submit_digest", label: "Submit digest",
        description: "Submit the digest of the blocks shown. Rejected submissions list what to fix.",
        parameters: Type.Object({ sections: Type.Array(Type.Object({ title: Type.String(), items: Type.Array(Type.Object({ text: Type.String(), refs: Type.Array(Type.Number()) })) })),
          ...(entities ? { entities: Type.Array(Type.Object({ name: Type.String(), kind: Type.String(), refs: Type.Array(Type.Number()) })) } : {}) }),
        async execute(_id, p) {
          if (++submits > 4) throw new Error("too many rejected submissions");
          const v = validateDigest(p, { max });
          const stray = v.ok ? [] : v.errors;
          for (const s of p.sections ?? []) for (const it of s.items ?? []) for (const r of it.refs ?? []) if (Number.isInteger(r) && !shown.has(r) && r >= 1 && r <= max) stray.push(`"${s.title}": #${r} is outside the blocks shown to you`);
          if (entities) stray.push(...validateMentions(p.entities, { blocks: chunk }));
          if (stray.length) { rejected++; res.rejections.push(stray.slice(0, 6).join(" | ").slice(0, 500)); throw new Error("REJECTED:\n- " + stray.join("\n- ")); }
          accepted = p.sections; listed = entities ? (p.entities ?? []) : [];
          return text("Accepted. Reply with one word.");
        },
      });
      try {
        ({ session, dispose } = await open({ tools: ["submit_digest"], factory, systemPrompt: system, model, routerUrl }));
        const head = `Writer ${day.writer}, local day ${day.date}${chunks.length > 1 ? `, part ${ci + 1} of ${chunks.length} (summarise only these blocks)` : ""}. ${chunk.length} blocks.\n\n`;
        await session.prompt(head + chunk.map(showBlock).join("\n\n"));
        res.calls++;
        if (!accepted) {
          const t = lastTurn(session);
          if (t.stopReason === "error" || t.stopReason === "aborted") fail = classifyError(t.errorMessage ?? t.stopReason);
          else if (rejected) fail = { class: "rejected", detail: clip(res.rejections.at(-1)) };
          else fail = { class: "no-submission", detail: `the model answered (${t.chars ?? 0} chars, ${t.toolCalls ?? 0} tool call(s), stop=${t.stopReason ?? "?"}) without a valid submit_digest` };
        }
      } catch (e) {
        res.calls++;
        fail = /^REJECTED|not a block you were shown|too many rejected/.test(String(e?.message)) ? { class: "rejected", detail: clip(e.message) } : classifyError(e);
      } finally { dispose(); }
      if (accepted) break;
      const rec = { ...fail, chunk: ci + 1, chunks: chunks.length, attempt, model, ms: Date.now() - t0, rejections: res.rejections.slice(-3).map((r) => clip(r, 200)) };
      res.attempts.push(rec);
      if (!isTransient(fail) || attempt > backoffMs.length) return { ...res, error: `no accepted digest for part ${ci + 1}`, failure: rec };
      await sleep(backoffMs[attempt - 1]);
    }
    parts.push(accepted); named.push(...listed);
  }
  const meta = { noise, date: day.date, writer: day.writer, variant, model, generated: now.toISOString().replace(/\.\d+Z$/, "Z"), input: inputHash(root, day.files) };
  const sections = mergeSections(parts), mentions = mergeMentions(named, pages), r = renderDigest(sections, blocks, meta, { mentions });
  return { ...res, ok: true, ...r, sections, mentions, meta, chunks: chunks.length };
}

// ---- writing: append-only ------------------------------------------------------------------------------------------------

const fmGet = (text, k) => new RegExp(`^${k}:\\s*(.*)$`, "m").exec(text)?.[1]?.trim();
const stamp = (d) => d.toISOString().replace(/\.\d+Z$/, "Z");

/**
 * Digest one writer-day into the vault, append-only. New day: write the file. Later run (late arrivals): if the blocks already digested are
 * unchanged, digest only the new ones and append them under a marked section, continuing the ^NNN ids (ids are citation targets and are
 * never renumbered). If the already-digested blocks changed, write nothing and say so ({status: "changed-history"}).
 * Returns { status, rel, ... }: written | appended | unchanged | changed-history | failed. An all-noise day still gets a stub (one digest per transcript day).
 */
export async function digestDay({ root, day, variant = DEFAULT_VARIANT, model, routerUrl, map = currentMap(), open = realOpen, now = new Date(), maxChars, backoffMs, sleep, skipModels, entities }) {
  const rel = digestRel(map, day.date, day.writer), abs = path.join(root, rel), blocks = loadBlocks(root, day.files), input = inputHash(root, day.files);
  const base = { rel, input, variant, blocks: blocks.length };
  if (!fs.existsSync(abs)) {
    const r = await runDigest({ root, day, variant, model, routerUrl, map, open, now, maxChars, backoffMs, sleep, skipModels, entities });
    if (!r.ok) return { ...base, status: "failed", error: r.error, rejections: r.rejections, failure: r.failure, attempts: r.attempts };
    const md = r.markdown ?? renderDigest([], blocks, { date: day.date, writer: day.writer, variant, model, generated: stamp(now), input, noise: r.stats?.noise ?? 0 }).markdown;
    fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, md);
    return { ...base, status: "written", items: r.stats?.items ?? 0, calls: r.calls, attempts: r.attempts, usedModel: r.usedModel };
  }
  const old = fs.readFileSync(abs, "utf8"), n = Number(fmGet(old, "blocks") ?? 0), h = fmGet(old, "blocks_hash");
  if (blocks.length < n || blocksHash(blocks, n) !== h) return { ...base, status: "changed-history", digested: n };
  if (blocks.length === n) return { ...base, status: "unchanged" };
  const r = await runDigest({ root, day, variant, model, routerUrl, map, open, now, maxChars, after: n, backoffMs, sleep, skipModels, entities });
  if (!r.ok) return { ...base, status: "failed", error: r.error, rejections: r.rejections, failure: r.failure, attempts: r.attempts };
  const lastSeq = Math.max(0, ...[...old.matchAll(/ \^(\d{3})\s*$/gm)].map((m) => Number(m[1])));
  let add = "";
  if (r.markdown) {
    const fresh = renderDigest(r.sections, blocks, { date: day.date, writer: day.writer, variant, model, generated: stamp(now), input, noise: r.stats.noise }, { seqStart: lastSeq + 1, mentions: r.mentions });
    add = `\n## Late arrivals (${stamp(now)}, blocks ${n + 1} to ${blocks.length})\n\n` + fresh.markdown.split("\n").filter((l) => l.startsWith("- ")).join("\n") + "\n";
  } else add = `\n## Late arrivals (${stamp(now)}, blocks ${n + 1} to ${blocks.length})\n\nNothing worth keeping.\n`;
  let next = old.replace(/^blocks:.*$/m, `blocks: ${blocks.length}`).replace(/^blocks_hash:.*$/m, `blocks_hash: ${blocksHash(blocks, blocks.length)}`).replace(/^input:.*$/m, `input: ${input}`);
  next = next.replace(/\n*$/, "\n") + add;
  fs.writeFileSync(abs, next);
  return { ...base, status: "appended", items: r.stats?.items ?? 0, calls: r.calls, attempts: r.attempts, usedModel: r.usedModel };
}

/**
 * One night's pass for this host's writers: the oldest and newest undigested day per writer (dueDays), each through digestDay. Updates `ledger`
 * in place. A transcript whose digested history changed becomes an open Registry question (once) and is never touched. Returns counts.
 */
export async function runNightly({ root, writers, prefix = "", ledger, today, variant = DEFAULT_VARIANT, model, routerUrl, map = currentMap(), open = realOpen, now = new Date(), failLog, backoffMs, sleep, breakerFile, breakerMs = 15 * 60e3, date, entities = false }) {
  const blocked = noteIgnoreProblem(root, map, now);
  if (blocked) return { blocked, written: 0, appended: 0, unchanged: 0, changed: 0, failed: 0, foreign: 0, unclaimed: 0, failures: [] };
  recoverSealing(root, map);
  const nowMs = now.getTime(), breaker = breakerFile ? loadBreaker(breakerFile) : {}, skipModels = new Set(Object.entries(breaker).filter(([, v]) => Date.parse(v.until) > nowMs).map(([k]) => k));
  const wasOpen = new Set(skipModels); let dirty = false;
  const { days, foreign, unclaimed } = writerDays(root, writers, { map, prefix }), out = { written: 0, appended: 0, unchanged: 0, changed: 0, failed: 0, foreign: foreign.length, unclaimed: unclaimed.length, failures: [] };
  for (const day of dueDays(root, date ? days.filter((d) => d.date === date) : days, ledger, { today })) {
    const sealed = sealDay(root, day, map);
    let r;
    try { r = await digestDay({ root, day: sealed.day, variant, model, routerUrl, map, open, now, backoffMs, sleep, skipModels, entities }); }
    catch (e) { sealed.undo(); throw e; }
    if (r.status === "failed") sealed.undo(); else sealed.done();
    // every failed attempt (also those a retry later cured) goes to the history; a day that stayed failed is also listed in the result
    appendFailures(failLog, (r.attempts ?? []).map((a) => ({ at: stamp(new Date()), writer: day.writer, day: day.date, final: r.status === "failed" && a === r.attempts.at(-1), ...a })));
    for (const m of skipModels) if (!wasOpen.has(m)) { wasOpen.add(m); breaker[m] = { until: new Date(nowMs + breakerMs).toISOString(), since: stamp(now) }; dirty = true; }
    if (r.usedModel && breaker[r.usedModel]) { delete breaker[r.usedModel]; dirty = true; }
    if (r.status === "failed") { out.failed++; out.failures.push({ writer: day.writer, day: day.date, class: r.failure?.class ?? "error", status: r.failure?.status, attempts: r.attempts?.length ?? 0, detail: r.failure?.detail ?? r.error, rejections: r.failure?.rejections }); continue; }
    if (r.status === "changed-history") {
      out.changed++;
      const q = path.join(root, map.registry, "Questions", `digest-${day.date}-${day.writer}.md`);
      if (!fs.existsSync(q)) {
        fs.mkdirSync(path.dirname(q), { recursive: true });
        fs.writeFileSync(q, renderFrontmatter({ id: `q-digest-${day.date}-${day.writer}`, kind: "question", status: "open", created: stamp(now), source: "digest" })
          + `# Transcript changed after it was digested\n\nThe transcript for ${day.date} (${day.writer}) no longer matches what its digest was built from, so nothing was changed. Digests are append-only; decide whether to regenerate this one by hand.\n`);
      }
      continue;
    }
    ledger[`${day.date}|${day.writer}`] = { input: r.input, variant: r.variant, at: stamp(now) };
    out[r.status]++;
  }
  if (dirty && breakerFile) saveBreaker(breakerFile, breaker);
  return out;
}
