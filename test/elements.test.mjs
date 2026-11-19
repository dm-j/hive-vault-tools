import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBlock, findSection, findRange, listIds, splitQuote } from "../src/elements.mjs";
import { normalizeWikiPath } from "../src/wikipath.mjs";
import { Vault } from "../src/vault.mjs";

const L = (s) => s.split("\n");

test("a paragraph by trailing id, and by an id on its own line", () => {
  const a = findBlock(L("# T\n\nfirst line\nsecond line ^p1\n\nother"), "p1");
  assert.deepEqual([a.start, a.end, a.idLine, a.kind, a.text], [2, 3, 3, "paragraph", "first line\nsecond line"]);
  const b = findBlock(L("para one\nstill one\n\n^p2\n\nnext"), "p2");
  assert.deepEqual([b.start, b.end, b.idLine, b.text], [0, 1, 3, "para one\nstill one"]);
  assert.equal(findBlock(L("x\n\n^orphan"), "nope"), null);
  assert.equal(findBlock(L("^alone"), "alone").kind, "empty");
});
test("a heading line is just that line; a paragraph straight under a heading does not swallow it", () => {
  assert.deepEqual(findBlock(L("## Title ^h\nbody"), "h").text, "## Title");
  const f = findBlock(L("## Appointments\nFollow-up scan. ^a1"), "a1");
  assert.deepEqual([f.start, f.end, f.text], [1, 1, "Follow-up scan."]);
});
test("list items: the item and every nested child, not the siblings", () => {
  const t = "- one\n- two ^two\n  - two-a\n  - two-b\n    - deep\n\n  - two-c after a blank\n- three\n";
  const f = findBlock(L(t), "two");
  assert.deepEqual([f.start, f.end, f.kind], [1, 6, "list-item"]);
  assert.equal(f.text, "- two\n  - two-a\n  - two-b\n    - deep\n\n  - two-c after a blank");
  const n = findBlock(L("- a\n  - nested ^n\n  - sibling\n- b"), "n");
  assert.deepEqual([n.start, n.end, n.text], [1, 1, "  - nested"]);
  const whole = findBlock(L("- a\n- b\n\n^list"), "list");
  assert.deepEqual([whole.start, whole.end, whole.kind], [0, 1, "list"]);
});
test("a quote block: by id after it, or on its last line", () => {
  const q = "intro\n\n> **A - ts**\n> body\n\n^msg\n\nafter";
  const a = findBlock(L(q), "msg");
  assert.deepEqual([a.start, a.end, a.kind, a.text], [2, 3, "quote", "> **A - ts**\n> body"]);
  const b = findBlock(L("> one\n> two ^q"), "q");
  assert.deepEqual([b.start, b.end, b.kind, b.text], [0, 1, "quote", "> one\n> two"]);
});
test("nested ids: an inner block inside an id'd quote that holds a whole other document", () => {
  const doc = [
    "# Outer", "", "> ---", "> title: Inner doc", "> ---", ">", "> # Inner heading", ">", "> - item one ^inner-item", ">   - child", "> - item two", ">",
    "> a quoted paragraph", "> over two lines ^inner-para", ">", "> > a quote in the quote ^deepest", "", "^outer", "", "after",
  ];
  const outer = findBlock(doc, "outer");
  assert.deepEqual([outer.start, outer.end, outer.kind], [2, 15, "quote"]);
  assert.ok(outer.text.includes("^inner-item") && outer.text.includes("^deepest"));          // the outer keeps what it contains
  const item = findBlock(doc, "inner-item");
  assert.deepEqual([item.start, item.end, item.kind, item.text], [8, 9, "list-item", "> - item one\n>   - child"]);
  const para = findBlock(doc, "inner-para");
  assert.deepEqual([para.start, para.end, para.text], [12, 13, "> a quoted paragraph\n> over two lines"]);
  const deep = findBlock(doc, "deepest");
  assert.deepEqual([deep.start, deep.end, deep.text], [15, 15, "> > a quote in the quote"]);
  assert.deepEqual(listIds(doc).map((x) => x.id), ["inner-item", "inner-para", "deepest", "outer"]);
});
test("a standalone id inside a quote labels the quoted paragraph above it, not the whole quote", () => {
  const f = findBlock(L("> first\n> second\n>\n> third\n> ^t\n>\n> fourth"), "t");
  assert.deepEqual([f.start, f.end, f.text], [3, 3, "> third"]);
});
test("duplicates: first wins and is counted", () => {
  const f = findBlock(L("a ^x\n\nb ^x"), "x");
  assert.deepEqual([f.start, f.count], [0, 2]);
});
test("sections and ranges", () => {
  const s = findSection(L("# A\nx\n## B ^bid\ny\n### C\nz\n## D\nw"), "B");
  assert.deepEqual([s.start, s.end], [2, 5]);
  assert.equal(findSection(L("> # Quoted\n# Real"), "Quoted"), null);
  const r = findRange(L("a\nb\nc\n"), 2, 3);
  assert.deepEqual([r.start, r.end, r.text, r.clamped], [1, 2, "b\nc", false]);
  assert.equal(findRange(L("a\nb\n"), 3), null);
  assert.equal(findRange(L("a\nb\n"), 2, 9).clamped, true);
  assert.deepEqual(splitQuote("> > x"), { depth: 2, content: "x" });
});
test("wiki paths: line ranges and heading-then-block anchors normalise", () => {
  assert.equal(normalizeWikiPath("[[Note#L10-L20]]").canonical, "[[Note#L10-L20]]");
  assert.equal(normalizeWikiPath("/Note.md#L7").canonical, "[[Note#L7]]");
  assert.equal(normalizeWikiPath("[x](Note.md#l3-9)").canonical, "[[Note#L3-L9]]");
  assert.deepEqual(normalizeWikiPath("Note#L3-L9").lines, { start: 3, end: 9 });
  assert.equal(normalizeWikiPath("Note#Heading#^blk").canonical, "[[Note#^blk]]");
  assert.equal(normalizeWikiPath("Note#L9-L3").ok, false);
  assert.equal(normalizeWikiPath("Note#L0").ok, false);
});
test("readLink reports absolute lines (front matter counted) for notes, sections, blocks and ranges", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "el-"));
  const text = "---\ntitle: T\n---\n# Head\n\n- a\n- b ^bee\n  - c\n\n## Sec\nlast\n";
  fs.writeFileSync(path.join(d, "T.md"), text);
  const v = new Vault(d);
  const b = v.readLink("[[T#^bee]]");
  assert.deepEqual([b.kind, b.blockKind, b.startLine, b.endLine, b.idLine, b.text], ["block", "list-item", 7, 8, 7, "- b\n  - c"]);
  const s = v.readLink("[[T#Sec]]");
  assert.deepEqual([s.kind, s.startLine, s.endLine], ["section", 10, 11]);
  const r = v.readLink("[[T#L6-L7]]");
  assert.deepEqual([r.kind, r.startLine, r.endLine, r.text], ["lines", 6, 7, "- a\n- b ^bee"]);
  assert.equal(v.readLink("[[T#L1]]").text, "---");
  const n = v.readLink("[[T]]");
  assert.deepEqual([n.startLine, n.endLine], [4, 11]);
  assert.equal(v.readLink("[[T#L99]]").ok, false);
  assert.ok(v.readLink("[[T#L9-L99]]").notes.some((x) => x.includes("ends at line 11")));
});
