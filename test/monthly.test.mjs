import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monthSection, runMonthly, previewMonth, pendingSections, monthlyRel, sentencesOf, daysIn } from "../src/monthly.mjs";
import { weeklyRel, renderWeekly } from "../src/weekly.mjs";
import { digestRel } from "../src/digest.mjs";
import { currentMap } from "../src/vault-map.mjs";

const map = currentMap(), W = "hive-t-lumen", MON = "2026-06-29";
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const block = (day, ...texts) => `> ## ${day}\n> ${texts.map((t) => `${t} [[T/x#^a]] [[T/x#^b]]`).join(" ")}`;
function week(root, blocks) {
  const covered = Object.fromEntries(Object.keys(blocks).map((d) => [d, 1]));
  put(root, weeklyRel(map, MON, W), renderWeekly({ monday: MON, writer: W, covered, blocks, model: "m", generated: "2026-07-06T00:00:00Z", map }));
}
const fresh = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "mo-")); week(root, { tue: block("Tuesday", "In June."), wed: block("Wednesday", "In July."), fri: "> ## Friday\n> Nothing notable." }); return root; };
const seen = [];
const open = (sentences) => async ({ factory }) => { const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); return { session: { prompt: async (m) => { seen.push(m); await tools.submit_section.execute("i", { sentences }); } }, dispose() {} }; };
const never = async () => { throw new Error("must not call"); };

test("a week across a boundary has its own days in each month, under the same name", async () => {
  const root = fresh();
  assert.deepEqual(daysIn(MON, "2026-06").map((d) => d.id), ["mon", "tue"]);
  const due = pendingSections(root, [W], { today: "2026-07-06", all: true });
  assert.deepEqual(due.map((s) => [s.month, s.monday, s.first]), [["2026-06", MON, "2026-06-29"], ["2026-07", MON, "2026-07-01"]]);
  seen.length = 0;
  const june = await monthSection({ root, section: due[0], open: open([{ text: "In June.", refs: [1] }]) });
  assert.ok(seen[0].includes("(tue) In June.") && !seen[0].includes("In July."));
  const target = weeklyRel(map, MON, W).replace(/\.md$/, "");
  assert.ok(june.markdown.includes(`> ## Week Beginning ${MON}\n> In June. [[${target}#^tue]]\n\n^week-${MON}\n`));
  assert.ok(june.markdown.includes("# June 2026") && june.rel === monthlyRel(map, "2026-06", W));
  assert.equal((await monthSection({ root, section: due[0], open: never })).status, "unchanged");
});

test("a section waits for its last day in the month, and for the weekly to catch up", () => {
  const root = fresh();
  assert.deepEqual(pendingSections(root, [W], { today: "2026-07-01", all: true }).map((s) => s.month), ["2026-06"]);
  assert.equal(pendingSections(root, [W], { today: "2026-06-30", all: true }).length, 0);
  put(root, digestRel(map, "2026-07-02", W), "---\nkind: digest\n---\n\n- FACT: new [[T/x#^a]] ^001\n");
  assert.deepEqual(pendingSections(root, [W], { today: "2026-07-06", all: true }).map((s) => s.month), ["2026-06"]);
});

test("later weekly sentences are added; what was written is not rewritten; a preview writes nothing", async () => {
  const root = fresh();
  await runMonthly({ root, writers: [W], today: "2026-07-06", all: true, open: open([{ text: "First.", refs: [1] }]) });
  week(root, { tue: block("Tuesday", "In June."), wed: block("Wednesday", "In July.", "Added later.") });
  seen.length = 0;
  const out = await runMonthly({ root, writers: [W], today: "2026-07-07", all: true, open: open([{ text: "Second.", refs: [1] }]) });
  assert.equal(out.appended, 1);
  assert.ok(seen[0].includes("Added later.") && !seen[0].includes("In July."));
  const file = path.join(root, monthlyRel(map, "2026-07", W)), md = fs.readFileSync(file, "utf8");
  assert.ok(/> First\. \[\[[^\]]+#\^wed\]\]\n>\n> Second\. /.test(md));
  const p = await previewMonth({ root, writers: [W], writer: W, month: "2026-07", today: "2026-07-07", open: open([{ text: "Again.", refs: [1] }]) });
  assert.ok(p.markdown.includes("Again.") && !p.failures.length);
  assert.equal(fs.readFileSync(file, "utf8"), md);
});

test("an empty portion needs no model; the limits hold; a failed section writes nothing", async () => {
  assert.equal(sentencesOf("> ## Friday\n> Nothing notable.").length, 0);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mo-"));
  week(root, { mon: "> ## Monday\n> Nothing notable." });
  const r = await monthSection({ root, section: { month: "2026-06", monday: MON, writer: W }, open: never });
  assert.ok(r.markdown.includes("> Nothing notable."));
  const bad = fresh(), section = { month: "2026-06", monday: MON, writer: W };
  const f = await monthSection({ root: bad, section, open: open([{ text: "word ".repeat(81), refs: [1] }]) });
  assert.equal(f.status, "failed");
  assert.ok(!fs.existsSync(path.join(bad, f.rel)));
});
