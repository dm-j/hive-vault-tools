import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initVault, ingestFile, sweepInbox } from "../src/manager/manager.mjs";
import { splitDoc } from "../src/manager/fm.mjs";
import { headFiles } from "../src/manager/git.mjs";
import { Vault } from "../src/vault.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mgr-"));
function drop(root, writer, name, content) {
  const p = path.join(root, "00-Inbox", writer, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}
const NOW = new Date("2026-11-17T18:02:11Z");

test("init creates the skeleton, rules, and a git history outside the vault", () => {
  const root = tmp(), gd = tmp();
  assert.ok(initVault(root, gd));
  for (const f of ["Knowledge/SCHEMA.md", "Knowledge/log.md", "Knowledge/index.md", "Registry/Questions"]) assert.ok(fs.existsSync(path.join(root, f)), f);
  assert.equal(fs.existsSync(path.join(root, ".git")), false);
  assert.equal(initVault(root, gd), null); // idempotent
});

test("happy path with a scripted compile: original kept, page written and cited, sidecar updated, two commits", async () => {
  const root = tmp(), gd = tmp();
  initVault(root, gd);
  const p = drop(root, "eager-deer-12", "scan.md", "Dr Chen moved the scan to 4 December.\n\nParking is at Elm Street.\n");
  const r = await ingestFile(root, p, {
    gitDir: gd, now: NOW,
    compile: async ({ stage, sourceDir }) => {
      stage.create({ path: "Knowledge/Topics/Scan.md", kind: "topic", title: "Scan", body: `Moved to 4 December. [[${sourceDir}/meta#^p1]]\n` });
      return { ok: true, summary: "x", toolCalls: 3, submits: 1, questions: [] };
    },
  });
  assert.equal(r.status, "compiled");
  assert.deepEqual(r.pages, ["Knowledge/Topics/Scan.md"]);
  const { data } = splitDoc(fs.readFileSync(path.join(root, r.dir, "meta.md"), "utf8"));
  assert.equal(data.compile_status, "done");
  assert.deepEqual(data.compiled_into, ["Knowledge/Topics/Scan.md"]);
  assert.match(fs.readFileSync(path.join(root, "Knowledge/log.md"), "utf8"), /ingest [0-9a-f]{8} -> \[\[Scan\]\]/);
  assert.equal(new Vault(root).readLink(`[[${r.dir}/meta#^p1]]`).text, "Dr Chen moved the scan to 4 December.");
  assert.ok(headFiles(root, gd).includes("Knowledge/Topics/Scan.md"));
  // the generated catalogue lists the new page with a one-line description, and is itself readable by wikilink
  const idx = fs.readFileSync(path.join(root, "Knowledge/index.md"), "utf8");
  assert.match(idx, /## Topics\n- \[\[Scan\]\] — Moved to 4 December\./);
  assert.equal(new Vault(root).readLink("[[index]]").ok, true);
  assert.ok(headFiles(root, gd).includes("Knowledge/index.md"));
});

test("index is code-owned: staged edits to it are refused; archived pages are left out; output is stable", async () => {
  const { Stage } = await import("../src/manager/stage.mjs");
  const { buildIndexText } = await import("../src/manager/index.mjs");
  const root = tmp(), gd = tmp();
  initVault(root, gd);
  const st = new Stage(new Vault(root), { sourceDir: "x", sourceId: "y" });
  assert.throws(() => st.update({ path: "Knowledge/index.md", old: "", new: "x" }), /managed by code/);
  fs.mkdirSync(path.join(root, "Knowledge/_Archive"), { recursive: true });
  fs.writeFileSync(path.join(root, "Knowledge/_Archive/Gone.md"), "---\nid: g\ntitle: Gone\nstatus: archived\nkind: topic\n---\nold\n");
  assert.doesNotMatch(buildIndexText(root), /Gone/);
  assert.equal(buildIndexText(root), buildIndexText(root));
});

test("failed compile: original kept, nothing compiled, question queued, state recorded", async () => {
  const root = tmp(), gd = tmp();
  initVault(root, gd);
  const p = drop(root, "w", "x.md", "Something.\n");
  const r = await ingestFile(root, p, { gitDir: gd, now: NOW, compile: async ({ stage }) => { stage.create({ path: "Knowledge/Topics/Bad.md", kind: "topic", title: "Bad", body: "uncited\n" }); return { ok: false, lastError: "REJECTED: uncited" }; } });
  assert.equal(r.status, "compile-failed");
  assert.equal(fs.existsSync(path.join(root, "Knowledge/Topics/Bad.md")), false);
  assert.ok(fs.existsSync(path.join(root, r.question)));
  assert.equal(splitDoc(fs.readFileSync(path.join(root, r.dir, "meta.md"), "utf8")).data.compile_status, "failed");
  assert.ok(fs.existsSync(path.join(root, r.dir, "original.md")));
});

test("a crashing compile is contained; non-text originals queue for extraction; duplicates skip compile", async () => {
  const root = tmp(), gd = tmp();
  initVault(root, gd);
  const r1 = await ingestFile(root, drop(root, "w", "a.md", "A\n"), { gitDir: gd, now: NOW, compile: async () => { throw new Error("boom"); } });
  assert.equal(r1.status, "compile-failed");
  const pdf = path.join(root, "00-Inbox", "w", "s.pdf"); fs.writeFileSync(pdf, Buffer.from([1, 2, 3, 255]));
  const r2 = await ingestFile(root, pdf, { gitDir: gd, now: NOW, compile: async () => { throw new Error("must not run"); } });
  assert.equal(r2.status, "needs-extraction");
  const r3 = await ingestFile(root, drop(root, "w2", "a-again.md", "A\n"), { gitDir: gd, now: NOW, compile: async () => { throw new Error("must not run"); } });
  assert.equal(r3.status, "duplicate");
});

test("no-knowledge submit is recorded as skipped; sweep finds stable files only", async () => {
  const root = tmp(), gd = tmp();
  initVault(root, gd);
  const p = drop(root, "w", "chat.md", "ok thanks\n");
  const r = await ingestFile(root, p, { gitDir: gd, now: NOW, compile: async () => ({ ok: true, summary: "n/a", noKnowledgeReason: "pleasantries", toolCalls: 1, submits: 1 }) });
  assert.equal(r.status, "skipped");
  assert.equal(splitDoc(fs.readFileSync(path.join(root, r.dir, "meta.md"), "utf8")).data.compile_note, "pleasantries");
  const fresh = drop(root, "w", "new.md", "x\n");
  assert.deepEqual(sweepInbox(root), []); // just written: not yet stable
  const old = new Date(Date.now() - 60000); fs.utimesSync(fresh, old, old);
  assert.deepEqual(sweepInbox(root), [fresh]);
});

test("index descriptions drop citations but keep entity names", async () => {
  const { buildIndexText } = await import("../src/manager/index.mjs");
  const root = tmp(), gd = tmp();
  initVault(root, gd);
  fs.mkdirSync(path.join(root, "Knowledge/Entities/People"), { recursive: true });
  fs.writeFileSync(path.join(root, "Knowledge/Entities/People/Dr Chen.md"),
    "---\nid: e1\nkind: entity\ntitle: Dr Chen\nstatus: active\n---\nConsultant at [[Riverside Clinic|the clinic]] and [[Elm Street]]. (CERTAIN) [[Originals/2026/11/ab12cd34-x/meta#^p1]]\n");
  assert.match(buildIndexText(root), /- \[\[Dr Chen\]\] — Consultant at the clinic and Elm Street\.$/m);
});

test("facts mode: a scripted agent stages, commits, resolves one held fact and leaves one blocked; moved facts stay, the rest becomes a question", async () => {
  const root = tmp(), gd = tmp();
  initVault(root, gd);
  const p = drop(root, "", "letter.md", "Dr Chen works at Riverside Clinic.\n\nShe also moved to Lakeside Hospital in September.\n\nParking is at Elm Street.\n");
  fs.mkdirSync(path.join(root, "Knowledge/Entities/People"), { recursive: true });
  fs.writeFileSync(path.join(root, "Knowledge/Entities/People/Dr Chen.md"), "# Dr Chen\n");
  const r = await ingestFile(root, p, {
    gitDir: gd, now: NOW, factsMode: true, agentWriters: [],
    compile: async ({ fstage }) => {
      const a = fstage.create({ title: "Chen Riverside", statement: "Dr Chen works at Riverside Clinic.", about: ["Dr Chen"], sources: ["p1"], valid_from: "2026-01-01", keywords: ["employment"] }).ref;
      fstage.create({ title: "Chen Lakeside", statement: "Dr Chen works at Lakeside Hospital.", about: ["Dr Chen"], sources: ["p2"], valid_from: "2026-09-01", keywords: ["employment"], supersedes: [a] });
      fstage.create({ title: "Parking", statement: "Parking is at Elm Street.", about: ["Dr Chen"], sources: ["p9"] });
      const res = fstage.commit();
      assert.equal(res.moved.length, 2); assert.equal(res.blocked.length, 1);
      return { ok: true, summary: "x", toolCalls: 4, submits: 1, questions: [] };
    },
  });
  assert.equal(r.status, "partial");
  assert.equal(r.pages.length, 2);
  const meta = splitDoc(fs.readFileSync(path.join(root, r.dir, "meta.md"), "utf8")).data;
  assert.equal(meta.compile_status, "partial");
  assert.ok(r.question && fs.readFileSync(path.join(root, r.question), "utf8").includes("blocked"));
  const { readFacts, lintFacts } = await import("../src/facts.mjs");
  assert.deepEqual(readFacts(root).map((f) => f.status).sort(), ["active", "superseded"]);
  assert.deepEqual(lintFacts(root).findings.filter((f) => f.severity === "error"), []);
  assert.equal(fs.readFileSync(path.join(root, "Knowledge/index.md"), "utf8").includes("Facts/"), false);
});
