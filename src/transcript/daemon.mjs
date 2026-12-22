#!/usr/bin/env node
// Transcript sidecar daemon. Config: TRANSCRIPT_CONFIG (default /state/config.json), written by hive-infra, never by an agent.
// State and heartbeat live in the config's stateDir. Logs are one JSON line per pass that did something: counts only.
import fs from "node:fs";
import path from "node:path";
import { loadState, reloadConfig, saveState, syncAll, targetOf, validateConfig } from "./sidecar.mjs";

const configPath = process.env.TRANSCRIPT_CONFIG ?? "/state/config.json";
let cfg;
try {
  cfg = validateConfig(JSON.parse(fs.readFileSync(configPath, "utf8")));
} catch (e) {
  process.stderr.write(`transcript: bad config ${configPath}: ${e.message}\n`);
  process.exit(2);
}
const statePath = path.join(cfg.stateDir, "state.json");
const heartbeatPath = path.join(cfg.stateDir, "heartbeat.json");
let state = loadState(statePath, targetOf(cfg));
let seen = { cfg, mtimeMs: fs.statSync(configPath).mtimeMs };
let stop = false;
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { stop = true; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

while (!stop) {
  // The config is re-read when the file changes (an apply declared a new agent or conversation): no restart is needed. A bad new file is
  // reported and the working one kept. A changed target (writers, directory) starts the cursors over, as at start-up; the producer is idempotent.
  const r = reloadConfig(configPath, seen);
  if (r.error) process.stderr.write(JSON.stringify({ transcript: "config-ignored", reason: r.error }) + "\n");
  if (r.changed) {
    cfg = r.cfg;
    state = loadState(statePath, targetOf(cfg));
    process.stderr.write(JSON.stringify({ transcript: "config-reloaded", groups: cfg.groups.length, conversations: cfg.conversations.length }) + "\n");
  }
  seen = r;
  const t = syncAll(cfg, state);
  try { saveState(statePath, state); } catch (e) { t.errors++; t.lastError = `state: ${e.code ?? "error"}`; }
  const beat = { ts: new Date().toISOString(), ...t };
  try { fs.writeFileSync(heartbeatPath, JSON.stringify(beat)); } catch { /* the health check will say so */ }
  if (t.appended || t.errors || t.skipped) process.stderr.write(JSON.stringify({ transcript: "pass", ...t }) + "\n");
  if (!t.more) await sleep(cfg.pollMs);
}
