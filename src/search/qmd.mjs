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
      out.push({ path: note.rel, title: note.title, status: st ?? "active", lastVerified: note.fm.last_verified, rank: out.length + 1, snippets: this.#snippets(note, r.line), via: "qmd" });
      if (out.length >= limit) break;
    }
    return out;
  }

  // The lines around the hit, raw, so their ^block ids are visible and citable.
  #snippets(note, line) {
    const lines = this.vault.readText(note).split(/\r?\n/);
    const start = Math.max(0, (Number.isInteger(line) ? line : 1) - 1);
    const picked = [];
    for (let i = start; i < lines.length && picked.length < 3 && i < start + 8; i++) if (lines[i].trim() && lines[i].trim() !== "---") picked.push(lines[i].slice(0, 300));
    return picked;
  }
}
