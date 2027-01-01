#!/usr/bin/env node
// Usage:
//   VAULT_ROOT=/vault node src/cli.mjs brief  < request.json   (request: {turns, briefings, hint})
//   VAULT_ROOT=/vault node src/cli.mjs ask "question" [--ask-as "David's wife"] [--detail bullets|medium|high]   cited answer from the vault (perspective only; never limits what is searched)
//   DIGEST_WRITERS=w1,w2 [DIGEST_ZONE=America/Chicago] node src/cli.mjs digest due|now|full|claim|run|compare   daily digests of THIS host's writers only (run/compare: --writer W --date D [--variant V | --variants a,b] [--out FILE|DIR]; writes nothing into the vault)
//   VAULT_ROOT=/vault [ENTITY_RECORDS_STATE=/state/entity-records.json] node src/cli.mjs entity-records due|run [--limit N]|move --to NAME c-...   entity pages from the daily digests (run WRITES; the designated manager's copy only; DIGEST_ENTITIES=1 makes `digest` write those lines)
//   VAULT_ROOT=/vault node src/cli.mjs read '[[Note#^block]]'
//   VAULT_ROOT=/vault node src/cli.mjs search "words"
//   VAULT_ROOT=/vault INSTANCE=<writer-id> node src/cli.mjs append  < message.json   (transcript producer; no model)
//   VAULT_ROOT=/vault GIT_DIR=/state/git node src/cli.mjs init
//   VAULT_ROOT=/vault GIT_DIR=/state/git node src/cli.mjs ingest /vault/00-Inbox/<writer>/<file>
//   VAULT_ROOT=/vault GIT_DIR=/state/git node src/cli.mjs sweep   (ingest every stable Inbox file, one at a time)
//   VAULT_ROOT=/vault GIT_DIR=/state/git node src/cli.mjs move FROM TO [--apply] [--stub]   wikilink-aware move/rename (dry run unless --apply)
//   VAULT_ROOT=/vault GIT_DIR=/state/git node src/cli.mjs names [--apply]   what the nightly name hygiene would change (em/en dashes, case)
//   VAULT_ROOT=/vault [FACT_STATE=/state/fact-lint.json] node src/cli.mjs facts lint [--all]   deterministic fact lint; only changed facts and neighbours unless --all
//   VAULT_ROOT=/vault node src/cli.mjs facts search "words" [--about X] [--tag T] [--as-of YYYY-MM-DD] [--history oldest] [--all-status]
//   VAULT_ROOT=/vault node src/cli.mjs facts candidates   pairs of ACTIVE facts a model should compare for conflicts
//   VAULT_ROOT=/vault [JUDGE_STATE=/state/judge.json] node src/cli.mjs judge [--write]   model compares close pairs of active facts; conflicts become Registry questions
//   VAULT_ROOT=/vault [ENTITY_STATE=/state/entities.json] node src/cli.mjs entities plan|refresh [--write]|run [--write]   entity pages from facts; run asks the model to classify new names
//   VAULT_ROOT=/vault node src/cli.mjs backlinks <note> [--limit N]   who links to a note (bare, suffix, relative, alias, frontmatter), with line and context
//   VAULT_ROOT=/vault node src/cli.mjs blind [--limit N]   wikilinks whose target does not exist, grouped and classified
import fs from "node:fs";
import path from "node:path";
import { Vault } from "./vault.mjs";

const [cmd, ...args] = process.argv.slice(2);
const root = process.env.VAULT_ROOT ?? "/vault";
const out = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n");

if (cmd === "read") {
  out(new Vault(root).readLink(args[0] ?? ""));
} else if (cmd === "search") {
  out(new Vault(root).search(args.join(" ")));
} else if (cmd === "digest") {
  const D = await import("./digest.mjs");
  const [sub] = args, rr = fs.realpathSync(root), opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const writers = (process.env.DIGEST_WRITERS ?? "").split(",").filter(Boolean);
  const prefix = process.env.DIGEST_PREFIX ?? "";
  if (!writers.length && !prefix) { process.stderr.write("DIGEST_WRITERS (the writer ids of the agents on THIS host) or DIGEST_PREFIX (this host and tenant, e.g. hive-maple) is required: a host digests only its own\n"); process.exit(64); }
  const { days, foreign, unclaimed } = D.writerDays(rr, writers, { prefix });
  const model = process.env.DIGEST_MODEL || (process.env.MANAGER_MODEL ?? "role/cheap-worker"), routerUrl = process.env.ROUTER_URL ?? "http://prefixrouter:8787";   // DIGEST_MODEL may be a chain: "a=>b"
  if (sub === "due") {
    let ledger = {}; try { ledger = JSON.parse(fs.readFileSync(process.env.DIGEST_STATE ?? "/nonexistent", "utf8")); } catch { /* none */ }
    out({ writers, prefix, foreignWritersIgnored: foreign, unclaimedDays: unclaimed.length, due: D.dueDays(rr, days, ledger, { today: opt("--today") ?? D.todayIn(process.env.DIGEST_ZONE ?? "UTC") }).map((d) => ({ date: d.date, writer: d.writer, files: d.files.length })) });
  } else if (sub === "run" || sub === "compare") {
    const writer = opt("--writer") ?? writers[0] ?? days[0]?.writer, date = opt("--date");
    const own = [...new Set(days.map((d) => d.writer))];
    if (!own.includes(writer)) { process.stderr.write(`${writer} is not one of this host's writers with a transcript (${own.join(", ") || "none"})\n`); process.exit(64); }
    const day = days.find((d) => d.writer === writer && d.date === date);
    if (!day) { process.stderr.write(`no transcript for ${writer} on ${date}\n`); process.exit(66); }
    const variants = sub === "run" ? [opt("--variant") ?? D.DEFAULT_VARIANT] : (opt("--variants") ?? D.listVariants().join(",")).split(",");
    const to = opt("--out"), results = [];
    if (sub === "compare" && to) fs.mkdirSync(to, { recursive: true });
    for (const variant of variants) {
      const t0 = Date.now(), r = await D.runDigest({ root: rr, day, variant, model, routerUrl, entities: process.env.DIGEST_ENTITIES === "1", maxChars: opt("--chunk") ? Number(opt("--chunk")) : undefined });
      const file = r.markdown && to ? (sub === "compare" ? path.join(to, `${variant}.md`) : to) : null;
      if (file) fs.writeFileSync(file, r.markdown);
      results.push({ variant, ok: r.ok, ...r.stats, chunks: r.chunks, calls: r.calls, ms: Date.now() - t0, rejections: r.rejections?.length, error: r.error, out: file });
      if (sub === "run" && !to && r.markdown) process.stdout.write(r.markdown + "\n");
    }
    out(results);
  } else if (sub === "now") {
    // The nightly pass, once, by hand: WRITES the digests into the vault (due|run|compare do not). The same code as the manager's nightly job, so a
    // digest made here is the one the nightly job would have made. DIGEST_STATE is the ledger file (kept between runs; the manager's own is
    // <vault>/.git-hive/digest.json: point at it only when the manager is stopped). Optional: --today YYYY-MM-DD (default: today in DIGEST_ZONE).
    let ledger = {}; const stateFile = process.env.DIGEST_STATE;
    if (stateFile) { try { ledger = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { /* none yet */ } }
    const today = opt("--today") ?? D.todayIn(process.env.DIGEST_ZONE ?? "UTC");
    const failLog = process.env.DIGEST_FAILURES ?? (stateFile ? path.join(path.dirname(stateFile), "digest-failures.jsonl") : undefined);
    const r = await D.runNightly({ root: rr, writers, prefix, ledger, today, variant: opt("--variant") ?? D.DEFAULT_VARIANT, model, routerUrl, failLog, entities: process.env.DIGEST_ENTITIES === "1" });
    if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(ledger));
    out({ today, ...r });
    if (r.blocked) { process.stderr.write(r.blocked + "\n"); process.exit(78); }
    if (r.failed) process.exit(1);
  } else if (sub === "claim") {
    // Mark every transcript folder of these writers, present on this machine now, as digested HERE (claim.mjs). Run on ONE machine per writer.
    const r = D.claimAll(rr, writers, { prefix });
    out(r);
    if (r.blocked) { process.stderr.write(r.blocked + "\n"); process.exit(78); }
  } else if (sub === "full") {
    // Backfill: every level, one day at a time, oldest first (src/digest-full.mjs). WRITES into the vault. Stop the nightly digester first.
    // Stops at the first failure; run it again to carry on. Optional: --today YYYY-MM-DD. DIGEST_STATE is saved after every day.
    const { runFull } = await import("./digest-full.mjs");
    let ledger = {}; const stateFile = process.env.DIGEST_STATE;
    if (stateFile) { try { ledger = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { /* none yet */ } }
    const today = opt("--today") ?? D.todayIn(process.env.DIGEST_ZONE ?? "UTC");
    const failLog = process.env.DIGEST_FAILURES ?? (stateFile ? path.join(path.dirname(stateFile), "digest-failures.jsonl") : undefined);
    const onDay = ({ date, n, of, ok }) => {
      if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(ledger));
      process.stderr.write(`${date} (${n}/${of}) ${ok ? "done" : "FAILED"}\n`);
    };
    // ENTITY_RECORDS_STATE: also keep the entity pages, day by day, as part of the backfill (the designated manager's copy only).
    let records = null; const recordsFile = process.env.ENTITY_RECORDS_STATE;
    if (recordsFile && process.env.DIGEST_ENTITIES === "1") {
      let done = {}; try { done = JSON.parse(fs.readFileSync(recordsFile, "utf8")); } catch { /* none yet */ }
      records = { done, save: (d) => fs.writeFileSync(recordsFile, JSON.stringify(d)), ...(process.env.ENTITY_PAGE_LINES ? { pageLines: Number(process.env.ENTITY_PAGE_LINES) } : {}) };
    }
    const r = await runFull({ root: rr, writers, prefix, ledger, today, model, routerUrl, failLog, onDay, entities: process.env.DIGEST_ENTITIES === "1", records });
    out({ today, ...r });
    if (r.blocked) { process.stderr.write(r.blocked + "\n"); process.exit(78); }
    if (r.stoppedAt) process.exit(1);
  } else if (sub === "failures") {
    // The failure history the nightly job and `now` keep (one line per failed attempt). --hours N (default 24). Prints a list, newest last.
    const file = process.env.DIGEST_FAILURES ?? (process.env.DIGEST_STATE ? path.join(path.dirname(process.env.DIGEST_STATE), "digest-failures.jsonl") : "/nonexistent");
    const rows = D.recentFailures(file, Number(opt("--hours") ?? 24) * 3600e3);
    out({ file, hours: Number(opt("--hours") ?? 24), count: rows.length, final: rows.filter((r) => r.final).length, failures: rows });
  } else { process.stderr.write("usage: cli.mjs digest due|run|compare|now|full|claim|failures\n"); process.exit(64); }
} else if (cmd === "entity-records") {
  const R = await import("./entity-records.mjs"), D = await import("./digest.mjs");
  const [sub] = args, opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const stateFile = process.env.ENTITY_RECORDS_STATE, today = D.todayIn(process.env.DIGEST_ZONE ?? "UTC"), rr = fs.realpathSync(root);
  let done = {}; if (stateFile) { try { done = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { /* none yet */ } }
  if (sub === "due") out(R.pendingMentions(rr, done, { today }).map((g) => ({ date: g.date, name: g.name, kind: g.kind })));
  else if (sub === "run") {
    if (!stateFile) { process.stderr.write("ENTITY_RECORDS_STATE is required: without it the next run would add the same lines again\n"); process.exit(64); }
    const r = await R.runRecords({ root: rr, done, today, model: process.env.DIGEST_MODEL || process.env.MODEL || "role/cheap-worker", routerUrl: process.env.ROUTER_URL ?? "http://prefixrouter:8787", limit: Number(opt("--limit") ?? 200), save: (d) => fs.writeFileSync(stateFile, JSON.stringify(d)) });
    out(r); if (r.failed) process.exit(1);
  } else if (sub === "move") {
    // Move claims to another page (the same as cutting and pasting them in Obsidian, then running). --to NAME [--kind People] c-... c-...
    const C = await import("./claims.mjs"), to = opt("--to"), ids = args.filter((a) => /^c-[0-9a-f]{10}$/.test(a));
    if (!to || !ids.length) { process.stderr.write("usage: cli.mjs entity-records move --to NAME [--kind People] c-...\n"); process.exit(64); }
    const r = C.moveClaims(rr, ids, to, { kind: opt("--kind") ?? "People", done });
    if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(done));
    out(r);
  } else { process.stderr.write("usage: cli.mjs entity-records due|run [--limit N]|move\n"); process.exit(64); }
} else if (cmd === "wiki") {
  // This instance's inbox, and conflict copies in the wiki. tick: one pass; watch: a pass every WIKI_POLL_SEC (60) until stopped.
  const W = await import("./wiki-inbox.mjs"), D = await import("./digest.mjs");
  const [sub] = args, me = process.env.INSTANCE_ID ?? "", stateFile = process.env.WIKI_STATE;
  if (!["tick", "watch"].includes(sub) || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(me) || !stateFile) { process.stderr.write("usage: INSTANCE_ID=<writer id> WIKI_STATE=<file outside the vault> [WIKI_DEBOUNCE_MIN=10] cli.mjs wiki tick|watch\n"); process.exit(64); }
  const rr = fs.realpathSync(root), zone = process.env.DIGEST_ZONE ?? "UTC";
  for (;;) {
    let state = {}; try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { /* none yet */ }
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(new Date()).slice(0, 2));
    const r = await W.tick({ root: rr, me, state, hour, today: D.todayIn(zone), debounceMs: Number(process.env.WIKI_DEBOUNCE_MIN ?? 10) * 60e3, visionModel: process.env.VISION_MODEL || "role/vision", detectorUrl: process.env.HIVE_VISION_DETECTOR_URL, detectorKeep: process.env.HIVE_VISION_DETECTOR_KEEP === "1",
      captureDirs: (process.env.WIKI_CAPTURE_DIRS ?? "").split(",").filter(Boolean), outboxDirs: (process.env.WIKI_OUTBOX_DIRS ?? "").split(",").filter(Boolean), backupDir: path.join(path.dirname(stateFile), "conflict-backups"),
      model: process.env.DIGEST_MODEL || process.env.MODEL || "role/cheap-worker", routerUrl: process.env.ROUTER_URL ?? "http://prefixrouter:8787" });
    fs.writeFileSync(stateFile, JSON.stringify(state));
    if (sub === "tick" || r.captured || r.taken || r.digested || r.merged || r.failed || r.cleaned) out(r);
    if (sub === "tick") break;
    await new Promise((ok) => setTimeout(ok, Number(process.env.WIKI_POLL_SEC ?? 60) * 1000));
  }
} else if (cmd === "weekly") {
  // Weekly digests from the daily ones. due: what is pending. run --writer W --date D: print that whole week, write nothing.
  // now: the pass the manager runs after the dailies (oldest and newest pending day per writer); --all: every pending day.
  const D = await import("./digest.mjs"), K = await import("./weekly.mjs");
  const [sub] = args, rr = fs.realpathSync(root), opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const writers = (process.env.DIGEST_WRITERS ?? "").split(",").filter(Boolean), prefix = process.env.DIGEST_PREFIX ?? "";
  if (!writers.length && !prefix) { process.stderr.write("DIGEST_WRITERS or DIGEST_PREFIX is required: a host digests only its own\n"); process.exit(64); }
  const model = process.env.DIGEST_MODEL || (process.env.MANAGER_MODEL ?? "role/cheap-worker"), routerUrl = process.env.ROUTER_URL ?? "http://prefixrouter:8787";
  const today = opt("--today") ?? D.todayIn(process.env.DIGEST_ZONE ?? "UTC"), all = args.includes("--all"), digests = K.dailyDigests(rr, writers, { prefix });
  if (sub === "due") out({ today, due: K.pendingDays(rr, digests, { today, all: true }).map((d) => ({ date: d.date, writer: d.writer })) });
  else if (sub === "run") {
    const writer = opt("--writer") ?? writers[0] ?? digests[0]?.writer, date = opt("--date");
    if (!date || !digests.some((d) => d.writer === writer && K.weekOf(d.date).monday === K.weekOf(date).monday)) { process.stderr.write("no daily digest for that writer in that week\n"); process.exit(66); }
    const r = await K.previewWeek({ root: rr, digests, date, writer, model, routerUrl });
    process.stdout.write(r.markdown);
    if (r.failures.length) { process.stderr.write(JSON.stringify(r.failures) + "\n"); process.exit(1); }
  } else if (sub === "now") {
    const failLog = process.env.DIGEST_STATE ? path.join(path.dirname(process.env.DIGEST_STATE), "digest-failures.jsonl") : undefined;
    const r = await K.runWeekly({ root: rr, writers: D.ownedWriters(rr, writers, prefix), today, model, routerUrl, all, date: opt("--date"), failLog });
    out({ today, ...r });
    if (r.failed) process.exit(1);
  } else { process.stderr.write("usage: cli.mjs weekly due|run|now [--all | --date D]\n"); process.exit(64); }
} else if (cmd === "weekly-relink") {
  // Once, after the change to "every level cites the level below": point existing weekly files at daily digest lines instead of transcripts. No model.
  // --write to change the files; without it, only report.
  const K = await import("./weekly.mjs");
  const writers = (process.env.DIGEST_WRITERS ?? "").split(",").filter(Boolean), prefix = process.env.DIGEST_PREFIX ?? "";
  if (!writers.length && !prefix) { process.stderr.write("DIGEST_WRITERS or DIGEST_PREFIX is required: a host digests only its own\n"); process.exit(64); }
  out(K.relinkWeekly({ root: fs.realpathSync(root), writers, prefix, write: args.includes("--write") }));
} else if (cmd === "monthly") {
  // Monthly digests from the weekly ones. due: what is pending. run --writer W --month YYYY-MM: print that whole month, write nothing.
  // now: the pass the manager runs after the weeklies; --all: every pending week section; --date D: the section holding that day.
  const D = await import("./digest.mjs"), M = await import("./monthly.mjs");
  const [sub] = args, rr = fs.realpathSync(root), opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const writers = (process.env.DIGEST_WRITERS ?? "").split(",").filter(Boolean), prefix = process.env.DIGEST_PREFIX ?? "";
  if (!writers.length && !prefix) { process.stderr.write("DIGEST_WRITERS or DIGEST_PREFIX is required: a host digests only its own\n"); process.exit(64); }
  const model = process.env.DIGEST_MODEL || (process.env.MANAGER_MODEL ?? "role/cheap-worker"), routerUrl = process.env.ROUTER_URL ?? "http://prefixrouter:8787";
  const today = opt("--today") ?? D.todayIn(process.env.DIGEST_ZONE ?? "UTC");
  if (sub === "due") out({ today, due: M.pendingSections(rr, writers, { prefix, today, all: true }).map((s) => ({ date: s.first, writer: s.writer, month: s.month, week: s.monday })) });
  else if (sub === "run") {
    const writer = opt("--writer") ?? writers[0], month = opt("--month");
    if (!/^\d{4}-\d{2}$/.test(month ?? "")) { process.stderr.write("usage: cli.mjs monthly run --month YYYY-MM [--writer W]\n"); process.exit(64); }
    const r = await M.previewMonth({ root: rr, writers, prefix, writer, month, today, model, routerUrl });
    if (!r.markdown) { process.stderr.write("no weekly digest for that writer in that month\n"); process.exit(66); }
    process.stdout.write(r.markdown);
    if (r.failures.length) { process.stderr.write(JSON.stringify(r.failures) + "\n"); process.exit(1); }
  } else if (sub === "now") {
    const failLog = process.env.DIGEST_STATE ? path.join(path.dirname(process.env.DIGEST_STATE), "digest-failures.jsonl") : undefined;
    const r = await M.runMonthly({ root: rr, writers: D.ownedWriters(rr, writers, prefix), today, model, routerUrl, all: args.includes("--all"), date: opt("--date"), failLog });
    out({ today, ...r });
    if (r.failed) process.exit(1);
  } else { process.stderr.write("usage: cli.mjs monthly due|run|now [--all | --date D]\n"); process.exit(64); }
} else if (cmd === "quarterly" || cmd === "yearly") {
  // The levels above the monthly. due | run --period 2026-Q3 (or 2026) [--writer W] (writes nothing) | now [--all | --date D].
  const D = await import("./digest.mjs"), R = cmd === "quarterly" ? (await import("./quarterly.mjs")).quarterly : (await import("./yearly.mjs")).yearly;
  const [sub] = args, rr = fs.realpathSync(root), opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const writers = (process.env.DIGEST_WRITERS ?? "").split(",").filter(Boolean), prefix = process.env.DIGEST_PREFIX ?? "";
  if (!writers.length && !prefix) { process.stderr.write("DIGEST_WRITERS or DIGEST_PREFIX is required: a host digests only its own\n"); process.exit(64); }
  const model = process.env.DIGEST_MODEL || (process.env.MANAGER_MODEL ?? "role/cheap-worker"), routerUrl = process.env.ROUTER_URL ?? "http://prefixrouter:8787";
  const today = opt("--today") ?? D.todayIn(process.env.DIGEST_ZONE ?? "UTC");
  if (sub === "due") out({ today, due: R.pending(rr, writers, { prefix, today, all: true }).map((s) => ({ date: R.firstDay(s.child), writer: s.writer })) });
  else if (sub === "run") {
    const writer = opt("--writer") ?? writers[0], period = opt("--period");
    if (!R.periodRe.test(period ?? "")) { process.stderr.write(`usage: cli.mjs ${cmd} run --period ${cmd === "quarterly" ? "YYYY-Qn" : "YYYY"} [--writer W]\n`); process.exit(64); }
    const r = await R.preview({ root: rr, writers, prefix, writer, period, today, model, routerUrl });
    if (!r.markdown) { process.stderr.write("nothing below that period for that writer\n"); process.exit(66); }
    process.stdout.write(r.markdown);
    if (r.failures.length) { process.stderr.write(JSON.stringify(r.failures) + "\n"); process.exit(1); }
  } else if (sub === "now") {
    const failLog = process.env.DIGEST_STATE ? path.join(path.dirname(process.env.DIGEST_STATE), "digest-failures.jsonl") : undefined;
    const r = await R.run({ root: rr, writers: D.ownedWriters(rr, writers, prefix), today, model, routerUrl, all: args.includes("--all"), date: opt("--date"), failLog });
    out({ today, ...r });
    if (r.failed) process.exit(1);
  } else { process.stderr.write(`usage: cli.mjs ${cmd} due|run|now [--all | --date D]\n`); process.exit(64); }
} else if (cmd === "ask") {
  const { runAsk } = await import("./briefing/brief.mjs");
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const question = args.filter((a, i) => !a.startsWith("--") && !String(args[i - 1] ?? "").startsWith("--")).join(" ");
  if (!question) { process.stderr.write("usage: cli.mjs ask \"question\" [--ask-as NAME] [--detail bullets|medium|high]\n"); process.exit(64); }
  const r = await runAsk({ question, ask_as: opt("--ask-as"), detail: opt("--detail") ?? "medium" }, { vaultRoot: root });
  out(r); process.exit(r.ok ? 0 : 2);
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
  const factsMode = (process.env.MANAGER_COMPILER ?? "pages") === "facts";
  const { compileOriginal } = await import("./manager/compile.mjs");
  const { compileFacts } = factsMode ? await import("./manager/compile-facts.mjs") : {};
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
      gitDir, capturedWriters: captured, factsMode, agentWriters: process.env.AGENT_WRITERS === undefined ? undefined : process.env.AGENT_WRITERS.split(",").filter(Boolean),
      compile: (ctx) => (factsMode ? compileFacts({ ...ctx, model, routerUrl }) : compileOriginal({ ...ctx, model, routerUrl })),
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
} else if (cmd === "facts") {
  const F = await import("./facts.mjs");
  const [sub, ...rest] = args, rr = fs.realpathSync(root);
  const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  const facts = F.readFacts(rr);
  if (sub === "lint") {
    const stateFile = process.env.FACT_STATE;
    let prev = {}; if (stateFile && !rest.includes("--all")) { try { prev = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { /* first run: everything is dirty */ } }
    const only = rest.includes("--all") || !stateFile ? undefined : F.dirtySet(facts, prev);
    const r = F.lintFacts(rr, { only, facts });
    if (stateFile) {                    // facts with an error stay dirty until fixed; clean ones are remembered
      const bad = new Set(r.findings.filter((f) => f.severity === "error").map((f) => f.path));
      fs.writeFileSync(stateFile, JSON.stringify(Object.fromEntries(facts.filter((f) => !bad.has(f.rel) && (only ? only.has(f.rel) || prev[f.rel] === f.hash : true)).map((f) => [f.rel, f.hash]))));
    }
    out(r); process.exit(r.ok ? 0 : 2);
  } else if (sub === "search") {
    out(F.searchFacts(rr, rest.filter((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--")).join(" "), { facts, about: opt("--about"), tag: opt("--tag"), keyword: opt("--keyword"), asOf: opt("--as-of"), history: opt("--history") ?? "newest", include: rest.includes("--all-status") ? ["active", "superseded", "invalidated", "archived"] : ["active", "superseded"] }));
  } else if (sub === "candidates") out(F.contradictionCandidates(facts));
  else { process.stderr.write("usage: cli.mjs facts lint|search|candidates\n"); process.exit(64); }
} else if (cmd === "entities") {
  const E = await import("./entities.mjs");
  const [sub] = args, rr = fs.realpathSync(root), write = args.includes("--write");
  const stateFile = process.env.ENTITY_STATE;
  let state = {}; if (stateFile) { try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { /* none yet */ } }
  if (sub === "plan") out(E.planEntities(rr, { skipped: state }));
  else if (sub === "refresh") out(E.refreshEntities(rr, { write }));
  else if (sub === "run") {
    const { decideEntities } = await import("./manager/entity-agent.mjs");
    const plan = E.planEntities(rr, { skipped: state });
    const r = await decideEntities({ root: rr, plan, model: process.env.MANAGER_MODEL ?? "role/cheap-worker", routerUrl: process.env.ROUTER_URL ?? "http://prefixrouter:8787", state, write });
    if (write) { r.refreshed = E.refreshEntities(rr, { write: true }); if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(state)); }
    out({ candidates: plan.toCreate.length, ...r });
  } else { process.stderr.write("usage: cli.mjs entities plan|refresh [--write]|run [--write]\n"); process.exit(64); }
} else if (cmd === "judge") {
  const { runJudge } = await import("./manager/judge.mjs");
  const ledgerFile = process.env.JUDGE_STATE ?? `${process.env.GIT_DIR ?? "/state/git"}/judge.json`, budget = Number(process.env.MANAGER_JUDGE_BUDGET ?? 20);
  out(await runJudge({ root: fs.realpathSync(root), ledgerFile, model: process.env.MANAGER_MODEL ?? "role/cheap-worker", routerUrl: process.env.ROUTER_URL ?? "http://prefixrouter:8787", budget, write: args.includes("--write") }));
} else if (cmd === "backlinks") {
  const { findBacklinks } = await import("./backlinks.mjs");
  const i = args.indexOf("--limit");
  out(findBacklinks(fs.realpathSync(root), args.filter((a) => !a.startsWith("--") && a !== args[i + 1])[0] ?? "", { limit: i >= 0 ? Number(args[i + 1]) : 200 }));
} else if (cmd === "blind") {
  const { findBlindLinks } = await import("./manager/move.mjs");
  const i = args.indexOf("--limit");
  out(findBlindLinks(fs.realpathSync(root), { limit: i >= 0 ? Number(args[i + 1]) : 50 }));
} else {
  process.stderr.write("usage: cli.mjs brief|read <wikilink>|search <words>|append|init|ingest <file>|sweep|move <from> <to>|names|blind\n");
  process.exit(64);
}
