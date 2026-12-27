// Live transcripts: searchable and citable until the digest seals them into the archive.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendMessage, parseTranscript } from "../src/transcript.mjs";
import { runNightly, writerDays } from "../src/digest.mjs";
import { validateBriefing } from "../src/briefing/validate.mjs";
import { Vault } from "../src/vault.mjs";
import { ignoreFor, renderQmdConfig, syncStableTranscripts } from "../src/search/service.mjs";
import { currentMap } from "../src/vault-map.mjs";
import { listAll } from "../src/manager/move.mjs";
import { walk } from "../src/lint.mjs";

const map = currentMap();
const LIVE = "Journal/Live/2026/11/10/w/c.md", ARCHIVE = "Journal/Transcripts/2026/11/10/w/c.md";
const msg = (body, time = "10:00:00") => ({ instance: "w", conversation: "c", from: "David", ts: `2026-11-10T${time}+00:00`, body });
const mk = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "live-")); fs.writeFileSync(path.join(root, ".stignore"), "(?d)DIGEST-ON-THIS-MACHINE.txt\n"); return root; };
const has = (root, rel) => fs.existsSync(path.join(root, rel));
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
const open = (ok, ref = 1) => async ({ factory }) => {
  const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) });
  return { session: { prompt: async () => { if (ok) await tools.submit_digest.execute("i", { sections: [{ title: "Facts", items: [{ text: "The gate code is heron.", refs: [ref] }] }] }); } }, dispose() {} };
};
const night = (root, ok = true, ledger = {}, ref = 1) => runNightly({ root, writers: ["w"], ledger, today: "2026-11-11", open: open(ok, ref), backoffMs: [] });

test("messages are written to the live folder and can be cited from there", () => {
  const root = mk(), r = appendMessage(root, msg("The gate code is heron."));
  assert.equal(r.path, LIVE);
  const v = validateBriefing({ primary: { paragraph: `The gate code is heron. (CERTAIN) [[${LIVE.slice(0, -3)}#^${r.id}]]` } }, { vault: new Vault(root) });
  assert.deepEqual(v.errors, []);
});

test("sealing moves the day first, so the digest cites the archive", async () => {
  const root = mk(); appendMessage(root, msg("The gate code is heron."));
  assert.equal((await night(root)).written, 1);
  assert.ok(!has(root, LIVE) && has(root, ARCHIVE));
  const digest = read(root, `${map.daily}/2026/11/10/w.md`);
  assert.match(digest, /\[\[Journal\/Transcripts\/2026\/11\/10\/w\/c#\^/);
  assert.doesNotMatch(digest, /Journal\/Live/);
  assert.deepEqual(fs.readdirSync(path.dirname(path.join(root, LIVE))), ["DIGEST-ON-THIS-MACHINE.txt"], "nothing left aside");
});

test("a failed digest leaves the day live and searchable", async () => {
  const root = mk(); appendMessage(root, msg("The gate code is heron."));
  const before = read(root, LIVE);
  assert.equal((await night(root, false)).failed, 1);
  assert.equal(read(root, LIVE), before);
  assert.ok(!has(root, ARCHIVE));
});

test("a replay after sealing is a duplicate; a late message is merged into the archive, once", async () => {
  const root = mk(), ledger = {}; const first = appendMessage(root, msg("The gate code is heron."));
  await night(root, true, ledger);
  const again = appendMessage(root, msg("The gate code is heron."));
  assert.deepEqual([again.status, again.path, again.id], ["duplicate", ARCHIVE, first.id]);
  assert.ok(!has(root, LIVE));
  const late = appendMessage(root, msg("And the shed key is under the pot."));
  assert.equal(late.path, LIVE);
  assert.notEqual(late.id, first.id, "the same second: ids stay unique across live and archive");
  assert.deepEqual(writerDays(root, ["w"]).days[0].live, [LIVE]);
  const second = await night(root, true, ledger, 2); // late arrivals are numbered after the digested blocks
  assert.equal(second.appended, 1, JSON.stringify(second));
  assert.deepEqual(parseTranscript(read(root, ARCHIVE)).blocks.map((b) => b.id), [first.id, late.id]);
  assert.ok(!has(root, LIVE));
});

test("today is never sealed", async () => {
  const root = mk(); appendMessage(root, { ...msg("x"), ts: "2026-11-11T09:00:00+00:00" });
  assert.equal((await night(root)).written, 0);
  assert.ok(has(root, "Journal/Live/2026/11/11/w/c.md"));
});

test("live files are indexed from a mirror, after a quiet spell; the archive is not", () => {
  const root = mk(), mirror = mk(); appendMessage(root, msg("The gate code is heron."));
  assert.ok(ignoreFor(map).includes("Journal/Live/**") && ignoreFor(map).includes("Journal/Transcripts/**"));
  assert.match(renderQmdConfig({ vaultRoot: root, spaceId: "s", gatewayPort: 1, liveMirror: mirror }), /  live:\n    path: /);
  const sync = (now) => syncStableTranscripts({ vaultRoot: root, mirror, rel: "Journal/Live/", quietMs: 300_000, now });
  assert.equal(sync(Date.now()).waiting, 1);
  assert.equal(sync(Date.now() + 600_000).copied, 1);
  fs.rmSync(path.join(root, LIVE));
  assert.equal(sync(Date.now() + 700_000).removed, 1);
});

test("thread files are invisible: not indexed, searched, read or cited", () => {
  const root = mk(), rel = "Journal/Threads/w/c/summary.md";
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), "## Summary\n\nThe gate code is heron. ^s1\n");
  const vault = new Vault(root);
  assert.ok(ignoreFor(map).includes("Journal/Threads/**"));
  assert.deepEqual(vault.search("heron gate"), []);
  assert.equal(vault.readLink(`[[${rel.slice(0, -3)}]]`).ok, false);
  assert.ok(!listAll(root).files.includes(rel) && !walk(root).files.includes(rel));
});
