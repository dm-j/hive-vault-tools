import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { quarterOf, quarterlyRel, quarterSection, pendingMonths, runQuarterly, previewQuarter, parseQuarterly } from "../src/quarterly.mjs";
import { renderMonthly, monthlyRel } from "../src/monthly.mjs";
import { currentMap } from "../src/vault-map.mjs";

const map = currentMap(), W = "hive-t-lumen";
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
function month(root, m, sections) {
  const covered = Object.fromEntries(Object.keys(sections).map((k) => [k, {}]));
  put(root, monthlyRel(map, m, W), renderMonthly({ month: m, writer: W, covered, sections, model: "m", generated: "2026-08-01T00:00:00Z", map }));
}
const sec = (monday, ...texts) => `> ## Week Beginning ${monday}\n> ${texts.map((t) => `${t} [[T/x#^tue]]`).join(" ")}`;
const fresh = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "qu-")); month(root, "2026-07", { "2026-07-06": sec("2026-07-06", "A job began."), "2026-07-13": sec("2026-07-13", "A system went live.") }); return root; };
const seen = [];
const open = (sentences) => async ({ factory }) => { const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) }); return { session: { prompt: async (m) => { seen.push(m); await tools.submit_month.execute("i", { sentences }); } }, dispose() {} }; };
const never = async () => { throw new Error("must not call"); };

test("quarters are calendar quarters", () => {
  assert.deepEqual(["2026-01", "2026-03", "2026-04", "2026-09", "2026-10", "2026-12"].map(quarterOf), ["2026-Q1", "2026-Q1", "2026-Q2", "2026-Q3", "2026-Q4", "2026-Q4"]);
  assert.equal(quarterlyRel(map, "2026-Q3", W), `${map.quarterly}/2026/2026-Q3/${W}.md`);
});

test("a month's section cites the monthly file and week sections", async () => {
  const root = fresh();
  assert.equal(pendingMonths(root, [W], { today: "2026-07-31" }).length, 0);
  const [s] = pendingMonths(root, [W], { today: "2026-08-01" });
  const r = await quarterSection({ root, section: s, open: open([{ text: "Work changed.", refs: [2, 1] }]) });
  const target = monthlyRel(map, "2026-07", W).replace(/\.md$/, "");
  assert.ok(r.markdown.includes(`> ## July 2026\n> Work changed. [[${target}#^week-2026-07-06]] [[${target}#^week-2026-07-13]]\n\n^july\n`));
  assert.ok(r.markdown.includes("# 2026 Q3") && r.rel === quarterlyRel(map, "2026-Q3", W));
  assert.deepEqual(Object.keys(parseQuarterly(r.markdown).sections), ["2026-07"]);
  assert.equal((await quarterSection({ root, section: s, open: never })).status, "unchanged");
});

test("later monthly sentences are added and a preview writes nothing", async () => {
  const root = fresh();
  await runQuarterly({ root, writers: [W], today: "2026-08-01", open: open([{ text: "First.", refs: [1] }]) });
  month(root, "2026-07", { "2026-07-06": sec("2026-07-06", "A job began.", "Added later."), "2026-07-13": sec("2026-07-13", "A system went live.") });
  seen.length = 0;
  assert.equal((await runQuarterly({ root, writers: [W], today: "2026-08-03", open: open([{ text: "Second.", refs: [1] }]) })).appended, 1);
  assert.ok(seen[0].includes("Added later.") && !seen[0].includes("A job began."));
  const file = path.join(root, quarterlyRel(map, "2026-Q3", W)), md = fs.readFileSync(file, "utf8");
  const p = await previewQuarter({ root, writers: [W], writer: W, quarter: "2026-Q3", today: "2026-08-03", open: open([{ text: "Again.", refs: [1] }]) });
  assert.ok(p.markdown.includes("Again.") && !p.failures.length);
  assert.equal(fs.readFileSync(file, "utf8"), md);
});

test("the limits are five sentences and 120 words", async () => {
  const root = fresh(), section = { month: "2026-07", writer: W };
  assert.equal((await quarterSection({ root, section, dryRun: true, open: open(Array(5).fill({ text: "x.", refs: [1] })) })).status, "written");
  assert.equal((await quarterSection({ root, section, open: open(Array(6).fill({ text: "x.", refs: [1] })) })).status, "failed");
  assert.ok(!fs.existsSync(path.join(root, quarterlyRel(map, "2026-Q3", W))));
});
