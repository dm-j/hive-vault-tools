// Wikilink-aware move/rename, and the nightly name hygiene built on it.
//
// Obsidian rewrites links when a person renames a note in its UI. Nothing does when the manager moves a file on the server, and
// citations pin paths, so a bare `mv` silently breaks them. Every move in the vault goes through planMoves/applyPlan:
//   * every inbound link (wikilink, embed, Markdown link; with #heading, #^block, |alias kept) is found and rewritten minimally;
//   * a move that would create a case collision or a case ambiguity, or put an em/en dash or a Windows-illegal character in a name,
//     FAILS with a reason the caller can act on (nothing is touched);
//   * evidence (originals, sealed transcripts and digests) is never edited: links inside it that a move would break are reported,
//     and the move is refused unless a redirect stub (`redirect_to`) is left at the old path;
//   * dry run first (planMoves writes nothing), then applyPlan with a snapshot commit before and a commit after.
// Link resolution follows Obsidian: case-insensitive; a target with a slash is a path from the vault root (or a path suffix), a bare
// name matches a file name anywhere (".md" optional); if several match, the shortest path wins.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { writeAtomic, renderFrontmatter } from "./fm.mjs";
import { currentMap, isEvidencePath, inRole } from "../vault-map.mjs";
import { commitAll } from "./git.mjs";

const SKIP_DIR = new Set([".git", ".stfolder", ".stversions", ".obsidian", ".syncthing", ".trash", "node_modules", ".hive-local"]);
export const DASH_RE = /[\u2013\u2014\u2015]/;                 // en dash, em dash, horizontal bar
export const hasDash = (s) => DASH_RE.test(s);
export const cleanName = (s) => s.replace(/[\u2013\u2014\u2015]/g, "-");
const nfc = (s) => s.normalize("NFC");
const low = (s) => nfc(s).toLowerCase();
const isMd = (rel) => /\.md$/i.test(rel);
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const WIN_BAD = /[<>:"\\|?*\u0000-\u001f]/;
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Every regular file and directory (vault-relative, "/" separated), skipping hidden and tool folders and symlinks. */
export function listAll(root) {
  const files = [], dirs = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink() || e.name.startsWith(".") || SKIP_DIR.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (r === currentMap().threads) continue; // derived files: not notes
      if (e.isDirectory()) { dirs.push(r); walk(path.join(dir, e.name), r); } else if (e.isFile()) files.push(r);
    }
  };
  walk(root, "");
  return { files, dirs };
}

// ---- resolution -------------------------------------------------------------------------------------------------------------

export function buildIndex(files) {
  const byPath = new Map(), byName = new Map(), set = new Set(files);
  const add = (m, k, r) => { const a = m.get(k); if (a) a.push(r); else m.set(k, [r]); };
  for (const f of files) {
    const lf = low(f); add(byPath, lf, f);
    if (isMd(f)) add(byPath, lf.replace(/\.md$/, ""), f);
    const b = low(path.posix.basename(f)); add(byName, b, f);
    if (isMd(f)) add(byName, b.replace(/\.md$/, ""), f);
  }
  return { byPath, byName, set, suffix: new Map() };
}
const best = (a) => [...new Set(a)].sort((x, y) => x.length - y.length || (x < y ? -1 : 1))[0] ?? null;

/** Obsidian-style: a path from the root, a path suffix, or a bare name. Returns the vault-relative file or null. */
export function resolveName(idx, target) {
  const key = low(target.trim().replace(/\\/g, "/").replace(/^\/+/, ""));
  if (!key) return null;
  if (!key.includes("/")) return best(idx.byName.get(key) ?? []);
  const exact = idx.byPath.get(key);
  if (exact) return best(exact);
  let hits = idx.suffix.get(key);
  if (!hits) { hits = []; for (const [k, v] of idx.byPath) if (k.endsWith("/" + key)) hits.push(...v); idx.suffix.set(key, hits); }
  return best(hits);
}

// ---- link parsing -----------------------------------------------------------------------------------------------------------

const WIKI = /(!?)\[\[([^\[\]|#\\]+)((?:#[^\[\]|\\]*)?)(\\?\|[^\[\]]*)?\]\]/g;
const MDL = /(!?)\[([^\[\]]*)\]\(\s*(<[^>\n]*>|[^)\s]*)((?:\s+(?:"[^"]*"|'[^']*'))?)\s*\)/g;

function codeRanges(text) {
  const r = []; let pos = 0, fence = null;
  for (const line of text.split("\n")) {
    const len = line.length + 1, t = line.trimStart();
    if (fence) { r.push([pos, pos + len]); if (t.startsWith(fence)) fence = null; }
    else if (/^(```|~~~)/.test(t)) { fence = t.slice(0, 3); r.push([pos, pos + len]); }
    else for (const m of line.matchAll(/(`+)(?:(?!\1)[\s\S])+?\1/g)) r.push([pos + m.index, pos + m.index + m[0].length]);
    pos += len;
  }
  return r;
}

/** Links of a note: { kind: "wiki"|"md", start, end, raw, target, ... }. Code blocks and spans are skipped. */
export function parseLinks(text) {
  const code = codeRanges(text), out = [];
  const inCode = (i) => code.some(([a, b]) => i >= a && i < b);
  for (const m of text.matchAll(WIKI)) {
    if (inCode(m.index)) continue;
    out.push({ kind: "wiki", start: m.index, end: m.index + m[0].length, raw: m[0], embed: m[1], target: m[2], anchor: m[3] ?? "", alias: m[4] ?? "" });
  }
  for (const m of text.matchAll(MDL)) {
    if (inCode(m.index)) continue;
    const angle = m[3].startsWith("<"), inner = angle ? m[3].slice(1, -1) : m[3];
    const h = inner.indexOf("#"), pathPart = h >= 0 ? inner.slice(0, h) : inner, anchor = h >= 0 ? inner.slice(h) : "";
    if (!pathPart || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(pathPart) && !/^[A-Za-z]:[\\/]/.test(pathPart)) continue;      // pure anchor or external
    let dec; try { dec = decodeURIComponent(pathPart); } catch { continue; }
    out.push({ kind: "md", start: m.index, end: m.index + m[0].length, raw: m[0], embed: m[1], text: m[2], angle, pct: pathPart !== dec, target: dec, anchor, title: m[4] ?? "" });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Where does this link point, seen from the note `srcRel`? Markdown links may be relative to the note's folder. */
export function resolveLink(idx, link, srcRel) {
  if (link.kind === "md" && !link.target.startsWith("/")) {
    const rel = path.posix.normalize(path.posix.join(path.posix.dirname(srcRel), link.target));
    if (!rel.startsWith("..")) { const k = low(rel); const hit = idx.byPath.get(k); if (hit) return best(hit); }
  }
  return resolveName(idx, link.target);
}

const stripMd = (s) => s.replace(/\.md$/i, "");

/** The text a link should carry to reach `newRel`, keeping its style (bare name, path suffix, full path, relative), or null if unchanged. */
function rewriteTarget(link, newRel, srcNewRel, postIdx) {
  const t = link.target, hadMd = isMd(t), newIsMd = isMd(newRel);
  const shape = (rel) => (newIsMd && !hadMd ? stripMd(rel) : rel);
  let cands;
  if (link.kind === "md" && t.startsWith("/")) cands = ["/" + newRel];
  else if (link.kind === "md" && /^\.{1,2}\//.test(t)) {
    const r = path.posix.relative(path.posix.dirname(srcNewRel), newRel);
    cands = [(t.startsWith("./") && !r.startsWith(".") ? "./" : "") + r];
  } else {
    const segs = t.replace(/^\/+/, "").split("/").length, newSegs = newRel.split("/");
    cands = [];
    const tail = (n) => shape(newSegs.slice(-Math.min(n, newSegs.length)).join("/"));
    cands.push((t.startsWith("/") ? "/" : "") + tail(segs));
    cands.push(shape(newRel));
  }
  for (const c of cands) {
    const probe = { ...link, target: c };
    if (resolveLink(postIdx, probe, srcNewRel) === newRel) return c;
  }
  return shape(newRel);
}

function rebuild(link, target) {
  if (link.kind === "wiki") return `${link.embed}[[${target}${link.anchor}${link.alias}]]`;
  const enc = link.angle ? target : link.pct ? target.split("/").map((s) => encodeURIComponent(s)).join("/") : target;
  const dest = link.angle ? `<${enc}${link.anchor}>` : `${enc}${link.anchor}`;
  return `${link.embed}[${link.text}](${dest}${link.title})`;
}

// ---- planning ---------------------------------------------------------------------------------------------------------------

const normRel = (p) => nfc(String(p ?? "")).replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
const err = (code, message, p) => ({ code, message, ...(p ? { path: p } : {}) });

function badSegment(seg) {
  if (!seg || seg === "." || seg === "..") return "an empty or relative segment";
  if (hasDash(seg)) return `an em/en dash (use "${cleanName(seg)}")`;
  if (WIN_BAD.test(seg)) return "a character Windows cannot hold (< > : \" \\ | ? * or a control character)";
  if (/[. ]$/.test(seg)) return "a trailing dot or space";
  if (WIN_RESERVED.test(seg)) return "a name reserved on Windows";
  if (seg.startsWith(".")) return "a leading dot (hidden)";
  if (seg.length > 120) return "more than 120 characters";
  return null;
}

/**
 * planMoves(root, { moves: [[from, to], ...], stub, map }) -> { ok, errors[], moves[], edits[], stubs[], unrewritable[], stats }
 * Writes nothing. `from` is a file or a folder (all of it moves). errors name a code: not-found, bad-path, bad-name, protected, exists,
 * duplicate-target, case-collision, case-ambiguity, unrewritable-links.
 */
export function planMoves(root, { moves, stub = false, map = currentMap() } = {}) {
  const errors = [];
  const { files, dirs } = listAll(root);
  const fileSet = new Set(files), dirSet = new Set(dirs);
  const protectedPath = (rel) => isEvidencePath(map, rel) || inRole(map, "inbox", rel) || inRole(map, "registry", rel);
  const fm = new Map(), dirMoves = [], targets = new Map();

  for (const [f0, t0] of moves ?? []) {
    const from = normRel(f0), to = normRel(t0);
    if (!from || !to) { errors.push(err("bad-path", "a move needs a from and a to", f0)); continue; }
    if (from === to) { errors.push(err("bad-path", "from and to are the same", from)); continue; }
    const isFile = fileSet.has(from), isDir = dirSet.has(from);
    if (!isFile && !isDir) { errors.push(err("not-found", `no such file or folder: ${from}`, from)); continue; }
    let bad = false;
    for (const seg of to.split("/")) { const why = badSegment(seg); if (why) { errors.push(err("bad-name", `the new path has ${why}: ${to}`, to)); bad = true; break; } }
    if (isFile && !bad) {
      const ef = from.match(/\.[^./]+$/)?.[0]?.toLowerCase(), et = to.match(/\.[^./]+$/)?.[0]?.toLowerCase();
      if (ef !== et) { errors.push(err("bad-name", `the extension must stay the same (${ef ?? "none"})`, to)); bad = true; }
    }
    if (isDir && to.startsWith(from + "/")) { errors.push(err("bad-path", "a folder cannot move into itself", to)); bad = true; }
    if (bad) continue;
    if (protectedPath(from) || protectedPath(to)) { errors.push(err("protected", "evidence, the Inbox and the Registry are not moved by name: they have their own owners", protectedPath(from) ? from : to)); continue; }
    if (isFile) { fm.set(from, to); targets.set(to, (targets.get(to) ?? 0) + 1); }
    else {
      dirMoves.push({ from, to });
      for (const f of files) if (f.startsWith(from + "/")) { const n = to + f.slice(from.length); fm.set(f, n); targets.set(n, (targets.get(n) ?? 0) + 1); }
      if (![...fm.keys()].some((k) => k.startsWith(from + "/"))) { /* an empty folder: moved as a folder */ }
    }
  }
  if (errors.length) return { ok: false, errors, moves: [], edits: [], stubs: [], unrewritable: [], stats: {} };

  const movedFiles = new Set(fm.keys());
  const postFiles = files.filter((f) => !movedFiles.has(f)).concat([...fm.values()]);
  const postEntries = new Set(postFiles);
  const addDirs = (f) => { const s = f.split("/"); for (let i = 1; i < s.length; i++) postEntries.add(s.slice(0, i).join("/")); };
  postFiles.forEach(addDirs);
  const movedDirFroms = new Set(dirMoves.map((d) => d.from));
  for (const d of dirs) if (!movedDirFroms.has(d) && !dirMoves.some((m) => d.startsWith(m.from + "/"))) postEntries.add(d);
  for (const m of dirMoves) postEntries.add(m.to);
  const byLower = new Map();
  for (const e of postEntries) { const k = low(e); const a = byLower.get(k); if (a) a.add(e); else byLower.set(k, new Set([e])); }
  const baseKey = (rel) => low(isMd(rel) ? stripMd(path.posix.basename(rel)) : path.posix.basename(rel));
  const baseExact = (rel) => (isMd(rel) ? stripMd(path.posix.basename(rel)) : path.posix.basename(rel));
  const postByBase = new Map();
  for (const f of postFiles) { const k = baseKey(f); const a = postByBase.get(k); if (a) a.push(f); else postByBase.set(k, [f]); }

  for (const [to, n] of targets) if (n > 1) errors.push(err("duplicate-target", `two moves land on ${to}`, to));
  const checkDest = (from, to) => {
    const existsExact = (fileSet.has(to) && !movedFiles.has(to)) || (dirSet.has(to) && !movedDirFroms.has(to));
    if (existsExact) errors.push(err("exists", `${to} already exists`, to));
    const segs = to.split("/");
    for (let i = 1; i <= segs.length; i++) {
      const p = segs.slice(0, i).join("/"), same = byLower.get(low(p));
      if (same && [...same].some((x) => x !== p)) {
        errors.push(err("case-collision", `${p} differs only in letter case from ${[...same].filter((x) => x !== p).join(", ")}; rename to a different name or use the existing spelling`, to));
        break;
      }
    }
  };
  for (const m of dirMoves) checkDest(m.from, m.to);
  for (const [from, to] of fm) if (!dirMoves.some((m) => from.startsWith(m.from + "/"))) checkDest(from, to);
  for (const [, to] of fm) {
    const group = postByBase.get(baseKey(to)) ?? [];
    const others = group.filter((g) => baseExact(g) !== baseExact(to));
    if (others.length) errors.push(err("case-ambiguity", `the name "${baseExact(to)}" would sit next to "${[...new Set(others.map(baseExact))].join('", "')}" (${others.slice(0, 3).join(", ")}): links resolve without regard to case, so they could not tell them apart. Choose another name, or use the existing spelling`, to));
  }
  if (errors.length) return { ok: false, errors: dedupe(errors), moves: [], edits: [], stubs: [], unrewritable: [], stats: {} };

  // links
  const preIdx = buildIndex(files), postIdx = buildIndex(postFiles);
  const edits = [], unrewritable = [], need = new Set(), shas = {};
  for (const src of files) {
    if (!isMd(src)) continue;
    const text = fs.readFileSync(path.join(root, src), "utf8");
    shas[src] = sha(text);
    const srcNew = fm.get(src) ?? src, prot = protectedPath(src), list = [];
    for (const link of parseLinks(text)) {
      const pre = resolveLink(preIdx, link, src);
      if (!pre) continue;                                     // broken before: not ours to fix here
      const newP = fm.get(pre) ?? pre, moved = fm.has(pre);
      const postRes = resolveLink(postIdx, link, srcNew);
      if (prot) { if (postRes !== newP) { unrewritable.push({ file: src, link: link.raw.slice(0, 120), target: pre }); need.add(pre); } continue; }
      if (!moved && postRes === newP && !(link.kind === "md" && srcNew !== src)) continue;
      const cand = rewriteTarget(link, newP, srcNew, postIdx);
      if (cand === link.target) continue;
      list.push({ start: link.start, end: link.end, from: link.raw, to: rebuild(link, cand) });
    }
    if (list.length) edits.push({ file: src, writeAt: srcNew, changes: list });
  }
  const stubs = [];
  if (unrewritable.length) {
    const nonMd = [...need].filter((n) => !isMd(n));
    if (!stub || nonMd.length) {
      errors.push(err("unrewritable-links", `${unrewritable.length} link(s) inside evidence files (${[...new Set(unrewritable.map((u) => u.file))].slice(0, 3).join(", ")}${new Set(unrewritable.map((u) => u.file)).size > 3 ? ", ..." : ""}) would break and cannot be edited` + (nonMd.length ? "; they point at non-note files, which cannot take a redirect stub" : "; move again with stub:true to leave a redirect at the old path")));
      return { ok: false, errors, moves: [], edits: [], stubs: [], unrewritable, stats: {} };
    }
    for (const n of need) stubs.push({ at: n, to: fm.get(n) });
  }
  const linksRewritten = edits.reduce((a, e) => a + e.changes.length, 0);
  const touched = new Set([...edits.map((e) => e.file), ...fm.keys()]);
  const hashes = Object.fromEntries([...touched].filter((f) => isMd(f)).map((f) => [f, shas[f] ?? sha(fs.readFileSync(path.join(root, f), "utf8"))]));
  return {
    ok: true, errors: [], moves: [...fm].map(([from, to]) => ({ from, to })), dirMoves, edits, stubs, unrewritable, hashes,
    stats: { files: fm.size, filesRewritten: edits.length, linksRewritten, stubs: stubs.length },
  };
}
const dedupe = (errs) => { const seen = new Set(); return errs.filter((e) => { const k = e.code + e.path + e.message; if (seen.has(k)) return false; seen.add(k); return true; }); };

// ---- applying ---------------------------------------------------------------------------------------------------------------

function renameSafe(a, b) {
  fs.mkdirSync(path.dirname(b), { recursive: true });
  if (low(a) === low(b) && a !== b) { const t = `${a}.hive-tmp-${crypto.randomBytes(3).toString("hex")}`; fs.renameSync(a, t); fs.renameSync(t, b); }
  else fs.renameSync(a, b);
}

/** Apply a plan from planMoves. Refuses if a file it read has changed since. Snapshot commit before, commit after (when gitDir is given). */
export function applyPlan(root, plan, { gitDir, commit = commitAll, label = "move" } = {}) {
  if (!plan.ok) return { ok: false, error: "the plan has errors" };
  for (const [rel, h] of Object.entries(plan.hashes ?? {})) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs) || sha(fs.readFileSync(abs, "utf8")) !== h) return { ok: false, error: `${rel} changed since the plan was made; plan again` };
  }
  if (gitDir) commit(root, gitDir, `snapshot before ${label}`);
  const contents = new Map();
  for (const e of plan.edits) {
    let text = fs.readFileSync(path.join(root, e.file), "utf8");
    for (const c of [...e.changes].sort((a, b) => b.start - a.start)) text = text.slice(0, c.start) + c.to + text.slice(c.end);
    contents.set(e.writeAt, text);
  }
  const dirFroms = plan.dirMoves ?? [];
  for (const d of dirFroms) renameSafe(path.join(root, d.from), path.join(root, d.to));
  const parents = new Set();
  for (const m of plan.moves) {
    if (dirFroms.some((d) => m.from.startsWith(d.from + "/"))) continue;
    renameSafe(path.join(root, m.from), path.join(root, m.to));
    parents.add(path.posix.dirname(m.from));
  }
  for (const [rel, text] of contents) writeAtomic(path.join(root, rel), text);
  for (const s of plan.stubs) {
    const target = stripMd(s.to);
    writeAtomic(path.join(root, s.at), `---\nkind: redirect\nstatus: superseded\nredirect_to: ${JSON.stringify(`[[${target}]]`)}\n---\n\nMoved to [[${target}]].\n`);
  }
  for (let p of parents) {
    while (p && p !== ".") {
      const abs = path.join(root, p);
      if (!fs.existsSync(abs) || fs.readdirSync(abs).length) break;
      fs.rmdirSync(abs); p = path.posix.dirname(p);
    }
  }
  const log = path.join(root, "Knowledge/log.md");
  if (fs.existsSync(log)) fs.appendFileSync(log, `- ${new Date().toISOString().replace(/\.\d+Z$/, "Z")} ${label}: ${plan.stats.files} file(s), ${plan.stats.linksRewritten} link(s) rewritten\n`);
  const c = gitDir ? commit(root, gitDir, `${label}: ${plan.stats.files} file(s) moved, ${plan.stats.linksRewritten} link(s) in ${plan.stats.filesRewritten} note(s) rewritten, ${plan.stats.stubs} stub(s)`) : null;
  return { ok: true, commit: c, stats: plan.stats };
}

/** The one entry point for the manager's tool and the CLI. apply=false is a dry run. */
export function moveNote({ vaultRoot, gitDir, from, to, apply = false, stub = false, map } = {}) {
  const root = fs.realpathSync(vaultRoot);
  const plan = planMoves(root, { moves: [[from, to]], stub, map });
  if (!plan.ok || !apply) return { ok: plan.ok, applied: false, errors: plan.errors, stats: plan.stats, moves: plan.moves, stubs: plan.stubs, sample: plan.edits.slice(0, 5).map((e) => ({ file: e.file, links: e.changes.slice(0, 3).map((c) => `${c.from} -> ${c.to}`) })) };
  const r = applyPlan(root, plan, { gitDir, label: "move" });
  return { ok: r.ok, applied: r.ok, error: r.error, commit: r.commit, stats: plan.stats };
}

// ---- nightly hygiene --------------------------------------------------------------------------------------------------------

const mtime = (root, rel) => { try { const s = fs.statSync(path.join(root, rel)); return s.birthtimeMs > 0 ? Math.min(s.birthtimeMs, s.mtimeMs) : s.mtimeMs; } catch { return Infinity; } };
const splitExt = (name) => { const e = path.posix.extname(name); return [e ? name.slice(0, -e.length) : name, e]; };

/** What the nightly job would change: { dash: [[from,to]], caseDup: [{keep, from, to}], caseBase: [[from,to]] }. Evidence, Inbox, Registry untouched. */
export function planNameFixes(root, { map = currentMap() } = {}) {
  const { files, dirs } = listAll(root);
  const prot = (rel) => isEvidencePath(map, rel) || inRole(map, "inbox", rel) || inRole(map, "registry", rel);
  const taken = new Set([...files, ...dirs].map(low));
  const free = (rel) => {
    if (!taken.has(low(rel))) { taken.add(low(rel)); return rel; }
    const dir = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel) + "/", [stem, ext] = splitExt(path.posix.basename(rel));
    for (let i = 2; ; i++) { const c = `${dir}${stem} (${i})${ext}`; if (!taken.has(low(c))) { taken.add(low(c)); return c; } }
  };
  const out = { dash: [], caseDup: [], caseBase: [] };

  // same folder, names that differ only by case (files or folders): keep the oldest spelling, rename the rest
  const groups = new Map();
  for (const e of [...files, ...dirs]) { if (prot(e)) continue; const k = low(e); (groups.get(k) ?? groups.set(k, []).get(k)).push(e); }
  const renamedFiles = new Set();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const ordered = [...g].sort((a, b) => mtime(root, a) - mtime(root, b) || (a < b ? -1 : 1));
    for (const loser of ordered.slice(1)) {
      const dir = path.posix.dirname(loser) === "." ? "" : path.posix.dirname(loser) + "/", [stem, ext] = splitExt(path.posix.basename(loser));
      const to = free(`${dir}${stem} (case-dup)${ext}`);
      out.caseDup.push({ keep: ordered[0], from: loser, to });
      renamedFiles.add(loser);
    }
  }

  // em/en dashes in any segment of a file path: one move per file to the cleaned path. A redirect stub left by an earlier move keeps its
  // old name on purpose (evidence links still resolve through it), so it is not renamed again.
  const isStub = (f) => { if (!isMd(f)) return false; try { const fd = fs.openSync(path.join(root, f), "r"); const b = Buffer.alloc(200); fs.readSync(fd, b, 0, 200, 0); fs.closeSync(fd); return /^---\r?\nkind: redirect\b/.test(b.toString("utf8")); } catch { return false; } };
  for (const f of files) {
    if (prot(f) || renamedFiles.has(f) || !hasDash(f) || isStub(f)) continue;
    const cleaned = f.split("/").map(cleanName).join("/");
    out.dash.push([f, free(cleaned)]);
  }

  // different folders, same file name in different letter case: everything takes the oldest spelling
  const base = new Map();
  for (const f of files) { const k = low(isMd(f) ? stripMd(path.posix.basename(f)) : path.posix.basename(f)); (base.get(k) ?? base.set(k, []).get(k)).push(f); }
  const movedAlready = new Set([...out.dash.map((d) => d[0]), ...out.caseDup.map((d) => d.from)]);
  for (const g of base.values()) {
    const exact = (f) => (isMd(f) ? stripMd(path.posix.basename(f)) : path.posix.basename(f));
    if (new Set(g.map(exact)).size < 2) continue;
    const canon = exact([...g].sort((a, b) => mtime(root, a) - mtime(root, b))[0]);
    for (const f of g) {
      if (exact(f) === canon || prot(f) || movedAlready.has(f)) continue;
      const dir = path.posix.dirname(f) === "." ? "" : path.posix.dirname(f) + "/";
      out.caseBase.push([f, `${dir}${canon}${isMd(f) ? ".md" : ""}`]);
    }
  }
  return out;
}

/** Run the nightly fixes. write=false reports only. Each class is tried as one batch, then file by file so one bad name blocks nothing. */
export function fixNames({ vaultRoot, gitDir, write = false, now = new Date(), map, commit = commitAll, log = () => {} } = {}) {
  const root = fs.realpathSync(vaultRoot);
  const found = planNameFixes(root, { map });
  const result = { found: { dash: found.dash.length, caseDup: found.caseDup.length, caseBase: found.caseBase.length }, fixed: 0, skipped: [] };
  if (!write) return result;
  const run = (pairs, label) => {
    if (!pairs.length) return;
    const batch = planMoves(root, { moves: pairs, stub: true, map });
    if (batch.ok) { const r = applyPlan(root, batch, { gitDir, commit, label }); if (r.ok) { result.fixed += pairs.length; return; } result.skipped.push({ label, reason: r.error }); }
    for (const p of pairs) {
      const one = planMoves(root, { moves: [p], stub: true, map });
      if (!one.ok) { result.skipped.push({ from: p[0], reason: one.errors.map((e) => e.code).join(",") }); continue; }
      const r = applyPlan(root, one, { gitDir, commit, label });
      if (r.ok) result.fixed++; else result.skipped.push({ from: p[0], reason: r.error });
    }
  };
  run(found.caseDup.map((d) => [d.from, d.to]), "names: case duplicates renamed");
  run(found.dash, "names: em/en dashes removed");
  run(found.caseBase, "names: one spelling per name");
  for (const d of found.caseDup) {
    const id = sha(d.keep + d.from).slice(0, 8), abs = path.join(root, `Registry/Questions/names-${id}.md`);
    if (fs.existsSync(abs) || result.skipped.some((s) => s.from === d.from)) continue;
    writeAtomic(abs, renderFrontmatter({ id: `q-names-${id}`, kind: "question", status: "open", source: "names", created: now.toISOString().replace(/\.\d+Z$/, "Z") }) +
      `\n# Two files differed only by letter case\n\n\`${d.keep}\` was kept as it is. The other one was renamed to \`${d.to}\` (links that pointed at it were updated). ` +
      `They cannot live side by side on Windows or macOS. Compare them, merge or delete the one you do not want, then close this question.\n`);
  }
  if (gitDir) commit(root, gitDir, `names: question(s) for case duplicates`);
  log({ names: result });
  return result;
}

// ---- blind links ------------------------------------------------------------------------------------------------------------

/**
 * Wikilinks whose target does not exist yet, grouped by target. These are the entity worklist ("[[Dr Sarah Chen]]" written before the
 * page exists) and also what a stray rename leaves behind, so each one is classified:
 *   moved      a note with the same name (ignoring case, dashes and a .md suffix) exists elsewhere: a link to FIX (suggestion = its path)
 *   entity     a bare name with no slash: a candidate for a new entity page
 *   path       a path-style target with nothing there: a stale or mistyped path
 *   attachment a target with a non-note extension (image, pdf) that is missing
 * Read only. Code and external links are skipped. Evidence files count as sources (their links cannot be edited, but they ask for the page).
 */
export function findBlindLinks(root, { limit = 200, minCount = 1 } = {}) {
  const { files } = listAll(root), idx = buildIndex(files);
  const fold = (s) => low(cleanName(s)).replace(/\.md$/, "").replace(/\s+/g, " ").trim();
  const byFold = new Map();
  for (const f of files) { const k = fold(path.posix.basename(f)); (byFold.get(k) ?? byFold.set(k, []).get(k)).push(f); }
  const groups = new Map();
  for (const src of files) {
    if (!isMd(src)) continue;
    const text = fs.readFileSync(path.join(root, src), "utf8");
    for (const link of parseLinks(text)) {
      if (resolveLink(idx, link, src)) continue;
      const key = link.target.trim();
      if (!key) continue;
      const g = groups.get(low(key)) ?? groups.set(low(key), { target: key, count: 0, files: new Set() }).get(low(key));
      g.count++; g.files.add(src);
    }
  }
  const out = [];
  for (const g of groups.values()) {
    if (g.count < minCount) continue;
    const ext = path.posix.extname(g.target), nonNote = ext && ext.toLowerCase() !== ".md" && /^\.[a-z0-9]{1,5}$/i.test(ext);
    const similar = byFold.get(fold(path.posix.basename(g.target))) ?? [];
    let kind = nonNote ? "attachment" : g.target.includes("/") ? "path" : "entity", suggestion;
    if (similar.length === 1 && !nonNote) { kind = "moved"; suggestion = similar[0]; }
    else if (similar.length > 1 && !nonNote) { kind = "moved"; suggestion = similar.slice(0, 3); }
    out.push({ target: g.target, kind, count: g.count, files: g.files.size, example: [...g.files].slice(0, 3), ...(suggestion ? { suggestion } : {}) });
  }
  out.sort((a, b) => b.count - a.count || (a.target < b.target ? -1 : 1));
  return { total: out.length, links: out.reduce((a, g) => a + g.count, 0), byKind: out.reduce((m, g) => (m[g.kind] = (m[g.kind] ?? 0) + 1, m), {}), blind: out.slice(0, limit) };
}
