// Orchestrates one ingest: register original -> commit -> compile (staged) -> validate -> apply -> commit.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Vault } from "../vault.mjs";
import { currentMap } from "../vault-map.mjs";
import { registerOriginal, isStable, repairOrphans } from "./ingest.mjs";
import { Stage } from "./stage.mjs";
import { FactStage } from "./factstage.mjs";
import { refreshEntities } from "../entities.mjs";
import { patchMeta, renderFrontmatter, writeAtomic } from "./fm.mjs";
import { ensureRepo, commitAll } from "./git.mjs";
import { writeIndex } from "./index.mjs";
import { isConflictName } from "./maintenance.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const iso = (d) => d.toISOString().replace(/\.\d+Z$/, "Z");

export function initVault(vaultRoot, gitDir) {
  const map = currentMap();
  for (const d of [map.inbox, map.live, map.transcripts, map.daily, map.originals, map.entities, `${map.knowledge}/Topics`, `${map.knowledge}/Projects`, `${map.registry}/Questions`]) fs.mkdirSync(path.join(vaultRoot, d), { recursive: true });
  const put = (rel, text) => { const a = path.join(vaultRoot, rel); if (!fs.existsSync(a)) writeAtomic(a, text); };
  put("Knowledge/SCHEMA.md", fs.readFileSync(path.join(here, "../../templates/SCHEMA.md"), "utf8"));
  put("Knowledge/log.md", "# Log\n\nAppend-only record of ingests and changes (maintained by code).\n\n");
  writeIndex(vaultRoot);
  ensureRepo(vaultRoot, gitDir);
  return commitAll(vaultRoot, gitDir, "init vault");
}

export function appendLog(vaultRoot, line) {
  const abs = path.join(vaultRoot, "Knowledge/log.md");
  fs.appendFileSync(abs, line + "\n");
}

function writeQuestion(vaultRoot, h8, dir, now, reason, questions = []) {
  const rel = `Registry/Questions/${h8}.md`;
  const body = `# Question for review: ${h8}\n\nSource: [[${dir}/meta]]\n\n${reason}\n\n${questions.map((q) => `- ${q}`).join("\n")}\n`;
  writeAtomic(path.join(vaultRoot, rel), renderFrontmatter({ id: `q-${h8}`, kind: "question", status: "open", created: iso(now), source: dir }) + body);
  return rel;
}

export async function ingestFile(vaultRoot, inboxAbs, { gitDir, compile, now = new Date(), capturedWriters = [], agentWriters, factsMode = false }) {
  const root = fs.realpathSync(vaultRoot);
  const started = Date.now();
  const reg = registerOriginal(root, inboxAbs, { now, capturedWriters, agentWriters });
  if (reg.status === "duplicate") {
    const c = commitAll(root, gitDir, `duplicate ${reg.h8}: provenance added`);
    return { status: "duplicate", dir: reg.dir, commit: c, ms: Date.now() - started };
  }
  commitAll(root, gitDir, `original ${reg.h8} ingested`);
  const metaAbs = path.join(root, reg.dir, "meta.md");
  if (!reg.isText) {
    const q = writeQuestion(root, reg.h8, reg.dir, now, "This file type cannot be read yet (no text extraction). The original is kept; compile it once extraction is available.");
    patchMeta(metaAbs, { compile_status: "needs-extraction" });
    const c = commitAll(root, gitDir, `original ${reg.h8}: needs extraction`);
    return { status: "needs-extraction", dir: reg.dir, question: q, commit: c, ms: Date.now() - started };
  }

  const vault = new Vault(root);
  const meta = vault.readLink(`[[${reg.dir}/meta]]`);
  const today = iso(now).slice(0, 10);
  const stage = factsMode ? null : new Stage(vault, { sourceDir: reg.dir, sourceId: reg.id, today });
  const fstage = factsMode ? new FactStage({ root, sourceDir: reg.dir, today }) : null;
  const schemaPath = path.join(root, "Knowledge/SCHEMA.md");
  const schemaText = fs.existsSync(schemaPath) ? fs.readFileSync(schemaPath, "utf8") : fs.readFileSync(path.join(here, factsMode ? "../../templates/SCHEMA-facts.md" : "../../templates/SCHEMA.md"), "utf8");
  let res;
  try { res = await compile({ vault, stage, fstage, sourceDir: reg.dir, schemaText }); }
  catch (e) { res = { ok: false, lastError: `compile crashed: ${e.message}` }; }

  if (factsMode) {
    // Facts that moved are real and stay; what did not move becomes a question. Nothing is thrown away.
    const moved = fstage.movedPaths(), left = fstage.leftovers();
    if (!res.ok && !moved.length) {
      const q = writeQuestion(root, reg.h8, reg.dir, now, `Automatic compile did not finish. Last error: ${String(res.lastError ?? "none").slice(0, 600)}`);
      patchMeta(metaAbs, { compile_status: "failed" });
      appendLog(root, `- ${iso(now)} compile-failed ${reg.h8}`);
      const c = commitAll(root, gitDir, `compile ${reg.h8}: failed, queued for review`);
      return { status: "compile-failed", dir: reg.dir, question: q, commit: c, toolCalls: res.toolCalls, ms: Date.now() - started };
    }
    const status = left.length || !res.ok ? "partial" : moved.length ? "done" : "skipped";
    patchMeta(metaAbs, { compile_status: status, compiled_at: iso(now), compiled_into: moved, compile_note: res.noKnowledgeReason });
    appendLog(root, `- ${iso(now)} ingest ${reg.h8} -> ${moved.length} fact(s)${left.length ? `, ${left.length} left for review` : ""}`);
    const qs = [...(res.questions ?? []), ...left.map((l) => `${l.state} (${l.ref}) ${l.title}: ${l.statement ?? ""} ${l.notes.join("; ")}`.trim())];
    const q = qs.length ? writeQuestion(root, reg.h8, reg.dir, now, "Raised by the compile step:", qs) : null;
    if (moved.length) refreshEntities(root, { write: true });                 // generated pages follow their facts (deterministic; no-op when there are none)
    const c = commitAll(root, gitDir, `compile ${reg.h8}: ${moved.length} fact(s)${left.length ? `, ${left.length} for review` : ""}`);
    return { status: moved.length ? (left.length ? "partial" : "compiled") : "skipped", dir: reg.dir, pages: moved, question: q, commit: c, toolCalls: res.toolCalls, submits: res.submits, ms: Date.now() - started };
  }

  if (!res.ok) {
    stage.discard();
    const q = writeQuestion(root, reg.h8, reg.dir, now, `Automatic compile did not produce an acceptable change set. Last error: ${String(res.lastError ?? "none").slice(0, 600)}`);
    patchMeta(metaAbs, { compile_status: "failed" });
    appendLog(root, `- ${iso(now)} compile-failed ${reg.h8}`);
    const c = commitAll(root, gitDir, `compile ${reg.h8}: failed, queued for review`);
    return { status: "compile-failed", dir: reg.dir, question: q, commit: c, toolCalls: res.toolCalls, ms: Date.now() - started };
  }
  const written = stage.apply();
  patchMeta(metaAbs, { compile_status: written.length ? "done" : "skipped", compiled_at: iso(now), compiled_into: written, compile_note: res.noKnowledgeReason });
  const names = written.map((r) => `[[${path.basename(r, ".md")}]]`).join(", ");
  appendLog(root, `- ${iso(now)} ingest ${reg.h8} -> ${written.length ? names : "(no knowledge: " + res.noKnowledgeReason + ")"}`);
  let q = null;
  if (res.questions?.length) q = writeQuestion(root, reg.h8, reg.dir, now, "Raised by the compile step:", res.questions);
  if (written.length) writeIndex(root);
  const c = commitAll(root, gitDir, `compile ${reg.h8}: ${written.length} page(s)`);
  return { status: written.length ? "compiled" : "skipped", dir: reg.dir, pages: written, question: q, commit: c, toolCalls: res.toolCalls, submits: res.submits, ms: Date.now() - started };
}

// Every stable regular file under 00-Inbox at any depth (the owner's files at the root or in folders, agents' in their writer folders).
// Hidden names, temp and Syncthing files, conflict copies and symlinks are skipped; conflict copies are flagged, never ingested.
export function sweepInbox(vaultRoot) {
  const out = [];
  const inbox = path.join(vaultRoot, "00-Inbox");
  if (!fs.existsSync(inbox)) return out;
  const walk = (dir, depth) => {
    for (const f of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, f);
      if (f.startsWith(".") || /\.(tmp|part)$/i.test(f) || f.includes("~syncthing~") || isConflictName(f)) continue;
      const st = fs.lstatSync(p);
      // a folder an instance marked as its own is digested by that instance (wiki-inbox.mjs), not here
      if (st.isDirectory()) { if (depth < 8 && !fs.existsSync(path.join(p, ".instance"))) walk(p, depth + 1); }
      else if (st.isFile() && isStable(p)) out.push(p);
    }
  };
  walk(inbox, 0);
  return out;
}
export { repairOrphans };
