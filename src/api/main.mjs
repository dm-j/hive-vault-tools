#!/usr/bin/env node
// The Seeker service: read-only access to the vault, a model through the router, search through qmd.
import fs from "node:fs";
import { createApi } from "./server.mjs";
import { Vault } from "../vault.mjs";
import { currentMap, prefixOf } from "../vault-map.mjs";
import { QmdSearch } from "../search/qmd.mjs";
import { runBriefing, runAsk } from "../briefing/brief.mjs";

const env = process.env;
const vault = new Vault(env.VAULT_ROOT ?? "/vault");
const scan = { stats: { qmd: 0, fallback: 0 }, async search(q, o) { this.stats.fallback++; return vault.search(q, { ...o, exclude: [prefixOf(currentMap(), "transcripts")] }).map((x) => ({ ...x, via: "scan" })); } };
const searcher = env.QMD_URL ? new QmdSearch({ url: env.QMD_URL, vault, collections: (env.QMD_COLLECTIONS ?? "vault,live").split(",") }) : scan;
const sock = env.API_SOCKET ?? "/api/seeker.sock";
const api = createApi({ vault, searcher, defaultAskAs: env.ASK_AS_DEFAULT?.trim() || null, ask: (req, o) => runAsk(req, { ...o, vaultRoot: vault.root, model: env.BRIEFER_MODEL, qmdUrl: undefined }), maxConcurrent: Number(env.API_MAX_CONCURRENT ?? 2), brief: (req, o) => runBriefing(req, { ...o, vaultRoot: vault.root, model: env.BRIEFER_MODEL, qmdUrl: undefined }) });
try { fs.unlinkSync(sock); } catch {}
api.listen(sock, () => { fs.chmodSync(sock, 0o600); console.log(JSON.stringify({ t: new Date().toISOString(), svc: "seeker", listening: sock, search: env.QMD_URL ? "qmd" : "scan" })); });
const stop = () => { api.close(); setTimeout(() => process.exit(0), 3000).unref(); };
process.on("SIGTERM", stop); process.on("SIGINT", stop);
