import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { planEntities, renderEntityPage, refreshEntities, applyDecision, groupByAbout, normName, managedPages, pageFacts } from "../src/entities.mjs";
import { readFacts, renderFact, newFactId, lintFacts } from "../src/facts.mjs";
import { findBacklinks } from "../src/backlinks.mjs";

const SRC = "Originals/2026/11/ab12cd34-letter";
const mk = (files = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ent-"));
  const w = (rel, t) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), t); };
  w(`${SRC}/meta.md`, "---\nid: sha256:ab\nkind: original\n---\nOne. ^p1\n");
  for (const [r, t] of Object.entries(files)) w(r, t);
  return { root, w };
};
const fact = (root, n, o = {}) => {
  const f = { id: newFactId("s" + n), status: "active", about: ["Briefer"], certainty: "CERTAIN", valid_from: "2026-0" + (1 + (n % 9)) + "-01", supersedes: [], superseded_by: [], sources: [`${SRC}/meta#^p1`], keywords: [], tags: [], statement: `Statement number ${n} about the thing.`, ...o };
  const rel = `Knowledge/Facts/2026/${f.valid_from} - Fact - f${n}.md`;
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), renderFact(f)); return rel;
};

test("names and grouping: case, spacing and a leading 'the' do not split a subject", () => {
  assert.equal(normName("  The  Briefer "), "briefer");
  const { root } = mk();
  fact(root, 1, { about: ["Briefer"] }); fact(root, 2, { about: ["the briefer"] }); fact(root, 3, { about: ["Lumen"] });
  const g = groupByAbout(readFacts(root));
  assert.equal(g.get("briefer").facts.length, 2); assert.equal(g.size, 2);
});

test("plan: names below the threshold wait, names with enough facts are candidates, names an unmanaged note already answers to are left alone", () => {
  const { root } = mk({ "Notes/Lumen.md": "# Lumen (hand-written)\n" });
  fact(root, 1, { about: ["Briefer"] }); fact(root, 2, { about: ["Briefer"] }); fact(root, 3, { about: ["Zoe"] });
  fact(root, 4, { about: ["Lumen"] }); fact(root, 5, { about: ["Lumen"] });
  const p = planEntities(root);
  assert.deepEqual(p.toCreate.map((c) => c.name), ["Briefer"]);
  assert.deepEqual(p.belowThreshold.map((c) => c.name), ["Zoe"]);
  assert.deepEqual(p.external.map((c) => [c.name, c.resolvesTo]), [["Lumen", "Notes/Lumen.md"]]);
  assert.equal(planEntities(root, { skipped: { briefer: { action: "skip" } } }).skipped.length, 1);
});

test("render: current newest first with exact fact links, history with successors, invalidated with the reason, years when long", () => {
  const { root } = mk();
  const a = fact(root, 1, { valid_from: "2026-01-01", status: "superseded", superseded_by: ["Knowledge/Facts/2026/2026-05-01 - Fact - f5"] });
  const b = fact(root, 5, { valid_from: "2026-05-01" });
  fact(root, 6, { valid_from: "2026-07-01", status: "invalidated", invalidated_reason: "wrong source" });
  const text = renderEntityPage({ name: "Briefer", kind: "Things", aliases: ["The Briefer"], facts: readFacts(root) });
  assert.match(text, /^---\nkind: entity\nentity_kind: Things\ngenerated: "?true"?/);
  assert.match(text, /## Current\n\n- Statement number 5 about the thing\. \(CERTAIN\) \[\[Knowledge\/Facts\/2026\/2026-05-01 - Fact - f5\]\]/);
  assert.match(text, /## History\n\n- Statement number 1.*— superseded by \[\[Knowledge\/Facts\/2026\/2026-05-01 - Fact - f5\]\]/);
  assert.match(text, /## Invalidated\n\n- Statement number 6.*— wrong source/);
  const many = Array.from({ length: 70 }, (_, i) => ({ rel: `Knowledge/Facts/2026/x${i}.md`, hash: String(i), status: "active", statement: "s" + i, certainty: "CERTAIN", valid_from: i % 2 ? "2025-03-01" : "2026-03-01", superseded_by: [], about: ["X"] }));
  assert.match(renderEntityPage({ name: "X", kind: "Things", facts: many }), /### 2026[\s\S]*### 2025/);
});

test("create: a page is written, links resolve, lint warnings for that name disappear, backlinks find the facts; collisions and bad input are refused", () => {
  const { root, w } = mk();
  fact(root, 1); fact(root, 2);
  assert.ok(lintFacts(root).findings.some((f) => f.code === "about-missing"));
  assert.throws(() => applyDecision(root, { name: "Briefer", action: "create", kind: "Planets" }), /kind must be/);
  assert.throws(() => applyDecision(root, { name: "Nobody", action: "create", kind: "Things" }), /no facts are about/);
  const r = applyDecision(root, { name: "Briefer", action: "create", kind: "Things", canonical: "Briefer", aliases: ["The Briefer", "Recall Helper"] });
  assert.equal(r.path, "Knowledge/Entities/Things/Briefer.md");
  assert.equal(lintFacts(root).findings.filter((f) => f.code === "about-missing").length, 0);
  assert.equal(findBacklinks(root, "Briefer").sources, 2);
  assert.deepEqual(managedPages(root).map((p) => [p.name, p.kind, p.aliases]), [["Briefer", "Things", ["Recall Helper"]]]);
  // a different note with the same name already exists elsewhere: the kind is added so links stay unambiguous
  w("Notes/Zoe.md", "# Zoe (a hand-written note)\n"); fact(root, 3, { about: ["Zoe"] }); fact(root, 4, { about: ["Zoe"] });
  assert.equal(applyDecision(root, { name: "Zoe", action: "create", kind: "Animals" }).path, "Knowledge/Entities/Animals/Zoe (Animals).md");
});

test("refresh: a changed fact set rebuilds the page; an unchanged one is left alone; an alias decision adds the name", () => {
  const { root } = mk();
  fact(root, 1); fact(root, 2);
  applyDecision(root, { name: "Briefer", action: "create", kind: "Things" });
  assert.deepEqual(refreshEntities(root, { write: true }), { pages: 1, rebuilt: 0, unchanged: 1 });
  fact(root, 7, { about: ["Briefer"], statement: "A brand new statement." });
  assert.equal(refreshEntities(root).rebuilt, 1);                                   // dry run
  assert.equal(refreshEntities(root, { write: true }).rebuilt, 1);
  assert.match(fs.readFileSync(path.join(root, "Knowledge/Entities/Things/Briefer.md"), "utf8"), /A brand new statement\./);
  assert.equal(refreshEntities(root).rebuilt, 0);
  fact(root, 8, { about: ["Recall Agent"] });
  applyDecision(root, { name: "Recall Agent", action: "alias", target: "Briefer" });
  assert.deepEqual(managedPages(root)[0].aliases, ["Recall Agent"]);
  assert.equal(pageFacts(readFacts(root), ["Briefer", "Recall Agent"]).length, 4);
  const st = {}; assert.equal(applyDecision(root, { name: "Passing", action: "skip" }, { state: st }).action, "skip"); assert.ok(st.passing);
});

test("entity agent: one call per batch; structure is checked in the tool, decisions are applied by code; a bad decision is rejected without blocking the rest; skips are remembered", async () => {
  const { decideEntities, describe } = await import("../src/manager/entity-agent.mjs");
  const { root } = mk();
  for (const [i, n] of ["Briefer", "Briefer", "Zoe", "Zoe", "Pet vet schedule", "Pet vet schedule", "Ghost", "Ghost"].entries()) fact(root, i + 1, { about: [n] });
  const plan = planEntities(root);
  assert.deepEqual(plan.toCreate.map((c) => c.name).sort(), ["Briefer", "Ghost", "Pet vet schedule", "Zoe"]);
  assert.match(describe(plan.toCreate[0]), /NAME: .*\n  \d facts:\n  > Statement/);
  const calls = [];
  const fakeOpen = (decisions) => async ({ factory }) => {
    const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) });
    return { session: { prompt: async (m) => { calls.push(m); await tools.submit_decisions.execute("id", { decisions }); } }, dispose() {} };
  };
  // the tool refuses an incomplete submission (so the model can fix it)
  const decisions = [
    { name: "Briefer", action: "create", kind: "Things", canonical: "Briefer" },
    { name: "Zoe", action: "create", kind: "Animals" },
    { name: "Pet vet schedule", action: "skip" },
    { name: "Ghost", action: "create", kind: "Things", canonical: "Ghost", aliases: ["Phantom"] },
  ];
  const state = {};
  await assert.rejects(() => decideEntities({ root, plan, state, open: fakeOpen(decisions.slice(0, 3)) }), /REJECTED[\s\S]*Ghost[\s\S]*no decision given/);
  const r = await decideEntities({ root, plan, state, open: fakeOpen(decisions) });
  assert.equal(r.calls, 1); assert.equal(calls.length >= 1, true);
  assert.deepEqual(r.applied.map((a) => a.path).sort(), ["Knowledge/Entities/Animals/Zoe.md", "Knowledge/Entities/Things/Briefer.md", "Knowledge/Entities/Things/Ghost.md"]);
  assert.deepEqual(r.skipped, ["Pet vet schedule"]); assert.ok(state["pet vet schedule"]);
  assert.equal(planEntities(root, { skipped: state }).toCreate.length, 0);            // nothing is asked twice
  assert.equal(lintFacts(root).findings.filter((f) => f.code === "about-missing").length, 2);   // only the skipped name still has no page
});
