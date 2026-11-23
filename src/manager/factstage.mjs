// Stage-then-commit for facts. The compile agent stages facts with no checks beyond shape (nothing touches Knowledge/), then commits:
// each staged fact is checked as it moves into Knowledge/Facts/, in the order it was staged, and the result is three lists.
//   moved    passed every check and is now real (reciprocal supersession links written, the old fact's status and valid_to updated)
//   blocked  a hard error (unresolved source, bad date, ...): edit the staged fact and commit again. NEVER forceable.
//   held     a possible conflict with an active fact: acknowledge it pair by pair, with a reason, or supersede / invalidate / discard.
// Partial by design: moved facts stay moved; only the remainder is shown again. Facts held back because the fact they supersede did not
// move are held with it. Staging lives in memory (outside the synced vault); leftovers become questions at the end.
import fs from "node:fs";
import path from "node:path";
import { readFacts, lintFacts, renderFact, newFactId, factFileName, factsDir, CERTAINTY } from "../facts.mjs";
import { writeAtomic } from "./fm.mjs";
import { currentMap } from "../vault-map.mjs";

const STOP = new Set("the and for with that this from were was are has have had not but its into out all any can will would their they them his her she him who whom what when where which while about after before over under than then also been being more most some such only very just".split(" "));
const tokens = (s) => new Set((String(s).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !STOP.has(w)));
const noExt = (rel) => rel.replace(/\.md$/i, "");
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const overlaps = (a, b) => (!a.valid_to || !b.valid_from || a.valid_to >= b.valid_from) && (!b.valid_to || !a.valid_from || b.valid_to >= a.valid_from);
const dayBefore = (d) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10); };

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

// Surgical edits of an existing fact's frontmatter, so fields we do not know about survive.
function patchFact(text, { status, successor, validTo, reason }) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) throw new Error("not a fact file");
  let fm = m[1];
  const setLine = (k, v) => { const re = new RegExp(`^${k}:.*$`, "m"); fm = re.test(fm) ? fm.replace(re, `${k}: ${v}`) : fm + `\n${k}: ${v}`; };
  if (status) setLine("status", status);
  if (validTo && !/^valid_to:\s*\S/m.test(fm)) setLine("valid_to", validTo);
  if (reason) setLine("invalidated_reason", JSON.stringify(reason));
  if (successor) {
    const item = `  - ${JSON.stringify(`[[${successor}]]`)}`;
    if (/^superseded_by:\s*\[\]\s*$/m.test(fm)) fm = fm.replace(/^superseded_by:\s*\[\]\s*$/m, `superseded_by:\n${item}`);
    else if (/^superseded_by:\s*$/m.test(fm)) { const lines = fm.split("\n"); let i = lines.findIndex((l) => /^superseded_by:\s*$/.test(l)) + 1; while (i < lines.length && /^\s+-\s/.test(lines[i])) i++; lines.splice(i, 0, item); fm = lines.join("\n"); }
    else fm += `\nsuperseded_by:\n${item}`;
  }
  return `---\n${fm}\n---` + text.slice(m[0].length);
}

export class FactStage {
  constructor({ root, map = currentMap(), sourceDir, today, maxStaged = 40 }) {
    Object.assign(this, { root, map, sourceDir, today, maxStaged });
    this.items = new Map(); this.n = 0; this.commits = 0;
    this.baseline = null;            // facts that existed before this compile's first commit: the only ones a new fact is gated against
  }

  facts() { return readFacts(this.root, { map: this.map }); }
  findExisting(ref, facts = this.facts()) {
    const r = String(ref).replace(/^\[\[|\]\]$/g, "").replace(/\.md$/i, "").trim().toLowerCase();
    return facts.find((f) => f.id?.toLowerCase() === r || noExt(f.rel).toLowerCase() === r || path.posix.basename(noExt(f.rel)).toLowerCase() === r) ?? null;
  }
  isStagedRef(r) { return /^s\d+$/.test(String(r).trim()); }
  expandSource(s) {
    const t = String(s).trim().replace(/^\[\[|\]\]$/g, "");
    const m = /^\^?(p\d+)$/.exec(t);
    return m ? `${this.sourceDir}/meta#^${m[1]}` : t;
  }

  /** Shape checks only; throws a message the agent can act on. Returns { ref, path }. */
  create(p) {
    const pending = [...this.items.values()].filter((i) => ["staged", "blocked", "held"].includes(i.state)).length;
    if (pending >= this.maxStaged) throw new Error(`${this.maxStaged} facts are already staged: commit_facts first`);
    const d = this.normalise(p);
    const ref = `s${++this.n}`;
    this.items.set(ref, { ref, kind: "fact", state: "staged", data: d, notes: [], attempts: 0 });
    return { ref };
  }
  normalise(p, base = {}) {
    const d = { ...base, ...Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) };
    const str = (x) => (typeof x === "string" ? x.trim() : "");
    if (!str(d.title)) throw new Error("a fact needs a short title (it becomes the file name)");
    d.statement = str(d.statement);
    if (!d.statement) throw new Error("a fact needs a statement: ONE claim");
    if (d.statement.length > 400 || /\n\s*\n/.test(d.statement)) throw new Error("a fact is one short claim (a sentence or two, under 400 characters, one paragraph): split it into several facts");
    d.about = [].concat(d.about ?? []).map((x) => String(x).replace(/^\[\[|\]\]$/g, "").trim()).filter(Boolean);
    d.sources = [].concat(d.sources ?? []).map((x) => this.expandSource(x)).filter(Boolean);
    if (!d.sources.length) throw new Error(`a fact needs at least one source: cite the paragraph(s), for example "p3" for [[${this.sourceDir}/meta#^p3]]`);
    d.valid_from = d.valid_from ? String(d.valid_from) : undefined;       // unknown stays unknown; `recorded` says when we learned it
    if (d.valid_to) d.valid_to = String(d.valid_to);
    // 2: "On <date> ..." with that date as valid_from is an EVENT: it was true on that day, not from then on
    const ev = /^On (\d{4}-\d{2}-\d{2})\b/.exec(d.statement);
    if (ev && !d.valid_to && d.valid_from === ev[1]) d.valid_to = d.valid_from;
    for (const k of ["valid_from", "valid_to"]) if (d[k] && !DATE.test(d[k])) throw new Error(`${k} must be YYYY-MM-DD`);
    if (d.certainty && !CERTAINTY.includes(d.certainty)) throw new Error(`certainty must be one of ${CERTAINTY.join(", ")}`);
    d.certainty = d.certainty ?? "CERTAIN";
    d.keywords = [].concat(d.keywords ?? []).map(String); d.tags = [].concat(d.tags ?? []).map(String);
    d.supersedes = [].concat(d.supersedes ?? []).map(String);
    const facts = this.facts();
    for (const r of d.supersedes) if (!this.isStagedRef(r) && !this.findExisting(r, facts)) throw new Error(`supersedes ${r}: no such fact (use its id or path)`);
    return d;
  }
  update(ref, patch) {
    const it = this.items.get(ref);
    if (!it || it.kind !== "fact" || !["staged", "blocked", "held"].includes(it.state)) throw new Error(`${ref} is not a staged fact you can edit`);
    it.data = this.normalise(patch, it.data); it.state = "staged"; it.notes = [];
    return { ref };
  }
  discard(ref) {
    const it = this.items.get(ref);
    if (!it || !["staged", "blocked", "held"].includes(it.state)) throw new Error(`${ref} is not staged`);
    it.state = "discarded";
    return { ref };
  }
  /** Mark an existing fact wrong (status invalidated, reason kept). Takes effect at commit. */
  invalidate(target, reason) {
    if (!String(reason ?? "").trim()) throw new Error("say why the fact is wrong");
    const x = this.findExisting(target);
    if (!x) throw new Error(`no such fact: ${target}`);
    if (x.status !== "active") throw new Error(`${target} is ${x.status}, not active`);
    const ref = `s${++this.n}`;
    this.items.set(ref, { ref, kind: "invalidate", state: "staged", data: { target: x.rel, reason: String(reason).trim() }, notes: [], attempts: 0 });
    return { ref };
  }
  pending() { return [...this.items.values()].filter((i) => ["staged", "blocked", "held"].includes(i.state)); }
  leftovers() { return this.pending().map((i) => ({ ref: i.ref, kind: i.kind, state: i.state, title: i.data.title ?? i.data.target, statement: i.data.statement, notes: i.notes })); }
  movedPaths() { return [...this.items.values()].filter((i) => i.state === "moved").map((i) => i.path); }

  /**
   * Check each pending fact in order and move the ones that pass. `acknowledge`: [{ ref, with: [fact ids or paths], reason }] clears a HELD
   * fact's conflicts, but only the candidates named in `with`; a candidate not shown yet still holds it. Hard errors are never overridden.
   */
  commit({ acknowledge = [] } = {}) {
    this.commits++;
    const ack = new Map();
    for (const a of acknowledge) {
      if (String(a.reason ?? "").trim().length < 8) throw new Error(`acknowledge ${a.ref}: give a reason (a short sentence) for why it is not a conflict`);
      ack.set(a.ref, a);
    }
    let facts = this.facts();
    // Facts from THIS compile are one consistent set written together (a table of "X is due Y" rows would otherwise hold each row against the
    // others, and every commit would surface new candidates); only facts from earlier compiles can conflict at the gate.
    if (!this.baseline) this.baseline = new Set(facts.map((f) => f.rel));
    const out = { moved: [], blocked: [], held: [] }, handled = new Set();
    const run = (it, stack = []) => {
      if (handled.has(it.ref)) return;
      handled.add(it.ref);
      it.attempts++;
      if (it.kind === "invalidate") {
        const x = facts.find((f) => f.rel === it.data.target);
        if (!x || x.status !== "active") { it.state = "blocked"; it.notes = [`${it.data.target} is no longer active`]; out.blocked.push(it); return; }
        const abs = path.join(this.root, x.rel);
        writeAtomic(abs, patchFact(fs.readFileSync(abs, "utf8"), { status: "invalidated", reason: it.data.reason }));
        facts = facts.map((f) => (f.rel === x.rel ? { ...f, status: "invalidated" } : f));
        it.state = "moved"; it.path = x.rel; out.moved.push(it); return;
      }
      const d = it.data;
      // dependencies on other staged facts: they go first, and this one waits for them
      const deps = d.supersedes.filter((r) => this.isStagedRef(r));
      for (const r of deps) { const dep = this.items.get(r); if (dep && !handled.has(r) && this.pending().includes(dep) && !stack.includes(r)) run(dep, [...stack, it.ref]); }
      const waiting = deps.find((r) => this.items.get(r)?.state !== "moved");
      if (waiting) { it.state = "held"; it.notes = [`waits for ${waiting}, which is ${this.items.get(waiting)?.state ?? "missing"}: it supersedes that fact`]; out.held.push({ ...it, conflicts: [] }); return; }

      const fileDate = d.valid_from ?? this.today;
      const relPath = `${factsDir(this.map)}/${fileDate.slice(0, 4)}/${factFileName(fileDate, d.title)}`;
      let rel = relPath, k = 2;
      while (facts.some((f) => f.rel === rel) || fs.existsSync(path.join(this.root, rel))) rel = relPath.replace(/\.md$/, ` (${k++}).md`);
      const olds = [];
      for (const r of d.supersedes) { const x = this.isStagedRef(r) ? facts.find((f) => f.rel === this.items.get(r).path) : this.findExisting(r, facts); if (x) olds.push(x); }
      const P = { rel, kind: "fact", id: newFactId(d.statement, `${it.ref}:${this.sourceDir}`), status: "active", certainty: d.certainty, valid_from: d.valid_from, valid_to: d.valid_to,
        about: d.about, supersedes: olds.map((x) => noExt(x.rel)), superseded_by: [], sources: d.sources, keywords: d.keywords, tags: d.tags, recorded: this.today, last_verified: this.today, statement: d.statement, reviewed: [] };
      const errs = [];
      for (const x of olds) if (x.status !== "active") errs.push(`${noExt(x.rel)} is already ${x.status}: only an active fact can be superseded`);
      const newOlds = olds.map((x) => ({ ...x, status: "superseded", superseded_by: [...x.superseded_by, noExt(rel)] }));
      const facts2 = facts.filter((f) => !olds.some((x) => x.rel === f.rel)).concat(newOlds, [P]);
      const lint = lintFacts(this.root, { facts: facts2, only: new Set([P.rel, ...newOlds.map((x) => x.rel)]), map: this.map });
      for (const f of lint.findings) if (f.severity === "error" && (f.path === P.rel || ["not-reciprocal", "superseded-without-successor", "supersession-cycle", "link-missing"].includes(f.code))) errs.push(`${f.code}: ${f.message}`);
      if (errs.length) { it.state = "blocked"; it.notes = [...new Set(errs)]; out.blocked.push(it); return; }

      const cands = conflictCandidates(P, facts2.filter((f) => this.baseline.has(f.rel)));
      const a = ack.get(it.ref), named = new Set((a?.with ?? []).map((x) => this.findExisting(x, facts2)?.rel).filter(Boolean));
      const open = cands.filter((c) => !named.has(c.rel));
      if (open.length) { it.state = "held"; it.notes = []; out.held.push({ ...it, conflicts: open }); return; }
      if (a && cands.length) P.reviewed = cands.map((c) => `${c.id}: ${String(a.reason).trim()}`);

      writeAtomic(path.join(this.root, rel), renderFact(P));
      for (const x of olds) {
        const abs = path.join(this.root, x.rel);
        writeAtomic(abs, patchFact(fs.readFileSync(abs, "utf8"), { status: "superseded", successor: noExt(rel), validTo: P.valid_from && P.valid_from > (x.valid_from ?? "") ? dayBefore(P.valid_from) : undefined }));
      }
      facts = readFacts(this.root, { map: this.map });
      it.state = "moved"; it.path = rel; it.id = P.id; out.moved.push(it);
    };
    for (const it of this.pending()) run(it);
    return out;
  }

  /** The result as text for the agent: what moved, what to fix, what to review (the remainder only on later commits). */
  render(res) {
    const L = [];
    L.push(`MOVED ${res.moved.length}${res.moved.length ? ":" : ""}`);
    for (const m of res.moved) L.push(`  ${m.ref} -> ${m.path}`);
    if (res.blocked.length) {
      L.push("", `BLOCKED ${res.blocked.length} (hard errors; fix with update_fact or discard_fact, then commit_facts again):`);
      for (const b of res.blocked) { L.push(`  ${b.ref} "${b.data.title ?? b.data.target}"`); for (const n of b.notes) L.push(`    - ${n}`); }
    }
    if (res.held.length) {
      L.push("", `HELD FOR REVIEW ${res.held.length}:`);
      for (const h of res.held) {
        L.push(`  ${h.ref} "${h.data.statement}"`);
        for (const n of h.notes ?? []) L.push(`    - ${n}`);
        for (const c of h.conflicts ?? []) L.push(`    may conflict with ${c.id} (${c.rel}), valid from ${c.valid_from ?? "?"}: "${c.statement.slice(0, 200)}"`);
        if (h.conflicts?.length) L.push(`    Check it. Then EITHER commit_facts with acknowledge [{ref:"${h.ref}", with:[${h.conflicts.map((c) => `"${c.id}"`).join(", ")}], reason:"why they do not conflict"}]; OR update_fact ${h.ref} supersedes:["<id>"] if it replaces that fact; OR invalidate_fact <id> if the old fact is wrong; OR discard_fact ${h.ref} and raise a question.`);
      }
    }
    if (!res.blocked.length && !res.held.length) L.push("", "Nothing left to review. Call finish_compile.");
    else L.push("", "Only the blocked and held facts need your attention; the moved ones are done.");
    return L.join("\n");
  }
}
