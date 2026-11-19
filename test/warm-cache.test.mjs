import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WarmCache } from "../src/embed/warm-cache.mjs";
import { EmbeddingGateway, GatewayError, l2 } from "../src/embed/gateway.mjs";

const vec = (text) => { const n = [...text].reduce((s, c) => s + c.charCodeAt(0), 0); return [n % 7 + 1, n % 11 + 1, n % 13 + 1].map((x) => x / 10); };
const until = async (cond, ms = 2000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 5)); } };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "warm-"));

test("inputs are computed in the background in small groups, remembered by content, and survive a restart", async () => {
  const file = path.join(tmp(), "w.jsonl");
  const groups = [];
  const c = new WarmCache({ file, groupSize: 2, embed: async (t) => { groups.push(t.length); return t.map(vec); } });
  c.enqueue(["a", "bb", "ccc", "a"]);                       // a duplicate is queued once
  await until(() => c.stats().queued === 0 && !c.running);
  assert.deepEqual(groups, [2, 1]);
  assert.deepEqual(c.get("bb"), vec("bb"));
  assert.equal(c.get("zzz"), undefined);
  const again = new WarmCache({ file, embed: async () => { throw new Error("must not recompute"); } });
  assert.equal(again.stats().cached, 3);
  assert.deepEqual(again.get("ccc").map((x) => +x.toFixed(4)), vec("ccc").map((x) => +x.toFixed(4)));   // float32 round trip
});

test("a failing embedder keeps the inputs queued and retries", async () => {
  let fail = true;
  const c = new WarmCache({ retryMs: 5, embed: async (t) => { if (fail) throw new Error("worker busy"); return t.map(vec); } });
  c.enqueue(["x"]);
  await until(() => c.stats().errors >= 1);
  assert.equal(c.get("x"), undefined);
  fail = false;
  await until(() => c.get("x") !== undefined);
  assert.equal(c.stats().queued, 0);
});

function gatewayWith(msPerInput) {
  const calls = [];
  const local = { mode: "test", msPerInput, ctx: true, embed: async (t) => { calls.push(t.length); return t.map(vec); } };
  const warm = new WarmCache({ groupSize: 2, retryMs: 5, embed: async (t) => (await local.embed(t)).map(l2) });   // as in start.mjs: cached vectors are normalised
  return { g: new EmbeddingGateway({ local, warmCache: warm, budgetMs: 25_000 }), local, warm, calls };
}

test("a batch the CPU cannot finish in the budget is refused with a retry, warmed in the background, then answered from the cache", async () => {
  const { g, warm } = gatewayWith(6000);                    // 6 s per input: 8 inputs = 48 s > 25 s
  const batch = ["a", "bb", "ccc", "dddd", "eeeee", "f", "gg", "hhh"];
  await assert.rejects(g.embed(batch), (e) => e instanceof GatewayError && e.status === 503 && /warm/.test(e.message) && e.retryAfterS >= 5);
  await until(() => batch.every((t) => warm.get(t)));
  const r = await g.embed(batch);
  assert.equal(r.backend, "cache");
  assert.deepEqual(r.vectors, batch.map((t) => l2(vec(t))));
  assert.equal(g.health().warm.cached, 8);
  assert.equal(g.stats.cacheCalls, 1);
});

test("a tiny request (a query) is computed at once and remembered; anything bigger is warmed even if the estimate says it would fit", async () => {
  const { g, calls, warm } = gatewayWith(700);              // the estimate says 8 inputs = 5.6 s fits the budget, but the estimate is not trusted
  const r1 = await g.embed(["a", "bb"]);
  assert.equal(r1.backend, "cpu");
  const trio = ["d", "ee", "fff"];
  await assert.rejects(g.embed(trio), (e) => e instanceof GatewayError && e.status === 503);       // 3 misses: not tiny, so warmed, not computed here
  await until(() => trio.every((t) => warm.get(t)));
  const r2 = await g.embed(["a", ...trio]);                 // everything is cached now
  assert.equal(r2.backend, "cache");
  assert.deepEqual(r2.vectors, ["a", ...trio].map((t) => l2(vec(t))));
  const big = "x".repeat(4001);
  await assert.rejects(g.embed([big]), (e) => e instanceof GatewayError && e.status === 503);   // one input, but a real-sized chunk
  await until(() => warm.get(big));
  assert.equal((await g.embed([big])).backend, "cache");
  assert.deepEqual(calls.slice(0, 1), [2]);
});

test("without a warm cache the gateway behaves as before", async () => {
  const local = { mode: "test", msPerInput: 6000, ctx: true, embed: async (t) => t.map(vec) };
  const g = new EmbeddingGateway({ local, budgetMs: 25_000 });
  await assert.rejects(g.embed(new Array(8).fill("x")), /too large for CPU fallback/);
});
