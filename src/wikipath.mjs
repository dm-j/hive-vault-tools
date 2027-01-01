// Wiki-path normaliser (an implementation detail: it is NOT offered to agents; their read tool calls it).
// Accepts every form a path to a vault note takes, in any combination of:
//   [[Folder/Note#^block|alias]]    an Obsidian wikilink (also ![[...]] embeds and the table-escaped `\|`)
//   [alias](Folder/Note.md#Heading) a Markdown link (also <angle-bracket> destinations, %20 escapes, a trailing "title")
//   Folder/Note                     a bare path or bare note name
// An anchor after `#` is a heading, a block id (`#^id`, any element: paragraph, list item, quote block, heading line, nested ids), or an
// absolute line range of the file (`#L10`, `#L10-L20`, 1-based, counting the front matter).
// with or without the `.md` suffix, with or without a leading `/` (the vault root), `\` or `/` separators.
// Returns the canonical form: no alias, no `.md`, no leading slash, NFC:  [[Folder/Note#^block]]
// External links (http:, mailto:, ...) and anything that climbs out of the vault (`..`) are refused, never guessed at.
export function normalizeWikiPath(raw) {
  if (typeof raw !== "string") return fail("a path or link is required");
  let s = raw.replace(/[\u0000-\u001F\u007F]/g, " ").trim();
  if (!s) return fail("empty path");
  if (s.length > 1000) return fail("path is too long");

  let form, inner;
  let m;
  if ((m = /^!?\[\[([^\]]*)\]\]$/.exec(s))) { form = "wikilink"; inner = m[1].replace(/\\\|/g, "|").split("|")[0]; }
  else if ((m = /^!?\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)$/.exec(s))) {
    form = "markdown";
    inner = m[1].startsWith("<") ? m[1].slice(1, -1) : m[1];
    try { inner = decodeURIComponent(inner); } catch { return fail("the link has a broken % escape"); }
  } else if (!/[\[\]]/.test(s)) { form = "bare"; inner = s; }
  else return fail("not a wikilink, a Markdown link or a path");

  inner = inner.replace(/\\/g, "/").trim();
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(inner) && !/^[A-Za-z]:[\\/]/.test(inner) && !/^[^/#]*\s/.test(inner.split("#")[0])) {
    return fail("an external link is not a vault path");
  }
  let target = inner, anchor = null;
  const h = inner.indexOf("#");
  if (h >= 0) { target = inner.slice(0, h); anchor = inner.slice(h + 1).trim(); }
  target = target.normalize("NFC").trim().replace(/^\/+/, "").replace(/\/{2,}/g, "/").replace(/\.md$/i, "").replace(/\/+$/, "").trim();
  if (!target) return fail("no note named");
  const segs = target.split("/");
  if (segs.some((x) => x === ".." || x === "." || x === "")) return fail("a path may not contain . or .. segments");

  let block = null, heading = null, lines = null;
  if (anchor) {
    const parts = anchor.split("#").map((x) => x.trim()).filter(Boolean);
    const last = parts[parts.length - 1] ?? "";
    const range = parts.length === 1 ? /^L(\d{1,7})(?:\s*-\s*L?(\d{1,7}))?$/i.exec(last) : null;
    if (range) {
      const start = Number(range[1]), end = range[2] === undefined ? start : Number(range[2]);
      if (start < 1 || end < start) return fail("a line range is L<start> or L<start>-L<end>, with start at least 1 and end not before start");
      lines = { start, end };
    } else {
      if (last.startsWith("^")) {                                  // Heading#^block: the block id is what is read; ids are unique in a note
        block = last.slice(1).trim();
        if (!/^[A-Za-z0-9-]+$/.test(block)) return fail("a block id is letters, digits and hyphens");
      } else {
        const both = /^(.*?)\s*\^([A-Za-z0-9-]+)$/.exec(last);      // Heading^block, the second "#" left out
        if (both) block = both[2];
        else heading = last.normalize("NFC") || null;
      }
    }
  }
  const tail = block ? `#^${block}` : heading ? `#${heading}` : lines ? (lines.end === lines.start ? `#L${lines.start}` : `#L${lines.start}-L${lines.end}`) : "";
  return { ok: true, form, target, block, heading, lines, canonical: `[[${target}${tail}]]` };
}

const fail = (error) => ({ ok: false, error });
