import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { RemoteEmbedder, RemoteError } from "../src/embed/remote.mjs";
import { EmbeddingGateway, GatewayError, cosine, l2 } from "../src/embed/gateway.mjs";
import { CircuitBreaker } from "../src/embed/breaker.mjs";
import { createServer } from "../src/embed/server.mjs";

// deterministic fake "model": 8-dim vector from the text
const vecA = (t) => Array.from({ length: 8 }, (_, i) => 1 + ((t.charCodeAt(i % t.length) * (i + 3)) % 17));
const vecB = (t) => Array.from({ length: 8 }, (_, i) => 1 + ((t.charCodeAt((i * 5 + 1) % t.length) * (i + 7)) % 23) * (i % 2 ? -1 : 1));
function fakeBackend(fn, { fail = false, ms = 10 } = {}) {
  const b = { calls: 0, inputs: 0, fail, fn, msPerInput: ms, ctx: true, timeoutMs: 8000, host: "fake:1", model: "m",
    async embed(inputs) { b.calls++; b.inputs += inputs.length; if (b.fail) throw Object.assign(new RemoteError("down"), {}); return inputs.map(b.fn); } };
  return b;
}
function mkGateway(over = {}) {
  const clock = { t: 1_000_000 };
  const remote = over.remote ?? fakeBackend(vecA);
  const local = over.local === undefined ? fakeBackend(vecA) : over.local;
  const g = new EmbeddingGateway({ remote, local, now: () => clock.t, budgetMs: 25_000,
    breaker: new CircuitBreaker({ failureThreshold: 2, openMs: 1000, maxOpenMs: 4000, now: () => clock.t }), ...over.opts });
  return { g, remote, local, clock };
}

// ---- remote client against a real HTTP server
function server(handler) {
  return new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => resolve({ s, url: `http://127.0.0.1:${s.address().port}/v1` })); });
}
const readBody = async (req) => { const c = []; for await (const x of req) c.push(x); return JSON.parse(Buffer.concat(c).toString()); };

test("remote: sends the model, input and bearer key; returns vectors ordered by index", async () => {
  let seen;
  const { s, url } = await server(async (req, res) => {
    seen = { auth: req.headers.authorization, url: req.url, body: await readBody(req) };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ index: 1, embedding: [0, 2] }, { index: 0, embedding: [1, 0] }] }));
  });
  const r = new RemoteEmbedder({ url, apiKey: "sekret", model: "bge" });
  assert.deepEqual(await r.embed(["a", "b"]), [[1, 0], [0, 2]]);
  assert.equal(seen.auth, "Bearer sekret");
  assert.equal(seen.url, "/v1/embeddings");
  assert.deepEqual(seen.body, { model: "bge", input: ["a", "b"], encoding_format: "float" });
  s.close();
});

test("remote: rejects malformed responses, classifies HTTP errors, refuses redirects, enforces the timeout, never leaks the key", async () => {
  const cases = {
    count: { body: { data: [{ index: 0, embedding: [1] }] }, re: /wrong number/ },
    dup: { body: { data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [1] }] }, re: /duplicate/ },
    zero: { body: { data: [{ index: 0, embedding: [0, 0] }, { index: 1, embedding: [1, 1] }] }, re: /zero vector/ },
    mixed: { body: { data: [{ index: 0, embedding: [1, 1] }, { index: 1, embedding: [1] }] }, re: /mixed dimensions/ },
    str: { body: { data: [{ index: 0, embedding: ["a"] }, { index: 1, embedding: [1] }] }, re: /non-numeric/ },
  };
  for (const [name, c] of Object.entries(cases)) {
    const { s, url } = await server((req, res) => { res.writeHead(200); res.end(JSON.stringify(c.body)); });
    await assert.rejects(new RemoteEmbedder({ url, apiKey: "k", model: "m" }).embed(["a", "b"]), c.re, name);
    s.close();
  }
  for (const [status, retryable] of [[401, false], [404, false], [429, true], [503, true]]) {
    const { s, url } = await server((req, res) => { res.writeHead(status); res.end("secret detail Bearer sekret"); });
    const err = await new RemoteEmbedder({ url, apiKey: "sekret", model: "m" }).embed(["a"]).catch((e) => e);
    assert.equal(err.retryable, retryable, `status ${status}`);
    assert.doesNotMatch(err.message, /sekret|secret detail/);
    s.close();
  }
  const red = await server((req, res) => { res.writeHead(302, { location: "http://example.invalid/" }); res.end(); });
  await assert.rejects(new RemoteEmbedder({ url: red.url, model: "m" }).embed(["a"]), /HTTP 302/); // redirects are never followed
  red.s.close();
  const slow = await server(() => {});
  await assert.rejects(new RemoteEmbedder({ url: slow.url, model: "m", timeoutMs: 100 }).embed(["a"]), /timeout/);
  slow.s.close();
  assert.throws(() => new RemoteEmbedder({ url: "http://u:p@host/v1", model: "m" }), /credentials/);
  assert.throws(() => new RemoteEmbedder({ url: "ftp://host", model: "m" }), /http/);
});

// ---- gateway
test("healthy remote is used and vectors are unit-normalized", async () => {
  const { g, remote, local } = mkGateway();
  const r = await g.embed(["hello"]);
  assert.equal(r.backend, "remote");
  assert.ok(Math.abs(Math.hypot(...r.vectors[0]) - 1) < 1e-9);
  assert.equal(local.calls, 1); // the one-time canary ran on the local model
  await g.embed(["again"]);
  assert.equal(local.calls, 1, "the local canary is cached, not recomputed");
  assert.equal(remote.calls, 3); // canary + two requests
});

test("remote failures fall back to CPU; breaker opens and the dead remote is no longer contacted; a probe later recovers", async () => {
  const { g, remote, local, clock } = mkGateway();
  await g.embed(["warm"]);                       // canary passes
  remote.fail = true; remote.calls = 0; local.calls = 0;
  assert.equal((await g.embed(["a"])).backend, "cpu");   // failure 1
  assert.equal((await g.embed(["b"])).backend, "cpu");   // failure 2 -> breaker opens
  assert.equal(g.breaker.state, "open");
  assert.equal(remote.calls, 2);
  assert.equal((await g.embed(["c"])).backend, "cpu");
  assert.equal(remote.calls, 2, "open breaker: remote not contacted");
  remote.fail = false;
  clock.t += 1001;                                // backoff elapsed -> one probe
  assert.equal((await g.embed(["d"])).backend, "remote");
  assert.equal(g.breaker.state, "closed");
  assert.ok(g.health().stats.cpuInputs >= 3);
});

test("CPU fallback refuses batches that cannot finish within the time budget, with Retry-After", async () => {
  const { g, remote, local } = mkGateway({ local: fakeBackend(vecA, { ms: 4000 }) });
  remote.fail = true;
  await assert.rejects(g.embed(Array(10).fill("x")), (e) => e instanceof GatewayError && e.status === 503 && e.retryAfterS > 0 && /too large/.test(e.message));
  assert.equal(local.calls, 0, "remote was down, so not even the canary spent CPU");
  assert.equal((await g.embed(["one"])).backend, "cpu"); // a small batch still fits
});

test("fallback none and no-local both refuse instead of guessing", async () => {
  const a = mkGateway({ opts: { fallback: "none" } }); a.remote.fail = true;
  await assert.rejects(a.g.embed(["x"]), /no embedding backend/);
  const b = mkGateway({ local: null }); b.remote.fail = true;
  await assert.rejects(b.g.embed(["x"]), /no embedding backend/);
});

test("canary: a remote serving a different model is never used, and health says why", async () => {
  const { g, remote } = mkGateway({ remote: fakeBackend(vecB) });
  const r = await g.embed(["hello world"]);
  assert.equal(r.backend, "cpu");
  assert.match(g.health().remote.incompatible, /differs from the local fallback/);
  assert.equal(g.breaker.state, "open");
  const calls = remote.calls;
  await g.embed(["again"]);
  assert.equal(remote.calls, calls, "incompatible remote is left alone");
});

test("canary: dimension mismatch is also refused; remote-only mode needs no canary; remote down at the very first request still serves from CPU", async () => {
  const r4 = fakeBackend((t) => vecA(t).slice(0, 4));
  const d = mkGateway({ remote: r4 });
  assert.equal((await d.g.embed(["x"])).backend, "cpu");
  assert.match(d.g.health().remote.incompatible, /dimensions differ/);
  const only = mkGateway({ local: null });
  assert.equal((await only.g.embed(["x"])).backend, "remote");
  const down = mkGateway(); down.remote.fail = true;
  assert.equal((await down.g.embed(["x"])).backend, "cpu");
});

// ---- HTTP surface
test("server: OpenAI shape, model echo, validation, 503 with Retry-After, and a health page without secrets", async () => {
  const { g, remote } = mkGateway();
  const srv = createServer(g, { spaceId: "hive-embed-v1" });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (body) => fetch(`${base}/v1/embeddings`, { method: "POST", body: JSON.stringify(body) });

  const ok = await (await post({ model: "hive-embed-v1", input: ["a", "b"] })).json();
  assert.equal(ok.model, "hive-embed-v1");
  assert.deepEqual(ok.data.map((d) => d.index), [0, 1]);
  assert.equal(ok.data[0].embedding.length, 8);

  assert.equal((await post({ model: "other", input: ["a"] })).status, 400);
  assert.equal((await post({ model: "hive-embed-v1", input: [] })).status, 400);
  assert.equal((await post({ model: "hive-embed-v1", input: Array(65).fill("x") })).status, 400);
  assert.equal((await post({ model: "hive-embed-v1", input: [""] })).status, 400);
  assert.equal((await fetch(`${base}/nope`)).status, 404);

  const none = mkGateway({ opts: { fallback: "none" } }); none.remote.fail = true;
  const srv2 = createServer(none.g, { spaceId: "s" });
  await new Promise((r) => srv2.listen(0, "127.0.0.1", r));
  const r503 = await fetch(`http://127.0.0.1:${srv2.address().port}/v1/embeddings`, { method: "POST", body: JSON.stringify({ model: "s", input: ["x"] }) });
  assert.equal(r503.status, 503);
  assert.ok(Number(r503.headers.get("retry-after")) > 0);

  const h = await (await fetch(`${base}/health`)).json();
  assert.equal(h.space, "hive-embed-v1");
  assert.equal(h.remote.breaker.state, "closed");
  assert.doesNotMatch(JSON.stringify(h), /sekret|Bearer/);
  srv.close(); srv2.close();
});

test("math helpers", () => {
  assert.ok(Math.abs(cosine([1, 0], [1, 0]) - 1) < 1e-12);
  assert.ok(Math.abs(cosine([1, 0], [0, 1])) < 1e-12);
  assert.deepEqual(l2([3, 4]), [0.6, 0.8]);
});

test("warm-up runs the canary before the first request, and never throws", async () => {
  const { g, remote, local } = mkGateway();
  await g.warm();
  assert.equal(g.needCanary, false);
  assert.equal(local.calls, 1);
  const calls = remote.calls;
  await g.embed(["first real request"]);
  assert.equal(remote.calls, calls + 1, "the request itself is the only remote call left");
  const down = mkGateway(); down.remote.fail = true;
  await down.g.warm();                                   // must not throw
  assert.equal((await down.g.embed(["x"])).backend, "cpu");
});

test("the canary is repeated on recovery: a box that comes back serving a different model is refused", async () => {
  const { g, remote, clock } = mkGateway();
  await g.embed(["a"]);                                  // canary passes, remote in use
  remote.fail = true;
  await g.embed(["b"]); await g.embed(["c"]);            // breaker opens
  assert.equal(g.breaker.state, "open");
  remote.fail = false; remote.fn = vecB;                 // the box was rebuilt with another model
  clock.t += 1001;
  const r = await g.embed(["d"]);                        // probe -> canary -> mismatch
  assert.equal(r.backend, "cpu");
  assert.match(g.health().remote.incompatible, /differs from the local fallback/);
});
