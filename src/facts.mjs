// The fact model (docs/fact-model.md): one fact per file, state in frontmatter, so code (not a model) can decide what is current.
//   * parseFact / renderFact / factFileName      the format
//   * lintFacts                                  deterministic checks over frontmatter and the link graph; no model, incremental via dirtySet
//   * contradictionCandidates                    which ACTIVE facts a model should compare (subject groups, overlap in time), never superseded ones
//   * searchFacts / rankFacts                    active first by score, then superseded in date order, invalidated/archived only on request
// Facts live under <knowledge>/Facts/; reading them costs the frontmatter and one short statement each.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parseFrontmatter } from "./vault.mjs";
import { findBlock } from "./elements.mjs";
import { listAll, buildIndex, resolveName, cleanName } from "./manager/move.mjs";
import { currentMap, isEvidencePath } from "./vault-map.mjs";

export const FACT_STATUS = Object.freeze(["active", "superseded", "invalidated", "archived"]);
export const CERTAINTY = Object.freeze(["CERTAIN", "SPECULATIVE", "DOUBTFUL", "UNCERTAIN"]);
export const factsDir = (map = currentMap()) => `${map.knowledge}/Facts`;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^fct-[0-9a-f]{8,}$/;
const LINK_FIELDS = ["about", "supersedes", "superseded_by", "sources"];
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

// ---- format -----------------------------------------------------------------------------------------------------------------

const unwrap = (v) => { const m = /^\[\[([^\]|#]+)((?:#[^\]|]*)?)(?:\|[^\]]*)?\]\]$/.exec(String(v).trim()); return m ? m[1].trim() + (m[2] ?? "") : String(v).trim(); };
const list = (v) => (v === undefined || v === null || v === "" ? [] : [].concat(v).map((x) => String(x).trim()).filter(Boolean));

/** A fact from a note's text: fields normalised (links unwrapped, lists always arrays) plus the statement and a content hash. */
export function parseFact(rel, text) {
  const { data, body } = parseFrontmatter(text);
  const f = {
    rel, hash: sha(text), kind: data.kind, id: data.id, status: data.status, certainty: data.certainty,
    valid_from: data.valid_from ? String(data.valid_from) : undefined, valid_to: data.valid_to ? String(data.valid_to) : undefined,
    last_verified: data.last_verified ? String(data.last_verified) : undefined, recorded: data.recorded ? String(data.recorded) : undefined,
    keywords: list(data.keywords), tags: list(data.tags), statement: body.trim(),
    reviewed: list(data.reviewed), invalidated_reason: data.invalidated_reason ? String(data.invalidated_reason) : undefined,
  };
  for (const k of LINK_FIELDS) f[k] = list(data[k]).map(unwrap);
  return f;
}

const quote = (v) => (/^\[\[/.test(v) || /[:#]\s|^[\s>|*&!%@`'"-]/.test(v) ? JSON.stringify(v) : v);
const wl = (t) => `[[${t}]]`;

/** The text of a fact note. Wikilink values are quoted (Obsidian reads an unquoted [[x]] in YAML as a nested list). */
export function renderFact(f) {
  const lines = ["---", ...(f.id ? [`id: ${f.id}`] : []), "kind: fact", `status: ${f.status ?? "active"}`];
  const arr = (k, vals, link) => { if (!vals?.length) { lines.push(`${k}: []`); return; } lines.push(`${k}:`); for (const v of vals) lines.push(`  - ${quote(link ? wl(v) : v)}`); };
  arr("about", f.about, true);
  if (f.certainty) lines.push(`certainty: ${f.certainty}`);
  if (f.valid_from) lines.push(`valid_from: ${f.valid_from}`);
  if (f.valid_to) lines.push(`valid_to: ${f.valid_to}`);
  if (f.recorded) lines.push(`recorded: ${f.recorded}`);
  arr("supersedes", f.supersedes, true);
  arr("superseded_by", f.superseded_by, true);
  arr("sources", f.sources, true);
  arr("keywords", f.keywords, false);
  arr("tags", f.tags, false);
  if (f.reviewed?.length) arr("reviewed", f.reviewed, false);
  if (f.invalidated_reason) lines.push(`invalidated_reason: ${JSON.stringify(f.invalidated_reason)}`);
  if (f.last_verified) lines.push(`last_verified: ${f.last_verified}`);
  lines.push("---", "", f.statement.trim(), "");
  return lines.join("\n");
}

export const newFactId = (statement, salt = "") => "fct-" + sha(statement + "\0" + salt).slice(0, 12);

/** `YYYY-MM-DD - Fact - Short Title.md`: date-sortable, no em dashes, nothing Windows rejects. */
export function factFileName(date, title) {
  const t = cleanName(String(title)).replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 80) || "Untitled";
  return `${date} - Fact - ${t}.md`;
}

// ---- reading all facts ------------------------------------------------------------------------------------------------------

export function readFacts(root, { map = currentMap() } = {}) {
  const dir = path.join(root, factsDir(map)), out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isSymbolicLink() || e.name.startsWith(".")) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".md")) { const rel = path.relative(root, p).split(path.sep).join("/"); out.push(parseFact(rel, fs.readFileSync(p, "utf8"))); }
    }
  };
  walk(dir);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

// ---- incremental state ------------------------------------------------------------------------------------------------------

/** Content hashes now vs. the last run: the facts that changed, plus their one-hop neighbours (a change can create a conflict next door). */
export function dirtySet(facts, prev = {}) {
  const byRel = new Map(facts.map((f) => [f.rel, f]));
  const index = buildIndex(facts.map((f) => f.rel));
  const resolve = (t) => resolveName(index, t);
  const changed = new Set(facts.filter((f) => prev[f.rel] !== f.hash).map((f) => f.rel));
  for (const r of Object.keys(prev)) if (!byRel.has(r)) changed.add(r);          // a deleted fact dirties whoever pointed at it
  const dirty = new Set([...changed].filter((r) => byRel.has(r)));
  for (const f of facts) {
    const targets = [...f.supersedes, ...f.superseded_by].map(resolve).filter(Boolean);
    if (targets.some((t) => changed.has(t))) dirty.add(f.rel);
    if (changed.has(f.rel)) targets.forEach((t) => dirty.add(t));
  }
  const gone = [...changed].filter((r) => !byRel.has(r));
  if (gone.length) for (const f of facts) if (!dirty.has(f.rel) && [...f.supersedes, ...f.superseded_by].some((t) => gone.some((g) => g.endsWith(t + ".md") || g.includes(t)))) dirty.add(f.rel);
  return dirty;
}
export const stateOf = (facts) => Object.fromEntries(facts.map((f) => [f.rel, f.hash]));

// ---- lint -------------------------------------------------------------------------------------------------------------------

const finding = (code, severity, rel, message) => ({ code, severity, path: rel, message });
const isDate = (s) => DATE.test(s) && !Number.isNaN(Date.parse(s));

/**
 * Deterministic checks. `only` (a Set of paths, e.g. from dirtySet) restricts WHICH facts are reported; the cross-fact checks still read
 * every fact's frontmatter, which is cheap. Block citations are read only for the facts being reported.
 */
export function lintFacts(root, { map = currentMap(), only, facts = readFacts(root, { map }) } = {}) {
  const out = [], { files } = listAll(root), idx = buildIndex(files);
  const factIdx = buildIndex(facts.map((f) => f.rel));
  const byRel = new Map(facts.map((f) => [f.rel, f]));
  const ids = new Map();
  for (const f of facts) if (f.id) (ids.get(f.id) ?? ids.set(f.id, []).get(f.id)).push(f.rel);
  const textCache = new Map();
  const blockLines = (rel) => { if (!textCache.has(rel)) textCache.set(rel, parseFrontmatter(fs.readFileSync(path.join(root, rel), "utf8")).body.split(/\r?\n/)); return textCache.get(rel); };
  const target = (t) => resolveName(factIdx, t);
  const report = (f) => !only || only.has(f.rel);

  for (const f of facts) {
    if (!report(f)) continue;
    const add = (code, sev, msg) => out.push(finding(code, sev, f.rel, msg));
    if (f.kind !== "fact") add("not-a-fact", "error", `kind must be "fact" (found ${JSON.stringify(f.kind)})`);
    if (!f.id) add("missing-id", "error", "a fact needs a stable id (fct-<hex>)");
    else if (!ID.test(f.id)) add("bad-id", "error", `id ${f.id} is not fct-<8+ hex>`);
    else if (ids.get(f.id).length > 1) add("duplicate-id", "error", `id ${f.id} is also used by ${ids.get(f.id).filter((x) => x !== f.rel).join(", ")}`);
    if (!FACT_STATUS.includes(f.status)) add("bad-status", "error", `status must be one of ${FACT_STATUS.join(", ")}`);
    if (f.certainty && !CERTAINTY.includes(f.certainty)) add("bad-certainty", "error", `certainty must be one of ${CERTAINTY.join(", ")}`);
    if (!f.statement) add("empty-statement", "error", "the body is the statement and is empty");
    else {
      const paras = f.statement.split(/\n{2,}/).filter(Boolean).length, bullets = (f.statement.match(/^\s*[-*]\s/gm) ?? []).length, sentences = (f.statement.match(/[.!?](\s|$)/g) ?? []).length;
      if (paras > 1 || bullets > 1 || sentences > 2) add("not-atomic", "warn", "one fact is one claim: this reads as several (split it, and link the pieces)");
    }
    for (const k of ["valid_from", "valid_to"]) if (f[k] && !isDate(f[k])) add("bad-date", "error", `${k} must be YYYY-MM-DD`);
    if (f.valid_from && f.valid_to && isDate(f.valid_from) && isDate(f.valid_to) && f.valid_to < f.valid_from) add("date-order", "error", "valid_to is before valid_from");
    if (!path.posix.basename(f.rel).match(/^\d{4}-\d{2}-\d{2} - Fact - .+\.md$/)) add("file-name", "warn", "name should be `YYYY-MM-DD - Fact - <title>.md`");

    // sources: the evidence this rests on; each must resolve to a real block
    if (!f.sources.length && f.status === "active") add("no-source", "error", "an active fact needs at least one source");
    for (const s of f.sources) {
      const [t, anchor] = s.split("#");
      const hit = resolveName(idx, t);
      if (!hit) { add("source-missing", "error", `source ${s} does not resolve`); continue; }
      if (anchor?.startsWith("^") && !findBlock(blockLines(hit), anchor.slice(1))) add("source-block-missing", "error", `${hit} has no block ${anchor}`);
      if (!isEvidencePath(map, hit)) add("source-not-evidence", "warn", `${s} is not in an evidence area (originals, transcripts, digests)`);
    }
    if (!f.about.length) add("no-subject", "warn", "no `about`: nothing groups this fact for conflict checks");
    for (const a of f.about) if (!resolveName(idx, a)) add("about-missing", "warn", `no page for ${a} yet (a blind link: candidate entity page)`);

    // supersession: state agrees with links, in both directions, with no cycles
    if (f.status === "superseded" && !f.superseded_by.length) add("superseded-without-successor", "error", "status is superseded but superseded_by is empty");
    if (f.status !== "superseded" && f.superseded_by.length) add("successor-but-not-superseded", "error", `superseded_by is set but status is ${f.status}`);
    for (const [field, back] of [["supersedes", "superseded_by"], ["superseded_by", "supersedes"]]) {
      for (const t of f[field]) {
        const hit = target(t);
        if (!hit) { add("link-missing", "error", `${field} ${t} is not a fact in this vault`); continue; }
        if (hit === f.rel) { add("self-link", "error", `${field} points at itself`); continue; }
        const other = byRel.get(hit);
        if (!other[back].some((x) => target(x) === f.rel)) add("not-reciprocal", "error", `${field} ${t}, but that fact's ${back} does not name this one back`);
        if (field === "supersedes" && f.valid_from && other.valid_from && f.valid_from < other.valid_from) add("successor-older", "warn", `supersedes ${t} but is valid from an earlier date`);
      }
    }
    // cycle: follow superseded_by
    const seen = new Set([f.rel]); let cur = f;
    for (let hop = 0; hop < 50 && cur; hop++) {
      const next = cur.superseded_by.map(target).find(Boolean);
      if (!next) break;
      if (seen.has(next)) { add("supersession-cycle", "error", `the superseded_by chain loops back through ${next}`); break; }
      seen.add(next); cur = byRel.get(next);
    }
  }
  const counts = out.reduce((m, x) => (m[x.severity] = (m[x.severity] ?? 0) + 1, m), {});
  return { checked: only ? [...only].filter((r) => byRel.has(r)).length : facts.length, total: facts.length, findings: out, counts, ok: !(counts.error > 0) };
}

const STOP = new Set("the and for with that this from were was are has have had not but its into out all any can will would their they them his her she him who whom what when where which while about after before over under than then also been being more most some such only very just".split(" "));
const tokens = (s) => new Set((String(s).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !STOP.has(w)));

// ---- contradiction candidates -----------------------------------------------------------------------------------------------

const overlaps = (a, b) => (!a.valid_to || !b.valid_from || a.valid_to >= b.valid_from) && (!b.valid_to || !a.valid_from || b.valid_to >= a.valid_from);

/** How close two facts are, 0..1-ish, and why: same subject, shared keywords, shared vocabulary. */
export function closeness(a, b) {
  // the subject's own name says nothing about whether two statements about it clash
  const own = new Set([...a.about, ...b.about].flatMap((x) => [...tokens(x)]));
  const A = new Set([...tokens(a.statement)].filter((t) => !own.has(t))), B = new Set([...tokens(b.statement)].filter((t) => !own.has(t)));
  let inter = 0; for (const t of A) if (B.has(t)) inter++;
  const jac = A.size + B.size - inter ? inter / (A.size + B.size - inter) : 0;
  const ownLow = new Set([...a.about, ...b.about].map((x) => x.toLowerCase()));
  const kw = a.keywords.filter((k) => !ownLow.has(k.toLowerCase()) && b.keywords.some((x) => x.toLowerCase() === k.toLowerCase())).length;
  const subj = a.about.some((s) => b.about.some((t) => t.toLowerCase() === s.toLowerCase()));
  return { jac, kw, subj, close: subj ? kw >= 1 || jac >= 0.2 : kw >= 2 || jac >= 0.5, score: kw * 2 + jac + (subj ? 0.5 : 0) };
}

/** Active facts a new fact may contradict: overlapping validity, close in subject and vocabulary. Top few only. */
export function conflictCandidates(P, facts, { limit = 3 } = {}) {
  return facts.filter((x) => x.rel !== P.rel && x.status === "active" && overlaps(P, x))
    .map((x) => ({ x, c: closeness(P, x) })).filter((r) => r.c.close).sort((a, b) => b.c.score - a.c.score).slice(0, limit).map((r) => r.x);
}



/**
 * Pairs of ACTIVE facts a model should compare. Superseded, invalidated and archived facts are never candidates, nor are pairs already
 * linked by supersession, nor pairs whose validity periods cannot overlap. Grouped by shared `about`, then by >= minKeywords shared keywords
 * (for facts with no subject). `key` identifies the pair for the result cache: it changes only when either fact does.
 */
export function contradictionCandidates(facts, { minKeywords = 2, maxPerFact = 8, only } = {}) {
  const act = facts.filter((f) => f.status === "active" && f.kind === "fact");
  const linked = (a, b) => [...a.supersedes, ...a.superseded_by].some((t) => b.rel.includes(t)) || [...b.supersedes, ...b.superseded_by].some((t) => a.rel.includes(t));
  const pairs = new Map();
  const add = (a, b, reason) => {
    if (a.rel === b.rel || linked(a, b) || !overlaps(a, b)) return;
    const [x, y] = a.rel < b.rel ? [a, b] : [b, a], k = x.rel + "\0" + y.rel;
    if (!pairs.has(k)) pairs.set(k, { a: x.rel, b: y.rel, reasons: new Set(), key: sha(x.hash + y.hash).slice(0, 16) });
    pairs.get(k).reasons.add(reason);
  };
  const bySubject = new Map();
  for (const f of act) for (const s of f.about) (bySubject.get(s.toLowerCase()) ?? bySubject.set(s.toLowerCase(), []).get(s.toLowerCase())).push(f);
  for (const [s, g] of bySubject) for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) if (closeness(g[i], g[j]).close) add(g[i], g[j], `about ${s}`);
  for (let i = 0; i < act.length; i++) for (let j = i + 1; j < act.length; j++) {
    const a = act[i], b = act[j];
    if (a.about.length && b.about.length) continue;
    const shared = a.keywords.filter((k) => b.keywords.some((x) => x.toLowerCase() === k.toLowerCase()));
    if (shared.length >= minKeywords) add(a, b, `keywords ${shared.join("+")}`);
  }
  let out = [...pairs.values()].map((p) => ({ ...p, reasons: [...p.reasons] }));
  if (only) out = out.filter((p) => only.has(p.a) || only.has(p.b));
  // cap per fact so one crowded subject cannot flood a night's budget: keep the pairs with the most reasons first
  const count = new Map(); out.sort((p, q) => q.reasons.length - p.reasons.length || (p.a < q.a ? -1 : 1));
  return out.filter((p) => { const ca = count.get(p.a) ?? 0, cb = count.get(p.b) ?? 0; if (ca >= maxPerFact || cb >= maxPerFact) return false; count.set(p.a, ca + 1); count.set(p.b, cb + 1); return true; });
}

// ---- search -----------------------------------------------------------------------------------------------------------------

const GROUP = { active: 0, superseded: 1, invalidated: 2, archived: 3 };

/**
 * Order retrieval results by what is current. items: [{ status, score, date, ... }] from any retriever (keyword scorer, qmd). Active first, by
 * score (ties: newer valid_from first); then superseded in DATE ORDER (history: "newest" = most recently superseded first, or "oldest");
 * then invalidated and archived. Groups beyond `include` are dropped.
 */
export function rankFacts(items, { history = "newest", include = ["active", "superseded"] } = {}) {
  const keep = items.filter((i) => include.includes(i.status ?? "active"));
  const dir = history === "oldest" ? 1 : -1;
  return keep.sort((a, b) => {
    const ga = GROUP[a.status ?? "active"] ?? 9, gb = GROUP[b.status ?? "active"] ?? 9;
    if (ga !== gb) return ga - gb;
    if (ga === 0) return (b.score ?? 0) - (a.score ?? 0) || String(b.date ?? "").localeCompare(String(a.date ?? ""));
    return dir * String(a.date ?? "").localeCompare(String(b.date ?? "")) || (b.score ?? 0) - (a.score ?? 0);
  });
}

const terms = (q) => q.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((t) => t.length > 1);

/** Frontmatter-aware keyword search over facts. Filters: about, tag, keyword, asOf (valid on that date), status list. Each hit names its successor. */
export function searchFacts(root, query, { map = currentMap(), limit = 10, about, tag, keyword, asOf, history = "newest", include = ["active", "superseded"], facts = readFacts(root, { map }) } = {}) {
  const ts = terms(query ?? ""), norm = (s) => String(s).toLowerCase();
  const items = [];
  for (const f of facts) {
    if (about && !f.about.some((a) => norm(a) === norm(about))) continue;
    if (tag && !f.tags.some((t) => norm(t) === norm(tag))) continue;
    if (keyword && !f.keywords.some((k) => norm(k) === norm(keyword))) continue;
    if (asOf && !((!f.valid_from || f.valid_from <= asOf) && (!f.valid_to || f.valid_to >= asOf))) continue;
    const text = norm(f.statement), meta = norm([...f.about, ...f.keywords, ...f.tags, path.posix.basename(f.rel)].join(" "));
    let score = 0;
    for (const t of ts) { if (text.includes(t)) score += 1; if (meta.includes(t)) score += 3; }
    if (ts.length && !score) continue;
    items.push({ path: f.rel, id: f.id, status: f.status, score, date: f.valid_from ?? f.recorded ?? f.last_verified ?? "", statement: f.statement.slice(0, 400), about: f.about, certainty: f.certainty, valid_from: f.valid_from, valid_to: f.valid_to, ...(f.superseded_by.length ? { superseded_by: f.superseded_by } : {}), sources: f.sources });
  }
  return rankFacts(items, { history, include }).slice(0, limit);
}
