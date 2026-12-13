import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderQmdConfig, DEFAULT_IGNORE, syncStableTranscripts } from "../src/search/service.mjs";
import { QmdSearch } from "../src/search/qmd.mjs";

test("qmd config: one whole-vault collection, gateway as the embedding endpoint, noise ignored", () => {
  const y = renderQmdConfig({ vaultRoot: "/vault", spaceId: "hive-embed-v1", gatewayPort: 8191 });
  assert.match(y, /embed: "http:\/\/127\.0\.0\.1:8191\/v1#hive-embed-v1"/);
  assert.match(y, /\n  vault:\n    path: \/vault\n    pattern: "\*\*\/\*\.md"\n    ignore:\n/);
  for (const g of ["Journal/Transcripts/**", "00-Inbox/**", "**/original.*"]) assert.ok(y.includes(`"${g}"`), g);
  assert.ok(DEFAULT_IGNORE.includes("Knowledge/_Archive/**"));
});

test("embedding failures back off instead of retrying every interval, and recover at once", async () => {
  const { nextDelayMs } = await import("../src/search/service.mjs");
  assert.equal(nextDelayMs(30000, 0), 30000);
  assert.equal(nextDelayMs(30000, 1), 60000);
  assert.equal(nextDelayMs(30000, 3), 240000);
  assert.equal(nextDelayMs(30000, 50), 15 * 60 * 1000);
});

test("transcripts are mirrored only after they have been quiet for the window; changed ones again after a new quiet spell; deleted ones are removed", () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), "stv-")), mirror = fs.mkdtempSync(path.join(os.tmpdir(), "stm-")), rel = "Journal/Transcripts/";
  const f = (n, body, ageS) => { const p = path.join(vault, rel, "2026/12/02/w", n); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); const t = new Date(Date.now() - ageS * 1000); fs.utimesSync(p, t, t); return p; };
  const quietMs = 300_000, opt = { vaultRoot: vault, mirror, rel, quietMs };
  const old = f("old.md", "quiet for ten minutes", 600), fresh = f("fresh.md", "written a minute ago", 60); f("notes.txt", "not markdown", 600);
  let r = syncStableTranscripts(opt);
  assert.deepEqual([r.copied, r.waiting], [1, 1]);
  const m = (n) => path.join(mirror, rel, "2026/12/02/w", n);
  assert.equal(fs.readFileSync(m("old.md"), "utf8"), "quiet for ten minutes"); assert.equal(fs.existsSync(m("fresh.md")), false); assert.equal(fs.existsSync(m("notes.txt")), false);
  assert.equal(syncStableTranscripts(opt).kept, 1, "nothing is copied again when nothing changed");
  const t0 = new Date(Date.now() - 400_000); fs.utimesSync(fresh, t0, t0);                      // fresh has now been quiet long enough
  assert.equal(syncStableTranscripts(opt).copied, 1); assert.equal(fs.readFileSync(m("fresh.md"), "utf8"), "written a minute ago");
  fs.appendFileSync(old, " + a new line");                                                       // old.md moves again: the mirrored copy stays as it was until it is quiet
  r = syncStableTranscripts(opt); assert.equal(r.copied, 0); assert.equal(r.waiting, 1); assert.equal(fs.readFileSync(m("old.md"), "utf8"), "quiet for ten minutes");
  const t1 = new Date(Date.now() - 400_000); fs.utimesSync(old, t1, t1);
  assert.equal(syncStableTranscripts(opt).copied, 1); assert.match(fs.readFileSync(m("old.md"), "utf8"), /a new line/);
  fs.rmSync(fresh); r = syncStableTranscripts(opt); assert.equal(r.removed, 1); assert.equal(fs.existsSync(m("fresh.md")), false);
});

test("the transcripts collection is in qmd's config only when asked for, and a search that includes it no longer drops transcript paths", () => {
  const off = renderQmdConfig({ vaultRoot: "/vault", spaceId: "s", gatewayPort: 1 }), on = renderQmdConfig({ vaultRoot: "/vault", spaceId: "s", gatewayPort: 1, transcriptMirror: "/cache/stable-transcripts" });
  assert.ok(!off.includes("transcripts:")); assert.match(on, /\n  transcripts:\n    path: \/cache\/stable-transcripts\n    pattern: "\*\*\/\*\.md"\n/);
  assert.ok(on.includes('- "Journal/Transcripts/**"'), "the whole-vault collection still ignores the real transcripts folder");
  assert.equal(new QmdSearch({ url: "http://q", vault: {} }).exclude.length, 1);
  assert.deepEqual(new QmdSearch({ url: "http://q", vault: {}, collections: ["vault", "transcripts"] }).exclude, []);
});
