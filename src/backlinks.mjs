// Incoming links to a note, resolved the way Obsidian resolves them, not by string matching.
// A link can omit the ancestors of a path ("[[People/Sarah Chen]]" for "Knowledge/Entities/People/Sarah Chen.md"), be a bare name, differ in
// case, carry an ".md" or not, be a relative Markdown link, name the note by one of its aliases, sit in frontmatter ("about: [[X]]") or be an
// embed. The same resolver the move tool uses decides what each link points at (src/manager/move.mjs), so the two always agree.
//   hits      links that certainly point at the note, with where (file, line, frontmatter or body), how (full | suffix | bare | relative |
//             alias) and the line they sit on
//   possible  bare-name links that resolve to ANOTHER note of the same name but could have meant this one (the name is ambiguous)
import fs from "node:fs";
import path from "node:path";
import { listAll, buildIndex, resolveName, resolveLink, parseLinks } from "./manager/move.mjs";
import { parseFrontmatter } from "./vault.mjs";

const low = (s) => String(s).normalize("NFC").toLowerCase().trim();
const noMd = (s) => s.replace(/\.md$/i, "");

export function findBacklinks(root, target, { limit = 200 } = {}) {
  const { files } = listAll(root), idx = buildIndex(files);
  const t = String(target).replace(/^!?\[\[|\]\]$/g, "").split("#")[0].split("|")[0].trim();
  const rel = idx.set.has(t) ? t : resolveName(idx, t);
  if (!rel) return { ok: false, error: `no note matches "${target}"` };

  const fm = parseFrontmatter(fs.readFileSync(path.join(root, rel), "utf8")).data;
  const names = new Set([low(noMd(path.posix.basename(rel))), ...[].concat(fm.aliases ?? []).map(low), ...(fm.title ? [low(fm.title)] : [])]);
  const aliasOnly = new Set([...names].filter((n) => n !== low(noMd(path.posix.basename(rel)))));
  const sameName = idx.byName.get(low(noMd(path.posix.basename(rel)))) ?? [];

  const hits = [], possible = [];
  let truncated = false;
  for (const src of files) {
    if (src === rel || !/\.md$/i.test(src)) continue;
    const text = fs.readFileSync(path.join(root, src), "utf8");
    const links = parseLinks(text);
    if (!links.length) continue;
    const starts = [0]; for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
    const lineOf = (pos) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };
    const fmEnd = /^---\r?\n[\s\S]*?\r?\n---/.exec(text)?.[0].length ?? 0;
    const lines = text.split("\n");
    for (const link of links) {
      const res = resolveLink(idx, link, src);
      const bare = !link.target.includes("/") && !/^\.{1,2}\//.test(link.target);
      let via = null, form = null;
      if (res === rel) {
        via = "link";
        const full = low(noMd(link.target.replace(/^\/+/, ""))) === low(noMd(rel));
        form = link.kind === "md" && /^\.{1,2}\//.test(link.target) ? "relative" : bare ? "bare" : full ? "full" : "suffix";
      } else if (!res && bare && aliasOnly.has(low(link.target))) { via = "alias"; form = "alias"; }
      else if (res && bare && sameName.length > 1 && sameName.includes(rel) && low(noMd(path.posix.basename(res))) === low(noMd(link.target))) {
        const ln = lineOf(link.start);
        possible.push({ from: src, line: ln + 1, resolvesTo: res, text: link.raw });
        continue;
      }
      if (!via) continue;
      const ln = lineOf(link.start);
      if (hits.length >= limit) { truncated = true; continue; }
      hits.push({
        from: src, line: ln + 1, in: link.start < fmEnd ? "frontmatter" : "body", form, via, embed: link.embed === "!",
        ...(link.anchor ? { anchor: link.anchor } : {}), text: link.raw.slice(0, 160), context: lines[ln].trim().slice(0, 200),
      });
    }
  }
  return { ok: true, target: rel, total: hits.length, sources: new Set(hits.map((h) => h.from)).size, hits, possible, truncated };
}
