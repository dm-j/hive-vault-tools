// The Seeker's API: a tool-like agent behind a narrow interface. Reads only. Served on a Unix socket.
//   GET  /health            liveness, counters and a summary of the last 24 h of briefings (counts and times only)
//   POST /v1/brief          {turns, briefings, hint?, format?} -> a validated, cited briefing (runs a Pi session)
//   POST /v1/ask            {question, ask_as?, detail?: bullets|medium|high} -> a validated, cited answer, or found:false (runs a Pi session)
//                           ask_as is who "my"/"I" mean, free text; left out, it is the tenant owner (ASK_AS_DEFAULT)
//   GET  /v1/read?link=     read what a wikilink points to (deterministic; no model)
//   POST /v1/search         {query, keywords?, limit?, include_archived?} -> ranked notes with citable snippets
import http from "node:http";

export const LIMITS = { bodyBytes: 256 * 1024, contextChars: 120_000, readChars: 12_000 };
const defaultLog = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: "seeker", ...o }));

const DAY_MS = 24 * 3600 * 1000;
const RECENT_MAX = 500;

/**
 * What the health page shows about briefings: counts and times over a window. Pure, so it can be tested. `entries` are {t, ok, ms, submits, rules}
 * (rules: counts per validator rule, codes only). No text of any conversation is ever kept.
 */
export function summariseBriefs(entries, nowMs, windowMs = DAY_MS) {
  const es = entries.filter((e) => nowMs - e.t < windowMs);
  const ms = es.map((e) => e.ms).sort((a, b) => a - b);
  const at = (q) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] : null);
  const rules = {};
  for (const e of es) for (const [k, v] of Object.entries(e.rules ?? {})) rules[k] = (rules[k] ?? 0) + v;
  return {
    window_h: Math.round(windowMs / 3600000), n: es.length, ok: es.filter((e) => e.ok).length, failed: es.filter((e) => !e.ok).length,
    p50_ms: at(0.5), p95_ms: at(0.95), max_ms: ms.length ? ms[ms.length - 1] : null,
    resubmitted: es.filter((e) => (e.submits ?? 0) > 1).length, rejected_rules: rules,
  };
}

export function createApi({ vault, searcher, brief, ask, maxConcurrent = 2, log = defaultLog, now = () => Date.now(), defaultAskAs = null }) {
  const started = now();
  const state = { active: 0, briefs: 0, asks: 0, failed: 0, reads: 0, searches: 0, rejected: 0 };
  const recent = [];                                   // the last briefings, in memory only (it starts empty when the Seeker restarts)
  const remember = (e) => { recent.push(e); if (recent.length > RECENT_MAX) recent.shift(); };
  const send = (res, status, obj, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
  const readBody = async (req) => {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > LIMITS.bodyBytes) throw Object.assign(new Error("body too large"), { status: 413 }); chunks.push(c); }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { throw Object.assign(new Error("invalid JSON"), { status: 400 }); }
  };
  const str = (v) => typeof v === "string";

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://seeker");
    try {
      if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, uptime_s: Math.round((now() - started) / 1000), ...state, search: searcher?.stats ?? null, briefing: summariseBriefs(recent, now()) });

      if (req.method === "GET" && url.pathname === "/v1/read") {
        const link = url.searchParams.get("link");
        if (!link || link.length > 500) return send(res, 400, { error: "link is required (a wikilink such as [[Note#^block]])" });
        vault.index(true); state.reads++;
        const r = vault.readLink(link, { maxChars: LIMITS.readChars });
        log({ route: "read", ok: r.ok });                                  // never the link text: names can be sensitive
        return send(res, r.ok ? 200 : 404, r);
      }

      if (req.method === "POST" && url.pathname === "/v1/search") {
        const b = await readBody(req);
        if (!str(b.query) || !b.query.trim() || b.query.length > 1000) return send(res, 400, { error: "query is required (up to 1000 characters)" });
        vault.index(true); state.searches++;
        const results = await searcher.search(b.query, { keywords: Array.isArray(b.keywords) ? b.keywords.filter(str).slice(0, 8) : undefined, limit: Math.min(Number(b.limit) || 8, 15), includeArchived: !!b.include_archived });
        log({ route: "search", results: results.length });
        return send(res, 200, { results });
      }

      if (req.method === "POST" && url.pathname === "/v1/brief") {
        const b = await readBody(req);
        const turnsOk = Array.isArray(b.turns) ? b.turns.every((t) => t && str(t.text)) : str(b.turns);
        if (!turnsOk) return send(res, 400, { error: "turns is required: a string, or an array of {role, text}" });
        if (b.briefings !== undefined && !str(b.briefings)) return send(res, 400, { error: "briefings must be a string" });
        if (b.hint !== undefined && !str(b.hint)) return send(res, 400, { error: "hint must be a string" });
        const size = (Array.isArray(b.turns) ? b.turns.map((t) => t.text).join("") : b.turns).length + (b.briefings?.length ?? 0) + (b.hint?.length ?? 0);
        if (size > LIMITS.contextChars) return send(res, 413, { error: `context too large (limit ${LIMITS.contextChars} characters)` });
        if (state.active >= maxConcurrent) { state.rejected++; return send(res, 429, { error: "too many briefings in progress" }, { "retry-after": "10" }); }
        state.active++; state.briefs++;
        vault.index(true);
        const t0 = now();
        try {
          let r;
          try { r = await brief({ turns: b.turns, briefings: b.briefings ?? "", hint: b.hint, format: b.format }, { vault, searcher }); }
          catch (e) { remember({ t: now(), ok: false, ms: now() - t0, submits: 0, rules: {} }); throw e; }
          remember({ t: now(), ok: !!r.ok, ms: now() - t0, submits: r.submits ?? 0, rules: r.rejectedRules ?? {} });
          if (!r.ok) state.failed++;
          log({ route: "brief", ok: r.ok, toolCalls: r.toolCalls, submits: r.submits, ms: now() - t0, rejectedRules: r.rejectedRules });
          return send(res, r.ok ? 200 : 422, r);
        } finally { state.active--; }
      }
      if (req.method === "POST" && url.pathname === "/v1/ask") {
        if (!ask) return send(res, 404, { error: "not found" });
        const b = await readBody(req);
        if (!str(b.question)) return send(res, 400, { error: "question is required: a string" });
        if (b.ask_as !== undefined && (!str(b.ask_as) || b.ask_as.length > 200 || /[\r\n]/.test(b.ask_as))) return send(res, 400, { error: "ask_as must be a one-line string of at most 200 characters" });
        if (b.detail !== undefined && !["bullets", "medium", "high"].includes(b.detail)) return send(res, 400, { error: "detail must be bullets, medium or high" });
        if (b.question.length > LIMITS.contextChars) return send(res, 413, { error: `question too large (limit ${LIMITS.contextChars} characters)` });
        if (state.active >= maxConcurrent) { state.rejected++; return send(res, 429, { error: "too many requests in progress" }, { "retry-after": "10" }); }
        state.active++; state.asks++;
        vault.index(true);
        const t0 = now();
        try {
          const r = await ask({ question: b.question, ask_as: b.ask_as?.trim() || defaultAskAs || undefined, detail: b.detail ?? "medium" }, { vault, searcher });
          if (!r.ok) state.failed++;
          log({ route: "ask", ok: r.ok, found: r.found, detail: r.detail, toolCalls: r.toolCalls, submits: r.submits, ms: now() - t0 });   // never the question or asker: names can be sensitive
          return send(res, r.ok ? 200 : 422, r);
        } finally { state.active--; }
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      if (e.status) return send(res, e.status, { error: e.message });
      log({ error: String(e.message).slice(0, 120) });
      return send(res, 500, { error: "internal error" });
    }
  });
}
