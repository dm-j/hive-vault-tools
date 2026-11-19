// The embedding gateway logic: off-box first (with a circuit breaker), CPU fallback, one declared vector space.
import { CircuitBreaker } from "./breaker.mjs";

export class GatewayError extends Error {
  constructor(status, message, retryAfterS) { super(message); this.status = status; this.retryAfterS = retryAfterS; }
}

export const l2 = (v) => { const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)); return n === 0 ? v : v.map((x) => x / n); };
export const cosine = (a, b) => { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / Math.sqrt(na * nb); };

// Fixed strings used to prove the remote and the local model share one vector space.
export const CANARY = ["The quick brown fox jumps over the lazy dog.", "Follow-up scan booked for 3 December at 09:40.", "Kitchen fitter starts on Monday."];

const TINY_INPUTS = 2, TINY_CHARS = 4000;

export class EmbeddingGateway {
  constructor({ remote = null, local = null, breaker, budgetMs = 25_000, canaryMinCosine = 0.95, fallback = "cpu", now = () => Date.now(), warmCache = null }) {
    Object.assign(this, { remote, local, budgetMs, canaryMinCosine, fallback, now, warmCache });
    this.breaker = breaker ?? new CircuitBreaker({ now });
    this.stats = { remoteInputs: 0, cpuInputs: 0, remoteCalls: 0, cpuCalls: 0, refused: 0, cacheCalls: 0, warming: 0 };
    this.remoteIncompatible = null;   // reason string if the canary failed
    this.needCanary = !!(remote && local);
    this.dims = null;
    this.localCanary = null;
  }

  async #canary() {
    try {
      const r = await this.remote.embed(CANARY);          // remote first: if it is down, no CPU is spent
      try { this.localCanary ??= await this.local.embed(CANARY); } // computed once, then cached
      catch { throw new GatewayError(503, "cannot verify the remote model: the CPU embedder is unavailable", 30); }
      const l = this.localCanary;
      if (r[0].length !== l[0].length) throw new Error(`dimensions differ: remote ${r[0].length}, local ${l[0].length}`);
      const worst = Math.min(...r.map((v, i) => cosine(v, l[i])));
      if (worst < this.canaryMinCosine) throw new Error(`remote model differs from the local fallback (cosine ${worst.toFixed(3)} < ${this.canaryMinCosine})`);
      this.needCanary = false; this.remoteIncompatible = null; this.dims = r[0].length;
    } catch (e) {
      if (/differ/.test(e.message)) { this.remoteIncompatible = e.message; this.breaker.trip(e.message); }
      else this.breaker.failure(e);
      throw e;
    }
  }

  async embed(inputs) {
    const deadline = this.now() + this.budgetMs;
    const recovering = this.breaker.state !== "closed";
    if (this.remote && this.breaker.allow()) {
      if (recovering && this.local && !this.remoteIncompatible) this.needCanary = true; // the box may be serving a different model now
      try {
        if (this.needCanary) await this.#canary();
        const v = await this.remote.embed(inputs, { timeoutMs: Math.min(this.remote.timeoutMs, Math.max(1000, deadline - this.now())) });
        this.breaker.success();
        this.stats.remoteCalls++; this.stats.remoteInputs += inputs.length;
        return { vectors: v.map(l2), backend: "remote" };
      } catch (e) {
        if (e instanceof GatewayError) this.breaker.probing = false;      // not the remote's fault; let the next call probe again
        else if (!this.remoteIncompatible) this.breaker.failure(e);
        if (this.remote && !this.remoteIncompatible && e.retryable === false) this.needCanary = !!this.local;
      }
    }
    if (!this.local || this.fallback === "none") {
      this.stats.refused++;
      throw new GatewayError(503, "no embedding backend available", Math.ceil((this.breaker.retryAfterMs() || 30_000) / 1000));
    }
    const remaining = deadline - this.now();
    if (this.warmCache) {
      // Bulk path: answer from the cache; compute what fits in the budget; warm the rest in the background and ask the caller to retry.
      const have = inputs.map((t) => this.warmCache.get(t));
      const missing = inputs.map((_, i) => i).filter((i) => !have[i]);
      if (missing.length === 0) { this.stats.cacheCalls++; return { vectors: have, backend: "cache" }; }
      // Only a TINY request (an interactive query) is computed on the spot. The per-input time estimate comes from small probes and badly
      // understates a real 3,600-character chunk, so for anything bigger the estimate is not trusted: it is warmed in the background.
      const chars = missing.reduce((n, i) => n + inputs[i].length, 0);
      const tiny = missing.length <= TINY_INPUTS && chars <= TINY_CHARS;
      if (!tiny || missing.length * this.local.msPerInput > remaining) {
        this.warmCache.enqueue(missing.map((i) => inputs[i]));
        this.stats.refused++; this.stats.warming++;
        throw new GatewayError(503, `${missing.length} of ${inputs.length} inputs are not computed yet; they are being warmed in the background, retry shortly`,
          Math.min(60, Math.max(5, Math.ceil((missing.length * this.local.msPerInput) / 4000))));
      }
      let v;
      try { v = (await this.local.embed(missing.map((i) => inputs[i]))).map(l2); }
      catch (e) { this.stats.refused++; throw new GatewayError(503, "CPU embedding is unavailable", 30); }
      missing.forEach((i, j) => { have[i] = v[j]; this.warmCache.put(inputs[i], v[j]); });
      this.stats.cpuCalls++; this.stats.cpuInputs += missing.length;
      return { vectors: have, backend: "cpu" };
    }
    const estimate = inputs.length * this.local.msPerInput;
    if (estimate > remaining) {
      this.stats.refused++;
      throw new GatewayError(503, `batch of ${inputs.length} is too large for CPU fallback within the time budget; retry when the off-box embedder is back`, Math.ceil((this.breaker.retryAfterMs() || 30_000) / 1000));
    }
    let v;
    try { v = await this.local.embed(inputs); }
    catch (e) { this.stats.refused++; throw new GatewayError(503, "CPU embedding is unavailable", 30); }
    this.stats.cpuCalls++; this.stats.cpuInputs += inputs.length;
    return { vectors: v.map(l2), backend: "cpu" };
  }

  // Called at startup so the first request does not pay for the model load and the canary. Never throws.
  async warm() {
    if (!this.remote || !this.local || !this.needCanary || !this.breaker.allow()) { if (this.local && !this.remote) await this.local.embed(["warm"]).catch(() => {}); return; }
    try { await this.#canary(); this.breaker.success(); } catch { /* #canary already recorded why; the first request will retry or fall back */ }
  }

  health() {
    return {
      remote: this.remote ? { host: this.remote.host, via: this.remote.via, tls: this.remote.tls, model: this.remote.model, incompatible: this.remoteIncompatible, breaker: this.breaker.snapshot() } : null,
      cpu: this.local ? { mode: this.local.mode, device: this.local.device ?? null, ready: !!this.local.ctx, msPerInput: Math.round(this.local.msPerInput) } : null,
      fallback: this.fallback, dims: this.dims, stats: { ...this.stats }, warm: this.warmCache ? this.warmCache.stats() : null,
    };
  }
}
