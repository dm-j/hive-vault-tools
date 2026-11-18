import test from "node:test";
import assert from "node:assert/strict";
import { CircuitBreaker } from "../src/embed/breaker.mjs";

function mk(opts = {}) {
  const clock = { t: 1_000_000 };
  const b = new CircuitBreaker({ failureThreshold: 3, openMs: 1000, maxOpenMs: 5000, now: () => clock.t, ...opts });
  return { b, clock };
}

test("opens after N consecutive failures; a success in between resets the count", () => {
  const { b } = mk();
  b.failure(new Error("x")); b.failure(new Error("x")); b.success();
  b.failure(new Error("x")); b.failure(new Error("x"));
  assert.equal(b.state, "closed");
  b.failure(new Error("x"));
  assert.equal(b.state, "open");
  assert.equal(b.allow(), false);
});

test("half-open allows exactly one probe; success closes, failure reopens with doubled backoff up to the cap", () => {
  const { b, clock } = mk();
  for (let i = 0; i < 3; i++) b.failure(new Error("x"));
  clock.t += 999; assert.equal(b.allow(), false);
  clock.t += 2; assert.equal(b.allow(), true);          // probe
  assert.equal(b.state, "half-open");
  assert.equal(b.allow(), false);                        // second caller during the probe is refused
  b.failure(new Error("still down"));
  assert.equal(b.state, "open");
  assert.equal(b.currentOpenMs, 2000);
  clock.t += 2001; assert.equal(b.allow(), true); b.failure(new Error("x"));
  assert.equal(b.currentOpenMs, 4000);
  clock.t += 4001; assert.equal(b.allow(), true); b.failure(new Error("x"));
  assert.equal(b.currentOpenMs, 5000);                   // capped
  clock.t += 5001; assert.equal(b.allow(), true); b.success();
  assert.equal(b.state, "closed");
  assert.equal(b.currentOpenMs, 1000);                   // backoff reset
  assert.equal(b.allow(), true);
});

test("forced trip stays open for the maximum; snapshot carries no payload, only a short message", () => {
  const { b, clock } = mk();
  b.trip("remote model differs");
  assert.equal(b.state, "open");
  clock.t += 4999; assert.equal(b.allow(), false);
  const s = b.snapshot();
  assert.equal(s.lastError, "remote model differs");
  assert.ok(s.retryAfterMs > 0);
  b.failure(new Error("y".repeat(1000)));
  assert.ok(b.snapshot().lastError.length <= 200);
});
