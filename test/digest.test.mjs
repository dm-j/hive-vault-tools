import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writerDays, dueDays, parseBlocks, loadBlocks, chunkBlocks, validateDigest, mergeSections, renderDigest, runDigest, inputHash, todayIn, digestRel, listVariants, loadPrompt } from "../src/digest.mjs";
import { currentMap } from "../src/vault-map.mjs";

const T = (who, ts, body, id) => `> **${who} — ${ts}**\n> ${body}\n\n^${id}\n\n`;
const mk = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dig-")), map = currentMap();
  const w = (date, writer, name, content) => { const [y, m, d] = date.split("-"); const f = path.join(root, map.transcripts, y, m, d, writer, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); return f; };
  return { root, map, w };
};
const body = (n) => "---\ntype: transcript\n---\n\n# T\n\n" + T("David", "2026-08-29T00:05:55-05:00", "Pound class at 8am.", "d-" + n) + T("Lumen", "2026-08-29T00:07:47-05:00", "Set a reminder for 7:45.", "l-" + n);

test("a host digests only the writers it owns; foreign writer folders are listed, never read", () => {
  const { root, w } = mk();
  w("2026-08-29", "hive-nanotest-lumen", "cli-local.md", body(1)); w("2026-08-29", "other-host-ana", "x.md", body(2));
  const r = writerDays(root, ["hive-nanotest-lumen"]);
  assert.deepEqual(r.days.map((d) => [d.date, d.writer]), [["2026-08-29", "hive-nanotest-lumen"]]);
  assert.deepEqual(r.foreign, ["other-host-ana"]);
});

test("due days: only past days, only changed input, oldest and newest per writer", () => {
  const { root, w } = mk();
  for (const d of ["2026-08-27", "2026-08-28", "2026-08-29", "2026-08-30"]) w(d, "a", "c.md", body(d));
  const { days } = writerDays(root, ["a"]);
  const due = dueDays(root, days, {}, { today: "2026-08-30" });
  assert.deepEqual(due.map((d) => d.date), ["2026-08-27", "2026-08-29"]);                          // 08-30 is today: not final yet
  const ledger = { "2026-08-27|a": { input: inputHash(root, days[0].files) } };
  assert.deepEqual(dueDays(root, days, ledger, { today: "2026-08-30" }).map((d) => d.date), ["2026-08-28", "2026-08-29"]);
  w("2026-08-27", "a", "c.md", body("changed"));                                                      // late edit: due again
  assert.equal(dueDays(root, writerDays(root, ["a"]).days, ledger, { today: "2026-08-30" }).some((d) => d.date === "2026-08-27"), true);
  assert.equal(todayIn("America/Chicago", new Date("2026-11-24T05:30:00Z")), "2026-11-23");
});

test("blocks parse with ids and numbering; chunks never split a block and keep global numbers", () => {
  const { root, w } = mk(); w("2026-08-29", "a", "c.md", body(1)); w("2026-08-29", "a", "d.md", body(2));
  const { days } = writerDays(root, ["a"]), blocks = loadBlocks(root, days[0].files);
  assert.equal(blocks.length, 4); assert.deepEqual(blocks.map((b) => b.n), [1, 2, 3, 4]); assert.equal(blocks[0].id, "d-1"); assert.equal(blocks[0].who, "David"); assert.match(blocks[1].body, /reminder/);
  const ch = chunkBlocks(blocks, 100); assert.ok(ch.length > 1); assert.deepEqual(ch.flat().map((b) => b.n), [1, 2, 3, 4]);
});

test("validator: refs must exist, neutral voice, one line, no links in text, a bounded length", () => {
  assert.equal(validateDigest({ sections: [{ title: "T", items: [{ text: "David has a class at 8am.", refs: [1] }] }] }, { max: 4 }).ok, true);
  const bad = validateDigest({ sections: [{ title: "T", items: [{ text: "Said so (#3).", refs: [1] }, { text: "I will go. [[x]]", refs: [9] }, { text: "No cite.", refs: [] }, { text: "a ".repeat(70), refs: [1] }] }, { title: "E", items: [] }] }, { max: 4 });
  assert.equal(bad.ok, false);
  for (const re of [/no block numbers/, /no links/, /#9 is not a block/, /cites no block/, /words, limit/, /speaks as a participant/, /no items/]) assert.ok(bad.errors.some((e) => re.test(e)), String(re));
  assert.equal(validateDigest({}, { max: 1 }).ok, false); assert.equal(validateDigest({ sections: [] }, { max: 1 }).ok, true);
});

test("render: refs become real wikilinks to transcript blocks; stats count what is cited", () => {
  const { root, w } = mk(); w("2026-08-29", "a", "c.md", body(1));
  const blocks = loadBlocks(root, writerDays(root, ["a"]).days[0].files);
  const secs = mergeSections([[{ title: "Plans", items: [{ text: "Class at 8am.", refs: [1] }] }], [{ title: "plans", items: [{ text: "Reminder set.", refs: [2, 2] }] }]]);
  assert.equal(secs.length, 1);
  const r = renderDigest(secs, blocks, { date: "2026-08-29", writer: "a", variant: "v", model: "m", generated: "2026-08-30T00:10:00Z", input: "x" });
  assert.match(r.markdown, /kind: digest/); assert.ok(r.markdown.includes(`- Class at 8am. [[${currentMap().transcripts}/2026/08/29/a/c#^d-1]]`)); assert.match(r.markdown, /\^l-1\]\] \^002$/m); assert.match(r.markdown, / \^001$/m);
  assert.equal(r.stats.blocksCited, 2); assert.equal(digestRel(currentMap(), "2026-08-29", "a"), "20-Daily/Digests/2026/08/29/a.md".replace("20-Daily/Digests", currentMap().daily));
});

test("runDigest: the tool rejects bad refs and refs outside the chunk; an accepted answer renders; the prompt variants load", async () => {
  const { root, w } = mk(); w("2026-08-29", "a", "c.md", body(1));
  const day = writerDays(root, ["a"]).days[0], seen = [];
  const open = (answer) => async ({ factory, systemPrompt }) => { const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); seen.push(systemPrompt); return { session: { prompt: async (m) => { seen.push(m); await tools.submit_digest.execute("i", { sections: answer }); } }, dispose() {} }; };
  await assert.rejects(() => runDigest({ root, day, open: open([{ title: "T", items: [{ text: "x", refs: [7] }] }]) }), /not a block you were shown/);
  const r = await runDigest({ root, day, variant: "chronicle", open: open([{ title: "Timeline", items: [{ text: "00:05 David has a class at 8am.", refs: [1] }] }]) });
  assert.equal(r.ok, true); assert.match(r.markdown, /## Timeline/); assert.match(seen.at(-2), /CHRONICLE/); assert.match(seen.at(-1), /#1 David 00:05/);
  assert.deepEqual(listVariants(), ["actionable", "chronicle", "eventlog", "memory", "minutes", "topics"]);
  assert.throws(() => loadPrompt("../etc"), /unknown digest variant/);
});

test("noise blocks (emoji only) are never shown to the model, and a day of only noise needs no model call", async () => {
  const { root, w } = mk();
  w("2026-08-29", "a", "c.md", "---\n---\n" + T("David", "2026-08-29T00:05:55-05:00", "Real words here.", "r-1") + T("Lumen", "2026-08-29T00:06:00-05:00", "❤️👍", "n-1") + T("David", "2026-08-29T00:07:00-05:00", "More real words.", "r-2"));
  w("2026-08-30", "a", "c.md", "---\n---\n" + T("Lumen", "2026-08-30T00:06:00-05:00", "👍", "n-2"));
  const days = writerDays(root, ["a"]).days, seen = [];
  const open = async ({ factory }) => { const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); return { session: { prompt: async (m) => { seen.push(m); await tools.submit_digest.execute("i", { sections: [{ title: "T", items: [{ text: "David said things.", refs: [3] }] }] }); } }, dispose() {} }; };
  const r = await runDigest({ root, day: days[0], open });
  assert.equal(r.stats.noise, 1); assert.doesNotMatch(seen[0], /❤️/); assert.match(seen[0], /#3 David/); assert.ok(r.markdown.includes("noise_blocks: 1"));
  const none = await runDigest({ root, day: days[1], open: async () => { throw new Error("must not call"); } });
  assert.equal(none.empty, true);
});
