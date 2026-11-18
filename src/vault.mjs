// Read-only vault access: path safety, wikilink resolution, reading, search.
// No LLM here. Everything the seeker and Lumen's "Read wikilink" tool need.
import fs from "node:fs";
import path from "node:path";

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

// [[target|alias]] with target = path-or-name [#heading | #^block]
export function parseWikilink(raw) {
  const m = /^\s*\[\[([^\]]+)\]\]\s*$/.exec(raw) ?? /^\s*([^\[\]]+?)\s*$/.exec(raw);
  if (!m) return null;
  let inner = m[1];
  inner = inner.split("|")[0];
  let target = inner, anchor = null;
  const h = inner.indexOf("#");
  if (h >= 0) { target = inner.slice(0, h); anchor = inner.slice(h + 1); }
  target = target.trim();
  if (!target) return null;
  if (anchor && anchor.startsWith("^")) return { target, block: anchor.slice(1).trim(), heading: null };
  return { target, block: null, heading: anchor ? anchor.trim() : null };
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
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) yield* this.walk(p); }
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

  static blockOf(lines, id) {
    const re = new RegExp(`(^|\\s)\\^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
    const i = lines.findIndex((l) => re.test(l));
    if (i < 0) return null;
    // a standalone "^id" line labels the paragraph above it (Obsidian allows a blank line between, as for quote blocks)
    if (lines[i].trim() === `^${id}`) {
      let e = i - 1;
      while (e >= 0 && lines[e].trim() === "") e--;
      if (e < 0) return "";
      let s = e;
      while (s > 0 && lines[s - 1].trim() !== "") s--;
      return lines.slice(s, e + 1).join("\n");
    }
    return lines[i].replace(re, "").trim();
  }

  static sectionOf(lines, heading) {
    const want = heading.toLowerCase().trim();
    const i = lines.findIndex((l) => /^#{1,6}\s/.test(l) && l.replace(/^#+\s*/, "").trim().toLowerCase() === want);
    if (i < 0) return null;
    const level = /^#+/.exec(lines[i])[0].length;
    let e = i + 1;
    while (e < lines.length && !(/^#{1,6}\s/.test(lines[e]) && /^#+/.exec(lines[e])[0].length <= level)) e++;
    return lines.slice(i, e).join("\n");
  }

  // Resolve and read a wikilink. Returns { ok, path, status, text, notes[] } or { ok:false, error }.
  readLink(raw, { maxChars = 6000 } = {}) {
    const p = parseWikilink(raw);
    if (!p) return { ok: false, error: `not a wikilink: ${raw}` };
    const r = this.resolveTarget(p.target);
    if (!r.ok) return r;
    const text = this.readText(r.note);
    const { body } = parseFrontmatter(text);
    const lines = body.split(/\r?\n/);
    let out, kind = "note";
    if (p.block) {
      out = Vault.blockOf(lines, p.block);
      if (out == null) return { ok: false, error: `block ^${p.block} not found in ${r.note.rel}` };
      kind = "block";
    } else if (p.heading) {
      out = Vault.sectionOf(lines, p.heading);
      if (out == null) return { ok: false, error: `heading "${p.heading}" not found in ${r.note.rel}` };
      kind = "section";
    } else out = body;
    const notes = [];
    const st = r.note.fm.status;
    if (st && st !== "active") notes.push(`status: ${st}${r.note.fm.superseded_by ? ` (superseded_by ${r.note.fm.superseded_by})` : ""}`);
    if (r.via === "redirect") notes.push("followed a redirect");
    if (r.ambiguous) notes.push(`ambiguous name; also matches: ${r.ambiguous.slice(1).join(", ")}`);
    const truncated = out.length > maxChars;
    return { ok: true, path: r.note.rel, kind, status: st ?? "active", notes, truncated, text: truncated ? out.slice(0, maxChars) + "\n[truncated]" : out };
  }

  // Does every part of this wikilink resolve? (used to verify citations)
  checkLink(raw) {
    const r = this.readLink(raw, { maxChars: 1 });
    return r.ok ? { ok: true, path: r.path, status: r.status } : { ok: false, error: r.error };
  }

  backlinks(target, limit = 20) {
    const r = this.resolveTarget(target);
    if (!r.ok) return r;
    const names = new Set([norm(path.basename(r.note.rel, ".md")), norm(r.note.title), ...[].concat(r.note.fm.aliases ?? []).map(norm)]);
    const out = [];
    for (const n of this.index().notes) {
      if (n === r.note) continue;
      const text = this.readText(n);
      for (const l of findWikilinks(text)) {
        const p = parseWikilink(l);
        if (p && (names.has(norm(p.target)) || norm(p.target) === norm(r.note.rel))) { out.push(n.rel); break; }
      }
      if (out.length >= limit) break;
    }
    return { ok: true, note: r.note.rel, backlinks: out };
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
