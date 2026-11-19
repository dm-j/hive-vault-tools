// Wiki-path normaliser (an implementation detail: it is NOT offered to agents; their read tool calls it).
// Accepts every form a path to a vault note takes, in any combination of:
//   [[Folder/Note#^block|alias]]    an Obsidian wikilink (also ![[...]] embeds and the table-escaped `\|`)
//   [alias](Folder/Note.md#Heading) a Markdown link (also <angle-bracket> destinations, %20 escapes, a trailing "title")
//   Folder/Note                     a bare path or bare note name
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

  let block = null, heading = null;
  if (anchor) {
    if (anchor.startsWith("^")) { block = anchor.slice(1).trim(); if (!/^[A-Za-z0-9-]+$/.test(block)) return fail("a block id is letters, digits and hyphens"); }
    else { heading = anchor.split("#").pop().normalize("NFC").trim() || null; }
  }
  const canonical = `[[${target}${block ? `#^${block}` : heading ? `#${heading}` : ""}]]`;
  return { ok: true, form, target, block, heading, canonical };
}

const fail = (error) => ({ ok: false, error });
