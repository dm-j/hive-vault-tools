// Routine maintenance: notice Syncthing conflict files and flag them for a human. Deterministic; no model.
// Policy (operator, 2026-11-18): leave the synced folder alone, accept the occasional conflict, detect and flag.
// The manager never resolves a conflict (which version wins is a human decision) and never touches conflict files.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { renderFrontmatter, writeAtomic, splitDoc, patchMeta } from "./fm.mjs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { commitAll, fileVersions } from "./git.mjs";
import { currentMap, prefixOf } from "../vault-map.mjs";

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

// ---- Reconciliation: only when confident (see docs/manager-and-seeker.md). Every action is committed before and after.
export const RECONCILE_MODES = ["off", "identical", "full"];
// ownership matters: identical copies only
const protectedPrefixes = (map = currentMap()) => ["originals", "live", "transcripts", "knowledge", "registry"].map((r) => prefixOf(map, r));
const MAX_BYTES = 200 * 1024;
const norm = (t) => t.replace(/\r\n/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, "")).join("\n").replace(/\n+$/, "") + "\n";
const fmBlock = (t) => (/^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(t) ?? [""])[0];
const utf8 = (buf) => { try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { return null; } };

function git(args, cwd) { return spawnSync("git", args, { encoding: "utf8", cwd }); }
// {added, deleted} between two texts
function numstat(dir, a, b) {
  fs.writeFileSync(path.join(dir, "a"), a); fs.writeFileSync(path.join(dir, "b"), b);
  const r = git(["diff", "--no-index", "--numstat", "a", "b"], dir);
  const m = /^(\d+)\t(\d+)/.exec(r.stdout.trim());
  return m ? { added: +m[1], deleted: +m[2] } : { added: 0, deleted: 0 };
}

// -> { ok, text, base } when both sides ONLY ADDED lines relative to a committed ancestor and the merge is clean.
export function additionsMerge({ current, other, versions }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reconcile-"));
  try {
    if (fmBlock(current) !== fmBlock(other)) return { ok: false, reason: "frontmatter differs" };
    for (const v of versions) {
      if (norm(v.text) === norm(current) || norm(v.text) === norm(other)) continue;           // a base equal to one side would just pick the other
      if (fmBlock(v.text) !== fmBlock(current)) continue;
      const c = numstat(dir, v.text, current), o = numstat(dir, v.text, other);
      if (c.deleted || o.deleted) continue;                                                    // someone changed or removed a line: not confident
      fs.writeFileSync(path.join(dir, "c"), current); fs.writeFileSync(path.join(dir, "b"), v.text); fs.writeFileSync(path.join(dir, "o"), other);
      const m = git(["merge-file", "-p", "c", "b", "o"], dir);
      if (m.status !== 0) continue;                                                            // overlapping additions: not clean
      return { ok: true, text: m.stdout, base: v.commit };
    }
    return { ok: false, reason: "no suitable common ancestor with additions-only changes" };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Decide one conflict. Pure: returns { action: "identical"|"merge"|"flag"|"defer", ... }.
export function decide({ vaultRoot, gitDir, c, mode, nowMs = Date.now(), quietMs = 60_000, versions = fileVersions }) {
  if (mode === "off") return { action: "flag", reason: "reconciliation is off" };
  const cur = path.join(vaultRoot, c.base), oth = path.join(vaultRoot, c.rel);
  if (!fs.existsSync(cur)) return { action: "flag", reason: "the current file is missing" };
  const sc = fs.statSync(cur), so = fs.statSync(oth);
  if (nowMs - sc.mtimeMs < quietMs || nowMs - so.mtimeMs < quietMs) return { action: "defer" };
  if (sc.size > MAX_BYTES || so.size > MAX_BYTES) return { action: "flag", reason: "file too large to reconcile automatically" };
  const bc = fs.readFileSync(cur), bo = fs.readFileSync(oth);
  if (bc.equals(bo)) return { action: "identical", detail: "byte-identical" };
  const tc = utf8(bc), to = utf8(bo);
  if (tc !== null && to !== null && norm(tc) === norm(to)) return { action: "identical", detail: "same text (line endings or trailing whitespace only)" };
  if (mode !== "full") return { action: "flag", reason: "the versions differ" };
  if (protectedPrefixes().some((p) => c.base.startsWith(p))) return { action: "flag", reason: "the versions differ in an area with a single owner" };
  if (tc === null || to === null || !c.base.endsWith(".md")) return { action: "flag", reason: "not a text note" };
  const m = additionsMerge({ current: tc, other: to, versions: versions(vaultRoot, gitDir, c.base) });
  return m.ok ? { action: "merge", text: m.text, base: m.base, otherText: to } : { action: "flag", reason: m.reason };
}

function auditNote(vaultRoot, c, now, fields, extra = "") {
  const abs = path.join(vaultRoot, qrel(c));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const body = `# Sync conflict reconciled automatically: \`${c.base}\`\n\n` +
    `Method: **${fields.method}**${fields.detail ? ` (${fields.detail})` : ""}. ${fields.method === "identical" ? "The other copy was removed; the current file was kept as is." : "Both sides' added lines were kept; the other copy was removed."}\n\n` +
    `- Other version was \`${c.rel}\` (changed ${c.when} on device ${c.device})\n- Undo: the manager's history has a snapshot of both versions from just before this change (${fields.snapshot ?? "none"}).\n` + extra;
  writeAtomic(abs, renderFrontmatter({ id: `q-${path.basename(abs, ".md")}`, kind: "question", status: "resolved", source: "conflict", resolution: `auto-${fields.method}`, created: now.toISOString().replace(/\.\d+Z$/, "Z"), resolved_at: now.toISOString().replace(/\.\d+Z$/, "Z"), conflict_path: c.rel, base_path: c.base }) + body);
}

// Reconcile what we are confident about; returns the conflicts still open. Snapshot before, commit after.
export function reconcileConflicts({ vaultRoot, gitDir, conflicts, mode, now = new Date(), decideFn = decide, commit = commitAll, log = () => {} }) {
  const plan = conflicts.map((c) => ({ c, d: decideFn({ vaultRoot, gitDir, c, mode, nowMs: now.getTime() }) }));
  const doable = plan.filter((p) => p.d.action === "identical" || p.d.action === "merge");
  const resolved = [];
  if (doable.length && gitDir) commit(vaultRoot, gitDir, `snapshot before reconciling ${doable.length} sync conflict(s)`);
  const snapshot = doable.length && gitDir ? "the commit named 'snapshot before reconciling'" : undefined;
  for (const { c, d } of doable) {
    if (d.action === "merge") writeAtomic(path.join(vaultRoot, c.base), d.text);
    fs.rmSync(path.join(vaultRoot, c.rel));
    const method = d.action === "merge" ? "additions-merge" : "identical";
    auditNote(vaultRoot, c, now, { method, detail: d.detail ?? (d.base ? `merged on ancestor ${d.base}` : ""), snapshot },
      d.action === "merge" ? `\n## The other version, before the merge\n\n\`\`\`\`markdown\n${d.otherText.replace(/\n$/, "")}\n\`\`\`\`\n` : "");
    fs.appendFileSync(path.join(vaultRoot, "Knowledge/log.md"), `- ${now.toISOString().replace(/\.\d+Z$/, "Z")} reconcile ${c.base} via ${method}\n`);
    resolved.push({ rel: c.base, method });
    log({ reconciled: method });
  }
  if (resolved.length && gitDir) commit(vaultRoot, gitDir, `reconcile: ${resolved.length} sync conflict(s) resolved automatically (${resolved.map((r) => r.method).join(", ")})`);
  const done = new Set(doable.map((p) => p.c.rel));
  const deferred = new Set(plan.filter((p) => p.d.action === "defer").map((p) => p.c.rel));
  return { resolved, remaining: conflicts.filter((c) => !done.has(c.rel) && !deferred.has(c.rel)) };
}

// write=false (paused): count only, touch nothing.
export function maintain({ vaultRoot, gitDir, write, mode = "full", now = new Date(), commit = commitAll, log = () => {} }) {
  const found = findConflicts(vaultRoot);
  let added = 0, closed = 0, reconciled = 0, open = found;
  if (write) {
    if (found.length && mode !== "off") {
      const r = reconcileConflicts({ vaultRoot, gitDir, conflicts: found, mode, now, commit, log });
      reconciled = r.resolved.length; open = r.remaining;
    }
    added = recordConflicts(vaultRoot, open, now);
    closed = reconcileQuestions(vaultRoot, findConflicts(vaultRoot), now);
    if ((added || closed) && gitDir) commit(vaultRoot, gitDir, `maintenance: ${added} sync conflict(s) flagged, ${closed} resolved`);
  }
  return { conflicts: found.length - reconciled, added, closed, reconciled };
}
