import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lintText, lintNames } from "../src/lint.mjs";
import { buildMap } from "../src/vault-map.mjs";

function vault(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lint-"));
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), text); }
  return d;
}

test("text: census by default, writes only outside evidence, never the transcripts", () => {
  const d = vault({ "Notes/a.md": "x — y\n", "Journal/Transcripts/2026/11/19/w.md": "> a — b\n\n^id\n", "b.md": "clean\n" });
  const dry = lintText(d, { map: buildMap() });
  assert.equal(dry.files, 2);
  assert.equal(dry.total.dash, 2);
  assert.equal(fs.readFileSync(path.join(d, "Notes/a.md"), "utf8"), "x — y\n");
  const w = lintText(d, { write: true, map: buildMap() });
  assert.equal(w.changed, 1);
  assert.equal(w.skippedEvidence, 1);
  assert.equal(fs.readFileSync(path.join(d, "Notes/a.md"), "utf8"), "x - y\n");
  assert.ok(fs.readFileSync(path.join(d, "Journal/Transcripts/2026/11/19/w.md"), "utf8").includes("—"));
});
test("text: a custom map protects its own transcripts folder", () => {
  const d = vault({ "20-Daily/Transcripts/x.md": "a — b\n" });
  const r = lintText(d, { write: true, map: buildMap({ transcripts: "20-Daily/Transcripts", daily: "20-Daily/Digests" }) });
  assert.equal(r.changed, 0);
});
test("names: collisions and illegal names fail, typographic names only warn", () => {
  const d = vault({ "A/Notes.md": "", "A/notes.md": "", "B/ok.md": "", "B/a—b.md": "" });
  const r = lintNames(d);
  assert.equal(r.collisions.length, 1);
  assert.equal(r.ok, false);
  assert.equal(r.warnings.length, 1);
  const e = vault({ "B/a—b.md": "", "B/fine.md": "" });
  assert.equal(lintNames(e).ok, true);
  assert.equal(lintNames(e).warnings.length, 1);
});

test("length: a soft limit of 200 lines on compiled pages; facts, evidence and code-maintained files are exempt; sections show where to cut", async () => {
  const { lintLength } = await import("../src/lint.mjs");
  const body = (n, head) => `${head}\n` + Array.from({ length: n }, (_, i) => `line ${i}`).join("\n") + "\n";
  const d = vault({
    "Knowledge/Entities/People/Big.md": `# Big\n\n## Early life\n${body(40, "")}\n## Career\n${body(150, "")}\n## Later\n${body(20, "")}`,
    "Knowledge/Entities/People/Small.md": body(50, "# Small"),
    "Knowledge/Facts/2026/2026-01-01 - Fact - x.md": body(300, "# huge"),
    "Knowledge/index.md": body(500, "# index"),
    "Originals/2026/11/ab-x/meta.md": body(500, "# source"),
    "Notes/loose.md": body(300, "# outside knowledge"),
  });
  const r = lintLength(d, { map: buildMap() });
  assert.deepEqual(r.files.map((f) => f.file), ["Knowledge/Entities/People/Big.md"]);
  assert.equal(r.files[0].splitAt[0].section, "Career");
  assert.ok(r.files[0].over > 0);
  assert.equal(lintLength(d, { map: buildMap(), all: true }).files.length, 2);       // Notes/loose.md counts with --all
  assert.equal(lintLength(d, { map: buildMap(), limit: 400 }).over, 0);
});
