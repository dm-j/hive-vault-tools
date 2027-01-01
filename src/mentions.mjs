// The "- ENTITY:" lines of a daily digest: which people, places, things and so on a day names. The model gives a name, a kind and block numbers;
// code cleans the name, spells it as the existing page does, and writes the link (so a link can never carry anything but a name).
// The lines are an index for the record updater (entity-records.mjs), not digest content: the weekly pass skips them.
import fs from "node:fs";
import path from "node:path";
import { ENTITY_KINDS, kindDir, normName } from "./entities.mjs";
import { listAll } from "./manager/move.mjs";
import { isConflictName } from "./manager/maintenance.mjs";
import { parseFrontmatter } from "./vault.mjs";
import { currentMap } from "./vault-map.mjs";

export const MENTION_REFS = 3;
export const cleanMention = (s) => String(s ?? "").normalize("NFC").replace(/[\[\]|#^\\/:*?"<>\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+|[. ]+$/g, "").slice(0, 80);

/** Every page under the entity, topic and project folders: { name, rel, kind, aliases, generated }. */
export function entityPages(root, map = currentMap()) {
  const dirs = [map.entities, `${map.knowledge}/Topics`, `${map.knowledge}/Projects`];
  return listAll(root).files.filter((f) => /\.md$/i.test(f) && !isConflictName(f) && dirs.some((d) => f.startsWith(d + "/"))).flatMap((rel) => {
    const { data } = parseFrontmatter(fs.readFileSync(path.join(root, rel), "utf8"));
    if (data.part_of) return [];                                     // History and topic files belong to their page
    return { rel, name: path.posix.basename(rel).replace(/\.md$/i, ""), kind: ENTITY_KINDS.find((k) => rel.startsWith(kindDir(map, k) + "/")) ?? data.entity_kind,
      aliases: [].concat(data.aliases ?? []).map(String), generated: String(data.generated) === "true" };
  });
}

/** The pages a name can mean, by title or alias. More than one means the name is ambiguous. */
export function pagesNamed(pages, name) {
  const key = normName(name), byTitle = pages.filter((p) => normName(p.name) === key);
  return byTitle.length ? byTitle : pages.filter((p) => p.aliases.some((a) => normName(a) === key));
}

/** A mention must be borne out by a cited block: some word of the name appears in what was said, or in who said it. */
export function borneOut(name, blocks) {
  const hay = blocks.map((b) => `${b.who} ${b.body}`).join(" ").normalize("NFC").toLowerCase();
  const words = normName(name).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);
  return words.length ? words.some((w) => hay.includes(w)) : hay.includes(normName(name));
}

export function validateMentions(list, { blocks }) {
  const errors = [], byN = new Map(blocks.map((b) => [b.n, b]));
  for (const [i, e] of (list ?? []).entries()) {
    const label = `entity ${i + 1}`, name = cleanMention(e?.name);
    if (!name) { errors.push(`${label}: needs a name`); continue; }
    if (!ENTITY_KINDS.includes(e.kind)) errors.push(`${label} ${JSON.stringify(name)}: kind must be one of ${ENTITY_KINDS.join(", ")}`);
    const cited = (Array.isArray(e.refs) ? e.refs : []).map((r) => byN.get(r));
    if (!cited.length || cited.some((b) => !b)) errors.push(`${label} ${JSON.stringify(name)}: cite blocks you were shown`);
    else if (!borneOut(name, cited)) errors.push(`${label} ${JSON.stringify(name)}: none of the cited blocks names it`);
  }
  return errors;
}

/** One entry per thing: spelled as its page when exactly one page answers to the name, block numbers joined. */
export function mergeMentions(list, pages = []) {
  const by = new Map();
  for (const e of list) {
    const hits = pagesNamed(pages, cleanMention(e.name)), page = hits.length === 1 ? hits[0] : null;
    const name = page?.name ?? cleanMention(e.name), key = normName(name);
    const m = by.get(key) ?? by.set(key, { name, kind: page?.kind ?? e.kind, refs: new Set() }).get(key);
    for (const r of e.refs) m.refs.add(r);
  }
  return [...by.values()].map((m) => ({ ...m, refs: [...m.refs].sort((a, b) => a - b).slice(0, MENTION_REFS) })).sort((a, b) => a.name.localeCompare(b.name));
}

export const mentionText = (m) => `[[${m.name}]] (${m.kind})`;

/** The mention lines of a daily digest: { name, kind, seq, links }. */
export function parseMentions(content) {
  const out = [];
  for (const line of content.split("\n")) {
    const m = /^- ENTITY: \[\[([^\]|]+)\]\] \((\w+)\)((?:\s+\[\[[^\]]+\]\])+)\s+\^(\d{3,})\s*$/.exec(line);
    if (m) out.push({ name: m[1], kind: m[2], seq: Number(m[4]), links: m[3].match(/\[\[[^\]]+\]\]/g) });
  }
  return out;
}

export const MENTION_PROMPT = `
Also list, in \`entities\`, every person, place, organisation, animal, thing, topic or project that the blocks name: its proper name (the fullest form used), its kind (${ENTITY_KINDS.join(", ")}) and up to ${MENTION_REFS} blocks that name it. A mention is enough, whether or not it made an item. List proper, specific names only, never generic nouns ("the car", "a meeting"). Where a name below is the same thing, use that spelling.
`;
