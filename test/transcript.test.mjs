import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendMessage, parseTranscript, blockId, transcriptPath } from "../src/transcript.mjs";
import { Vault } from "../src/vault.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tr-"));
const L = { instance: "lumen-1", from: "Lumen", to: "DMJ", ts: "2026-11-16T07:15:00-06:00", subject: "Pathology follow-up", body: "First.\n\nSecond with [b7k4qv]." };

test("block ids follow the vault's convention", () => {
  assert.equal(blockId(L), "lumen--dmj-20261116t071500-0600");
  assert.equal(blockId({ from: "David Markham-Jones", ts: "2026-11-16T07:20:12-06:00" }), "david-markham-jones-20261116t072012-0600");
  assert.equal(blockId({ from: "A", ts: "2026-11-16T07:20:12+01:00" }), "a-20261116t072012p0100");
  assert.equal(blockId({ from: "A", ts: "2026-11-16T07:20:12Z" }), "a-20261116t072012z");
  assert.equal(transcriptPath("x", "2026-11-16T20:00:00-06:00"), "Journal/Transcripts/2026/11/16/x.md");
});

test("append writes a citable quote block and round-trips", () => {
  const root = tmp();
  const r = appendMessage(root, L);
  assert.equal(r.status, "appended");
  const txt = fs.readFileSync(path.join(root, r.path), "utf8");
  assert.match(txt, /> \*\*Lumen → DMJ - 2026-11-16T07:15:00-06:00\*\* Pathology follow-up\n> First\.\n>\n> Second with \[b7k4qv\]\.\n\n\^lumen--dmj-20261116t071500-0600\n/);
  appendMessage(root, { instance: "lumen-1", from: "David Markham-Jones", ts: "2026-11-16T07:20:12-06:00", body: "Hmm. Looking." });
  const { blocks, problems } = parseTranscript(fs.readFileSync(path.join(root, r.path), "utf8"));
  assert.deepEqual(problems, []);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].subject, "Pathology follow-up");
  assert.equal(blocks[0].body, L.body);
  assert.equal(blocks[1].to, undefined);
  assert.equal(blocks[1].subject, undefined);
});

test("append is idempotent, never rewrites, and disambiguates a same-second collision", () => {
  const root = tmp();
  const a = appendMessage(root, L);
  const before = fs.readFileSync(path.join(root, a.path), "utf8");
  assert.equal(appendMessage(root, L).status, "duplicate");
  assert.equal(fs.readFileSync(path.join(root, a.path), "utf8"), before);
  const b = appendMessage(root, { ...L, body: "Different text, same second." });
  assert.equal(b.status, "appended");
  assert.equal(b.id, a.id + "-2");
  assert.ok(fs.readFileSync(path.join(root, a.path), "utf8").startsWith(before));
});

test("a torn final write does not corrupt the next block", () => {
  const root = tmp();
  const a = appendMessage(root, L);
  fs.appendFileSync(path.join(root, a.path), "> **Lumen - 2026-11-16T0");   // crash mid-write
  appendMessage(root, { ...L, ts: "2026-11-16T07:16:00-06:00", body: "Later." });
  const { blocks } = parseTranscript(fs.readFileSync(path.join(root, a.path), "utf8"));
  assert.deepEqual(blocks.map((b) => b.body), [L.body, "Later."]);
});

test("input is validated", () => {
  const root = tmp();
  for (const bad of [{ ts: "2026-11-16 07:15" }, { ts: "2026-11-16T07:15:00" }, { instance: "../x" }, { from: "a\nb" }, { from: "a **b**" }, { body: "  " }, { subject: "x\ny" }, { from: "A → B" }])
    assert.throws(() => appendMessage(root, { ...L, ...bad }), undefined, JSON.stringify(bad));
  assert.equal(fs.existsSync(path.join(root, "Journal")), false);
});

test("a digest can cite a transcript block and the Vault resolves it", () => {
  const root = tmp();
  const a = appendMessage(root, L);
  const r = new Vault(root).readLink(`[[${a.path.replace(/\.md$/, "")}#^${a.id}]]`);
  assert.match(JSON.stringify(r), /Pathology/);
});
