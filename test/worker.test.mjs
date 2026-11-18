import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FairScheduler, SchedulerError } from "../src/embed/scheduler.mjs";
import { createTenantServer, systemdSockets } from "../src/embed/worker.mjs";
import { SocketLocalEmbedder } from "../src/embed/local-socket.mjs";
import { EmbeddingGateway, GatewayError } from "../src/embed/gateway.mjs";
import { CircuitBreaker } from "../src/embed/breaker.mjs";
import { startGateway } from "../src/embed/start.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "worker-"));
const vec = (t) => Array.from({ length: 8 }, (_, i) => 1 + ((t.charCodeAt(i % t.length) * (i + 3)) % 17));
const tick = () => new Promise((r) => setImmediate(r));
function fakeEmbed(order = []) { return async (inputs) => { await tick(); order.push(...inputs); return inputs.map(vec); }; }

test("fair scheduling: a long job from one tenant does not starve another tenant's single input", async () => {
  const order = [];
  const s = new FairScheduler({ embed: fakeEmbed(order) });
  const a = s.submit("alice", Array.from({ length: 20 }, (_, i) => `a${i}`));
  const b = s.submit("bob", ["b0"]);
  await b;
  assert.ok(order.indexOf("b0") <= 2, `bob waited behind ${order.indexOf("b0")} of alice's inputs`);
  assert.equal((await a).length, 20);
  assert.deepEqual((await s.submit("alice", ["x", "y"])), [vec("x"), vec("y")], "results keep input order");
});

test("round-robin across three tenants interleaves their inputs", async () => {
  const order = [];
  const s = new FairScheduler({ embed: fakeEmbed(order) });
  await Promise.all([s.submit("a", ["a1", "a2", "a3"]), s.submit("b", ["b1", "b2", "b3"]), s.submit("c", ["c1", "c2", "c3"])]);
  assert.deepEqual(order.slice(0, 6).map((x) => x[0]).sort().join(""), "aabbcc");
  assert.equal(new Set(order.slice(0, 3).map((x) => x[0])).size, 3, "the first three served are one per tenant");
});

test("per-tenant queue limit (429) and deadlines (503); other tenants are unaffected", async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const clock = { t: 0 };
  const s = new FairScheduler({ maxQueuedPerTenant: 4, now: () => clock.t, embed: async (inputs) => { await gate; return inputs.map(vec); } });
  const first = s.submit("greedy", ["1", "2", "3", "4"], { deadlineMs: 1000 });
  await assert.rejects(s.submit("greedy", ["5", "6"]), (e) => e instanceof SchedulerError && e.status === 429);
  const other = s.submit("polite", ["p"]);
  clock.t = 5000; release();                           // greedy's deadline has passed by the time the worker gets to it
  await assert.rejects(first, (e) => e.status === 503);
  assert.deepEqual(await other, [vec("p")]);
  assert.equal(s.stats.get("greedy").rejected, 1);
});

const listen = (srv, name) => new Promise((r) => { const p = `${tmp}/${name}.sock`; srv.listen(p, () => r(p)); });
async function call(sock, body, method = "POST", url = "/v1/embeddings") {
  const http = await import("node:http");
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sock, method, path: url, headers: { "content-type": "application/json" } }, (res) => {
      const c = []; res.on("data", (x) => c.push(x)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(Buffer.concat(c).toString() || "{}") }));
    });
    req.on("error", reject); req.end(body ? JSON.stringify(body) : undefined);
  });
}

test("worker: one socket per tenant, tenant-scoped health, validation, and no text in logs", async (t) => {
  const logs = [];
  const scheduler = new FairScheduler({ embed: fakeEmbed() });
  const sa = createTenantServer({ tenant: "alice", scheduler, log: (o) => logs.push(o) });
  const sb = createTenantServer({ tenant: "bob", scheduler, log: (o) => logs.push(o) });
  t.after(() => { sa.close(); sb.close(); });
  const A = await listen(sa, "alice"), B = await listen(sb, "bob");

  const r = await call(A, { input: ["the secret text of alice"] });
  assert.equal(r.status, 200);
  assert.equal(r.json.data[0].embedding.length, 8);
  await call(B, { input: ["bob one", "bob two"] });
  assert.equal((await call(A, null, "GET", "/health")).json.stats.inputs, 1, "alice sees only her own counters");
  assert.equal((await call(B, null, "GET", "/health")).json.stats.inputs, 2);
  assert.equal((await call(A, { input: [] })).status, 400);
  assert.equal((await call(A, { input: Array(65).fill("x") })).status, 400);
  assert.equal((await call(A, null, "GET", "/nope")).status, 404);
  assert.doesNotMatch(JSON.stringify(logs), /secret text|bob one/);
  assert.ok(logs.some((l) => l.tenant === "alice" && l.inputs === 1));
});

test("systemd socket activation: LISTEN_FDS and LISTEN_FDNAMES become tenant sockets", () => {
  assert.deepEqual(systemdSockets({ LISTEN_FDS: "2", LISTEN_FDNAMES: "alice:bob" }), [{ tenant: "alice", fd: 3 }, { tenant: "bob", fd: 4 }]);
  assert.deepEqual(systemdSockets({}), []);
});

test("gateway with the host worker as its CPU backend: remote down -> worker; worker down -> 503; the remote's breaker is not blamed", async (t) => {
  const scheduler = new FairScheduler({ embed: fakeEmbed() });
  const srv = createTenantServer({ tenant: "t1", scheduler, log: () => {} });
  const sock = await listen(srv, "t1");
  const clock = { t: 0 };
  const remote = { host: "box:1", timeoutMs: 1000, async embed() { throw new Error("down"); }, model: "m" };
  const local = new SocketLocalEmbedder({ socketPath: sock, timeoutMs: 3000 });
  const g = new EmbeddingGateway({ remote, local, now: () => clock.t, breaker: new CircuitBreaker({ failureThreshold: 2, openMs: 1000, now: () => clock.t }) });
  const r = await g.embed(["hello"]);
  assert.equal(r.backend, "cpu");
  assert.ok(Math.abs(Math.hypot(...r.vectors[0]) - 1) < 1e-9, "vectors are normalized by the gateway");
  assert.equal(g.health().cpu.mode, "host-worker");
  await new Promise((res) => srv.close(res));        // the worker goes away
  await assert.rejects(g.embed(["again"]), (e) => e instanceof GatewayError && e.status === 503);
  assert.equal(g.breaker.snapshot().consecutiveFailures + g.breaker.totalTrips * 2 >= 2, true);
});

test("a remote and the host worker are compared by the canary like any pair of backends", async (t) => {
  const scheduler = new FairScheduler({ embed: fakeEmbed() });
  const srv = createTenantServer({ tenant: "t2", scheduler, log: () => {} });
  t.after(() => srv.close());
  const sock = await listen(srv, "t2");
  const same = { host: "b", timeoutMs: 1000, model: "m", async embed(inputs) { return inputs.map(vec); } };
  const g = new EmbeddingGateway({ remote: same, local: new SocketLocalEmbedder({ socketPath: sock }) });
  assert.equal((await g.embed(["hi"])).backend, "remote");   // canary passed against the worker
  const other = { ...same, async embed(inputs) { return inputs.map((x) => vec(x).reverse().map((v, i) => (i % 2 ? -v : v))); } };
  const g2 = new EmbeddingGateway({ remote: other, local: new SocketLocalEmbedder({ socketPath: sock }) });
  assert.equal((await g2.embed(["hi"])).backend, "cpu");
  assert.match(g2.health().remote.incompatible, /differs/);
});

test("config: exactly one CPU backend may be chosen", () => {
  assert.throws(() => startGateway({ EMBED_LOCAL_MODEL_PATH: "/m.gguf", EMBED_LOCAL_SOCKET: "/s.sock" }), /choose one CPU backend/);
  assert.throws(() => startGateway({}), /configure EMBED_REMOTE_URL and\/or a CPU backend/);
});

test("GPU is a setting: passed to the runtime, reported as the device, and CPU stays the default", async () => {
  const { LocalEmbedder } = await import("../src/embed/local.mjs");
  const { parseGpu } = await import("../src/embed/gpu.mjs");
  const seen = [];
  const fake = (gpuFound) => () => Promise.resolve({ getLlama: async ({ gpu }) => { seen.push(gpu); return { gpu: gpu === "auto" ? gpuFound : gpu, loadModel: async () => ({ createEmbeddingContext: async () => ({ contextSize: 2048, getEmbeddingFor: async () => ({ vector: [1, 2, 3] }) }), tokenize: () => [], detokenize: () => "" }) }; } });
  const cpu = new LocalEmbedder({ modelPath: "/m", importLlama: fake("cuda") });
  await cpu.embed(["x"]); assert.equal(cpu.device, "cpu"); assert.equal(seen[0], false);
  const auto = new LocalEmbedder({ modelPath: "/m", gpu: "auto", importLlama: fake("vulkan") });
  await auto.embed(["x"]); assert.equal(auto.device, "vulkan");
  const noGpu = new LocalEmbedder({ modelPath: "/m", gpu: "auto", importLlama: fake(false) });
  await noGpu.embed(["x"]); assert.equal(noGpu.device, "cpu", "auto falls back to CPU when there is no GPU");
  assert.equal(parseGpu(undefined), false); assert.equal(parseGpu("false"), false); assert.equal(parseGpu("auto"), "auto");
  assert.throws(() => parseGpu("opencl"), /EMBED_GPU must be/);
});

test("a cold-start outlier cannot make the time budget refuse every batch", async (t) => {
  let delay = 400;                                         // the first calls are slow (model load), later ones fast
  const scheduler = new FairScheduler({ embed: async (inputs) => { await new Promise((r) => setTimeout(r, delay)); return inputs.map(vec); } });
  const srv = createTenantServer({ tenant: "t3", scheduler, log: () => {} });
  t.after(() => srv.close());
  const sock = await listen(srv, "t3");
  const local = new SocketLocalEmbedder({ socketPath: sock, timeoutMs: 5000, initialMsPerInput: 100 });
  await local.embed(["cold"]);                              // ~400 ms for one input = 4x the estimate
  assert.ok(local.msPerInput <= 100 * (0.7 + 0.3 * 3) + 1, `estimate rose to ${Math.round(local.msPerInput)} ms, at most 3x per sample`);
  delay = 5;
  for (let i = 0; i < 12; i++) await local.embed(["warm"]);
  assert.ok(local.msPerInput < 60, `estimate recovered to ${Math.round(local.msPerInput)} ms`);
});
