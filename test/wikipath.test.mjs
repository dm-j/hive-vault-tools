import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeWikiPath as n } from "../src/wikipath.mjs";
import { parseWikilink } from "../src/vault.mjs";

const canon = (raw) => { const r = n(raw); assert.ok(r.ok, `${raw}: ${r.error}`); return r.canonical; };

test("every form of the same note gives the same canonical form", () => {
  const want = "[[10-Entities/People/Dr Sarah Chen]]";
  for (const raw of [
    "[[10-Entities/People/Dr Sarah Chen]]", "[[10-Entities/People/Dr Sarah Chen.md]]", "[[/10-Entities/People/Dr Sarah Chen]]",
    "[[10-Entities/People/Dr Sarah Chen|Sarah]]", "![[10-Entities/People/Dr Sarah Chen]]",
    "[Sarah](10-Entities/People/Dr%20Sarah%20Chen.md)", "[Sarah](/10-Entities/People/Dr%20Sarah%20Chen)", "[Sarah](<10-Entities/People/Dr Sarah Chen.md>)",
    '[Sarah](10-Entities/People/Dr%20Sarah%20Chen.md "a title")',
    "10-Entities/People/Dr Sarah Chen", "10-Entities/People/Dr Sarah Chen.md", "/10-Entities/People/Dr Sarah Chen.md", "  10-Entities\\People\\Dr Sarah Chen.md  ",
  ]) assert.equal(canon(raw), want, raw);
});
test("anchors: block and heading survive in every form", () => {
  assert.equal(canon("[[Note#^a1]]"), "[[Note#^a1]]");
  assert.equal(canon("[x](Note.md#^a1)"), "[[Note#^a1]]");
  assert.equal(canon("/Note.md#^a1"), "[[Note#^a1]]");
  assert.equal(canon("[[Note#Some Heading|alias]]"), "[[Note#Some Heading]]");
  assert.equal(canon("[x](Note.md#Some%20Heading)"), "[[Note#Some Heading]]");
  assert.equal(canon("[[Note#Outer#Inner]]"), "[[Note#Inner]]");
  assert.deepEqual({ ...n("[[A/B#^x-1]]") }, { ok: true, form: "wikilink", target: "A/B", block: "x-1", heading: null, lines: null, canonical: "[[A/B#^x-1]]" });
});
test("table-escaped pipe, backslash separators, doubled slashes, NFC", () => {
  assert.equal(canon("[[A/B\\|alias]]"), "[[A/B]]");
  assert.equal(canon("A\\\\B/C.md"), "[[A/B/C]]");
  assert.equal(canon("A//B"), "[[A/B]]");
  assert.equal(canon("Café"), "[[Café]]");
});
test("a bare name stays a name (no folder invented)", () => {
  assert.equal(canon("Dr Sarah Chen"), "[[Dr Sarah Chen]]");
  assert.equal(canon("/Dr Sarah Chen.md"), "[[Dr Sarah Chen]]");
});
test("refused: external links, escapes, empties, junk, bad block ids", () => {
  for (const bad of ["https://example.com/a", "[x](https://example.com/a.md)", "mailto:a@b.c", "[[../secret]]", "[x](../../etc/passwd)", "a/./b", "", "   ", "[[]]", "[x]()", "[[a]] and [[b]]", "[[Note#^bad id]]", "[x](%E0%A4%A)", 42, null]) {
    assert.equal(n(bad).ok, false, String(bad));
  }
});
test("parseWikilink is built on it and keeps its shape", () => {
  assert.deepEqual(parseWikilink("[[Dr Sarah Chen#^a1]]"), { target: "Dr Sarah Chen", block: "a1", heading: null });
  assert.deepEqual(parseWikilink("[s](/Folder/Note.md#Head)"), { target: "Folder/Note", block: null, heading: "Head" });
  assert.equal(parseWikilink("[[../x]]"), null);
});

test("the vault reads a note through any form of its path", async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const { Vault } = await import("../src/vault.mjs");
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wp-"));
  fs.mkdirSync(path.join(d, "10-Entities/People"), { recursive: true });
  fs.writeFileSync(path.join(d, "10-Entities/People/Dr Sarah Chen.md"), "# Dr Sarah Chen\n\n## Scan\n\nThe scan is at 09:40. ^scan\n");
  const v = new Vault(d);
  for (const form of ["[[10-Entities/People/Dr Sarah Chen#^scan]]", "[the scan](/10-Entities/People/Dr%20Sarah%20Chen.md#^scan)", "/10-Entities/People/Dr Sarah Chen.md#^scan", "Dr Sarah Chen#^scan"]) {
    const r = v.readLink(form);
    assert.ok(r.ok, `${form}: ${r.error}`);
    assert.equal(r.path, "10-Entities/People/Dr Sarah Chen.md");
    assert.match(r.text, /09:40/);
  }
});

test("Heading^block without the second # reads the block", () => {
  for (const p of ["Notes/A#Plans^q1", "[[Notes/A#Plans ^q1]]", "Notes/A#Plans#^q1"]) {
    const r = n(p);
    assert.equal(r.block, "q1", p); assert.equal(r.heading, null, p); assert.equal(r.canonical, "[[Notes/A#^q1]]", p);
  }
});
