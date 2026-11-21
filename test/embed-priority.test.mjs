import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { FairScheduler } from "../src/embed/scheduler.mjs";
import { SocketLocalEmbedder } from "../src/embed/local-socket.mjs";

const vec = (t) => [1, t.length];
const tick = () => new Promise((r) => setImmediate(r));

test("an interactive input jumps ahead of queued background inputs of the same tenant", async () => {
  const order = [];
  const s = new FairScheduler({ embed: async (inputs) => { await tick(); order.push(...inputs); return inputs.map(vec); } });
  const bg = s.submit("t", ["w1", "w2", "w3", "w4"], { background: true });
  const q = s.submit("t", ["query"]);
  await q;
  assert.ok(order.indexOf("query") <= 1, `the query waited behind ${order.indexOf("query")} background inputs (only the one already running is allowed)`);
  assert.equal((await bg).length, 4, "background work still completes, in order");
  assert.deepEqual(order.filter((x) => x.startsWith("w")), ["w1", "w2", "w3", "w4"]);
});

test("background inputs alone are served oldest first", async () => {
  const order = [];
  const s = new FairScheduler({ embed: async (inputs) => { await tick(); order.push(...inputs); return inputs.map(vec); } });
  await Promise.all([s.submit("t", ["a", "b"], { background: true }), s.submit("t", ["c"], { background: true })]);
  assert.deepEqual(order, ["a", "b", "c"]);
});

test("the client marks warm-up requests with x-embed-priority: background, and only those", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prio-"));
  const sock = path.join(dir, "w.sock");
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.headers["x-embed-priority"] ?? null);
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const n = JSON.parse(b).input.length;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: Array.from({ length: n }, (_, index) => ({ index, embedding: [1, 2] })) }));
    });
  });
  await new Promise((r) => srv.listen(sock, r));
  try {
    const e = new SocketLocalEmbedder({ socketPath: sock });
    await e.embed(["q"]);
    await e.embed(["w"], { background: true });
    assert.deepEqual(seen, [null, "background"]);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
