#!/usr/bin/env node
// Reference OpenAI-compatible embeddings server backed by a local GGUF (node-llama-cpp), for the capable box
// when it has Node but not Ollama/vLLM/TEI, and as the "remote" in tests. Optional bearer key via EMBED_SERVER_KEY.
import http from "node:http";
import { LocalEmbedder } from "./local.mjs";

const emb = new LocalEmbedder({ modelPath: process.env.EMBED_LOCAL_MODEL_PATH, initialMsPerInput: 100 });
const key = process.env.EMBED_SERVER_KEY;
const name = process.env.EMBED_SERVER_MODEL ?? "embeddinggemma-300m";
http.createServer(async (req, res) => {
  if (key && req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401); return res.end("{}"); }
  if (req.method !== "POST" || !req.url.endsWith("/embeddings")) { res.writeHead(404); return res.end("{}"); }
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const input = typeof body.input === "string" ? [body.input] : body.input;
  const vectors = await emb.embed(input);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ object: "list", model: body.model ?? name, data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })) }));
}).listen(Number(process.env.EMBED_PORT ?? 8192), "0.0.0.0", () => console.log("reference embedding server listening"));
