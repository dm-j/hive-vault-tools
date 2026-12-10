// The entity agent: the model's whole job is a small classification per NEW name (create / alias / skip). One tool, one call per batch;
// every answer is validated and applied by code (entities.mjs). No prose is written by the model.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { openSession as realOpen } from "../pi.mjs";
import { ENTITY_KINDS, applyDecision } from "../entities.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const text = (t) => ({ content: [{ type: "text", text: t }], details: {} });
const quote = (s) => String(s).replace(/\s+/g, " ").slice(0, 220);

export function describe(c) {
  const lines = [`NAME: ${c.name}`];
  if (c.variants.length > 1) lines.push(`  variants: ${c.variants.join(" | ")}`);
  if (c.nearby.length) lines.push(`  nearby existing pages: ${c.nearby.join(" | ")}`);
  lines.push(`  ${c.facts.length} facts:`);
  for (const f of c.facts.slice(0, 10)) lines.push(`  > ${quote(f.statement)}`);
  return lines.join("\n");
}

/** Decide for the candidates in plan.toCreate; returns { applied, rejected, skipped, calls }. `state` remembers skips so we do not ask again. */
export async function decideEntities({ root, plan, model, routerUrl, map, state = {}, batch = 8, open = realOpen, write = true }) {
  const out = { applied: [], rejected: [], skipped: [], calls: 0 };
  const system = fs.readFileSync(path.join(here, "../../prompts/entity.md"), "utf8");
  for (let i = 0; i < plan.toCreate.length; i += batch) {
    const group = plan.toCreate.slice(i, i + batch), byName = new Map(group.map((c) => [c.name, c]));
    let submitted = null, submits = 0;
    const factory = (pi) => pi.registerTool({
      name: "submit_decisions", label: "Submit decisions",
      description: "Submit one decision per NAME. Rejected decisions are listed; fix exactly those and resubmit.",
      parameters: Type.Object({ decisions: Type.Array(Type.Object({
        name: Type.String(), action: Type.String({ description: "create | alias | skip" }), kind: Type.Optional(Type.String({ description: ENTITY_KINDS.join(" | ") })),
        canonical: Type.Optional(Type.String()), aliases: Type.Optional(Type.Array(Type.String())), target: Type.Optional(Type.String()), reason: Type.Optional(Type.String()),
      })) }),
      async execute(_id, p) {
        if (++submits > 3) throw new Error("too many submissions");
        const errors = [], seen = new Set();
        for (const d of p.decisions) {
          if (!byName.has(d.name)) { errors.push(`${JSON.stringify(d.name)}: not one of the names asked about`); continue; }
          seen.add(d.name);
          if (!["create", "alias", "skip"].includes(d.action)) errors.push(`${d.name}: action must be create, alias or skip`);
          else if (d.action === "create" && !ENTITY_KINDS.includes(d.kind)) errors.push(`${d.name}: a create needs a kind (${ENTITY_KINDS.join(", ")})`);
          else if (d.action === "alias" && !d.target) errors.push(`${d.name}: an alias needs the target page name`);
        }
        for (const n of byName.keys()) if (!seen.has(n)) errors.push(`${JSON.stringify(n)}: no decision given`);
        if (errors.length) throw new Error("REJECTED:\n- " + errors.join("\n- "));
        submitted = p.decisions;
        return text("Accepted. Reply with one word.");
      },
    });
    const { session, dispose } = await open({ tools: ["submit_decisions"], factory, systemPrompt: system, model, routerUrl });
    try { await session.prompt(`Decide for these ${group.length} names.\n\n${group.map(describe).join("\n\n")}`); } finally { dispose(); }
    out.calls++;
    if (!submitted) { for (const c of group) out.rejected.push({ name: c.name, error: "the agent gave no accepted decisions" }); continue; }
    for (const d of submitted) {
      try {
        if (!write) { out.applied.push({ name: d.name, action: d.action, kind: d.kind, canonical: d.canonical, dry: true }); continue; }
        const r = applyDecision(root, d, { map, state });
        if (r.action === "skip") out.skipped.push(d.name); else out.applied.push({ name: d.name, ...r });
      } catch (e) { out.rejected.push({ name: d.name, error: e.message }); }
    }
  }
  return out;
}
