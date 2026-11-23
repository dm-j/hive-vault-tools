import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FactStage, closeness } from "../src/manager/factstage.mjs";
import { readFacts, lintFacts } from "../src/facts.mjs";

const SRC = "Originals/2026/11/ab12cd34-letter";
const mk = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fs-"));
  const w = (rel, t) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t); };
  w(`${SRC}/meta.md`, "---\nid: sha256:ab\nkind: original\n---\nParagraph one. ^p1\n\nParagraph two. ^p2\n\nParagraph three. ^p3\n");
  w("Knowledge/Entities/People/Dr Sarah Chen.md", "# Dr Sarah Chen\n");
  return root;
};
const stage = (root) => new FactStage({ root, sourceDir: SRC, today: "2026-11-23" });
const rd = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
const sarah = (o = {}) => ({ title: "Sarah employer", statement: "Dr Sarah Chen works at Riverside Clinic.", about: ["Dr Sarah Chen"], valid_from: "2026-01-01", sources: ["p1"], keywords: ["employment"], ...o });

test("create: shape errors are immediate and say what to do; sources expand from p-numbers", () => {
  const s = stage(mk());
  assert.throws(() => s.create({ ...sarah(), statement: "" }), /ONE claim/);
  assert.throws(() => s.create({ ...sarah(), statement: "One.\n\nTwo." }), /split it/);
  assert.throws(() => s.create({ ...sarah(), sources: [] }), /at least one source/);
  assert.throws(() => s.create({ ...sarah(), valid_from: "next week" }), /YYYY-MM-DD/);
  assert.throws(() => s.create({ ...sarah(), supersedes: ["fct-nope"] }), /no such fact/);
  const { ref } = s.create(sarah());
  assert.equal(ref, "s1");
  assert.deepEqual(s.items.get("s1").data.sources, [`${SRC}/meta#^p1`]);
});

test("commit: a clean fact moves, is lint-clean, and nothing is written before the commit", () => {
  const root = mk(), s = stage(root);
  s.create(sarah());
  assert.equal(readFacts(root).length, 0);
  const r = s.commit();
  assert.equal(r.moved.length, 1); assert.equal(r.blocked.length + r.held.length, 0);
  assert.match(r.moved[0].path, /^Knowledge\/Facts\/2026\/2026-01-01 - Fact - Sarah employer\.md$/);
  assert.deepEqual(lintFacts(root).findings.filter((f) => f.severity === "error"), []);
  assert.match(s.render(r), /Nothing left to review/);
});

test("partial: hard errors block only that fact, cannot be forced, and the fix goes through on the next commit; moved facts are not shown again", () => {
  const root = mk(), s = stage(root);
  s.create(sarah({ title: "Good", statement: "Dr Sarah Chen is a cardiologist.", keywords: ["role"] }));
  const bad = s.create(sarah({ title: "Bad", statement: "Dr Sarah Chen has a dog.", sources: ["p9"], keywords: ["pet"] })).ref;
  let r = s.commit();
  assert.equal(r.moved.length, 1); assert.equal(r.blocked.length, 1);
  assert.match(r.blocked[0].notes.join(" "), /source-block-missing/);
  // acknowledging a hard error does nothing
  r = s.commit({ acknowledge: [{ ref: bad, with: ["fct-x"], reason: "it is fine really" }] });
  assert.equal(r.moved.length, 0); assert.equal(r.blocked.length, 1);
  s.update(bad, { sources: ["p2"] });
  r = s.commit();
  assert.deepEqual(r.moved.map((m) => m.ref), [bad]);                     // only the remainder was reconsidered
  assert.equal(readFacts(root).length, 2);
});

test("conflict: held with the candidate shown; an acknowledgement of THAT pair, with a reason, moves it and is recorded", () => {
  const root = mk(), s = stage(root);
  s.create(sarah()); s.commit();
  const existing = readFacts(root)[0];
  const s2 = stage(root);                                                 // a later ingest: the first fact is now "known information"
  const n = s2.create(sarah({ title: "Sarah Lakeside", statement: "Dr Sarah Chen works at Lakeside Hospital.", sources: ["p2"] })).ref;
  let r = s2.commit();
  assert.equal(r.held.length, 1);
  assert.equal(r.held[0].conflicts[0].id, existing.id);
  assert.match(s2.render(r), /may conflict with fct-/);
  assert.throws(() => s2.commit({ acknowledge: [{ ref: n, with: [existing.id], reason: "no" }] }), /reason/);
  r = s2.commit({ acknowledge: [{ ref: n, with: ["fct-someone-else"], reason: "wrong pair entirely" }] });
  assert.equal(r.held.length, 1);                                         // naming a candidate that was not shown does not clear it
  r = s2.commit({ acknowledge: [{ ref: n, with: [existing.id], reason: "she holds both posts at once" }] });
  assert.equal(r.moved.length, 1);
  const moved = readFacts(root).find((f) => f.rel === r.moved[0].path);
  assert.match(moved.reviewed[0], new RegExp(`^${existing.id}: she holds both posts`));
});

test("supersede: the new fact moves, the old one becomes superseded with the reciprocal link and valid_to, unknown fields survive", () => {
  const root = mk(), s = stage(root);
  s.create(sarah()); s.commit();
  const old = readFacts(root)[0];
  const abs = path.join(root, old.rel); fs.writeFileSync(abs, rd(root, old.rel).replace("kind: fact", "kind: fact\nmy_note: keep me"));
  const n = s.create(sarah({ title: "Sarah Lakeside", statement: "Dr Sarah Chen works at Lakeside Hospital.", valid_from: "2026-09-01", sources: ["p2"], supersedes: [old.id] })).ref;
  const r = s.commit();
  assert.deepEqual(r.moved.map((m) => m.ref), [n]);
  const facts = readFacts(root), o = facts.find((f) => f.rel === old.rel), nu = facts.find((f) => f.rel === r.moved[0].path);
  assert.equal(o.status, "superseded"); assert.equal(o.valid_to, "2026-08-31");
  assert.equal(o.superseded_by.length, 1); assert.equal(nu.supersedes.length, 1);
  assert.match(rd(root, old.rel), /my_note: keep me/);
  assert.deepEqual(lintFacts(root).findings.filter((f) => f.severity === "error"), []);
  // a superseded fact is not a conflict candidate any more: a fact from a later ingest only meets the active one
  const s3 = stage(root);
  s3.create(sarah({ title: "Another", statement: "Dr Sarah Chen works at Lakeside Hospital part time.", valid_from: "2026-10-01", sources: ["p3"] }));
  const r2 = s3.commit();
  assert.equal(r2.held[0].conflicts.length, 1);
});

test("dependencies: a fact that supersedes a staged fact that did not move is held with it; when the first moves, both do, in order", () => {
  const root = mk(), s = stage(root);
  const a = s.create(sarah({ sources: ["p1"] })).ref;
  s.update(a, { sources: ["p8"] });                                       // will block
  const b = s.create(sarah({ title: "Newer", statement: "Dr Sarah Chen works at Lakeside Hospital.", valid_from: "2026-09-01", sources: ["p2"], supersedes: [a] })).ref;
  let r = s.commit();
  assert.equal(r.moved.length, 0); assert.equal(r.blocked.length, 1); assert.equal(r.held.length, 1);
  assert.match(r.held[0].notes[0], /waits for s1/);
  s.update(a, { sources: ["p1"] });
  r = s.commit();
  assert.deepEqual(r.moved.map((m) => m.ref), [a, b]);
  assert.equal(readFacts(root).filter((f) => f.status === "superseded").length, 1);
  assert.deepEqual(lintFacts(root).findings.filter((f) => f.severity === "error"), []);
});

test("invalidate: the existing fact is marked wrong with a reason; the leftovers list is what the agent never resolved", () => {
  const root = mk(), s = stage(root);
  s.create(sarah()); s.commit();
  const id = readFacts(root)[0].id;
  assert.throws(() => s.invalidate(id, ""), /why/);
  s.invalidate(id, "the letter was about someone else");
  s.create(sarah({ title: "Left", statement: "Dr Sarah Chen works at Riverside Clinic still.", sources: ["p9"] }));
  const r = s.commit();
  assert.equal(r.moved.length, 1); assert.equal(readFacts(root)[0].status, "invalidated");
  assert.equal(readFacts(root)[0].invalidated_reason, "the letter was about someone else");
  assert.equal(s.leftovers().length, 1);
  assert.equal(s.leftovers()[0].state, "blocked");
});

test("closeness: same subject with shared vocabulary is close; a different topic about the same subject is not", () => {
  const f = (statement, extra = {}) => ({ statement, about: ["Dr Sarah Chen"], keywords: [], ...extra });
  assert.equal(closeness(f("Sarah works at Riverside Clinic."), f("Sarah works at Lakeside Hospital.")).close, true);
  assert.equal(closeness(f("Sarah works at Riverside Clinic."), f("Sarah adopted a rescue greyhound named Max.")).close, false);
});

test("tools: the ten fact tools register; create/commit/finish work through them; finish is refused until something was committed", async () => {
  const { factTools } = await import("../src/manager/compile-facts.mjs");
  const { Vault } = await import("../src/vault.mjs");
  const root = mk(), fstage = stage(root), vault = new Vault(root), state = { toolCalls: 0, commits: 0, maxCommits: 4, submitted: null };
  const tools = {}; factTools({ vault, fstage, sourceDir: SRC, state, maxToolCalls: 50 })({ registerTool: (t) => (tools[t.name] = t) });
  assert.deepEqual(Object.keys(tools).sort(), ["commit_facts", "create_fact", "discard_fact", "finish_compile", "invalidate_fact", "read_fact", "read_source", "search_facts", "search_pages", "update_fact"]);
  const call = async (n, p) => (await tools[n].execute("id", p)).content[0].text;
  assert.match(await call("read_source", {}), /Paragraph one/);
  assert.equal(await call("create_fact", sarah()), "staged s1");
  await assert.rejects(() => call("finish_compile", { summary: "x" }), /never committed/);
  assert.match(await call("commit_facts", {}), /MOVED 1/);
  assert.match(await call("search_facts", { query: "riverside" }), /Riverside/);
  assert.match(await call("finish_compile", { summary: "x" }), /Accepted/);
  await assert.rejects(() => call("create_fact", { ...sarah(), sources: [] }), /at least one source/);
});

test("real-run fixes: unknown dates stay unknown (with `recorded`), dated events end the same day, subject-name keywords do not hold facts", () => {
  const root = mk(), s = stage(root);
  s.create({ title: "Undated feature", statement: "The ship has a lemon bar.", about: ["Ship"], sources: ["p1"], keywords: ["Ship", "bar"] });
  const ev1 = s.create({ title: "Failure one", statement: "On 2026-07-29 the briefer failed with a billing error.", about: ["Briefer"], sources: ["p1"], valid_from: "2026-07-29", keywords: ["Briefer", "billing"] }).ref;
  s.create({ title: "Failure two", statement: "On 2026-08-07 the briefer failed with a SIGTERM.", about: ["Briefer"], sources: ["p2"], valid_from: "2026-08-07", keywords: ["Briefer", "SIGTERM"] });
  assert.equal(s.items.get(ev1).data.valid_to, "2026-07-29");
  const r = s.commit();
  assert.equal(r.moved.length, 3, s.render(r));                         // two events on different days, one shared subject-name keyword: no hold
  const facts = readFacts(root);
  const undated = facts.find((f) => f.statement.includes("lemon"));
  assert.equal(undated.valid_from, undefined); assert.equal(undated.recorded, "2026-11-23");
  assert.match(undated.rel, /^Knowledge\/Facts\/2026\/2026-11-23 - Fact - /);
  assert.deepEqual(lintFacts(root).findings.filter((f) => f.severity === "error"), []);
  // a STATE (no valid_to) still meets another state about the same subject
  s.create({ title: "Role A", statement: "The briefer runs on the cheap model.", about: ["Briefer"], sources: ["p1"], valid_from: "2026-05-01", keywords: ["model"] });
  s.commit();
  const s4 = stage(root);
  s4.create({ title: "Role B", statement: "The briefer runs on the large model.", about: ["Briefer"], sources: ["p2"], valid_from: "2026-06-01", keywords: ["model"] });
  assert.equal(s4.commit().held.length, 1);
});

test("one compile is one consistent set: a table of near-identical rows does not hold itself; a later compile still meets them", () => {
  const root = mk(), s = stage(root);
  for (const [i, d] of ["2026-10-29", "2027-03-04", "2027-09-18", "2028-09-08"].entries()) {
    s.create({ title: `Row ${i}`, statement: `Zoe received vaccine ${i} on ${d}.`, about: ["Zoe"], sources: ["p1"], keywords: ["vaccine", "due"] });
  }
  const r = s.commit();
  assert.equal(r.moved.length, 4, s.render(r));
  const later = stage(root);
  later.create({ title: "Row X", statement: "Zoe received vaccine 9 on 2027-01-01.", about: ["Zoe"], sources: ["p2"], keywords: ["vaccine", "due"] });
  assert.equal(later.commit().held.length, 1);
});

test("schedules, due dates and plans are refused as facts, with the way out; what happened is accepted", () => {
  const s = stage(mk());
  for (const bad of [
    "Max's canine influenza vaccine is listed as due 2026-09-08.", "Zoe's next Cytopoint injection is due on 2026-10-29.", "Dr Chen has an appointment on 4 December.",
    "The scan is scheduled for 4 December.", "David plans to travel to Lisbon in March.", "The briefer will use the large model.", "Windsor's Solensia is shown as due 2026-10-30.",
  ]) assert.throws(() => s.create(sarah({ statement: bad })), /schedule, due date or plan/, bad);
  assert.match((() => { try { s.create(sarah({ statement: "Max's canine influenza vaccine is due." })); } catch (e) { return e.message; } })(), /task system/);
  for (const ok of [
    "Max received a canine influenza vaccine on 2026-09-29.", "Dr Chen moved the scan to 4 December.", "The lease ends on 2027-05-31.", "The briefer ran on the large model until 2026-09-01.",
    "The invoice was due when the service ended and was paid late.",
  ]) assert.doesNotThrow(() => s.create(sarah({ statement: ok, title: ok.slice(0, 20) })), ok);
});

test("supersession needs evidence the new fact is newer: undated or not-later is blocked with instructions; later is accepted", () => {
  const root = mk(), s0 = stage(root);
  s0.create(sarah({ valid_from: "2026-05-01" })); s0.commit();
  const old = readFacts(root)[0];
  const s = stage(root);
  const undated = s.create({ title: "Undated", statement: "Dr Sarah Chen works at Lakeside Hospital.", about: ["Dr Sarah Chen"], sources: ["p2"], supersedes: [old.id] }).ref;
  const earlier = s.create({ title: "Earlier", statement: "Dr Sarah Chen works at Harbor Clinic.", about: ["Dr Sarah Chen"], sources: ["p3"], valid_from: "2026-04-01", supersedes: [old.id] }).ref;
  let r = s.commit();
  assert.equal(r.moved.length, 0); assert.equal(r.blocked.length, 2);
  assert.match(r.blocked.find((b) => b.ref === undated).notes.join(" "), /nothing shows this fact is newer \(it has no valid_from\)/);
  assert.match(r.blocked.find((b) => b.ref === earlier).notes.join(" "), /not after 2026-05-01/);
  assert.equal(readFacts(root)[0].status, "active");                           // nothing was overwritten
  s.discard(earlier); s.update(undated, { valid_from: "2026-09-01" });
  r = s.commit();
  assert.deepEqual(r.moved.map((m) => m.ref), [undated]);
  assert.equal(readFacts(root).find((f) => f.id === old.id).status, "superseded");
});
