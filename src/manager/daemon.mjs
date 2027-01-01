#!/usr/bin/env node
// The Vault Manager as a long-running agent-like tool: watch the Inbox, ingest each stable drop serially.
// Deterministic shell (sweep, hash, move, commit) around one constrained LLM step (compile, in compile.mjs).
// It is the ONLY component with write access to the vault. Designation (exactly one manager per logical vault) is
// enforced by deployment (hive-infra checks the sentinel and the inventory), not by this process.
import fs from "node:fs";
import path from "node:path";
import { initVault, ingestFile, sweepInbox, repairOrphans } from "./manager.mjs";
import { maintain } from "./maintenance.mjs";
import { fixNames } from "./move.mjs";
// compile.mjs (Pi SDK) is imported lazily in main(), so the loop logic here needs no model dependencies.

const defaultLog = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), svc: "manager", ...o }));

// One pass over the Inbox. Deps are injected so the behavior is testable without a model or a vault.
export async function tick({ vaultRoot, gitDir, capturedWriters = [], precheck, sweep = sweepInbox, ingest, log = defaultLog }) {
  if (precheck && !(await precheck())) { log({ tick: "skipped", reason: "model router unreachable; drops stay in the Inbox" }); return { skipped: true, results: [] }; }
  const results = [];
  for (const file of sweep(vaultRoot)) {
    const r = await ingest(vaultRoot, file, { gitDir, capturedWriters }).catch((e) => ({ status: "error", error: String(e.message).slice(0, 160) }));
    // metadata only: never log content or file names (names can be sensitive)
    log({ ingest: r.status, dir: r.dir, pages: r.pages?.length, toolCalls: r.toolCalls, ms: r.ms, error: r.error });
    results.push(r);
  }
  return { skipped: false, results };
}

export async function routerUp(url, fetchImpl = fetch, timeoutMs = 4000) {
  try { await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) }); return true; } catch { return false; }  // any HTTP answer means up
}

// Operator pause switch, kept OUTSIDE the synced vault (a Syncthing peer can never flip it): while `paused` exists in
// the control directory the manager touches nothing in the vault, not even its skeleton. Removing it resumes.
// Fail closed: a control directory that is configured but missing (a lost mount) means paused. No control directory
// configured at all (development) means running.
export function controlState(dir) {
  if (dir === undefined || dir === null) return "running";
  if (!fs.existsSync(dir)) return "paused";
  return fs.existsSync(path.join(dir, "paused")) ? "paused" : "running";
}

// Returns step(): one iteration of the loop. Initialisation (skeleton, schema, git history) happens once, on the first
// running step, never while paused.
// `maintFn(write)` is routine maintenance (conflict detection). It runs in BOTH states; while paused it must not write.
export function makeStepper({ control, init, repair, tickFn, maintFn, status = {}, log = defaultLog }) {
  let state = null, initialised = false;
  return async function step() {
    const now = controlState(control);
    if (now !== state) { log({ state: now }); state = now; }
    if (now === "running") {
      if (!initialised) { const c = init(); const fixed = repair(); initialised = true; log({ initialised: true, init_commit: c, repaired: fixed.length }); }
      await tickFn();
    }
    if (maintFn) {
      try { const m = maintFn(now === "running"); if (m) { status.conflicts = m.conflicts; if (m.added || m.closed || m.reconciled) log({ maintenance: "conflicts", open: m.conflicts, flagged: m.added, closed: m.closed, auto_reconciled: m.reconciled }); } }
      catch (e) { log({ maintenanceError: String(e.message).slice(0, 120) }); }
    }
    return state;
  };
}

export async function main(env = process.env) {
  const vaultRoot = env.VAULT_ROOT ?? "/vault";
  const gitDir = env.GIT_DIR ?? "/state/git";
  const model = env.MANAGER_MODEL ?? "role/cheap-worker";
  const routerUrl = env.ROUTER_URL ?? "http://prefixrouter:8787";
  const intervalMs = Number(env.MANAGER_POLL_S ?? 10) * 1000;
  const heartbeat = env.MANAGER_HEARTBEAT ?? "/tmp/manager.heartbeat";
  const captured = (env.CAPTURED_WRITERS ?? "").split(",").filter(Boolean);
  // Declared agent writer folders under 00-Inbox; anything else there is the owner's. Unset = every top-level folder is an agent's (legacy).
  const agentWriters = env.AGENT_WRITERS === undefined ? undefined : env.AGENT_WRITERS.split(",").filter(Boolean);
  const log = defaultLog;

  if (!fs.existsSync(vaultRoot)) { console.error(`vault not mounted at ${vaultRoot}`); process.exit(78); }
  const { compileOriginal } = await import("./compile.mjs");
  const factsMode = (env.MANAGER_COMPILER ?? "pages") === "facts";
  const { compileFacts } = factsMode ? await import("./compile-facts.mjs") : {};
  const ingest = (root, file, opts) => ingestFile(root, file, { ...opts, agentWriters, factsMode, compile: (ctx) => (factsMode ? compileFacts({ ...ctx, model, routerUrl }) : compileOriginal({ ...ctx, model, routerUrl })) });
  const status = { conflicts: 0 };
  const maintEveryMs = Number(env.MANAGER_MAINT_S ?? 300) * 1000;
  let lastMaint = 0;
  // Nightly name hygiene (em/en dashes out, case duplicates and ambiguities fixed, links kept intact): once a day at NAMES_HOUR (local,
  // default 03). The day is remembered next to the git history, outside the vault.
  const namesHour = Number(env.MANAGER_NAMES_HOUR ?? 3), stampFile = path.join(gitDir, "names-last-run");
  const nightly = (write) => {
    const t = new Date(), day = t.toLocaleDateString("sv");
    if (t.getHours() !== namesHour) return;
    let last = ""; try { last = fs.readFileSync(stampFile, "utf8").trim(); } catch { /* never run */ }
    if (last === day) return;
    const r = fixNames({ vaultRoot, gitDir, write, log });
    if (!write) log({ names: "would fix", ...r.found });
    else if (r.skipped.length === 0) { try { fs.writeFileSync(stampFile, day); } catch { /* retry next pass */ } }
  };
  // Nightly conflict judge (facts mode only): a model compares close pairs of active facts and raises Registry questions. Once a day at
  // JUDGE_HOUR (default 04), within MANAGER_JUDGE_BUDGET pairs (default 20). Verdicts are remembered outside the vault.
  const judgeHour = Number(env.MANAGER_JUDGE_HOUR ?? 4), judgeBudget = Number(env.MANAGER_JUDGE_BUDGET ?? 20);
  const judgeStamp = path.join(gitDir, "judge-last-run"), judgeLedger = path.join(gitDir, "judge.json");
  const nightlyJudge = async () => {
    if (!factsMode || controlState(env.MANAGER_CONTROL) !== "running") return;
    const t = new Date(), day = t.toLocaleDateString("sv");
    if (t.getHours() !== judgeHour) return;
    let last = ""; try { last = fs.readFileSync(judgeStamp, "utf8").trim(); } catch { /* never run */ }
    if (last === day || !(await routerUp(routerUrl))) return;
    const { runJudge } = await import("./judge.mjs"), { commitAll } = await import("./git.mjs");
    const r = await runJudge({ root: fs.realpathSync(vaultRoot), ledgerFile: judgeLedger, model, routerUrl, budget: judgeBudget });
    const c = commitAll(vaultRoot, gitDir, `judge: ${r.judged} pair(s), ${r.conflicts} conflict(s), ${r.unclear} unclear`);
    log({ judge: "done", pairs: r.pairs, judged: r.judged, conflicts: r.conflicts, unclear: r.unclear, deferred: r.deferred, closed: r.closed.length, rejected: r.rejected ?? 0, commit: c });
    if (!r.rejected) { try { fs.writeFileSync(judgeStamp, day); } catch { /* retry next pass */ } }
  };
  // Nightly entity pass (facts mode only): classify NEW subject names (one model call per batch, validated by code), then rebuild generated
  // pages. Once a day at MANAGER_ENTITIES_HOUR (default 05). Skipped names are remembered outside the vault so nothing is asked twice.
  const entHour = Number(env.MANAGER_ENTITIES_HOUR ?? 5), entStamp = path.join(gitDir, "entities-last-run"), entState = path.join(gitDir, "entities.json");
  const nightlyEntities = async () => {
    if (!factsMode || controlState(env.MANAGER_CONTROL) !== "running") return;
    const t = new Date(), day = t.toLocaleDateString("sv");
    if (t.getHours() !== entHour) return;
    let last = ""; try { last = fs.readFileSync(entStamp, "utf8").trim(); } catch { /* never run */ }
    if (last === day || !(await routerUp(routerUrl))) return;
    const E = await import("../entities.mjs"), { decideEntities } = await import("./entity-agent.mjs"), { commitAll } = await import("./git.mjs");
    const root = fs.realpathSync(vaultRoot);
    let state = {}; try { state = JSON.parse(fs.readFileSync(entState, "utf8")); } catch { /* none yet */ }
    const plan = E.planEntities(root, { skipped: state });
    const r = await decideEntities({ root, plan, model, routerUrl, state });
    const refreshed = E.refreshEntities(root, { write: true });
    try { fs.writeFileSync(entState, JSON.stringify(state)); } catch { /* asked again next night */ }
    const c = commitAll(vaultRoot, gitDir, `entities: ${r.applied.length} new, ${r.skipped.length} skipped`);
    log({ entities: "done", candidates: plan.toCreate.length, applied: r.applied.length, skipped: r.skipped.length, rejected: r.rejected.length, rebuilt: refreshed.rebuilt, commit: c });
    if (!r.rejected.length) { try { fs.writeFileSync(entStamp, day); } catch { /* retry next pass */ } }
  };
  // Nightly digests of THIS host's own agents (DIGEST_WRITERS = the transcript sidecar's writers, derived by Ansible from the same declaration). A
  // host never reads another host's writer folders, so two hosts cannot collide and a partition rejoins cleanly. Runs once per local day (the
  // agent's zone) a few minutes after midnight (+ a per-day jitter), or at start-up if that was missed. Per writer: the oldest and the newest
  // undigested day. Append-only (digest.digestDay). Dormant unless writers are declared.
  const dgWriters = (env.MANAGER_DIGEST_WRITERS ?? "").split(",").filter(Boolean), dgZone = env.MANAGER_DIGEST_ZONE ?? "UTC";
  const dgPrefix = env.MANAGER_DIGEST_PREFIX ?? "", dgWhenPaused = env.MANAGER_DIGEST_WHEN_PAUSED === "1";
  const dgVariant = env.MANAGER_DIGEST_VARIANT ?? "memory", dgAfterMin = Number(env.MANAGER_DIGEST_AFTER_MIN ?? 7);
  const dgRetry = path.join(gitDir, "digest-retry-after"), dgBreaker = path.join(gitDir, "digest-breaker.json"), dgStamp = path.join(gitDir, "digest-last-run"), dgLedger = path.join(gitDir, "digest.json");
  let dgJitter = { day: "", min: 0 };
  const nightlyDigest = async () => {
    // MANAGER_DIGEST_PREFIX: also the agents of this host and tenant that were made after the host was declared (no list to keep). MANAGER_DIGEST_WHEN_PAUSED=1:
    // the digest (append-only, every line cited) runs while the rest of the manager stays paused.
    if ((!dgWriters.length && !dgPrefix) || (!dgWhenPaused && controlState(env.MANAGER_CONTROL) !== "running")) return;
    const D = await import("../digest.mjs"), today = D.todayIn(dgZone);
    if (dgJitter.day !== today) dgJitter = { day: today, min: Math.floor(Math.random() * 6) };
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: dgZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
    const minutes = Number(parts.find((x) => x.type === "hour").value) * 60 + Number(parts.find((x) => x.type === "minute").value);
    if (minutes < dgAfterMin + dgJitter.min) return;
    let last = ""; try { last = fs.readFileSync(dgStamp, "utf8").trim(); } catch { /* never run */ }
    if (last === today || !(await routerUp(routerUrl))) return;
    // A pass that left failures is not repeated on the next poll (10 s): wait out the cool-down, so a day that cannot be digested costs a few calls per half hour, not a call per poll.
    let retryAfter = 0; try { retryAfter = Number(fs.readFileSync(dgRetry, "utf8")); } catch { /* none */ }
    if (Date.now() < retryAfter) return;
    const root = fs.realpathSync(vaultRoot), { commitAll } = await import("./git.mjs");
    let ledger = {}; try { ledger = JSON.parse(fs.readFileSync(dgLedger, "utf8")); } catch { /* none yet */ }
    const out = await D.runNightly({ root, writers: dgWriters, prefix: dgPrefix, ledger, today, variant: dgVariant, model: env.MANAGER_DIGEST_MODEL || model, routerUrl, failLog: path.join(gitDir, "digest-failures.jsonl"), breakerFile: dgBreaker, entities: env.MANAGER_DIGEST_ENTITIES === "1" });
    if (out.blocked) { // not done for today: look again in half an hour
      log({ digest: "blocked", reason: out.blocked });
      try { fs.writeFileSync(dgRetry, String(Date.now() + 30 * 60e3)); } catch { /* best effort */ }
      return;
    }
    try { fs.writeFileSync(dgLedger, JSON.stringify(ledger)); } catch { /* retried next day */ }
    const c = commitAll(vaultRoot, gitDir, `digests: ${out.written} new, ${out.appended} appended`);
    log({ digest: "done", ...out, commit: c });
    // The weekly pass follows the dailies it reads (MANAGER_WEEKLY_DIGEST=1; off unless the deployment says so).
    if (env.MANAGER_WEEKLY_DIGEST === "1") {
      const K = await import("../weekly.mjs");
      const week = await K.runWeekly({ root, writers: D.ownedWriters(root, dgWriters, dgPrefix), today, model: env.MANAGER_DIGEST_MODEL || model, routerUrl, failLog: path.join(gitDir, "digest-failures.jsonl"), breakerFile: dgBreaker });
      const wc = commitAll(vaultRoot, gitDir, `weekly digests: ${week.written} new, ${week.appended} appended`);
      log({ weekly: "done", ...week, commit: wc });
      out.failed += week.failed;
    }
    // The monthly pass follows the weeklies it reads (MANAGER_MONTHLY_DIGEST=1; off unless the deployment says so).
    if (env.MANAGER_MONTHLY_DIGEST === "1") {
      const M = await import("../monthly.mjs");
      const month = await M.runMonthly({ root, writers: D.ownedWriters(root, dgWriters, dgPrefix), today, model: env.MANAGER_DIGEST_MODEL || model, routerUrl, failLog: path.join(gitDir, "digest-failures.jsonl"), breakerFile: dgBreaker });
      const mc = commitAll(vaultRoot, gitDir, `monthly digests: ${month.written} new, ${month.appended} appended`);
      log({ monthly: "done", ...month, commit: mc });
      out.failed += month.failed;
    }
    // Then the quarterly and the yearly, each from the level below (MANAGER_QUARTERLY_DIGEST=1, MANAGER_YEARLY_DIGEST=1).
    for (const [flag, name] of [["MANAGER_QUARTERLY_DIGEST", "quarterly"], ["MANAGER_YEARLY_DIGEST", "yearly"]]) {
      if (env[flag] !== "1") continue;
      const R = name === "quarterly" ? (await import("../quarterly.mjs")).quarterly : (await import("../yearly.mjs")).yearly;
      const res = await R.run({ root, writers: D.ownedWriters(root, dgWriters, dgPrefix), today, model: env.MANAGER_DIGEST_MODEL || model, routerUrl, failLog: path.join(gitDir, "digest-failures.jsonl"), breakerFile: dgBreaker });
      const rc = commitAll(vaultRoot, gitDir, `${name} digests: ${res.written} new, ${res.appended} appended`);
      log({ [name]: "done", ...res, commit: rc });
      out.failed += res.failed;
    }
    if (!out.failed) { try { fs.writeFileSync(dgStamp, today); fs.rmSync(dgRetry, { force: true }); } catch { /* retry next pass */ } }
    else { try { fs.writeFileSync(dgRetry, String(Date.now() + 30 * 60e3)); } catch { /* best effort */ } }
  };
  // Entity records from the digests' mention lines (entity-records.mjs): the designated manager only, since records are shared data. Once a day from
  // MANAGER_ENTITY_RECORDS_HOUR (default 5, after the digests of other copies of the vault have synced). Off unless MANAGER_ENTITY_RECORDS=1;
  // MANAGER_ENTITY_RECORDS_WHEN_PAUSED=1 lets it run while the rest of the manager stays paused (it only appends, every line cited).
  const erStamp = path.join(gitDir, "entity-records-last-run"), erDone = path.join(gitDir, "entity-records.json");
  let erRetry = 0;                                                  // after a failure, wait: not a model call on every poll
  const nightlyRecords = async () => {
    if (env.MANAGER_ENTITY_RECORDS !== "1" || (env.MANAGER_ENTITY_RECORDS_WHEN_PAUSED !== "1" && controlState(env.MANAGER_CONTROL) !== "running")) return;
    const D = await import("../digest.mjs"), today = D.todayIn(dgZone);
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: dgZone, hour: "2-digit", hourCycle: "h23" }).format(new Date()).slice(0, 2));
    if (hour < Number(env.MANAGER_ENTITY_RECORDS_HOUR ?? 5)) return;
    let last = ""; try { last = fs.readFileSync(erStamp, "utf8").trim(); } catch { /* never run */ }
    if (last === today || Date.now() < erRetry || !(await routerUp(routerUrl))) return;
    const R = await import("../entity-records.mjs"), { commitAll } = await import("./git.mjs");
    let done = {}; try { done = JSON.parse(fs.readFileSync(erDone, "utf8")); } catch { /* none yet */ }
    const r = await R.runRecords({ root: fs.realpathSync(vaultRoot), done, today, model: env.MANAGER_DIGEST_MODEL || model, routerUrl, save: (d) => fs.writeFileSync(erDone, JSON.stringify(d)), ...(env.MANAGER_ENTITY_PAGE_LINES ? { pageLines: Number(env.MANAGER_ENTITY_PAGE_LINES) } : {}) });
    const c = commitAll(vaultRoot, gitDir, `entity records: ${r.created} new, ${r.updated} updated`);
    log({ entityRecords: "done", ...r, commit: c });
    if (r.failed) erRetry = Date.now() + 30 * 60e3;
    else if (!r.left) fs.writeFileSync(erStamp, today);
  };
  const step = makeStepper({
    control: env.MANAGER_CONTROL, log, status,
    maintFn: (write) => { if (Date.now() - lastMaint < maintEveryMs) return null; lastMaint = Date.now(); nightly(write); return maintain({ vaultRoot, gitDir, write, mode: env.MANAGER_RECONCILE ?? "full", log }); },
    init: () => initVault(vaultRoot, gitDir), repair: () => repairOrphans(vaultRoot),
    tickFn: () => tick({ vaultRoot, gitDir, capturedWriters: captured, precheck: () => routerUp(routerUrl), ingest, log }),
  });
  log({ started: true, model, interval_s: intervalMs / 1000 });
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  while (!stopping) {
    let state = "error";
    try { state = await step(); } catch (e) { log({ stepError: String(e.message).slice(0, 160) }); }
    try { await nightlyDigest(); } catch (e) { log({ digestError: String(e.message).slice(0, 160) }); }
    try { await nightlyEntities(); } catch (e) { log({ entitiesError: String(e.message).slice(0, 160) }); }
    try { await nightlyRecords(); } catch (e) { log({ entityRecordsError: String(e.message).slice(0, 160) }); }
    try { await nightlyJudge(); } catch (e) { log({ judgeError: String(e.message).slice(0, 160) }); }
    fs.writeFileSync(heartbeat, JSON.stringify({ t: Date.now(), state, conflicts: status.conflicts }));   // freshness = health
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  log({ stopped: true });
}

if (import.meta.url === `file://${process.argv[1]}`) main();
