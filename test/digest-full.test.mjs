// Backfill: every level, one day at a time, oldest first.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendMessage } from "../src/transcript.mjs";
import { runFull } from "../src/digest-full.mjs";
import { writerDays } from "../src/digest.mjs";
import { currentMap } from "../src/vault-map.mjs";

const map = currentMap();
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), "full-"));
const say = (root, date, body) => appendMessage(root, { instance: "w", conversation: "c", from: "David", ts: `${date}T10:00:00+00:00`, body });
const model = (calls, broken = () => false) => async ({ tools, factory }) => {
  const reg = {}; factory({ registerTool: (t) => (reg[t.name] = t) });
  return { dispose() {}, session: { prompt: async (text) => {
    calls.push(`${tools[0]} ${/\d{4}-(?:Q\d|\d\d(?:-\d\d)?)/.exec(text)?.[0] ?? ""}`.trim());
    if (broken(tools[0], text)) return;
    await reg[tools[0]].execute("i", tools[0] === "submit_digest"
      ? { sections: [{ title: "Facts", items: [{ text: "The heron came back to the pond.", refs: [1] }] }] }
      : { sentences: [{ text: "The heron came back to the pond.", refs: [1] }] });
  } } };
};
const run = (root, calls, extra = {}) => runFull({ root, writers: ["w"], ledger: {}, today: "2027-01-12", open: model(calls, extra.broken), backoffMs: [], ...extra });

test("days are processed oldest first and each level closes as its period ends", async () => {
  const root = mk(), calls = [];
  for (const d of ["2026-12-31", "2026-03-30", "2026-03-31"]) say(root, d, "The heron came back.");
  const r = await run(root, calls);
  assert.equal(r.stoppedAt, null, JSON.stringify(r));
  assert.deepEqual([r.day.written, r.week.written > 0, r.month.written > 0, r.quarter.written > 0, r.year.written > 0], [3, true, true, true, true], JSON.stringify(calls));
  const at = (needle) => calls.findIndex((c) => c.startsWith(needle));
  assert.ok(at("submit_week 2026-03-30") < at("submit_digest 2026-03-31"), JSON.stringify(calls));
  assert.ok(at("submit_month") < at("submit_digest 2026-12-31"), "March closes before December is read");
  // the yearly has a section per quarter: Q1 is written as soon as March closes, Q4 only after December
  assert.ok(at("submit_quarter") < at("submit_digest 2026-12-31"), JSON.stringify(calls));
  assert.ok(calls.findLastIndex((c) => c.startsWith("submit_quarter")) > at("submit_digest 2026-12-31"));
  assert.ok(fs.existsSync(path.join(root, map.yearly, "2026", "w.md")));
  const before = calls.length, again = await run(root, calls);
  assert.equal(calls.length, before, "nothing is redone");
  assert.equal(again.stoppedAt, null);
});

test("it stops at the first failure and carries on when run again", async () => {
  const root = mk(), calls = [];
  say(root, "2026-03-30", "one"); say(root, "2026-03-31", "two");
  const r = await run(root, calls, { broken: (tool) => tool === "submit_week" });
  assert.equal(r.stoppedAt, "2026-03-30");
  assert.ok(!calls.some((c) => c.includes("2026-03-31")));
  assert.ok(fs.existsSync(path.join(root, "Journal/Live/2026/03/31/w/c.md")), "the later day is untouched");
  assert.equal((await run(root, calls)).stoppedAt, null);
});

test("a file left renamed aside by a killed run is put back and digested", async () => {
  const root = mk(); say(root, "2026-03-30", "one");
  const live = path.join(root, "Journal/Live/2026/03/30/w");
  fs.renameSync(path.join(live, "c.md"), path.join(live, ".c.md.sealing"));
  assert.equal(writerDays(root, ["w"]).days.length, 0);
  const r = await run(root, []);
  assert.equal(r.day.written, 1);
  assert.ok(fs.existsSync(path.join(root, "Journal/Transcripts/2026/03/30/w/c.md")) && !fs.existsSync(path.join(live, ".c.md.sealing")));
});
