import test from "node:test";
import { claim } from "../src/claim.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadBreaker, parseModels, classifyError, isTransient, appendFailures, recentFailures, runNightly as runNight2, writerDays, dueDays, parseBlocks, loadBlocks, chunkBlocks, validateDigest, mergeSections, renderDigest, runDigest, inputHash, todayIn, digestRel, listVariants, loadPrompt } from "../src/digest.mjs";
import { currentMap } from "../src/vault-map.mjs";

const T = (who, ts, body, id) => `> **${who} — ${ts}**\n> ${body}\n\n^${id}\n\n`;
const mk = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dig-")), map = currentMap();
  fs.writeFileSync(path.join(root, ".stignore"), "(?d)DIGEST-ON-THIS-MACHINE.txt\n");
  const w = (date, writer, name, content) => { const [y, m, d] = date.split("-"); const f = path.join(root, map.transcripts, y, m, d, writer, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); claim(path.dirname(f)); return f; };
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
  const bad = await runDigest({ root, day, open: open([{ title: "T", items: [{ text: "x", refs: [7] }] }]) });
  assert.equal(bad.ok, false); assert.equal(bad.failure.class, "rejected"); assert.match(bad.failure.detail, /not a block you were shown/);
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

// ---- failure logging -------------------------------------------------------------------------------------------------------
const fake = (turn) => async ({ factory }) => { const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); const msgs = []; return { session: { messages: msgs, prompt: async () => { await turn(tools, msgs); } }, dispose() {} }; };
const nap = { backoffMs: [1, 1], sleep: async () => {} };
const setup = () => { const { root, w } = mk(); w("2026-08-29", "a", "c.md", body(1)); return { root, day: writerDays(root, ["a"]).days[0] }; };

test("failure classes: timeout, connection, http (with status), error; transient ones are retried", () => {
  assert.equal(classifyError(new Error("Request timed out")).class, "timeout");
  assert.equal(classifyError(new Error("getaddrinfo EAI_AGAIN prefixrouter")).class, "connection");
  assert.equal(classifyError(new Error("fetch failed")).class, "connection");
  const h = classifyError(new Error("502 Bad Gateway: upstream")); assert.equal(h.class, "http"); assert.equal(h.status, 502);
  assert.equal(classifyError(new Error("surprise")).class, "error");
  assert.equal(isTransient(h), true); assert.equal(isTransient({ class: "http", status: 400 }), false); assert.equal(isTransient({ class: "rejected" }), false); assert.equal(isTransient({ class: "no-submission" }), false);
  assert.ok(classifyError(new Error("x ".repeat(500))).detail.length <= 160, "details are clipped");
});

test("no-submission: the model answered but never called submit_digest: one call, no retry, the class and the sizes are recorded (no text)", async () => {
  const { root, day } = setup(); let calls = 0;
  const r = await runDigest({ root, day, ...nap, open: fake(async (_t, msgs) => { calls++; msgs.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Here is a summary: SECRET-WORDS" }] }); }) });
  assert.equal(r.ok, false); assert.equal(calls, 1); assert.equal(r.failure.class, "no-submission"); assert.match(r.failure.detail, /\(\d+ chars, 0 tool call/);
  assert.ok(!JSON.stringify(r).includes("SECRET-WORDS"), "the model's words are not kept");
});

test("a provider error shown only in the session (stopReason error) is classified; a transient one is retried then succeeds, and the attempt is recorded", async () => {
  const { root, day } = setup(); let n = 0;
  const r = await runDigest({ root, day, ...nap, open: fake(async (tools, msgs) => {
    if (++n === 1) { msgs.push({ role: "assistant", stopReason: "error", errorMessage: "502 Bad Gateway", content: [] }); return; }
    await tools.submit_digest.execute("i", { sections: [{ title: "Events", items: [{ text: "David has a class.", refs: [1] }] }] });
  }) });
  assert.equal(r.ok, true); assert.equal(n, 2); assert.equal(r.attempts.length, 1); assert.equal(r.attempts[0].class, "http"); assert.equal(r.attempts[0].status, 502); assert.equal(r.attempts[0].attempt, 1);
});

test("a thrown connection error is retried to the limit, then fails with the class; a rejected answer is not retried", async () => {
  const { root, day } = setup(); let n = 0;
  const r = await runDigest({ root, day, ...nap, open: async () => { n++; throw new Error("connect ECONNREFUSED 10.0.0.1:8787"); } });
  assert.equal(r.ok, false); assert.equal(n, 3); assert.equal(r.failure.class, "connection"); assert.equal(r.attempts.length, 3);
  let m = 0;
  const r2 = await runDigest({ root, day, ...nap, open: fake(async (tools) => { m++; try { await tools.submit_digest.execute("i", { sections: [{ title: "T", items: [{ text: "x", refs: [9] }] }] }); } catch { /* the model sees the rejection */ } }) });
  assert.equal(m, 1); assert.equal(r2.failure.class, "rejected"); assert.ok(r2.failure.rejections.length >= 1);
});

test("runNightly lists the failures (day, writer, class, attempts), keeps a history file, and a day that failed is not in the ledger", async () => {
  const { root, w } = mk(); w("2026-08-29", "hive-maple-a", "c.md", body(1));
  const failLog = path.join(root, "state", "digest-failures.jsonl"), ledger = {};
  const r = await runNight2({ root, writers: [], prefix: "hive-maple", ledger, today: "2026-08-30", failLog, ...nap, open: fake(async (_t, msgs) => { msgs.push({ role: "assistant", stopReason: "stop", content: [] }); }) });
  assert.equal(r.failed, 1); assert.equal(r.failures.length, 1);
  assert.deepEqual([r.failures[0].writer, r.failures[0].day, r.failures[0].class, r.failures[0].attempts], ["hive-maple-a", "2026-08-29", "no-submission", 1]);
  assert.deepEqual(ledger, {});
  const rows = recentFailures(failLog, 3600e3);
  assert.equal(rows.length, 1); assert.equal(rows[0].final, true); assert.equal(rows[0].class, "no-submission"); assert.equal(rows[0].writer, "hive-maple-a");
  assert.equal(recentFailures(failLog, 1, Date.now() + 10_000).length, 0, "old rows are not 'recent'");
});

test("the failure history rotates once at 64 KB and never throws", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fl-")), f = path.join(dir, "digest-failures.jsonl");
  const row = { at: new Date().toISOString(), class: "x", detail: "y".repeat(1000) };
  for (let i = 0; i < 80; i++) appendFailures(f, [row]);
  assert.ok(fs.existsSync(f + ".1")); assert.ok(fs.statSync(f).size < 70 * 1024);
  assert.doesNotThrow(() => appendFailures(path.join(f, "x", "y.jsonl"), [row]));
});

test("model chain: the first model that works writes the digest; a failed one is not retried and is remembered for the pass; the last is retried; the front matter names the writer", async () => {
  const { root, day } = setup(); const seen = [];
  const open = ({ down }) => async ({ factory, model }) => { seen.push(model); if (down.includes(model)) throw new Error("connect ECONNREFUSED"); const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); return { session: { messages: [], prompt: async () => { await tools.submit_digest.execute("i", { sections: [{ title: "Events", items: [{ text: "David has a class.", refs: [1] }] }] }); } }, dispose() {} }; };
  assert.deepEqual(parseModels(" strata-local => role/cheap-worker "), ["strata-local", "role/cheap-worker"]);
  const skipModels = new Set();
  const r = await runDigest({ root, day, ...nap, model: "strata-local=>role/cheap-worker", skipModels, open: open({ down: ["strata-local"] }) });
  assert.equal(r.ok, true); assert.equal(r.usedModel, "role/cheap-worker"); assert.match(r.markdown, /model: "role\/cheap-worker"/);
  assert.deepEqual(seen, ["strata-local", "role/cheap-worker"], "the failed first model got one try, no back-off retries");
  assert.equal(r.attempts.length, 1); assert.equal(r.attempts[0].model, "strata-local"); assert.equal(r.attempts[0].class, "connection");
  seen.length = 0;
  await runDigest({ root, day, ...nap, model: "strata-local=>role/cheap-worker", skipModels, open: open({ down: ["strata-local"] }) });
  assert.deepEqual(seen, ["role/cheap-worker"], "a model known to be down is skipped for the rest of the pass");
  seen.length = 0;
  const up = await runDigest({ root, day, ...nap, model: "strata-local=>role/cheap-worker", open: open({ down: [] }) });
  assert.equal(up.usedModel, "strata-local"); assert.deepEqual(seen, ["strata-local"]); assert.equal(up.attempts.length, 0);
  seen.length = 0;
  const none = await runDigest({ root, day, ...nap, model: "a=>b", open: open({ down: ["a", "b"] }) });
  assert.equal(none.ok, false); assert.equal(seen.filter((m) => m === "b").length, 3, "the last model is retried as usual"); assert.equal(none.failure.model, "b");
});

test("circuit breaker: a chain's down model is not tried again across passes until the cool-down ends; then one probe; success closes it", async () => {
  const { root, w } = mk(); w("2026-08-27", "hive-maple-a", "c.md", body(1)); w("2026-08-28", "hive-maple-a", "c.md", body(2));
  const breakerFile = path.join(root, "state", "digest-breaker.json"), seen = [];
  let down = true;
  const open = async ({ factory, model }) => { seen.push(model); if (model === "strata" && down) throw new Error("connect ECONNREFUSED"); const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); return { session: { messages: [], prompt: async () => { await tools.submit_digest.execute("i", { sections: [{ title: "Events", items: [{ text: "David has a class.", refs: [1] }] }] }); } }, dispose() {} }; };
  const run = (nowIso, ledger = {}) => runNight2({ root, writers: [], prefix: "hive-maple", ledger, today: "2026-08-30", model: "strata=>cheap", breakerFile, now: new Date(nowIso), ...nap, open });
  const r1 = await run("2026-08-30T03:00:00Z");
  assert.equal(r1.written, 2); assert.deepEqual(seen, ["strata", "cheap", "cheap"], "strata tried once, then skipped for the second day of the same pass");
  assert.ok(loadBreaker(breakerFile).strata, "the breaker is open");
  fs.rmSync(path.join(root, currentMap().daily), { recursive: true, force: true }); seen.length = 0;
  await run("2026-08-30T03:05:00Z");
  assert.deepEqual(seen, ["cheap", "cheap"], "five minutes later strata is not tried at all");
  fs.rmSync(path.join(root, currentMap().daily), { recursive: true, force: true }); seen.length = 0; down = false;
  await run("2026-08-30T03:20:00Z");
  assert.equal(seen[0], "strata", "after the cool-down one probe is made"); assert.equal(seen.filter((m) => m === "strata").length, 2, "it worked, so the next day uses it too");
  assert.equal(loadBreaker(breakerFile).strata, undefined, "a successful probe closes the breaker");
});
