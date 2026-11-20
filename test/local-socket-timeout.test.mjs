import test from "node:test";
import assert from "node:assert/strict";
import { SocketLocalEmbedder } from "../src/embed/local-socket.mjs";

test("the interactive budget is the default timeout; a caller (the background warm path) can give a longer one", async () => {
  const e = new SocketLocalEmbedder({ socketPath: "/nonexistent.sock", timeoutMs: 25_000 });
  const seen = [];
  e.client = { embed: async (inputs, o) => { seen.push(o.timeoutMs); return inputs.map(() => [1, 0, 0]); } };
  await e.embed(["a", "b"]);
  await e.embed(["a", "b"], { timeoutMs: 180_000 });
  await e.embed(["a"], {});
  assert.deepEqual(seen, [25_000, 180_000, 25_000]);
  assert.equal(e.timeoutMs, 25_000);                         // a per-call timeout never changes the interactive default
});

test("a slow background group still teaches the budget how slow the CPU is", async () => {
  const e = new SocketLocalEmbedder({ socketPath: "/x.sock", timeoutMs: 25_000, initialMsPerInput: 600 });
  e.client = { embed: async (inputs) => { await new Promise((r) => setTimeout(r, 40)); return inputs.map(() => [1]); } };
  const before = e.msPerInput;
  await e.embed(["a", "b"], { timeoutMs: 180_000 });
  assert.ok(e.ctx);
  assert.notEqual(e.msPerInput, before);
});
