// Text and file-name hygiene (docs/text-hygiene.md). Deterministic: no model, no network, one table.
//   normalizeText(text)  -> {text, counts, flags}   typographic punctuation to plain ASCII, invisible characters out, NFC
//   checkName(name)      -> [problems]              is a file or folder name portable to case-insensitive, Unicode-normalising systems?
//   foldKey(name)        -> string                  two names with the same key can collide on the stricter file system
//   findNameProblems(names) -> {collisions, problems}   one folder's worth of names
// Evidence is never rewritten: callers decide what to normalise (see the boundaries in the design note); this file only transforms.

// Dashes: em, en, figure, horizontal bar, two-em and three-em dashes. A range between digits keeps a bare hyphen.
const DASH = "‒–—―⸺⸻";
// Other hyphen and minus look-alikes: hyphen, non-breaking hyphen, small and fullwidth hyphen-minus, minus sign.
const HYPHENISH = "‐‑−﹣－";
const SPACES = "   -   　";
const INVISIBLE = "​‌‍⁠﻿­";                 // removed silently (counted)
const BIDI = "؜‎‏‪-‮⁦-⁩";                // removed AND flagged: they can hide or reorder text

export const RULES = [
  { id: "dash-range", re: new RegExp(`(?<=\\d)[ \\t]?[${DASH}][ \\t]?(?=\\d)`, "g"), to: "-" },
  // Spaces around a dash become " - "; at the start of a line it is "- " and at the end of a line "-" (never a stray leading space).
  { id: "dash", re: new RegExp(`[ \\t]*[${DASH}][ \\t]*`, "g"), to: (m, off, str) => (off === 0 || str[off - 1] === "\n" ? "- " : off + m.length >= str.length || str[off + m.length] === "\n" ? " -" : " - ") },
  { id: "hyphen-lookalike", re: new RegExp(`[${HYPHENISH}]`, "g"), to: "-" },
  { id: "curly-single", re: /[‘’‚‛′]/g, to: "'" },
  { id: "curly-double", re: /[“”„‟″]/g, to: '"' },
  { id: "ellipsis", re: /…/g, to: "..." },
  { id: "exotic-space", re: new RegExp(`[${SPACES}]`, "g"), to: " " },
  { id: "invisible", re: new RegExp(`[${INVISIBLE}]`, "g"), to: "" },
  { id: "bidi-control", re: new RegExp(`[${BIDI}]`, "g"), to: "", flag: true },
];

// Spans a writer must not touch even when it normalises its own text: front matter, fenced code, inline code, and quoted evidence.
function exemptRanges(text) {
  const out = [];
  const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  if (fm) out.push([0, fm[0].length]);
  for (const m of text.matchAll(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm)) out.push([m.index, m.index + m[0].length]);
  for (const m of text.matchAll(/`[^`\n]+`/g)) out.push([m.index, m.index + m[0].length]);
  for (const m of text.matchAll(/^>.*$/gm)) out.push([m.index, m.index + m[0].length]);
  return out.sort((a, b) => a[0] - b[0]);
}

function applyRules(s, counts, flags) {
  let t = s.normalize("NFC");
  if (t !== s) counts.nfc = (counts.nfc ?? 0) + 1;
  for (const r of RULES) {
    t = t.replace(r.re, (...a) => {
      counts[r.id] = (counts[r.id] ?? 0) + 1;
      if (r.flag) flags.push(r.id);
      return typeof r.to === "function" ? r.to(a[0], a[a.length - 2], a[a.length - 1]) : r.to;
    });
  }
  return t;
}

/**
 * Normalise prose. `keepExempt` (default true) leaves front matter, code and quote blocks alone; set false for names and plain
 * strings. Returns the new text, counts per rule, and flags (invisible format characters that were removed and are worth a look).
 */
export function normalizeText(text, { keepExempt = true } = {}) {
  const counts = {}, flags = [];
  if (!keepExempt) return { text: applyRules(text, counts, flags), counts, flags };
  // Exempt spans are swapped for placeholders so the rules see the real line starts and ends around them, then restored verbatim.
  if (/[\uE000\uE001]/.test(text)) return { text, counts, flags: ["private-use-placeholder-present: left unchanged"] };
  const kept = [];
  let masked = "", pos = 0;
  for (const [a, b] of exemptRanges(text)) {
    if (b <= pos) continue;
    const from = Math.max(a, pos);
    masked += text.slice(pos, from) + `\uE000${kept.length}\uE001`;
    kept.push(text.slice(from, b));
    pos = b;
  }
  masked += text.slice(pos);
  const out = applyRules(masked, counts, flags).replace(/\uE000(\d+)\uE001/g, (_, i) => kept[Number(i)]);
  return { text: out, counts, flags };
}

/** Count what normalizeText would change, without keeping the exemptions (a plain census, used by `vault-lint text`). */
export function census(text) {
  const counts = {};
  const t = text.normalize("NFC");
  if (t !== text) counts.nfc = 1;
  for (const r of RULES) {
    const n = (t.match(r.re) ?? []).length;
    if (n) counts[r.id] = n;
  }
  return counts;
}

// ---- file names ----
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** A name's problems on the stricter kind of file system. Empty list = acceptable. */
export function checkName(name) {
  const p = [];
  if (!name || name === "." || name === "..") return ["empty or dot name"];
  if (name !== name.normalize("NFC")) p.push("not in Unicode NFC form");
  if (/[<>:"|?*\\]/.test(name)) p.push("contains a character Windows forbids (< > : \" | ? * \\)");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(name)) p.push("contains a control character");
  if (/[ .]$/.test(name)) p.push("ends with a space or a dot");
  if (/^ /.test(name)) p.push("starts with a space");
  const stem = name.split(".")[0];
  if (RESERVED.test(stem)) p.push("is a reserved Windows device name");
  if (Buffer.byteLength(name) > 200) p.push("is longer than 200 bytes");
  const t = normalizeText(name, { keepExempt: false });
  if (t.text !== name.normalize("NFC")) p.push(`contains typographic or invisible characters (${Object.keys(t.counts).join(", ")})`);
  return p;
}

/** The key two names share if they could collide: NFC, then the normaliser's mapping, then case-folded. */
export const foldKey = (name) => normalizeText(name, { keepExempt: false }).text.toLowerCase();

/** One folder's names: groups that share a fold key (collisions), and per-name problems. */
export function findNameProblems(names) {
  const byKey = new Map();
  for (const n of names) byKey.set(foldKey(n), [...(byKey.get(foldKey(n)) ?? []), n]);
  const collisions = [...byKey.values()].filter((g) => g.length > 1);
  const problems = [];
  for (const n of names) { const pr = checkName(n); if (pr.length) problems.push({ name: n, problems: pr }); }
  return { collisions, problems };
}

/** Would adding `name` to a folder with these siblings create a collision? Returns the clashing sibling or null. Writers call this before creating a file. */
export function clashingSibling(name, siblings) {
  const k = foldKey(name);
  return siblings.find((s) => s !== name && foldKey(s) === k) ?? null;
}
