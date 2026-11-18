import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { maintain, findConflicts, additionsMerge } from "../src/manager/maintenance.mjs";
import { initVault } from "../src/manager/manager.mjs";
import { commitAll } from "../src/manager/git.mjs";
import { splitDoc } from "../src/manager/fm.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "rec-"));
const CF = (rel) => rel.replace(/(\.[^.]+)?$/, (m) => `.sync-conflict-20261118-101530-ABCDEFG${m}`);
const old = (p) => { const t = new Date(Date.now() - 10 * 60_000); fs.utimesSync(p, t, t); };

// A vault with a git history; `base` is committed, then `current` and `other` diverge from it.
function scenario({ rel = "Notes/daily.md", base, current, other, commitBase = true }) {
  const root = tmp(), gd = tmp();
  initVault(root, gd);
  const abs = path.join(root, rel); fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (base !== undefined) { fs.writeFileSync(abs, base); if (commitBase) commitAll(root, gd, "base"); }
  fs.writeFileSync(abs, current);
  const cabs = path.join(root, CF(rel)); fs.writeFileSync(cabs, other);
  old(abs); old(cabs);
  return { root, gd, abs, cabs, rel };
}
const gitLog = (gd, root) => spawnSync("git", [`--git-dir=${gd}`, `--work-tree=${root}`, "log", "--format=%s"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
const logTail = (root) => fs.readFileSync(path.join(root, "Knowledge/log.md"), "utf8");
const question = (root) => { const f = fs.readdirSync(path.join(root, "Registry/Questions")).find((x) => x.startsWith("conflict-")); return f && splitDoc(fs.readFileSync(path.join(root, "Registry/Questions", f), "utf8")); };

test("identical copies (a sync race): the conflict copy is removed, the current file untouched, logged and audited", () => {
  const s = scenario({ base: "a\n", current: "same\ntext\n", other: "same\ntext\n" });
  const r = maintain({ vaultRoot: s.root, gitDir: s.gd, write: true });
  assert.equal(r.reconciled, 1); assert.equal(r.conflicts, 0);
  assert.equal(fs.existsSync(s.cabs), false);
  assert.equal(fs.readFileSync(s.abs, "utf8"), "same\ntext\n");
  assert.match(logTail(s.root), /reconcile Notes\/daily\.md via identical/);
  const q = question(s.root); assert.equal(q.data.status, "resolved"); assert.equal(q.data.resolution, "auto-identical");
});

test("Windows CRLF against Linux LF (or trailing spaces) is the same text", () => {
  const s = scenario({ base: "a\n", current: "line one\nline two\n", other: "line one  \r\nline two\r\n" });
  assert.equal(maintain({ vaultRoot: s.root, gitDir: s.gd, write: true }).reconciled, 1);
  assert.equal(fs.readFileSync(s.abs, "utf8"), "line one\nline two\n", "the current file is kept as it was");
});

test("both sides only ADDED lines (different places): merged to the union, snapshot first, logged, other version embedded in the audit note", () => {
  const s = scenario({ base: "alpha\nbeta\ngamma\n", current: "top-a\nalpha\nbeta\ngamma\n", other: "alpha\nbeta\ngamma\nbottom-b\n" });
  const r = maintain({ vaultRoot: s.root, gitDir: s.gd, write: true });
  assert.equal(r.reconciled, 1);
  assert.equal(fs.readFileSync(s.abs, "utf8"), "top-a\nalpha\nbeta\ngamma\nbottom-b\n");
  assert.equal(fs.existsSync(s.cabs), false);
  const msgs = gitLog(s.gd, s.root);
  assert.match(msgs[1], /snapshot before reconciling 1 sync conflict/);
  assert.match(msgs[0], /reconcile: 1 sync conflict\(s\) resolved automatically \(additions-merge\)/);
  const q = question(s.root); assert.equal(q.data.resolution, "auto-additions-merge");
  assert.match(q.body, /The other version, before the merge/); assert.match(q.body, /bottom-b/);
  assert.match(logTail(s.root), /via additions-merge/);
  // the snapshot really contains the pre-merge conflict copy
  const snap = spawnSync("git", [`--git-dir=${s.gd}`, `--work-tree=${s.root}`, "show", `HEAD~1:${CF(s.rel)}`], { encoding: "utf8" });
  assert.match(snap.stdout, /bottom-b/);
});

test("NOT confident -> flagged, nothing changed: a modified line, a deleted line, overlapping additions, frontmatter edits, no ancestor in history", () => {
  const cases = {
    modified: { base: "alpha\nbeta\n", current: "alpha\nBETA edited here\n", other: "alpha\nbeta\nextra\n" },
    deleted: { base: "alpha\nbeta\ngamma\n", current: "alpha\ngamma\n", other: "alpha\nbeta\ngamma\nmore\n" },
    overlapping: { base: "alpha\nbeta\n", current: "alpha\nbeta\nmine\n", other: "alpha\nbeta\ntheirs\n" },
    frontmatter: { base: "---\ntags: a\n---\nbody\n", current: "---\ntags: a, b\n---\nbody\nx\n", other: "---\ntags: a\n---\nbody\ny\n" },
    "no history": { base: undefined, current: "one\n", other: "two\n" },
  };
  for (const [name, c] of Object.entries(cases)) {
    const s = scenario(c);
    const before = fs.readFileSync(s.abs, "utf8");
    const r = maintain({ vaultRoot: s.root, gitDir: s.gd, write: true });
    assert.equal(r.reconciled, 0, name); assert.equal(r.added, 1, `${name}: flagged for a human`);
    assert.equal(fs.readFileSync(s.abs, "utf8"), before, `${name}: current file untouched`);
    assert.ok(fs.existsSync(s.cabs), `${name}: conflict copy kept`);
    assert.equal(question(s.root).data.status, "open", name);
  }
});

test("areas with a single owner only get the identical rule; anything else there is flagged", () => {
  for (const rel of ["Knowledge/Topics/Scan.md", "Originals/2026/11/abcd1234-x/meta.md", "Journal/Transcripts/2026/11/18/w.md"]) {
    const diff = scenario({ rel, base: "alpha\nbeta\n", current: "top\nalpha\nbeta\n", other: "alpha\nbeta\nbottom\n" });
    const r = maintain({ vaultRoot: diff.root, gitDir: diff.gd, write: true });
    assert.equal(r.reconciled, 0, rel); assert.equal(r.added, 1, rel);
    const same = scenario({ rel, base: "alpha\n", current: "x\n", other: "x\n" });
    assert.equal(maintain({ vaultRoot: same.root, gitDir: same.gd, write: true }).reconciled, 1, `${rel}: identical is safe everywhere`);
  }
});

test("files changed in the last minute are left alone this pass (neither resolved nor flagged); binary files only when byte-identical", () => {
  const s = scenario({ base: "a\n", current: "x\n", other: "x\n" });
  const t = new Date(); fs.utimesSync(s.cabs, t, t);                       // the conflict copy was just written
  const r = maintain({ vaultRoot: s.root, gitDir: s.gd, write: true });
  assert.deepEqual([r.reconciled, r.added], [0, 0]); assert.ok(fs.existsSync(s.cabs));
  const bin = scenario({ rel: "Attachments/pic.png", base: undefined, current: "PNGDATA1", other: "PNGDATA2" });
  assert.equal(maintain({ vaultRoot: bin.root, gitDir: bin.gd, write: true }).added, 1);
  const bin2 = scenario({ rel: "Attachments/pic.png", base: undefined, current: "PNGDATA", other: "PNGDATA" });
  assert.equal(maintain({ vaultRoot: bin2.root, gitDir: bin2.gd, write: true }).reconciled, 1);
});

test("modes: off flags everything; identical resolves only identical copies; paused never writes", () => {
  const mk = () => scenario({ base: "alpha\nbeta\n", current: "top\nalpha\nbeta\n", other: "alpha\nbeta\nbottom\n" });
  const off = mk(); assert.equal(maintain({ vaultRoot: off.root, gitDir: off.gd, write: true, mode: "off" }).reconciled, 0);
  const ident = mk(); assert.equal(maintain({ vaultRoot: ident.root, gitDir: ident.gd, write: true, mode: "identical" }).reconciled, 0);
  const paused = mk(); const r = maintain({ vaultRoot: paused.root, gitDir: paused.gd, write: false });
  assert.deepEqual([r.conflicts, r.reconciled, r.added], [1, 0, 0]); assert.ok(fs.existsSync(paused.cabs));
});

test("additionsMerge: a base equal to one side is never used (it would silently pick the other side)", () => {
  const m = additionsMerge({ current: "a\nb\n", other: "a\nb\nc\n", versions: [{ commit: "x", text: "a\nb\n" }] });
  assert.equal(m.ok, false);
});
