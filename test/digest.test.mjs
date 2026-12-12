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
  assert.match(r.markdown, /kind: digest/); assert.ok(r.markdown.includes(`- PLANS: Class at 8am. [[${currentMap().transcripts}/2026/08/29/a/c#^d-1]]`)); assert.match(r.markdown, /\^l-1\]\] \^002$/m); assert.match(r.markdown, / \^001$/m);
  assert.equal(r.stats.blocksCited, 2); assert.equal(digestRel(currentMap(), "2026-08-29", "a"), "20-Daily/Digests/2026/08/29/a.md".replace("20-Daily/Digests", currentMap().daily));
});

test("runDigest: the tool rejects bad refs and refs outside the chunk; an accepted answer renders; the prompt variants load", async () => {
  const { root, w } = mk(); w("2026-08-29", "a", "c.md", body(1));
  const day = writerDays(root, ["a"]).days[0], seen = [];
  const open = (answer) => async ({ factory, systemPrompt }) => { const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); seen.push(systemPrompt); return { session: { prompt: async (m) => { seen.push(m); await tools.submit_digest.execute("i", { sections: answer }); } }, dispose() {} }; };
  await assert.rejects(() => runDigest({ root, day, open: open([{ title: "T", items: [{ text: "x", refs: [7] }] }]) }), /not a block you were shown/);
  const r = await runDigest({ root, day, variant: "chronicle", open: open([{ title: "Timeline", items: [{ text: "00:05 David has a class at 8am.", refs: [1] }] }]) });
  assert.equal(r.ok, true); assert.match(r.markdown, /^- TIMELINE: 00:05 David has a class/m); assert.doesNotMatch(r.markdown, /^#{2,} /m, "no section headers in a digest"); assert.match(seen.at(-2), /CHRONICLE/); assert.match(seen.at(-1), /#1 David 00:05/);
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

import { digestDay, DEFAULT_VARIANT } from "../src/digest.mjs";

test("digestDay is append-only: writes once, appends late arrivals with continuing ids, refuses to touch a changed history, stubs a noise-only day", async () => {
  assert.equal(DEFAULT_VARIANT, "memory");
  const { root, map, w } = mk();
  const f = w("2026-08-29", "a", "c.md", body(1));
  const day = () => writerDays(root, ["a"]).days[0], rel = digestRel(map, "2026-08-29", "a"), abs = path.join(root, rel);
  const open = (items) => async ({ factory }) => { const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); return { session: { prompt: async (m) => { await tools.submit_digest.execute("i", { sections: [{ title: "Events", items: items(m) }] }); } }, dispose() {} }; };
  const one = (text, ref) => () => [{ text, refs: [ref] }];
  const r1 = await digestDay({ root, day: day(), open: open(one("David has a class at 8am.", 1)) });
  assert.equal(r1.status, "written"); assert.equal(fs.readFileSync(abs, "utf8").match(/ \^(\d{3})$/gm).join(","), " ^001");
  assert.match(fs.readFileSync(abs, "utf8"), /^blocks: 2$/m); assert.match(fs.readFileSync(abs, "utf8"), /^blocks_hash: [0-9a-f]{16}$/m);
  assert.equal((await digestDay({ root, day: day(), open: open(() => { throw new Error("must not call"); }) })).status, "unchanged");
  // late arrival: two more blocks arrive; only they are shown to the model, ids continue
  fs.appendFileSync(f, T("David", "2026-08-29T09:00:00-05:00", "Haircut at 11:15.", "d-late") + T("Lumen", "2026-08-29T09:01:00-05:00", "Reminder set.", "l-late"));
  const seen = [];
  const r2 = await digestDay({ root, day: day(), open: open((m) => { seen.push(m); return [{ text: "David has a haircut at 11:15.", refs: [3] }]; }) });
  assert.equal(r2.status, "appended"); assert.doesNotMatch(seen[0], /Pound class/); assert.match(seen[0], /#3 David/);
  const t2 = fs.readFileSync(abs, "utf8");
  assert.match(t2, /## Late arrivals \(.*blocks 3 to 4\)/); assert.match(t2, /^- EVENT: David has a haircut at 11:15\. \[\[.*#\^d-late\]\] \^002$/m);
  assert.match(t2, /^blocks: 4$/m); assert.ok(t2.includes("David has a class at 8am."), "earlier text is never rewritten");
  // history edited: nothing is written
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("Pound class at 8am.", "Pound class at 9am."));
  const before = fs.readFileSync(abs, "utf8");
  assert.equal((await digestDay({ root, day: day(), open: open(() => { throw new Error("must not call"); }) })).status, "changed-history");
  assert.equal(fs.readFileSync(abs, "utf8"), before);
  // a day of only noise still gets its stub (one digest per transcript day), with no model call
  w("2026-08-30", "a", "c.md", "---\n---\n" + T("Lumen", "2026-08-30T00:06:00-05:00", "👍", "n-9"));
  const d2 = writerDays(root, ["a"]).days.find((d) => d.date === "2026-08-30");
  assert.equal((await digestDay({ root, day: d2, open: open(() => { throw new Error("must not call"); }) })).status, "written");
  assert.match(fs.readFileSync(path.join(root, digestRel(map, "2026-08-30", "a")), "utf8"), /Nothing worth keeping\./);
});

import { runNightly } from "../src/digest.mjs";

test("runNightly: only this host's writers, oldest and newest due day, ledger remembers, changed history becomes one question", async () => {
  const { root, map, w } = mk();
  for (const d of ["2026-08-27", "2026-08-28", "2026-08-29"]) w(d, "mine", "c.md", body(d));
  w("2026-08-28", "theirs", "c.md", body("x"));
  const calls = [], open = async ({ factory }) => { const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); return { session: { prompt: async (m) => { calls.push(m); await tools.submit_digest.execute("i", { sections: [{ title: "Events", items: [{ text: "David has a class.", refs: [1] }] }] }); } }, dispose() {} }; };
  const ledger = {};
  const r = await runNightly({ root, writers: ["mine"], ledger, today: "2026-08-30", open });
  assert.equal(r.written, 2); assert.equal(r.foreign, 1); assert.equal(calls.length, 2);                       // oldest (27th) and newest (29th); 28th waits
  assert.ok(fs.existsSync(path.join(root, digestRel(map, "2026-08-27", "mine")))); assert.equal(fs.existsSync(path.join(root, digestRel(map, "2026-08-28", "theirs"))), false);
  assert.equal(Object.keys(ledger).length, 2);
  const r2 = await runNightly({ root, writers: ["mine"], ledger, today: "2026-08-30", open }); assert.equal(r2.written, 1);   // the 28th drains next night
  assert.equal((await runNightly({ root, writers: ["mine"], ledger, today: "2026-08-30", open })).written, 0);
  // an edit to digested history: one open question, nothing rewritten, no repeat on the next night
  const f = path.join(root, map.transcripts, "2026/08/27/mine/c.md"); fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("Pound class at 8am.", "Pound class at 9am."));
  const r3 = await runNightly({ root, writers: ["mine"], ledger, today: "2026-08-30", open }); assert.equal(r3.changed, 1);
  const q = path.join(root, map.registry, "Questions/digest-2026-08-27-mine.md"); assert.match(fs.readFileSync(q, "utf8"), /status: open/);
  await runNightly({ root, writers: ["mine"], ledger, today: "2026-08-30", open }); assert.equal(fs.readdirSync(path.dirname(q)).length, 1);
});

// ---- own writers by prefix (agents made after the host was declared) ------------------------------------------------------------

test("prefix: every <host>-<tenant>-<agent> folder is this host's own; other prefixes, look-alikes and bad names stay foreign", () => {
  const { root, w } = mk();
  for (const wr of ["hive-maple-juniper", "hive-maple-concierge", "hive-maplex-bob", "hive-other-ana", "hive-maple-"]) w("2026-08-29", wr, "c.md", body(wr));
  const r = writerDays(root, [], { prefix: "hive-maple" });
  assert.deepEqual(r.days.map((d) => d.writer), ["hive-maple-concierge", "hive-maple-juniper"]);
  assert.deepEqual(r.foreign, ["hive-maple-", "hive-maplex-bob", "hive-other-ana"]);
  assert.deepEqual(writerDays(root, ["hive-other-ana"], { prefix: "" }).days.map((d) => d.writer), ["hive-other-ana"], "no prefix: only the declared list, as before");
});

test("runNightly with a prefix digests a new agent's yesterday, skips an agent with no transcript, and never writes a foreign agent's digest", async () => {
  const { root, map, w } = mk();
  w("2026-08-29", "hive-maple-juniper", "cli-local.md", body("a"));         // yesterday: digested
  w("2026-08-30", "hive-maple-juniper", "cli-local.md", body("today"));     // today: not final
  w("2026-08-29", "hive-other-ana", "c.md", body("x"));                     // another server's agent, arrived by sync
  const calls = [], open = async ({ factory }) => { const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); return { session: { prompt: async (m) => { calls.push(m); await tools.submit_digest.execute("i", { sections: [{ title: "Events", items: [{ text: "David has a class.", refs: [1] }] }] }); } }, dispose() {} }; };
  const ledger = {};
  const r = await runNightly({ root, writers: [], prefix: "hive-maple", ledger, today: "2026-08-30", open });
  assert.equal(r.written, 1); assert.equal(calls.length, 1); assert.equal(r.foreign, 1);
  assert.ok(fs.existsSync(path.join(root, digestRel(map, "2026-08-29", "hive-maple-juniper"))));
  assert.equal(fs.existsSync(path.join(root, digestRel(map, "2026-08-29", "hive-other-ana"))), false);
  assert.equal(fs.existsSync(path.join(root, digestRel(map, "2026-08-30", "hive-maple-juniper"))), false);
  const quiet = await runNightly({ root, writers: [], prefix: "hive-maple", ledger, today: "2026-08-30", open: async () => { throw new Error("no model may be woken"); } });
  assert.equal(quiet.written + quiet.appended + quiet.failed, 0);       // nothing new: nothing runs
});

test("typed lines: every item is one line that starts with its type, in the section order; long items are never wrapped; an unknown title becomes its own label", () => {
  const { root, w } = mk(); w("2026-08-29", "a", "c.md", body(1));
  const blocks = loadBlocks(root, writerDays(root, ["a"]).days[0].files);
  const long = "David Markham-Jones views firearms as toys (similar to jetskis) for entertainment, provided the user is responsible, and says so at length " + "word ".repeat(40);
  const r = renderDigest([{ title: "Preferences", items: [{ text: long, refs: [1] }] }, { title: "Open questions", items: [{ text: "Eye appointment.", refs: [2] }] }, { title: "Facts", items: [{ text: "Lives in Nashville.", refs: [1] }] }], blocks, { date: "2026-08-29", writer: "a", variant: "v", model: "m", generated: "x", input: "x" });
  const items = r.markdown.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((l) => l.split(":")[0]), ["- PREFERENCE", "- OPEN-QUESTIONS", "- FACT"]);
  assert.ok(items[0].length > 300 && !items[0].includes("\n"), "a long item stays on one line");
  assert.match(items[2], / \^003$/);
});
