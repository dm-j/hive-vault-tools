import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { Vault } from "../src/vault.mjs";
import { QmdSearch, deriveKeywords, buildSearches, excerpt } from "../src/search/qmd.mjs";
import { CircuitBreaker } from "../src/embed/breaker.mjs";

const FIX = path.join(path.dirname(new URL(import.meta.url).pathname), "../fixtures/vault");
const lineOf = (v, rel, needle) => v.readText(v.index().byPath.get(rel.toLowerCase().replace(/\.md$/, ""))).split("\n").findIndex((l) => l.includes(needle)) + 1;

test("keywords: stopwords dropped, quoted phrases kept, deduped, capped", () => {
  assert.deepEqual(deriveKeywords("who handles rebooking the radiology appointment"), ["handles", "rebooking", "radiology", "appointment"]);
  assert.deepEqual(deriveKeywords('what is "car park B" at Riverside Clinic?'), ['"car park B"', "riverside", "clinic"]); // words inside a phrase are not repeated
  assert.equal(deriveKeywords("alpha beta gamma delta epsilon zeta eta theta").length, 6);
  assert.deepEqual(deriveKeywords("the of and"), []);
});

test("search plan: one lex query per keyword plus one vec query with the whole question; explicit keywords win", () => {
  assert.deepEqual(buildSearches("who handles rebooking", undefined), [{ type: "lex", query: "handles" }, { type: "lex", query: "rebooking" }, { type: "vec", query: "who handles rebooking" }]);
  assert.deepEqual(buildSearches("anything", ["Priya", "Nair"]).map((s) => s.query), ["Priya", "Nair", "anything"]);
  assert.deepEqual(buildSearches("the of", undefined), [{ type: "vec", query: "the of" }]);
});

test("an excerpt skips front matter, picks the lines that answer, and keeps every link and the block id", () => {
  const links = Array.from({ length: 4 }, (_, n) => `[[Journal/a-long-transcript-path/cilantro-file-${n}#^someone-20260101t000000-0600]]`).join(" ");
  const note = ["---", "kind: digest", "level: day", "---", "", "# Digest", "", `- FACT: The cat slept. ${links} ^001`, `- FACT: The dog barked. ^002`, `- FACT: The owner rested. ^003`,
    `- PREFERENCE: The owner dislikes cilantro. ${links} ^004`].join("\n");
  const out = excerpt(note, 1, ["cilantro"]);
  assert.equal(out.length, 3);
  assert.ok(!out.some((l) => l.includes("kind:")));
  assert.equal(out.at(-1), `- PREFERENCE: The owner dislikes cilantro. ${links} ^004`);
  const week = ["---", "level: week", "---", "", "> ## Monday 2026-12-21", "> The roof was repaired.", "", "^mon"].join("\n");
  assert.deepEqual(excerpt(week, 1, ["roof"]), ["> The roof was repaired. ^mon"]);
});

function fakeQmd(handler) {
  const hits = [];
  const srv = http.createServer(async (req, res) => {
    const c = []; for await (const x of req) c.push(x);
    const body = JSON.parse(Buffer.concat(c).toString() || "{}");
    hits.push({ url: req.url, body });
    handler(body, res);
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ srv, hits, url: `http://127.0.0.1:${srv.address().port}` })));
}
const json = (res, status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };

test("qmd results are mapped to vault notes: decoded, deduped, status-filtered, transcripts and stale hits dropped, block ids visible", async (t) => {
  const v = new Vault(FIX);
  const chenLine = lineOf(v, "Knowledge/Entities/People/Dr Sarah Chen.md", "^chen-scan");
  const { srv, hits, url } = await fakeQmd((body, res) => json(res, 200, { results: [
    { file: "qmd://vault/Knowledge/Entities/People/Dr%20Sarah%20Chen.md?index=vault", line: chenLine, score: 1 },
    { file: "qmd://vault/Knowledge/Entities/People/Dr%20Sarah%20Chen.md?index=vault", line: 1, score: 0.9 },   // second chunk of the same note
    { file: "qmd://vault/Knowledge/Topics/Old%20Lisbon%20plan.md", line: 6, score: 0.8 },                      // superseded
    { file: "qmd://vault/Journal/Transcripts/2026/11/10/eager-deer-12.md", line: 1, score: 0.7 },              // transcript
    { file: "qmd://vault/Knowledge/Topics/Deleted%20Page.md", line: 1, score: 0.6 },                           // stale index entry
    { file: "qmd://vault/Knowledge/Topics/Lisbon%20trip.md", line: 6, score: 0.5 },
  ] }));
  t.after(() => srv.close());
  const s = new QmdSearch({ url: url + "/", vault: v });
  const r = await s.search("when is the follow-up scan");
  assert.deepEqual(r.map((x) => x.path), ["Knowledge/Entities/People/Dr Sarah Chen.md", "Knowledge/Topics/Lisbon trip.md"]);
  assert.deepEqual(r.map((x) => x.rank), [1, 2]);
  assert.ok(r[0].snippets.some((x) => x.includes("^chen-scan")), "the hit's block id is visible so it can be cited");
  assert.ok(r.every((x) => x.via === "qmd"));
  assert.equal(hits[0].url, "/query");
  assert.equal(hits[0].body.rerank, false);
  assert.deepEqual(hits[0].body.collections, ["vault"]);
  assert.deepEqual(hits[0].body.searches.map((x) => x.query), ["follow-up", "scan", "when is the follow-up scan"]);
  const withArchived = await s.search("old plan", { includeArchived: true });
  assert.ok(withArchived.some((x) => x.status === "superseded"));
});

test("qmd down: falls back to the built-in scan, then the breaker keeps the dead server from being retried", async () => {
  const clock = { t: 0 };
  const v = new Vault(FIX);
  const { srv, hits, url } = await fakeQmd((body, res) => json(res, 500, { error: "boom" }));
  const s = new QmdSearch({ url, vault: v, breaker: new CircuitBreaker({ failureThreshold: 2, openMs: 1000, now: () => clock.t }) });
  const a = await s.search("scan booked");
  assert.ok(a.length > 0 && a.every((x) => x.via === "scan"), "answers still come back");
  await s.search("scan booked");                       // second failure opens the breaker
  assert.equal(s.breaker.state, "open");
  const n = hits.length;
  await s.search("scan booked");
  assert.equal(hits.length, n, "open breaker: qmd not contacted");
  assert.equal(s.stats.fallback, 3);
  srv.close();
  // unreachable server (connection refused) behaves the same way
  const dead = new QmdSearch({ url: "http://127.0.0.1:1", vault: v });
  assert.ok((await dead.search("scan"))[0].via === "scan");
});

test("odd responses are treated as failures, not trusted", async () => {
  const v = new Vault(FIX);
  const { srv, url } = await fakeQmd((body, res) => json(res, 200, { nope: true }));
  const s = new QmdSearch({ url, vault: v });
  assert.equal((await s.search("scan"))[0].via, "scan");
  srv.close();
});
