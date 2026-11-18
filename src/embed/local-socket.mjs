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
  async embed(inputs) {
    const t0 = performance.now();
    const v = await this.client.embed(inputs, { timeoutMs: this.timeoutMs });
    this.msPerInput = 0.7 * this.msPerInput + 0.3 * ((performance.now() - t0) / inputs.length);
    this.ctx = true;
    return v;
  }
}
