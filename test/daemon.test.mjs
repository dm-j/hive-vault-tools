import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tick, routerUp, makeStepper, controlState } from "../src/manager/daemon.mjs";
import { initVault, ingestFile } from "../src/manager/manager.mjs";
import { splitDoc } from "../src/manager/fm.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "dmn-"));
function drop(root, writer, name, content, ageMs = 60_000) {
  const p = path.join(root, "00-Inbox", writer, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  const t = new Date(Date.now() - ageMs); fs.utimesSync(p, t, t);
  return p;
}

test("router down: nothing is consumed, nothing is attempted", async () => {
  const logs = []; let swept = false;
  const r = await tick({ vaultRoot: "/x", gitDir: "/y", precheck: async () => false, sweep: () => { swept = true; return []; }, ingest: async () => assert.fail("must not ingest"), log: (o) => logs.push(o) });
  assert.equal(r.skipped, true);
  assert.equal(swept, false);
  assert.match(logs[0].reason, /drops stay in the Inbox/);
});

test("files are ingested one at a time, in order; a failing file does not stop the rest; logs carry no file names", async () => {
  const logs = [], seen = []; let running = 0, maxRunning = 0;
  const ingest = async (root, file) => {
    running++; maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, 5));
    running--; seen.push(path.basename(file));
    if (file.endsWith("bad.md")) throw new Error("boom");
    return { status: "compiled", dir: "Originals/2026/11/abcd1234-x", pages: ["a", "b"], toolCalls: 4, ms: 12 };
  };
  const r = await tick({ vaultRoot: "/v", gitDir: "/g", sweep: () => ["/v/00-Inbox/w/secret-name-1.md", "/v/00-Inbox/w/bad.md", "/v/00-Inbox/w/secret-name-2.md"], ingest, log: (o) => logs.push(o) });
  assert.deepEqual(seen, ["secret-name-1.md", "bad.md", "secret-name-2.md"]);
  assert.equal(maxRunning, 1, "strictly serial: compiled pages overlap, so ingests must not");
  assert.deepEqual(r.results.map((x) => x.status), ["compiled", "error", "compiled"]);
  assert.doesNotMatch(JSON.stringify(logs), /secret-name/);
  assert.ok(logs.some((l) => l.ingest === "error" && l.error === "boom"));
});

test("routerUp: any HTTP answer is up; a refused connection is down", async () => {
  assert.equal(await routerUp("http://x", async () => ({ status: 404 })), true);
  assert.equal(await routerUp("http://x", async () => { throw new Error("ECONNREFUSED"); }), false);
});

test("end to end with a scripted compile: a dropped note becomes an original plus a cited page, and the Inbox is empty afterwards", async () => {
  const root = tmp(), gd = tmp();
  initVault(root, gd);
  drop(root, "writer-1", "note.md", "The scan moved to 4 December.\n\nBring the letter.\n");
  const ingest = (r, f, o) => ingestFile(r, f, { ...o, now: new Date("2026-11-18T10:00:00Z"), compile: async ({ stage, sourceDir }) => {
    stage.create({ path: "Knowledge/Topics/Scan.md", kind: "topic", title: "Scan", body: `Moved to 4 December. [[${sourceDir}/meta#^p1]]\n` });
    return { ok: true, summary: "x", toolCalls: 2, submits: 1 };
  } });
  const r = await tick({ vaultRoot: root, gitDir: gd, ingest, log: () => {} });
  assert.equal(r.results[0].status, "compiled");
  assert.deepEqual(fs.readdirSync(path.join(root, "00-Inbox", "writer-1")), []);
  assert.equal(splitDoc(fs.readFileSync(path.join(root, r.results[0].dir, "meta.md"), "utf8")).data.compile_status, "done");
  // a second pass finds nothing to do
  assert.deepEqual((await tick({ vaultRoot: root, gitDir: gd, ingest, log: () => {} })).results, []);
});

test("a file that is still being written (too fresh) is left alone", async () => {
  const root = tmp(), gd = tmp();
  initVault(root, gd);
  const p = drop(root, "w", "fresh.md", "x\n", 100);       // 100 ms old: Syncthing or the writer may not be done
  const r = await tick({ vaultRoot: root, gitDir: gd, ingest: async () => assert.fail("must not ingest a fresh file"), log: () => {} });
  assert.deepEqual(r.results, []);
  assert.ok(fs.existsSync(p));
});

test("pause switch: while paused nothing is initialised, repaired or ingested; resuming initialises once, then works", async () => {
  const control = tmp(); const calls = [];
  const step = makeStepper({ control, log: () => {}, init: () => { calls.push("init"); return "c1"; }, repair: () => { calls.push("repair"); return []; }, tickFn: async () => { calls.push("tick"); } });
  fs.writeFileSync(path.join(control, "paused"), "");
  assert.equal(controlState(control), "paused");
  assert.equal(await step(), "paused"); assert.equal(await step(), "paused");
  assert.deepEqual(calls, [], "a paused manager does not touch the vault at all");
  fs.rmSync(path.join(control, "paused"));
  assert.equal(await step(), "running");
  assert.deepEqual(calls, ["init", "repair", "tick"]);
  await step();
  assert.deepEqual(calls, ["init", "repair", "tick", "tick"], "init happens once");
  fs.writeFileSync(path.join(control, "paused"), "");
  assert.equal(await step(), "paused");
  assert.equal(calls.length, 4, "pausing again stops ticks");
});

test("fail closed: a configured control directory that is missing means paused; none configured means running", () => {
  assert.equal(controlState(path.join(tmp(), "does-not-exist")), "paused");
  assert.equal(controlState(undefined), "running");
  assert.equal(controlState(tmp()), "running");
});
