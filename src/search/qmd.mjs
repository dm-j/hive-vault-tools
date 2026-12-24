// Search through a qmd HTTP server (BM25 + vectors, fused), with a circuit-breaker fallback to the built-in scan.
// qmd keyword queries need ALL terms, so we send one lex query per distinctive keyword plus one vec query for the
// whole question; qmd fuses the rankings (measured best of the modes tried).
import fs from "node:fs";
import { CircuitBreaker } from "../embed/breaker.mjs";
import { currentMap, prefixOf } from "../vault-map.mjs";

const STOP = new Set(("a an and are as at be but by can could do does did for from had has have how i if in into is it its me my of on or our so than that the their them then there these they this to up us was we were what when where which who whom why will with would you your about after again all also am any been before being between both each few more most other over same should some such too very just not no nor only own out off now").split(" "));

export function deriveKeywords(query, max = 6) {
  const out = [];
  for (const m of query.matchAll(/"([^"]+)"/g)) out.push(`"${m[1].trim()}"`);          // quoted phrases stay phrases
  const rest = query.replace(/"[^"]*"/g, " ");
  for (const w of rest.toLowerCase().split(/[^\p{L}\p{N}_.\-']+/u)) {
    const t = w.replace(/^[-.']+|[-.']+$/g, "");
    if (t.length > 2 && !STOP.has(t) && !out.includes(t)) out.push(t);
  }
  return out.slice(0, max);
}

export function buildSearches(query, keywords) {
  const kws = (keywords?.length ? keywords : deriveKeywords(query)).map((k) => k.trim()).filter(Boolean);
  return [...kws.map((k) => ({ type: "lex", query: k })), { type: "vec", query }];
}

export const EXCERPT_LINES = 3, EXCERPT_PROSE = 300;
const LINK = /\s*\[\[[^\]]*\]\]/g;

// One line for an excerpt: a long line's PROSE is shortened, never its links or its ^block id (the id is what gets cited, and it comes last).
function clipLine(line) {
  const links = line.match(LINK) ?? [], id = /\s\^[A-Za-z0-9_-]+\s*$/.exec(line)?.[0].trim();
  const prose = line.replace(LINK, "").replace(/\s\^[A-Za-z0-9_-]+\s*$/, "").trimEnd();
  return (prose.length > EXCERPT_PROSE ? prose.slice(0, EXCERPT_PROSE) + "..." : prose) + links.join("") + (id ? " " + id : "");
}

/**
 * The lines of a note that answer the query best: front matter is never shown; lines are ranked by how many of the query's terms their prose holds
 * (link targets do not count), then by nearness to the search hit. A quoted block whose ^id stands on its own line below it is given that id.
 */
export function excerpt(content, hitLine, terms) {
  const lines = content.split(/\r?\n/);
  let body = 0;
  if (lines[0]?.trim() === "---") { const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---"); if (end > 0) body = end + 1; }
  const wanted = [...new Set(terms.map((t) => t.replace(/"/g, "").trim().toLowerCase()).filter(Boolean))];
  const hit = Math.max(body, (Number.isInteger(hitLine) ? hitLine : 1) - 1), rows = [];
  for (let i = body; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l || l === "---" || /^\^[A-Za-z0-9_-]+$/.test(l) || /^>?\s*#{1,6}\s/.test(l)) continue;
    const prose = l.replace(LINK, "").toLowerCase();
    rows.push({ i, score: wanted.filter((t) => prose.includes(t)).length, near: i >= hit ? i - hit : (hit - i) * 2 });
  }
  return rows.sort((a, b) => b.score - a.score || a.near - b.near).slice(0, EXCERPT_LINES).sort((a, b) => a.i - b.i).map(({ i }) => {
    let line = lines[i];
    if (line.startsWith(">")) {                       // the block's id follows the quote, possibly after a blank line
      let j = i + 1;
      while (j < lines.length && (lines[j].startsWith(">") || !lines[j].trim())) j++;
      const id = /^\^[A-Za-z0-9_-]+$/.exec(lines[j]?.trim() ?? "")?.[0];
      if (id) line = `${line} ${id}`;
    }
    return clipLine(line);
  });
}

export class QmdSearch {
  constructor({ url, vault, collections = ["vault"], exclude = collections.includes("transcripts") ? [] : [prefixOf(currentMap(), "transcripts")], timeoutMs = 5000, fetchImpl = fetch, breaker }) {
    Object.assign(this, { url: url.replace(/\/+$/, ""), vault, collections, exclude, timeoutMs, fetch: fetchImpl });
    this.breaker = breaker ?? new CircuitBreaker({ failureThreshold: 2, openMs: 15_000, maxOpenMs: 120_000 });
    this.stats = { qmd: 0, fallback: 0 };
  }

  // -> [{ path, title, status, lastVerified, rank, snippets, via }]
  async search(query, { keywords, limit = 8, includeArchived = false } = {}) {
    if (this.breaker.allow()) {
      try {
        const r = await this.#qmd(query, keywords, limit, includeArchived);
        this.breaker.success(); this.stats.qmd++;
        return r;
      } catch (e) { this.breaker.failure(e); }
    }
    this.stats.fallback++;
    return this.vault.search(query, { limit, includeArchived, exclude: this.exclude }).map((x) => ({ ...x, rank: undefined, via: "scan" }));
  }

  async #qmd(query, keywords, limit, includeArchived) {
    let res;
    try {
      res = await this.fetch(`${this.url}/query`, {
        method: "POST", signal: AbortSignal.timeout(this.timeoutMs), headers: { "content-type": "application/json" },
        body: JSON.stringify({ searches: buildSearches(query, keywords), limit: Math.min(limit * 4, 40), rerank: false, collections: this.collections }),
      });
    } catch (e) { throw new Error(e.name === "TimeoutError" ? "qmd timeout" : `qmd unreachable: ${e.cause?.code ?? e.message}`); }
    if (!res.ok) throw new Error(`qmd answered HTTP ${res.status}`);
    const j = await res.json();
    const rows = j.results ?? j;
    if (!Array.isArray(rows)) throw new Error("qmd answered with an unexpected shape");
    const ix = this.vault.index();
    const seen = new Set(), out = [];
    for (const r of rows) {
      const m = /^qmd:\/\/[^/]+\/([^?]+)/.exec(r.file ?? "");
      if (!m) continue;
      const rel = decodeURIComponent(m[1]);
      if (seen.has(rel)) continue;                                   // one row per note (best chunk first)
      const note = ix.byPath.get(rel.toLowerCase().replace(/\.md$/, ""));
      if (!note) continue;                                           // stale index entry
      if (this.exclude.some((x) => rel.startsWith(x)) || rel.startsWith(prefixOf(currentMap(), "inbox"))) continue;
      const st = note.fm.status;
      if (!includeArchived && st && st !== "active") continue;
      seen.add(rel);
      out.push({ path: note.rel, title: note.title, status: st ?? "active", lastVerified: note.fm.last_verified, rank: out.length + 1, snippets: excerpt(this.vault.readText(note), r.line, [...(keywords ?? []), ...deriveKeywords(query)]), via: "qmd" });
      if (out.length >= limit) break;
    }
    return out;
  }
}
