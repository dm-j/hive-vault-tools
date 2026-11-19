import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildMap, loadMap, DEFAULT_MAP, inRole, prefixOf, globOf } from "../src/vault-map.mjs";

test("default is the v0 layout", () => {
  const m = buildMap();
  assert.equal(m.transcripts, "Journal/Transcripts");
  assert.equal(m.inbox, "00-Inbox");
  assert.deepEqual({ ...m }, { ...DEFAULT_MAP });
});
test("declared roles override, others stay default", () => {
  const m = buildMap({ transcripts: "20-Daily/Transcripts", daily: "20-Daily/Digests" });
  assert.equal(m.transcripts, "20-Daily/Transcripts");
  assert.equal(m.originals, "Originals");
  assert.equal(globOf(m, "transcripts"), "20-Daily/Transcripts/**");
  assert.equal(prefixOf(m, "inbox"), "00-Inbox/");
  assert.ok(inRole(m, "transcripts", "20-Daily/Transcripts/2026/11/19/x.md"));
  assert.ok(!inRole(m, "transcripts", "20-Daily/Digests/x.md"));
});
test("refuses unknown roles, bad paths, equal or overlapping folders", () => {
  assert.throws(() => buildMap({ nope: "X" }), /unknown role/);
  for (const bad of ["/abs", "../up", "a//b", "a/../b", "a/", "", ".hidden", "a/b.", "a\\b"]) assert.throws(() => buildMap({ archive: bad }), /vault map/, bad);
  assert.throws(() => buildMap({ weekly: "W", monthly: "w" }), /same folder/);
  assert.throws(() => buildMap({ transcripts: "Journal", daily: "Journal/Digests/Daily" }), /overlap/);
  assert.throws(() => buildMap({ inbox: "Knowledge/Inbox" }), /overlap/);
  assert.doesNotThrow(() => buildMap({ entities: "Knowledge/Entities" }));
});
test("loadMap: no file means default, a bad file is an error, roles may be wrapped", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "vmap-"));
  assert.equal(loadMap(path.join(d, "missing.json")).inbox, "00-Inbox");
  assert.equal(loadMap(undefined).inbox, "00-Inbox");
  fs.writeFileSync(path.join(d, "a.json"), JSON.stringify({ roles: { inbox: "In" } }));
  assert.equal(loadMap(path.join(d, "a.json")).inbox, "In");
  fs.writeFileSync(path.join(d, "b.json"), "{oops");
  assert.throws(() => loadMap(path.join(d, "b.json")), /not valid JSON/);
});

test("evidence paths follow the map, so a moved transcripts folder is still evidence", async () => {
  const { isEvidencePath } = await import("../src/vault-map.mjs");
  const m = buildMap({ transcripts: "20-Daily/Transcripts", daily: "20-Daily/Digests" });
  assert.ok(isEvidencePath(m, "20-Daily/Transcripts/2026/x.md"));
  assert.ok(isEvidencePath(m, "20-Daily/Digests/d.md"));
  assert.ok(isEvidencePath(m, "Originals/a"));
  assert.ok(!isEvidencePath(m, "Knowledge/Entities/a.md"));
  assert.ok(!isEvidencePath(m, "Journal/Transcripts/old.md"));
});
