// A staged change set for one compile. The model edits an overlay; nothing reaches disk until
// validate() passes and apply() runs. All provenance fields are set by code, not by the model.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { findWikilinks, parseWikilink } from "../vault.mjs";
import { renderFrontmatter, splitDoc, writeAtomic } from "./fm.mjs";
import { currentMap, inRole, isEvidencePath } from "../vault-map.mjs";

export const KINDS = ["entity", "topic", "project", "disambiguation"];
export const STATUSES = ["active", "superseded", "invalidated", "archived"];
export const LIMITS = { pages: 12, pageChars: 20000 };
const CODE_OWNED = new Set(["Knowledge/SCHEMA.md", "Knowledge/log.md", "Knowledge/index.md"]);
const SECRET = /(sk-[A-Za-z0-9_-]{20,})|(AKIA[0-9A-Z]{16})|(-----BEGIN [A-Z ]*PRIVATE KEY-----)|(\b(password|passwd|api[_ -]?key|secret)\b\s*[:=]\s*\S{6,})/i;

export function checkPagePath(rel) {
  if (typeof rel !== "string" || !rel.endsWith(".md")) return "path must end in .md";
  if (!rel.startsWith("Knowledge/")) return "path must be under Knowledge/";
  if (rel.startsWith("Knowledge/_Archive/")) return "Knowledge/_Archive is managed by archive operations, not by compile";
  if (CODE_OWNED.has(rel)) return `${rel} is managed by code`;
  if (rel.length > 200) return "path too long (Windows limits full paths to about 260 characters)";
  const parts = rel.split("/");
  for (const p of parts) {
    if (!p || p === "." || p === ".." || p.startsWith(".")) return "invalid path segment";
    if (p.length > 90) return "path segment too long";
    if (/[\\:*?"<>|#^\[\]\u0000-\u001f]/.test(p)) return `unsafe character in "${p}"`;
    // The vault is replicated to Windows machines: names must be valid there too.
    if (/[. ]$/.test(p)) return `"${p}" ends in a dot or space (not allowed on Windows)`;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(p)) return `"${p}" is a reserved device name on Windows`;
  }
  return null;
}

const rid = (kind) => `${kind === "entity" ? "ent" : kind === "topic" ? "top" : kind === "project" ? "prj" : "dis"}-${crypto.randomBytes(4).toString("hex")}`;
const union = (a = [], b = []) => [...new Set([...[].concat(a), ...[].concat(b)].filter(Boolean))];

export class Stage {
  constructor(vault, { sourceDir, sourceId, today = new Date().toISOString().slice(0, 10) }) {
    this.vault = vault; this.sourceDir = sourceDir; this.sourceId = sourceId; this.today = today;
    this.touched = new Set();
    this.created = new Set();
  }

  diskText(rel) {
    const abs = this.vault.safePath(rel);
    return fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
  }
  current(rel) { return this.vault.overlay.has(rel) ? this.vault.overlay.get(rel) : this.diskText(rel); }

  put(rel, data, body) {
    this.vault.setOverlay(rel, renderFrontmatter(data) + body.replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n").replace(/\s*$/, "\n"));
    this.touched.add(rel);
  }

  create({ path: rel, kind, title, aliases = [], body }) {
    const bad = checkPagePath(rel); if (bad) throw new Error(bad);
    if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
    if (this.current(rel) != null) throw new Error(`${rel} already exists; use update_page`);
    // Windows and macOS treat names that differ only by case as the same file, and Syncthing would raise conflicts.
    const clash = this.vault.index().byPath.get(rel.toLowerCase().replace(/\.md$/, ""));
    if (clash) throw new Error(`${rel} differs only by letter case from existing ${clash.rel}; update that page instead`);
    if (path.basename(rel, ".md") !== title) throw new Error(`file name must equal the title ("${title}.md")`);
    if (this.touched.size >= LIMITS.pages) throw new Error(`at most ${LIMITS.pages} pages per ingest`);
    for (const name of [title, ...aliases]) {
      const hit = this.vault.index().byName.get(name.toLowerCase().trim());
      if (hit?.length) throw new Error(`a page named "${name}" already exists at ${hit[0].rel}; update it instead of creating a duplicate`);
    }
    this.put(rel, { id: rid(kind), kind, title, aliases, status: "active", last_verified: this.today, sources: [this.sourceId] }, body);
    this.created.add(rel);
    return `created ${rel}`;
  }

  update({ path: rel, old = "", new: neu = "", add_aliases = [], status, superseded_by }) {
    const bad = checkPagePath(rel); if (bad) throw new Error(bad);
    const cur = this.current(rel);
    if (cur == null) throw new Error(`${rel} does not exist; use create_page`);
    if (!this.touched.has(rel) && this.touched.size >= LIMITS.pages) throw new Error(`at most ${LIMITS.pages} pages per ingest`);
    const { data, body } = splitDoc(cur);
    let nb = body;
    if (old === "") nb = body.replace(/\s*$/, "\n") + (neu ? "\n" + neu.replace(/\n*$/, "\n") : "");
    else {
      const n = body.split(old).length - 1;
      if (n === 0) throw new Error("old text not found in the page body (frontmatter cannot be edited this way)");
      if (n > 1) throw new Error(`old text appears ${n} times; make it unique`);
      nb = body.replace(old, () => neu);
    }
    if (status && !STATUSES.includes(status)) throw new Error(`status must be one of ${STATUSES.join(", ")}`);
    const next = { ...data, sources: union(data.sources, this.sourceId), last_verified: this.today };
    if (add_aliases.length) next.aliases = union(data.aliases, add_aliases);
    if (status) next.status = status;
    if (superseded_by) next.superseded_by = superseded_by;
    this.put(rel, next, nb);
    return `updated ${rel}`;
  }

  // -> { ok, errors[] }
  validate({ allowEmpty = false } = {}) {
    const errors = [];
    const v = this.vault;
    if (this.touched.size === 0) return allowEmpty ? { ok: true, errors } : { ok: false, errors: ["nothing staged: create or update pages, or submit with no_knowledge_reason"] };
    let citesSource = false;
    for (const rel of this.touched) {
      const text = v.overlay.get(rel);
      const { data, body } = splitDoc(text);
      const where = (n) => `${rel}${n ? ` line ${n}` : ""}`;
      if (!data.id || !data.title || !KINDS.includes(data.kind)) errors.push(`${rel}: frontmatter needs id, title and a valid kind`);
      if (!STATUSES.includes(data.status)) errors.push(`${rel}: invalid status`);
      if (!data.sources || ![].concat(data.sources).length) errors.push(`${rel}: no sources`);
      if (body.length > LIMITS.pageChars) errors.push(`${rel}: ${body.length} characters, limit ${LIMITS.pageChars}`);
      const before = this.diskText(rel);
      const beforeLines = new Map();
      if (before != null) for (const l of splitDoc(before).body.split("\n")) beforeLines.set(l, (beforeLines.get(l) ?? 0) + 1);
      body.split("\n").forEach((line, i) => {
        if (beforeLines.get(line) > 0) { beforeLines.set(line, beforeLines.get(line) - 1); return; }
        const t = line.trim();
        if (!t || /^#{1,6}\s/.test(t) || /^(-{3,}|\*{3,})$/.test(t)) return;
        if (SECRET.test(t)) errors.push(`${where(i + 1)}: looks like a credential; never compile secrets (raise it as a question)`);
        const links = findWikilinks(t);
        let cited = false;
        for (const l of links) {
          const chk = v.checkLink(l);
          if (!chk.ok) { errors.push(`${where(i + 1)}: ${l} does not resolve (${chk.error})`); continue; }
          if (chk.status !== "active") errors.push(`${where(i + 1)}: ${l} is ${chk.status}`);
          if (inRole(currentMap(), "inbox", chk.path)) errors.push(`${where(i + 1)}: ${l} points into the Inbox`);
          if (isEvidencePath(currentMap(), chk.path)) cited = true;
          if (chk.path.startsWith(this.sourceDir + "/")) citesSource = true;
        }
        if (!cited) errors.push(`${where(i + 1)}: statement has no citation to an original or transcript: "${t.slice(0, 70)}"`);
      });
    }
    if (!citesSource) errors.push(`no staged statement cites the source being ingested (${this.sourceDir}/meta#^pN)`);
    return { ok: errors.length === 0, errors };
  }

  apply() {
    const written = [];
    for (const rel of this.touched) {
      writeAtomic(this.vault.safePath(rel), this.vault.overlay.get(rel));
      written.push(rel);
    }
    this.vault.clearOverlay();
    return written;
  }

  discard() { this.vault.clearOverlay(); this.touched.clear(); this.created.clear(); }
}
