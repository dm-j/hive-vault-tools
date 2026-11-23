#!/usr/bin/env node
// Usage:
//   VAULT_ROOT=/vault node src/cli.mjs brief  < request.json   (request: {turns, briefings, hint})
//   VAULT_ROOT=/vault node src/cli.mjs read '[[Note#^block]]'
//   VAULT_ROOT=/vault node src/cli.mjs search "words"
//   VAULT_ROOT=/vault INSTANCE=<writer-id> node src/cli.mjs append  < message.json   (transcript producer; no model)
//   VAULT_ROOT=/vault GIT_DIR=/state/git node src/cli.mjs init
//   VAULT_ROOT=/vault GIT_DIR=/state/git node src/cli.mjs ingest /vault/00-Inbox/<writer>/<file>
//   VAULT_ROOT=/vault GIT_DIR=/state/git node src/cli.mjs sweep   (ingest every stable Inbox file, one at a time)
//   VAULT_ROOT=/vault GIT_DIR=/state/git node src/cli.mjs move FROM TO [--apply] [--stub]   wikilink-aware move/rename (dry run unless --apply)
//   VAULT_ROOT=/vault GIT_DIR=/state/git node src/cli.mjs names [--apply]   what the nightly name hygiene would change (em/en dashes, case)
//   VAULT_ROOT=/vault node src/cli.mjs blind [--limit N]   wikilinks whose target does not exist, grouped and classified
import fs from "node:fs";
import { Vault } from "./vault.mjs";

const [cmd, ...args] = process.argv.slice(2);
const root = process.env.VAULT_ROOT ?? "/vault";
const out = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");

if (cmd === "read") {
  out(new Vault(root).readLink(args[0] ?? ""));
} else if (cmd === "search") {
  out(new Vault(root).search(args.join(" ")));
} else if (cmd === "brief") {
  const { runBriefing } = await import("./briefing/brief.mjs");
  const request = JSON.parse(fs.readFileSync(0, "utf8"));
  const r = await runBriefing(request, { vaultRoot: root });
  process.stderr.write(JSON.stringify({ ok: r.ok, toolCalls: r.toolCalls, submits: r.submits, ms: r.ms, model: r.model }) + "\n");
  out(r);
  process.exit(r.ok ? 0 : 2);
} else if (cmd === "append") {
  // stdin: one JSON message, an array, or JSON lines: {instance?, from, to?, ts, subject?, body}. INSTANCE env is the default writer id.
  const { appendMessage } = await import("./transcript.mjs");
  const raw = fs.readFileSync(0, "utf8").trim();
  let msgs;
  try { const j = JSON.parse(raw); msgs = Array.isArray(j) ? j : [j]; } catch { msgs = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l)); }
  const results = msgs.map((m) => { try { return appendMessage(root, { instance: process.env.INSTANCE, ...m }); } catch (e) { return { status: "error", error: e.message }; } });
  out(results);
  process.exit(results.some((r) => r.status === "error") ? 2 : 0);
} else if (cmd === "init" || cmd === "ingest" || cmd === "sweep") {
  const { initVault, ingestFile, sweepInbox, repairOrphans } = await import("./manager/manager.mjs");
  const { compileOriginal } = await import("./manager/compile.mjs");
  const gitDir = process.env.GIT_DIR ?? "/state/git";
  const model = process.env.MANAGER_MODEL ?? "role/cheap-worker";
  const routerUrl = process.env.ROUTER_URL ?? "http://prefixrouter:8787";
  const captured = (process.env.CAPTURED_WRITERS ?? "").split(",").filter(Boolean);
  if (cmd === "init") { out({ commit: initVault(root, gitDir) }); process.exit(0); }
  const files = cmd === "ingest" ? [args[0]] : sweepInbox(root);
  const results = [];
  repairOrphans(root);
  for (const f of files) {
    const r = await ingestFile(root, f, {
      gitDir, capturedWriters: captured,
      compile: (ctx) => compileOriginal({ ...ctx, model, routerUrl }),
    }).catch((e) => ({ status: "error", error: e.message }));
    // metadata only: never log content
    process.stderr.write(JSON.stringify({ status: r.status, dir: r.dir, pages: r.pages?.length, toolCalls: r.toolCalls, ms: r.ms }) + "\n");
    results.push(r);
  }
  out(results);
  process.exit(results.some((r) => r.status === "error" || r.status === "compile-failed") ? 2 : 0);
} else if (cmd === "move") {
  const { moveNote } = await import("./manager/move.mjs");
  const [from, to] = args.filter((a) => !a.startsWith("--"));
  const r = moveNote({ vaultRoot: root, gitDir: process.env.GIT_DIR, from, to, apply: args.includes("--apply"), stub: args.includes("--stub") });
  out(r);
  process.exit(r.ok ? 0 : 2);
} else if (cmd === "names") {
  const { fixNames, planNameFixes } = await import("./manager/move.mjs");
  const apply = args.includes("--apply");
  out(apply ? fixNames({ vaultRoot: root, gitDir: process.env.GIT_DIR, write: true }) : planNameFixes(fs.realpathSync(root)));
} else if (cmd === "blind") {
  const { findBlindLinks } = await import("./manager/move.mjs");
  const i = args.indexOf("--limit");
  out(findBlindLinks(fs.realpathSync(root), { limit: i >= 0 ? Number(args[i + 1]) : 50 }));
} else {
  process.stderr.write("usage: cli.mjs brief|read <wikilink>|search <words>|append|init|ingest <file>|sweep|move <from> <to>|names|blind\n");
  process.exit(64);
}
