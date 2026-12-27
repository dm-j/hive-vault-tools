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
import { DEFAULT_MAP, currentMap, globOf, prefixOf } from "../vault-map.mjs";

const log = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: "search", ...o }));

// Transcripts, the inbox and the archive are not indexed; where they live comes from the roles map.
export const ignoreFor = (map) => [globOf(map, "live"), globOf(map, "transcripts"), globOf(map, "threads"), globOf(map, "inbox"), ".obsidian/**", globOf(map, "archive"), "**/original.*", "**/*.sync-conflict-*"];
export const DEFAULT_IGNORE = ignoreFor(DEFAULT_MAP);

/**
 * Transcripts are indexed on a debounce: a transcript file is copied into a mirror (same vault-relative path, mtime kept) only once it has not changed
 * for `quietMs` (default 5 minutes), and qmd's second collection, `transcripts`, indexes the mirror. So a conversation that is still being written is
 * never half-indexed, and a day file that keeps growing is re-indexed once per quiet spell, not on every append. The vault stays read-only; the mirror is
 * in the rebuildable state volume. A mirrored copy is replaced when its source changed AND has been quiet again, and removed when its source is gone.
 * Returns { copied, removed, waiting, kept }.
 */
export function syncStableTranscripts({ vaultRoot, mirror, rel = prefixOf(currentMap(), "transcripts"), quietMs = 300_000, now = Date.now() }) {
  const out = { copied: 0, removed: 0, waiting: 0, kept: 0 }, src = path.join(vaultRoot, rel), dst = path.join(mirror, rel), live = new Set();
  const walk = (dir) => { let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (e.isFile() && e.name.endsWith(".md")) visit(p); } };
  const visit = (p) => {
    const r = path.relative(src, p), d = path.join(dst, r); live.add(d);
    const st = fs.statSync(p);
    if (now - st.mtimeMs < quietMs) { out.waiting++; return; }                       // still moving: leave the old copy (if any) alone
    let cur = null; try { cur = fs.statSync(d); } catch { /* not mirrored yet */ }
    if (cur && cur.size === st.size && Math.abs(cur.mtimeMs - st.mtimeMs) < 1) { out.kept++; return; }
    fs.mkdirSync(path.dirname(d), { recursive: true });
    const tmp = d + ".part"; fs.copyFileSync(p, tmp); fs.utimesSync(tmp, st.atime, st.mtime); fs.renameSync(tmp, d); out.copied++;
  };
  walk(src);
  const sweep = (dir) => { let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(dir, e.name); if (e.isDirectory()) { sweep(p); try { fs.rmdirSync(p); } catch { /* not empty */ } } else if (!live.has(p)) { fs.rmSync(p, { force: true }); out.removed++; } } };
  sweep(dst);
  return out;
}

// qmd's index.yml: one collection covering the whole vault, with the noise ignored.
export function renderQmdConfig({ vaultRoot, spaceId, gatewayPort, ignore = ignoreFor(currentMap()), collection = "vault", transcriptMirror, liveMirror }) {
  return [
    "models:",
    `  embed: "http://127.0.0.1:${gatewayPort}/v1#${spaceId}"`,
    "collections:",
    `  ${collection}:`,
    `    path: ${vaultRoot}`,
    '    pattern: "**/*.md"',
    "    ignore:",
    ...ignore.map((g) => `      - "${g}"`),
    ...(liveMirror ? ["  live:", `    path: ${liveMirror}`, '    pattern: "**/*.md"'] : []),
    ...(transcriptMirror ? ["  transcripts:", `    path: ${transcriptMirror}`, '    pattern: "**/*.md"'] : []),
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
  // QMD_TRANSCRIPTS=1 (off by default): index transcripts after they have been quiet for QMD_TRANSCRIPT_QUIET_S (default 300) seconds.
  const withTranscripts = env.QMD_TRANSCRIPTS === "1", quietMs = Number(env.QMD_TRANSCRIPT_QUIET_S ?? 300) * 1000, mirror = path.join(env.QMD_TRANSCRIPT_MIRROR ?? "/cache/stable-transcripts");
  // Live (not yet digested) transcripts are always indexed, from their own mirror, after a quiet spell.
  const liveMirror = env.QMD_LIVE_MIRROR ?? "/cache/live-transcripts", liveQuietMs = Number(env.QMD_LIVE_QUIET_S ?? 300) * 1000;
  fs.mkdirSync(liveMirror, { recursive: true });
  const cfg = renderQmdConfig({ liveMirror, transcriptMirror: withTranscripts ? mirror : undefined, vaultRoot, spaceId, gatewayPort, ignore: env.QMD_IGNORE ? env.QMD_IGNORE.split(",") : ignoreFor(currentMap()) });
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
    try { const t = syncStableTranscripts({ vaultRoot, mirror: liveMirror, rel: prefixOf(currentMap(), "live"), quietMs: liveQuietMs }); if (t.copied || t.removed) log({ live: t }); } catch (err) { log({ liveSyncError: String(err.message).slice(0, 120) }); }
    if (withTranscripts) { try { const t = syncStableTranscripts({ vaultRoot, mirror, quietMs }); if (t.copied || t.removed) log({ transcripts: t }); } catch (err) { log({ transcriptSyncError: String(err.message).slice(0, 120) }); } }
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
