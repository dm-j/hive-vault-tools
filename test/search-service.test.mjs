import test from "node:test";
import assert from "node:assert/strict";
import { renderQmdConfig, DEFAULT_IGNORE } from "../src/search/service.mjs";

test("qmd config: one whole-vault collection, gateway as the embedding endpoint, noise ignored", () => {
  const y = renderQmdConfig({ vaultRoot: "/vault", spaceId: "hive-embed-v1", gatewayPort: 8191 });
  assert.match(y, /embed: "http:\/\/127\.0\.0\.1:8191\/v1#hive-embed-v1"/);
  assert.match(y, /\n  vault:\n    path: \/vault\n    pattern: "\*\*\/\*\.md"\n    ignore:\n/);
  for (const g of ["Journal/Transcripts/**", "00-Inbox/**", "**/original.*"]) assert.ok(y.includes(`"${g}"`), g);
  assert.ok(DEFAULT_IGNORE.includes("Knowledge/_Archive/**"));
});

test("embedding failures back off instead of retrying every interval, and recover at once", async () => {
  const { nextDelayMs } = await import("../src/search/service.mjs");
  assert.equal(nextDelayMs(30000, 0), 30000);
  assert.equal(nextDelayMs(30000, 1), 60000);
  assert.equal(nextDelayMs(30000, 3), 240000);
  assert.equal(nextDelayMs(30000, 50), 15 * 60 * 1000);
});
