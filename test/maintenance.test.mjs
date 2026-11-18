import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findConflicts, recordConflicts, reconcileQuestions, maintain, isConflictName } from "../src/manager/maintenance.mjs";
import { makeStepper } from "../src/manager/daemon.mjs";
import { sweepInbox, initVault } from "../src/manager/manager.mjs";
import { Vault } from "../src/vault.mjs";
import { splitDoc } from "../src/manager/fm.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mnt-"));
const w = (root, rel, text = "x\n") => { const a = path.join(root, rel); fs.mkdirSync(path.dirname(a), { recursive: true }); fs.writeFileSync(a, text); return a; };
const CF = "Knowledge/Topics/Scan.sync-conflict-20261118-101530-ABCDEFG.md";

test("conflict names: extension kept, device id and time parsed, nested paths, extensionless files; ordinary names are not conflicts", () => {
  const root = tmp();
  w(root, "Knowledge/Topics/Scan.md"); w(root, CF);
  w(root, "notes/readme.sync-conflict-20260101-000001-ZZZZZZ1");            // no extension
  w(root, ".obsidian/plugins/x.sync-conflict-20260101-000001-ZZZZZZ1.json");   // tool metadata: ignored
  w(root, ".stversions/old.sync-conflict-20260101-000001-ZZZZZZ1.md");          // Syncthing's own versions: ignored
  w(root, "Knowledge/Topics/Plain sync-conflict notes.md");                    // contains the words but is not one
  const c = findConflicts(root);
  assert.deepEqual(c.map((x) => x.rel), [CF, "notes/readme.sync-conflict-20260101-000001-ZZZZZZ1"]);
  assert.equal(c[0].base, "Knowledge/Topics/Scan.md");
  assert.equal(c[0].baseExists, true);
  assert.equal(c[0].device, "ABCDEFG");
  assert.equal(c[0].when, "2026-11-18 10:15:30");
  assert.equal(isConflictName("a.sync-conflict-20261118-101530-ABCDEFG.md"), true);
  assert.equal(isConflictName("a.md"), false);
});

test("flagging is idempotent, explains what to do, and never touches the files", () => {
  const root = tmp();
  const base = w(root, "Knowledge/Topics/Scan.md", "mine\n"), other = w(root, CF, "theirs\n");
  const c = findConflicts(root);
  assert.equal(recordConflicts(root, c), 1);
  assert.equal(recordConflicts(root, c), 0, "the same conflict is not flagged twice");
  const q = fs.readdirSync(path.join(root, "Registry/Questions")).filter((f) => f.startsWith("conflict-"));
  assert.equal(q.length, 1);
  const { data, body } = splitDoc(fs.readFileSync(path.join(root, "Registry/Questions", q[0]), "utf8"));
  assert.equal(data.status, "open"); assert.equal(data.conflict_path, CF);
  assert.match(body, /Knowledge\/Topics\/Scan\.md/); assert.match(body, /ABCDEFG/); assert.match(body, /never resolves conflicts/);
  assert.equal(fs.readFileSync(base, "utf8"), "mine\n"); assert.equal(fs.readFileSync(other, "utf8"), "theirs\n");
});

test("the question closes itself when the other version is gone", () => {
  const root = tmp();
  w(root, "Knowledge/Topics/Scan.md"); const other = w(root, CF);
  maintain({ vaultRoot: root, write: true, mode: "off", commit: () => {} });   // flagging is what this test is about
  fs.rmSync(other);
  const r = maintain({ vaultRoot: root, write: true, mode: "off", now: new Date("2026-11-19T08:00:00Z"), commit: () => {} });
  assert.equal(r.closed, 1); assert.equal(r.conflicts, 0);
  const f = fs.readdirSync(path.join(root, "Registry/Questions")).find((x) => x.startsWith("conflict-"));
  const { data } = splitDoc(fs.readFileSync(path.join(root, "Registry/Questions", f), "utf8"));
  assert.equal(data.status, "resolved"); assert.equal(data.resolved_at, "2026-11-19T08:00:00Z");
});

test("paused: conflicts are counted but nothing is written", async () => {
  const root = tmp(), control = tmp();
  w(root, "Knowledge/Topics/Scan.md"); w(root, CF);
  fs.writeFileSync(path.join(control, "paused"), "");
  const status = {};
  const step = makeStepper({ control, status, log: () => {}, init: () => assert.fail("no init"), repair: () => [], tickFn: async () => assert.fail("no tick"), maintFn: (write) => maintain({ vaultRoot: root, write, mode: "off", commit: () => {} }) });
  assert.equal(await step(), "paused");
  assert.equal(status.conflicts, 1);
  assert.equal(fs.existsSync(path.join(root, "Registry")), false, "a paused manager writes nothing");
  fs.rmSync(path.join(control, "paused"));
  const g = tmp(); initVault(root, g);
  const step2 = makeStepper({ control, status, log: () => {}, init: () => null, repair: () => [], tickFn: async () => {}, maintFn: (write) => maintain({ vaultRoot: root, write, mode: "off", commit: () => {} }) });
  assert.equal(await step2(), "running");
  assert.ok(fs.readdirSync(path.join(root, "Registry/Questions")).some((f) => f.startsWith("conflict-")), "running: flagged");
});

test("conflict copies are never ingested as drops and never appear as notes", () => {
  const root = tmp();
  const good = w(root, "00-Inbox/w/real.md"), bad = w(root, "00-Inbox/w/real.sync-conflict-20261118-101530-ABCDEFG.md");
  for (const f of [good, bad]) { const t = new Date(Date.now() - 60000); fs.utimesSync(f, t, t); }
  assert.deepEqual(sweepInbox(root), [good]);
  w(root, "Knowledge/Topics/Scan.md", "---\nid: a\n---\nreal\n"); w(root, CF, "---\nid: a\n---\nconflict copy\n");
  const notes = new Vault(root).index().notes.map((n) => n.rel);
  assert.ok(notes.includes("Knowledge/Topics/Scan.md")); assert.ok(!notes.some((n) => n.includes("sync-conflict")));
});
