import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claim } from "../src/claim.mjs";
import { runDigest, writerDays } from "../src/digest.mjs";
import { parseDaily } from "../src/weekly.mjs";
import { parseMentions, mergeMentions, cleanMention } from "../src/mentions.mjs";
import { runRecords, pendingMentions } from "../src/entity-records.mjs";
import { currentMap } from "../src/vault-map.mjs";

const map = currentMap();
const T = (who, body, id) => `> **${who} — 2026-08-29T10:00:00-05:00**\n> ${body}\n\n^${id}\n\n`;
const mk = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ent-"));
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  put(`${map.transcripts}/2026/08/29/a/c.md`, "---\n---\n" + T("David", "Grace Davis moved to Austin.", "d-1") + T("David", "Say hello to Bri.", "d-2"));
  claim(path.join(root, map.transcripts, "2026/08/29/a"));
  return { root, put, read: (rel) => fs.readFileSync(path.join(root, rel), "utf8") };
};
// a stand-in model: calls the tool once with `answer(prompt)`
const open = (tool, answer, seen = []) => async ({ factory, systemPrompt }) => {
  const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) });
  return { session: { prompt: async (m) => { seen.push(systemPrompt + m); await tools[tool].execute("i", answer(m)); } }, dispose() {} };
};
const digest = (root, entities, extra = {}) => runDigest({ root, day: writerDays(root, ["a"]).days[0], open: open("submit_digest", () => ({ sections: [{ title: "Facts", items: [{ text: "Grace Davis moved to Austin.", refs: [1] }] }], entities })), ...extra });
const grace = { name: "Grace Davis", kind: "People", refs: [1] };

test("digest: entity lines are written with code-made links, only when asked for, and the weekly pass skips them", async () => {
  const { root } = mk();
  const r = await digest(root, [grace, { name: "grace davis", kind: "People", refs: [1] }], { entities: true });
  assert.equal(r.ok, true);
  assert.match(r.markdown, new RegExp(`^- ENTITY: \\[\\[Grace Davis\\]\\] \\(People\\) \\[\\[${map.transcripts}/2026/08/29/a/c#\\^d-1\\]\\] \\^002$`, "m"));
  assert.equal(parseMentions(r.markdown).length, 1);
  assert.deepEqual(parseDaily(r.markdown).map((l) => l.seq), [1]);
  assert.doesNotMatch((await digest(root, [grace])).markdown, /ENTITY/);
});

test("digest: a name no cited block says, or an unknown kind, is rejected", async () => {
  const { root } = mk();
  for (const bad of [{ name: "Ginger Meeks", kind: "People", refs: [1] }, { name: "Grace Davis", kind: "Person", refs: [1] }]) {
    const r = await digest(root, [bad], { entities: true });
    assert.equal(r.ok, false); assert.equal(r.failure.class, "rejected");
  }
  assert.equal(cleanMention("[[Grace]] | x#^y"), "Grace x y");
  assert.equal(mergeMentions([{ name: "gracie", kind: "Things", refs: [1] }], [{ name: "Grace Davis", kind: "People", aliases: ["Gracie"] }])[0].name, "Grace Davis");
});

test("records: lasting news makes a page and is appended once; a passing mention makes none", async () => {
  const { root, put, read } = mk();
  const rel = `${map.daily}/2026/08/29/a.md`;
  put(rel, (await digest(root, [grace, { name: "Bri", kind: "People", refs: [2] }], { entities: true })).markdown);
  const answer = (m) => ({ lines: m.includes("SUBJECT: Grace") ? [{ text: "Grace Davis moved to Austin.", refs: [1] }] : [] });
  const done = {}, run = () => runRecords({ root, done, today: "2026-08-30", open: open("submit_record", answer) });
  assert.deepEqual(await run(), { looked: 2, updated: 0, created: 1, nothing: 1, skipped: 0, failed: 0, left: 0 });
  const page = `${map.entities}/People/Grace Davis.md`;
  assert.match(read(page), /^- 2026-08-29: Grace Davis moved to Austin\. \[\[.+#\^d-1\]\] \^001$/m);
  assert.equal(fs.existsSync(path.join(root, `${map.entities}/People/Bri.md`)), false);
  assert.equal(pendingMentions(root, done).length, 0);
  assert.equal((await run()).looked, 0);
});

test("records: what a person wrote is kept, generated pages are left alone, and two pages of one name become a question", async () => {
  const { root, put, read } = mk();
  put(`${map.daily}/2026/08/29/a.md`, (await digest(root, [grace], { entities: true })).markdown);
  const answer = () => ({ lines: [{ text: "Grace Davis moved to Austin.", refs: [1] }] });
  const run = () => runRecords({ root, done: {}, today: "2026-08-30", open: open("submit_record", answer) });
  const page = `${map.entities}/People/Grace Davis.md`;
  put(page, "# Grace Davis\n\nMy sister's friend.\n");
  assert.equal((await run()).updated, 1);
  assert.match(read(page), /^# Grace Davis\n\nMy sister's friend\.\n\n- 2026-08-29: /);
  put(page, "---\ngenerated: true\n---\n# Grace Davis\n");
  assert.equal((await run()).skipped, 1);
  put(`${map.entities}/Places/Grace Davis.md`, "# Grace Davis\n");
  assert.equal((await run()).skipped, 1);
  assert.equal(fs.existsSync(path.join(root, map.registry, "Questions", "entity-grace-davis.md")), true);
});
