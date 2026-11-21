#!/usr/bin/env node
// The shared HOST embedding worker: one model, one socket per tenant, fair scheduling, no network, no stored text.
// Sockets come from systemd socket activation (LISTEN_FDS / LISTEN_FDNAMES = tenant names); for development,
// WORKER_SOCKETS="a=/path/a.sock,b=/path/b.sock" creates them itself. Logs hold counts and timings only.
import fs from "node:fs";
import http from "node:http";
import { FairScheduler, SchedulerError } from "./scheduler.mjs";
import { LocalEmbedder } from "./local.mjs";
import { parseGpu } from "./gpu.mjs";

export const LIMITS = { inputs: 64, inputBytes: 64 * 1024, bodyBytes: 2 * 1024 * 1024 };
const defaultLog = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: "embed-worker", ...o }));

export function createTenantServer({ tenant, scheduler, modelName = "embeddinggemma-300m", budgetMs = 25_000, bgBudgetMs = 180_000, log = defaultLog, device = () => null }) {
  const send = (res, status, obj, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
  return http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") return send(res, 200, { ok: true, model: modelName, device: device(), tenant, queued: scheduler.queued(tenant), stats: scheduler.stats.get(tenant) ?? null });
      if (req.method !== "POST" || !/^\/v1\/embeddings\/?$/.test(req.url)) return send(res, 404, { error: { message: "not found" } });
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > LIMITS.bodyBytes) return send(res, 413, { error: { message: "body too large" } }); chunks.push(c); }
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(res, 400, { error: { message: "invalid JSON" } }); }
      const input = typeof body.input === "string" ? [body.input] : body.input;
      if (!Array.isArray(input) || !input.length || input.length > LIMITS.inputs || !input.every((x) => typeof x === "string" && x.length > 0 && Buffer.byteLength(x) <= LIMITS.inputBytes))
        return send(res, 400, { error: { message: `input must be 1..${LIMITS.inputs} non-empty strings of at most ${LIMITS.inputBytes} bytes` } });
      const t0 = performance.now();
      const background = req.headers["x-embed-priority"] === "background";
      const vectors = await scheduler.submit(tenant, input, { deadlineMs: background ? bgBudgetMs : budgetMs, background });
      log({ tenant, inputs: input.length, ms: Math.round(performance.now() - t0) });   // counts only, never text
      send(res, 200, { object: "list", model: body.model ?? modelName, data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })), usage: { prompt_tokens: 0, total_tokens: 0 } });
    } catch (e) {
      if (e instanceof SchedulerError) { log({ tenant, refused: e.status }); return send(res, e.status, { error: { message: e.message } }, e.retryAfterS ? { "retry-after": String(e.retryAfterS) } : {}); }
      log({ tenant, error: String(e.message).slice(0, 100) });
      send(res, 500, { error: { message: "internal error" } });
    }
  });
}

export function systemdSockets(env) {
  const n = Number(env.LISTEN_FDS ?? 0);
  const names = (env.LISTEN_FDNAMES ?? "").split(":");
  return Array.from({ length: n }, (_, i) => ({ tenant: names[i] || `fd${3 + i}`, fd: 3 + i }));
}

export async function main(env = process.env) {
  const modelPath = env.EMBED_LOCAL_MODEL_PATH;
  if (!modelPath) { console.error("set EMBED_LOCAL_MODEL_PATH"); process.exit(64); }
  const embedder = new LocalEmbedder({ modelPath, gpu: parseGpu(env.EMBED_GPU), initialMsPerInput: 300 });
  const scheduler = new FairScheduler({ embed: (inputs) => embedder.embed(inputs), maxQueuedPerTenant: Number(env.WORKER_MAX_QUEUED ?? 256) });
  const servers = [];
  const make = (tenant) => createTenantServer({ tenant, scheduler, modelName: env.WORKER_MODEL_NAME ?? "embeddinggemma-300m", budgetMs: Number(env.EMBED_BUDGET_MS ?? 25000), device: () => embedder.device });
  for (const { tenant, fd } of systemdSockets(env)) { const s = make(tenant); s.listen({ fd }); servers.push(s); defaultLog({ listening: tenant, via: "systemd" }); }
  for (const pair of (env.WORKER_SOCKETS ?? "").split(",").filter(Boolean)) {
    const [tenant, path] = pair.split("=");
    try { fs.unlinkSync(path); } catch {}
    const s = make(tenant); s.listen(path, () => fs.chmodSync(path, 0o600)); servers.push(s); defaultLog({ listening: tenant, via: "path" });
  }
  if (!servers.length) { console.error("no sockets: run under systemd socket activation or set WORKER_SOCKETS"); process.exit(64); }
  // free the model's working memory when idle (the weights stay in the page cache)
  const idleMs = Number(env.WORKER_IDLE_UNLOAD_S ?? 600) * 1000;
  let lastBusy = Date.now();
  const origEmbed = embedder.embed.bind(embedder);
  embedder.embed = (x) => { lastBusy = Date.now(); return origEmbed(x); };
  setInterval(() => { if (embedder.ctx && Date.now() - lastBusy > idleMs && !scheduler.running) embedder.unload().then(() => defaultLog({ unloaded: true })); }, 30_000).unref();
  const stop = () => { for (const s of servers) s.close(); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
