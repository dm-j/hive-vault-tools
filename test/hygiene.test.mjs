import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeText, census, checkName, foldKey, findNameProblems, clashingSibling } from "../src/hygiene.mjs";

test("dashes: spaced, tight, ranges, line ends", () => {
  assert.equal(normalizeText("a — b").text, "a - b");
  assert.equal(normalizeText("a—b").text, "a - b");
  assert.equal(normalizeText("pages 10–20").text, "pages 10-20");
  assert.equal(normalizeText("— lead\ntrail —\nx").text, "- lead\ntrail -\nx");
});
test("look-alikes, quotes, ellipsis, spaces, invisibles", () => {
  const r = normalizeText("a‑b − “q” it’s… x y​z");
  assert.equal(r.text, 'a-b - "q" it\'s... x yz');
  assert.deepEqual(r.flags, []);
});
test("bidi controls are removed and flagged", () => {
  const r = normalizeText("ab‮cd");
  assert.equal(r.text, "abcd");
  assert.deepEqual(r.flags, ["bidi-control"]);
});
test("exempt: front matter, code, inline code, quote blocks stay verbatim", () => {
  const t = "---\ntitle: a — b\n---\nout — in\n```\nx — y\n```\n`i — j` k — l\n> q — r\n";
  const r = normalizeText(t).text;
  assert.equal(r, "---\ntitle: a — b\n---\nout - in\n```\nx — y\n```\n`i — j` k - l\n> q — r\n");
  assert.equal(normalizeText(t, { keepExempt: false }).text.includes("—"), false);
});
test("idempotent, and NFC", () => {
  const once = normalizeText("é — x").text;
  assert.equal(once, "é - x");
  assert.equal(normalizeText(once).text, once);
});
test("a stray placeholder character makes the text pass through unchanged", () => {
  const t = "a — b ";
  assert.equal(normalizeText(t).text, t);
});
test("census counts without exemptions", () => {
  assert.deepEqual(census("a — b — c"), { dash: 2 });
});
test("names: portable and not", () => {
  assert.deepEqual(checkName("Notes.md"), []);
  assert.ok(checkName("a—b.md").length);
  assert.ok(checkName("CON.md").length && checkName("a:b").length && checkName("x.").length && checkName("é.md").length);
  assert.ok(checkName("x".repeat(201)).length);
});
test("collisions: case, Unicode form, look-alike", () => {
  const r = findNameProblems(["Notes.md", "notes.md", "café.md", "café.md", "a—b.md", "a - b.md", "solo.md"]);
  assert.equal(r.collisions.length, 3);
  assert.equal(foldKey("A—B"), foldKey("a - b"));
  assert.equal(clashingSibling("README.md", ["readme.md", "x.md"]), "readme.md");
  assert.equal(clashingSibling("readme.md", ["readme.md"]), null);
});
