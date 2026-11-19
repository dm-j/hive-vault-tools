#!/usr/bin/env node
// The search service: one container, three jobs.
//   1. the embedding gateway (in-process): off-box embeddings with CPU fallback
//   2. the qmd HTTP server (child process): BM25 + vector search over the vault
//   3. an update + embed loop (child processes): keeps the index in step with the vault
// The vault is mounted read-only; the index and config live in a state volume and are rebuildable.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { startGateway } from "../embed/start.mjs";
import { DEFAULT_MAP, currentMap, globOf } from "../vault-map.mjs";

const log = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: "search", ...o }));

// Transcripts, the inbox and the archive are not indexed; where they live comes from the roles map.
export const ignoreFor = (map) => [globOf(map, "transcripts"), globOf(map, "inbox"), ".obsidian/**", globOf(map, "archive"), "**/original.*", "**/*.sync-conflict-*"];
export const DEFAULT_IGNORE = ignoreFor(DEFAULT_MAP);

// qmd's index.yml: one collection covering the whole vault, with the noise ignored.
export function renderQmdConfig({ vaultRoot, spaceId, gatewayPort, ignore = ignoreFor(currentMap()), collection = "vault" }) {
  return [
    "models:",
    `  embed: "http://127.0.0.1:${gatewayPort}/v1#${spaceId}"`,
    "collections:",
    `  ${collection}:`,
    `    path: ${vaultRoot}`,
    '    pattern: "**/*.md"',
    "    ignore:",
    ...ignore.map((g) => `      - "${g}"`),
    "",
  ].join("\n");
}

function run(args, env) {
  return new Promise((resolve) => {
    const p = spawn("qmd", args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
    p.on("close", (code) => resolve({ code, out }));
    p.on("error", (e) => resolve({ code: -1, out: String(e.message) }));
  });
}

/** Seconds-to-ms delay before the next cycle: the normal interval, doubling per consecutive embed failure up to 15 minutes. */
export function nextDelayMs(intervalMs, embedFailures) {
  return Math.min(intervalMs * 2 ** Math.min(embedFailures, 10), 15 * 60 * 1000);
}

export async function main(env = process.env) {
  const vaultRoot = env.VAULT_ROOT ?? "/vault";
  const index = env.QMD_INDEX ?? "vault";
  const port = Number(env.QMD_PORT ?? 8181);
  const interval = Number(env.UPDATE_INTERVAL_S ?? 30) * 1000;
  const gatewayPort = Number(env.EMBED_PORT ?? 8191);
  const { server: gwServer, spaceId } = startGateway({ ...env, EMBED_HOST: "127.0.0.1" }, { log });

  const cfgDir = path.join(env.XDG_CONFIG_HOME ?? "/config", "qmd");
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfg = renderQmdConfig({ vaultRoot, spaceId, gatewayPort, ignore: env.QMD_IGNORE ? env.QMD_IGNORE.split(",") : ignoreFor(currentMap()) });
  const cfgPath = path.join(cfgDir, `${index}.yml`);
  if (!fs.existsSync(cfgPath) || fs.readFileSync(cfgPath, "utf8") !== cfg) fs.writeFileSync(cfgPath, cfg);

  const qenv = { ...process.env, ...env, QMD_ALLOWED_HOSTS: env.QMD_ALLOWED_HOSTS ?? `qmd:${port},search:${port}` };
  const daemon = spawn("qmd", ["--index", index, "mcp", "--http", "--host", "0.0.0.0", "--port", String(port)], { env: qenv, stdio: ["ignore", "inherit", "inherit"] });
  daemon.on("exit", (code) => { log({ daemonExit: code }); process.exit(code ?? 1); });

  let stopping = false;
  const stop = () => { stopping = true; daemon.kill("SIGTERM"); gwServer.close(); setTimeout(() => process.exit(0), 6000).unref(); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);

  // update + embed loop: cheap when nothing changed (qmd hashes content), serialized with itself
  const cycle = async () => {
    const u = await run(["--index", index, "update"], qenv);
    const changed = /Indexed: (\d+) new, (\d+) updated, \d+ unchanged, (\d+) removed/.exec(u.out);
    const e = await run(["--index", index, "embed"], qenv);
    const emb = /Embedded (\d+) chunks from (\d+) documents/.exec(e.out);
    log({ cycle: true, updateOk: u.code === 0, embedOk: e.code === 0, new: changed?.[1], updated: changed?.[2], removed: changed?.[3], embeddedChunks: emb ? Number(emb[1]) : 0 });
    return e.code === 0;
  };
  let embedFailures = 0;
  const loop = async () => {
    while (!stopping) {
      try { embedFailures = (await cycle()) ? 0 : embedFailures + 1; } catch (err) { embedFailures++; log({ cycleError: String(err.message).slice(0, 120) }); }
      if (embedFailures > 0) log({ embedFailing: true, consecutive: embedFailures, nextInMs: nextDelayMs(interval, embedFailures) });
      await new Promise((r) => setTimeout(r, nextDelayMs(interval, embedFailures)));
    }
  };
  loop();
}

if (import.meta.url === `file://${process.argv[1]}`) main();
