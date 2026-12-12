// Daily digests of a host's OWN agents' transcripts. Pure helpers (no model here except runDigest through an injected `open`):
// which writer-days exist and are due, parsing a transcript into numbered blocks, the validator, and rendering with real wikilinks.
// The model cites blocks by number; code turns numbers into `[[transcript#^block-id]]`, so a citation can never be invented.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { Type } from "typebox";
import { openSession as realOpen } from "./pi.mjs";
import { currentMap } from "./vault-map.mjs";
import { renderFrontmatter } from "./manager/fm.mjs";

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
 * digest the same thing and a partition can heal without conflicts. Returns { days: [{date, writer, files}], foreign: [writer...] }.
 */
export function writerDays(root, writers, { map = currentMap(), prefix = "" } = {}) {
  // `prefix` (this host's and tenant's writer-id prefix, e.g. hive-maple) adds every writer folder named <prefix>-<agent>: an agent made after the
  // host was declared is still this host's own, and another host's folders have a different prefix, so they stay foreign.
  const base = path.join(root, map.transcripts), own = new Set(writers), days = [], foreign = new Set();
  const mine = (n) => own.has(n) || (prefix !== "" && n.startsWith(prefix + "-") && n.length > prefix.length + 1 && WRITER_RE.test(n));
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  for (const y of ls(base)) for (const m of ls(path.join(base, y.name))) for (const d of ls(path.join(base, y.name, m.name))) {
    if (!d.isDirectory()) continue;
    const date = `${y.name}-${m.name}-${d.name}`; if (!DAY.test(date)) continue;
    for (const w of ls(path.join(base, y.name, m.name, d.name))) {
      if (!w.isDirectory()) continue;
      if (!mine(w.name)) { foreign.add(w.name); continue; }
      const dir = path.join(base, y.name, m.name, d.name, w.name);
      const files = ls(dir).filter((f) => f.isFile() && f.name.endsWith(".md") && !f.name.startsWith(".")).map((f) => `${map.transcripts}/${y.name}/${m.name}/${d.name}/${w.name}/${f.name}`).sort();
      if (files.length) days.push({ date, writer: w.name, files });
    }
  }
  return { days: days.sort((a, b) => (a.date + a.writer < b.date + b.writer ? -1 : 1)), foreign: [...foreign].sort() };
}

export const inputHash = (root, files) => sha(files.map((f) => f + "\0" + sha(fs.readFileSync(path.join(root, f)))).join("\n")).slice(0, 16);

/**
 * Days due for a digest: strictly before today in `zone` (a day is final once local midnight has passed), not already digested with the
 * same input. Per writer the OLDEST and the NEWEST due day (design 2026-11-19): the present stays current, a backlog drains one night at a time.
 */
export function dueDays(root, days, ledger = {}, { today, graceOk = true } = {}) {
  const due = days.filter((d) => d.date < today && graceOk && ledger[`${d.date}|${d.writer}`]?.input !== inputHash(root, d.files));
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
export function renderDigest(sections, blocks, meta, { seqStart = 1 } = {}) {
  const byN = new Map(blocks.map((b) => [b.n, b]));
  const cited = new Set(sections.flatMap((s) => s.items.flatMap((i) => i.refs)));
  const fm = ["---", "kind: digest", "level: day", `date: ${meta.date}`, `writer: ${meta.writer}`, `variant: ${meta.variant}`, `model: ${JSON.stringify(meta.model ?? "")}`,
    `generated: ${meta.generated}`, `input: ${meta.input}`, `blocks: ${blocks.length}`, `blocks_hash: ${blocksHash(blocks, blocks.length)}`, `noise_blocks: ${meta.noise ?? 0}`, "sources:", ...[...new Set(blocks.map((b) => b.file))].map((f) => `  - "[[${f}]]"`), "---", ""];
  const body = [`# Digest ${meta.date} ${meta.writer}`, ""];
  let seq = seqStart - 1;                                          // every item gets a block id (^001, ^002, ...: the original digester form) so a digest line can itself be cited
  for (const s of sections) {
    const label = labelOf(s.title);
    for (const it of s.items) body.push(`- ${label}: ${it.text.trim().replace(/\s+/g, " ")} ${[...new Set(it.refs)].sort((a, b) => a - b).map((n) => link(byN.get(n))).join(" ")} ^${String(++seq).padStart(3, "0")}`);
  }
  body.push("");
  if (!sections.length) body.push("Nothing worth keeping.", "");
  return { markdown: fm.join("\n") + "\n" + body.join("\n"), stats: { noise: meta.noise ?? 0, sections: sections.length, items: sections.reduce((n, s) => n + s.items.length, 0), blocks: blocks.length, blocksCited: cited.size, words: body.join(" ").split(/\s+/).length } };
}

export const digestRel = (map, date, writer) => `${map.daily}/${date.slice(0, 4)}/${date.slice(5, 7)}/${date.slice(8, 10)}/${writer}.md`;

// ---- the model step --------------------------------------------------------------------------------------------------------

export function loadPrompt(variant) {
  const f = path.join(VARIANTS_DIR, `${variant}.md`);
  if (!/^[a-z0-9-]+$/.test(variant) || !fs.existsSync(f)) throw new Error(`unknown digest variant "${variant}" (have: ${listVariants().join(", ")})`);
  return fs.readFileSync(path.join(VARIANTS_DIR, "_common.md"), "utf8") + "\n" + fs.readFileSync(f, "utf8");
}

/** Digest one writer-day. Returns { ok, markdown?, stats?, calls, rejections }. Writes nothing. */
export async function runDigest({ root, day, variant = DEFAULT_VARIANT, model, routerUrl, map = currentMap(), open = realOpen, maxChars = 150000, after = 0, now = new Date() }) {
  const blocks = loadBlocks(root, day.files), system = loadPrompt(variant), res = { ok: false, calls: 0, rejections: [] };
  if (!blocks.length) return { ...res, ok: true, empty: true, markdown: null, stats: { blocks: 0 } };
  const talk = blocks.filter((b) => !b.noise && b.n > after), noise = blocks.filter((b) => b.noise && b.n > after).length, parts = [], chunks = chunkBlocks(talk, maxChars);
  if (!talk.length) return { ...res, ok: true, empty: true, markdown: null, stats: { blocks: blocks.length, noise } };
  for (const [ci, chunk] of chunks.entries()) {
    let accepted = null, submits = 0;
    const max = blocks.length, shown = new Set(chunk.map((b) => b.n));
    const factory = (pi) => pi.registerTool({
      name: "submit_digest", label: "Submit digest",
      description: "Submit the digest of the blocks shown. Rejected submissions list what to fix.",
      parameters: Type.Object({ sections: Type.Array(Type.Object({ title: Type.String(), items: Type.Array(Type.Object({ text: Type.String(), refs: Type.Array(Type.Number()) })) })) }),
      async execute(_id, p) {
        if (++submits > 4) throw new Error("too many rejected submissions");
        const v = validateDigest(p, { max });
        const stray = v.ok ? [] : v.errors;
        for (const s of p.sections ?? []) for (const it of s.items ?? []) for (const r of it.refs ?? []) if (Number.isInteger(r) && !shown.has(r) && r >= 1 && r <= max) stray.push(`"${s.title}": #${r} is outside the blocks shown to you`);
        if (stray.length) { res.rejections.push(stray.slice(0, 6).join(" | ").slice(0, 500)); throw new Error("REJECTED:\n- " + stray.join("\n- ")); }
        accepted = p.sections;
        return text("Accepted. Reply with one word.");
      },
    });
    const { session, dispose } = await open({ tools: ["submit_digest"], factory, systemPrompt: system, model, routerUrl });
    const head = `Writer ${day.writer}, local day ${day.date}${chunks.length > 1 ? `, part ${ci + 1} of ${chunks.length} (summarise only these blocks)` : ""}. ${chunk.length} blocks.\n\n`;
    try { await session.prompt(head + chunk.map(showBlock).join("\n\n")); } finally { dispose(); }
    res.calls++;
    if (!accepted) return { ...res, error: `no accepted digest for part ${ci + 1}` };
    parts.push(accepted);
  }
  const meta = { noise, date: day.date, writer: day.writer, variant, model, generated: now.toISOString().replace(/\.\d+Z$/, "Z"), input: inputHash(root, day.files) };
  const sections = mergeSections(parts), r = renderDigest(sections, blocks, meta);
  return { ...res, ok: true, ...r, sections, meta, chunks: chunks.length };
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
export async function digestDay({ root, day, variant = DEFAULT_VARIANT, model, routerUrl, map = currentMap(), open = realOpen, now = new Date(), maxChars }) {
  const rel = digestRel(map, day.date, day.writer), abs = path.join(root, rel), blocks = loadBlocks(root, day.files), input = inputHash(root, day.files);
  const base = { rel, input, variant, blocks: blocks.length };
  if (!fs.existsSync(abs)) {
    const r = await runDigest({ root, day, variant, model, routerUrl, map, open, now, maxChars });
    if (!r.ok) return { ...base, status: "failed", error: r.error, rejections: r.rejections };
    const md = r.markdown ?? renderDigest([], blocks, { date: day.date, writer: day.writer, variant, model, generated: stamp(now), input, noise: r.stats?.noise ?? 0 }).markdown;
    fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, md);
    return { ...base, status: "written", items: r.stats?.items ?? 0, calls: r.calls };
  }
  const old = fs.readFileSync(abs, "utf8"), n = Number(fmGet(old, "blocks") ?? 0), h = fmGet(old, "blocks_hash");
  if (blocks.length < n || blocksHash(blocks, n) !== h) return { ...base, status: "changed-history", digested: n };
  if (blocks.length === n) return { ...base, status: "unchanged" };
  const r = await runDigest({ root, day, variant, model, routerUrl, map, open, now, maxChars, after: n });
  if (!r.ok) return { ...base, status: "failed", error: r.error, rejections: r.rejections };
  const lastSeq = Math.max(0, ...[...old.matchAll(/ \^(\d{3})\s*$/gm)].map((m) => Number(m[1])));
  let add = "";
  if (r.markdown) {
    const fresh = renderDigest(r.sections, blocks, { date: day.date, writer: day.writer, variant, model, generated: stamp(now), input, noise: r.stats.noise }, { seqStart: lastSeq + 1 });
    add = `\n## Late arrivals (${stamp(now)}, blocks ${n + 1} to ${blocks.length})\n\n` + fresh.markdown.split("\n").filter((l) => l.startsWith("- ")).join("\n") + "\n";
  } else add = `\n## Late arrivals (${stamp(now)}, blocks ${n + 1} to ${blocks.length})\n\nNothing worth keeping.\n`;
  let next = old.replace(/^blocks:.*$/m, `blocks: ${blocks.length}`).replace(/^blocks_hash:.*$/m, `blocks_hash: ${blocksHash(blocks, blocks.length)}`).replace(/^input:.*$/m, `input: ${input}`);
  next = next.replace(/\n*$/, "\n") + add;
  fs.writeFileSync(abs, next);
  return { ...base, status: "appended", items: r.stats?.items ?? 0, calls: r.calls };
}

/**
 * One night's pass for this host's writers: the oldest and newest undigested day per writer (dueDays), each through digestDay. Updates `ledger`
 * in place. A transcript whose digested history changed becomes an open Registry question (once) and is never touched. Returns counts.
 */
export async function runNightly({ root, writers, prefix = "", ledger, today, variant = DEFAULT_VARIANT, model, routerUrl, map = currentMap(), open = realOpen, now = new Date() }) {
  const { days, foreign } = writerDays(root, writers, { map, prefix }), out = { written: 0, appended: 0, unchanged: 0, changed: 0, failed: 0, foreign: foreign.length };
  for (const day of dueDays(root, days, ledger, { today })) {
    const r = await digestDay({ root, day, variant, model, routerUrl, map, open, now });
    if (r.status === "failed") { out.failed++; continue; }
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
  return out;
}
