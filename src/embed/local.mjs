// CPU fallback: the same GGUF embedding model qmd uses, via node-llama-cpp. Lazy-loaded, serialized.
export class LocalEmbedder {
  mode = "in-process";
  // gpu: false (CPU only, the default), "auto" (use a GPU if one works, else CPU), or "cuda" | "vulkan" | "metal".
  constructor({ modelPath, gpu = false, initialMsPerInput = 3500, importLlama = () => import("node-llama-cpp") }) {
    this.modelPath = modelPath; this.importLlama = importLlama; this.gpu = gpu;
    this.device = null;                    // what actually runs the model, known after the first load
    this.msPerInput = initialMsPerInput;   // exponential moving average, updated from real runs
    this.ctx = null; this.chain = Promise.resolve();
  }

  async #load() {
    if (this.ctx) return;
    const { getLlama } = await this.importLlama();
    this.llama = await getLlama({ gpu: this.gpu });
    this.device = this.llama.gpu || "cpu";
    this.model = await this.llama.loadModel({ modelPath: this.modelPath });
    this.ctx = await this.model.createEmbeddingContext();
  }

  // Free the working memory (the mapped weights stay in the page cache); the next embed() reloads.
  async unload() {
    await this.chain.catch(() => {});
    try { await this.ctx?.dispose?.(); await this.model?.dispose?.(); } catch {}
    this.ctx = null; this.model = null;
  }

  embed(inputs) {
    const run = async () => {
      await this.#load();
      const out = [];
      for (const text of inputs) {
        const t0 = performance.now();
        let t = text;
        const limit = (this.ctx.contextSize ?? 2048) - 8;
        const toks = this.model.tokenize(t);
        if (toks.length > limit) t = this.model.detokenize(toks.slice(0, limit));
        const e = await this.ctx.getEmbeddingFor(t);
        out.push(Array.from(e.vector));
        this.msPerInput = 0.7 * this.msPerInput + 0.3 * Math.min(performance.now() - t0, 3 * this.msPerInput); // see local-socket.mjs
      }
      return out;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {}); // one at a time: this is CPU-bound
    return p;
  }
}
