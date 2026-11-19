#!/usr/bin/env node
// Transcript sidecar daemon. Config: TRANSCRIPT_CONFIG (default /state/config.json), written by hive-infra, never by an agent.
// State and heartbeat live in the config's stateDir. Logs are one JSON line per pass that did something: counts only.
import fs from "node:fs";
import path from "node:path";
import { loadState, saveState, syncAll, targetOf, validateConfig } from "./sidecar.mjs";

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
const state = loadState(statePath, targetOf(cfg));
let stop = false;
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { stop = true; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

while (!stop) {
  const t = syncAll(cfg, state);
  try { saveState(statePath, state); } catch (e) { t.errors++; t.lastError = `state: ${e.code ?? "error"}`; }
  const beat = { ts: new Date().toISOString(), ...t };
  try { fs.writeFileSync(heartbeatPath, JSON.stringify(beat)); } catch { /* the health check will say so */ }
  if (t.appended || t.errors || t.skipped) process.stderr.write(JSON.stringify({ transcript: "pass", ...t }) + "\n");
  if (!t.more) await sleep(cfg.pollMs);
}
