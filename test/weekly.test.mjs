import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { previewWeek, relinkWeekly, weekOf, weeklyRel, parseDaily, dailyDigests, pendingDays, validateWeek, weekDay, runWeekly } from "../src/weekly.mjs";
import { digestRel } from "../src/digest.mjs";
import { currentMap } from "../src/vault-map.mjs";

const map = currentMap(), W = "hive-t-lumen";
const line = (n, text) => `- FACT: ${text} [[T/x#^a${n}]] [[T/x#^b${n}]] ^${String(n).padStart(3, "0")}`;
function vault(days) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wk-"));
  for (const [date, lines] of Object.entries(days)) put(root, date, lines);
  return root;
}
function put(root, date, lines) {
  const f = path.join(root, digestRel(map, date, W));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `---\nkind: digest\n---\n\n# Digest\n\n${lines.join("\n")}\n`);
}
const seen = [];
const open = (sentences) => async ({ factory }) => { const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); return { session: { prompt: async (m) => { seen.push(m); await tools.submit_week.execute("i", { sentences }); } }, dispose() {} }; };
const never = async () => { throw new Error("must not call"); };

test("weeks start on Monday", () => {
  assert.deepEqual(weekOf("2026-12-21"), { monday: "2026-12-21", index: 0, id: "mon" });
  assert.deepEqual(weekOf("2026-12-27"), { monday: "2026-12-21", index: 6, id: "sun" });
  assert.equal(weeklyRel(map, "2026-12-21", W), `${map.weekly}/2026/Week Beginning 2026-12-21/${W}.md`);
});

test("a day's block is prose from the daily lines, citing their transcript links; days stay in order", async () => {
  const root = vault({ "2026-12-22": [line(1, "The roof was repaired.")], "2026-12-21": [line(1, "The owner rested.")] });
  const [mon, tue] = dailyDigests(root, [W]);
  await weekDay({ root, digest: tue, open: open([{ text: "The roof was repaired.", refs: [1] }]) });
  await weekDay({ root, digest: mon, open: open([{ text: "The owner rested.", refs: [1] }]) });
  const md = fs.readFileSync(path.join(root, weeklyRel(map, "2026-12-21", W)), "utf8");
  assert.ok(md.includes(`> ## Monday 2026-12-21\n> The owner rested. [[${map.daily}/2026/12/21/${W}#^001]]\n\n^mon\n`));
  assert.ok(md.indexOf("^mon") < md.indexOf("^tue"));
  assert.ok(md.includes('covered: {"tue":1,"mon":1}'));
  assert.equal((await weekDay({ root, digest: mon, open: never })).status, "unchanged");
  assert.ok(md.includes("week_ending: 2026-12-27\n") && md.includes("days: 2\n") && md.includes(`  - "[[${map.daily}/2026/12/21/${W}]]"`));
  const before = md;
  const p = await previewWeek({ root, digests: [mon, tue], date: "2026-12-23", writer: W, open: open([{ text: "Again.", refs: [1] }]) });
  assert.ok(p.markdown.includes("^mon") && p.markdown.includes("^tue") && !p.failures.length);
  assert.equal(fs.readFileSync(path.join(root, weeklyRel(map, "2026-12-21", W)), "utf8"), before);
});

test("late daily lines are added to the day's block; what was written is not rewritten", async () => {
  const root = vault({ "2026-12-21": [line(1, "First.")] });
  await weekDay({ root, digest: dailyDigests(root, [W])[0], open: open([{ text: "First.", refs: [1] }]) });
  put(root, "2026-12-21", [line(1, "First."), "", "## Late arrivals", "", line(2, "Second.")]);
  assert.equal(pendingDays(root, dailyDigests(root, [W]), { today: "2026-12-28" }).length, 1);
  seen.length = 0;
  const r = await weekDay({ root, digest: dailyDigests(root, [W])[0], open: open([{ text: "Second.", refs: [1] }]) });
  assert.equal(r.status, "appended");
  assert.ok(!seen[0].includes("First."));
  const day = `[[${map.daily}/2026/12/21/${W}`;
  assert.ok(r.markdown.includes(`> First. ${day}#^001]]\n>\n> Second. ${day}#^002]]\n\n^mon`));
});

test("an empty day needs no model; today is not due; a nightly pass takes the oldest and newest; --all takes the rest", async () => {
  const root = vault({ "2026-12-21": ["Nothing worth keeping."], "2026-12-22": [line(1, "a.")], "2026-12-23": [line(1, "b.")], "2026-12-24": [line(1, "c.")] });
  const digests = dailyDigests(root, [], { prefix: "hive-t" });
  assert.deepEqual(pendingDays(root, digests, { today: "2026-12-24" }).map((d) => d.date), ["2026-12-21", "2026-12-23"]);
  assert.equal(pendingDays(root, digests, { today: "2026-12-24", all: true }).length, 3);
  const r = await weekDay({ root, digest: digests[0], open: never });
  assert.ok(r.markdown.includes("> Nothing notable.\n\n^mon"));
  const out = await runWeekly({ root, writers: [W], today: "2026-12-25", all: true, open: open([{ text: "Something.", refs: [1] }]) });
  assert.equal(out.written, 3);
  put(root, "2026-12-26", [line(1, "d.")]);
  put(root, "2026-12-27", [line(1, "e.")]);
  const one = await runWeekly({ root, writers: [W], today: "2026-12-30", date: "2026-12-27", open: open([{ text: "Something.", refs: [1] }]) });
  assert.equal(one.written + one.appended, 1);
});

test("selectivity and citations are enforced; a failed day writes nothing", async () => {
  assert.ok(!validateWeek({ sentences: Array(6).fill({ text: "x.", refs: [1] }) }, { max: 1 }).ok);
  assert.ok(!validateWeek({ sentences: [{ text: "You rested.", refs: [1] }] }, { max: 1 }).ok);
  assert.ok(!validateWeek({ sentences: [{ text: "x.", refs: [2] }] }, { max: 1 }).ok);
  assert.equal(parseDaily(line(1, "x.")).length, 1);
  const root = vault({ "2026-12-21": [line(1, "x.")] });
  const r = await weekDay({ root, digest: dailyDigests(root, [W])[0], open: open([{ text: "x.", refs: [9] }]) });
  assert.equal(r.status, "failed");
  assert.ok(!fs.existsSync(path.join(root, r.rel)));
});

test("relink points an old weekly file's transcript links at the daily lines, once", () => {
  const root = vault({ "2026-12-21": [line(1, "a."), line(2, "b.")] }), rel = weeklyRel(map, "2026-12-21", W), abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, "> ## Monday 2026-12-21\n> A. [[T/x#^a1]] [[T/x#^b1]] B. [[T/x#^a2]] C. [[T/x#^zz]]\n\n^mon\n");
  assert.deepEqual(relinkWeekly({ root, writers: [W] }), { files: 1, changed: 1, links: 2, unmatched: 1 });
  relinkWeekly({ root, writers: [W], write: true });
  const day = `[[${map.daily}/2026/12/21/${W}`;
  assert.ok(fs.readFileSync(abs, "utf8").includes(`> A. ${day}#^001]] B. ${day}#^002]] C. [[T/x#^zz]]`));
  assert.equal(relinkWeekly({ root, writers: [W] }).changed, 0);
});
