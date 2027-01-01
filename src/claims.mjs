// Claims on entity pages, and how they move. A claim is a quote block with an id that is unique in the vault:
//
//   > 2026-07-03 · Sam Lee works at Acme.
//   > Source: [[<digest>#^012]] · filed: Sam Lee · as: Sam
//
//   ^c-7f3a9b2c10
//
// `filed` is the page code put it on. A block found on another page was moved by a person (cut and paste): reconcile() takes that as a ruling,
// records it in Registry/Entity-Rulings.md against the TRANSCRIPT blocks (which never change, so a ruling outlives regenerated digests),
// rewrites links to the block, and corrects the digest's ENTITY line.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { listAll } from "./manager/move.mjs";
import { isConflictName } from "./manager/maintenance.mjs";
import { renderFrontmatter, writeAtomic } from "./manager/fm.mjs";
import { parseFrontmatter } from "./vault.mjs";
import { parseDaily } from "./weekly.mjs";
import { parseMentions } from "./mentions.mjs";
import { normName, kindDir } from "./entities.mjs";
import { currentMap } from "./vault-map.mjs";

const BLOCK = /((?:^>.*\n)+)\n?\^(c-[0-9a-f]{10})[ \t]*(?:\n|$)/gm;
const HEAD = /^(?:SUPERSEDED by \[\[[^\]]+\]\] · )?(\d{4}-\d{2}-\d{2}) · (?:true from (\d{4}(?:-\d{2}){0,2}) · )?(.*)$/;
const SRC = /^Source: (\[\[[^\]]+\]\]) · filed: (.+?)(?: · as: (.+))?$/;

export const claimId = (...parts) => "c-" + crypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 10);

export function parseClaims(content) {
  const out = [];
  for (const m of content.replace(/\r\n/g, "\n").matchAll(BLOCK)) {
    const lines = m[1].trimEnd().split("\n").map((l) => l.replace(/^>\s?/, "")), head = HEAD.exec(lines[0] ?? "");
    const src = SRC.exec(lines.find((l) => l.startsWith("Source: ")) ?? "");
    if (head && src) out.push({ id: m[2], said: head[1], since: head[2], text: head[3], source: src[1], filed: src[2], as: src[3] ?? src[2], also: lines.find((l) => l.startsWith("Also: "))?.slice(6), confidence: lines.find((l) => l.startsWith("Confidence: "))?.slice(12), superseded: lines[0].startsWith("SUPERSEDED"), raw: m[0] });
  }
  return out;
}

export function renderClaim(c, supersededBy) {
  return `> ${supersededBy ? `SUPERSEDED by ${supersededBy} · ` : ""}${c.said} · ${c.since ? `true from ${c.since} · ` : ""}${c.text}\n`
    + `> Source: ${c.source} · filed: ${c.filed}${c.as && c.as !== c.filed ? ` · as: ${c.as}` : ""}\n${c.also ? `> Also: ${c.also}\n` : ""}${c.confidence ? `> Confidence: ${c.confidence}\n` : ""}\n^${c.id}\n`;
}

const noteName = (rel) => path.posix.basename(rel).replace(/\.md$/i, "");
const dirsOf = (map) => [map.entities, `${map.knowledge}/Topics`, `${map.knowledge}/Projects`];

/** Every note under the entity folders: { rel, name, partOf, text }. A part (History, a topic) names its page in `part_of`. */
export function entityNotes(root, map = currentMap()) {
  const dirs = dirsOf(map);
  return listAll(root).files.filter((f) => /\.md$/i.test(f) && !isConflictName(f) && dirs.some((d) => f.startsWith(d + "/"))).map((rel) => {
    const text = fs.readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n"), { data } = parseFrontmatter(text);
    return { rel, name: noteName(rel), partOf: data.part_of ? String(data.part_of) : undefined, text };
  });
}

/** Where a new page lives: its own folder, so that details can be split off beside it. */
export const newPageRel = (map, kind, name) => `${kindDir(map, kind)}/${name}/${name}.md`;
export const partRel = (pageRel, part) => `${path.posix.dirname(pageRel)}/${noteName(pageRel)} - ${part}.md`;
export const partPage = (pageName, part) => renderFrontmatter({ kind: "entity-part", part_of: pageName }) + `\n# ${pageName} - ${part}\n`;

/** Claims go before the link sections at the foot of a page. */
export function addBlock(text, block) {
  const m = /\n## (?:Related|More)\n/.exec(text);
  const head = (m ? text.slice(0, m.index) : text).replace(/\n*$/, "\n"), tail = m ? text.slice(m.index) : "";
  return head + "\n" + block + tail;
}

export const removeBlock = (text, raw) => text.replace(raw, "").replace(/\n{3,}/g, "\n\n");

/** Point every `[[note#^id]]` link under the entity folders at the note now holding that claim. */
export function relink(root, where, map = currentMap()) {
  if (!where.size) return 0;
  let n = 0;
  for (const note of entityNotes(root, map)) {
    const next = note.text.replace(/\[\[[^\]#|]+#\^(c-[0-9a-f]{10})\]\]/g, (all, id) => (where.has(id) ? `[[${where.get(id)}#^${id}]]` : all));
    if (next !== note.text) { writeAtomic(path.join(root, note.rel), next); n++; }
  }
  return n;
}

// ---- rulings ---------------------------------------------------------------------------------------------------------------

export const rulingsRel = (map) => `${map.registry}/Entity-Rulings.md`;
const RULING = /^- "([^"]+)" in ((?:\[\[[^\]]+\]\]\s*)+)=> \[\[([^\]]+)\]\]\s*$/;

/** [{ as, links, to }]: "this name, said in these transcript blocks, means that page". A later line wins. A person may write them by hand. */
export function loadRulings(root, map = currentMap()) {
  let text = ""; try { text = fs.readFileSync(path.join(root, rulingsRel(map)), "utf8"); } catch { return []; }
  return text.split(/\r?\n/).map((l) => RULING.exec(l)).filter(Boolean).map((m) => ({ as: m[1], links: m[2].match(/\[\[[^\]]+\]\]/g), to: m[3] }));
}

export const ruledTarget = (rulings, name, links) => rulings.findLast((r) => normName(r.as) === normName(name) && r.links.some((l) => links.includes(l)))?.to;

function addRuling(root, map, { as, links, to }) {
  const abs = path.join(root, rulingsRel(map));
  const text = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "# Entity rulings\n\nWhich page a name means, where that was decided by hand. One per line; a later line wins.\n\n";
  writeAtomic(abs, text.replace(/\n*$/, "\n") + `- "${as}" in ${links.join(" ")} => [[${to}]]\n`);
}

/** The digest line a claim cites: { rel, line, mentions }, or null. */
function cited(root, source) {
  if (/^\[\[[^\]#|]+\/meta#\^p\d+\]\]$/.test(source)) return { rel: "", line: { links: [source] }, mentions: [] };   // a dropped document: its paragraph never changes
  const m = /^\[\[([^\]#|]+)#\^(\d{3,})\]\]$/.exec(source);
  if (!m || m[1].split("/").includes("..")) return null;
  let text; try { text = fs.readFileSync(path.join(root, `${m[1]}.md`), "utf8"); } catch { return null; }
  const line = parseDaily(text).find((l) => l.seq === Number(m[2]));
  return line ? { rel: `${m[1]}.md`, line, mentions: parseMentions(text) } : null;
}

/** Change only the link target of a digest's ENTITY line: line numbers, and so every citation of the digest, stay as they were. */
function renameMention(root, rel, from, to) {
  const abs = path.join(root, rel), text = fs.readFileSync(abs, "utf8");
  const next = text.split("\n").map((l) => (l.startsWith(`- ENTITY: [[${from}]] (`) ? l.replace(`[[${from}]]`, `[[${to}]]`) : l)).join("\n");
  if (next !== text) writeAtomic(abs, next);
  return next !== text;
}

/**
 * Learn from claims a person has moved. `done` is the record pass's state: a corrected ENTITY line is marked handled, so it is not recorded twice.
 * Returns { moved, rulings }.
 */
export function reconcile(root, { map = currentMap(), done = {} } = {}) {
  const notes = entityNotes(root, map), moved = [], where = new Map(), stays = new Set();
  for (const note of notes) {
    const page = note.partOf ?? note.name;
    for (const c of parseClaims(note.text)) {
      where.set(c.id, note.name);
      if (normName(c.filed) === normName(page)) stays.add(`${c.source}|${normName(c.filed)}`);
      else moved.push({ c, page, rel: note.rel });
    }
  }
  let rulings = 0;
  const fixed = new Map();
  for (const { c, page, rel } of moved) {
    const src = cited(root, c.source);
    if (src) {
      const mention = src.mentions.filter((m) => [normName(c.as), normName(c.filed)].includes(normName(m.name)));
      addRuling(root, map, { as: c.as, links: [...new Set([...src.line.links, ...mention.flatMap((m) => m.links)])], to: page });
      rulings++;
      if (src.rel) fixed.set(`${src.rel}|${c.filed}`, { rel: src.rel, from: c.filed, to: page, source: c.source });
    }
    const abs = path.join(root, rel);
    writeAtomic(abs, fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n").replace(c.raw, c.raw.replace(/ · filed: .*$/m, ` · filed: ${page}${c.as !== page ? ` · as: ${c.as}` : ""}`)));
  }
  // The digest is relinked only when nothing from that line is still filed under the old name.
  for (const f of fixed.values()) {
    if (stays.has(`${f.source}|${normName(f.from)}`)) continue;
    if (renameMention(root, f.rel, f.from, f.to)) done[`${f.rel}|${normName(f.to)}`] = done[`${f.rel}|${normName(f.from)}`] ?? "moved";
  }
  relink(root, where, map);
  return { moved: moved.length, rulings };
}

/** Move claims to another page, as cut and paste would; then reconcile. For moving many at once. */
export function moveClaims(root, ids, to, { map = currentMap(), kind = "People", done = {} } = {}) {
  const notes = entityNotes(root, map), dest = notes.find((n) => !n.partOf && normName(n.name) === normName(to));
  const rel = dest?.rel ?? newPageRel(map, kind, to);
  let text = dest?.text ?? renderFrontmatter({ kind: "entity", entity_kind: kind, aliases: [] }) + `\n# ${to}\n`;
  const found = [];
  for (const note of notes) {
    if (note.rel === rel) continue;
    let next = note.text;
    for (const c of parseClaims(note.text)) if (ids.includes(c.id)) { next = removeBlock(next, c.raw); text = addBlock(text, renderClaim(c, c.superseded ? /SUPERSEDED by (\[\[[^\]]+\]\])/.exec(c.raw)[1] : undefined)); found.push(c.id); }
    if (next !== note.text) writeAtomic(path.join(root, note.rel), next);
  }
  if (found.length) writeAtomic(path.join(root, rel), text);
  return { moved: found, missing: ids.filter((i) => !found.includes(i)), ...reconcile(root, { map, done }) };
}
