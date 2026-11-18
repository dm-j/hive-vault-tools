// Deterministic checks on a drafted briefing. The model cannot talk its way past these.
import { findWikilinks } from "../vault.mjs";

export const LIMITS = { primaryWords: 120, bulletWords: 45, secondaryBullets: 5, noveltyOverlap: 0.6 };

const stripLinks = (s) => s.replace(/\[\[[^\]\n]+\]\]/g, " ");
const words = (s) => stripLinks(s).toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, " ").split(/\s+/).filter(Boolean);
const wc = (s) => words(s).length;

// The briefer reports to the requester; it must not talk to, or as, anyone in the conversation.
export function addressesSomeone(text) {
  const t = stripLinks(text).replace(/"[^"]*"|“[^”]*”/g, " ");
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

// Split into sentences keeping a trailing "[[link]]" with the sentence it follows.
export function sentences(text) {
  // boundary: after sentence punctuation, optionally followed by one or more [[citations]]
  return text.trim().split(/(?<=[.!?](?:\s*\[\[[^\]\n]+\]\])*)\s+(?=[A-Z0-9"“(])/).filter((s) => s.trim());
}

const badTopic = (t) => /\?\s*$/.test(t) || /^(what|how|here|why|when|where|who|remember|make sure|before you)\b/i.test(t.trim()) || addressesSomeone(t) !== null;

export function validateBriefing(draft, { vault, context = "" }) {
  const errors = [];
  const { primary, secondary, tertiary } = draft ?? {};
  const ctxGrams = ngrams(words(context));
  const checkedLinks = new Map();

  const linkOk = (l) => {
    if (!checkedLinks.has(l)) checkedLinks.set(l, vault.checkLink(l));
    return checkedLinks.get(l);
  };

  function checkItem(label, text, maxWords) {
    if (typeof text !== "string" || !text.trim()) { errors.push(`${label}: empty`); return; }
    const voice = addressesSomeone(text);
    if (voice) errors.push(`${label}: speaks as a participant ("${voice}"); write neutral third-person notes, not an answer or advice to anyone`);
    if (/\n\s*\n/.test(text.trim())) errors.push(`${label}: must be a single paragraph`);
    const n = wc(text);
    if (n > maxWords) errors.push(`${label}: ${n} words, limit ${maxWords}`);
    const links = findWikilinks(text);
    if (links.length === 0) errors.push(`${label}: no wikilink citation`);
    for (const l of links) {
      const r = linkOk(l);
      if (!r.ok) errors.push(`${label}: ${l} does not resolve (${r.error})`);
      else if (r.status !== "active") errors.push(`${label}: ${l} is ${r.status}; cite the current note or say it is ${r.status} and why it still matters`);
    }
    if (overlap(text, ctxGrams) > LIMITS.noveltyOverlap) errors.push(`${label}: mostly restates the conversation/briefings already given; bring back something new`);
  }

  if (!primary && (secondary || tertiary)) errors.push("secondary/tertiary given without a primary topic");

  if (primary) {
    if (!primary.topic) errors.push("primary: missing topic");
    else if (badTopic(primary.topic)) errors.push(`primary: topic "${primary.topic}" must be a short noun phrase, not a question or task`);
    checkItem("primary paragraph", primary.paragraph, LIMITS.primaryWords);
    if (typeof primary.paragraph === "string") {
      for (const s of sentences(primary.paragraph)) {
        if (findWikilinks(s).length === 0) errors.push(`primary paragraph: uncited sentence: "${s.slice(0, 80)}"`);
      }
    }
  }
  if (secondary) {
    if (!secondary.topic) errors.push("secondary: missing topic");
    else if (badTopic(secondary.topic)) errors.push(`secondary: topic "${secondary.topic}" must be a short noun phrase, not a question or task`);
    const b = secondary.bullets ?? [];
    if (!Array.isArray(b) || b.length === 0) errors.push("secondary: no bullets (omit the section instead)");
    else if (b.length > LIMITS.secondaryBullets) errors.push(`secondary: ${b.length} bullets, limit ${LIMITS.secondaryBullets}`);
    (Array.isArray(b) ? b : []).forEach((x, i) => {
      checkItem(`secondary bullet ${i + 1}`, x, LIMITS.bulletWords);
      for (const s of sentences(String(x))) if (findWikilinks(s).length === 0) errors.push(`secondary bullet ${i + 1}: uncited sentence`);
    });
  }
  if (tertiary) {
    if (!tertiary.topic) errors.push("tertiary: missing topic");
    else if (badTopic(tertiary.topic)) errors.push(`tertiary: topic "${tertiary.topic}" must be a short noun phrase, not a question or task`);
    checkItem("tertiary bullet", tertiary.bullet, LIMITS.bulletWords);
    if (typeof tertiary.bullet === "string") for (const s of sentences(tertiary.bullet)) if (findWikilinks(s).length === 0) errors.push("tertiary bullet: uncited sentence");
  }
  return { ok: errors.length === 0, errors };
}

export function renderBriefing(d) {
  const out = [];
  if (d.primary) out.push(`**${d.primary.topic}**\n${d.primary.paragraph.trim()}`);
  if (d.secondary) out.push(`**${d.secondary.topic}**\n${d.secondary.bullets.map((b) => `- ${b.trim()}`).join("\n")}`);
  if (d.tertiary) out.push(`**${d.tertiary.topic}**\n- ${d.tertiary.bullet.trim()}`);
  return out.join("\n\n");
}
