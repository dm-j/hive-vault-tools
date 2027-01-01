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
import { parseClaims, renderClaim, moveClaims, loadRulings } from "../src/claims.mjs";
import { runFull } from "../src/digest-full.mjs";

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
  assert.match(r.markdown, new RegExp(`^- ENTITY: \\[\\[Grace Davis\\]\\] \\(People\\) \\[\\[${map.transcripts}/2026/08/29/a/c#\\^d-1\\]\\] \\^001$`, "m"));
  assert.equal(parseMentions(r.markdown).length, 1);
  assert.deepEqual(parseDaily(r.markdown).map((l) => l.seq), [2]);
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

// a digest written by hand: one ENTITY line and one item per [name, item] pair, each citing its own transcript block
const daily = (date, rows) => {
  const t = (n) => `[[${map.transcripts}/${date.replaceAll("-", "/")}/a/c#^t-${n}]]`;
  const seq = (n) => String(n).padStart(3, "0");
  return ["# Digest", "", ...rows.map(([name], i) => `- ENTITY: [[${name}]] (People) ${t(i + 1)} ^${seq(i + 1)}`), "",
    ...rows.map(([, item], i) => `- FACT: ${item} ${t(i + 1)} ^${seq(rows.length + i + 1)}`), ""].join("\n");
};
const dailyRel = (date) => `${map.daily}/${date.replaceAll("-", "/")}/a.md`;
const dirOf = (name) => `${map.entities}/People/${name}`;
// claims every digest line shown, replacing the claim whose text `old` matches
const recorder = (seen = [], extra = () => ({})) => open("submit_record", (m) => {
  const lines = [...m.slice(m.indexOf("DIGEST LINES:")).matchAll(/^#(\d+) (.*)$/gm)];
  return { claims: lines.map(([, n, text]) => ({ text, refs: [Number(n)], ...extra(text, m) })) };
}, seen);

test("records: claims cite digest lines, a passing mention makes no page, and the page gets its own folder", async () => {
  const { root, put, read } = mk();
  put(dailyRel("2026-08-29"), daily("2026-08-29", [["Grace Davis", "Grace Davis moved to Austin."], ["Bri", "Lumen said hello to Bri."]]));
  const answer = (m) => ({ claims: m.includes("SUBJECT: Grace") ? [{ text: "Grace Davis moved to Austin.", refs: [1] }] : [] });
  const done = {}, run = () => runRecords({ root, done, today: "2026-08-30", open: open("submit_record", answer) });
  assert.deepEqual(await run(), { looked: 2, updated: 0, created: 1, nothing: 1, skipped: 0, failed: 0, left: 0, moved: 0 });
  const [c] = parseClaims(read(`${dirOf("Grace Davis")}/Grace Davis.md`));
  assert.equal(c.text, "Grace Davis moved to Austin.");
  assert.equal(c.source, `[[${map.daily}/2026/08/29/a#^003]]`);
  assert.equal(fs.existsSync(path.join(root, dirOf("Bri"))), false);
  assert.equal(pendingMentions(root, done).length, 0);
});

test("records: a newer claim replaces an older one, which moves to History; something true earlier replaces nothing", async () => {
  const { root, put, read } = mk();
  put(dailyRel("2026-08-01"), daily("2026-08-01", [["Sam Lee", "Sam Lee lives in Austin."]]));
  put(dailyRel("2026-08-02"), daily("2026-08-02", [["Sam Lee", "Sam Lee lives in Boston."]]));
  put(dailyRel("2026-08-03"), daily("2026-08-03", [["Sam Lee", "Sam Lee lived in Dallas."]]));
  const replaceAll = (text, m) => ({ replaces: [...m.matchAll(/^(c-[0-9a-f]{10}) /gm)].map((x) => x[1]), ...(text.includes("Dallas") ? { since: "2019" } : {}) });
  const r = await runRecords({ root, done: {}, today: "2026-09-01", open: recorder([], replaceAll) });
  assert.equal(r.failed, 0);
  const page = read(`${dirOf("Sam Lee")}/Sam Lee.md`), history = read(`${dirOf("Sam Lee")}/Sam Lee - History.md`);
  assert.deepEqual(parseClaims(page).map((c) => c.text), ["Sam Lee lives in Boston.", "Sam Lee lived in Dallas."]);
  assert.match(page, /^- \[\[Sam Lee - History\]\]/m);
  assert.match(history, new RegExp(`^> SUPERSEDED by \\[\\[Sam Lee#\\^${parseClaims(page)[0].id}\\]\\] · 2026-08-01 · Sam Lee lives in Austin\\.$`, "m"));
});

test("unpicking: a claim moved by hand becomes a ruling that fixes the digest link and survives a rebuild", async () => {
  const { root, put, read } = mk();
  put(dailyRel("2026-08-01"), daily("2026-08-01", [["David", "David has a boat."]]));
  const done = {}, run = (d = done, seen = []) => runRecords({ root, done: d, today: "2026-09-01", open: recorder(seen) });
  await run();
  const mine = `${dirOf("David")}/David.md`, friend = `${dirOf("David (Chen)")}/David (Chen).md`;
  const [c] = parseClaims(read(mine));
  // cut and paste in an editor: the block leaves one page for another
  put(friend, "---\nkind: entity\naliases:\n  - David\n---\n# David (Chen)\n\nA friend.\n\n" + c.raw);
  put(mine, read(mine).replace(c.raw, ""));
  assert.equal((await run()).moved, 1);
  assert.equal(loadRulings(root)[0].to, "David (Chen)");
  assert.match(read(dailyRel("2026-08-01")), /^- ENTITY: \[\[David \(Chen\)\]\]/m);
  assert.equal(parseClaims(read(friend))[0].filed, "David (Chen)");
  // rebuild: the pages lose their claims and the digest comes out as before; the ruling still sends the line to the friend
  put(dailyRel("2026-08-01"), daily("2026-08-01", [["David", "David has a boat."]]));
  put(friend, read(friend).slice(0, read(friend).indexOf("> 2026")));
  const seen = [];
  await run({}, seen);
  assert.equal(parseClaims(read(friend)).length, 1);
  assert.equal(parseClaims(read(mine)).length, 0);
  assert.equal(seen.filter((s) => s.includes("SUBJECT: David (People)")).length, 0);
});

test("two of one name: each is asked about, is told of the other, and unsure lines become a question", async () => {
  const { root, put, read } = mk();
  put(`${dirOf("David")}/David.md`, "# David\n\nThe owner.\n");
  put(`${dirOf("David (Chen)")}/David (Chen).md`, "# David (Chen)\n\nA friend.\n");
  put(dailyRel("2026-08-01"), daily("2026-08-01", [["David", "David sold a car."]]));
  const seen = [];
  await runRecords({ root, done: {}, today: "2026-09-01", open: open("submit_record", () => ({ claims: [], unsure: [1] }), seen) });
  assert.equal(seen.length, 2);
  assert.match(seen[0], /OTHERS ALSO CALLED David/);
  assert.match(read(`${map.registry}/Questions/entity-david-2026-08-01.md`), /Which David\?/);
});

test("move command, and generated pages are left alone", async () => {
  const { root, put, read } = mk();
  put(dailyRel("2026-08-01"), daily("2026-08-01", [["David", "David has a boat."]]));
  await runRecords({ root, done: {}, today: "2026-09-01", open: recorder() });
  const [c] = parseClaims(read(`${dirOf("David")}/David.md`));
  const r = moveClaims(root, [c.id], "Dana");
  assert.deepEqual([r.moved, r.missing], [1, []]);
  assert.equal(parseClaims(renderClaim({ ...c, also: "[[d#^009]]" }))[0].also, "[[d#^009]]");
  assert.equal(parseClaims(read(`${dirOf("Dana")}/Dana.md`)).length, 1);
  assert.equal(parseClaims(read(`${dirOf("David")}/David.md`)).length, 0);
  put(`${dirOf("Gen")}/Gen.md`, "---\ngenerated: true\n---\n# Gen\n");
  put(dailyRel("2026-08-02"), daily("2026-08-02", [["Gen", "Gen is new."]]));
  assert.equal((await runRecords({ root, done: {}, today: "2026-09-01", open: recorder() })).skipped, 1);
});

test("a long page moves topics to files beside it, and links follow", async () => {
  const { root, put, read } = mk();
  put(dailyRel("2026-08-01"), daily("2026-08-01", Array.from({ length: 7 }, (_, i) => ["Sam Lee", `Sam Lee fact number ${i}.`])));
  const record = recorder(), split = open("submit_split", (m) => ({ topics: [{ title: "Work", summary: "jobs", ids: [...m.matchAll(/^(c-[0-9a-f]{10}) /gm)].slice(1).map((x) => x[1]) }] }));
  await runRecords({ root, done: {}, today: "2026-09-01", pageLines: 10, open: (o) => (o.tools[0] === "submit_split" ? split : record)(o) });
  const page = read(`${dirOf("Sam Lee")}/Sam Lee.md`);
  assert.equal(parseClaims(page).length, 1);
  assert.match(page, /^- \[\[Sam Lee - Work\]\]: jobs$/m);
  assert.equal(parseClaims(read(`${dirOf("Sam Lee")}/Sam Lee - Work.md`)).length, 6);
});

test("full backfill: each day's digest, then its entity pages", async () => {
  const { root, put, read } = mk();
  put(".stignore", "(?d)DIGEST-ON-THIS-MACHINE.txt\n");
  const both = (o) => (o.tools[0] === "submit_digest"
    ? open("submit_digest", () => ({ sections: [{ title: "Facts", items: [{ text: "Grace Davis moved to Austin.", refs: [1] }] }], entities: [grace] }))
    : o.tools[0] === "submit_record" ? recorder() : open(o.tools[0], () => ({ sentences: [] })))(o);
  const r = await runFull({ root, writers: ["a"], ledger: {}, today: "2026-08-30", open: both, entities: true, records: { done: {} }, backoffMs: [], sleep: async () => {} });
  assert.equal(r.day.written, 1);
  assert.equal(r.records.created, 1);
  assert.match(read(dailyRel("2026-08-29")), /^# Digest .*\n\n- ENTITY: \[\[Grace Davis\]\]/m);
  assert.equal(parseClaims(read(`${dirOf("Grace Davis")}/Grace Davis.md`)).length, 1);
});
