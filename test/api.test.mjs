import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApi, LIMITS } from "../src/api/server.mjs";
import { Vault } from "../src/vault.mjs";

const FIX = path.join(path.dirname(new URL(import.meta.url).pathname), "../fixtures/vault");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "api-"));
let n = 0;

async function start(over = {}) {
  const logs = [];
  const searcher = over.searcher ?? { stats: { qmd: 0, fallback: 0 }, async search(q, o) { return [{ path: "Knowledge/Topics/Lisbon trip.md", status: "active", snippets: ["Trip is 12 to 19 December. ^trip-dates"], via: "fake", seen: { q, ...o } }]; } };
  const brief = over.brief ?? (async () => ({ ok: true, markdown: "A fact. (CERTAIN) [[Lisbon trip#^trip-dates]]", toolCalls: 3, submits: 1, structured: {} }));
  const api = createApi({ vault: new Vault(FIX), searcher, brief, log: (o) => logs.push(o), ...over.opts });
  const sock = path.join(tmp, `s${n++}.sock`);
  await new Promise((r) => api.listen(sock, r));
  return { api, sock, logs, close: () => new Promise((r) => api.close(r)) };
}
function call(sock, method, url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sock, method, path: url, headers: { "content-type": "application/json" } }, (res) => {
      const c = []; res.on("data", (x) => c.push(x)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(Buffer.concat(c).toString() || "{}") }));
    });
    req.on("error", reject); req.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  });
}

test("health, and unknown routes", async (t) => {
  const s = await start(); t.after(s.close);
  const h = await call(s.sock, "GET", "/health");
  assert.equal(h.status, 200); assert.equal(h.json.ok, true); assert.equal(h.json.active, 0);
  assert.equal((await call(s.sock, "GET", "/nope")).status, 404);
});

test("read: resolves a block, 404 with a reason for a bad link, 400 without one", async (t) => {
  const s = await start(); t.after(s.close);
  const ok = await call(s.sock, "GET", `/v1/read?link=${encodeURIComponent("[[Dr Sarah Chen#^chen-scan]]")}`);
  assert.equal(ok.status, 200); assert.match(ok.json.text, /follow-up scan is booked/i);
  const bad = await call(s.sock, "GET", `/v1/read?link=${encodeURIComponent("[[Nobody]]")}`);
  assert.equal(bad.status, 404); assert.match(bad.json.error, /no note matches/);
  assert.equal((await call(s.sock, "GET", "/v1/read")).status, 400);
});

test("search: validates, clamps the limit, passes keywords through", async (t) => {
  const seen = []; const s = await start({ searcher: { stats: {}, async search(q, o) { seen.push({ q, o }); return []; } } }); t.after(s.close);
  assert.equal((await call(s.sock, "POST", "/v1/search", { query: "  " })).status, 400);
  assert.equal((await call(s.sock, "POST", "/v1/search", "not json")).status, 400);
  const r = await call(s.sock, "POST", "/v1/search", { query: "rebooking", keywords: ["Priya", 7, "Nair"], limit: 999 });
  assert.equal(r.status, 200);
  assert.deepEqual(seen[0].o.keywords, ["Priya", "Nair"]);
  assert.equal(seen[0].o.limit, 15);
});

test("brief: validation, success (200), validated-but-failed (422), and size limit (413)", async (t) => {
  let result = { ok: true, markdown: "x" };
  const s = await start({ brief: async () => result }); t.after(s.close);
  assert.equal((await call(s.sock, "POST", "/v1/brief", {})).status, 400);
  assert.equal((await call(s.sock, "POST", "/v1/brief", { turns: [{ role: "user" }] })).status, 400);
  assert.equal((await call(s.sock, "POST", "/v1/brief", { turns: "hi", briefings: 5 })).status, 400);
  assert.equal((await call(s.sock, "POST", "/v1/brief", { turns: [{ role: "user", text: "hello" }], briefings: "b" })).status, 200);
  result = { ok: false, error: "no accepted briefing" };
  assert.equal((await call(s.sock, "POST", "/v1/brief", { turns: "hi" })).status, 422);
  assert.equal((await call(s.sock, "POST", "/v1/brief", { turns: "x".repeat(LIMITS.contextChars + 1) })).status, 413);
  assert.equal((await call(s.sock, "GET", "/health")).json.failed, 1);
});

test("brief: concurrency cap returns 429 with Retry-After, and frees the slot afterwards", async (t) => {
  let release; const gate = new Promise((r) => { release = r; });
  const s = await start({ brief: async () => { await gate; return { ok: true, markdown: "x" }; }, opts: { maxConcurrent: 2 } }); t.after(s.close);
  const a = call(s.sock, "POST", "/v1/brief", { turns: "a" }), b = call(s.sock, "POST", "/v1/brief", { turns: "b" });
  await new Promise((r) => setTimeout(r, 50));
  const c = await call(s.sock, "POST", "/v1/brief", { turns: "c" });
  assert.equal(c.status, 429); assert.equal(c.headers["retry-after"], "10");
  release(); assert.equal((await a).status, 200); assert.equal((await b).status, 200);
  assert.equal((await call(s.sock, "POST", "/v1/brief", { turns: "d" })).status, 200);
});

test("logs carry counts and timings only, never the conversation, queries or link names", async (t) => {
  const s = await start(); t.after(s.close);
  await call(s.sock, "POST", "/v1/brief", { turns: "my secret conversation about Dr Chen", briefings: "private briefing text" });
  await call(s.sock, "POST", "/v1/search", { query: "confidential query words" });
  await call(s.sock, "GET", `/v1/read?link=${encodeURIComponent("[[Dr Sarah Chen]]")}`);
  assert.doesNotMatch(JSON.stringify(s.logs), /secret conversation|private briefing|confidential query|Dr Sarah Chen|Dr Chen/);
  assert.ok(s.logs.some((l) => l.route === "brief" && l.ok === true));
});

test("ask: validates input, passes question, asker and detail through, logs no content, 404 when not configured", async (t) => {
  const seen = [];
  const s = await start({ opts: { ask: async (r) => { seen.push(r); return { ok: true, found: true, detail: r.detail, markdown: "A. (CERTAIN) [[X]]", toolCalls: 2, submits: 1 }; } } });
  t.after(s.close);
  const r = await call(s.sock, "POST", "/v1/ask", { question: "When is my birthday?", ask_as: "David's wife" });
  assert.equal(r.status, 200); assert.deepEqual(seen[0], { question: "When is my birthday?", ask_as: "David's wife", detail: "medium" });
  assert.equal((await call(s.sock, "POST", "/v1/ask", { question: "q", detail: "high" })).status, 200);
  assert.equal((await call(s.sock, "POST", "/v1/ask", {})).status, 400);
  assert.equal((await call(s.sock, "POST", "/v1/ask", { question: "q", detail: "huge" })).status, 400);
  assert.equal((await call(s.sock, "POST", "/v1/ask", { question: "q", ask_as: "a\nb" })).status, 400);
  assert.equal(JSON.stringify(s.logs).includes("birthday"), false); assert.equal(JSON.stringify(s.logs).includes("wife"), false);
  assert.equal((await call(s.sock, "GET", "/health")).json.asks, 2);
  const s2 = await start(); t.after(s2.close);
  assert.equal((await call(s2.sock, "POST", "/v1/ask", { question: "q" })).status, 404);
});

test("ask: with no asker named it is the tenant owner; a named one wins", async (t) => {
  const seen = [];
  const s = await start({ opts: { defaultAskAs: "Sam Example", ask: async (r) => { seen.push(r.ask_as); return { ok: true, found: false, detail: r.detail }; } } });
  t.after(s.close);
  for (const ask_as of [undefined, "  ", "Ginny", "Lumen"]) await call(s.sock, "POST", "/v1/ask", { question: "When is my birthday?", ask_as });
  assert.deepEqual(seen, ["Sam Example", "Sam Example", "Ginny", "Lumen"]);
});

test("health: a summary of the briefings (counts and times only), including failures and rejection rules", async (t) => {
  const { summariseBriefs } = await import("../src/api/server.mjs");
  let i = 0;
  const brief = async () => {
    i++;
    if (i === 2) return { ok: false, toolCalls: 24, submits: 4, error: "no accepted briefing", rejectedRules: { "tag-count": 3 } };
    return { ok: true, toolCalls: 5, submits: i === 1 ? 2 : 1, structured: {}, markdown: "x", rejectedRules: i === 1 ? { "uncited-sentence": 1 } : {} };
  };
  const s = await start({ brief }); t.after(s.close);
  for (let k = 0; k < 3; k++) await call(s.sock, "POST", "/v1/brief", { turns: "hello there" });
  const h = (await call(s.sock, "GET", "/health")).json.briefing;
  assert.equal(h.n, 3); assert.equal(h.ok, 2); assert.equal(h.failed, 1); assert.equal(h.resubmitted, 2);
  assert.deepEqual(h.rejected_rules, { "uncited-sentence": 1, "tag-count": 3 });
  assert.ok(Number.isInteger(h.max_ms) && h.max_ms >= h.p50_ms);
  assert.ok(!JSON.stringify(h).includes("hello there"), "no conversation text");
  // the window: an entry older than a day is not counted; no entries gives nulls
  const old = summariseBriefs([{ t: 0, ok: true, ms: 5, submits: 1 }], 3 * 24 * 3600 * 1000);
  assert.equal(old.n, 0); assert.equal(old.max_ms, null);
});
