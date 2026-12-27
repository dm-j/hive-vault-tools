// Only the machine holding a folder's marker digests it (the vault is synced between machines; the marker is not).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendMessage } from "../src/transcript.mjs";
import { MARKER, ignoreProblem } from "../src/claim.mjs";
import { runNightly, writerDays, claimAll, ownedWriters } from "../src/digest.mjs";

const LIVE = "Journal/Live/2026/11/10/w", ARCHIVE = "Journal/Transcripts/2026/11/10/w";
const mk = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "claim-")); fs.writeFileSync(path.join(root, ".stignore"), "(?d)DIGEST-ON-THIS-MACHINE.txt\n"); return root; };
const say = (root, body = "The gate code is heron.") => appendMessage(root, { instance: "w", conversation: "c", from: "David", ts: "2026-11-10T10:00:00+00:00", body });
const marked = (root, dir) => fs.existsSync(path.join(root, dir, MARKER));
const never = async () => { throw new Error("no model may be woken"); };
const open = async ({ factory }) => {
  const reg = {}; factory({ registerTool: (t) => (reg[t.name] = t) });
  return { dispose() {}, session: { prompt: async () => { await reg.submit_digest.execute("i", { sections: [{ title: "Facts", items: [{ text: "The gate code is heron.", refs: [1] }] }] }); } } };
};
const night = (root, o = open) => runNightly({ root, writers: ["w"], ledger: {}, today: "2026-11-11", open: o, backoffMs: [] });

test("the machine that writes a transcript claims its folder, and the archive folder when it seals", async () => {
  const root = mk(); say(root);
  assert.ok(marked(root, LIVE));
  assert.match(fs.readFileSync(path.join(root, LIVE, MARKER), "utf8"), new RegExp(`\\(\\?d\\)${MARKER}`));
  assert.equal((await night(root)).written, 1);
  assert.ok(marked(root, ARCHIVE));
});

test("a synced folder without the marker is not digested, moved or rolled up, and is reported", async () => {
  const root = mk(); say(root); fs.rmSync(path.join(root, LIVE, MARKER)); // as it arrives from another machine
  const r = await night(root, never);
  assert.deepEqual([r.written, r.failed, r.unclaimed], [0, 0, 1]);
  assert.ok(fs.existsSync(path.join(root, LIVE, "c.md")) && !fs.existsSync(path.join(root, ARCHIVE)));
  assert.deepEqual(ownedWriters(root, ["w"]), []);
  say(root, "Another message."); // writing into an existing folder does not claim it
  assert.ok(!marked(root, LIVE));
});

test("claimAll takes on folders that exist already, once", async () => {
  const root = mk(), dir = path.join(root, ARCHIVE); say(root);
  fs.mkdirSync(path.dirname(dir), { recursive: true }); fs.renameSync(path.join(root, LIVE), dir); fs.rmSync(path.join(dir, MARKER));
  assert.equal(writerDays(root, ["w"]).days.length, 0);
  assert.deepEqual(claimAll(root, ["w"]).folders, [ARCHIVE]);
  assert.equal(claimAll(root, ["w"]).claimed, 0);
  assert.deepEqual(claimAll(root, ["someone-else"]).claimed, 0);
  assert.equal((await night(root)).written, 1);
});

const ignore = (root, text) => fs.writeFileSync(path.join(root, ".stignore"), text);
const questions = (root) => (fs.existsSync(path.join(root, "Registry/Questions")) ? fs.readdirSync(path.join(root, "Registry/Questions")) : []);

test("without the ignore line nothing is claimed, digested or moved, and the vault says why", async () => {
  const root = mk(); say(root);                       // claimed while the line was there
  ignore(root, "*.tmp\n");
  const r = await night(root, never);
  assert.match(r.blocked, /\.stignore/);
  assert.match(r.blocked, /\(\?d\)DIGEST-ON-THIS-MACHINE\.txt/);
  assert.ok(fs.existsSync(path.join(root, LIVE, "c.md")) && !fs.existsSync(path.join(root, ARCHIVE)));
  assert.deepEqual(ownedWriters(root, ["w"]), []);
  assert.equal(claimAll(root, ["w"]).claimed, 0);
  const [note] = questions(root);
  assert.match(fs.readFileSync(path.join(root, "Registry/Questions", note), "utf8"), /status: open[\s\S]*Digests are stopped/);
  ignore(root, "(?d)DIGEST-ON-THIS-MACHINE.txt\n");
  assert.equal((await night(root)).written, 1);
  assert.deepEqual(questions(root), [], "the note goes once it is fixed");
});

test("a new folder is not marked on a machine that would sync the marker; the transcript is still written", () => {
  const root = mk(); ignore(root, "");
  assert.equal(say(root).status, "appended");
  assert.ok(!marked(root, LIVE));
});

test("which ignore files count", () => {
  const root = mk();
  for (const [text, safe] of [
    ["DIGEST-ON-THIS-MACHINE.txt", true], ["// note\n(?i)(?d)DIGEST-ON-THIS-MACHINE.txt", true], ["#include shared.ignore", true],
    ["!*.txt\n(?d)DIGEST-ON-THIS-MACHINE.txt", false], ["/DIGEST-ON-THIS-MACHINE.txt", false], ["// (?d)DIGEST-ON-THIS-MACHINE.txt", false],
  ]) {
    fs.writeFileSync(path.join(root, "shared.ignore"), "DIGEST-ON-THIS-MACHINE.txt\n"); ignore(root, text + "\n");
    assert.equal(ignoreProblem(root) === null, safe, text);
  }
});
