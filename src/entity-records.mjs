// Entity records kept up to date from the digests' mention lines. ONLY the vault's designated manager runs this (it is shared data); it reads the
// digests of every writer, including those of other copies of the vault. A record is a page a person may edit: code only APPENDS dated, cited lines
// to it, never rewrites. A mention that teaches nothing lasting adds nothing, and makes no page. Pages generated from facts are left alone.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { openSession as realOpen } from "./pi.mjs";
import { currentMap } from "./vault-map.mjs";
import { parseBlocks, parseModels } from "./digest.mjs";
import { kindDir, normName, ENTITY_KINDS } from "./entities.mjs";
import { entityPages, pagesNamed, parseMentions, cleanMention } from "./mentions.mjs";
import { renderFrontmatter, writeAtomic } from "./manager/fm.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const LINES_MAX = 5, WORDS_MAX = 40, BLOCKS_MAX = 20, PAGE_CHARS = 8000;
const VOICE = /\b(you|your|yours|we|our|let me|let's)\b|\bI\b|\bI'(?:m|ve|ll|d)\b/i;

/** Daily digests of every writer: { date, writer, rel }, oldest first. */
export function allDigests(root, map = currentMap()) {
  const base = path.join(root, map.daily), out = [];
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  for (const y of ls(base)) for (const m of ls(path.join(base, y.name))) for (const d of ls(path.join(base, y.name, m.name))) {
    const date = `${y.name}-${m.name}-${d.name}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    for (const f of ls(path.join(base, y.name, m.name, d.name))) if (f.isFile() && f.name.endsWith(".md") && !f.name.startsWith(".")) out.push({ date, writer: f.name.slice(0, -3), rel: `${map.daily}/${y.name}/${m.name}/${d.name}/${f.name}` });
  }
  return out.sort((a, b) => (a.date + a.writer < b.date + b.writer ? -1 : 1));
}

/**
 * Mentions not yet looked at, grouped by (day, thing): records grow in date order. `done` maps "<digest rel>|<normalised name>" to the day it was handled.
 * Keyed by name, not line number, so a regenerated digest does not add the same day to a record twice.
 */
export function pendingMentions(root, done = {}, { map = currentMap(), today } = {}) {
  const out = new Map();
  for (const d of allDigests(root, map)) {
    if (today && d.date >= today) continue;
    for (const m of parseMentions(fs.readFileSync(path.join(root, d.rel), "utf8"))) {
      const name = cleanMention(m.name), key = `${d.date}|${normName(name)}`, mark = `${d.rel}|${normName(name)}`;
      if (!name || done[mark] || !ENTITY_KINDS.includes(m.kind)) continue;
      const g = out.get(key) ?? out.set(key, { date: d.date, name, kind: m.kind, links: new Set(), marks: new Set() }).get(key);
      for (const l of m.links) g.links.add(l);
      g.marks.add(mark);
    }
  }
  return [...out.values()].map((g) => ({ ...g, links: [...g.links], marks: [...g.marks] })).sort((a, b) => (a.date + a.name < b.date + b.name ? -1 : 1));
}

/** The transcript blocks behind the citations. Only files under the transcript folders are read. */
export function evidence(root, links, map = currentMap()) {
  const out = [], cache = new Map();
  for (const link of links) {
    const m = /^\[\[([^\]#|]+)#\^([A-Za-z0-9_-]+)\]\]$/.exec(link);
    if (!m || !m[1].startsWith(map.transcripts + "/") || m[1].split("/").includes("..")) continue;
    let blocks = cache.get(m[1]);
    if (!blocks) { try { blocks = parseBlocks(`${m[1]}.md`, fs.readFileSync(path.join(root, `${m[1]}.md`), "utf8")); } catch { blocks = []; } cache.set(m[1], blocks); }
    const b = blocks.find((x) => x.id === m[2]);
    if (b) out.push({ ...b, link });
  }
  return out.slice(0, BLOCKS_MAX);
}

export function validateLines(draft, { max }) {
  const lines = draft?.lines, errors = [];
  if (!Array.isArray(lines)) return ["lines must be a list (empty if nothing lasting was learned)"];
  if (lines.length > LINES_MAX) errors.push(`${lines.length} lines, limit ${LINES_MAX}`);
  lines.forEach((l, i) => {
    const label = `line ${i + 1}`, t = String(l?.text ?? "").trim();
    if (!t) { errors.push(`${label}: empty`); return; }
    if (/\[\[|\]\]|#\d+|\n|\^/.test(t)) errors.push(`${label}: one line of plain prose; block numbers go in refs`);
    if (t.split(/\s+/).length > WORDS_MAX) errors.push(`${label}: over ${WORDS_MAX} words`);
    const v = VOICE.exec(t.replace(/"[^"]*"|“[^”]*”/g, " ")); if (v) errors.push(`${label}: speaks as a participant ("${v[0]}"); write neutral third person`);
    if (!Array.isArray(l.refs) || !l.refs.length || l.refs.some((r) => !Number.isInteger(r) || r < 1 || r > max)) errors.push(`${label}: cite the numbers of blocks you were shown`);
  });
  return errors;
}

/** Ask what this day teaches about one thing. Returns { ok, lines } ; [] is the usual answer for a passing mention. */
async function ask({ group, page, blocks, model, routerUrl, open }) {
  const system = fs.readFileSync(path.join(here, "../prompts/entity-record.md"), "utf8"), chain = parseModels(model);
  let error = "no model";
  for (const m of chain.length ? chain : [model]) {
    let accepted = null, submits = 0, dispose = () => {};
    const factory = (pi) => pi.registerTool({
      name: "submit_record", label: "Submit record lines", description: "Submit the new lines for this record (an empty list if there is nothing lasting). Rejected submissions list what to fix.",
      parameters: Type.Object({ lines: Type.Array(Type.Object({ text: Type.String(), refs: Type.Array(Type.Number()) })) }),
      async execute(_id, p) {
        if (++submits > 4) throw new Error("too many rejected submissions");
        const errors = validateLines(p, { max: blocks.length });
        if (errors.length) throw new Error("REJECTED:\n- " + errors.join("\n- "));
        accepted = p.lines;
        return { content: [{ type: "text", text: "Accepted. Reply with one word." }], details: {} };
      },
    });
    try {
      const s = await open({ tools: ["submit_record"], factory, systemPrompt: system, model: m, routerUrl });
      dispose = s.dispose;
      await s.session.prompt(`SUBJECT: ${group.name} (${group.kind})\nDAY: ${group.date}\n\nRECORD SO FAR:\n${page ? page.slice(-PAGE_CHARS) : "(no record yet)"}\n\nBLOCKS:\n${blocks.map((b, i) => `#${i + 1} ${b.who} ${b.ts.slice(11, 16)}\n${b.body}`).join("\n\n")}`);
    } catch (e) { error = String(e.message).slice(0, 160); } finally { dispose(); }
    if (accepted) return { ok: true, lines: accepted };
  }
  return { ok: false, error };
}

/** `text` with the new lines appended, numbered after the record's own ids. */
export function appendRecord(text, date, lines, blocks) {
  let seq = Math.max(0, ...[...text.matchAll(/ \^(\d{3,})\s*$/gm)].map((m) => Number(m[1])));
  const add = lines.map((l) => `- ${date}: ${l.text.trim().replace(/\s+/g, " ")} ${[...new Set(l.refs)].sort((a, b) => a - b).slice(0, 3).map((n) => blocks[n - 1].link).join(" ")} ^${String(++seq).padStart(3, "0")}`);
  return text.replace(/\n*$/, "\n") + (/^- \d{4}-\d{2}-\d{2}: .* \^\d{3,}\s*$/.test(text.trimEnd().split("\n").at(-1)) ? "" : "\n") + add.join("\n") + "\n";
}

/**
 * One pass. Updates `done` in place (saved by the caller). `limit` caps the model calls of a pass; the rest wait for the next one.
 * Returns { looked, updated, created, nothing, skipped, failed, left }.
 */
export async function runRecords({ root, done = {}, today, model, routerUrl, map = currentMap(), open = realOpen, limit = 200, dryRun = false, save = () => {} }) {
  const pending = pendingMentions(root, done, { map, today }), out = { looked: 0, updated: 0, created: 0, nothing: 0, skipped: 0, failed: 0, left: 0 };
  let pages = entityPages(root, map);
  const mark = (g) => { if (!dryRun) { for (const k of g.marks) done[k] = today ?? g.date; save(done); } };
  for (const [i, group] of pending.entries()) {
    if (out.looked >= limit) { out.left = pending.length - i; break; }
    const hits = pagesNamed(pages, group.name);
    if (hits.length > 1) {                                         // the manager does not guess between two things of one name
      const q = path.join(root, map.registry, "Questions", `entity-${normName(group.name).replace(/[^\p{L}\p{N}]+/gu, "-")}.md`);
      if (!dryRun && !fs.existsSync(q)) writeAtomic(q, renderFrontmatter({ id: `q-entity-${normName(group.name).replace(/\s+/g, "-")}`, kind: "question", status: "open", source: "entity-records" })
        + `# Which ${group.name}?\n\nMore than one page answers to this name, so nothing was added from ${group.date}: ${hits.map((p) => `[[${p.rel.replace(/\.md$/, "")}]]`).join(", ")}.\n`);
      out.skipped++; continue;
    }
    const page = hits[0];
    if (page?.generated) { out.skipped++; mark(group); continue; }
    const blocks = evidence(root, group.links, map);
    if (!blocks.length) { out.skipped++; continue; }               // the transcript has not arrived here yet: look again next pass
    const before = page ? fs.readFileSync(path.join(root, page.rel), "utf8") : null;
    out.looked++;
    const r = await ask({ group, page: before, blocks, model, routerUrl, open });
    if (!r.ok) { out.failed++; continue; }
    if (!r.lines.length) { out.nothing++; mark(group); continue; }
    if (!dryRun) {
      const rel = page?.rel ?? `${kindDir(map, group.kind)}/${group.name}.md`;
      const base = before ?? renderFrontmatter({ kind: "entity", entity_kind: group.kind, aliases: [] }) + `\n# ${group.name}\n`;
      writeAtomic(path.join(root, rel), appendRecord(base, group.date, r.lines, blocks));
      if (!page) pages = entityPages(root, map);
      mark(group);
    }
    out[page ? "updated" : "created"]++;
  }
  return out;
}
