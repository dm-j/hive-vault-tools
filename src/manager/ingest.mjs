// Deterministic ingest of one Inbox drop into Originals/ with a meta.md sidecar. No LLM.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { currentMap } from "../vault-map.mjs";
import { renderFrontmatter, writeAtomic, splitDoc, patchMeta } from "./fm.mjs";

const TEXT_EXT = new Map([[".md", "text/markdown"], [".markdown", "text/markdown"], [".txt", "text/plain"]]);
const MAX_BYTES = 25 * 1024 * 1024;

export const slugify = (name) =>
  path.basename(name, path.extname(name)).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "item";

// Append " ^pN" to the last line of every non-heading paragraph (list = one block).
export function addBlockIds(text) {
  const paras = text.replace(/\r\n/g, "\n").split(/\n{2,}/);
  let n = 0;
  const out = paras.map((p) => {
    if (!p.trim()) return p;
    const lines = p.split("\n");
    let last = lines.length - 1;
    while (last > 0 && !lines[last].trim()) last--;
    if (lines.filter((l) => l.trim()).every((l) => /^#{1,6}\s/.test(l) || /^\s*(-{3,}|\*{3,})\s*$/.test(l))) return p;
    n++;
    lines[last] = lines[last].replace(/\s+$/, "") + ` ^p${n}`;
    return lines.join("\n");
  });
  return { text: out.join("\n\n"), blocks: n };
}

export function isStable(abs, minAgeMs = 2000, now = Date.now()) {
  return now - fs.statSync(abs).mtimeMs >= minAgeMs;
}

function findByHash8(vaultRoot, h8) {
  const base = path.join(vaultRoot, currentMap().originals);
  if (!fs.existsSync(base)) return null;
  for (const y of fs.readdirSync(base)) for (const m of fs.existsSync(path.join(base, y)) ? fs.readdirSync(path.join(base, y)) : []) {
    const dir = path.join(base, y, m);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const d of fs.readdirSync(dir)) if (d.startsWith(h8 + "-")) return path.join(dir, d);
  }
  return null;
}

function moveFile(src, dst) {
  try { fs.renameSync(src, dst); }
  catch (e) { if (e.code !== "EXDEV") throw e; fs.copyFileSync(src, dst); fs.unlinkSync(src); }
}

// `sub` is the folder path under 00-Inbox (empty at the root); `name` the file name as dropped. Both are encoded so the line stays one token per key.
const provLine = (writer, submission, received, sub = "", name = "") =>
  `writer=${writer} submission=${submission} received=${received}` + (sub ? ` inbox_path=${encodeURIComponent(sub)}` : "") + (name ? ` name=${encodeURIComponent(name)}` : "");

// Who dropped this file? 00-Inbox/<file> and 00-Inbox/<folder>/... are the owner's (human) unless <folder> is a declared agent
// writer. agentWriters undefined = legacy rule: every top-level folder is an agent writer's.
export function inboxIdentity(rel, { agentWriters } = {}) {
  const segs = rel.slice(currentMap().inbox.length + 1).split("/");
  const name = segs.pop();
  const first = segs[0];
  if (first !== undefined && (agentWriters === undefined || agentWriters.includes(first))) {
    return { writer: first, sub: segs.slice(1).join("/"), name, agent: true };
  }
  return { writer: "human", sub: segs.join("/"), name, agent: false };
}

// Earlier originals dropped under the same name (case-insensitive) in the same folder but with different bytes: a likely new version.
// A HINT for the compiler (never an automatic supersession): the owner may equally have two different documents with one name.
function sameNameOriginals(vaultRoot, name, sub, id) {
  const base = path.join(vaultRoot, currentMap().originals), slug = slugify(name), out = [];
  if (!fs.existsSync(base)) return out;
  for (const y of fs.readdirSync(base)) {
    const yd = path.join(base, y);
    if (y.startsWith(".") || !fs.statSync(yd).isDirectory()) continue;
    for (const m of fs.readdirSync(yd)) {
      const md = path.join(yd, m);
      if (!fs.statSync(md).isDirectory()) continue;
      for (const d of fs.readdirSync(md)) {
        if (!d.endsWith("-" + slug)) continue;
        const meta = path.join(md, d, "meta.md");
        if (!fs.existsSync(meta)) continue;
        const cur = splitDoc(fs.readFileSync(meta, "utf8")).data;
        if (!cur || cur.id === id || String(cur.original_name ?? "").toLowerCase() !== name.toLowerCase()) continue;
        const subs = [].concat(cur.provenance ?? []).map((l) => { const x = /inbox_path=(\S+)/.exec(String(l)); return x ? decodeURIComponent(x[1]) : ""; });
        if (subs.includes(sub)) out.push(cur.id);
      }
    }
  }
  return out;
}

// Build (or rebuild) the sidecar for an original already sitting in dirAbs.
export function writeSidecar(dirAbs, info) {
  const origAbs = path.join(dirAbs, info.originalFile);
  const bytes = fs.readFileSync(origAbs);
  const ext = path.extname(info.originalFile).toLowerCase();
  const mime = TEXT_EXT.get(ext) ?? "application/octet-stream";
  let body = "", agentMeta, derived;
  const isText = TEXT_EXT.has(ext);
  if (isText) {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const { data, body: b } = splitDoc(raw);
    if (Object.keys(data).length) {
      agentMeta = JSON.stringify(data);
      if (data.derived_from) derived = [].concat(data.derived_from);
    }
    body = addBlockIds(b.trim()).text + "\n";
  }
  const fm = {
    id: info.id,
    kind: "original",
    original_name: info.originalName,
    mime,
    size: bytes.length,
    ingested_at: info.ingestedAt,
    source_kind: info.sourceKind,
    status: "active",
    last_verified: info.ingestedAt.slice(0, 10),
    provenance: [provLine(info.writer, info.submission, info.ingestedAt, info.sub, info.originalName)],
    possible_revision_of: info.possibleRevisionOf?.length ? info.possibleRevisionOf : undefined,
    agent_meta: agentMeta,
    derived_from: derived,
    extractor: isText ? "none (text original)" : undefined,
    compile_status: isText ? "pending" : "needs-extraction",
    compiled_into: [],
  };
  writeAtomic(path.join(dirAbs, "meta.md"), renderFrontmatter(fm) + body);
  return { isText, mime };
}

export function registerOriginal(vaultRoot, inboxAbs, { now = new Date(), capturedWriters = [], agentWriters } = {}) {
  const root = fs.realpathSync(vaultRoot);
  const rel = path.relative(root, inboxAbs).split(path.sep).join("/");
  const map = currentMap();
  if (!rel.startsWith(map.inbox + "/") || rel.split("/").some((x) => x === ".." || x === "")) throw new Error(`not an inbox drop: ${rel}`);
  let { writer, sub, name, agent } = inboxIdentity(rel, { agentWriters });
  if (agent) sub = sub.replace(/^working(\/|$)/, "");
  if (name.startsWith(".") || /\.(tmp|part)$/i.test(name) || name.includes("~syncthing~")) throw new Error(`incomplete or hidden file: ${name}`);
  const st = fs.lstatSync(inboxAbs);
  if (!st.isFile()) throw new Error("not a regular file");
  if (st.size > MAX_BYTES) throw new Error("file too large");

  const bytes = fs.readFileSync(inboxAbs);
  const hex = crypto.createHash("sha256").update(bytes).digest("hex");
  const id = `sha256:${hex}`;
  const iso = now.toISOString().replace(/\.\d+Z$/, "Z");
  const submission = path.basename(name, path.extname(name));
  let h8 = hex.slice(0, 8);

  const existing = findByHash8(root, h8);
  if (existing) {
    const metaAbs = path.join(existing, "meta.md");
    const cur = fs.existsSync(metaAbs) ? splitDoc(fs.readFileSync(metaAbs, "utf8")).data : null;
    if (cur && cur.id === id) {
      patchMeta(metaAbs, { provenance: (p) => [...(p ?? []), provLine(writer, submission, iso, sub, name)] });
      fs.unlinkSync(inboxAbs);
      return { status: "duplicate", dir: path.relative(root, existing).split(path.sep).join("/"), id, h8 };
    }
    if (cur && cur.id !== id) h8 = hex.slice(0, 16); // 8-hex collision: use a longer prefix
    // no meta: an interrupted earlier ingest of this same file; resume below
  }

  const ym = iso.slice(0, 7).split("-");
  const dirName = `${h8}-${slugify(name)}`;
  const dirAbs = path.join(root, map.originals, ym[0], ym[1], dirName);
  const ext = path.extname(name).toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 12);   // safe on every replica
  const originalFile = `original${ext}`;
  if (!fs.existsSync(path.join(dirAbs, originalFile))) {
    const tmp = path.join(root, map.originals, `.tmp-${h8}-${process.pid}`);
    fs.mkdirSync(tmp, { recursive: true });
    moveFile(inboxAbs, path.join(tmp, originalFile));
    fs.mkdirSync(path.dirname(dirAbs), { recursive: true });
    fs.renameSync(tmp, dirAbs);
  } else if (fs.existsSync(inboxAbs)) fs.unlinkSync(inboxAbs); // original already placed by an interrupted run
  const sidecar = writeSidecar(dirAbs, {
    id, originalFile, originalName: name, ingestedAt: iso, writer, submission, sub,
    possibleRevisionOf: sameNameOriginals(root, name, sub, id),
    sourceKind: !agent ? "human" : capturedWriters.includes(writer) ? "captured" : "agent-report",
  });
  return { status: "ingested", dir: path.relative(root, dirAbs).split(path.sep).join("/"), id, h8, isText: sidecar.isText, mime: sidecar.mime };
}

// Originals whose sidecar is missing (crash between move and sidecar write): rebuild.
export function repairOrphans(vaultRoot, { now = new Date() } = {}) {
  const base = path.join(vaultRoot, currentMap().originals);
  const fixed = [];
  if (!fs.existsSync(base)) return fixed;
  for (const y of fs.readdirSync(base)) {
    if (y.startsWith(".")) continue;
    for (const mo of fs.readdirSync(path.join(base, y))) for (const d of fs.readdirSync(path.join(base, y, mo))) {
      const dir = path.join(base, y, mo, d);
      if (fs.existsSync(path.join(dir, "meta.md"))) continue;
      const f = fs.readdirSync(dir).find((x) => x.startsWith("original"));
      if (!f) continue;
      const hex = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex");
      writeSidecar(dir, { id: `sha256:${hex}`, originalFile: f, originalName: f, ingestedAt: now.toISOString().replace(/\.\d+Z$/, "Z"), writer: "unknown", submission: "recovered", sourceKind: "agent-report" });
      fixed.push(path.relative(vaultRoot, dir));
    }
  }
  return fixed;
}
