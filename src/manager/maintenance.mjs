// Routine maintenance: notice Syncthing conflict files and flag them for a human. Deterministic; no model.
// Policy (operator, 2026-11-18): leave the synced folder alone, accept the occasional conflict, detect and flag.
// The manager never resolves a conflict (which version wins is a human decision) and never touches conflict files.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { renderFrontmatter, writeAtomic, splitDoc, patchMeta } from "./fm.mjs";
import { commitAll } from "./git.mjs";

// name.sync-conflict-20261118-101010-ABCDEFG.ext  (Syncthing keeps the extension; the id is the device that changed it)
export const CONFLICT_RE = /^(.*)\.sync-conflict-(\d{8})-(\d{6})-([A-Z0-9]{7})(\.[^.]+)?$/;
export const isConflictName = (name) => CONFLICT_RE.test(name);
const SKIP = new Set([".git", ".stfolder", ".stversions", ".obsidian", ".syncthing", "node_modules", ".hive-local"]);

export function findConflicts(vaultRoot) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(abs); continue; }
      const m = CONFLICT_RE.exec(e.name);
      if (!m) continue;
      const rel = path.relative(vaultRoot, abs).split(path.sep).join("/");
      const base = path.posix.join(path.posix.dirname(rel), m[1] + (m[5] ?? ""));
      const d = m[2], t = m[3];
      out.push({ rel, base, device: m[4], when: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)} ${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`, baseExists: fs.existsSync(path.join(vaultRoot, base)) });
    }
  };
  if (fs.existsSync(vaultRoot)) walk(vaultRoot);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

const qrel = (c) => `Registry/Questions/conflict-${crypto.createHash("sha256").update(c.rel).digest("hex").slice(0, 8)}.md`;

// One question per conflict file; idempotent (the same conflict maps to the same question).
export function recordConflicts(vaultRoot, conflicts, now = new Date()) {
  let added = 0;
  for (const c of conflicts) {
    const abs = path.join(vaultRoot, qrel(c));
    if (fs.existsSync(abs)) continue;
    const body = `# Sync conflict: \`${c.base}\`\n\n` +
      `Syncthing kept two versions of this file because it was changed on two machines at the same time.\n\n` +
      `- Current file: \`${c.base}\`${c.baseExists ? "" : " (missing: it may have been deleted on one side)"}\n` +
      `- Other version: \`${c.rel}\` (changed ${c.when} on device ${c.device})\n\n` +
      `Compare them, keep what you want, and delete or rename the version you do not want. This question closes by itself ` +
      `once the other version is gone. The manager never resolves conflicts and does not read or index the conflict copy.\n`;
    writeAtomic(abs, renderFrontmatter({ id: `q-${path.basename(abs, ".md")}`, kind: "question", status: "open", source: "conflict", created: now.toISOString().replace(/\.\d+Z$/, "Z"), conflict_path: c.rel, base_path: c.base }) + body);
    added++;
  }
  return added;
}

// Close questions whose conflict file is gone.
export function reconcileQuestions(vaultRoot, conflicts, now = new Date()) {
  const dir = path.join(vaultRoot, "Registry/Questions");
  if (!fs.existsSync(dir)) return 0;
  const live = new Set(conflicts.map((c) => c.rel));
  let closed = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!f.startsWith("conflict-") || !f.endsWith(".md")) continue;
    const abs = path.join(dir, f);
    const { data } = splitDoc(fs.readFileSync(abs, "utf8"));
    if (data.status === "open" && data.conflict_path && !live.has(data.conflict_path)) {
      patchMeta(abs, { status: "resolved", resolved_at: now.toISOString().replace(/\.\d+Z$/, "Z") });
      closed++;
    }
  }
  return closed;
}

// write=false (paused): count only, touch nothing.
export function maintain({ vaultRoot, gitDir, write, now = new Date(), commit = commitAll }) {
  const conflicts = findConflicts(vaultRoot);
  let added = 0, closed = 0;
  if (write) {
    added = recordConflicts(vaultRoot, conflicts, now);
    closed = reconcileQuestions(vaultRoot, conflicts, now);
    if ((added || closed) && gitDir) commit(vaultRoot, gitDir, `maintenance: ${added} sync conflict(s) flagged, ${closed} resolved`);
  }
  return { conflicts: conflicts.length, added, closed };
}
