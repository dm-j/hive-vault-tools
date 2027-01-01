// Syncthing conflict copies in the wiki, merged by code. The same two versions always give the same bytes (claims in a fixed order, no time stamps),
// so two instances that both merge do not make a new conflict. Text a person wrote differently on both sides is kept, marked, never guessed at.
import fs from "node:fs";
import path from "node:path";
import { listAll } from "./manager/move.mjs";
import { writeAtomic, renderFrontmatter } from "./manager/fm.mjs";
import { parseFrontmatter } from "./vault.mjs";
import { isConflictName } from "./manager/maintenance.mjs";
import { normName } from "./entities.mjs";
import { currentMap } from "./vault-map.mjs";
import { parseClaims, renderClaim, entityNotes, loadRulings, ruledTarget, rulingsRel, removeBlock } from "./claims.mjs";

const SUFFIX = /\.sync-conflict-\d{8}-\d{6}-[A-Z0-9]+(?=\.md$)/;
const CLASH = "## Conflicting text (check)";
const dirsOf = (map) => [map.entities, `${map.knowledge}/Topics`, `${map.knowledge}/Projects`];

/** Conflict copies of entity notes and of the rulings, vault-relative, in name order. */
export function findConflicts(root, map = currentMap()) {
  const rulings = rulingsRel(map).replace(/\.md$/, "");
  return listAll(root).files.filter((f) => /\.md$/i.test(f) && isConflictName(f) && (dirsOf(map).some((d) => f.startsWith(d + "/")) || f.startsWith(rulings))).sort();
}

const order = (a, b) => (a.said + a.id < b.said + b.id ? -1 : 1);
const marker = (c) => /^> SUPERSEDED by (\[\[[^\]]+\]\])/.exec(c.raw)?.[1];
const again = (c) => renderClaim(c, marker(c));

/** Split a note into frontmatter, free text, claims and the two link lists. */
function parts(text) {
  const t = text.replace(/\r\n/g, "\n"), { data, body } = parseFrontmatter(t), claims = parseClaims(body);
  let rest = body;
  for (const c of claims) rest = rest.replace(c.raw, "");
  const free = [], lists = { Related: [], More: [] };
  let list = null;
  for (const line of rest.split("\n")) {
    const h = /^## (Related|More)\s*$/.exec(line);
    if (h) { list = h[1]; continue; }
    if (list && /^- \[\[/.test(line)) lists[list].push(line);
    else if (!list || line.trim()) { list = null; free.push(line); }
  }
  return { data, claims, lists, free: free.join("\n").replace(/\n{3,}/g, "\n\n").trim() };
}

export function mergeNote(ours, theirs) {
  const a = parts(ours), b = parts(theirs);
  const claims = new Map(a.claims.map((c) => [c.id, c]));
  for (const c of b.claims) { const have = claims.get(c.id); if (!have || (c.superseded && !have.superseded)) claims.set(c.id, c); }
  const data = { ...b.data, ...a.data };
  if (a.data.aliases || b.data.aliases) data.aliases = [...new Set([].concat(a.data.aliases ?? [], b.data.aliases ?? []).map(String))].sort();
  let free = a.free;
  const seen = new Set(a.free.split("\n").map((l) => l.trim()));
  const extra = b.free.split("\n").filter((l) => l.trim() && !seen.has(l.trim()) && l.trim() !== CLASH);
  if (extra.length) free += `${free.includes(CLASH) ? "\n" : `\n\n${CLASH}\n\n`}${extra.join("\n")}`;
  let out = (Object.keys(data).length ? renderFrontmatter(data) : "") + "\n" + free + "\n";
  for (const c of [...claims.values()].sort(order)) out += "\n" + again(c);
  for (const [name, x] of Object.entries(a.lists)) {
    const lines = [...new Set([...x, ...b.lists[name]])].sort();
    if (lines.length) out += `\n## ${name}\n\n${lines.join("\n")}\n`;
  }
  return out;
}

/**
 * One claim, one place. Two copies come from a move or a replacement made on one side only: the superseded copy wins, then the one a person moved,
 * then the one a ruling names, then the one in a topic file. Current claims with the same words on one page are joined.
 */
export function dedupe(root, map = currentMap()) {
  const rulings = loadRulings(root, map), notes = entityNotes(root, map), byId = new Map(), drop = new Map(), renamed = new Map();
  for (const note of notes) for (const c of parseClaims(note.text)) (byId.get(c.id) ?? byId.set(c.id, []).get(c.id)).push({ c, note, page: note.partOf ?? note.name });
  const links = (c) => { const m = /^\[\[([^\]#|]+)#\^(\d{3,})\]\]$/.exec(c.source); if (!m) return [c.source]; try { return new RegExp(`^- .*\\^${m[2]}\\s*$`, "m").exec(fs.readFileSync(path.join(root, `${m[1]}.md`), "utf8"))?.[0].match(/\[\[[^\]]+\]\]/g) ?? []; } catch { return []; } };
  const score = ({ c, note, page }) => (c.superseded ? 8 : 0) + (normName(c.filed) !== normName(page) ? 4 : 0) + (normName(ruledTarget(rulings, c.as, links(c)) ?? "") === normName(page) ? 2 : 0) + (note.partOf ? 1 : 0);
  const lose = (x) => (drop.get(x.note.rel) ?? drop.set(x.note.rel, []).get(x.note.rel)).push(x.c.raw);
  const kept = [];
  for (const copies of byId.values()) {
    copies.sort((a, b) => score(b) - score(a) || (a.note.rel < b.note.rel ? -1 : 1));
    kept.push(copies[0]);
    for (const x of copies.slice(1)) if (x.note.rel !== copies[0].note.rel) lose(x);
  }
  const byText = new Map();
  for (const x of kept.filter((x) => !x.c.superseded).sort((a, b) => order(a.c, b.c))) {
    const key = `${normName(x.page)}|${normName(x.c.text)}`, first = byText.get(key);
    if (first) { lose(x); renamed.set(x.c.id, first.c.id); } else byText.set(key, x);
  }
  let removed = 0;
  for (const note of notes) {
    let text = note.text;
    for (const raw of drop.get(note.rel) ?? []) { text = removeBlock(text, raw); removed++; }
    for (const [from, to] of renamed) text = text.replaceAll(`#^${from}]]`, `#^${to}]]`);
    if (text !== note.text) writeAtomic(path.join(root, note.rel), text);
  }
  return removed;
}

/** Merge these conflict copies into their notes, keeping a copy of both versions outside the vault. Returns how many were merged. */
export function resolveConflicts(root, rels, { map = currentMap(), backupDir } = {}) {
  let merged = 0;
  for (const rel of [...rels].sort()) {
    const theirs = path.join(root, rel), ours = path.join(root, rel.replace(SUFFIX, ""));
    if (!fs.existsSync(theirs) || theirs === ours) continue;                // someone else has dealt with it
    const b = fs.readFileSync(theirs, "utf8"), a = fs.existsSync(ours) ? fs.readFileSync(ours, "utf8") : null;
    if (backupDir) {
      fs.mkdirSync(backupDir, { recursive: true });
      fs.writeFileSync(path.join(backupDir, path.basename(rel)), b);
      if (a !== null) fs.writeFileSync(path.join(backupDir, path.basename(rel) + ".ours"), a);
    }
    if (a === null) writeAtomic(ours, b);                                   // deleted on one side, changed on the other: the change is kept
    else if (ours.endsWith(path.basename(rulingsRel(map)))) {
      const lines = a.replace(/\r\n/g, "\n").trimEnd().split("\n");
      writeAtomic(ours, [...lines, ...b.replace(/\r\n/g, "\n").split("\n").filter((l) => l.startsWith("- ") && !lines.includes(l))].join("\n") + "\n");
    } else writeAtomic(ours, mergeNote(a, b));
    fs.rmSync(theirs, { force: true });
    merged++;
  }
  if (merged) dedupe(root, map);
  return merged;
}
