// Build and start the embedding gateway from environment-style configuration (see docs/offbox-embeddings.md).
// The API key can come from a file (Docker secret). Returns { gateway, server, spaceId, remote, local }.
import fs from "node:fs";
import { CircuitBreaker } from "./breaker.mjs";
import { RemoteEmbedder } from "./remote.mjs";
import { LocalEmbedder } from "./local.mjs";
import { SocketLocalEmbedder } from "./local-socket.mjs";
import { parseGpu } from "./gpu.mjs";
import { EmbeddingGateway, l2 } from "./gateway.mjs";
import { WarmCache } from "./warm-cache.mjs";
import { createServer } from "./server.mjs";

const defaultLog = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));

export function startGateway(env = process.env, { log = defaultLog } = {}) {
  const num = (k, d) => (env[k] ? Number(env[k]) : d);
  const apiKey = env.EMBED_REMOTE_API_KEY_FILE ? fs.readFileSync(env.EMBED_REMOTE_API_KEY_FILE, "utf8").trim() : env.EMBED_REMOTE_API_KEY;
  const spaceId = env.EMBED_SPACE_ID ?? "hive-embed-v1";

  const remote = env.EMBED_REMOTE_URL
    ? new RemoteEmbedder({
        url: env.EMBED_REMOTE_URL, apiKey, model: env.EMBED_REMOTE_MODEL ?? spaceId,
        timeoutMs: num("EMBED_REMOTE_TIMEOUT_MS", 8000), socketPath: env.EMBED_REMOTE_SOCKET, caFile: env.EMBED_REMOTE_CA_FILE,
        dimensions: env.EMBED_DIMENSIONS ? Number(env.EMBED_DIMENSIONS) : undefined,
      })
    : null;
  const fallback = env.EMBED_FALLBACK ?? "cpu";
  // CPU backend, exactly one of: in-process (private to this deployment) or the shared host worker (see docs/embedding-modes.md)
  if (env.EMBED_LOCAL_MODEL_PATH && env.EMBED_LOCAL_SOCKET) throw new Error("choose one CPU backend: EMBED_LOCAL_MODEL_PATH (in-process) or EMBED_LOCAL_SOCKET (host worker)");
  const local = fallback !== "cpu" ? null
    : env.EMBED_LOCAL_SOCKET ? new SocketLocalEmbedder({ socketPath: env.EMBED_LOCAL_SOCKET, model: env.EMBED_WORKER_MODEL ?? "embeddinggemma-300m", timeoutMs: num("EMBED_BUDGET_MS", 25000) })
    : env.EMBED_LOCAL_MODEL_PATH ? new LocalEmbedder({ modelPath: env.EMBED_LOCAL_MODEL_PATH, gpu: parseGpu(env.EMBED_GPU) })
    : null;
  if (!remote && !local) throw new Error("configure EMBED_REMOTE_URL and/or a CPU backend (EMBED_LOCAL_MODEL_PATH or EMBED_LOCAL_SOCKET)");

  // Bulk indexing on CPU: batches that cannot finish in time are warmed in the background and remembered (src/embed/warm-cache.mjs).
  // On by default whenever a CPU backend exists and there is a cache directory; EMBED_WARM=off disables it.
  // The background path is not on a caller's clock, so a slow group on a busy CPU must be allowed to finish and be kept: with the interactive
  // budget (25 s) a group that takes 26 s was computed, thrown away and recomputed forever (seen 2026-11-19). Default 3 minutes.
  const warmTimeoutMs = num("EMBED_WARM_TIMEOUT_MS", 180_000);
  const warmFile = env.EMBED_WARM_FILE ?? (env.XDG_CACHE_HOME ? `${env.XDG_CACHE_HOME}/embed-warm.jsonl` : null);
  const warm = local && env.EMBED_WARM !== "off" && warmFile
    ? new WarmCache({ file: warmFile, embed: async (texts) => (await local.embed(texts, { timeoutMs: warmTimeoutMs, background: true })).map(l2), groupSize: num("EMBED_WARM_GROUP", 2), log })
    : null;
  const gateway = new EmbeddingGateway({
    remote, local, fallback, warmCache: warm,
    budgetMs: num("EMBED_BUDGET_MS", 25000),
    canaryMinCosine: num("EMBED_CANARY_MIN_COSINE", 0.95),
    breaker: new CircuitBreaker({ failureThreshold: num("EMBED_BREAKER_FAILURES", 3), openMs: num("EMBED_BREAKER_OPEN_MS", 30000), maxOpenMs: num("EMBED_BREAKER_MAX_OPEN_MS", 600000) }),
  });
  const server = createServer(gateway, { spaceId, log });
  server.listen(num("EMBED_PORT", 8191), env.EMBED_HOST ?? "0.0.0.0", () => log({ listening: true, space: spaceId, remote: remote?.host ?? null, cpuFallback: !!local }));
  gateway.warm().then(() => {
    const h = gateway.health().remote;
    log({ warmed: true, ...(h && { breaker: h.breaker.state, incompatible: h.incompatible }) });
  });
  return { gateway, server, spaceId, remote, local };
}
