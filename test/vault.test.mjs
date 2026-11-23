import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Vault, parseWikilink, findWikilinks } from "../src/vault.mjs";

function fixture() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "vault-"));
  const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), text); };
  w("Knowledge/Entities/People/Dr Sarah Chen.md", "---\nid: ent-1\ntitle: Dr Sarah Chen\naliases: [Sarah Chen, Dr Chen]\nstatus: active\n---\n# Dr Sarah Chen\n\nConsultant at Riverside Clinic. ^c1\n\n## Appointments\nFollow-up scan 3 December. ^a1\n\n## Other\nnothing\n");
  w("Knowledge/Entities/People/Old Name.md", "---\nid: ent-2\nkind: redirect\nredirect_to: ent-1\n---\n");
  w("Knowledge/Topics/Archived thing.md", "---\nid: t-9\nstatus: archived\nsuperseded_by: ent-1\n---\nOld claim about scans.\n");
  w("Journal/Transcripts/2026/11/17/eager-deer-12.md", "- 10:02 user: met Dr Chen today ^evt-8f3a\n- 10:03 agent: noted ^evt-8f3b\n");
  w("00-Inbox/w/drop.md", "scan scan scan\n");
  w(".obsidian/x.md", "ignored scan");
  return d;
}

test("parse wikilinks", () => {
  assert.deepEqual(parseWikilink("[[A#^b|x]]"), { target: "A", block: "b", heading: null });
  assert.deepEqual(parseWikilink("[[A#H]]"), { target: "A", block: null, heading: "H" });
  assert.equal(parseWikilink("nonsense [[x"), null);
  assert.deepEqual(findWikilinks("a [[X]] b [[Y#^z]]"), ["[[X]]", "[[Y#^z]]"]);
});

test("resolve by name, alias, id, redirect; read block and heading", () => {
  const v = new Vault(fixture());
  assert.equal(v.readLink("[[Dr Sarah Chen]]").ok, true);
  assert.equal(v.readLink("[[Dr Chen]]").path, "Knowledge/Entities/People/Dr Sarah Chen.md");
  const red = v.readLink("[[Old Name]]");
  assert.equal(red.path, "Knowledge/Entities/People/Dr Sarah Chen.md");
  assert.ok(red.notes.includes("followed a redirect"));
  assert.equal(v.readLink("[[Dr Sarah Chen#^a1]]").text, "Follow-up scan 3 December.");
  assert.match(v.readLink("[[Dr Sarah Chen#Appointments]]").text, /^## Appointments/);
  assert.doesNotMatch(v.readLink("[[Dr Sarah Chen#Appointments]]").text, /nothing/);
  assert.equal(v.readLink("[[eager-deer-12#^evt-8f3a]]").text, "- 10:02 user: met Dr Chen today");
  assert.equal(v.readLink("[[Journal/Transcripts/2026/11/17/eager-deer-12#^evt-8f3b]]").ok, true);
});

test("unresolved links fail with reasons; status is surfaced", () => {
  const v = new Vault(fixture());
  assert.equal(v.checkLink("[[Nobody]]").ok, false);
  assert.equal(v.checkLink("[[Dr Sarah Chen#^nope]]").ok, false);
  assert.equal(v.checkLink("[[Dr Sarah Chen#No heading]]").ok, false);
  const a = v.readLink("[[Archived thing]]");
  assert.equal(a.status, "archived");
  assert.match(a.notes[0], /superseded_by ent-1/);
});

test("search skips archived, inbox and tool dirs; returns block ids in snippets", () => {
  const v = new Vault(fixture());
  const r = v.search("scan");
  assert.ok(r.length >= 1);
  assert.ok(!r.some((x) => x.path.startsWith("00-Inbox") || x.path.startsWith(".obsidian") || x.status === "archived"));
  assert.ok(r[0].snippets.some((s) => s.includes("^a1")));
  assert.ok(v.search("scan", { includeArchived: true }).some((x) => x.status === "archived"));
});

test("path safety", () => {
  const d = fixture();
  const v = new Vault(d);
  assert.throws(() => v.safePath("../etc/passwd"), /escapes/);
  fs.symlinkSync("/etc", path.join(d, "Knowledge", "link"));
  assert.throws(() => v.safePath("Knowledge/link/passwd"), /symlink/);
});

test("backlinks", () => {
  const d = fixture();
  fs.writeFileSync(path.join(d, "Knowledge", "Topics", "Health.md"), "See [[Dr Chen]] for scans.\n");
  const v = new Vault(d);
  assert.deepEqual(v.backlinks("Dr Sarah Chen").backlinks, ["Knowledge/Topics/Health.md"]);
});

test("fixture vault: every wikilink resolves (fixtures stay consistent)", async () => {
  const { findWikilinks } = await import("../src/vault.mjs");
  const v = new Vault(path.join(path.dirname(new URL(import.meta.url).pathname), "../fixtures/vault"));
  const bad = [];
  for (const n of v.index().notes) {
    for (const l of findWikilinks(fs.readFileSync(n.abs, "utf8"))) {
      const r = v.checkLink(l);
      if (!r.ok) bad.push(`${n.rel}: ${l} ${r.error}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("overlay: staged pages resolve, replace disk content, and can be cleared", () => {
  const d = fixture();
  const v = new Vault(d);
  assert.equal(v.checkLink("[[New Page]]").ok, false);
  v.setOverlay("Knowledge/Topics/New Page.md", "---\nid: n1\n---\nStaged fact. ^s1\n");
  assert.equal(v.checkLink("[[New Page#^s1]]").ok, true);
  v.setOverlay("Knowledge/Entities/People/Dr Sarah Chen.md", "---\nid: ent-1\ntitle: Dr Sarah Chen\n---\nReplaced. ^c1\n");
  assert.equal(v.readLink("[[Dr Sarah Chen#^c1]]").text, "Replaced.");
  assert.equal(fs.readFileSync(path.join(d, "Knowledge/Entities/People/Dr Sarah Chen.md"), "utf8").includes("Consultant"), true); // disk untouched
  v.clearOverlay();
  assert.equal(v.checkLink("[[New Page]]").ok, false);
});

test("backlinks: resolved like Obsidian: bare, suffix, full, relative Markdown, case, aliases, frontmatter, embeds; ambiguous names are reported apart", async () => {
  const { findBacklinks } = await import("../src/backlinks.mjs");
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "bl-"));
  const w = (rel, t) => { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), t); };
  w("Knowledge/Entities/People/Sarah Chen.md", "---\nkind: entity\naliases:\n  - Dr Chen\n---\n# Sarah Chen\n");
  w("Knowledge/Facts/2026/f1.md", '---\nkind: fact\nabout:\n  - "[[Sarah Chen]]"\n---\nBody.\n');
  w("A/bare.md", "See [[Sarah Chen]] and [[sarah chen#Intro|her]].\n");
  w("A/suffix.md", "Path [[People/Sarah Chen]] and full [[Knowledge/Entities/People/Sarah Chen.md]].\n");
  w("A/rel.md", "Relative [x](../Knowledge/Entities/People/Sarah%20Chen.md#Intro) and root [y](/Knowledge/Entities/People/Sarah%20Chen.md).\n");
  w("A/alias.md", "Called [[Dr Chen]] in the letter. Embed ![[Sarah Chen]].\n");
  w("A/code.md", "In code `[[Sarah Chen]]` and\n```\n[[Sarah Chen]]\n```\n");
  w("A/other.md", "A different note: [[Chen Family]] and [[Sarah Chen Park]].\n");
  w("Chen Family.md", "x\n"); w("Sarah Chen Park.md", "x\n");
  const r = findBacklinks(d, "Sarah Chen");
  assert.equal(r.ok, true);
  const by = (f) => r.hits.filter((h) => h.from === f);
  assert.deepEqual(by("Knowledge/Facts/2026/f1.md").map((h) => [h.in, h.form]), [["frontmatter", "bare"]]);
  assert.deepEqual(by("A/bare.md").map((h) => h.form), ["bare", "bare"]);
  assert.deepEqual(by("A/suffix.md").map((h) => h.form), ["suffix", "full"]);
  assert.deepEqual(by("A/rel.md").map((h) => h.form), ["relative", "full"]);
  assert.deepEqual(by("A/alias.md").map((h) => [h.via, h.embed]), [["alias", false], ["link", true]]);
  assert.equal(by("A/code.md").length + by("A/other.md").length, 0);
  assert.equal(r.sources, 5); assert.equal(by("A/bare.md")[0].line, 1); assert.match(by("A/bare.md")[0].context, /See/);
  // the same name in two folders: bare links resolve to the shortest path; the other note sees them as POSSIBLE
  w("Archive/Old/Entities/People/Legacy Copy/Sarah Chen.md", "second\n");
  const r2 = findBacklinks(d, "Archive/Old/Entities/People/Legacy Copy/Sarah Chen");
  assert.equal(r2.total, 0); assert.ok(r2.possible.length >= 3);
  assert.equal(findBacklinks(d, "No Such Note").ok, false);
});

test("briefing rank: current facts first, then pages, notes, past facts, evidence; Registry and Inbox dropped; order kept within a class; legacy layouts unchanged", async () => {
  const { rerank } = await import("../src/briefing/rank.mjs");
  const { buildMap } = await import("../src/vault-map.mjs");
  const map = buildMap();
  const r = (p, status = "active") => ({ path: p, status, snippets: [] });
  const out = rerank([
    r("Originals/2026/11/ab-x/meta.md"), r("Registry/Questions/q1.md"), r("Notes/curated.md"), r("Knowledge/Facts/2026/old.md", "superseded"),
    r("Knowledge/Entities/Animals/Zoe.md"), r("Knowledge/Facts/2026/now1.md"), r("00-Inbox/drop.md"), r("Knowledge/Facts/2026/now2.md"), r("Journal/Digests/Daily/2026/11/23.md"),
  ], { map });
  assert.deepEqual(out.map((x) => x.path), ["Knowledge/Facts/2026/now1.md", "Knowledge/Facts/2026/now2.md", "Knowledge/Entities/Animals/Zoe.md", "Notes/curated.md", "Knowledge/Facts/2026/old.md", "Originals/2026/11/ab-x/meta.md", "Journal/Digests/Daily/2026/11/23.md"]);
  assert.deepEqual(out.map((x) => x.kind), ["fact", "fact", "page", "note", "past fact", "source", "source"]);
  const legacy = ["A/one.md", "B/two.md", "C/three.md"].map((p) => r(p));
  assert.deepEqual(rerank(legacy, { map }).map((x) => x.path), legacy.map((x) => x.path));
});
