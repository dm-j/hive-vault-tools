// Local backend that calls the HOST embedding worker over a Unix socket instead of loading the model in-process.
import { RemoteEmbedder } from "./remote.mjs";

export class SocketLocalEmbedder {
  mode = "host-worker";
  constructor({ socketPath, model = "embeddinggemma-300m", timeoutMs = 25_000, initialMsPerInput = 600 }) {
    this.socketPath = socketPath;
    this.client = new RemoteEmbedder({ url: "http://embed-worker/v1", model, socketPath, timeoutMs });
    this.timeoutMs = timeoutMs;
    this.msPerInput = initialMsPerInput;  // includes time spent waiting behind other tenants (what the budget needs)
    this.ctx = false;                     // "ready": has answered at least once
  }
  /** `timeoutMs` per call: the interactive budget by default; the background warm-cache path passes a much longer one (see start.mjs). */
  async embed(inputs, { timeoutMs = this.timeoutMs, background = false } = {}) {
    const t0 = performance.now();
    const v = await this.client.embed(inputs, { timeoutMs, background });
    // A cold start (model load, or waiting behind another tenant's load) is not the steady speed: one sample can raise
    // the estimate at most threefold, so a single outlier cannot make the budget refuse every batch for minutes.
    const sample = Math.min((performance.now() - t0) / inputs.length, 3 * this.msPerInput);
    this.msPerInput = 0.7 * this.msPerInput + 0.3 * sample;
    this.ctx = true;
    return v;
  }
}
