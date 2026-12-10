// The nightly judge: a model compares pairs of ACTIVE facts that code found close (facts.contradictionCandidates) and says compatible /
// conflict / unclear. It never edits a fact and never picks a winner: a conflict or an unclear pair becomes a Registry question for a
// human or for the next compile. Every verdict is remembered by pair key (which changes when either fact changes), so a pair is judged
// once, within a per-night budget, newest facts first.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { openSession as realOpen } from "../pi.mjs";
import { currentMap } from "../vault-map.mjs";
import { readFacts, contradictionCandidates } from "../facts.mjs";
import { renderFrontmatter, writeAtomic, patchMeta, splitDoc } from "./fm.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const text = (t) => ({ content: [{ type: "text", text: t }], details: {} });
const one = (s) => String(s).replace(/\s+/g, " ").trim().slice(0, 400);
const VERDICTS = ["compatible", "conflict", "unclear"];
const base = (rel) => rel.split("/").pop().replace(/\.md$/, "");
const questionRel = (key, map) => `${map.registry}/Questions/judge-${key}.md`;

export function loadLedger(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; } }

/** Pairs not yet judged, newest first, at most `budget`. Also returns every current pair key (to close questions that went stale). */
export function planJudge(facts, ledger = {}, { budget = 20 } = {}) {
  const byRel = new Map(facts.map((f) => [f.rel, f]));
  const all = contradictionCandidates(facts);
  const newest = (p) => [byRel.get(p.a)?.recorded ?? "", byRel.get(p.b)?.recorded ?? ""].sort().pop();
  const todo = all.filter((p) => !ledger[p.key]).sort((p, q) => (newest(q) < newest(p) ? -1 : newest(q) > newest(p) ? 1 : 0));
  return { all, todo: todo.slice(0, budget), deferred: Math.max(0, todo.length - budget), keys: new Set(all.map((p) => p.key)) };
}

const show = (f) => `  ${base(f.rel)}\n  valid ${f.valid_from ?? "?"} to ${f.valid_to ?? "open"}; recorded ${f.recorded ?? "?"}; ${f.certainty ?? "CERTAIN"}\n  > ${one(f.statement)}`;

/** One structured call per batch. Returns { verdicts: {key: {verdict, reason}}, calls, rejected }. */
export async function judgePairs({ pairs, facts, model, routerUrl, batch = 6, open = realOpen }) {
  const byRel = new Map(facts.map((f) => [f.rel, f])), out = { verdicts: {}, calls: 0, rejected: [] };
  const system = fs.readFileSync(path.join(here, "../../prompts/judge.md"), "utf8");
  for (let i = 0; i < pairs.length; i += batch) {
    const group = pairs.slice(i, i + batch), ids = new Map(group.map((p, n) => [`P${n + 1}`, p]));
    let submitted = null, submits = 0;
    const factory = (pi) => pi.registerTool({
      name: "submit_verdicts", label: "Submit verdicts",
      description: "Submit one verdict per pair id. Rejected verdicts are listed; fix exactly those and resubmit.",
      parameters: Type.Object({ verdicts: Type.Array(Type.Object({ id: Type.String(), verdict: Type.String({ description: VERDICTS.join(" | ") }), reason: Type.Optional(Type.String()) })) }),
      async execute(_id, p) {
        if (++submits > 3) throw new Error("too many submissions");
        const errors = [], seen = new Set();
        for (const v of p.verdicts) {
          if (!ids.has(v.id)) { errors.push(`${JSON.stringify(v.id)}: not one of the pair ids`); continue; }
          seen.add(v.id);
          if (!VERDICTS.includes(v.verdict)) errors.push(`${v.id}: verdict must be ${VERDICTS.join(", ")}`);
          else if (v.verdict !== "compatible" && !String(v.reason ?? "").trim()) errors.push(`${v.id}: a ${v.verdict} verdict needs a reason`);
        }
        for (const id of ids.keys()) if (!seen.has(id)) errors.push(`${id}: no verdict given`);
        if (errors.length) throw new Error("REJECTED:\n- " + errors.join("\n- "));
        submitted = p.verdicts;
        return text("Accepted. Reply with one word.");
      },
    });
    const { session, dispose } = await open({ tools: ["submit_verdicts"], factory, systemPrompt: system, model, routerUrl });
    const prompt = [...ids].map(([id, p]) => `PAIR ${id}\nA:\n${show(byRel.get(p.a))}\nB:\n${show(byRel.get(p.b))}`).join("\n\n");
    try { await session.prompt(`Judge these ${group.length} pairs.\n\n${prompt}`); } finally { dispose(); }
    out.calls++;
    if (!submitted) { for (const p of group) out.rejected.push({ key: p.key, error: "no accepted verdicts" }); continue; }
    for (const v of submitted) { const p = ids.get(v.id); out.verdicts[p.key] = { verdict: v.verdict, reason: one(v.reason ?? "") }; }
  }
  return out;
}

/** Record verdicts: the ledger always; a Registry question for conflict / unclear. Facts are never touched. */
export function applyVerdicts(root, pairs, verdicts, ledger, { map = currentMap(), now = new Date() } = {}) {
  const at = now.toISOString().replace(/\.\d+Z$/, "Z"), questions = [];
  for (const p of pairs) {
    const v = verdicts[p.key]; if (!v) continue;
    ledger[p.key] = { verdict: v.verdict, at };
    if (v.verdict === "compatible") continue;
    const rel = questionRel(p.key, map), abs = path.join(root, rel);
    if (fs.existsSync(abs)) continue;
    const body = `# ${v.verdict === "conflict" ? "Possible conflict" : "Unclear whether these conflict"}\n\n${v.reason}\n\n- [[${base(p.a)}]]\n- [[${base(p.b)}]]\n\nThe judge only reports. To resolve: supersede or invalidate one fact, or acknowledge that both can be true; then close this question.\n`;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    writeAtomic(abs, renderFrontmatter({ id: `q-judge-${p.key}`, kind: "question", status: "open", created: at, source: "judge", verdict: v.verdict, pair_key: p.key, facts: [`[[${base(p.a)}]]`, `[[${base(p.b)}]]`] }) + body);
    questions.push(rel);
  }
  return questions;
}

/** Open judge questions whose pair no longer exists (a fact changed, was superseded or invalidated) are closed, not deleted. */
export function closeStale(root, keys, { map = currentMap(), now = new Date() } = {}) {
  const dir = path.join(root, map.registry, "Questions"), closed = [];
  if (!fs.existsSync(dir)) return closed;
  for (const n of fs.readdirSync(dir)) {
    if (!n.startsWith("judge-") || !n.endsWith(".md")) continue;
    const abs = path.join(dir, n), t = fs.readFileSync(abs, "utf8");
    const key = /^pair_key:\s*"?([0-9a-f]+)"?\s*$/m.exec(t)?.[1];
    if (key && /^status:\s*open\s*$/m.test(t) && !keys.has(key)) { patchMeta(abs, { status: "closed", closed_reason: "the facts changed or were resolved", closed: now.toISOString().replace(/\.\d+Z$/, "Z") }); closed.push(`${map.registry}/Questions/${n}`); }
  }
  return closed;
}

/** The whole nightly pass. write=false plans only (no model call). The caller commits. */
export async function runJudge({ root, ledgerFile, model, routerUrl, write = true, budget = 20, map = currentMap(), open = realOpen, now = new Date() }) {
  const facts = readFacts(root, { map }), ledger = loadLedger(ledgerFile);
  const plan = planJudge(facts, ledger, { budget });
  const res = { pairs: plan.all.length, toJudge: plan.todo.length, deferred: plan.deferred, judged: 0, conflicts: 0, unclear: 0, questions: [], closed: [], calls: 0 };
  if (!write) return res;
  res.closed = closeStale(root, plan.keys, { map, now });
  if (plan.todo.length) {
    const r = await judgePairs({ pairs: plan.todo, facts, model, routerUrl, open });
    res.calls = r.calls; res.rejected = r.rejected.length;
    res.questions = applyVerdicts(root, plan.todo, r.verdicts, ledger, { map, now });
    for (const v of Object.values(r.verdicts)) { res.judged++; if (v.verdict === "conflict") res.conflicts++; if (v.verdict === "unclear") res.unclear++; }
    const keep = Object.fromEntries(Object.entries(ledger).filter(([k]) => plan.keys.has(k)));     // forget pairs that no longer exist
    fs.writeFileSync(ledgerFile, JSON.stringify(keep));
  }
  return res;
}
