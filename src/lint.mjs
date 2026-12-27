#!/usr/bin/env node
// vault-lint: read-only checks (and an explicit --write for text) over a vault. Deterministic, no model, no network.
//   node src/lint.mjs text  <vault> [--write] [--map file]   typographic and invisible characters, per file (counts only, never content)
//   node src/lint.mjs length <vault> [--all] [--limit N]    notes over 200 lines (soft limit: split them); knowledge pages, or all non-evidence notes with --all
//   node src/lint.mjs names <vault> [--map file]             collisions (case, Unicode form, look-alike) and non-portable names
// Evidence is never touched: transcripts, originals and the inbox (by the roles map) are skipped by `text --write`.
// Exit status: text 0 (informational; --write 0), names 2 when there is a collision or an illegal name, 0 otherwise
// (typographic characters in names are reported as warnings until the legacy names are dealt with).
import fs from "node:fs";
import path from "node:path";
import { census, checkName, findNameProblems, normalizeText } from "./hygiene.mjs";
import { loadMap, currentMap, inRole } from "./vault-map.mjs";

const EVIDENCE = ["live", "transcripts", "originals", "inbox", "daily", "weekly", "monthly", "quarterly", "yearly"];
const SKIP_DIRS = new Set([".git", ".obsidian", ".trash", "node_modules", ".stfolder", ".stversions"]);
const isTypographic = (p) => p.startsWith("contains typographic");

export function walk(root) {
  const files = [], dirs = [];
  (function rec(rel) {
    let ents;
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    const names = ents.filter((e) => !SKIP_DIRS.has(e.name)).map((e) => e.name);
    dirs.push({ rel, names });
    for (const e of ents) {
      if (SKIP_DIRS.has(e.name) || e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (r === currentMap().threads) continue; // derived files: not notes
      if (e.isDirectory()) rec(r);
      else if (e.isFile() && /\.md$/i.test(e.name)) files.push(r);
    }
  })("");
  return { files, dirs };
}

export function lintText(root, { write = false, map } = {}) {
  const m = map ?? loadMap(process.env.VAULT_MAP);
  const evidence = (rel) => ["live", "transcripts", "originals", "inbox"].some((r) => inRole(m, r, rel));
  const total = {}, perFile = [];
  let changed = 0, flagged = 0, skipped = 0;
  for (const rel of walk(root).files) {
    const abs = path.join(root, rel);
    const text = fs.readFileSync(abs, "utf8");
    const c = census(text);
    if (!Object.keys(c).length) continue;
    for (const [k, v] of Object.entries(c)) total[k] = (total[k] ?? 0) + v;
    const entry = { file: rel, counts: c, evidence: evidence(rel) };
    if (c["bidi-control"]) flagged++;
    if (write) {
      if (entry.evidence) { skipped++; entry.written = false; }
      else {
        const r = normalizeText(text);
        if (r.text !== text) { fs.writeFileSync(`${abs}.tmp`, r.text); fs.renameSync(`${abs}.tmp`, abs); changed++; entry.written = true; }
      }
    }
    perFile.push(entry);
  }
  return { total, files: perFile.length, changed, flagged, skippedEvidence: skipped, perFile };
}

export const SOFT_LINE_LIMIT = 200;

/**
 * Soft limit: a note over `limit` lines should be split. A WARNING (nothing is blocked or rewritten), with where to cut: the page's
 * top-level sections and their sizes, biggest first. Applies to compiled pages under the knowledge folder by default (facts are capped at
 * one short claim already); `all: true` covers every note outside evidence. Evidence (originals, transcripts, digests, inbox) is exempt.
 */
export function lintLength(root, { limit = SOFT_LINE_LIMIT, all = false, map } = {}) {
  const m = map ?? loadMap(process.env.VAULT_MAP);
  const out = [];
  for (const rel of walk(root).files) {
    if (EVIDENCE.some((r) => inRole(m, r, rel))) continue;
    if (rel.startsWith(`${m.knowledge}/Facts/`)) continue;                 // facts have their own limit (one short claim; the fact lint flags more)
    if (!all && !inRole(m, "knowledge", rel)) continue;
    if (path.posix.basename(rel) === "SCHEMA.md" || /\/(index|log)\.md$/.test(rel)) continue;     // code-maintained
    const lines = fs.readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    const n = lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
    if (n <= limit) continue;
    const secs = []; let cur = null, inFence = false;
    lines.forEach((l, i) => {
      if (/^(```|~~~)/.test(l.trimStart())) inFence = !inFence;
      const h = !inFence && /^## (.+)/.exec(l);
      if (h) { cur = { section: h[1].trim(), line: i + 1, lines: 0 }; secs.push(cur); }
      if (cur) cur.lines++;
    });
    out.push({ file: rel, lines: n, over: n - limit, splitAt: secs.sort((a, b) => b.lines - a.lines).slice(0, 5), advice: secs.length > 1 ? "split by section: move the largest sections to their own pages and link them" : "no ## sections to cut along: add structure, then split" });
  }
  return { limit, over: out.length, files: out.sort((a, b) => b.lines - a.lines) };
}

export function lintNames(root) {
  const { dirs } = walk(root);
  const collisions = [], illegal = [], warnings = [], longPaths = [];
  for (const d of dirs) {
    const r = findNameProblems(d.names);
    for (const g of r.collisions) collisions.push({ dir: d.rel || ".", names: g });
    for (const p of r.problems) {
      const hard = p.problems.filter((x) => !isTypographic(x));
      if (hard.length) illegal.push({ dir: d.rel || ".", name: p.name, problems: hard });
      if (p.problems.some(isTypographic)) warnings.push({ dir: d.rel || ".", name: p.name });
    }
    for (const n of d.names) {
      const full = d.rel ? `${d.rel}/${n}` : n;
      if (full.length > 240) longPaths.push(full);
    }
  }
  return { collisions, illegal, warnings, longPaths, ok: !collisions.length && !illegal.length && !longPaths.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const mi = args.indexOf("--map");
  const mapFile = mi >= 0 ? args.splice(mi, 2)[1] : undefined;
  const write = args.includes("--write");
  const [cmd, root] = args.filter((a) => a !== "--write");
  if (!root || !fs.existsSync(root)) { process.stderr.write("usage: lint.mjs text|names|length <vault> [--write] [--map file]\n"); process.exit(64); }
  const out = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");
  if (cmd === "text") {
    const r = lintText(root, { write, map: mapFile ? loadMap(mapFile) : undefined });
    out({ ...r, perFile: r.perFile.slice(0, 200), perFileShown: Math.min(200, r.perFile.length) });
  } else if (cmd === "length") {
    const li = args.indexOf("--limit");
    out(lintLength(root, { all: args.includes("--all"), limit: li >= 0 ? Number(args[li + 1]) : SOFT_LINE_LIMIT, map: mapFile ? loadMap(mapFile) : undefined }));
  } else if (cmd === "names") {
    const r = lintNames(root);
    out({ ...r, warnings: r.warnings.length, warningsSample: r.warnings.slice(0, 20) });
    process.exit(r.ok ? 0 : 2);
  } else { process.stderr.write("usage: lint.mjs text|names|length <vault>\n"); process.exit(64); }
}
