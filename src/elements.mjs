// Elements of a Markdown note: a block with an id (`^id`), a heading section, a line range. Each is found with its absolute line
// numbers (1-based, inclusive, within the lines passed in; callers add the front matter offset) so a future edit action can replace,
// or insert before or after, exactly that element. Pure functions, no I/O.
//
// A block id is Obsidian's: `^id` at the end of a line, or on a line of its own labelling the block above it. It may label:
//   a paragraph      text ... ^id                 (id on the paragraph's last line; elsewhere in a paragraph it labels just that line)
//   a list item      - item ^id                   (the item and its more-indented children, nested items included)
//   a quote block    > quote ... ^id              (the whole block; or `^id` on its own line after it, unquoted, labels the whole block)
//   a heading line   ## Title ^id
//   a block INSIDE a quote   > para ^id  /  > ^id (own quoted line: labels the quoted paragraph above it at the same depth)
// Quote blocks nest (a quote may hold a whole other document with its own ids and lists), so every line is read as a quote depth plus
// content, and ids are found at any depth.
const MARK = (id) => new RegExp(`(^|\\s)\\^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
const ANY_MARK = /(^|\s)\^([A-Za-z0-9-]+)\s*$/;
const LIST = /^\s*(?:[-*+]|\d+[.)])\s/;
const indentOf = (s) => /^[ \t]*/.exec(s)[0].replace(/\t/g, "    ").length;

export function splitQuote(line) {
  const m = /^((?:[ \t]{0,3}>[ \t]?)*)(.*)$/.exec(line);
  return { depth: (m[1].match(/>/g) ?? []).length, content: m[2] };
}

/** Every block id in the lines, in order: [{id, line}] (0-based line index). */
export function listIds(lines) {
  const out = [];
  lines.forEach((l, i) => { const m = ANY_MARK.exec(splitQuote(l).content); if (m) out.push({ id: m[2], line: i }); });
  return out;
}

/**
 * The element an id labels. Returns null when the id is absent, else
 *   { start, end, idLine, kind, text, count }   (0-based line indexes, inclusive; text has the id marker removed; count = how many
 *   times the id occurs, the first is used), or kind "empty" when a standalone id has nothing above it.
 */
export function findBlock(lines, id) {
  const info = lines.map(splitQuote);
  const re = MARK(id);
  const hits = [];
  info.forEach((x, i) => { if (re.test(x.content)) hits.push(i); });
  if (!hits.length) return null;
  const i = hits[0], { depth: d, content } = info[i], n = lines.length;
  const stripMark = (line) => line.replace(re, "").replace(/\s+$/, "");
  const textOf = (s, e, markerLine) => lines.slice(s, e + 1).map((l, k) => (s + k === markerLine ? stripMark(l) : l)).join("\n");
  const blankAt = (k) => (d === 0 ? lines[k].trim() === "" : info[k].depth === d && info[k].content.trim() === "");
  const inRun = (k) => (d === 0 ? lines[k].trim() !== "" : info[k].depth === d && info[k].content.trim() !== "");
  const isHeading = (k) => info[k].depth === d && /^#{1,6}\s/.test(info[k].content);
  const kindOf = (s) => (info[s].depth > 0 && d === 0 ? "quote" : LIST.test(info[s].content) ? "list" : /^\s*\|/.test(info[s].content) ? "table" : "paragraph");

  if (content.trim() === `^${id}`) {                       // an id on its own line labels the block above
    let e = i - 1;
    while (e >= 0 && blankAt(e)) e--;
    if (e < 0 || !inRun(e)) return { start: i, end: i, idLine: i, kind: "empty", text: "", count: hits.length };
    let s = e;
    while (s > 0 && inRun(s - 1) && !isHeading(s - 1)) s--;
    return { start: s, end: e, idLine: i, kind: kindOf(s), text: textOf(s, e), count: hits.length };
  }
  if (LIST.test(content)) {                                // a list item: the item and its children
    const ind = indentOf(content);
    let last = i, j = i + 1;
    while (j < n && info[j].depth === d) {
      const c = info[j].content;
      if (c.trim() === "") {
        let k = j + 1;
        while (k < n && info[k].depth === d && info[k].content.trim() === "") k++;
        if (k < n && info[k].depth === d && indentOf(info[k].content) > ind) { j = k; continue; }
        break;
      }
      if (indentOf(c) > ind) { last = j; j++; } else break;
    }
    return { start: i, end: last, idLine: i, kind: "list-item", text: textOf(i, last, i), count: hits.length };
  }
  if (/^#{1,6}\s/.test(content)) return { start: i, end: i, idLine: i, kind: "heading", text: textOf(i, i, i), count: hits.length };
  let s = i, e = i;                                        // a paragraph or quote block, when the id is on its last line
  while (e + 1 < n && inRun(e + 1)) e++;
  if (e === i) { while (s > 0 && inRun(s - 1) && !isHeading(s - 1) && !LIST.test(info[s - 1].content)) s--; }
  return { start: s, end: e, idLine: i, kind: s === i && e === i ? "line" : d > 0 ? "quote" : "paragraph", text: textOf(s, e, i), count: hits.length };
}

/** A heading's section: the heading line to just before the next heading of the same or higher level. Quoted headings do not count. */
export function findSection(lines, heading) {
  const want = heading.toLowerCase().trim();
  const isH = (l) => /^#{1,6}\s/.test(l);
  const i = lines.findIndex((l) => isH(l) && l.replace(/^#+\s*/, "").replace(/\s+\^[A-Za-z0-9-]+\s*$/, "").trim().toLowerCase() === want);
  if (i < 0) return null;
  const level = /^#+/.exec(lines[i])[0].length;
  const total = lines.length && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;   // a final newline is not a line
  let e = i + 1;
  while (e < total && !(isH(lines[e]) && /^#+/.exec(lines[e])[0].length <= level)) e++;
  return { start: i, end: e - 1, text: lines.slice(i, e).join("\n") };
}

/** A 1-based inclusive line range of the lines, clamped to the end. Returns null when it starts beyond the end. */
export function findRange(lines, start, end = start) {
  let total = lines.length;
  if (total && lines[total - 1] === "") total--;          // a final newline is not a line
  if (start < 1 || start > total || end < start) return null;
  const e = Math.min(end, total);
  return { start: start - 1, end: e - 1, text: lines.slice(start - 1, e).join("\n"), clamped: e !== end };
}
