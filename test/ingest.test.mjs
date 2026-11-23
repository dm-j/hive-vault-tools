import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { registerOriginal, addBlockIds, slugify, repairOrphans } from "../src/manager/ingest.mjs";
import { splitDoc } from "../src/manager/fm.mjs";
import { commitAll, headFiles } from "../src/manager/git.mjs";
import { Vault } from "../src/vault.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mgr-"));
function inbox(root, writer, name, content) {
  const p = path.join(root, "00-Inbox", writer, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

test("slug and block ids", () => {
  assert.equal(slugify("Meeting Notes — 2026-11-17.md"), "meeting-notes-2026-11-17");
  const r = addBlockIds("# Title\n\nPara one\nstill one\n\n- a\n- b\n\n---\n");
  assert.match(r.text, /still one \^p1/);
  assert.match(r.text, /- b \^p2/);
  assert.equal(r.blocks, 2);
  assert.doesNotMatch(r.text, /# Title \^/);
});

test("ingest: moves to Originals, byte-identical, sidecar with block ids and provenance", () => {
  const root = tmp();
  const content = "---\ntitle: Hello\nderived_from: [x]\n---\nFirst para.\n\nSecond para.\n";
  const p = inbox(root, "eager-deer-12", "Meeting.md", content);
  const r = registerOriginal(root, p, { now: new Date("2026-11-17T18:02:11Z") });
  assert.equal(r.status, "ingested");
  assert.equal(fs.existsSync(p), false);
  const hex = crypto.createHash("sha256").update(content).digest("hex");
  assert.equal(r.dir, `Originals/2026/11/${hex.slice(0, 8)}-meeting`);
  assert.equal(fs.readFileSync(path.join(root, r.dir, "original.md"), "utf8"), content);
  const { data, body } = splitDoc(fs.readFileSync(path.join(root, r.dir, "meta.md"), "utf8"));
  assert.equal(data.id, `sha256:${hex}`);
  assert.equal(data.source_kind, "agent-report");
  assert.equal(data.compile_status, "pending");
  assert.match(data.provenance[0], /^writer=eager-deer-12 submission=Meeting received=2026-11-17T18:02:11Z name=Meeting\.md$/);
  assert.deepEqual(JSON.parse(data.agent_meta), { title: "Hello", derived_from: ["x"] });
  assert.match(body, /First para\. \^p1/);
  assert.match(body, /Second para\. \^p2/);
  // the sidecar is a citable note
  const v = new Vault(root);
  assert.equal(v.readLink(`[[${r.dir}/meta#^p2]]`).text, "Second para.");
});

test("ingest: duplicates add provenance and drop the file; refuses non-inbox and temp files", () => {
  const root = tmp();
  const a = registerOriginal(root, inbox(root, "w1", "a.md", "same\n"), { now: new Date("2026-11-17T10:00:00Z") });
  const b = registerOriginal(root, inbox(root, "w2", "b.md", "same\n"), { now: new Date("2026-11-17T11:00:00Z") });
  assert.equal(b.status, "duplicate");
  assert.equal(b.dir, a.dir);
  assert.equal(splitDoc(fs.readFileSync(path.join(root, a.dir, "meta.md"), "utf8")).data.provenance.length, 2);
  assert.throws(() => registerOriginal(root, path.join(root, "Knowledge", "x.md")), /not an inbox drop/);
  assert.throws(() => registerOriginal(root, inbox(root, "w1", ".syncthing.x.tmp", "x")), /incomplete or hidden/);
});

test("ingest: non-text original is kept and flagged for extraction", () => {
  const root = tmp();
  const p = path.join(root, "00-Inbox", "w", "scan.pdf");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe]));
  const r = registerOriginal(root, p);
  assert.equal(r.isText, false);
  const { data } = splitDoc(fs.readFileSync(path.join(root, r.dir, "meta.md"), "utf8"));
  assert.equal(data.compile_status, "needs-extraction");
  assert.equal(fs.readFileSync(path.join(root, r.dir, "original.pdf")).length, 6);
});

test("crash recovery: original placed but sidecar missing is rebuilt", () => {
  const root = tmp();
  const r = registerOriginal(root, inbox(root, "w", "c.md", "text\n"));
  fs.unlinkSync(path.join(root, r.dir, "meta.md"));
  assert.deepEqual(repairOrphans(root), [r.dir]);
  assert.equal(fs.existsSync(path.join(root, r.dir, "meta.md")), true);
});

test("git history lives outside the vault", () => {
  const root = tmp(), gd = tmp();
  registerOriginal(root, inbox(root, "w", "d.md", "x\n"));
  const c = commitAll(root, gd, "ingest d");
  assert.match(c, /^[0-9a-f]+$/);
  assert.equal(fs.existsSync(path.join(root, ".git")), false);
  assert.ok(headFiles(root, gd).some((f) => f.endsWith("meta.md")));
  assert.equal(commitAll(root, gd, "again"), null);
});

test("the stored extension is sanitized so it is safe on every replica", () => {
  const root = tmp();
  const r = registerOriginal(root, inbox(root, "w", "weird.PDF:x", "data\n"));
  assert.match(r.dir, /-weird$/);
  assert.ok(fs.readdirSync(path.join(root, r.dir)).some((f) => /^original\.[a-z0-9.]*$/.test(f)));
});

test("owner drops: a file at the Inbox root and one in an owner folder are human, with the folder kept in provenance", async () => {
  const { sweepInbox } = await import("../src/manager/manager.mjs");
  const root = tmp();
  const a = inbox(root, "", "Tax Return.md", "Return one.\n");
  const b = inbox(root, "Taxes/2026", "Receipt.md", "Receipt text.\n");
  const c = inbox(root, "eager-deer-12", "Report.md", "Agent text.\n");
  for (const f of [a, b, c]) fs.utimesSync(f, new Date(0), new Date(0));
  assert.deepEqual(sweepInbox(root).map((p) => path.relative(root, p)).sort(), ["00-Inbox/Tax Return.md", "00-Inbox/Taxes/2026/Receipt.md", "00-Inbox/eager-deer-12/Report.md"]);
  const opts = { now: new Date("2026-11-23T10:00:00Z"), agentWriters: ["eager-deer-12"] };
  const ra = registerOriginal(root, a, opts), rb = registerOriginal(root, b, opts), rc = registerOriginal(root, c, opts);
  const meta = (r) => splitDoc(fs.readFileSync(path.join(root, r.dir, "meta.md"), "utf8")).data;
  assert.equal(meta(ra).source_kind, "human");
  assert.match(meta(ra).provenance[0], /^writer=human /);
  assert.equal(meta(rb).source_kind, "human");
  assert.match(meta(rb).provenance[0], /inbox_path=Taxes%2F2026 name=Receipt\.md/);
  assert.equal(meta(rc).source_kind, "agent-report");
  assert.match(meta(rc).provenance[0], /^writer=eager-deer-12 /);
  assert.equal(fs.existsSync(a) || fs.existsSync(b) || fs.existsSync(c), false);
});

test("name collisions: same name with different bytes are two originals (a revision hint, no supersession); same bytes under two names are one", () => {
  const root = tmp();
  const now = new Date("2026-11-23T10:00:00Z");
  const r1 = registerOriginal(root, inbox(root, "Taxes", "Budget.md", "Version one.\n"), { now, agentWriters: [] });
  const r2 = registerOriginal(root, inbox(root, "Taxes", "budget.MD", "Version two, edited.\n"), { now, agentWriters: [] });
  assert.notEqual(r1.dir, r2.dir);
  const m2 = splitDoc(fs.readFileSync(path.join(root, r2.dir, "meta.md"), "utf8")).data;
  assert.deepEqual(m2.possible_revision_of, [r1.id]);
  assert.equal(m2.status, "active");
  const m1 = splitDoc(fs.readFileSync(path.join(root, r1.dir, "meta.md"), "utf8")).data;
  assert.equal(m1.status, "active");
  // same name in ANOTHER folder: not a revision hint
  const r3 = registerOriginal(root, inbox(root, "Home", "Budget.md", "Home budget.\n"), { now, agentWriters: [] });
  assert.equal(splitDoc(fs.readFileSync(path.join(root, r3.dir, "meta.md"), "utf8")).data.possible_revision_of, undefined);
  // same bytes, different name and folder: one original, second provenance line keeps the new name and folder
  const r4 = registerOriginal(root, inbox(root, "Archive", "Copy of budget.md", "Version one.\n"), { now, agentWriters: [] });
  assert.equal(r4.status, "duplicate");
  assert.equal(r4.dir, r1.dir);
  const prov = splitDoc(fs.readFileSync(path.join(root, r1.dir, "meta.md"), "utf8")).data.provenance;
  assert.equal(prov.length, 2);
  assert.match(prov[1], /inbox_path=Archive name=Copy%20of%20budget\.md/);
});
