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
