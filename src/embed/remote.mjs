// OpenAI-compatible /embeddings client for the off-box embedder.
// Transport: a TCP/TLS connection, or a Unix socket that a host-side forwarder relays to the box. With a socket
// and an https URL the TLS handshake happens HERE, so the certificate and hostname are verified before the API key
// is sent, and the forwarder only ever sees encrypted bytes. One attempt per call; redirects are errors.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";

export class RemoteError extends Error {
  constructor(message, { status, retryable = true } = {}) { super(message); this.status = status; this.retryable = retryable; }
}

const MAX_RESPONSE = 8 * 1024 * 1024;
const TLS_CODES = /^(ERR_TLS_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERT_|HOSTNAME_MISMATCH)/;

export class RemoteEmbedder {
  #apiKey;
  constructor({ url, apiKey, model, timeoutMs = 8000, dimensions, socketPath, caFile }) {
    if (!/^https?:\/\//.test(url ?? "")) throw new Error("EMBED_REMOTE_URL must be an http(s) URL");
    const u = new URL(url);
    if (u.username || u.password || u.search) throw new Error("EMBED_REMOTE_URL must not contain credentials or a query string");
    this.u = u;
    this.tls = u.protocol === "https:";
    this.basePath = u.pathname.replace(/\/+$/, "");
    this.host = u.host;                          // safe to show in health output
    this.via = socketPath ? "socket" : "direct";
    this.model = model; this.timeoutMs = timeoutMs; this.dimensions = dimensions; this.socketPath = socketPath;
    this.ca = caFile ? fs.readFileSync(caFile) : undefined;
    this.#apiKey = apiKey || null;
  }

  #request(bodyStr, timeoutMs, background = false) {
    const headers = { "content-type": "application/json", "content-length": Buffer.byteLength(bodyStr), host: this.u.host };
    if (background) headers["x-embed-priority"] = "background";
    if (this.#apiKey) headers.authorization = `Bearer ${this.#apiKey}`;
    const opts = { method: "POST", path: `${this.basePath}/embeddings`, headers, signal: AbortSignal.timeout(timeoutMs), agent: false };
    let mod = this.tls ? https : http;
    if (this.socketPath) {
      if (this.tls) {
        // A custom agent is the supported way to supply the connection (createConnection is ignored with agent:false).
        const agent = new https.Agent({ keepAlive: false });
        agent.createConnection = () => tls.connect({ socket: net.connect(this.socketPath), servername: this.u.hostname, ca: this.ca });
        opts.agent = agent;
      } else opts.socketPath = this.socketPath;
    } else {
      opts.hostname = this.u.hostname; opts.port = this.u.port || (this.tls ? 443 : 80);
      if (this.tls && this.ca) opts.ca = this.ca;
    }
    return new Promise((resolve, reject) => {
      const req = mod.request(opts, (res) => {
        const chunks = []; let size = 0;
        res.on("data", (c) => { size += c.length; if (size > MAX_RESPONSE) { req.destroy(new Error("response too large")); } else if (res.statusCode >= 200 && res.statusCode < 300) chunks.push(c); });
        res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end(bodyStr);
    });
  }

  async embed(inputs, { timeoutMs = this.timeoutMs, background = false } = {}) {
    const body = { model: this.model, input: inputs, encoding_format: "float" };
    if (this.dimensions) body.dimensions = this.dimensions;
    let res;
    try {
      res = await this.#request(JSON.stringify(body), timeoutMs, background);
    } catch (e) {
      const code = e.code ?? e.cause?.code;
      if (e.name === "TimeoutError" || e.name === "AbortError" || e.cause?.name === "TimeoutError") throw new RemoteError(`timeout after ${timeoutMs} ms`);
      if (code && TLS_CODES.test(code)) throw new RemoteError(`TLS verification failed: ${code}`, { retryable: false });
      throw new RemoteError(`network error: ${code ?? String(e.message).slice(0, 80)}`);
    }
    if (res.status < 200 || res.status >= 300)
      throw new RemoteError(`remote answered HTTP ${res.status}`, { status: res.status, retryable: res.status >= 500 || res.status === 429 || res.status === 408 });
    let j;
    try { j = JSON.parse(res.text); } catch { throw new RemoteError("remote answered with invalid JSON"); }
    const data = j?.data;
    if (!Array.isArray(data) || data.length !== inputs.length) throw new RemoteError("remote returned the wrong number of vectors");
    const out = new Array(inputs.length);
    let dims = null;
    for (const d of data) {
      const i = d?.index;
      if (!Number.isInteger(i) || i < 0 || i >= inputs.length || out[i]) throw new RemoteError("remote returned bad or duplicate indexes");
      const v = d.embedding;
      if (!Array.isArray(v) || v.length === 0 || !v.every((x) => Number.isFinite(x))) throw new RemoteError("remote returned a non-numeric vector");
      if (dims === null) dims = v.length; else if (v.length !== dims) throw new RemoteError("remote returned mixed dimensions");
      if (!v.some((x) => x !== 0)) throw new RemoteError("remote returned a zero vector");
      out[i] = v;
    }
    return out;
  }
}
