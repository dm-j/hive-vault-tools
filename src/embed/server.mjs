// OpenAI-compatible POST /v1/embeddings (what qmd's remote mode speaks) + GET /health. Internal networks only.
import http from "node:http";
import { GatewayError } from "./gateway.mjs";

export const LIMITS = { inputs: 64, inputBytes: 64 * 1024, bodyBytes: 2 * 1024 * 1024 };

export function createServer(gateway, { spaceId, log = () => {} }) {
  const send = (res, status, obj, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(obj));
  };
  return http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") return send(res, 200, { ok: true, space: spaceId, ...gateway.health() });
      if (req.method !== "POST" || !/^\/v1\/embeddings\/?$/.test(req.url)) return send(res, 404, { error: { message: "not found" } });
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > LIMITS.bodyBytes) return send(res, 413, { error: { message: "body too large" } }); chunks.push(c); }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(res, 400, { error: { message: "invalid JSON" } }); }
      if (body.model !== spaceId) return send(res, 400, { error: { message: `unknown model (this gateway serves "${spaceId}")` } });
      const input = typeof body.input === "string" ? [body.input] : body.input;
      if (!Array.isArray(input) || input.length === 0 || input.length > LIMITS.inputs || !input.every((x) => typeof x === "string" && x.length > 0 && Buffer.byteLength(x) <= LIMITS.inputBytes))
        return send(res, 400, { error: { message: `input must be 1..${LIMITS.inputs} non-empty strings of at most ${LIMITS.inputBytes} bytes` } });
      const t0 = performance.now();
      const { vectors, backend } = await gateway.embed(input);
      log({ inputs: input.length, backend, ms: Math.round(performance.now() - t0) }); // metadata only, never text
      send(res, 200, {
        object: "list", model: spaceId,
        data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
        usage: { prompt_tokens: 0, total_tokens: 0 },
      });
    } catch (e) {
      if (e instanceof GatewayError) {
        log({ refused: true, status: e.status });
        return send(res, e.status, { error: { message: e.message } }, e.retryAfterS ? { "retry-after": String(e.retryAfterS) } : {});
      }
      log({ error: String(e.message).slice(0, 120) });
      send(res, 500, { error: { message: "internal error" } });
    }
  });
}
