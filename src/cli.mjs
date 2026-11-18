#!/usr/bin/env node
// Usage:
//   VAULT_ROOT=/vault node src/cli.mjs brief  < request.json   (request: {turns, briefings, hint})
//   VAULT_ROOT=/vault node src/cli.mjs read '[[Note#^block]]'
//   VAULT_ROOT=/vault node src/cli.mjs search "words"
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
} else {
  process.stderr.write("usage: cli.mjs brief|read <wikilink>|search <words>\n");
  process.exit(64);
}
