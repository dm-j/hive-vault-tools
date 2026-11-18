import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Vault } from "../src/vault.mjs";
import { Stage, checkPagePath } from "../src/manager/stage.mjs";
import { registerOriginal } from "../src/manager/ingest.mjs";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stg-"));
  const p = path.join(root, "00-Inbox", "w", "note.md");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "Dr Chen moved the scan to 4 December.\n\nParking at Elm Street.\n");
  const reg = registerOriginal(root, p);
  fs.mkdirSync(path.join(root, "Knowledge/Entities/People"), { recursive: true });
  const vault = new Vault(root);
  const stage = new Stage(vault, { sourceDir: reg.dir, sourceId: reg.id, today: "2026-11-17" });
  return { root, vault, stage, reg, cite: (n) => `[[${reg.dir}/meta#^p${n}]]` };
}

test("path rules", () => {
  assert.equal(checkPagePath("Knowledge/Topics/A.md"), null);
  for (const bad of ["Knowledge/log.md", "Knowledge/SCHEMA.md", "Originals/x.md", "Knowledge/../x.md", "Knowledge/A:B.md", "Knowledge/_Archive/a.md", "Knowledge/a.txt", "Knowledge/.hid.md"])
    assert.notEqual(checkPagePath(bad), null, bad);
});

test("create + validate + apply; provenance and ids are set by code", () => {
  const { root, vault, stage, reg, cite } = setup();
  stage.create({ path: "Knowledge/Entities/People/Dr Chen.md", kind: "entity", title: "Dr Chen", aliases: ["Sarah Chen"],
    body: `# Dr Chen\n\nMoved the scan to 4 December. ${cite(1)}\n` });
  assert.deepEqual(stage.validate().errors, []);
  const files = stage.apply();
  assert.deepEqual(files, ["Knowledge/Entities/People/Dr Chen.md"]);
  const text = fs.readFileSync(path.join(root, files[0]), "utf8");
  assert.match(text, /^---\nid: ent-[0-9a-f]{8}\nkind: entity\ntitle: Dr Chen\naliases:\n  - Sarah Chen\nstatus: active\nlast_verified: 2026-11-17\nsources:\n  - sha256:/);
  assert.equal(new Vault(root).readLink("[[Sarah Chen]]").ok, true);
  assert.ok(text.includes(reg.id));
});

test("validation rejects uncited statements, unresolved links, secrets, and missing source citation", () => {
  const { stage, cite } = setup();
  stage.create({ path: "Knowledge/Topics/T.md", kind: "topic", title: "T", body: `Cited. ${cite(1)}\n\nNo citation here.\n\nSee [[Nowhere]] ${cite(2)}\n\npassword: hunter2hunter2 ${cite(2)}\n` });
  const t = stage.validate().errors.join("\n");
  assert.match(t, /no citation/);
  assert.match(t, /\[\[Nowhere\]\] does not resolve/);
  assert.match(t, /credential/);
  const s2 = setup().stage;
  s2.create({ path: "Knowledge/Topics/U.md", kind: "topic", title: "U", body: "Uncited.\n" });
  assert.match(s2.validate().errors.join("\n"), /no staged statement cites the source/);
});

test("duplicate titles/aliases are refused; update edits the body and merges sources", () => {
  const { stage, cite, root } = setup();
  stage.create({ path: "Knowledge/Entities/People/Dr Chen.md", kind: "entity", title: "Dr Chen", body: `Fact one. ${cite(1)}\n` });
  stage.apply();
  const vault2 = new Vault(root);
  const st2 = new Stage(vault2, { sourceDir: "Originals/2026/11/zz-other", sourceId: "sha256:other", today: "2026-11-18" });
  assert.throws(() => st2.create({ path: "Knowledge/Topics/Dr Chen.md", kind: "topic", title: "Dr Chen", body: "x" }), /already exists/);
  assert.throws(() => st2.update({ path: "Knowledge/Entities/People/Dr Chen.md", old: "nope", new: "x" }), /not found/);
  st2.update({ path: "Knowledge/Entities/People/Dr Chen.md", old: "Fact one.", new: "Fact one, revised.", add_aliases: ["Sarah"] });
  const t = vault2.overlay.get("Knowledge/Entities/People/Dr Chen.md");
  assert.match(t, /sources:\n  - sha256:[0-9a-f]+\n  - sha256:other/);
  assert.match(t, /aliases:\n  - Sarah/);
  assert.match(t, /last_verified: 2026-11-18/);
});

test("unchanged lines are not re-validated; discard leaves disk untouched", () => {
  const { stage, cite, root, vault } = setup();
  stage.create({ path: "Knowledge/Topics/Old.md", kind: "topic", title: "Old", body: `Cited. ${cite(1)}\n` });
  stage.apply();
  fs.appendFileSync(path.join(root, "Knowledge/Topics/Old.md"), "\nLegacy uncited line.\n");
  const st2 = new Stage(new Vault(root), { sourceDir: stage.sourceDir, sourceId: stage.sourceId });
  st2.update({ path: "Knowledge/Topics/Old.md", old: "", new: `Added. ${cite(2)}` });
  assert.deepEqual(st2.validate().errors, []); // the legacy line pre-exists; only added lines are checked
  const before = fs.readFileSync(path.join(root, "Knowledge/Topics/Old.md"), "utf8");
  st2.discard();
  assert.equal(fs.readFileSync(path.join(root, "Knowledge/Topics/Old.md"), "utf8"), before);
});

test("empty stage needs allowEmpty", () => {
  const { stage } = setup();
  assert.equal(stage.validate().ok, false);
  assert.equal(stage.validate({ allowEmpty: true }).ok, true);
});

test("appending does not leave runs of blank lines", () => {
  const { stage, cite, vault } = setup();
  stage.create({ path: "Knowledge/Topics/Tidy.md", kind: "topic", title: "Tidy", body: `One. ${cite(1)}\n\n\n\nTwo. ${cite(2)}\n` });
  assert.doesNotMatch(vault.overlay.get("Knowledge/Topics/Tidy.md"), /\n{3,}/);
});

test("names must be valid on Windows too: reserved names, trailing dot/space, long paths, case-only clashes", () => {
  for (const bad of ["Knowledge/Topics/CON.md", "Knowledge/Topics/nul.txt.md", "Knowledge/Topics/COM1.md", "Knowledge/Topics/Lpt9.md",
                     "Knowledge/Trailing./A.md", "Knowledge/Trailing /A.md", "Knowledge/" + "x/".repeat(110) + "A.md"])
    assert.notEqual(checkPagePath(bad), null, bad);
  for (const ok of ["Knowledge/Topics/Console.md", "Knowledge/Topics/Aux Cable.md", "Knowledge/Topics/Com port.md", "Knowledge/Topics/Trailing .md"]) assert.equal(checkPagePath(ok), null, ok);
});

test("a page whose name differs only by letter case from an existing one is refused", () => {
  const { stage, cite, root } = setup();
  stage.create({ path: "Knowledge/Topics/Dr Chen.md", kind: "topic", title: "Dr Chen", body: `Fact. ${cite(1)}\n` });
  stage.apply();
  const st2 = new Stage(new Vault(root), { sourceDir: stage.sourceDir, sourceId: stage.sourceId });
  assert.throws(() => st2.create({ path: "Knowledge/Topics/dr chen.md", kind: "topic", title: "dr chen", body: "x" }), /differs only by letter case/);
});
