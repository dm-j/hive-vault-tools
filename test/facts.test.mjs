import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFact, renderFact, factFileName, newFactId, readFacts, lintFacts, dirtySet, stateOf, contradictionCandidates, rankFacts, searchFacts } from "../src/facts.mjs";
import { parseFrontmatter } from "../src/vault.mjs";

const SRC = "Originals/2026/09/ab12cd34-letter/meta";
const base = {
  "Originals/2026/09/ab12cd34-letter/meta.md": "---\nid: sha256:ab\nkind: original\n---\nFirst paragraph. ^p1\n\nSecond paragraph. ^p2\n",
  "Knowledge/Entities/People/Dr Sarah Chen.md": "# Dr Sarah Chen\n",
};
const fact = (o = {}) => ({ id: newFactId(o.statement ?? "s", o.salt ?? ""), status: "active", about: ["Dr Sarah Chen"], certainty: "CERTAIN", valid_from: "2026-01-01", supersedes: [], superseded_by: [], sources: [`${SRC}#^p1`], keywords: [], tags: [], statement: "Dr Sarah Chen works at Riverside Clinic.", last_verified: "2026-11-23", ...o });
const put = (root, f, name) => { const rel = `Knowledge/Facts/${(f.valid_from ?? "2026-01-01").slice(0, 4)}/${name ?? factFileName(f.valid_from ?? "2026-01-01", f.statement.slice(0, 40))}`; fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), renderFact(f)); return rel; };
const mk = (extra = {}) => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "fact-")); for (const [r, t] of Object.entries({ ...base, ...extra })) { const p = path.join(root, r); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t); } return root; };
const codes = (r, rel) => r.findings.filter((f) => !rel || f.path === rel).map((f) => f.code).sort();

test("format: round trip, wikilink values quoted for Obsidian, file name has no dash or illegal character", () => {
  const f = fact({ statement: "Moved to Lakeside.", supersedes: ["Knowledge/Facts/2026/2026-01-01 - Fact - Old"], keywords: ["employment"], tags: ["people"] });
  const text = renderFact(f);
  assert.match(text, /about:\n  - "\[\[Dr Sarah Chen\]\]"/);
  const back = parseFact("x.md", text);
  assert.deepEqual([back.id, back.status, back.about, back.supersedes, back.sources, back.keywords, back.statement], [f.id, "active", ["Dr Sarah Chen"], f.supersedes, f.sources, ["employment"], "Moved to Lakeside."]);
  assert.equal(parseFrontmatter(text).data.kind, "fact");
  assert.equal(factFileName("2026-09-15", "Moved — to: Lakeside?"), "2026-09-15 - Fact - Moved - to Lakeside.md");
});

test("lint: a clean pair is quiet; every planted defect is named", () => {
  const root = mk();
  const old = fact({ statement: "Works at Riverside Clinic.", status: "superseded", valid_from: "2026-01-01", valid_to: "2026-08-31" });
  const next = fact({ statement: "Works at Lakeside Hospital.", valid_from: "2026-09-01", salt: "2" });
  const oldRel = put(root, old, "2026-01-01 - Fact - Riverside.md"), nextRel = put(root, next, "2026-09-01 - Fact - Lakeside.md");
  const link = (rel) => rel.replace(/\.md$/, "");
  old.superseded_by = [link(nextRel)]; next.supersedes = [link(oldRel)];
  put(root, old, "2026-01-01 - Fact - Riverside.md"); put(root, next, "2026-09-01 - Fact - Lakeside.md");
  let r = lintFacts(root);
  assert.deepEqual(r.findings.filter((f) => f.severity === "error"), []);
  assert.equal(r.ok, true);

  // planted defects, one per file
  const bad = {
    "2026-02-01 - Fact - noid.md": { ...fact({ statement: "a" }), id: undefined },
    "2026-02-02 - Fact - status.md": fact({ statement: "b", status: "maybe" }),
    "2026-02-03 - Fact - nosource.md": fact({ statement: "c", sources: [] }),
    "2026-02-04 - Fact - srcmissing.md": fact({ statement: "d", sources: ["Originals/2026/09/zz/meta#^p1"] }),
    "2026-02-05 - Fact - blockmissing.md": fact({ statement: "e", sources: [`${SRC}#^p9`] }),
    "2026-02-06 - Fact - nosucc.md": fact({ statement: "f", status: "superseded" }),
    "2026-02-07 - Fact - succ.md": fact({ statement: "g", superseded_by: [link(nextRel)] }),
    "2026-02-08 - Fact - dates.md": fact({ statement: "h", valid_from: "2026-05-01", valid_to: "2026-04-01" }),
    "2026-02-09 - Fact - many.md": fact({ statement: "One thing. Two things. Three things. Four things." }),
    "2026-02-10 - Fact - aboutless.md": fact({ statement: "j", about: ["Nobody Here"] }),
  };
  const rels = Object.fromEntries(Object.entries(bad).map(([n, f]) => [n, put(root, f, n)]));
  r = lintFacts(root);
  const c = (n) => codes(r, rels[n]);
  assert.ok(c("2026-02-01 - Fact - noid.md").includes("missing-id"));
  assert.ok(c("2026-02-02 - Fact - status.md").includes("bad-status"));
  assert.ok(c("2026-02-03 - Fact - nosource.md").includes("no-source"));
  assert.ok(c("2026-02-04 - Fact - srcmissing.md").includes("source-missing"));
  assert.ok(c("2026-02-05 - Fact - blockmissing.md").includes("source-block-missing"));
  assert.ok(c("2026-02-06 - Fact - nosucc.md").includes("superseded-without-successor"));
  assert.ok(c("2026-02-07 - Fact - succ.md").includes("successor-but-not-superseded"));
  assert.ok(c("2026-02-07 - Fact - succ.md").includes("not-reciprocal"));
  assert.ok(c("2026-02-08 - Fact - dates.md").includes("date-order"));
  assert.ok(c("2026-02-09 - Fact - many.md").includes("not-atomic"));
  assert.ok(c("2026-02-10 - Fact - aboutless.md").includes("about-missing"));
  // duplicate id
  put(root, { ...fact({ statement: "dup" }), id: old.id }, "2026-03-01 - Fact - dup.md");
  assert.ok(lintFacts(root).findings.some((f) => f.code === "duplicate-id"));
});

test("lint: a supersession cycle is found", () => {
  const root = mk();
  const a = fact({ statement: "A", status: "superseded", salt: "a" }), b = fact({ statement: "B", status: "superseded", salt: "b" });
  const ra = "Knowledge/Facts/2026/2026-01-01 - Fact - A.md", rb = "Knowledge/Facts/2026/2026-01-02 - Fact - B.md";
  a.superseded_by = [rb.replace(/\.md$/, "")]; a.supersedes = [rb.replace(/\.md$/, "")];
  b.superseded_by = [ra.replace(/\.md$/, "")]; b.supersedes = [ra.replace(/\.md$/, "")];
  put(root, a, path.basename(ra)); put(root, b, path.basename(rb));
  assert.ok(lintFacts(root).findings.some((f) => f.code === "supersession-cycle"));
});

test("incremental: only the changed fact and its neighbours are dirty, and only they are reported", () => {
  const root = mk();
  const mkf = (n, o = {}) => put(root, fact({ statement: "fact " + n, salt: n, ...o }), `2026-01-0${n} - Fact - f${n}.md`);
  const r1 = mkf(1), r2 = mkf(2), r3 = mkf(3);
  let facts = readFacts(root), state = stateOf(facts);
  assert.equal(dirtySet(facts, state).size, 0);
  const p = path.join(root, r1); fs.writeFileSync(p, fs.readFileSync(p, "utf8") + "\n");
  facts = readFacts(root);
  const dirty = dirtySet(facts, state);
  assert.deepEqual([...dirty], [r1]);
  const r = lintFacts(root, { only: dirty, facts });
  assert.equal(r.checked, 1); assert.equal(r.total, 3);
  // a change to a fact that is linked dirties its neighbour too
  const next = fact({ statement: "fact 2 v2", salt: "2" }); next.supersedes = [r1.replace(/\.md$/, "")];
  put(root, next, path.basename(r2));
  facts = readFacts(root);
  const d2 = dirtySet(facts, stateOf(readFacts(root).map((f) => (f.rel === r2 ? { ...f, hash: "old" } : f))));
  assert.ok(d2.has(r2) && d2.has(r1) && !d2.has(r3));
});

test("contradiction candidates: planted pairs are found; superseded, linked, non-overlapping and cross-subject pairs are not", () => {
  const root = mk({ "Knowledge/Entities/People/Ashley Lee.md": "# Ashley\n" });
  const mkf = (name, o) => put(root, fact({ salt: name, ...o }), `2026-0${name}-01 - Fact - ${name}.md`);
  // 1+2: same subject, overlapping, both active: THE planted conflict (works at A / works at B)
  const c1 = mkf("1", { statement: "Sarah works at Riverside.", valid_from: "2026-01-01" });
  const c2 = mkf("2", { statement: "Sarah works at Lakeside.", valid_from: "2026-01-01" });
  // 3: superseded: never a candidate
  mkf("3", { statement: "Sarah worked at Old Place.", status: "superseded", superseded_by: ["x"] });
  // 4: validity ended before the others began: cannot conflict
  mkf("4", { statement: "Sarah lived in Austin.", valid_from: "2020-01-01", valid_to: "2020-12-31" });
  // 5: another subject
  mkf("5", { statement: "Ashley likes tea.", about: ["Ashley Lee"] });
  // 6+7: no subject, two shared keywords: found by the keyword fallback
  const k1 = mkf("6", { statement: "The bridge opens in May.", about: [], keywords: ["bridge", "opening", "spring"] });
  const k2 = mkf("7", { statement: "The bridge opens in June.", about: [], keywords: ["Bridge", "Opening"] });
  const pairs = contradictionCandidates(readFacts(root));
  const keys = pairs.map((p) => [p.a, p.b].join(" | "));
  assert.ok(keys.includes([c1, c2].sort().join(" | ")), "the planted pair");
  assert.ok(keys.includes([k1, k2].sort().join(" | ")), "the keyword pair");
  assert.equal(pairs.length, 2, JSON.stringify(pairs.map((p) => [p.a, p.b])));
  // a pair already linked by supersession is not a candidate
  const f1 = fact({ statement: "Sarah works at Riverside.", salt: "1" }), f2 = fact({ statement: "Sarah works at Lakeside.", salt: "2" });
  f2.supersedes = [c1.replace(/\.md$/, "")]; f1.superseded_by = [c2.replace(/\.md$/, "")];
  put(root, f2, path.basename(c2)); put(root, f1, path.basename(c1));
  assert.equal(contradictionCandidates(readFacts(root)).some((p) => p.a === c1 && p.b === c2), false);
  // the cache key moves when a fact changes
  const before = contradictionCandidates(readFacts(root)).find((p) => p.a === k1)?.key;
  fs.appendFileSync(path.join(root, k1), "\nextra\n");
  assert.notEqual(contradictionCandidates(readFacts(root)).find((p) => p.a === k1)?.key, before);
});

test("search: active first by score, then superseded in date order; invalidated hidden; filters; successor named", () => {
  const root = mk();
  const mkf = (n, o) => put(root, fact({ salt: n, ...o }), `${o.valid_from} - Fact - ${n}.md`);
  mkf("now", { statement: "Sarah works at Lakeside Hospital.", valid_from: "2026-09-01", keywords: ["employment"] });
  mkf("weak", { statement: "Lakeside has a cafe.", about: ["Lakeside"], valid_from: "2026-10-01" });
  mkf("old1", { statement: "Sarah worked at Riverside Lakeside clinic.", status: "superseded", superseded_by: ["Knowledge/Facts/2026/2026-09-01 - Fact - now"], valid_from: "2025-01-01", valid_to: "2026-08-31" });
  mkf("old2", { statement: "Sarah worked at Lakeside clinic early on.", status: "superseded", superseded_by: ["x"], valid_from: "2023-01-01", valid_to: "2024-12-31" });
  mkf("bad", { statement: "Sarah works at Lakeside on Mars.", status: "invalidated", valid_from: "2026-01-01" });
  let r = searchFacts(root, "sarah lakeside");
  assert.deepEqual(r.map((x) => x.status), ["active", "active", "superseded", "superseded"]);
  assert.equal(r[0].path.includes("now"), true);                                   // best active first
  assert.ok(r[2].valid_from > r[3].valid_from);                                    // history newest first
  assert.equal(r[2].superseded_by.length, 1);                                      // the successor is named
  assert.deepEqual(searchFacts(root, "sarah lakeside", { history: "oldest" }).filter((x) => x.status === "superseded").map((x) => x.valid_from), ["2023-01-01", "2025-01-01"]);
  assert.equal(searchFacts(root, "sarah lakeside", { include: ["active", "superseded", "invalidated"] }).length, 5);
  assert.equal(searchFacts(root, "lakeside", { asOf: "2024-06-01" }).length, 1);   // only the 2023-2024 fact was true then
  assert.equal(searchFacts(root, "", { about: "Lakeside" }).length, 1);
  // rankFacts applies the same order to any retriever's hits (for example qmd)
  const hits = [{ status: "superseded", date: "2025-01-01", score: 9 }, { status: "active", date: "2026-01-01", score: 1 }, { status: "superseded", date: "2023-01-01", score: 9 }, { status: "active", date: "2026-01-01", score: 5 }];
  assert.deepEqual(rankFacts(hits).map((h) => `${h.status}:${h.score}:${h.date}`), ["active:5:2026-01-01", "active:1:2026-01-01", "superseded:9:2025-01-01", "superseded:9:2023-01-01"]);
});
