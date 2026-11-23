import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { planMoves, applyPlan, moveNote, planNameFixes, fixNames, cleanName, parseLinks } from "../src/manager/move.mjs";
import { Vault } from "../src/vault.mjs";

const mk = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mv-"));
  for (const [rel, text] of Object.entries(files)) { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
  return root;
};
const rd = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
const has = (root, rel) => fs.existsSync(path.join(root, rel));

const VAULT = () => mk({
  "Knowledge/People/Ashley Lee.md": "# Ashley\n",
  "Knowledge/Topics/Plan.md": "See [[Ashley Lee]], [[Knowledge/People/Ashley Lee|Ash]], [[People/Ashley Lee#^b1]], ![[Ashley Lee#Intro|x]],\n" +
    "[md](Knowledge/People/Ashley%20Lee.md#Intro) and [rel](../People/Ashley%20Lee.md) and `[[Ashley Lee]]` in code.\n```\n[[Ashley Lee]]\n```\n",
  "Journal/Transcripts/2026/11/22/lumen/cli.md": "Evidence cites [[Knowledge/People/Ashley Lee]].\n",
  "Knowledge/Other.md": "No links here.\n",
});

test("parseLinks: forms, anchors, aliases, table-escaped pipe, code is skipped, external is skipped", () => {
  const l = parseLinks("[[A/B#^id|al]] ![[C]] [t](D%20E.md#H) [x](https://e.com/a.md) `[[no]]` [[T\\|alias]]");
  assert.deepEqual(l.map((x) => x.kind + ":" + x.target), ["wiki:A/B", "wiki:C", "md:D E.md", "wiki:T"]);
  assert.equal(l[0].anchor, "#^id"); assert.equal(l[0].alias, "|al");
});

test("rename: every form is rewritten, style kept, anchors and aliases kept, code untouched", () => {
  const root = VAULT();
  const r = moveNote({ vaultRoot: root, from: "Knowledge/People/Ashley Lee.md", to: "Knowledge/People/Ashley Jones.md", apply: true, stub: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(has(root, "Knowledge/People/Ashley Jones.md"), true);
  const t = rd(root, "Knowledge/Topics/Plan.md");
  assert.match(t, /\[\[Ashley Jones\]\]/);
  assert.match(t, /\[\[Knowledge\/People\/Ashley Jones\|Ash\]\]/);
  assert.match(t, /\[\[People\/Ashley Jones#\^b1\]\]/);
  assert.match(t, /!\[\[Ashley Jones#Intro\|x\]\]/);
  assert.match(t, /\(Knowledge\/People\/Ashley%20Jones\.md#Intro\)/);
  assert.match(t, /\(\.\.\/People\/Ashley%20Jones\.md\)/);
  assert.match(t, /`\[\[Ashley Lee\]\]` in code/);
  assert.match(t, /```\n\[\[Ashley Lee\]\]\n```/);
  // evidence untouched; a redirect stub at the old path keeps its link working
  assert.equal(rd(root, "Journal/Transcripts/2026/11/22/lumen/cli.md"), "Evidence cites [[Knowledge/People/Ashley Lee]].\n");
  assert.match(rd(root, "Knowledge/People/Ashley Lee.md"), /redirect_to: "\[\[Knowledge\/People\/Ashley Jones\]\]"/);
  const v = new Vault(root);
  assert.equal(v.readLink("[[Knowledge/People/Ashley Lee]]").path, "Knowledge/People/Ashley Jones.md");
});

test("evidence links that a move would break: refused without a stub, nothing touched", () => {
  const root = VAULT();
  const r = moveNote({ vaultRoot: root, from: "Knowledge/People/Ashley Lee.md", to: "Knowledge/People/Ashley Jones.md", apply: true });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, "unrewritable-links");
  assert.equal(has(root, "Knowledge/People/Ashley Lee.md"), true);
  assert.match(rd(root, "Knowledge/Topics/Plan.md"), /\[\[Ashley Lee\]\]/);
});

test("a folder move rewrites path links and keeps bare names alone", () => {
  const root = mk({ "A/Note One.md": "x\n", "B/Link.md": "[[Note One]] [[A/Note One]] [[A/Note One#^z]]\n" });
  const r = moveNote({ vaultRoot: root, from: "A", to: "C", apply: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(rd(root, "B/Link.md"), "[[Note One]] [[C/Note One]] [[C/Note One#^z]]\n");
  assert.equal(has(root, "A"), false);
});

test("case: same-folder collision, cross-folder case ambiguity, and the existing spelling are accepted or refused with a reason", () => {
  const root = mk({ "N/Budget.md": "a\n", "M/Other.md": "b\n", "M/dmj.md": "c\n" });
  let r = moveNote({ vaultRoot: root, from: "M/Other.md", to: "N/budget.md" });
  assert.equal(r.ok, false); assert.ok(r.errors.some((e) => e.code === "case-collision"));
  r = moveNote({ vaultRoot: root, from: "N/Budget.md", to: "N/DMJ.md" });
  assert.equal(r.ok, false); assert.ok(r.errors.some((e) => e.code === "case-ambiguity"), JSON.stringify(r.errors));
  assert.match(r.errors[0].message, /dmj/);
  r = moveNote({ vaultRoot: root, from: "M/Other.md", to: "M/dmj2.md" });
  assert.equal(r.ok, true);
});

test("a case-only rename works and rewrites the links to the new spelling", () => {
  const root = mk({ "N/budget.md": "a\n", "L.md": "[[budget]] [[N/budget]]\n" });
  const r = moveNote({ vaultRoot: root, from: "N/budget.md", to: "N/Budget.md", apply: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(fs.readdirSync(path.join(root, "N")), ["Budget.md"]);
  assert.equal(rd(root, "L.md"), "[[Budget]] [[N/Budget]]\n");
});

test("names: em/en dash, Windows-illegal characters, trailing dot, extension change, protected areas, missing and existing", () => {
  const root = mk({ "A.md": "x\n", "B.md": "y\n", "Originals/2026/11/ab-x/original.md": "z\n" });
  const code = (to, from = "A.md") => moveNote({ vaultRoot: root, from, to }).errors?.[0]?.code;
  assert.equal(code("A — B.md"), "bad-name");
  assert.equal(code("A: B.md"), "bad-name");
  assert.equal(code("A.md."), "bad-name");
  assert.equal(code("A.txt"), "bad-name");
  assert.equal(code("B.md"), "exists");
  assert.equal(code("Z.md", "Nope.md"), "not-found");
  assert.equal(code("Z.md", "Originals/2026/11/ab-x/original.md"), "protected");
  assert.equal(code("Originals/Z.md"), "protected");
  assert.equal(cleanName("2026 — Project – Plan"), "2026 - Project - Plan");
});

test("apply refuses when a file changed since the plan; nothing is moved", () => {
  const root = mk({ "A.md": "x\n", "L.md": "[[A]]\n" });
  const plan = planMoves(root, { moves: [["A.md", "B.md"]] });
  fs.writeFileSync(path.join(root, "L.md"), "[[A]] edited\n");
  const r = applyPlan(root, plan);
  assert.equal(r.ok, false); assert.match(r.error, /changed since/);
  assert.equal(has(root, "A.md"), true);
});

test("a rename that makes a bare name ambiguous qualifies the links that depended on it", () => {
  const root = mk({ "X/Note.md": "x\n", "Y/Thing.md": "y\n", "L.md": "[[Note]] [[Thing]]\n" });
  const r = moveNote({ vaultRoot: root, from: "Y/Thing.md", to: "Y/Note.md", apply: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  const t = rd(root, "L.md");
  assert.match(t, /\[\[Y\/Note\]\]/);          // the link that meant Thing now names the moved note by path
});

test("nightly: dashes removed with links fixed, case duplicates renamed with a question, one spelling per name", () => {
  const root = mk({
    "Notes/2026-06-29 — Project — Annotator.md": "p\n",
    "Notes/Ref.md": "[[2026-06-29 — Project — Annotator]]\n",
    "Notes/Dup.md": "one\n", "Journal/Transcripts/2026/11/22/lumen/c.md": "[[Notes/2026-06-29 — Project — Annotator]]\n",
    "P/Shared Name.md": "a\n", "Q/shared name.md": "b\n",
  });
  const old = new Date(Date.now() - 86400000); fs.utimesSync(path.join(root, "P/Shared Name.md"), old, old);
  const found = planNameFixes(root);
  assert.equal(found.dash.length, 1); assert.equal(found.caseBase.length, 1);
  assert.equal(found.caseBase[0][1], "Q/Shared Name.md");
  const r = fixNames({ vaultRoot: root, write: true });
  assert.equal(r.fixed, 2, JSON.stringify(r));
  assert.equal(has(root, "Notes/2026-06-29 - Project - Annotator.md"), true);
  assert.equal(rd(root, "Notes/Ref.md"), "[[2026-06-29 - Project - Annotator]]\n");
  assert.match(rd(root, "Notes/2026-06-29 — Project — Annotator.md"), /redirect_to/);   // stub for the evidence link
  assert.equal(has(root, "Q/Shared Name.md"), true);
  const again = fixNames({ vaultRoot: root, write: true });
  assert.deepEqual(again.found, { dash: 0, caseDup: 0, caseBase: 0 });       // the stub keeps its old name and is left alone
  // same-folder case duplicates (only possible on a case-sensitive server)
  const r2 = mk({ "D/Report.md": "1\n", "D/report.md": "2\n", "L.md": "[[D/report]]\n" });
  const o = new Date(Date.now() - 86400000); fs.utimesSync(path.join(r2, "D/Report.md"), o, o);
  const f2 = fixNames({ vaultRoot: r2, write: true });
  assert.equal(f2.fixed >= 1, true, JSON.stringify(f2));
  assert.equal(has(r2, "D/report (case-dup).md"), true);
  assert.ok(fs.readdirSync(path.join(r2, "Registry/Questions")).some((f) => f.startsWith("names-")));
});

test("blind links: grouped by target, classified (moved, entity, path, attachment), code skipped", async () => {
  const { findBlindLinks } = await import("../src/manager/move.mjs");
  const root = mk({
    "People/Dr Sarah Chen.md": "x\n",
    "A.md": "[[Dr Sarah Chen]] [[Ashley Lee]] [[Ashley Lee|al]] [[Old/2026-06-29 \u2014 Plan]] [[pic.png]] [[Gone/Page]] `[[in code]]`\n",
    "B.md": "[[Ashley Lee]] [[ashley lee#H]]\n",
    "Plans/2026-06-29 - Plan.md": "p\n",
  });
  const r = findBlindLinks(root);
  const by = Object.fromEntries(r.blind.map((b) => [b.target.toLowerCase(), b]));
  assert.equal(by["ashley lee"].kind, "entity"); assert.equal(by["ashley lee"].count, 4); assert.equal(by["ashley lee"].files, 2);
  assert.equal(by["old/2026-06-29 \u2014 plan"].kind, "moved");
  assert.equal(by["old/2026-06-29 \u2014 plan"].suggestion, "Plans/2026-06-29 - Plan.md");
  assert.equal(by["pic.png"].kind, "attachment");
  assert.equal(by["gone/page"].kind, "path");
  assert.equal(by["dr sarah chen"], undefined); assert.equal(by["in code"], undefined);
  assert.equal(r.blind[0].target.toLowerCase(), "ashley lee");
});
