// Deterministic checks on a drafted briefing. The model cannot talk its way past these.
import { findWikilinks } from "../vault.mjs";
import { currentMap, inRole } from "../vault-map.mjs";

export const TAGS = ["CERTAIN", "SPECULATIVE", "DOUBTFUL", "UNCERTAIN"];
export const DEFAULT_FORMAT = { primaryWords: 80, bulletWords: 30, secondaryBullets: 5, tertiaryBullets: 1, seeAlso: 5, tags: true, noveltyOverlap: 0.6 };
export const EMPTY_LINE = "No relevant prior history found for this topic.";

const TAG_RE = new RegExp(`\\((?:${TAGS.join("|")})\\)`, "g");
const stripMarks = (s) => s.replace(/\[\[[^\]\n]+\]\]/g, " ").replace(TAG_RE, " ");
const words = (s) => stripMarks(s).toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, " ").split(/\s+/).filter(Boolean);
const wc = (s) => words(s).length;

// "Fetch, don't comment": no analysis, significance or advice; no sign-offs.
const COMMENTARY = /\b(this suggests|suggests that|reinforces|worth noting|notably|importantly|highlights|underscores|this means|which implies|it is significant|significantly)\b/i;
// Narrating the lookup instead of stating the fact.
const NARRATION = /\b(the vault|vault's|this note|the note says|the page on|holds the|according to the vault)\b/i;
const CLOSER = /\b(let me know|no further (action|vault)|hope this helps|anything else|further assistance)\b/i;

// The briefer reports to the requester; it must not talk to, or as, anyone in the conversation.
export function addressesSomeone(text) {
  const t = stripMarks(text).replace(/"[^"]*"|“[^”]*”/g, " ");
  const m = /\b(you|your|yours|yourself|we|our|ours|let me|let us|let's)\b|\bI\b|\bI'(?:m|ve|ll|d)\b|\b(?:make sure|remember to|don't forget|be sure to)\b/i.exec(t);
  return m ? m[0] : null;
}

export function ngrams(ws, n = 4) {
  const out = new Set();
  for (let i = 0; i + n <= ws.length; i++) out.add(ws.slice(i, i + n).join(" "));
  return out;
}
export function overlap(text, contextGrams) {
  const g = ngrams(words(text));
  if (g.size === 0) return 0;
  let hit = 0;
  for (const x of g) if (contextGrams.has(x)) hit++;
  return hit / g.size;
}

// Sentence boundary: after . ! ? and any trailing "(TAG)" / [[citation]] decorations.
export function sentences(text) {
  const deco = `(?:\\s*(?:\\((?:${TAGS.join("|")})\\)|\\[\\[[^\\]\\n]+\\]\\]))*`;
  return text.trim().split(new RegExp(`(?<=[.!?]${deco})\\s+(?=[A-Z0-9"“])`)).filter((s) => s.trim());
}

export function validateBriefing(draft, { vault, context = "", format = {}, map = currentMap() }) {
  const F = { ...DEFAULT_FORMAT, ...format };
  const errors = [];
  const { primary, secondary, tertiary, see_also: seeAlso } = draft ?? {};
  const ctxGrams = ngrams(words(context));
  const checked = new Map();
  const cited = new Set();
  const citedNotes = new Set();
  const linkOk = (l) => { if (!checked.has(l)) checked.set(l, vault.checkLink(l)); return checked.get(l); };

  function checkItem(label, text, maxWords, single = false) {
    if (typeof text !== "string" || !text.trim()) { errors.push(`${label}: empty`); return; }
    if (/\n\s*\n/.test(text.trim())) errors.push(`${label}: must be a single paragraph`);
    const voice = addressesSomeone(text);
    if (voice) errors.push(`${label}: speaks as a participant ("${voice}"); write neutral third-person notes, not an answer or advice to anyone`);
    const c = COMMENTARY.exec(text);
    if (c) errors.push(`${label}: commentary ("${c[0]}"); state the fact, its tag and its citation, nothing else`);
    const nar = NARRATION.exec(text);
    if (nar) errors.push(`${label}: narrates the lookup ("${nar[0]}"); state the fact itself`);
    const x = CLOSER.exec(text);
    if (x) errors.push(`${label}: closing remark ("${x[0]}"); the briefing ends with its last fact`);
    const n = wc(text);
    if (n > maxWords) errors.push(`${label}: ${n} words, limit ${maxWords}`);
    const links = findWikilinks(text);
    if (links.length === 0) errors.push(`${label}: no wikilink citation`);
    for (const l of links) {
      const r = linkOk(l);
      if (!r.ok) { errors.push(`${label}: ${l} does not resolve (${r.error})`); continue; }
      cited.add(l); citedNotes.add(r.path);
      if (inRole(map, "transcripts", r.path)) errors.push(`${label}: ${l} cites a raw transcript; cite the digest or knowledge page instead`);
      if (inRole(map, "inbox", r.path)) errors.push(`${label}: ${l} points into the Inbox`);
      if (r.status !== "active") errors.push(`${label}: ${l} is ${r.status}; cite the current note, or tag the statement UNCERTAIN and say it is ${r.status} and why it still matters`);
    }
    if (single && sentences(text).length > 1) errors.push(`${label}: a bullet is one curt sentence; split it or cut it`);
    for (const s of sentences(text)) {
      if (findWikilinks(s).length === 0) errors.push(`${label}: uncited sentence: "${s.slice(0, 70)}"`);
      if (F.tags) {
        const tags = s.match(TAG_RE) ?? [];
        if (tags.length !== 1) errors.push(`${label}: each sentence needs exactly one confidence tag (${TAGS.join("/")}), found ${tags.length}: "${s.slice(0, 70)}"`);
      }
    }
    if (overlap(text, ctxGrams) > F.noveltyOverlap) errors.push(`${label}: mostly restates the conversation/briefings already given; say only what is new`);
  }

  if (!primary && (secondary || tertiary)) errors.push("secondary/tertiary given without a primary");
  if (primary) checkItem("primary paragraph", primary.paragraph, F.primaryWords);
  if (secondary) {
    const b = secondary.bullets ?? [];
    if (!Array.isArray(b) || b.length === 0) errors.push("secondary: no bullets (omit the section instead)");
    else if (b.length > F.secondaryBullets) errors.push(`secondary: ${b.length} bullets, limit ${F.secondaryBullets}`);
    (Array.isArray(b) ? b : []).forEach((x, i) => checkItem(`secondary bullet ${i + 1}`, x, F.bulletWords, true));
  }
  if (tertiary) checkItem("tertiary bullet", tertiary.bullet, F.bulletWords, true);
  if (seeAlso !== undefined) {
    if (!Array.isArray(seeAlso) || seeAlso.length > F.seeAlso) errors.push(`see_also: at most ${F.seeAlso} links`);
    else for (const l of seeAlso) {
      const r = linkOk(l);
      if (!/^\[\[[^\]]+\]\]$/.test(l) || !r.ok) errors.push(`see_also: ${l} is not a resolving wikilink`);
      else if (cited.has(l) || citedNotes.has(r.path)) errors.push(`see_also: ${l} is already cited above (${r.path}); list only notes you did not cite`);
      else if (inRole(map, "transcripts", r.path)) errors.push(`see_also: ${l} is a raw transcript`);
    }
  }
  return { ok: errors.length === 0, errors };
}

// No title, no headings: the paragraph, then bullets, then the optional See also line.
export function renderBriefing(d) {
  const out = [];
  if (d.primary) out.push(d.primary.paragraph.trim());
  if (d.secondary) out.push(d.secondary.bullets.map((b) => `- ${b.trim()}`).join("\n"));
  if (d.tertiary) out.push(`- ${d.tertiary.bullet.trim()}`);
  if (!out.length) return EMPTY_LINE;
  if (d.see_also?.length) out.push(`See also: ${d.see_also.join(", ")}`);
  return out.join("\n\n");
}
