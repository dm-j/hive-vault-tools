import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { RemoteEmbedder } from "../src/embed/remote.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tls-"));
const sh = (...a) => execFileSync("openssl", a, { stdio: "pipe" });

// A private CA and a server certificate for box.test (and 127.0.0.1), plus a second, unrelated CA.
function makeCa(name) {
  sh("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${tmp}/${name}.key`, "-out", `${tmp}/${name}.pem`, "-days", "2", "-subj", `/CN=${name}`);
}
function makeCert(ca, name, san) {
  sh("req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${tmp}/${name}.key`, "-out", `${tmp}/${name}.csr`, "-subj", `/CN=${name}`);
  fs.writeFileSync(`${tmp}/${name}.ext`, `subjectAltName=${san}\n`);
  sh("x509", "-req", "-in", `${tmp}/${name}.csr`, "-CA", `${tmp}/${ca}.pem`, "-CAkey", `${tmp}/${ca}.key`, "-CAcreateserial", "-out", `${tmp}/${name}.pem`, "-days", "2", "-extfile", `${tmp}/${name}.ext`);
}
makeCa("hiveca"); makeCa("otherca");
makeCert("hiveca", "box", "DNS:box.test,IP:127.0.0.1");

const reply = (req, res, seen) => {
  const c = [];
  req.on("data", (x) => c.push(x));
  req.on("end", () => {
    seen.push({ host: req.headers.host, auth: req.headers.authorization, url: req.url, body: JSON.parse(Buffer.concat(c).toString()) });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 2, 3] }] }));
  });
};
const listenSock = (srv, name) => new Promise((r) => { const p = `${tmp}/${name}.sock`; srv.listen(p, () => r(p)); });
const tlsOpts = () => ({ key: fs.readFileSync(`${tmp}/box.key`), cert: fs.readFileSync(`${tmp}/box.pem`) });

test("plain HTTP over a Unix socket: the URL host becomes the Host header; bearer key sent", async (t) => {
  const seen = [];
  const srv = http.createServer((q, s) => reply(q, s, seen));
  t.after(() => srv.close());
  const sock = await listenSock(srv, "plain");
  const r = new RemoteEmbedder({ url: "http://box.test:11434/v1", apiKey: "k1", model: "m", socketPath: sock });
  assert.deepEqual(await r.embed(["a"]), [[1, 2, 3]]);
  assert.equal(seen[0].host, "box.test:11434");
  assert.equal(seen[0].auth, "Bearer k1");
  assert.equal(seen[0].url, "/v1/embeddings");
  assert.equal(r.via, "socket");
});

test("HTTPS over a Unix socket with a private CA: handshake and verification happen in the client", async (t) => {
  const seen = [];
  const srv = https.createServer(tlsOpts(), (q, s) => reply(q, s, seen));
  t.after(() => srv.close());
  const sock = await listenSock(srv, "tls");
  const r = new RemoteEmbedder({ url: "https://box.test/v1", apiKey: "k2", model: "m", socketPath: sock, caFile: `${tmp}/hiveca.pem` });
  assert.deepEqual(await r.embed(["a"]), [[1, 2, 3]]);
  assert.equal(seen[0].auth, "Bearer k2");
  assert.equal(r.tls, true);
});

test("TLS failures are refused BEFORE any request is sent, so the API key never reaches an unverified peer", async (t) => {
  const seen = [];
  const srv = https.createServer(tlsOpts(), (q, s) => reply(q, s, seen));
  t.after(() => srv.close());
  const sock = await listenSock(srv, "tls2");
  // 1. the CA is not trusted (no caFile, certificate is signed by our private CA)
  const a = await new RemoteEmbedder({ url: "https://box.test/v1", apiKey: "secret-key", model: "m", socketPath: sock }).embed(["a"]).catch((e) => e);
  assert.match(a.message, /TLS verification failed/);
  assert.equal(a.retryable, false);
  // 2. a different CA is configured
  const b = await new RemoteEmbedder({ url: "https://box.test/v1", apiKey: "secret-key", model: "m", socketPath: sock, caFile: `${tmp}/otherca.pem` }).embed(["a"]).catch((e) => e);
  assert.match(b.message, /TLS verification failed/);
  // 3. right CA, wrong hostname
  const c = await new RemoteEmbedder({ url: "https://other.test/v1", apiKey: "secret-key", model: "m", socketPath: sock, caFile: `${tmp}/hiveca.pem` }).embed(["a"]).catch((e) => e);
  assert.match(c.message, /TLS verification failed/);
  for (const e of [a, b, c]) assert.doesNotMatch(e.message, /secret-key/);
  assert.equal(seen.length, 0, "no request, and therefore no key, reached the server");
});

test("direct HTTPS with a private CA (no tunnel) also works, and an http server answering an https client is an error", async (t) => {
  const seen = [];
  const srv = https.createServer(tlsOpts(), (q, s) => reply(q, s, seen));
  t.after(() => srv.close());
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `https://127.0.0.1:${srv.address().port}/v1`;
  assert.deepEqual(await new RemoteEmbedder({ url, model: "m", caFile: `${tmp}/hiveca.pem` }).embed(["a"]), [[1, 2, 3]]);
  assert.equal(seen[0].auth, undefined, "no key configured, none sent");
  const plain = http.createServer((q, s) => reply(q, s, seen));
  t.after(() => plain.close());
  await new Promise((r) => plain.listen(0, "127.0.0.1", r));
  await assert.rejects(new RemoteEmbedder({ url: `https://127.0.0.1:${plain.address().port}/v1`, model: "m", caFile: `${tmp}/hiveca.pem` }).embed(["a"]), /network error|TLS/);
});

test("a dead socket is a retryable network error (so the breaker handles it)", async () => {
  const err = await new RemoteEmbedder({ url: "http://box.test/v1", model: "m", socketPath: `${tmp}/nothing-here.sock` }).embed(["a"]).catch((e) => e);
  assert.match(err.message, /network error: (ENOENT|ECONNREFUSED)/);
  assert.equal(err.retryable, true);
});
