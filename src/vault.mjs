// Read-only vault access: path safety, wikilink resolution, reading, search.
// No LLM here. Everything the seeker and Lumen's "Read wikilink" tool need.
import fs from "node:fs";
import path from "node:path";
import { normalizeWikiPath } from "./wikipath.mjs";
import { findBlock, findSection, findRange } from "./elements.mjs";
import { findBacklinks } from "./backlinks.mjs";
import { currentMap } from "./vault-map.mjs";

const SKIP_DIRS = new Set([".git", ".obsidian", ".stfolder", ".stversions", ".syncthing", "node_modules"]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { data: {}, body: text, bodyStartLine: 1 };
  const data = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    const li = /^\s+-\s+(.*)$/.exec(line);
    if (kv) {
      key = kv[1];
      let v = kv[2].trim();
      if (v === "") data[key] = [];
      else if (v.startsWith("[") && v.endsWith("]")) data[key] = v.slice(1, -1).split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
      else data[key] = v.replace(/^["']|["']$/g, "");
    } else if (li && key && Array.isArray(data[key])) data[key].push(li[1].trim().replace(/^["']|["']$/g, ""));
  }
  return { data, body: text.slice(m[0].length), bodyStartLine: m[0].split("\n").length };
}

// Any form of a vault path (see wikipath.mjs) -> { target, block, heading }, or null when it is not one.
export function parseWikilink(raw) {
  const n = normalizeWikiPath(raw);
  return n.ok ? { target: n.target, block: n.block, heading: n.heading, ...(n.lines ? { lines: n.lines } : {}) } : null;
}

export function findWikilinks(text) {
  return [...text.matchAll(/\[\[[^\]\n]+\]\]/g)].map((m) => m[0]);
}

const norm = (s) => s.toLowerCase().replace(/\.md$/, "").trim();

export class Vault {
  constructor(root) {
    this.root = fs.realpathSync(root);
    this._index = null;
    this.overlay = new Map(); // rel -> staged text (pages not yet on disk, or replacing disk content)
  }

  setOverlay(rel, text) { this.overlay.set(rel, text); this._index = null; }
  clearOverlay() { this.overlay.clear(); this._index = null; }
  readText(note) { return this.overlay.has(note.rel) ? this.overlay.get(note.rel) : fs.readFileSync(note.abs, "utf8"); }

  // Resolve a vault-relative path; refuse escapes and symlinks.
  safePath(rel) {
    const abs = path.resolve(this.root, rel);
    const r = path.relative(this.root, abs);
    if (r.startsWith("..") || path.isAbsolute(r)) throw new Error("path escapes vault");
    let cur = this.root;
    for (const part of r.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, part);
      if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) throw new Error("symlink refused");
    }
    return abs;
  }

  *walk(dir = this.root) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && this.rel(p) !== currentMap().threads) yield* this.walk(p); }
      else if (e.isFile() && e.name.endsWith(".md") && !/\.sync-conflict-\d{8}-\d{6}-[A-Z0-9]{7}/.test(e.name)) {   // conflict copies are not notes
        if (fs.statSync(p).size <= MAX_FILE_BYTES) yield p;
      }
    }
  }

  rel(abs) { return path.relative(this.root, abs).split(path.sep).join("/"); }

  index(force = false) {
    if (this._index && !force) return this._index;
    const notes = [], byName = new Map(), byId = new Map(), byPath = new Map();
    const add = (map, k, v) => { k = norm(k); if (!map.has(k)) map.set(k, []); map.get(k).push(v); };
    const entries = [];
    const seen = new Set();
    for (const abs of this.walk()) { const rel = this.rel(abs); seen.add(rel); entries.push({ rel, abs }); }
    for (const rel of this.overlay.keys()) if (!seen.has(rel)) entries.push({ rel, abs: path.join(this.root, rel) });
    for (const { rel, abs } of entries) {
      const text = this.overlay.has(rel) ? this.overlay.get(rel) : fs.readFileSync(abs, "utf8");
      const fm = parseFrontmatter(text);
      const n = { rel, abs, fm: fm.data, title: fm.data.title || path.basename(rel, ".md") };
      notes.push(n);
      byPath.set(norm(rel), n);
      add(byName, path.basename(rel, ".md"), n);
      if (fm.data.title) add(byName, fm.data.title, n);
      for (const a of [].concat(fm.data.aliases ?? [])) add(byName, a, n);
      if (fm.data.id) add(byId, fm.data.id, n);
    }
    return (this._index = { notes, byName, byId, byPath });
  }

  // -> { ok, note, via } or { ok:false, error }
  resolveTarget(target) {
    const ix = this.index();
    const t = norm(target);
    let hits = [];
    if (t.includes("/")) {
      hits = [...ix.byPath.entries()].filter(([k]) => k === t || k.endsWith("/" + t)).map(([, v]) => v);
    } else {
      hits = ix.byName.get(t) ?? ix.byId.get(t) ?? [];
    }
    hits = [...new Set(hits)];
    if (hits.length === 0) return { ok: false, error: `no note matches "${target}"` };
    // prefer active, then shortest path
    hits.sort((a, b) => (a.fm.status && a.fm.status !== "active" ? 1 : 0) - (b.fm.status && b.fm.status !== "active" ? 1 : 0) || a.rel.length - b.rel.length);
    let note = hits[0], via = "direct";
    for (let hop = 0; hop < 3 && note.fm.redirect_to; hop++) {
      const r = this.resolveTarget(String(note.fm.redirect_to).replace(/^\[\[|\]\]$/g, ""));
      if (!r.ok) return { ok: false, error: `redirect from ${note.rel} is broken` };
      note = r.note; via = "redirect";
    }
    return { ok: true, note, via, ambiguous: hits.length > 1 ? hits.map((h) => h.rel) : undefined };
  }

  static blockOf(lines, id) { return findBlock(lines, id)?.text ?? null; }
  static sectionOf(lines, heading) { return findSection(lines, heading)?.text ?? null; }

  // Resolve and read a wikilink or any other form of a vault path (wikipath.mjs). Returns
  //   { ok, path, kind, status, notes[], truncated, text, startLine, endLine, idLine? }
  // or { ok:false, error }. Lines are absolute in the file (1-based, inclusive, counting the front matter), so an edit can target exactly
  // what was read. kind: note | section | block (with blockKind) | lines.
  readLink(raw, { maxChars = 6000 } = {}) {
    const p = parseWikilink(raw);
    if (!p) return { ok: false, error: `not a vault path or wikilink: ${raw}` };
    const r = this.resolveTarget(p.target);
    if (!r.ok) return r;
    const text = this.readText(r.note);
    const { body, bodyStartLine } = parseFrontmatter(text);
    const off = bodyStartLine - 1;
    const lines = body.split(/\r?\n/);
    const all = text.split(/\r?\n/);
    const notes = [];
    let out, kind = "note", startLine, endLine, idLine, blockKind;
    if (p.block) {
      const f = findBlock(lines, p.block);
      if (!f) return { ok: false, error: `block ^${p.block} not found in ${r.note.rel}` };
      out = f.text; kind = "block"; blockKind = f.kind;
      startLine = off + f.start + 1; endLine = off + f.end + 1; idLine = off + f.idLine + 1;
      if (f.count > 1) notes.push(`id ^${p.block} occurs ${f.count} times; used the first`);
      if (f.kind === "empty") notes.push(`^${p.block} labels nothing (no block above it)`);
    } else if (p.heading) {
      const f = findSection(lines, p.heading);
      if (!f) return { ok: false, error: `heading "${p.heading}" not found in ${r.note.rel}` };
      out = f.text; kind = "section"; startLine = off + f.start + 1; endLine = off + f.end + 1;
    } else if (p.lines) {
      const f = findRange(all, p.lines.start, p.lines.end);
      if (!f) return { ok: false, error: `lines ${p.lines.start}-${p.lines.end} are outside ${r.note.rel}` };
      out = f.text; kind = "lines"; startLine = f.start + 1; endLine = f.end + 1;
      if (f.clamped) notes.push(`the note ends at line ${endLine}`);
    } else {
      out = body; startLine = off + 1; endLine = Math.max(off + 1, off + lines.length - (lines[lines.length - 1] === "" ? 1 : 0));
    }
    const st = r.note.fm.status;
    if (st && st !== "active") notes.push(`status: ${st}${r.note.fm.superseded_by ? ` (superseded_by ${r.note.fm.superseded_by})` : ""}`);
    if (r.via === "redirect") notes.push("followed a redirect");
    if (r.ambiguous) notes.push(`ambiguous name; also matches: ${r.ambiguous.slice(1).join(", ")}`);
    const truncated = out.length > maxChars;
    return {
      ok: true, path: r.note.rel, kind, ...(blockKind ? { blockKind } : {}), status: st ?? "active", notes, truncated,
      text: truncated ? out.slice(0, maxChars) + "\n[truncated]" : out, startLine, endLine, ...(idLine ? { idLine } : {}),
    };
  }

  // Does every part of this wikilink resolve? (used to verify citations)
  checkLink(raw) {
    const r = this.readLink(raw, { maxChars: 1 });
    return r.ok ? { ok: true, path: r.path, status: r.status } : { ok: false, error: r.error };
  }

  // Incoming links, resolved the way Obsidian resolves them (bare names, path suffixes, relative Markdown links, case, aliases). See backlinks.mjs.
  backlinks(target, limit = 20) {
    const r = this.resolveTarget(target);
    if (!r.ok) return r;
    const b = findBacklinks(this.root, r.note.rel, { limit: Math.max(limit * 5, 100) });
    return { ok: true, note: r.note.rel, backlinks: [...new Set(b.hits.map((h) => h.from))].slice(0, limit), hits: b.hits.slice(0, limit * 3), possible: b.possible.slice(0, 20), truncated: b.truncated };
  }

  search(query, { limit = 8, includeArchived = false, snippetLines = 3, exclude = [] } = {}) {
    const terms = query.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((t) => t.length > 1);
    if (!terms.length) return [];
    const results = [];
    for (const n of this.index().notes) {
      const st = n.fm.status;
      if (!includeArchived && st && st !== "active") continue;
      if (n.rel.startsWith("00-Inbox/")) continue; // unfiled drops are not knowledge
      if (exclude.some((x) => n.rel.startsWith(x))) continue;
      const text = this.readText(n);
      const { body } = parseFrontmatter(text);
      const lines = body.split(/\r?\n/);
      const head = (n.title + " " + [].concat(n.fm.aliases ?? []).join(" ")).toLowerCase();
      let score = 0;
      for (const t of terms) if (head.includes(t)) score += 5;
      const hit = [];
      lines.forEach((l, i) => {
        const ll = l.toLowerCase();
        let s = 0;
        for (const t of terms) if (ll.includes(t)) s += /^#{1,6}\s/.test(l) ? 3 : 1;
        if (s) { score += s; hit.push({ i, s }); }
      });
      if (!score) continue;
      hit.sort((a, b) => b.s - a.s);
      const snippets = hit.slice(0, snippetLines).sort((a, b) => a.i - b.i).map((h) => lines[h.i].slice(0, 300));
      results.push({ path: n.rel, title: n.title, status: st ?? "active", lastVerified: n.fm.last_verified, score, snippets });
    }
    return results.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}
