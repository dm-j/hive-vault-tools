// A content-addressed vector cache that is filled in the BACKGROUND, for callers that send batches the CPU cannot finish in time.
//
// Why: qmd embeds in batches of 32 chunks with a hard 30 s timeout per request, and one chunk costs seconds on the CPU, so on CPU alone
// no batch ever completes and nothing is stored. The gateway answers such a batch with a retryable 503 and hands the missing inputs
// here; the cache computes them (one small group at a time), remembers each vector by the SHA-256 of its text, and the caller's next
// attempt finds them. Progress accumulates across attempts. The file is append-only JSON lines so it survives a restart.
import crypto from "node:crypto";
import fs from "node:fs";

const keyOf = (text) => crypto.createHash("sha256").update(text).digest("hex");
const encode = (v) => Buffer.from(new Float32Array(v).buffer).toString("base64");
function decode(s) {
  const b = Buffer.from(s, "base64");
  return Array.from(new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)));
}

export class WarmCache {
  /** @param embed async (texts) => vectors, already normalised the way the gateway returns them */
  constructor({ file = null, embed, groupSize = 2, max = 200_000, retryMs = 10_000, log = () => {} }) {
    Object.assign(this, { file, embed, groupSize, max, retryMs, log });
    this.map = new Map();
    this.pending = new Map();      // key -> text
    this.running = false;
    this.warmed = 0;
    this.errors = 0;
    this.stopped = false;
    if (file) this.#load();
  }

  #load() {
    let text;
    try { text = fs.readFileSync(this.file, "utf8"); } catch { return; }
    for (const line of text.split("\n")) {
      if (!line) continue;
      try { const { k, v } = JSON.parse(line); if (typeof k === "string" && typeof v === "string" && this.map.size < this.max) this.map.set(k, decode(v)); } catch { /* a torn last line */ }
    }
  }

  get(text) { return this.map.get(keyOf(text)); }

  put(text, vector) {
    const k = keyOf(text);
    if (this.map.has(k) || this.map.size >= this.max) return;
    this.map.set(k, vector);
    if (this.file) { try { fs.appendFileSync(this.file, JSON.stringify({ k, v: encode(vector) }) + "\n"); } catch (e) { this.log({ warmCacheWrite: e.code ?? "error" }); } }
  }

  enqueue(texts) {
    for (const t of texts) { const k = keyOf(t); if (!this.map.has(k) && !this.pending.has(k)) this.pending.set(k, t); }
    if (this.pending.size && !this.running && !this.stopped) { this.running = true; this.#loop(); }
  }

  async #loop() {
    while (this.pending.size && !this.stopped) {
      const group = [...this.pending.entries()].slice(0, this.groupSize);
      try {
        const vectors = await this.embed(group.map(([, t]) => t));
        group.forEach(([k, t], i) => { this.put(t, vectors[i]); this.pending.delete(k); });
        this.warmed += group.length;
      } catch (e) {
        this.errors++;
        this.log({ warmCacheError: String(e.message).slice(0, 100) });
        await new Promise((r) => { const t = setTimeout(r, this.retryMs); t.unref?.(); });
      }
    }
    this.running = false;
  }

  stop() { this.stopped = true; }
  stats() { return { cached: this.map.size, queued: this.pending.size, warmed: this.warmed, errors: this.errors }; }
}
