// Entities are a core concept: every name a fact is `about` should resolve to a page. An entity page is a GENERATED VIEW over the facts
// about it (docs/fact-model.md); code writes it. The model's only job (entity-agent.mjs) is a small decision per NEW name: create, alias of
// an existing page, or skip, plus the kind and canonical name. No prose is written by a model here.
//   planEntities     what exists, what to create, what is below the threshold, which names resolve to something we do not manage
//   renderEntityPage the page text from the facts (current, history, invalidated), each line linking to its fact (exact citation)
//   refreshEntities  rebuild managed pages whose fact set changed (hash in frontmatter)
//   applyDecision    validate and apply one agent decision
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { readFacts } from "./facts.mjs";
import { listAll, buildIndex, resolveName, cleanName } from "./manager/move.mjs";
import { renderFrontmatter, writeAtomic } from "./manager/fm.mjs";
import { parseFrontmatter } from "./vault.mjs";
import { currentMap } from "./vault-map.mjs";

export const ENTITY_KINDS = Object.freeze(["People", "Places", "Orgs", "Animals", "Things", "Topics", "Projects"]);
export const kindDir = (map, kind) => (kind === "Topics" ? `${map.knowledge}/Topics` : kind === "Projects" ? `${map.knowledge}/Projects` : `${map.entities}/${kind}`);
export const normName = (s) => String(s).normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim().replace(/^the /, "");
const noMd = (s) => s.replace(/\.md$/i, "");
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** Pages we manage: those marked `generated: true`, wherever they sit under the entity, topic and project folders. */
export function managedPages(root, map = currentMap(), files = listAll(root).files) {
  const dirs = [map.entities, `${map.knowledge}/Topics`, `${map.knowledge}/Projects`];
  const out = [];
  for (const f of files) {
    if (!/\.md$/i.test(f) || !dirs.some((d) => f.startsWith(d + "/"))) continue;
    const { data } = parseFrontmatter(fs.readFileSync(path.join(root, f), "utf8"));
    if (String(data.generated) !== "true") continue;
    out.push({ rel: f, name: path.posix.basename(noMd(f)), kind: data.entity_kind, aliases: [].concat(data.aliases ?? []), builtFrom: data.built_from });
  }
  return out;
}

/** Facts grouped by the (normalised) names they are about. Invalidated facts do not count toward a page. */
export function groupByAbout(facts) {
  const g = new Map();
  for (const f of facts) for (const a of f.about) {
    const k = normName(a);
    const e = g.get(k) ?? g.set(k, { key: k, variants: new Map(), facts: [] }).get(k);
    e.variants.set(a, (e.variants.get(a) ?? 0) + 1);
    e.facts.push(f);
  }
  return g;
}

export function planEntities(root, { map = currentMap(), minFacts = 2, facts = readFacts(root, { map }), skipped = {} } = {}) {
  const { files } = listAll(root), idx = buildIndex(files);
  const managed = managedPages(root, map, files);
  const byKey = new Map();
  for (const p of managed) for (const n of [p.name, ...p.aliases]) byKey.set(normName(n), p);
  const plan = { matched: [], toCreate: [], belowThreshold: [], external: [], skipped: [] };
  for (const g of groupByAbout(facts).values()) {
    const live = g.facts.filter((f) => f.status !== "invalidated");
    const variants = [...g.variants.entries()].sort((a, b) => b[1] - a[1]).map(([v]) => v);
    const page = byKey.get(g.key);
    if (page) { plan.matched.push({ name: variants[0], page: page.rel, facts: live.length }); continue; }
    const hit = variants.map((v) => resolveName(idx, v)).find(Boolean);
    if (hit) { plan.external.push({ name: variants[0], resolvesTo: hit, facts: live.length }); continue; }       // something we do not manage already answers to this name
    if (skipped[g.key]) { plan.skipped.push({ name: variants[0], facts: live.length }); continue; }
    if (live.length < minFacts) { plan.belowThreshold.push({ name: variants[0], facts: live.length }); continue; }
    plan.toCreate.push({ name: variants[0], variants, facts: live.map((f) => ({ rel: f.rel, statement: f.statement, status: f.status, valid_from: f.valid_from })) });
  }
  const near = (n) => [...byKey.values()].filter((p, i, a) => a.indexOf(p) === i && (normName(p.name).includes(normName(n)) || normName(n).includes(normName(p.name)))).map((p) => p.name).slice(0, 5);
  for (const c of plan.toCreate) c.nearby = near(c.name);
  return plan;
}

// ---- rendering --------------------------------------------------------------------------------------------------------------

const one = (s) => s.replace(/\s+/g, " ").trim();
const line = (f, extra = "") => `- ${one(f.statement)} (${f.certainty ?? "CERTAIN"}) [[${noMd(f.rel)}]]${extra}`;
const byNewest = (a, b) => String(b.valid_from ?? b.recorded ?? "").localeCompare(String(a.valid_from ?? a.recorded ?? "")) || (a.rel < b.rel ? -1 : 1);

export function pageFacts(facts, names) {
  const keys = new Set(names.map(normName));
  return facts.filter((f) => f.about.some((a) => keys.has(normName(a))));
}
export const builtFromHash = (facts) => sha(facts.map((f) => `${f.rel}:${f.hash}`).sort().join("\n")).slice(0, 16);

export function renderEntityPage({ name, kind, aliases = [], facts }) {
  const cur = facts.filter((f) => f.status === "active").sort(byNewest);
  const hist = facts.filter((f) => f.status === "superseded").sort(byNewest);
  const bad = facts.filter((f) => f.status === "invalidated").sort(byNewest);
  const L = [renderFrontmatter({ kind: "entity", entity_kind: kind, generated: "true", aliases, built_from: builtFromHash(facts), fact_count: facts.length }).trimEnd(), "", `# ${name}`, "",
    "_Generated from the facts about this subject. Change a fact, not this page: edits here are overwritten._", ""];
  L.push("## Current", "");
  if (!cur.length) L.push("(no current facts)");
  else if (cur.length > 60) {                                     // long pages stay navigable: by year, newest first
    const years = new Map();
    for (const f of cur) { const y = (f.valid_from ?? f.recorded ?? "undated").slice(0, 4); (years.get(y) ?? years.set(y, []).get(y)).push(f); }
    for (const y of [...years.keys()].sort().reverse()) { L.push(`### ${y}`, ""); years.get(y).forEach((f) => L.push(line(f))); L.push(""); }
  } else cur.forEach((f) => L.push(line(f)));
  if (hist.length) {
    L.push("", "## History", "");
    for (const f of hist) L.push(line(f, f.superseded_by.length ? ` — superseded by ${f.superseded_by.map((s) => `[[${s}]]`).join(", ")}` : ""));
  }
  if (bad.length) { L.push("", "## Invalidated", ""); bad.forEach((f) => L.push(line(f, f.invalidated_reason ? ` — ${one(f.invalidated_reason)}` : ""))); }
  return L.join("\n") + "\n";
}

// ---- applying ---------------------------------------------------------------------------------------------------------------

const safeName = (s) => cleanName(String(s)).replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 80);

/** Rebuild managed pages whose fact set changed. write=false counts only. */
export function refreshEntities(root, { map = currentMap(), write = false, facts = readFacts(root, { map }) } = {}) {
  const res = { pages: 0, rebuilt: 0, unchanged: 0 };
  for (const p of managedPages(root, map)) {
    res.pages++;
    const pf = pageFacts(facts, [p.name, ...p.aliases]);
    if (builtFromHash(pf) === String(p.builtFrom)) { res.unchanged++; continue; }
    res.rebuilt++;
    if (write) writeAtomic(path.join(root, p.rel), renderEntityPage({ name: p.name, kind: p.kind, aliases: p.aliases, facts: pf }));
  }
  return res;
}

/**
 * Apply one decision from the entity agent: { name, action: "create" | "alias" | "skip", kind?, canonical?, aliases?, target? }.
 * Throws a message on anything invalid (nothing is written). Returns { action, path? }.
 */
export function applyDecision(root, d, { map = currentMap(), facts = readFacts(root, { map }), state } = {}) {
  if (!d || typeof d.name !== "string") throw new Error("a decision needs the name it is about");
  if (d.action === "skip") { if (state) state[normName(d.name)] = { action: "skip", at: new Date().toISOString().slice(0, 10) }; return { action: "skip" }; }
  const managed = managedPages(root, map);
  if (d.action === "alias") {
    const page = managed.find((p) => normName(p.name) === normName(d.target ?? "") || p.aliases.some((a) => normName(a) === normName(d.target ?? "")));
    if (!page) throw new Error(`alias of ${JSON.stringify(d.target)}: no such generated page`);
    const aliases = [...new Set([...page.aliases, d.name])];
    writeAtomic(path.join(root, page.rel), renderEntityPage({ name: page.name, kind: page.kind, aliases, facts: pageFacts(facts, [page.name, ...aliases]) }));
    return { action: "alias", path: page.rel };
  }
  if (d.action !== "create") throw new Error(`action must be create, alias or skip (got ${JSON.stringify(d.action)})`);
  if (!ENTITY_KINDS.includes(d.kind)) throw new Error(`kind must be one of ${ENTITY_KINDS.join(", ")}`);
  let name = safeName(d.canonical || d.name);
  if (!name) throw new Error("the canonical name is empty after cleaning");
  const { files } = listAll(root), idx = buildIndex(files);
  // a different note already answers to this name (any folder, any case): add the kind so links stay unambiguous
  if (resolveName(idx, name)) { name = `${name} (${d.kind})`; if (resolveName(idx, name)) throw new Error(`a note named ${name} already exists`); }
  // every other spelling (the about name the facts use, the proposed canonical name, aliases) stays an alias, so the facts still find the page
  const aliases = [...new Set([d.name, d.canonical, ...(d.aliases ?? [])].filter(Boolean).map(String).filter((a) => normName(a) !== normName(name)))];
  const rel = `${kindDir(map, d.kind)}/${name}.md`;
  if (fs.existsSync(path.join(root, rel))) throw new Error(`${rel} already exists`);
  const pf = pageFacts(facts, [name, ...aliases]);
  if (!pf.length) throw new Error("no facts are about this name or its aliases");
  writeAtomic(path.join(root, rel), renderEntityPage({ name, kind: d.kind, aliases, facts: pf }));
  return { action: "create", path: rel };
}
