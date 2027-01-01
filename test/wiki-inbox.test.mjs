import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tick, rankOf, pendingOriginals } from "../src/wiki-inbox.mjs";
import { mergeNote, resolveConflicts, findConflicts } from "../src/conflicts.mjs";
import { parseClaims, renderClaim } from "../src/claims.mjs";
import { sweepInbox } from "../src/manager/manager.mjs";
import { currentMap } from "../src/vault-map.mjs";

const map = currentMap();
const mk = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wiki-")));
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  return { root, put, read: (rel) => fs.readFileSync(path.join(root, rel), "utf8"), has: (rel) => fs.existsSync(path.join(root, rel)) };
};
const model = async ({ tools, factory }) => {
  const t = {}; factory({ registerTool: (x) => (t[x.name] = x) });
  const answer = tools[0] === "submit_entities" ? { entities: [{ name: "Grace Davis", kind: "People", refs: [1] }] } : { claims: [{ text: "Grace Davis moved to Austin.", refs: [1] }] };
  return { session: { prompt: async () => { await t[tools[0]].execute("i", answer); } }, dispose() {} };
};
const MIN = 60e3;
const run = (root, extra = {}) => tick({ root, me: "b", debounceMs: 10 * MIN, hour: 12, today: "2027-01-01", open: model, ...extra });
const later = (min) => new Date(Date.now() + min * MIN);
const claim = (id, text, extra = {}) => ({ id, said: "2026-08-01", text, source: "[[d#^001]]", filed: "Sam", as: "Sam", ...extra });
const page = (...claims) => "---\nkind: entity\n---\n\n# Sam\n\n" + claims.map((c) => renderClaim(c)).join("\n");
const SAM = `${map.entities}/People/Sam/Sam.md`, COPY = `${map.entities}/People/Sam/Sam.sync-conflict-20260801-120000-ABCDEFG.md`;

test("inbox: nothing moves until the drop is quiet, then it is kept as an original and reaches the wiki", async () => {
  const { root, put, read, has } = mk();
  put(`${map.inbox}/b/letter.md`, "Grace Davis moved to Austin.\n");
  assert.equal((await run(root)).taken, 0);
  assert.equal(sweepInbox(root).length, 0);                       // the manager leaves a marked folder alone
  const r = await run(root, { now: later(11) });
  assert.deepEqual([r.taken, r.digested, r.failed], [1, 1, 0]);
  assert.equal(has(`${map.inbox}/b/letter.md`), false);
  assert.equal(has(`${map.inbox}/b/working/letter.md`), false);
  assert.equal(pendingOriginals(root, "b").length, 0);
  const [c] = parseClaims(read(`${map.entities}/People/Grace Davis/Grace Davis.md`));
  assert.match(c.source, /\/meta#\^p1\]\]$/);
});

test("inbox: a failed digest stays pending and is tried again later; another instance's folder is not touched", async () => {
  const { root, put, has } = mk();
  put(`${map.inbox}/b/letter.md`, "Grace Davis moved to Austin.\n");
  put(`${map.inbox}/a/theirs.md`, "not mine\n");
  const down = async () => { throw new Error("ECONNREFUSED"); };
  const state = {};
  assert.equal((await run(root, { now: later(11), open: down, state })).failed, 1);
  assert.equal(pendingOriginals(root, "b").length, 1);
  assert.equal((await run(root, { now: later(12), state })).digested, 0);
  assert.equal((await run(root, { now: later(60), state })).digested, 1);
  assert.equal(has(`${map.inbox}/a/theirs.md`), true);
});

test("merge: both additions are kept, superseded wins, and the result is the same every time", () => {
  const ours = page(claim("c-0000000001", "one"), claim("c-0000000002", "two"));
  const theirs = "---\nkind: entity\n---\n\n# Sam\n\nMy note.\n\n" + renderClaim(claim("c-0000000001", "one"), "[[Sam#^c-0000000003]]") + "\n" + renderClaim(claim("c-0000000003", "three"));
  const out = mergeNote(ours, theirs);
  assert.deepEqual(parseClaims(out).map((c) => [c.id.at(-1), c.superseded]), [["1", true], ["2", false], ["3", false]]);
  assert.match(out, /## Conflicting text \(check\)\n\nMy note\./);
  assert.equal(mergeNote(ours, theirs), out);
  assert.equal(mergeNote(out, theirs), out);
});

test("merge: a claim moved on one side does not come back", () => {
  const { root, put, read } = mk();
  const moved = claim("c-0000000001", "has a boat");
  put(SAM, page(claim("c-0000000002", "two")));
  put(COPY, page(moved, claim("c-0000000002", "two")));                       // the other side had not seen the move
  put(`${map.entities}/People/Chen/Chen.md`, page({ ...moved, filed: "Chen" }).replace("# Sam", "# Chen"));
  assert.equal(resolveConflicts(root, findConflicts(root), { backupDir: path.join(root, ".backups") }), 1);
  assert.deepEqual(parseClaims(read(SAM)).map((c) => c.text), ["two"]);
  assert.equal(parseClaims(read(`${map.entities}/People/Chen/Chen.md`)).length, 1);
  assert.equal(findConflicts(root).length, 0);
});

test("order: the n-th instance waits n debounces, and a conflict someone else merged cancels the wait", async () => {
  const { root, put, has } = mk();
  put(`${map.inbox}/a/.instance`, "a\n");
  put(SAM, page(claim("c-0000000001", "one")));
  put(COPY, page(claim("c-0000000002", "two")));
  assert.equal(rankOf(root, "b"), 2);
  const state = {}, t0 = new Date();
  assert.equal((await run(root, { state, now: t0 })).merged, 0);
  assert.equal(has(`${map.inbox}/b/.instance`), true);
  assert.equal((await run(root, { state, now: new Date(+t0 + 19 * MIN) })).merged, 0);
  assert.equal((await run(root, { state, now: new Date(+t0 + 20 * MIN) })).merged, 1);
  put(COPY, page(claim("c-0000000003", "three")));
  await run(root, { state, now: t0 });
  fs.rmSync(path.join(root, COPY));
  await run(root, { state, now: later(60) });
  assert.deepEqual(state.conflicts, {});
});

test("overnight: an idle instance folder goes; one with something waiting stays", async () => {
  const { root, put, has } = mk();
  put(`${map.inbox}/b/.instance`, "b\n");
  put(`${map.inbox}/b/half.tmp`, "x");
  assert.equal((await run(root, { hour: 3, state: {} })).cleaned, false);
  fs.rmSync(path.join(root, `${map.inbox}/b/half.tmp`));
  assert.equal((await run(root, { hour: 12, state: {} })).cleaned, false);
  assert.equal((await run(root, { hour: 3, state: {} })).cleaned, true);
  assert.equal(has(`${map.inbox}/b`), false);
});

test("a note's confidence and source reach the claim, and a doubted claim replaces nothing", async () => {
  const { root, put, read } = mk();
  put(`${map.entities}/People/Grace Davis/Grace Davis.md`, "# Grace Davis\n\n" + renderClaim(claim("c-00000000aa", "Grace Davis lives in Boston.", { filed: "Grace Davis", as: "Grace Davis" })));
  put(`${map.inbox}/b/note.md`, "---\nconfidence: doubtful\nsource: overheard\n---\n\nGrace Davis moved to Austin.\n");
  const seen = [];
  const doubting = async (o) => {
    const t = {}; o.factory({ registerTool: (x) => (t[x.name] = x) });
    const answer = o.tools[0] === "submit_entities" ? { entities: [{ name: "Grace Davis", kind: "People", refs: [1] }] } : { claims: [{ text: "Grace Davis may have moved to Austin.", refs: [1], replaces: ["c-00000000aa"] }] };
    return { session: { prompt: async (m) => { seen.push(m); await t[o.tools[0]].execute("i", answer); } }, dispose() {} };
  };
  await run(root, { now: later(11), open: doubting });
  const claims = parseClaims(read(`${map.entities}/People/Grace Davis/Grace Davis.md`));
  assert.equal(claims.length, 2);
  assert.equal(claims.find((c) => c.confidence)?.confidence, "doubtful");
  assert.match(seen.at(-1), /source as "overheard"/);
});

test("a dropped image is described first, then reaches the wiki; the image itself is kept", async () => {
  const { root, put, read } = mk();
  put(`${map.inbox}/b/photo.png`, "not really a png");
  let got;
  const seeing = async (o) => {
    if (o.tools[0] !== "submit_text") return model(o);
    const t = {}; o.factory({ registerTool: (x) => (t[x.name] = x) });
    return { session: { prompt: async (m, opts) => { got = [o.images, opts.images[0].mimeType]; await t.submit_text.execute("i", { text: "A sign reading Grace Davis." }); } }, dispose() {} };
  };
  const r = await run(root, { now: later(11), open: seeing });
  assert.deepEqual([r.digested, r.failed, got], [1, 0, [true, "image/png"]]);
  const [c] = parseClaims(read(`${map.entities}/People/Grace Davis/Grace Davis.md`));
  assert.match(read(c.source.slice(2, c.source.indexOf("#")) + ".md"), /A sign reading Grace Davis\. \^p1/);
});

test("detection: a sidecar lists the objects, the text is citable, and an absent detector only delays", async () => {
  const { root, put, read, has } = mk();
  put(`${map.inbox}/b/yard.jpg`, "bytes");
  const vision = async (o) => {
    if (o.tools[0] !== "submit_text") return model(o);
    const t = {}; o.factory({ registerTool: (x) => (t[x.name] = x) });
    return { session: { prompt: async () => { await t.submit_text.execute("i", { text: "Grace Davis in a yard." }); } }, dispose() {} };
  };
  const state = {};
  assert.equal((await run(root, { now: later(11), open: vision, detectorUrl: "http://d", detect: async () => null, state })).failed, 1);
  const found = [{ label: "dog", conf: 0.9, box: [1, 2, 3, 4] }, { label: "dog", conf: 0.5, box: [5, 6, 7, 8] }];
  assert.equal((await run(root, { now: later(60), open: vision, detectorUrl: "http://d", detect: async () => found, state })).digested, 1);
  const [c] = parseClaims(read(`${map.entities}/People/Grace Davis/Grace Davis.md`));
  const dir = c.source.slice(2, c.source.indexOf("/meta#"));
  assert.match(read(`${dir}/objects.md`), /labels:\n  - dog\n[\s\S]*- dog \(0\.9\) at 1,2,3,4/);
  assert.match(read(`${dir}/meta.md`), /Objects detected: dog x2\. \^p2/);
  assert.equal(has(`${dir}/original.jpg`), true);
});

test("capture: what arrives after switching on is copied, an outbox is emptied, links are not followed", async () => {
  const { root, put, read, has } = mk();
  const box = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "box-")));
  const cache = path.join(box, "cache"), outbox = path.join(box, "outbox");
  fs.mkdirSync(cache); fs.mkdirSync(outbox);
  fs.writeFileSync(path.join(cache, "old.png"), "old");
  const state = {}, opts = () => ({ state, captureDirs: [cache], outboxDirs: [outbox], now: later(1) });
  assert.equal((await run(root, opts())).captured, 0);
  fs.writeFileSync(path.join(cache, "new.png"), "new");
  fs.writeFileSync(path.join(outbox, "note.md"), "Grace Davis moved.\n");
  assert.equal((await run(root, opts())).captured, 2);
  assert.equal((await run(root, opts())).captured, 0);
  assert.equal(read(`${map.inbox}/b/new.png`), "new");
  assert.equal(has(`${map.inbox}/b/note.md`), true);
  assert.equal(fs.existsSync(path.join(cache, "new.png")), true);
  assert.equal(fs.existsSync(path.join(outbox, "note.md")), false);
  fs.writeFileSync(path.join(box, "secret.txt"), "secret");
  try { fs.symlinkSync(path.join(box, "secret.txt"), path.join(outbox, "link.txt")); } catch { return; }   // needs a right Windows may not give
  assert.equal((await run(root, opts())).captured, 0);
});

test("detector: nothing is kept there unless asked", async () => {
  const { detectObjects } = await import("../src/detect.mjs");
  const urls = [], fetchImpl = async (u) => { urls.push(u); return { ok: true, text: async () => '{"detections":[]}' }; };
  await detectObjects("http://d", "x", "image/png", { fetchImpl });
  await detectObjects("http://d", "x", "image/png", { fetchImpl, keep: true });
  assert.deepEqual(urls, ["http://d/detect?keep=0", "http://d/detect"]);
});
