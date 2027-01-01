// Entity pages kept up to date from the daily digests, one day at a time, oldest first. The digest's ENTITY lines say whom a day named; its items are
// the only source of claims, and each claim cites one or more of them. ONLY the vault's designated manager runs this (it is shared data); it reads the
// digests of every writer. A page a person may edit is never rewritten: code adds claim blocks, moves superseded ones to History and, when a page grows
// long, moves topics to files beside it. Pages generated from facts are left alone. A passing mention adds nothing and makes no page.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { openSession as realOpen } from "./pi.mjs";
import { currentMap } from "./vault-map.mjs";
import { parseModels } from "./digest.mjs";
import { parseDaily } from "./weekly.mjs";
import { normName, ENTITY_KINDS } from "./entities.mjs";
import { entityPages, parseMentions, cleanMention } from "./mentions.mjs";
import { renderFrontmatter, writeAtomic } from "./manager/fm.mjs";
import { claimId, parseClaims, renderClaim, entityNotes, newPageRel, partRel, partPage, addBlock, removeBlock, relink, loadRulings, ruledTarget, reconcile } from "./claims.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLAIMS_MAX = 8, WORDS_MAX = 40, LINES_SHOWN = 40, PAGE_CHARS = 12000;
export const PAGE_LINES = 200;
const VOICE = /\b(you|your|yours|we|our|let me|let's)\b|\bI\b|\bI'(?:m|ve|ll|d)\b/i;
const slug = (s) => normName(s).replace(/[^\p{L}\p{N}]+/gu, "-");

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
 * Mentions not yet looked at, grouped by (day, name): records grow in date order. `done` maps "<digest rel>|<normalised name>" to the day it was handled.
 * Keyed by name, not line number, so a regenerated digest does not add the same day to a record twice.
 */
export function pendingMentions(root, done = {}, { map = currentMap(), today } = {}) {
  const out = new Map();
  for (const d of allDigests(root, map)) {
    if (today && d.date >= today) continue;
    for (const m of parseMentions(fs.readFileSync(path.join(root, d.rel), "utf8"))) {
      const name = cleanMention(m.name), key = `${d.date}|${normName(name)}`, mark = `${d.rel}|${normName(name)}`;
      if (!name || done[mark] || !ENTITY_KINDS.includes(m.kind)) continue;
      const g = out.get(key) ?? out.set(key, { date: d.date, name, kind: m.kind, links: new Set(), marks: new Set(), digests: new Set() }).get(key);
      for (const l of m.links) g.links.add(l);
      g.marks.add(mark); g.digests.add(d.rel);
    }
  }
  return [...out.values()].map((g) => ({ ...g, links: [...g.links], marks: [...g.marks], digests: [...g.digests] })).sort((a, b) => (a.date + a.name < b.date + b.name ? -1 : 1));
}

/** Every page a name can mean: titled so, titled "Name (something)", or carrying it as an alias. */
export function candidates(pages, name) {
  const key = normName(name);
  return pages.filter((p) => normName(p.name) === key || normName(p.name).startsWith(key + " (") || p.aliases.some((a) => normName(a) === key));
}

/** The digest items about a mention: those citing a transcript block the mention cites, or naming it. */
export function digestLines(root, group, names) {
  const words = names.flatMap((n) => [n, group.kind === "People" ? n.split(" ")[0] : n]).map((n) => normName(n.replace(/\s*\(.*\)$/, ""))).filter((n) => n.length >= 3);
  const named = (t) => words.some((w) => new RegExp(`(?<![\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u").test(t.toLowerCase()));
  const out = [];
  for (const rel of group.digests) for (const l of parseDaily(fs.readFileSync(path.join(root, rel), "utf8"))) {
    if (l.links.some((x) => group.links.includes(x)) || named(l.text)) out.push({ text: l.text.replace(/^[A-Z][A-Z0-9-]*: /, ""), links: l.links, source: `[[${rel.replace(/\.md$/, "")}#^${String(l.seq).padStart(3, "0")}]]` });
  }
  return out.slice(0, LINES_SHOWN);
}

export function validateRecord(draft, { max, current = [], others = [] }) {
  const claims = draft?.claims, errors = [];
  if (!Array.isArray(claims)) return ["claims must be a list (empty if nothing lasting was learned)"];
  if (claims.length > CLAIMS_MAX) errors.push(`${claims.length} claims, limit ${CLAIMS_MAX}`);
  const byId = new Map(current.map((c) => [c.id, c])), taken = new Set();
  const refsOk = (r) => Array.isArray(r) && r.length && r.every((n) => Number.isInteger(n) && n >= 1 && n <= max);
  claims.forEach((l, i) => {
    const label = `claim ${i + 1}`, t = String(l?.text ?? "").trim();
    if (!t) { errors.push(`${label}: empty`); return; }
    if (/\[\[|\]\]|#\d+|\n|\^/.test(t)) errors.push(`${label}: one line of plain prose; line numbers go in refs`);
    if (t.split(/\s+/).length > WORDS_MAX) errors.push(`${label}: over ${WORDS_MAX} words`);
    const v = VOICE.exec(t.replace(/"[^"]*"|“[^”]*”/g, " ")); if (v) errors.push(`${label}: speaks as a participant ("${v[0]}"); write neutral third person`);
    if (!refsOk(l.refs)) errors.push(`${label}: cite the numbers of digest lines you were shown`);
    if (l.since && !/^\d{4}(-\d{2}){0,2}$/.test(l.since)) errors.push(`${label}: since is YYYY, YYYY-MM or YYYY-MM-DD`);
    for (const id of l.replaces ?? []) {
      if (!byId.has(id)) errors.push(`${label}: ${id} is not a current claim of this record`);
      else if (taken.has(id)) errors.push(`${label}: ${id} is already replaced`);
      taken.add(id);
    }
  });
  for (const id of draft.related ?? []) if (!others.some((c) => c.id === id)) errors.push(`related: ${id} is not a claim you were shown on another page`);
  if (draft.unsure?.length && !refsOk(draft.unsure)) errors.push("unsure: line numbers you were shown");
  return errors;
}

/** One model call with one tool, down the model chain until a submission passes. */
export async function call({ tool, parameters, system, prompt, validate, model, routerUrl, open, images }) {
  const chain = parseModels(model);
  let error = "no model";
  for (const m of chain.length ? chain : [model]) {
    let accepted = null, submits = 0, dispose = () => {};
    const factory = (pi) => pi.registerTool({
      name: tool, label: tool, description: "Submit the answer. Rejected submissions list what to fix.", parameters,
      async execute(_id, p) {
        if (++submits > 4) throw new Error("too many rejected submissions");
        const errors = validate(p);
        if (errors.length) throw new Error("REJECTED:\n- " + errors.join("\n- "));
        accepted = p;
        return { content: [{ type: "text", text: "Accepted. Reply with one word." }], details: {} };
      },
    });
    try {
      const s = await open({ tools: [tool], factory, systemPrompt: system, model: m, routerUrl });
      dispose = s.dispose;
      await s.session.prompt(prompt, images ? { images } : undefined);
    } catch (e) { error = String(e.message).slice(0, 160); } finally { dispose(); }
    if (accepted) return { ok: true, value: accepted };
  }
  return { ok: false, error };
}

const promptFile = (f) => fs.readFileSync(path.join(here, "../prompts", f), "utf8");
const RECORD_PARAMS = Type.Object({
  claims: Type.Array(Type.Object({ text: Type.String(), refs: Type.Array(Type.Number()), since: Type.Optional(Type.String()), replaces: Type.Optional(Type.Array(Type.String())) })),
  related: Type.Optional(Type.Array(Type.String())),
  unsure: Type.Optional(Type.Array(Type.Number())),
});

/** When a page is long, move claims to topic files beside it. The model only groups ids; code moves the blocks. */
async function splitPage({ root, map, pageRel, name, limit, model, routerUrl, open }) {
  const abs = path.join(root, pageRel);
  let text = fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n");
  const claims = parseClaims(text);
  if (text.split("\n").length <= limit || claims.length < 6) return false;
  const r = await call({
    tool: "submit_split", model, routerUrl, open, system: promptFile("entity-split.md"),
    parameters: Type.Object({ topics: Type.Array(Type.Object({ title: Type.String(), summary: Type.String(), ids: Type.Array(Type.String()) })) }),
    prompt: `SUBJECT: ${name}\n\n${claims.map((c) => `${c.id} ${c.said} ${c.text}`).join("\n")}`,
    validate: (p) => {
      const errors = [], seen = new Set(), known = new Set(claims.map((c) => c.id));
      if (!p.topics?.length) errors.push("give at least one topic");
      for (const t of p.topics ?? []) {
        const title = cleanMention(t.title);
        if (!title || title !== t.title || /^history$/i.test(title)) errors.push(`topic ${JSON.stringify(t.title)}: a short plain title, not "History"`);
        if (!t.summary?.trim() || /\n|\[\[/.test(t.summary)) errors.push(`topic ${t.title}: a one-line summary`);
        for (const id of t.ids ?? []) { if (!known.has(id) || seen.has(id)) errors.push(`${id}: unknown or listed twice`); seen.add(id); }
      }
      return errors;
    },
  });
  if (!r.ok) return false;
  const where = new Map();
  for (const t of r.value.topics) {
    const rel = partRel(pageRel, t.title), file = path.join(root, rel), noteName = path.posix.basename(rel, ".md");
    let part = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : partPage(name, t.title);
    for (const id of t.ids) { const c = claims.find((x) => x.id === id); part = addBlock(part, renderClaim(c)); text = removeBlock(text, c.raw); where.set(id, noteName); }
    if (!t.ids.length) continue;
    writeAtomic(file, part);
    if (!text.includes(`[[${noteName}]]`)) text = text.replace(/\n*$/, "\n") + (text.includes("\n## More\n") ? "" : "\n## More\n\n") + `- [[${noteName}]]: ${t.summary.trim()}\n`;
  }
  writeAtomic(abs, text);
  relink(root, where, map);
  return where.size > 0;
}

/** Add accepted claims to a page (made if new), moving what they replace to History. Returns the number added and replaced. */
function apply({ root, map, page, name, kind, date, filedAs, lines, value, others, confidence }) {
  const pageRel = page?.rel ?? newPageRel(map, kind, name), abs = path.join(root, pageRel);
  let text = page ? fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n") : renderFrontmatter({ kind: "entity", entity_kind: kind, aliases: [] }) + `\n# ${name}\n`;
  const notes = entityNotes(root, map), moved = new Map();
  let added = 0, replaced = 0;
  for (const l of value.claims) {
    const source = lines[Math.min(...l.refs) - 1].source;
    const c = { id: claimId(source, name, l.text.trim()), confidence, said: date, since: l.since, text: l.text.trim().replace(/\s+/g, " "), source, filed: name, as: filedAs };
    if (notes.some((n) => n.text.includes(`^${c.id}`)) || text.includes(`^${c.id}`)) continue;
    const extra = [...new Set(l.refs)].map((n) => lines[n - 1].source).filter((s) => s !== source).slice(0, 2);
    const block = renderClaim({ ...c, also: extra.join(" ") });
    for (const id of l.replaces ?? []) {
      const inPage = parseClaims(text).find((x) => x.id === id);
      const note = inPage ? null : entityNotes(root, map).find((n) => n.text.includes(`^${id}`));
      const old = inPage ?? parseClaims(note?.text ?? "").find((x) => x.id === id);
      if (!old || (c.since ?? c.said) < (old.since ?? old.said)) continue;                  // something true earlier never replaces something true later
      if (c.confidence && !old.confidence) continue;                                        // nor something doubted something that was not
      const histRel = partRel(pageRel, "History"), hist = path.join(root, histRel), histName = path.posix.basename(histRel, ".md");
      const history = fs.existsSync(hist) ? fs.readFileSync(hist, "utf8") : partPage(name, "History");
      writeAtomic(hist, addBlock(history, renderClaim(old, `[[${path.posix.basename(pageRel, ".md")}#^${c.id}]]`)));
      if (inPage) text = removeBlock(text, old.raw); else writeAtomic(path.join(root, note.rel), removeBlock(note.text, old.raw));
      if (!text.includes(`[[${histName}]]`)) text = text.replace(/\n*$/, "\n") + (text.includes("\n## More\n") ? "" : "\n## More\n\n") + `- [[${histName}]]: what is no longer current\n`;
      moved.set(id, histName); replaced++;
    }
    text = addBlock(text, block); added++;
  }
  for (const id of value.related ?? []) {
    const link = `[[${others.find((c) => c.id === id).note}#^${id}]]`;
    if (!text.includes(link)) text = text.includes("\n## Related\n") ? text.replace("\n## Related\n\n", `\n## Related\n\n- ${link}\n`) : text.replace(/\n*$/, "\n") + `\n## Related\n\n- ${link}\n`;
  }
  if (added || (value.related?.length && page)) writeAtomic(abs, text);
  relink(root, moved, map);
  return { added, replaced, pageRel };
}

const question = (root, map, id, title, body) => {
  const q = path.join(root, map.registry, "Questions", `${id}.md`);
  if (!fs.existsSync(q)) writeAtomic(q, renderFrontmatter({ id: `q-${id}`, kind: "question", status: "open", source: "entity-records" }) + `# ${title}\n\n${body}\n`);
};

/**
 * What these lines teach about one name: { name, kind, date }. Each line is { text, links, source }. Every page the name can mean is asked about.
 * Returns { failed, pages }; adds to the counts in `out`.
 */
export async function recordAbout({ root, map, group, lines: all, pages, rulings, model, routerUrl, open = realOpen, dryRun = false, pageLines = PAGE_LINES, out, context = "", confidence }) {
    const named = candidates(pages, group.name);
    // lines a person has ruled on go to the page they named, and nowhere else
    const ruled = new Map(), free = [];
    for (const l of all) { const to = ruledTarget(rulings, group.name, l.links); if (to) (ruled.get(to) ?? ruled.set(to, []).get(to)).push(l); else free.push(l); }
    const targets = [...ruled].map(([to, lines]) => ({ name: to, lines, sure: true }));
    if (free.length) for (const p of named.length ? named : [{ name: group.name }]) targets.push({ name: p.name, lines: free });
    let failed = false;
    const unsure = new Set();
    for (const t of targets) {
      const page = pages.find((p) => normName(p.name) === normName(t.name));
      if (page?.generated) { out.skipped++; continue; }
      const notes = entityNotes(root, map), name = page?.name ?? t.name;
      const mine = notes.filter((n) => normName(n.partOf ?? n.name) === normName(name));
      const current = mine.flatMap((n) => parseClaims(n.text)).filter((c) => !c.superseded);
      const sources = new Set(t.lines.map((l) => l.source));
      const others = notes.filter((n) => !mine.includes(n)).flatMap((n) => parseClaims(n.text).filter((c) => sources.has(c.source) && !c.superseded).map((c) => ({ ...c, note: n.name })));
      const twins = t.sure ? [] : named.filter((p) => normName(p.name) !== normName(name));
      const intro = (p) => fs.readFileSync(path.join(root, p.rel), "utf8").replace(/^---[\s\S]*?\n---\n/, "").trim().slice(0, 500);
      const pageText = page ? fs.readFileSync(path.join(root, page.rel), "utf8").slice(0, PAGE_CHARS) : "(no record yet)";
      out.looked++;
      const r = await call({
        tool: "submit_record", parameters: RECORD_PARAMS, system: promptFile("entity-record.md"), model, routerUrl, open,
        validate: (p) => validateRecord(p, { max: t.lines.length, current, others }),
        prompt: `SUBJECT: ${name} (${page?.kind ?? group.kind})\nDAY: ${group.date}\n${context}${t.sure ? "The owner has confirmed that these lines mean this subject.\n" : ""}\nRECORD SO FAR:\n${pageText}\n\nCURRENT CLAIMS:\n${current.map((c) => `${c.id} ${c.said} ${c.text}`).join("\n") || "(none)"}\n`
          + (twins.length ? `\nOTHERS ALSO CALLED ${group.name} (a line about one of these is NOT about the subject):\n${twins.map((p) => `- ${p.name}: ${intro(p)}`).join("\n")}\n` : "")
          + (others.length ? `\nALREADY RECORDED ON OTHER PAGES from these lines:\n${others.map((c) => `${c.id} (${c.note}) ${c.text}`).join("\n")}\n` : "")
          + `\nDIGEST LINES:\n${t.lines.map((l, n) => `#${n + 1} ${l.text}`).join("\n")}`,
      });
      if (!r.ok) { out.failed++; failed = true; continue; }
      for (const n of r.value.unsure ?? []) unsure.add(t.lines[n - 1].source);
      if (!r.value.claims.length && !(page && r.value.related?.length)) { out.nothing++; continue; }
      if (dryRun) { out[page ? "updated" : "created"]++; continue; }
      const a = apply({ root, map, page, name, kind: page?.kind ?? group.kind, date: group.date, filedAs: group.name, lines: t.lines, value: r.value, others, confidence });
      if (a.added) { await splitPage({ root, map, pageRel: a.pageRel, name, limit: pageLines, model, routerUrl, open }); out[page ? "updated" : "created"]++; }
      else out.nothing++;
      if (!page) pages = entityPages(root, map);
    }
    if (unsure.size && !dryRun) question(root, map, `entity-${slug(group.name)}-${group.date}`, `Which ${group.name}?`,
      `It was not clear whom these lines of ${group.date} are about: ${[...unsure].join(" ")}\n\nTo record one, add a line to [[Entity-Rulings]]: \`- "${group.name}" in <the transcript links of that line> => [[Page]]\`.`);
    return { failed, pages };
}

/**
 * One pass. Updates `done` in place (saved by the caller). `limit` caps the model calls of a pass; the rest wait for the next one.
 * Claims a person has moved are taken in first. Returns { looked, updated, created, nothing, skipped, failed, left, moved }.
 */
export async function runRecords({ root, done = {}, today, model, routerUrl, map = currentMap(), open = realOpen, limit = 200, dryRun = false, save = () => {}, pageLines = PAGE_LINES }) {
  const out = { looked: 0, updated: 0, created: 0, nothing: 0, skipped: 0, failed: 0, left: 0, moved: 0 };
  if (!dryRun) { out.moved = reconcile(root, { map, done }).moved; if (out.moved) save(done); }
  const pending = pendingMentions(root, done, { map, today }), rulings = loadRulings(root, map);
  let pages = entityPages(root, map);
  const mark = (g) => { if (!dryRun) { for (const k of g.marks) done[k] = today ?? g.date; save(done); } };
  for (const [i, group] of pending.entries()) {
    if (out.looked >= limit) { out.left = pending.length - i; break; }
    const named = candidates(pages, group.name);
    const all = digestLines(root, group, [group.name, ...named.flatMap((p) => [p.name, ...p.aliases])]);
    if (!all.length) { out.nothing++; mark(group); continue; }
    const r = await recordAbout({ root, map, group, lines: all, pages, rulings, model, routerUrl, open, dryRun, pageLines, out });
    pages = r.pages;
    const failed = r.failed;
    if (!failed) mark(group);
    else break;                                                       // later days must not be applied over a missing earlier one
  }
  return out;
}
