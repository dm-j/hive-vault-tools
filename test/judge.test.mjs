import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { planJudge, judgePairs, applyVerdicts, closeStale, runJudge, loadLedger } from "../src/manager/judge.mjs";
import { readFacts, renderFact, newFactId } from "../src/facts.mjs";

const SRC = "Originals/2026/11/ab12cd34-letter";
const mk = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jdg-"));
  fs.mkdirSync(path.join(root, SRC), { recursive: true }); fs.writeFileSync(path.join(root, SRC, "meta.md"), "---\nid: sha256:ab\nkind: original\n---\nOne. ^p1\n");
  return root;
};
const fact = (root, n, o = {}) => {
  const f = { id: newFactId("s" + n + (o.statement ?? "")), status: "active", about: ["Zoe"], certainty: "CERTAIN", valid_from: "2026-05-0" + n, recorded: "2026-11-0" + n, supersedes: [], superseded_by: [], sources: [`${SRC}/meta#^p1`], keywords: ["vet", "vaccine"], tags: [], statement: `Zoe vaccine at the vet number ${n}.`, ...o };
  const rel = `Knowledge/Facts/2026/${f.valid_from} - Fact - f${n}.md`;
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), renderFact(f)); return rel;
};
const fakeOpen = (answer, seen = []) => async ({ factory }) => {
  const tools = {}; factory({ registerTool: (t) => (tools[t.name] = t) });
  return { session: { prompt: async (m) => { seen.push(m); await tools.submit_verdicts.execute("id", { verdicts: answer(m) }); } }, dispose() {} };
};
const allCompat = (m) => [...m.matchAll(/PAIR (P\d+)/g)].map((x) => ({ id: x[1], verdict: "compatible" }));

test("plan: unjudged pairs only, newest first, within the budget; judged pairs are skipped until a fact changes", () => {
  const root = mk(); fact(root, 1); fact(root, 2); fact(root, 3);
  const facts = readFacts(root), p = planJudge(facts, {}, { budget: 2 });
  assert.equal(p.all.length, 3); assert.equal(p.todo.length, 2); assert.equal(p.deferred, 1);
  assert.ok(p.todo[0].b.includes("f3") || p.todo[0].a.includes("f3"));              // newest recorded first
  const ledger = Object.fromEntries(p.all.map((x) => [x.key, { verdict: "compatible" }]));
  assert.equal(planJudge(facts, ledger).todo.length, 0);
  fact(root, 3, { statement: "Zoe vaccine at the vet changed wording." });
  assert.equal(planJudge(readFacts(root), ledger).todo.length >= 1, true);
});

test("judge tool: rejects a missing pair and a conflict without a reason; accepts a complete answer", async () => {
  const root = mk(); fact(root, 1); fact(root, 2); const facts = readFacts(root), pairs = planJudge(facts).todo;
  await assert.rejects(() => judgePairs({ pairs, facts, open: fakeOpen(() => []) }), /REJECTED[\s\S]*P1: no verdict given/);
  await assert.rejects(() => judgePairs({ pairs, facts, open: fakeOpen(() => [{ id: "P1", verdict: "conflict" }]) }), /needs a reason/);
  await assert.rejects(() => judgePairs({ pairs, facts, open: fakeOpen(() => [{ id: "P1", verdict: "maybe" }]) }), /verdict must be/);
  const r = await judgePairs({ pairs, facts, open: fakeOpen(allCompat) });
  assert.equal(r.calls, 1); assert.equal(Object.values(r.verdicts)[0].verdict, "compatible");
});

test("run: conflicts become questions and nothing else is touched; compatible is remembered; a second run asks nothing; fixing a fact closes the question", async () => {
  const root = mk(), ledgerFile = path.join(root, "..", `led-${path.basename(root)}.json`);
  const a = fact(root, 1, { statement: "Zoe weighs 12 kg." }), b = fact(root, 2, { statement: "Zoe weighs 15 kg." }), c = fact(root, 3);
  const before = { a: fs.readFileSync(path.join(root, a), "utf8"), b: fs.readFileSync(path.join(root, b), "utf8") };
  const open = fakeOpen((m) => [...m.matchAll(/PAIR (P\d+)\nA:\n\s+(\S.*)\n[\s\S]*?B:\n\s+(\S.*)\n/g)].map((x) => (/f1|f2/.test(x[2]) && /f1|f2/.test(x[3]) ? { id: x[1], verdict: "conflict", reason: "12 kg versus 15 kg" } : { id: x[1], verdict: "compatible" })));
  assert.equal((await runJudge({ root, ledgerFile, open, write: false })).toJudge, 3);          // dry run: plan only
  const r = await runJudge({ root, ledgerFile, open });
  assert.equal(r.judged, 3); assert.equal(r.conflicts, 1); assert.equal(r.questions.length, 1);
  const q = fs.readFileSync(path.join(root, r.questions[0]), "utf8");
  assert.match(q, /kind: question/); assert.match(q, /status: open/); assert.match(q, /12 kg versus 15 kg/); assert.match(q, /\[\[2026-05-01 - Fact - f1\]\]/);
  assert.equal(fs.readFileSync(path.join(root, a), "utf8"), before.a); assert.equal(fs.readFileSync(path.join(root, b), "utf8"), before.b);
  assert.equal(Object.keys(loadLedger(ledgerFile)).length, 3);
  const again = await runJudge({ root, ledgerFile, open: fakeOpen(() => { throw new Error("must not call"); }) });
  assert.equal(again.toJudge, 0); assert.equal(again.calls, 0);
  // the owner invalidates one fact: the pair no longer exists, so the question is closed (not deleted)
  fs.writeFileSync(path.join(root, b), before.b.replace("status: active", "status: invalidated"));
  const third = await runJudge({ root, ledgerFile, open: fakeOpen(() => []) });
  assert.deepEqual(third.closed, r.questions);
  assert.match(fs.readFileSync(path.join(root, r.questions[0]), "utf8"), /status: closed/);
});

test("run: a batch the model never completes judges nothing and records nothing (it is asked again next night)", async () => {
  const root = mk(), ledgerFile = path.join(root, "..", `led2-${path.basename(root)}.json`); fact(root, 1); fact(root, 2);
  const silent = async () => ({ session: { prompt: async () => {} }, dispose() {} });
  const r = await runJudge({ root, ledgerFile, open: silent });
  assert.equal(r.judged, 0); assert.equal(r.rejected, 1); assert.deepEqual(loadLedger(ledgerFile), {});
});
